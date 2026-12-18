/**
 * SessionLifecycle：全插件唯一调用宿主子代理服务与会话查询服务的地方。
 *
 * 本模块不向 ctx.systemPrompt.context 或任何系统提示词通道注入内容。
 * 公共段与个体段只进 user prompt（见 prompt.ts），避免按会话变化的信息打断缓存前缀。
 */

import { messageOf, requireText } from './fs.ts'
import { SocietyError } from './types.ts'

/** 宿主子代理服务的窄面；interrupt / drainChildren 在旧宿主上可以缺失。 */
export interface SubagentsFace {
  startActivation(spec: {
    provider: 'spawn'
    /** 子会话的短标签，宿主写进子会话档案（必须是字符串）。 */
    label: string
    parent: unknown
    prompt: Array<{ type: 'text'; text: string }>
    childId: string
    cwd?: string
    agentPreset?: string
    signal: AbortSignal
    delivery: 'parent'
  }): Promise<{ childId: string; result?: Promise<unknown> }>
  sendMessage(
    sender: unknown,
    targetId: string,
    content: Array<{ type: 'text'; text: string }>,
    options: { signal: AbortSignal },
  ): Promise<string>
  interrupt?(targetSessionId: string, authority: { kind: 'ancestor'; agent: unknown }): void | Promise<void>
  drainChildren?(parent: unknown, childIds: readonly string[]): void | Promise<void>
}

/** 宿主会话查询服务的窄面（只声明 readSurface，供 clone 使用）。 */
export interface SessionQueryFace {
  readSurface(sessionId: string): Promise<{ events: unknown[] }>
}

/** 会话表面上的一个事件：clone 选段只用到这三个字段。 */
export interface SurfaceEvent {
  seq: number
  type: string
  data: unknown
}

export interface StartActivationInput {
  /** 调用方会话（工具执行上下文的 exec.agent）。 */
  parent: unknown
  /** 拼好的启动 prompt（公共段 + 个体段）。 */
  prompt: string
  /** 子会话短标签，随启动请求顶层传给宿主。 */
  label: string
  /** 预分配好的 childId。 */
  childId: string
  /** 子会话初始工作目录；v2 传项目根目录。 */
  cwd?: string
  /** v2 成员预设；固定使用 spawn，因此可以独立于 Root 预设。 */
  agentPreset?: string
  signal?: AbortSignal
}

export interface SendMessageInput {
  sender: unknown
  targetId: string
  content: string
  signal?: AbortSignal
}

export interface RelayMemberMessageInput {
  rootSessionId: string
  targetChildId: string
  content: string
  signal?: AbortSignal
}

export interface RetireMemberInput {
  parent: unknown
  childId: string
}

export interface RetireMemberResult {
  interrupted: boolean
  drained: boolean
  warnings: string[]
}

export interface SessionLifecycle {
  /** 启动成员会话；v2 只使用 spawn，clone 也走 spawn。 */
  startActivation(input: StartActivationInput): Promise<{ childId: string }>
  sendMessage(input: SendMessageInput): Promise<{ messageId: string }>
  /** 读某个会话当前的表面事件（在线优先，否则持久化；不唤醒对方）。 */
  readSurface(input: { sessionId: string }): Promise<{ events: SurfaceEvent[] }>
  /** 登记某工作空间当前在线的 Root 会话句柄，供成员互聊代转。 */
  registerRootHandle(rootSessionId: string, agent: unknown): void
  getRootHandle(rootSessionId: string): unknown | undefined
  /** 清空在线 Root 句柄；根服务卸载时调用，释放引用。 */
  clearRootHandles(): void
  /** 以在线 Root 句柄作为 sender，绕过宿主兄弟邻接限制投递成员消息。 */
  relayMemberMessage(input: RelayMemberMessageInput): Promise<{ messageId: string }>
  /** 中断并释放成员；宿主缺少可选方法时返回 warnings，不抛错、不回滚。 */
  retireMember(input: RetireMemberInput): Promise<RetireMemberResult>
}

export interface SessionLifecycleDeps {
  /** 宿主子代理服务取用器；取不到返回 undefined。 */
  subagents: () => SubagentsFace | undefined
  /** 宿主会话查询服务取用器；取不到返回 undefined。 */
  sessionQuery?: () => SessionQueryFace | undefined
}

export function createSessionLifecycle(deps: SessionLifecycleDeps): SessionLifecycle {
  const rootHandles = new Map<string, unknown>()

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

  const sendMessage = async (input: SendMessageInput): Promise<{ messageId: string }> => {
    const host = requireHost()
    let messageId: unknown
    try {
      messageId = await host.sendMessage(
        input.sender,
        input.targetId,
        [{ type: 'text', text: input.content }],
        { signal: input.signal ?? new AbortController().signal },
      )
    } catch (error) {
      throw new SocietyError('HOST_ERROR', `向会话 ${input.targetId} 投消息失败：${messageOf(error)}`, { cause: error })
    }
    return { messageId: typeof messageId === 'string' ? messageId : String(messageId) }
  }

  return {
    async startActivation(input) {
      // label 不是字符串时宿主会在写档案那一步失败，这里在碰宿主之前拒绝。
      const label = requireText(input.label, 'label', 200)
      const childId = requireText(input.childId, 'childId', 200)
      const cwd = input.cwd === undefined ? undefined : requireText(input.cwd, 'cwd', 1024)
      const agentPreset =
        input.agentPreset === undefined ? undefined : requireText(input.agentPreset, 'agentPreset', 200)
      const host = requireHost()
      let receipt: { childId: string; result?: Promise<unknown> }
      try {
        receipt = await host.startActivation({
          provider: 'spawn',
          label,
          parent: input.parent,
          prompt: [{ type: 'text', text: input.prompt }],
          childId,
          ...(cwd === undefined ? {} : { cwd }),
          ...(agentPreset === undefined ? {} : { agentPreset }),
          signal: input.signal ?? new AbortController().signal,
          delivery: 'parent',
        })
      } catch (error) {
        throw new SocietyError('HOST_ERROR', `启动成员会话失败（childId=${childId}）：${messageOf(error)}`, {
          cause: error,
        })
      }

      // 回执里的 childId 必须就是预分配的那个，否则绑定会指向错的会话。
      const echoed = (receipt as { childId?: unknown } | null | undefined)?.childId
      if (echoed !== childId) {
        throw new SocietyError(
          'HOST_ERROR',
          `宿主回执的 childId 与预分配不一致（预分配 ${childId}，回执 ${String(echoed)}）`,
        )
      }
      // 子会话最终结果不由本插件消费（delivery:'parent' 由宿主通知父会话），
      // 但要接住 rejection，避免未处理的 rejection 影响宿主进程。
      receipt.result?.catch((error: unknown) => {
        console.warn(`[dsh-agent-society] 成员会话 ${childId} 结束时报错: ${messageOf(error)}`)
      })
      return { childId }
    },

    sendMessage,

    async readSurface(input) {
      const host = requireSessionQuery()
      let raw: unknown
      try {
        // 方法调用（不拆出来单调），宿主实现里可能用 this。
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

    registerRootHandle(rootSessionId, agent) {
      rootHandles.set(requireText(rootSessionId, 'rootSessionId', 200), agent)
    },

    getRootHandle(rootSessionId) {
      return rootHandles.get(rootSessionId)
    },

    clearRootHandles() {
      rootHandles.clear()
    },

    async relayMemberMessage(input) {
      const rootAgent = rootHandles.get(input.rootSessionId)
      if (rootAgent === undefined) {
        throw new SocietyError('HOST_UNAVAILABLE', `工作空间 ${input.rootSessionId} 的 Root 会话当前不在线`)
      }
      return sendMessage({ sender: rootAgent, targetId: input.targetChildId, content: input.content, signal: input.signal })
    },

    async retireMember(input) {
      const childId = requireText(input.childId, 'childId', 200)
      const host = requireHost()
      const warnings: string[] = []
      let interrupted = false
      let drained = false

      if (typeof host.interrupt !== 'function') {
        warnings.push(`宿主不支持 interrupt，成员 ${childId} 未能中断`)
      } else {
        try {
          await host.interrupt(childId, { kind: 'ancestor', agent: input.parent })
          interrupted = true
        } catch (error) {
          warnings.push(`中断成员 ${childId} 失败：${messageOf(error)}`)
        }
      }

      if (typeof host.drainChildren !== 'function') {
        warnings.push(`宿主不支持 drainChildren，成员 ${childId} 的执行句柄未能释放`)
      } else {
        try {
          await host.drainChildren(input.parent, [childId])
          drained = true
        } catch (error) {
          warnings.push(`释放成员 ${childId} 的执行句柄失败：${messageOf(error)}`)
        }
      }

      return { interrupted, drained, warnings }
    },
  }
}
