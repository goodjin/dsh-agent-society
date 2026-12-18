import { describe, expect, it, vi } from 'vitest'

import {
  createSessionLifecycle,
  type SessionLifecycle,
  type SessionQueryFace,
  type StartActivationInput,
  type SubagentsFace,
} from '../src/society/session-lifecycle.ts'

type StartSpec = Parameters<SubagentsFace['startActivation']>[0]
type InterruptAuthority = Parameters<NonNullable<SubagentsFace['interrupt']>>[1]

interface SentMessage {
  sender: unknown
  targetId: string
  content: string
  signal: AbortSignal
}

/** 本地假宿主：不依赖 WP4 的 tests/helpers/harness.ts，避免并行期文件所有权冲突。 */
class FakeSubagents implements SubagentsFace {
  readonly activations: StartSpec[] = []
  readonly messages: SentMessage[] = []
  readonly interrupts: Array<{ targetSessionId: string; authority: InterruptAuthority }> = []
  readonly drains: Array<{ parent: unknown; childIds: string[] }> = []
  readonly order: string[] = []
  startError: Error | undefined
  sendError: Error | undefined
  interruptError: Error | undefined
  drainError: Error | undefined
  echoChildId: ((spec: StartSpec) => string) | undefined
  resultFactory: (() => Promise<unknown>) | undefined
  private messageSeq = 0

  async startActivation(spec: StartSpec): Promise<{ childId: string; result?: Promise<unknown> }> {
    this.activations.push(spec)
    if (typeof spec.label !== 'string' || spec.label === '') {
      throw new Error('session event "subagent/descriptor" carries non-JSON-serializable data')
    }
    if (this.startError !== undefined) throw this.startError
    const result = this.resultFactory?.()
    return {
      childId: this.echoChildId?.(spec) ?? spec.childId,
      ...(result === undefined ? {} : { result }),
    }
  }

  async sendMessage(
    sender: unknown,
    targetId: string,
    content: Array<{ type: 'text'; text: string }>,
    options: { signal: AbortSignal },
  ): Promise<string> {
    this.messages.push({ sender, targetId, content: content.map((block) => block.text).join(''), signal: options.signal })
    if (this.sendError !== undefined) throw this.sendError
    this.messageSeq += 1
    return `msg-${this.messageSeq}`
  }

  async interrupt(targetSessionId: string, authority: InterruptAuthority): Promise<void> {
    this.order.push('interrupt')
    this.interrupts.push({ targetSessionId, authority })
    if (this.interruptError !== undefined) throw this.interruptError
  }

  async drainChildren(parent: unknown, childIds: readonly string[]): Promise<void> {
    this.order.push('drain')
    this.drains.push({ parent, childIds: [...childIds] })
    if (this.drainError !== undefined) throw this.drainError
  }
}

class FakeSessionQuery implements SessionQueryFace {
  readonly calls: string[] = []
  readonly surfaces = new Map<string, unknown[]>()
  error: Error | undefined
  result: unknown

  async readSurface(sessionId: string): Promise<{ events: unknown[] }> {
    this.calls.push(sessionId)
    if (this.error !== undefined) throw this.error
    if (this.result !== undefined) return this.result as { events: unknown[] }
    return { events: this.surfaces.get(sessionId) ?? [] }
  }
}

function lifecycle(host: SubagentsFace | undefined, sessionQuery?: SessionQueryFace): SessionLifecycle {
  return createSessionLifecycle({ subagents: () => host, sessionQuery: () => sessionQuery })
}

function minimalHost(base: FakeSubagents): SubagentsFace {
  return {
    startActivation: base.startActivation.bind(base),
    sendMessage: base.sendMessage.bind(base),
  }
}

describe('SessionLifecycle · 启动与消息', () => {
  it('启动：固定 spawn，透传 label、childId、cwd、agentPreset、signal，结果回 parent', async () => {
    const host = new FakeSubagents()
    const parent = { id: 'root' }
    const signal = new AbortController().signal

    const result = await lifecycle(host).startActivation({
      parent,
      prompt: '开工',
      label: '编码员·root',
      childId: 'sroot-coder-1',
      cwd: '/repo',
      agentPreset: 'agent-society-member',
      signal,
    })

    expect(result).toEqual({ childId: 'sroot-coder-1' })
    expect(host.activations).toEqual([
      {
        provider: 'spawn',
        label: '编码员·root',
        parent,
        prompt: [{ type: 'text', text: '开工' }],
        childId: 'sroot-coder-1',
        cwd: '/repo',
        agentPreset: 'agent-society-member',
        signal,
        delivery: 'parent',
      },
    ])
  })

  it('label / childId 非法：碰宿主之前报 INVALID_INPUT', async () => {
    const host = new FakeSubagents()
    const missing = { parent: {}, prompt: 'p', childId: 'c' } as unknown as StartActivationInput

    await expect(lifecycle(host).startActivation(missing)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(lifecycle(host).startActivation({ parent: {}, prompt: 'p', childId: ' ', label: 'l' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    expect(host.activations).toEqual([])
  })

  it('宿主不可用：启动与发消息明确报 HOST_UNAVAILABLE', async () => {
    await expect(
      lifecycle(undefined).startActivation({ parent: {}, prompt: 'p', childId: 'c', label: 'l' }),
    ).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' })
    await expect(lifecycle(undefined).sendMessage({ sender: {}, targetId: 'c', content: 'x' })).rejects.toMatchObject({
      code: 'HOST_UNAVAILABLE',
    })
  })

  it('宿主启动抛错：包成 HOST_ERROR 并保留原因', async () => {
    const host = new FakeSubagents()
    host.startError = new Error('DUPLICATE_CHILD')

    await expect(
      lifecycle(host).startActivation({ parent: {}, prompt: 'p', childId: 'c', label: 'l' }),
    ).rejects.toMatchObject({ code: 'HOST_ERROR', cause: host.startError })
  })

  it('回执 childId 与预分配不一致：HOST_ERROR', async () => {
    const host = new FakeSubagents()
    host.echoChildId = () => '另一个会话'

    await expect(
      lifecycle(host).startActivation({ parent: {}, prompt: 'p', childId: 'c', label: 'l' }),
    ).rejects.toMatchObject({ code: 'HOST_ERROR' })
  })

  it('子会话最终结果的 rejection 被接住，不变成未处理拒绝', async () => {
    const host = new FakeSubagents()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    host.resultFactory = () => Promise.reject(new Error('子会话崩了'))

    try {
      await expect(
        lifecycle(host).startActivation({ parent: {}, prompt: 'p', childId: 'c', label: 'l' }),
      ).resolves.toEqual({ childId: 'c' })
      await new Promise((resolve) => setImmediate(resolve))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('子会话崩了'))
    } finally {
      warn.mockRestore()
    }
  })

  it('发消息：按宿主契约调用，返回 messageId', async () => {
    const host = new FakeSubagents()
    const sender = { id: 'root' }
    const signal = new AbortController().signal

    const result = await lifecycle(host).sendMessage({ sender, targetId: 'sroot-coder-1', content: '继续', signal })

    expect(result).toEqual({ messageId: 'msg-1' })
    expect(host.messages).toEqual([{ sender, targetId: 'sroot-coder-1', content: '继续', signal }])
  })

  it('发消息失败：包成 HOST_ERROR', async () => {
    const host = new FakeSubagents()
    host.sendError = new Error('会话已结束')

    await expect(lifecycle(host).sendMessage({ sender: {}, targetId: 'c', content: 'x' })).rejects.toMatchObject({
      code: 'HOST_ERROR',
      cause: host.sendError,
    })
  })
})

describe('SessionLifecycle · rootAgent 代转', () => {
  it('登记与读取 Root 句柄；后登记覆盖先登记', () => {
    const lc = lifecycle(undefined)
    const first = { id: 'root-first' }
    const second = { id: 'root-second' }

    expect(lc.getRootHandle('root-1')).toBeUndefined()
    lc.registerRootHandle('root-1', first)
    expect(lc.getRootHandle('root-1')).toBe(first)
    lc.registerRootHandle('root-1', second)
    expect(lc.getRootHandle('root-1')).toBe(second)
    expect(lc.getRootHandle('root-2')).toBeUndefined()
  })

  it('relayMemberMessage 以 rootAgent 为 sender 投递给目标成员', async () => {
    const host = new FakeSubagents()
    const lc = lifecycle(host)
    const rootAgent = { id: 'root-1' }
    const signal = new AbortController().signal
    lc.registerRootHandle('root-1', rootAgent)

    await expect(
      lc.relayMemberMessage({ rootSessionId: 'root-1', targetChildId: 'sroot-coder-2', content: '提案', signal }),
    ).resolves.toEqual({ messageId: 'msg-1' })
    expect(host.messages).toEqual([{ sender: rootAgent, targetId: 'sroot-coder-2', content: '提案', signal }])
  })

  it('rootAgent 缺失：抛 HOST_UNAVAILABLE，且不调用宿主', async () => {
    const host = new FakeSubagents()
    const lc = lifecycle(host)

    await expect(
      lc.relayMemberMessage({ rootSessionId: 'root-1', targetChildId: 'sroot-coder-2', content: '提案' }),
    ).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' })
    expect(host.messages).toEqual([])
  })

  it('代转投递失败：保留 HOST_ERROR，不静默吞错', async () => {
    const host = new FakeSubagents()
    host.sendError = new Error('目标不可达')
    const lc = lifecycle(host)
    lc.registerRootHandle('root-1', { id: 'root-1' })

    await expect(
      lc.relayMemberMessage({ rootSessionId: 'root-1', targetChildId: 'sroot-coder-2', content: '提案' }),
    ).rejects.toMatchObject({ code: 'HOST_ERROR', cause: host.sendError })
  })
})

describe('SessionLifecycle · 下线清理', () => {
  it('retireMember 依次 interrupt 与 drainChildren，并聚合结果', async () => {
    const host = new FakeSubagents()
    const parent = { id: 'root-1' }

    const result = await lifecycle(host).retireMember({ parent, childId: 'sroot-coder-1' })

    expect(result).toEqual({ interrupted: true, drained: true, warnings: [] })
    expect(host.order).toEqual(['interrupt', 'drain'])
    expect(host.interrupts).toEqual([
      { targetSessionId: 'sroot-coder-1', authority: { kind: 'ancestor', agent: parent } },
    ])
    expect(host.drains).toEqual([{ parent, childIds: ['sroot-coder-1'] }])
  })

  it('宿主缺少 interrupt / drainChildren：不崩，warnings 如实说明', async () => {
    const host = new FakeSubagents()

    const result = await lifecycle(minimalHost(host)).retireMember({ parent: { id: 'root-1' }, childId: 'sroot-coder-1' })

    expect(result).toEqual({
      interrupted: false,
      drained: false,
      warnings: [
        '宿主不支持 interrupt，成员 sroot-coder-1 未能中断',
        '宿主不支持 drainChildren，成员 sroot-coder-1 的执行句柄未能释放',
      ],
    })
  })

  it('宿主只缺 drainChildren：保留 interrupt 结果并报告警告', async () => {
    const base = new FakeSubagents()
    const host: SubagentsFace = {
      startActivation: base.startActivation.bind(base),
      sendMessage: base.sendMessage.bind(base),
      interrupt: base.interrupt.bind(base),
    }

    const result = await lifecycle(host).retireMember({ parent: { id: 'root-1' }, childId: 'sroot-coder-1' })

    expect(result.interrupted).toBe(true)
    expect(result.drained).toBe(false)
    expect(result.warnings).toEqual(['宿主不支持 drainChildren，成员 sroot-coder-1 的执行句柄未能释放'])
    expect(base.order).toEqual(['interrupt'])
  })

  it('清理方法抛错：继续下一步，错误进入 warnings', async () => {
    const host = new FakeSubagents()
    host.interruptError = new Error('interrupt failed')
    host.drainError = new Error('drain failed')

    const result = await lifecycle(host).retireMember({ parent: { id: 'root-1' }, childId: 'sroot-coder-1' })

    expect(result.interrupted).toBe(false)
    expect(result.drained).toBe(false)
    expect(result.warnings).toEqual([
      '中断成员 sroot-coder-1 失败：interrupt failed',
      '释放成员 sroot-coder-1 的执行句柄失败：drain failed',
    ])
    expect(host.order).toEqual(['interrupt', 'drain'])
  })

  it('整个子代理服务不可用：retireMember 明确报 HOST_UNAVAILABLE', async () => {
    await expect(
      lifecycle(undefined).retireMember({ parent: { id: 'root-1' }, childId: 'sroot-coder-1' }),
    ).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' })
  })
})

describe('SessionLifecycle · readSurface', () => {
  const event = {
    seq: 1,
    type: 'user/message',
    data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '在吗' }] },
  }

  it('以方法形式调用宿主 sessionQuery，返回事件列表', async () => {
    const query = new FakeSessionQuery()
    query.surfaces.set('s1', [event])
    const lc = lifecycle(undefined, query)

    await expect(lc.readSurface({ sessionId: 's1' })).resolves.toEqual({ events: [event] })
    expect(query.calls).toEqual(['s1'])
  })

  it('服务不可用 → HOST_UNAVAILABLE', async () => {
    await expect(lifecycle(undefined).readSurface({ sessionId: 's1' })).rejects.toMatchObject({
      code: 'HOST_UNAVAILABLE',
    })
  })

  it('宿主抛错或返回形状不对 → HOST_ERROR', async () => {
    const query = new FakeSessionQuery()
    const lc = lifecycle(undefined, query)
    query.error = new Error('会话已不存在')

    const thrown = (await lc.readSurface({ sessionId: 's1' }).catch((error: unknown) => error)) as {
      code?: string
      cause?: unknown
    }
    expect(thrown).toMatchObject({ code: 'HOST_ERROR' })
    expect(thrown.cause).toBe(query.error)

    query.error = undefined
    for (const bad of [{ events: '不是数组' }, { events: [{ seq: 'x', type: 'user/message' }] }, null, {}]) {
      query.result = bad
      await expect(lc.readSurface({ sessionId: 's1' })).rejects.toMatchObject({ code: 'HOST_ERROR' })
    }
  })
})
