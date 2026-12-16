/**
 * SessionLifecycle：全插件唯一调用宿主子代理服务与会话查询服务的地方。
 *
 * 【纪律 · 铁律③ 系统层零按会话注入】
 * 本插件不向 ctx.systemPrompt.context（或任何系统提示词通道）注入任何内容。
 * 原因：按会话注入会让同一任务成员的 prompt 前缀各不相同，缓存前缀被打断。
 * 角色职责只进 user prompt 的个体段（见 prompt.ts），公共段在个体段之前保持逐字节一致。
 * 后续任何人想「顺手把职责塞进系统提示词」，请先读这一段：不要加回去。
 *
 * 宿主契约（0.3.0-rc.2 源码核对）：
 *   ctx.subagents.startActivation({ provider:'spawn'|'fork', label, parent, prompt:[{type:'text',text}],
 *     childId, maxDepth?, agentPreset?, agentOptions?, signal, delivery:'parent' }) → { childId, result? }
 *   ctx.subagents.sendMessage(sender, childId, [{type:'text',text}], { signal }) → messageId
 *   ctx.sessionQuery.readSurface(sessionId) → { session, inheritedEventCount, capturedThroughSeq, events }
 *
 * 【label 必传】宿主给 continuable 子会话记 `subagent/descriptor` 档案时，label 必须是字符串：
 *   缺了或不是字符串，档案数据不可 JSON 序列化，startActivation 直接抛
 *   「session event "subagent/descriptor" carries non-JSON-serializable data」，成员永远起不来。
 *   （M1 实机验收踩过；单测的假宿主也要校验这个字段，见 tests/helpers/harness.ts。）
 *
 * 【fork 不带 agentPreset】fork 后端 inheritsParentContext=true、capabilities.agentPreset=false：
 *   启动请求里只要出现 agentPreset，宿主 assertCapabilities 直接抛 UNSUPPORTED_CAPABILITY。
 *   所以 mode='fork' 时本边界把顶层 agentPreset 与 agentOptions.agentPreset 一并去掉，
 *   并在返回值 ignored 里列出被忽略的项（不静默丢）。
 *
 * 宿主服务用取用器形式传入：调用时才取，宿主服务晚到也能用；取不到就明确拒绝。
 */

import { messageOf, requireText } from './fs.ts'
import { SocietyError } from './types.ts'

/** 宿主子代理服务的窄面（只声明我们用到的两个方法）。 */
export interface SubagentsFace {
  startActivation(spec: {
    provider: 'spawn' | 'fork'
    /** 子会话的短标签，宿主写进子会话档案（必须是字符串）。 */
    label: string
    parent: unknown
    prompt: Array<{ type: 'text'; text: string }>
    childId: string
    maxDepth?: number
    agentPreset?: unknown
    agentOptions?: Record<string, unknown>
    signal?: AbortSignal
    delivery: 'parent'
  }): Promise<{ childId: string; result?: Promise<unknown> }>
  sendMessage(
    sender: unknown,
    targetId: string,
    content: Array<{ type: 'text'; text: string }>,
    options: { signal: AbortSignal },
  ): Promise<string>
}

/** 宿主会话查询服务的窄面（只声明 readSurface）。 */
export interface SessionQueryFace {
  readSurface(sessionId: string): Promise<{ events: unknown[] }>
}

/** 会话表面上的一个事件：clone 选段只用到这三个字段。 */
export interface SurfaceEvent {
  seq: number
  type: string
  data: unknown
}

/** 组队方式：spawn（默认新会话）、fork（继承调用会话的上下文）。clone 走 spawn。 */
export type ActivationMode = 'spawn' | 'fork'

export interface StartActivationInput {
  /** 调用方会话（工具执行上下文的 exec.agent）。 */
  parent: unknown
  /** 拼好的启动 prompt（公共段 + 个体段）。 */
  prompt: string
  /** 子会话短标签（`角色名·任务 ID`），随启动请求顶层传给宿主。 */
  label: string
  /** 预分配好的 childId：顶层传，宿主另有 DUPLICATE_CHILD 兜底。 */
  childId: string
  /** 组队方式；默认 spawn。 */
  mode?: ActivationMode
  /** 透传项：M2.5 工具不设置，保留给后续里程碑。 */
  maxDepth?: number
  /** 预设：只 spawn 模式透传；fork 模式忽略并记入 ignored。 */
  agentPreset?: unknown
  agentOptions?: Record<string, unknown>
  signal?: AbortSignal
}

export interface SendMessageInput {
  sender: unknown
  childId: string
  content: string
  signal?: AbortSignal
}

export interface SessionLifecycle {
  /** 启动成员会话；fork 模式下被忽略的 preset 参数列在 ignored 里（没有则不带该字段）。 */
  startActivation(input: StartActivationInput): Promise<{ childId: string; ignored?: string[] }>
  sendMessage(input: SendMessageInput): Promise<{ messageId: string }>
  /** 读某个会话当前的表面事件（在线优先，否则持久化；不唤醒对方）。clone 选段用。 */
  readSurface(input: { sessionId: string }): Promise<{ events: SurfaceEvent[] }>
}

export interface SessionLifecycleDeps {
  /** 宿主子代理服务取用器；取不到返回 undefined。 */
  subagents: () => SubagentsFace | undefined
  /** 宿主会话查询服务取用器；取不到返回 undefined。 */
  sessionQuery?: () => SessionQueryFace | undefined
}

export function createSessionLifecycle(deps: SessionLifecycleDeps): SessionLifecycle {
  const requireHost = (): SubagentsFace => {
    const host = deps.subagents()
    if (host === undefined || typeof host.startActivation !== 'function' || typeof host.sendMessage !== 'function') {
      throw new SocietyError('HOST_UNAVAILABLE', '宿主子代理服务（subagents）不可用')
    }
    return host
  }

  const requireSessionQuery = (): SessionQueryFace => {
    const host = deps.sessionQuery?.()
    if (host === undefined || typeof host.readSurface !== 'function') {
      throw new SocietyError('HOST_UNAVAILABLE', '宿主会话查询服务（sessionQuery）不可用')
    }
    return host
  }

  return {
    async startActivation(input) {
      // 先守住输入边界：label 不是字符串时宿主会在写档案那一步炸，这里直接拒绝，不碰宿主。
      const label = requireText(input.label, 'label', 200)
      const mode = input.mode ?? 'spawn'
      if (mode !== 'spawn' && mode !== 'fork') {
        throw new SocietyError('INVALID_INPUT', `未知组队方式: ${String(mode)}`)
      }
      // fork 继承父会话的预设：请求里不能带 preset，带了宿主会拒。这里主动去掉并如实报告。
      const ignored: string[] = []
      let agentPreset = input.agentPreset
      let agentOptions = input.agentOptions
      if (mode === 'fork') {
        if (agentPreset !== undefined) {
          ignored.push('agentPreset')
          agentPreset = undefined
        }
        if (agentOptions !== undefined && Object.hasOwn(agentOptions, 'agentPreset')) {
          const rest: Record<string, unknown> = { ...agentOptions }
          delete rest.agentPreset
          agentOptions = rest
          ignored.push('agentOptions.agentPreset')
        }
      }
      const host = requireHost()
      let receipt: { childId: string; result?: Promise<unknown> }
      try {
        receipt = await host.startActivation({
          provider: mode,
          label,
          parent: input.parent,
          prompt: [{ type: 'text', text: input.prompt }],
          childId: input.childId,
          ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
          ...(agentPreset === undefined ? {} : { agentPreset }),
          ...(agentOptions === undefined ? {} : { agentOptions }),
          signal: input.signal ?? new AbortController().signal,
          delivery: 'parent',
        })
      } catch (error) {
        throw new SocietyError('HOST_ERROR', `启动成员会话失败（childId=${input.childId}）：${messageOf(error)}`, {
          cause: error,
        })
      }
      // 回执里的 childId 必须就是预分配的那个，否则绑定会指向错的会话。
      const echoed = (receipt as { childId?: unknown } | null | undefined)?.childId
      if (echoed !== input.childId) {
        throw new SocietyError(
          'HOST_ERROR',
          `宿主回执的 childId 与预分配不一致（预分配 ${input.childId}，回执 ${String(echoed)}）`,
        )
      }
      // 子会话最终结果不由本插件消费（delivery:'parent' 由宿主通知父会话），
      // 但要接住 rejection，避免未处理的 rejection 影响宿主进程。
      receipt.result?.catch((error: unknown) => {
        console.warn(`[dsh-agent-society] 成员会话 ${input.childId} 结束时报错: ${messageOf(error)}`)
      })
      return { childId: input.childId, ...(ignored.length > 0 ? { ignored } : {}) }
    },

    async sendMessage(input) {
      const host = requireHost()
      let messageId: unknown
      try {
        messageId = await host.sendMessage(
          input.sender,
          input.childId,
          [{ type: 'text', text: input.content }],
          { signal: input.signal ?? new AbortController().signal },
        )
      } catch (error) {
        throw new SocietyError('HOST_ERROR', `向成员 ${input.childId} 投消息失败：${messageOf(error)}`, { cause: error })
      }
      return { messageId: typeof messageId === 'string' ? messageId : String(messageId) }
    },

    async readSurface(input) {
      const host = requireSessionQuery()
      let raw: unknown
      try {
        // 方法调用（不拆出来单调），宿主实现里用 this。
        raw = await host.readSurface(input.sessionId)
      } catch (error) {
        throw new SocietyError('HOST_ERROR', `读取会话 ${input.sessionId} 的上下文失败：${messageOf(error)}`, {
          cause: error,
        })
      }
      const events = (raw as { events?: unknown } | null | undefined)?.events
      if (!Array.isArray(events)) {
        throw new SocietyError('HOST_ERROR', `宿主返回的会话表面缺 events 数组（会话 ${input.sessionId}）`)
      }
      const surface: SurfaceEvent[] = []
      for (const item of events) {
        const event = item as { seq?: unknown; type?: unknown; data?: unknown } | null
        if (event === null || typeof event !== 'object' || typeof event.seq !== 'number' || typeof event.type !== 'string') {
          throw new SocietyError('HOST_ERROR', `宿主返回的会话表面事件格式不对（会话 ${input.sessionId}）`)
        }
        surface.push({ seq: event.seq, type: event.type, data: event.data })
      }
      return { events: surface }
    },
  }
}
