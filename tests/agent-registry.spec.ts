import { describe, expect, it } from 'vitest'

import { createAgentRegistry, formatChildId, taskShortId } from '../src/society/agent-registry.ts'
import { SocietyError, type AgentBinding } from '../src/society/types.ts'
import { MemoryFs } from './helpers/memory-fs.ts'

const DIR = '/data'
const INDEX = '/data/agents-index.json'
const SHARD = '/data/tasks/task-1/agents.json'

function registry(fs: MemoryFs) {
  return createAgentRegistry(DIR, { fs, now: () => 1_700_000_000_000 })
}

function agentsOf(fs: MemoryFs, path: string): Record<string, AgentBinding> {
  return (fs.json(path) as { agents: Record<string, AgentBinding> }).agents
}

function sequencesOf(fs: MemoryFs, path: string): Record<string, number> {
  return (fs.json(path) as { sequences: Record<string, number> }).sequences
}

describe('AgentRegistry', () => {
  it('预留：childId 预分配，两处同时落盘且阶段为 reserved', async () => {
    const fs = new MemoryFs()
    const binding = await registry(fs).reserve({ taskId: 'task-1', roleId: 'coder-abc123' })

    expect(binding.childId).toBe(formatChildId('task-1', 'coder-abc123', 1))
    expect(binding.childId).toBe(`t${taskShortId('task-1')}-coder-abc123-1`)
    expect(binding.phase).toBe('reserved')
    expect(agentsOf(fs, INDEX)[binding.childId]).toEqual(binding)
    expect(agentsOf(fs, SHARD)[binding.childId]).toEqual(binding)
  })

  it('序号按「任务 + 角色」各自计数', async () => {
    const fs = new MemoryFs()
    const agents = registry(fs)
    const first = await agents.reserve({ taskId: 'task-1', roleId: 'coder' })
    const second = await agents.reserve({ taskId: 'task-1', roleId: 'coder' })
    const other = await agents.reserve({ taskId: 'task-1', roleId: 'reviewer' })
    const otherTask = await agents.reserve({ taskId: 'task-2', roleId: 'coder' })

    expect([first.seq, second.seq, other.seq, otherTask.seq]).toEqual([1, 2, 1, 1])
    expect(new Set([first.childId, second.childId, other.childId, otherTask.childId]).size).toBe(4)
  })

  it('铁律④：撤销只删本次那一行（两处），序号不回退', async () => {
    const fs = new MemoryFs()
    const agents = registry(fs)
    const kept = await agents.reserve({ taskId: 'task-1', roleId: 'coder' })
    const doomed = await agents.reserve({ taskId: 'task-1', roleId: 'coder' })

    expect(await agents.release(doomed.childId)).toBe(true)

    expect(Object.keys(agentsOf(fs, INDEX))).toEqual([kept.childId])
    expect(Object.keys(agentsOf(fs, SHARD))).toEqual([kept.childId])
    expect(sequencesOf(fs, SHARD).coder).toBe(2)
    // 不存在的行返回 false；已启动的行拒绝撤销。
    expect(await agents.release(doomed.childId)).toBe(false)
    await agents.markStarted(kept.childId)
    await expect(agents.release(kept.childId)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await agents.get(kept.childId)).toMatchObject({ phase: 'active' })

    // 序号不回退：下一个是 3，不是 2。
    const next = await agents.reserve({ taskId: 'task-1', roleId: 'coder' })
    expect(next.seq).toBe(3)
    expect(next.childId).not.toBe(doomed.childId)
  })

  it('索引写失败：分片行被撤回，不留半截预留', async () => {
    const fs = new MemoryFs()
    const agents = registry(fs)
    await agents.reserve({ taskId: 'task-1', roleId: 'coder' })
    fs.failRename = (_from, to) => to === INDEX

    await expect(agents.reserve({ taskId: 'task-1', roleId: 'coder' })).rejects.toMatchObject({ code: 'IO_ERROR' })

    fs.failRename = undefined
    expect(Object.keys(agentsOf(fs, INDEX))).toHaveLength(1)
    expect(Object.keys(agentsOf(fs, SHARD))).toHaveLength(1)
    expect(sequencesOf(fs, SHARD).coder).toBe(2)
    expect(await agents.listByTask('task-1')).toHaveLength(1)
  })

  it('reserve 的守卫最先执行：抛错则不预留、不消耗序号', async () => {
    const fs = new MemoryFs()
    const agents = registry(fs)

    await expect(
      agents.reserve({ taskId: 'task-1', roleId: 'coder' }, () => {
        throw new SocietyError('NOT_FOUND', '角色不存在')
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    expect(fs.files.has(INDEX)).toBe(false)
    expect(fs.files.has(SHARD)).toBe(false)
    expect((await agents.reserve({ taskId: 'task-1', roleId: 'coder' })).seq).toBe(1)
  })

  it('启动后标记 active，两处同步', async () => {
    const fs = new MemoryFs()
    const agents = registry(fs)
    const reserved = await agents.reserve({ taskId: 'task-1', roleId: 'coder' })
    const started = await agents.markStarted(reserved.childId)

    expect(started.phase).toBe('active')
    expect(agentsOf(fs, INDEX)[reserved.childId].phase).toBe('active')
    expect(agentsOf(fs, SHARD)[reserved.childId].phase).toBe('active')
    await expect(agents.markStarted('查无此人')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('清单以索引为准：分片有、索引没有的行不算', async () => {
    const fs = new MemoryFs()
    const agents = registry(fs)
    const live = await agents.reserve({ taskId: 'task-1', roleId: 'coder' })
    // 模拟「分片写成功、索引写之前崩溃」留下的孤儿行。
    const shard = fs.json(SHARD) as { sequences: Record<string, number>; agents: Record<string, AgentBinding> }
    shard.agents['t1-coder-99'] = {
      childId: 't1-coder-99',
      taskId: 'task-1',
      roleId: 'coder',
      phase: 'reserved',
      seq: 99,
      createdAt: 1,
    }
    fs.files.set(SHARD, JSON.stringify(shard))

    expect((await agents.listByTask('task-1')).map((row) => row.childId)).toEqual([live.childId])
    expect((await agents.listAll()).map((row) => row.childId)).toEqual([live.childId])
  })

  it('坏登记文件抛 CORRUPT_RECORD，不当空清单', async () => {
    const fs = new MemoryFs()
    const agents = registry(fs)
    fs.files.set(INDEX, '{ not json')
    await expect(agents.listAll()).rejects.toMatchObject({ code: 'CORRUPT_RECORD' })

    fs.files.set(INDEX, JSON.stringify({ agents: { x: { childId: 'y' } } }))
    await expect(agents.listAll()).rejects.toMatchObject({ code: 'CORRUPT_RECORD' })
  })

  it('非法任务 ID / 角色 ID 被拒（防路径穿越与畸形 childId）', async () => {
    const agents = registry(new MemoryFs())
    await expect(agents.reserve({ taskId: '../x', roleId: 'coder' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(agents.reserve({ taskId: 'task-1', roleId: '../../x' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(agents.listByTask('../x')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})


describe('AgentRegistry · M2.5 树归属与 clone 来源', () => {
  it('reserve：parentChildId / sourceAgentId 原样落盘；不给则不出现', async () => {
    const fs = new MemoryFs()
    const agents = registry(fs)
    const binding = await agents.reserve({
      taskId: 'task-1',
      roleId: 'coder',
      parentChildId: 'parent-session',
      sourceAgentId: 't1-coder-1',
    })

    expect(binding.parentChildId).toBe('parent-session')
    expect(binding.sourceAgentId).toBe('t1-coder-1')
    expect(agentsOf(fs, INDEX)[binding.childId]).toEqual(binding)
    expect(agentsOf(fs, SHARD)[binding.childId]).toEqual(binding)
    expect(await agents.get(binding.childId)).toEqual(binding)

    const plain = await agents.reserve({ taskId: 'task-1', roleId: 'reviewer' })
    expect('parentChildId' in plain).toBe(false)
    expect('sourceAgentId' in plain).toBe(false)
    expect(await agents.get(plain.childId)).toEqual(plain)
  })

  it('读 M2 的老记录（没有新字段）：照常读出，不多出键', async () => {
    const fs = new MemoryFs()
    const legacy = { childId: 't1-coder-1', taskId: 'task-1', roleId: 'coder', phase: 'active', seq: 1, createdAt: 1 }
    fs.files.set(INDEX, JSON.stringify({ agents: { [legacy.childId]: legacy } }))
    fs.files.set(SHARD, JSON.stringify({ sequences: { coder: 1 }, agents: { [legacy.childId]: legacy } }))

    expect(await registry(fs).get(legacy.childId)).toEqual(legacy)
    expect(await registry(fs).listByTask('task-1')).toEqual([legacy])
  })

  it('新字段出现了但不是非空字符串：CORRUPT_RECORD', async () => {
    for (const bad of [{ parentChildId: 42 }, { sourceAgentId: '' }, { parentChildId: null }]) {
      const fs = new MemoryFs()
      const row = { childId: 't1-coder-1', taskId: 'task-1', roleId: 'coder', phase: 'active', seq: 1, createdAt: 1, ...bad }
      fs.files.set(INDEX, JSON.stringify({ agents: { [row.childId]: row } }))
      await expect(registry(fs).get(row.childId)).rejects.toMatchObject({ code: 'CORRUPT_RECORD' })
    }
  })

  it('reserve：parentChildId / sourceAgentId 为空串或超长 → INVALID_INPUT，不落盘', async () => {
    const fs = new MemoryFs()
    const agents = registry(fs)
    await expect(agents.reserve({ taskId: 'task-1', roleId: 'coder', parentChildId: '' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(
      agents.reserve({ taskId: 'task-1', roleId: 'coder', sourceAgentId: 'x'.repeat(161) }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(fs.files.has(INDEX)).toBe(false)
  })
})
