import { describe, expect, it } from 'vitest'

import {
  createTeamRegistry,
  formatChildId,
  rootShortId,
  roleKeyOf,
  teamShardPathOf,
} from '../src/society/team-registry.ts'
import type { InlineRoleSnapshot } from '../src/society/types.ts'
import { MemoryFs } from './helpers/memory-fs.ts'

const DATA = '/data'
const PROJECT = '/project'
const ROOT = 'session-d4e26051-6937-4e68-b277-7e0a89ebf9d7'
const SHORT = 'd4e26051'
const ROLE: InlineRoleSnapshot = { roleId: 'coder-abc123', name: '编码员', description: '写代码', promptBody: '按规格实现。' }
const ROLE_KEY = 'coder-abc123'
const SHARD = teamShardPathOf(PROJECT, ROOT)
const INDEX = `${DATA}/members-index.json`

function setup() {
  const fs = new MemoryFs()
  let clock = 1000
  const registry = createTeamRegistry(DATA, { fs, now: () => (clock += 1) })
  return { fs, registry }
}

describe('TeamRegistry', () => {
  it('childId 格式：s<rootShortId>-<roleKey>-<seq>，reserve 同时落分片与全局索引', async () => {
    const { fs, registry } = setup()
    const binding = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })

    expect(rootShortId(ROOT)).toBe(SHORT)
    expect(roleKeyOf(ROLE)).toBe(ROLE_KEY)
    expect(binding.childId).toBe(`s${SHORT}-${ROLE_KEY}-1`)
    expect(binding.childId).toBe(formatChildId(ROOT, ROLE_KEY, 1))
    expect(binding).toMatchObject({
      childId: `s${SHORT}-${ROLE_KEY}-1`,
      rootSessionId: ROOT,
      projectDir: PROJECT,
      role: ROLE,
      phase: 'reserved',
      seq: 1,
    })
    expect(binding.sourceMemberId).toBeUndefined()

    const shard = fs.json(SHARD) as {
      sequences: Record<string, number>
      members: Record<string, unknown>
    }
    expect(shard.sequences[ROLE_KEY]).toBe(1)
    expect(shard.members[binding.childId]).toEqual(binding)
    const index = fs.json(INDEX) as { members: Record<string, unknown> }
    expect(index.members[binding.childId]).toEqual(binding)
    expect(await registry.get(binding.childId)).toEqual(binding)
    expect(fs.tempFiles()).toEqual([])
  })

  it('内联角色（无 roleId）用角色名派生 roleKey；sourceMemberId 可选记录', async () => {
    const { registry } = setup()
    const inline: InlineRoleSnapshot = { name: 'Reviewer', description: '', promptBody: '只读评审。' }
    const binding = await registry.reserve({
      rootSessionId: ROOT,
      projectDir: PROJECT,
      role: inline,
      sourceMemberId: `s${SHORT}-coder-abc123-1`,
    })
    expect(binding.childId).toMatch(new RegExp(`^s${SHORT}-.+?-1$`))
    expect(binding.sourceMemberId).toBe(`s${SHORT}-coder-abc123-1`)
    expect(binding.role).toEqual(inline)
  })

  it('序号按 workspace + roleKey 单调递增、只增不退：release / retire 都不回退', async () => {
    const { registry } = setup()
    const a1 = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    const a2 = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    expect([a1.seq, a2.seq]).toEqual([1, 2])

    // 撤销预留：只删这一行，序号不回退。
    expect(await registry.release(a1.childId)).toBe(true)
    expect(await registry.get(a1.childId)).toBeUndefined()
    const a3 = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    expect(a3.seq).toBe(3)
    expect(a3.childId).toBe(`s${SHORT}-${ROLE_KEY}-3`)

    // 下线也不回退。
    await registry.markStarted(a2.childId)
    await registry.retire(a2.childId, '完成')
    const a4 = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    expect(a4.seq).toBe(4)

    // 换一个 roleKey 从 1 开始。
    const other = await registry.reserve({
      rootSessionId: ROOT,
      projectDir: PROJECT,
      role: { name: '评审员', description: '评审', promptBody: '只读评审。' },
    })
    expect(other.seq).toBe(1)
    expect(other.childId.startsWith(`s${SHORT}-`)).toBe(true)
    expect(other.childId).not.toContain(ROLE_KEY)

    // 换一个工作空间从 1 开始。
    const otherRoot = 'session-ffff0000-1111-2222-3333-444455556666'
    const b1 = await registry.reserve({ rootSessionId: otherRoot, projectDir: '/other', role: ROLE })
    expect(b1.seq).toBe(1)
    expect(b1.childId).toBe('sffff0000-coder-abc123-1')
  })

  it('release 只允许撤销 reserved：active / retired 抛 CONFLICT，不存在返回 false', async () => {
    const { registry } = setup()
    const b = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    await registry.markStarted(b.childId)
    await expect(registry.release(b.childId)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await registry.release('查无此人')).toBe(false)

    await registry.retire(b.childId)
    await expect(registry.release(b.childId)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await registry.get(b.childId)).toMatchObject({ phase: 'retired' })
  })

  it('markStarted：reserved → active；重复调用幂等；retired 抛 CONFLICT；不存在抛 NOT_FOUND', async () => {
    const { registry } = setup()
    const b = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    const started = await registry.markStarted(b.childId)
    expect(started.phase).toBe('active')
    expect(await registry.markStarted(b.childId)).toEqual(started)
    expect(await registry.get(b.childId)).toMatchObject({ phase: 'active' })

    await registry.retire(b.childId, '下线')
    await expect(registry.markStarted(b.childId)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(registry.markStarted('查无此人')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('retire 幂等：记录 retiredAt 与原因，重复调用原样返回、不改时间戳', async () => {
    const { registry } = setup()
    const b = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    await registry.markStarted(b.childId)

    const first = await registry.retire(b.childId, '  任务完成  ')
    expect(first.phase).toBe('retired')
    expect(first.retiredReason).toBe('任务完成')
    expect(typeof first.retiredAt).toBe('number')

    const second = await registry.retire(b.childId, '别的原因')
    expect(second).toEqual(first)
    expect(second.retiredAt).toBe(first.retiredAt)
    expect(second.retiredReason).toBe('任务完成')
    expect(await registry.get(b.childId)).toEqual(first)

    await expect(registry.retire('查无此人')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('retire 的 guard 在写盘前执行：抛错则成员保持原阶段', async () => {
    const { registry } = setup()
    const b = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    await registry.markStarted(b.childId)
    await expect(
      registry.retire(b.childId, '下线', () => {
        throw Object.assign(new Error('不是 Root'), { code: 'FORBIDDEN' })
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(await registry.get(b.childId)).toMatchObject({ phase: 'active' })
    expect((await registry.get(b.childId))?.retiredAt).toBeUndefined()
  })

  it('reserve 的 guard 在写盘前执行：抛错则不预留、不消耗序号', async () => {
    const { fs, registry } = setup()
    await expect(
      registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE }, () => {
        throw Object.assign(new Error('拒绝'), { code: 'FORBIDDEN' })
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(fs.files.size).toBe(0)
    const b = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    expect(b.seq).toBe(1)
  })

  it('索引写失败回滚分片：分片不留成员行，序号仍已消耗；索引无该行', async () => {
    const { fs, registry } = setup()
    fs.failRename = (_from, to) => to === INDEX
    await expect(
      registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE }),
    ).rejects.toMatchObject({ code: 'IO_ERROR' })
    fs.failRename = undefined

    const shard = fs.json(SHARD) as {
      sequences: Record<string, number>
      members: Record<string, unknown>
    }
    expect(shard.members).toEqual({})
    expect(shard.sequences[ROLE_KEY]).toBe(1)
    const index = fs.json(INDEX)
    expect(index === undefined || Object.keys((index as { members: Record<string, unknown> }).members).length === 0).toBe(true)
    expect(fs.tempFiles()).toEqual([])

    // 重试成功，序号前进到 2，不复用 childId。
    const retried = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    expect(retried.seq).toBe(2)
    expect(retried.childId).toBe(`s${SHORT}-${ROLE_KEY}-2`)
    expect((await registry.listAll()).map((row) => row.childId)).toEqual([retried.childId])
  })

  it('listByWorkspace / listActiveByWorkspace / listAll 按阶段与工作空间过滤', async () => {
    const { registry } = setup()
    const otherRoot = 'session-ffff0000-1111-2222-3333-444455556666'
    const a = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    const b = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    const c = await registry.reserve({ rootSessionId: ROOT, projectDir: PROJECT, role: ROLE })
    const d = await registry.reserve({ rootSessionId: otherRoot, projectDir: '/other', role: ROLE })
    await registry.markStarted(b.childId)
    await registry.markStarted(c.childId)
    await registry.retire(c.childId, '结束')
    await registry.markStarted(d.childId)

    expect((await registry.listByWorkspace(ROOT)).map((row) => row.childId)).toEqual([
      a.childId,
      b.childId,
      c.childId,
    ])
    expect((await registry.listByWorkspace(ROOT)).map((row) => row.phase)).toEqual(['reserved', 'active', 'retired'])
    expect((await registry.listActiveByWorkspace(ROOT)).map((row) => row.childId)).toEqual([b.childId])
    expect((await registry.listByWorkspace(otherRoot)).map((row) => row.childId)).toEqual([d.childId])
    expect(await registry.listByWorkspace('session-none')).toEqual([])
    expect((await registry.listAll()).map((row) => row.childId)).toEqual([
      a.childId,
      b.childId,
      c.childId,
      d.childId,
    ])
  })

  it('非法输入被拒：路径穿越的 rootSessionId / 空角色名 / 空 childId', async () => {
    const { fs, registry } = setup()
    for (const bad of ['../evil', 'a/b', 'a\\b', '..', 'x..y']) {
      await expect(
        registry.reserve({ rootSessionId: bad, projectDir: PROJECT, role: ROLE }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      await expect(registry.listByWorkspace(bad)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }
    await expect(
      registry.reserve({
        rootSessionId: ROOT,
        projectDir: PROJECT,
        role: { name: '  ', description: '', promptBody: '正文' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(registry.markStarted('')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(await registry.get('')).toBeUndefined()
    expect(fs.files.size).toBe(0)
  })
})
