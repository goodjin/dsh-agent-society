/**
 * AgentRegistry：成员绑定登记。
 *
 * 落盘布局：
 *   <dataDir>/agents-index.json                    全局索引：childId → 绑定
 *   <dataDir>/tasks/<taskId>/agents.json           任务分片：绑定副本 + 该任务各角色的序号
 *
 * 序号存在分片里（sequences[roleId]），只增不退：预留行被撤销后也不回退，
 * 所以同一个 childId 永远不会被二次使用。
 *
 * 写顺序：reserve 先分片后索引，release 先分片后索引——任何一步失败，
 * 索引里都不会留下「分片没有」的预留行；万一分片写成功而索引写失败，reserve 会把分片行撤掉。
 */

import { join } from 'node:path'

import { atomicWrite, createWriteQueue, nodeFs, readJsonFile } from './fs.ts'
import { isTaskId } from './task-ledger.ts'
import { SocietyError, type AgentBinding, type AgentRegistry, type RegistryDeps } from './types.ts'

const INDEX_FILE = 'agents-index.json'
const SHARD_FILE = 'agents.json'

interface IndexFile {
  agents: Record<string, AgentBinding>
}

interface ShardFile {
  sequences: Record<string, number>
  agents: Record<string, AgentBinding>
}

/** childId 里的任务短前缀：去掉连字符取前 8 位。 */
export function taskShortId(taskId: string): string {
  return taskId.replace(/-/g, '').slice(0, 8).toLowerCase()
}

/** childId 格式：t<任务短前缀>-<roleId>-<序号>。 */
export function formatChildId(taskId: string, roleId: string, seq: number): string {
  return `t${taskShortId(taskId)}-${roleId}-${seq}`
}

const ROLE_ID_PATTERN = /^[\p{L}\p{N}_-]{1,64}$/u
const CHILD_ID_PATTERN = /^[\p{L}\p{N}_-]{1,160}$/u
const SESSION_ID_MAX = 160

function parseBinding(path: string, value: unknown): AgentBinding {
  const row = value as Partial<AgentBinding> | null
  // 新增的两个字段可选（M2.5 之前的记录没有）；出现了就必须是字符串。
  const optionalString = (field: 'parentChildId' | 'sourceAgentId'): boolean =>
    row?.[field] === undefined || (typeof row[field] === 'string' && row[field] !== '')
  const ok =
    row !== null &&
    typeof row === 'object' &&
    typeof row.childId === 'string' &&
    CHILD_ID_PATTERN.test(row.childId) &&
    typeof row.taskId === 'string' &&
    typeof row.roleId === 'string' &&
    (row.phase === 'reserved' || row.phase === 'active') &&
    typeof row.seq === 'number' &&
    Number.isInteger(row.seq) &&
    row.seq >= 1 &&
    typeof row.createdAt === 'number' &&
    Number.isFinite(row.createdAt) &&
    optionalString('parentChildId') &&
    optionalString('sourceAgentId')
  if (!ok) throw new SocietyError('CORRUPT_RECORD', `成员绑定字段不完整或类型不对: ${path}`)
  const binding: AgentBinding = {
    childId: row.childId as string,
    taskId: row.taskId as string,
    roleId: row.roleId as string,
    phase: row.phase as AgentBinding['phase'],
    seq: row.seq as number,
    createdAt: row.createdAt as number,
  }
  if (typeof row.parentChildId === 'string') binding.parentChildId = row.parentChildId
  if (typeof row.sourceAgentId === 'string') binding.sourceAgentId = row.sourceAgentId
  return binding
}

function parseAgents(path: string, value: unknown): Record<string, AgentBinding> {
  const raw = (value as { agents?: unknown } | null)?.agents
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SocietyError('CORRUPT_RECORD', `成员登记缺 agents 对象: ${path}`)
  }
  const agents: Record<string, AgentBinding> = {}
  for (const [key, row] of Object.entries(raw)) {
    const binding = parseBinding(path, row)
    if (binding.childId !== key) throw new SocietyError('CORRUPT_RECORD', `成员登记的键与 childId 不一致: ${path}`)
    agents[key] = binding
  }
  return agents
}

function parseSequences(path: string, value: unknown): Record<string, number> {
  const raw = (value as { sequences?: unknown } | null)?.sequences
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SocietyError('CORRUPT_RECORD', `成员登记缺 sequences 对象: ${path}`)
  }
  const sequences: Record<string, number> = {}
  for (const [roleId, seq] of Object.entries(raw)) {
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
      throw new SocietyError('CORRUPT_RECORD', `成员序号不是非负整数: ${path}`)
    }
    sequences[roleId] = seq
  }
  return sequences
}

function sortBindings(rows: AgentBinding[]): AgentBinding[] {
  return rows.sort(
    (a, b) => a.createdAt - b.createdAt || a.seq - b.seq || (a.childId < b.childId ? -1 : a.childId > b.childId ? 1 : 0),
  )
}

export function createAgentRegistry(dataDir: string, deps: RegistryDeps = {}): AgentRegistry {
  const fs = deps.fs ?? nodeFs()
  const now = deps.now ?? (() => Date.now())
  const enqueue = deps.queue ?? createWriteQueue()

  const indexPath = join(dataDir, INDEX_FILE)
  const shardPath = (taskId: string): string => join(dataDir, 'tasks', taskId, SHARD_FILE)

  const readIndex = async (): Promise<IndexFile> => {
    const parsed = await readJsonFile(fs, indexPath, '成员索引')
    if (parsed === undefined) return { agents: {} }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SocietyError('CORRUPT_RECORD', `成员索引不是对象: ${indexPath}`)
    }
    return { agents: parseAgents(indexPath, parsed) }
  }

  const readShard = async (taskId: string): Promise<ShardFile> => {
    const path = shardPath(taskId)
    const parsed = await readJsonFile(fs, path, '任务成员登记')
    if (parsed === undefined) return { sequences: {}, agents: {} }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SocietyError('CORRUPT_RECORD', `任务成员登记不是对象: ${path}`)
    }
    return { sequences: parseSequences(path, parsed), agents: parseAgents(path, parsed) }
  }

  const writeIndex = (index: IndexFile): Promise<void> =>
    atomicWrite(fs, indexPath, `${JSON.stringify(index, null, 2)}\n`)
  const writeShard = (taskId: string, shard: ShardFile): Promise<void> =>
    atomicWrite(fs, shardPath(taskId), `${JSON.stringify(shard, null, 2)}\n`)

  return {
    async reserve(input, guard) {
      if (typeof input.taskId !== 'string' || !isTaskId(input.taskId)) {
        throw new SocietyError('INVALID_INPUT', `非法任务 ID: ${String(input.taskId)}`)
      }
      if (typeof input.roleId !== 'string' || !ROLE_ID_PATTERN.test(input.roleId)) {
        throw new SocietyError('INVALID_INPUT', `非法角色 ID: ${String(input.roleId)}`)
      }
      const { taskId, roleId } = input
      // 会话 ID 只当值存（root 会话 ID 的字符集不由我们规定），限长即可。
      const optionalSessionId = (value: string | undefined, field: string): string | undefined => {
        if (value === undefined) return undefined
        if (typeof value !== 'string' || value === '' || value.length > SESSION_ID_MAX) {
          throw new SocietyError('INVALID_INPUT', `${field} 必须是不超过 ${SESSION_ID_MAX} 个字符的非空字符串`)
        }
        return value
      }
      const parentChildId = optionalSessionId(input.parentChildId, 'parentChildId')
      const sourceAgentId = optionalSessionId(input.sourceAgentId, 'sourceAgentId')
      return enqueue(async () => {
        // 守卫最先跑：前置条件已不成立（如角色刚被删）就什么都不写，序号也不消耗。
        await guard?.()
        const index = await readIndex()
        const shard = await readShard(taskId)
        // ① 序号 = 该任务该角色已用序号 + 1；撞到已存在的 childId 就继续往后取。
        let seq = (shard.sequences[roleId] ?? 0) + 1
        let childId = formatChildId(taskId, roleId, seq)
        while (index.agents[childId] !== undefined || shard.agents[childId] !== undefined) {
          seq += 1
          childId = formatChildId(taskId, roleId, seq)
        }
        const binding: AgentBinding = { childId, taskId, roleId, phase: 'reserved', seq, createdAt: now() }
        if (parentChildId !== undefined) binding.parentChildId = parentChildId
        if (sourceAgentId !== undefined) binding.sourceAgentId = sourceAgentId
        shard.sequences[roleId] = seq
        shard.agents[childId] = binding
        index.agents[childId] = binding
        // ② 两处都落盘才算预留成功。
        await writeShard(taskId, shard)
        try {
          await writeIndex(index)
        } catch (error) {
          delete shard.agents[childId]
          await writeShard(taskId, shard).catch(() => undefined)
          throw error
        }
        return binding
      })
    },

    async markStarted(childId) {
      if (typeof childId !== 'string' || childId === '') {
        throw new SocietyError('INVALID_INPUT', 'childId 不能为空')
      }
      return enqueue(async () => {
        const index = await readIndex()
        const row = index.agents[childId]
        if (row === undefined) throw new SocietyError('NOT_FOUND', `成员不存在: ${childId}`)
        const shard = await readShard(row.taskId)
        const started: AgentBinding = { ...row, phase: 'active' }
        shard.agents[childId] = started
        index.agents[childId] = started
        await writeShard(row.taskId, shard)
        await writeIndex(index)
        return started
      })
    },

    async release(childId) {
      if (typeof childId !== 'string' || childId === '') {
        throw new SocietyError('INVALID_INPUT', 'childId 不能为空')
      }
      return enqueue(async () => {
        const index = await readIndex()
        const row = index.agents[childId]
        if (row === undefined) return false
        if (row.phase !== 'reserved') {
          throw new SocietyError('CONFLICT', `成员已启动，不能按预留撤销: ${childId}`)
        }
        // ④ 只删这一行；sequences 不动，序号不回退。
        delete index.agents[childId]
        const shard = await readShard(row.taskId)
        delete shard.agents[childId]
        await writeShard(row.taskId, shard)
        await writeIndex(index)
        return true
      })
    },

    async get(childId) {
      if (typeof childId !== 'string' || childId === '') return undefined
      return (await readIndex()).agents[childId]
    },

    async listByTask(taskId) {
      if (typeof taskId !== 'string' || !isTaskId(taskId)) {
        throw new SocietyError('INVALID_INPUT', `非法任务 ID: ${String(taskId)}`)
      }
      // 索引为准：分片里有、索引里没有的行（写索引前崩溃）不算；反之补进来。
      const [index, shard] = await Promise.all([readIndex(), readShard(taskId)])
      const rows = new Map<string, AgentBinding>()
      for (const childId of Object.keys(shard.agents)) {
        const live = index.agents[childId]
        if (live !== undefined) rows.set(childId, live)
      }
      for (const row of Object.values(index.agents)) {
        if (row.taskId === taskId && !rows.has(row.childId)) rows.set(row.childId, row)
      }
      return sortBindings([...rows.values()])
    },

    async listAll() {
      return sortBindings(Object.values((await readIndex()).agents))
    },
  }
}
