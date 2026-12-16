import { describe, expect, it, vi } from 'vitest'

import { createSessionLifecycle, type StartActivationInput } from '../src/society/session-lifecycle.ts'
import { FakeSubagents, type StartSpec } from './helpers/harness.ts'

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
