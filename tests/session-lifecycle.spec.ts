import { describe, expect, it, vi } from 'vitest'

import { createSessionLifecycle, type StartActivationInput } from '../src/society/session-lifecycle.ts'
import { FakeSessionQuery, FakeSubagents, type StartSpec } from './helpers/harness.ts'

function lifecycle(host: FakeSubagents | undefined) {
  return createSessionLifecycle({ subagents: () => host })
}

describe('SessionLifecycle', () => {
  it('启动：label 与 childId 顶层透传，spawn 后端，单个文本块，结果回 parent', async () => {
    const host = new FakeSubagents()
    const signal = new AbortController().signal
    const result = await lifecycle(host).startActivation({
      parent: { id: 'parent' },
      prompt: '开工',
      childId: 't1-coder-1',
      label: '编码员·t1',
      signal,
    })

    expect(result).toEqual({ childId: 't1-coder-1' })
    expect(host.activations).toEqual([
      {
        provider: 'spawn',
        label: '编码员·t1',
        parent: { id: 'parent' },
        prompt: [{ type: 'text', text: '开工' }],
        childId: 't1-coder-1',
        signal,
        delivery: 'parent',
      },
    ])
  })

  it('label 不是字符串：碰宿主之前就报 INVALID_INPUT', async () => {
    const host = new FakeSubagents()
    // 绕过类型故意漏传 label：真实宿主上这会让启动必失败（写子会话档案时抛错）。
    const missing = { parent: {}, prompt: 'p', childId: 'c' } as unknown as StartActivationInput
    await expect(lifecycle(host).startActivation(missing)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      lifecycle(host).startActivation({ parent: {}, prompt: 'p', childId: 'c', label: ' ' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(host.activations).toEqual([])
  })

  it('假宿主自己把关：label 缺失时像真实宿主一样抛错', async () => {
    const host = new FakeSubagents()
    const spec = { provider: 'spawn', parent: {}, prompt: [{ type: 'text', text: 'p' }], childId: 'c', delivery: 'parent' }
    await expect(host.startActivation(spec as unknown as StartSpec)).rejects.toThrow('non-JSON-serializable')
  })

  it('宿主不可用：明确报 HOST_UNAVAILABLE', async () => {
    await expect(
      lifecycle(undefined).startActivation({ parent: {}, prompt: 'p', childId: 'c', label: 'l' }),
    ).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' })
    await expect(lifecycle(undefined).sendMessage({ sender: {}, childId: 'c', content: 'x' })).rejects.toMatchObject({
      code: 'HOST_UNAVAILABLE',
    })
  })

  it('宿主抛错：包成 HOST_ERROR 并保留原始原因', async () => {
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

    await expect(
      lifecycle(host).startActivation({ parent: {}, prompt: 'p', childId: 'c', label: 'l' }),
    ).resolves.toEqual({ childId: 'c' })
    await new Promise((resolve) => setImmediate(resolve))

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('子会话崩了'))
    warn.mockRestore()
  })

  it('续投：按宿主契约的四参形式调用，返回 messageId', async () => {
    const host = new FakeSubagents()
    const signal = new AbortController().signal
    const result = await lifecycle(host).sendMessage({
      sender: { id: 'parent' },
      childId: 't1-coder-1',
      content: '继续',
      signal,
    })

    expect(result).toEqual({ messageId: 'msg-1' })
    expect(host.messages).toEqual([{ sender: { id: 'parent' }, childId: 't1-coder-1', content: '继续', signal }])
  })

  it('续投失败：包成 HOST_ERROR', async () => {
    const host = new FakeSubagents()
    host.sendError = new Error('会话已结束')
    await expect(
      lifecycle(host).sendMessage({ sender: {}, childId: 'c', content: 'x' }),
    ).rejects.toMatchObject({ code: 'HOST_ERROR' })
  })
})


describe('SessionLifecycle · fork（M2.5）', () => {
  it('fork：顶层 provider 传 fork；不带预设时返回值只有 childId', async () => {
    const host = new FakeSubagents()
    const result = await lifecycle(host).startActivation({
      parent: { id: 'parent' },
      prompt: '接手',
      childId: 't1-coder-2',
      label: '编码员·t1',
      mode: 'fork',
    })

    expect(result).toEqual({ childId: 't1-coder-2' })
    const spec = host.activations[0]!
    expect(spec.provider).toBe('fork')
    expect(spec.agentPreset).toBeUndefined()
    expect(spec.agentOptions).toBeUndefined()
    expect(spec.label).toBe('编码员·t1')
    expect(spec.childId).toBe('t1-coder-2')
  })

  it('fork：预设项被去掉并记入 ignored（宿主对 fork 带 preset 会拒；这里主动去掉，不静默丢）', async () => {
    const host = new FakeSubagents()
    const result = await lifecycle(host).startActivation({
      parent: { id: 'parent' },
      prompt: '接手',
      childId: 'c',
      label: 'l',
      mode: 'fork',
      agentPreset: { id: 'p' },
      agentOptions: { agentPreset: { id: 'p2' }, model: 'm' },
    })

    expect(result).toEqual({ childId: 'c', ignored: ['agentPreset', 'agentOptions.agentPreset'] })
    const spec = host.activations[0]!
    expect(spec.provider).toBe('fork')
    expect(spec.agentPreset).toBeUndefined()
    expect(spec.agentOptions).toEqual({ model: 'm' })
  })

  it('spawn：预设项原样透传，返回值不多出 ignored', async () => {
    const host = new FakeSubagents()
    const result = await lifecycle(host).startActivation({
      parent: { id: 'parent' },
      prompt: '开工',
      childId: 'c',
      label: 'l',
      agentPreset: { id: 'p' },
      agentOptions: { agentPreset: { id: 'p2' }, model: 'm' },
    })

    expect(result).toEqual({ childId: 'c' })
    const spec = host.activations[0]!
    expect(spec.provider).toBe('spawn')
    expect(spec.agentPreset).toEqual({ id: 'p' })
    expect(spec.agentOptions).toEqual({ agentPreset: { id: 'p2' }, model: 'm' })
  })

  it('未知 mode：INVALID_INPUT，不碰宿主', async () => {
    const host = new FakeSubagents()
    const bad = { parent: {}, prompt: 'p', childId: 'c', label: 'l', mode: 'teleport' } as unknown as StartActivationInput
    await expect(lifecycle(host).startActivation(bad)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(host.activations).toEqual([])
  })
})

describe('SessionLifecycle · readSurface（M2.5）', () => {
  const event = {
    seq: 1,
    type: 'user/message',
    data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '在吗' }] },
  }

  it('以方法形式调用宿主 sessionQuery，返回事件列表', async () => {
    const query = new FakeSessionQuery()
    query.surfaces.set('s1', [event])
    const lc = createSessionLifecycle({ subagents: () => undefined, sessionQuery: () => query })

    await expect(lc.readSurface({ sessionId: 's1' })).resolves.toEqual({ events: [event] })
    expect(query.calls).toEqual(['s1'])
  })

  it('服务不可用 → HOST_UNAVAILABLE', async () => {
    await expect(
      createSessionLifecycle({ subagents: () => undefined }).readSurface({ sessionId: 's1' }),
    ).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' })
  })

  it('宿主抛错 → HOST_ERROR（带 cause）；返回形状不对 → HOST_ERROR', async () => {
    const query = new FakeSessionQuery()
    const lc = createSessionLifecycle({ subagents: () => undefined, sessionQuery: () => query })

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
