/**
 * SessionLifecycle：全插件唯一调用宿主子代理服务的地方。
 *
 * 【纪律 · 铁律③ 系统层零按会话注入】
 * 本插件不向 ctx.systemPrompt.context（或任何系统提示词通道）注入任何内容。
 * 原因：按会话注入会让同一任务成员的 prompt 前缀各不相同，缓存前缀被打断。
 * 角色职责只进 user prompt 的个体段（见 prompt.ts），公共段在个体段之前保持逐字节一致。
 * 后续任何人想「顺手把职责塞进系统提示词」，请先读这一段：不要加回去。
 *
 * 宿主契约（0.3.0-rc.2 实测）：
 *   ctx.subagents.startActivation({ provider:'spawn', label, parent, prompt:[{type:'text',text}],
 *     childId, maxDepth?, agentOptions?, signal, delivery:'parent' }) → { childId, result? }
 *   ctx.subagents.sendMessage(sender, childId, [{type:'text',text}], { signal }) → messageId
 *
 * 【label 必传】宿主给 continuable 子会话记 `subagent/descriptor` 档案时，label 必须是字符串：
 *   缺了或不是字符串，档案数据不可 JSON 序列化，startActivation 直接抛
 *   「session event "subagent/descriptor" carries non-JSON-serializable data」，成员永远起不来。
 *   （M1 实机验收踩过；单测的假宿主也要校验这个字段，见 tests/helpers/harness.ts。）
 *
 * 宿主服务用取用器形式传入：调用时才取，宿主服务晚到也能用；取不到就明确拒绝。
 */

import { messageOf, requireText } from './fs.ts'
import { SocietyError } from './types.ts'

/** 宿主子代理服务的窄面（只声明我们用到的两个方法）。 */
export interface SubagentsFace {
  startActivation(spec: {
    provider: 'spawn'
    /** 子会话的短标签，宿主写进子会话档案（必须是字符串）。 */
    label: string
    parent: unknown
    prompt: Array<{ type: 'text'; text: string }>
    childId: string
    maxDepth?: number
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

export interface StartActivationInput {
  /** 调用方会话（工具执行上下文的 exec.agent）。 */
  parent: unknown
  /** 拼好的启动 prompt（公共段 + 个体段）。 */
  prompt: string
  /** 子会话短标签（`角色名·任务 ID`），随启动请求顶层传给宿主。 */
  label: string
  /** 预分配好的 childId：顶层传，宿主另有 DUPLICATE_CHILD 兜底。 */
  childId: string
  /** 透传项：M1 工具不设置，保留给后续里程碑。 */
  maxDepth?: number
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
  startActivation(input: StartActivationInput): Promise<{ childId: string }>
  sendMessage(input: SendMessageInput): Promise<{ messageId: string }>
}

export interface SessionLifecycleDeps {
  /** 宿主子代理服务取用器；取不到返回 undefined。 */
  subagents: () => SubagentsFace | undefined
}

export function createSessionLifecycle(deps: SessionLifecycleDeps): SessionLifecycle {
  const requireHost = (): SubagentsFace => {
    const host = deps.subagents()
    if (host === undefined || typeof host.startActivation !== 'function' || typeof host.sendMessage !== 'function') {
      throw new SocietyError('HOST_UNAVAILABLE', '宿主子代理服务（subagents）不可用')
    }
    return host
  }

  return {
    async startActivation(input) {
      // 先守住输入边界：label 不是字符串时宿主会在写档案那一步炸，这里直接拒绝，不碰宿主。
      const label = requireText(input.label, 'label', 200)
      const host = requireHost()
      let receipt: { childId: string; result?: Promise<unknown> }
      try {
        receipt = await host.startActivation({
          provider: 'spawn',
          label,
          parent: input.parent,
          prompt: [{ type: 'text', text: input.prompt }],
          childId: input.childId,
          ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
          ...(input.agentOptions === undefined ? {} : { agentOptions: input.agentOptions }),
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
      return { childId: input.childId }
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
  }
}
