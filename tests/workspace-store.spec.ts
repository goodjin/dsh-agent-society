import { describe, expect, it } from 'vitest'

import {
  contextPathOf,
  createWorkspaceStore,
  validateRootSessionId,
  workspaceDirOf,
  workspaceMetaPathOf,
} from '../src/society/workspace-store.ts'
import type { RenderSharedContext, WorkspaceMeta } from '../src/society/types.ts'
import { MemoryFs } from './helpers/memory-fs.ts'

const DATA = '/data'
const PROJECT = '/project'
const ROOT = 'session-abc12345-0000-0000-0000-000000000000'
const META = workspaceMetaPathOf(PROJECT, ROOT)
const CONTEXT = contextPathOf(PROJECT, ROOT)
const INDEX = `${DATA}/workspaces-index.json`

function setup() {
  const fs = new MemoryFs()
  let clock = 1000
  const renders: Array<{ rootSessionId: string; contextVersion: number; body?: string }> = []
  const render: RenderSharedContext = (ws: WorkspaceMeta, body) => {
    renders.push({ rootSessionId: ws.rootSessionId, contextVersion: ws.contextVersion, body })
    return `shared:${ws.workspaceDir}@${ws.contextVersion}\n${body ?? ''}`
  }
  const store = createWorkspaceStore(DATA, { fs, now: () => (clock += 1), render })
  return { fs, store, renders }
}

describe('WorkspaceStore', () => {
  it('ensure 幂等：重复调用返回同一份元信息，不重写、不刷新 createdAt', async () => {
    const { fs, store } = setup()
    const first = await store.ensure(ROOT, PROJECT)
    expect(first).toMatchObject({
      rootSessionId: ROOT,
      projectDir: PROJECT,
      workspaceDir: workspaceDirOf(PROJECT, ROOT),
      contextVersion: 0,
    })
    expect(first.workspaceDir).toBe(`/project/.agent-society/${ROOT}`)
    expect(fs.files.has(META)).toBe(true)
    expect(fs.files.has(INDEX)).toBe(true)

    const before = new Map(fs.files)
    const second = await store.ensure(ROOT, PROJECT)
    expect(second).toEqual(first)
    expect(fs.files).toEqual(before)
    expect(fs.tempFiles()).toEqual([])
    expect((await store.list()).length).toBe(1)
  })

  it('同一 rootSessionId 绑定到另一个 projectDir 时抛 CONFLICT', async () => {
    const { store } = setup()
    await store.ensure(ROOT, PROJECT)
    await expect(store.ensure(ROOT, '/other')).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await store.get(ROOT)).toMatchObject({ projectDir: PROJECT })
  })

  it('ensure 写索引失败时撤掉刚写的 workspace.json，不留孤儿', async () => {
    const { fs, store } = setup()
    fs.failRename = (_from, to) => to === INDEX
    await expect(store.ensure(ROOT, PROJECT)).rejects.toMatchObject({ code: 'IO_ERROR' })
    expect(fs.files.has(META)).toBe(false)
    expect(fs.tempFiles()).toEqual([])
    fs.failRename = undefined
    const created = await store.ensure(ROOT, PROJECT)
    expect(created.contextVersion).toBe(0)
  })

  it('get / list：未登记抛 NOT_FOUND，列表按 createdAt 升序且读取权威元数据', async () => {
    const { store } = setup()
    await expect(store.get('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const a = await store.ensure('root-a', '/pa')
    const b = await store.ensure('root-b', '/pb')
    expect(await store.get('root-a')).toEqual(a)
    expect((await store.list()).map((w) => w.rootSessionId)).toEqual(['root-a', 'root-b'])

    await store.updateContext('root-a', '公共上下文')
    const listed = await store.list()
    expect(listed.map((w) => w.rootSessionId)).toEqual(['root-a', 'root-b'])
    expect(listed[0]!.contextVersion).toBe(1)
    expect(listed[1]!.contextVersion).toBe(0)
    expect(b.createdAt).toBeGreaterThan(a.createdAt)
  })

  it('rootSessionId 路径穿越被拒：.. 与路径分隔符都不能进入路径', async () => {
    const { fs, store } = setup()
    for (const bad of ['../evil', 'a/b', 'a\\b', '..', '.', 'x..y', '', '  ', 'a\u0000b']) {
      await expect(store.ensure(bad, PROJECT)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }
    expect(fs.files.size).toBe(0)
    expect(() => validateRootSessionId('../evil')).toThrow()
    await expect(store.get('../evil')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(store.updateContext('a/b', 'x')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(store.sharedContext('a/b')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('updateContext：内容变化才 contextVersion +1，只增不减；相同内容不写盘', async () => {
    const { fs, store } = setup()
    await store.ensure(ROOT, PROJECT)
    expect(await store.readContext(ROOT)).toBe('')

    const v1 = await store.updateContext(ROOT, '第一版')
    expect(v1.contextVersion).toBe(1)
    expect(await store.readContext(ROOT)).toBe('第一版')
    expect(fs.files.get(CONTEXT)).toBe('第一版')

    const same = await store.updateContext(ROOT, '第一版')
    expect(same.contextVersion).toBe(1)

    const v2 = await store.updateContext(ROOT, '第二版')
    expect(v2.contextVersion).toBe(2)

    // 空串表示清空，同样算内容变化。
    const v3 = await store.updateContext(ROOT, '')
    expect(v3.contextVersion).toBe(3)
    expect(await store.readContext(ROOT)).toBe('')
    expect(fs.files.get(META)).toContain('"contextVersion": 3')
    expect(fs.tempFiles()).toEqual([])
  })

  it('updateContext 的 guard 在写盘前执行：抛错则不写、不升版本；能看到当前内容', async () => {
    const { fs, store } = setup()
    await store.ensure(ROOT, PROJECT)
    await store.updateContext(ROOT, '旧内容')
    const before = fs.files.get(META)
    const seen: Array<{ version: number; current: string }> = []

    await expect(
      store.updateContext(ROOT, '新内容', (meta, current) => {
        seen.push({ version: meta.contextVersion, current })
        throw Object.assign(new Error('拒绝'), { code: 'FORBIDDEN' })
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(seen).toEqual([{ version: 1, current: '旧内容' }])
    expect(fs.files.get(META)).toBe(before)
    expect(await store.readContext(ROOT)).toBe('旧内容')
  })

  it('updateContext 写元信息失败时回滚 context.md，版本与内容保持一致', async () => {
    const { fs, store } = setup()
    await store.ensure(ROOT, PROJECT)
    await store.updateContext(ROOT, '旧内容')
    fs.failRename = (_from, to) => to === META
    await expect(store.updateContext(ROOT, '新内容')).rejects.toMatchObject({ code: 'IO_ERROR' })
    fs.failRename = undefined
    expect(await store.readContext(ROOT)).toBe('旧内容')
    expect((await store.get(ROOT)).contextVersion).toBe(1)
    expect(fs.tempFiles()).toEqual([])
  })

  it('sharedContext：按 rootSessionId@contextVersion 缓存，版本不变不重新渲染', async () => {
    const { store, renders } = setup()
    await store.ensure(ROOT, PROJECT)

    const first = await store.sharedContext(ROOT)
    expect(first.contextVersion).toBe(0)
    expect(first.text).toBe(`shared:/project/.agent-society/${ROOT}@0\n`)
    expect(renders).toHaveLength(1)
    expect(renders[0]!.body).toBeUndefined()

    const again = await store.sharedContext(ROOT)
    expect(again).toEqual(first)
    expect(renders).toHaveLength(1)

    await store.updateContext(ROOT, '宪章正文')
    const updated = await store.sharedContext(ROOT)
    expect(updated.contextVersion).toBe(1)
    expect(updated.text).toBe(`shared:/project/.agent-society/${ROOT}@1\n宪章正文`)
    expect(renders).toHaveLength(2)
    expect(renders[1]!.body).toBe('宪章正文')

    // 版本回到同一 key 时（再次读）仍不重渲染。
    await store.updateContext(ROOT, '宪章正文')
    expect(await store.sharedContext(ROOT)).toEqual(updated)
    expect(renders).toHaveLength(2)
  })

  it('空工作空间的 contextVersion 只增不减：多实例共享同一落盘状态', async () => {
    const fs = new MemoryFs()
    const a = createWorkspaceStore(DATA, { fs, render: () => 'x' })
    await a.ensure(ROOT, PROJECT)
    await a.updateContext(ROOT, 'a')
    const b = createWorkspaceStore(DATA, { fs, render: () => 'x' })
    expect((await b.get(ROOT)).contextVersion).toBe(1)
    await b.updateContext(ROOT, 'b')
    expect((await a.get(ROOT)).contextVersion).toBe(2)
  })
})
