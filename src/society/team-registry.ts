/**
 * TeamRegistry：v2 团队名册。
 *
 * 落盘布局：
 *   <projectDir>/.agent-society/<rootSessionId>/.meta/team.json   分片：sequences + members
 *   <dataDir>/members-index.json                                  全局索引：childId → MemberBinding
 *
 * 约定：
 *  - childId 预分配格式：s<rootShortId>-<roleKey>-<seq>；
 *    序号按「工作空间 + roleKey」单调递增，只增不退（release / retire 都不回退序号，
 *    索引写失败回滚时也一样，同一个 childId 永不复用）；
 *  - 写顺序永远先分片（team.json）后全局索引（members-index.json）；
 *    索引写失败时把分片回滚到写之前的状态，再抛出原错误；
 *  - 所有写盘走 fs.ts 的 atomicWrite，读改写走 createWriteQueue。
 */

import { join } from 'node:path'

import { atomicWrite, createWriteQueue, nodeFs, readJsonFile, requireText } from './fs.ts'
import { deriveRoleId } from './role-doc.ts'
import {
  SocietyError,
  type InlineRoleSnapshot,
  type MemberBinding,
  type MemberPhase,
  type ReserveMemberInput,
  type SocietyFs,
  type TeamRegistry,
  type TeamRegistryDeps,
  type WriteQueue,
} from './types.ts'
import { metaDirOf, validateProjectDir, validateRootSessionId } from './workspace-store.ts'

export const TEAM_FILE = 'team.json'
export const MEMBERS_INDEX_FILE = 'members-index.json'

const ROLE_NAME_MAX = 64
const ROLE_DESCRIPTION_MAX = 500
const ROLE_PROMPT_MAX = 100_000
const ROLE_KEY_MAX = 64
const SESSION_ID_MAX = 160
const REASON_MAX = 500

const ROLE_KEY_PATTERN = /^[\p{L}\p{N}_-]{1,64}$/u
const CHILD_ID_PATTERN = /^[\p{L}\p{N}_-]{1,160}$/u

/** team.json 分片结构（导出供测试与排查核对）。 */
export interface TeamShardFile {
  rootSessionId: string
  projectDir: string
  /** roleKey → 已用过的最大序号（只增不退）。 */
  sequences: Record<string, number>
  members: Record<string, MemberBinding>
}

/** members-index.json 全局索引结构。 */
export interface MembersIndexFile {
  members: Record<string, MemberBinding>
}

/** childId 里的根会话短前缀：去掉开头的 session- 与所有非字母数字字符，取前 8 位小写。 */
export function rootShortId(rootSessionId: string): string {
  const compact = rootSessionId
    .replace(/^session[-_]?/i, '')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .toLowerCase()
  return (compact === '' ? 'root' : compact).slice(0, 8)
}

/** 角色键：优先 roleId，没有就由角色名派生；只留字母数字下划线连字符，限长 64。 */
export function roleKeyOf(role: InlineRoleSnapshot): string {
  const raw = role.roleId !== undefined && role.roleId !== '' ? role.roleId : deriveRoleId(role.name)
  const cleaned = raw
    .replace(/[^\p{L}\p{N}_-]/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, ROLE_KEY_MAX)
    .replace(/-+$/g, '')
  return cleaned === '' ? 'role' : cleaned
}

/** childId 格式：s<rootShortId>-<roleKey>-<seq>。 */
export function formatChildId(rootSessionId: string, roleKey: string, seq: number): string {
  return `s${rootShortId(rootSessionId)}-${roleKey}-${seq}`
}

/** 分片路径：<projectDir>/.agent-society/<rootSessionId>/.meta/team.json。 */
export function teamShardPathOf(projectDir: string, rootSessionId: string): string {
  return join(metaDirOf(projectDir, rootSessionId), TEAM_FILE)
}

function parseRoleSnapshot(path: string, value: unknown): InlineRoleSnapshot {
  const row = value as Partial<InlineRoleSnapshot> | null
  const ok =
    row !== null &&
    typeof row === 'object' &&
    !Array.isArray(row) &&
    (row.roleId === undefined || (typeof row.roleId === 'string' && row.roleId !== '')) &&
    typeof row.name === 'string' &&
    row.name !== '' &&
    typeof row.description === 'string' &&
    typeof row.promptBody === 'string'
  if (!ok) throw new SocietyError('CORRUPT_RECORD', `成员角色快照字段不完整或类型不对: ${path}`)
  const role: InlineRoleSnapshot = {
    name: row.name as string,
    description: row.description as string,
    promptBody: row.promptBody as string,
  }
  if (typeof row.roleId === 'string') role.roleId = row.roleId
  return role
}

function parseBinding(path: string, value: unknown): MemberBinding {
  const row = value as Partial<MemberBinding> | null
  const phase = row?.phase
  const ok =
    row !== null &&
    typeof row === 'object' &&
    !Array.isArray(row) &&
    typeof row.childId === 'string' &&
    CHILD_ID_PATTERN.test(row.childId) &&
    typeof row.rootSessionId === 'string' &&
    row.rootSessionId !== '' &&
    typeof row.projectDir === 'string' &&
    row.projectDir !== '' &&
    (phase === 'reserved' || phase === 'active' || phase === 'retired') &&
    typeof row.seq === 'number' &&
    Number.isInteger(row.seq) &&
    row.seq >= 1 &&
    typeof row.createdAt === 'number' &&
    Number.isFinite(row.createdAt) &&
    (row.retiredAt === undefined || (typeof row.retiredAt === 'number' && Number.isFinite(row.retiredAt))) &&
    (row.retiredReason === undefined || typeof row.retiredReason === 'string') &&
    (row.sourceMemberId === undefined || (typeof row.sourceMemberId === 'string' && row.sourceMemberId !== ''))
  if (!ok) throw new SocietyError('CORRUPT_RECORD', `成员绑定字段不完整或类型不对: ${path}`)
  const binding: MemberBinding = {
    childId: row.childId as string,
    rootSessionId: row.rootSessionId as string,
    projectDir: row.projectDir as string,
    role: parseRoleSnapshot(path, row.role),
    phase: phase as MemberPhase,
    seq: row.seq as number,
    createdAt: row.createdAt as number,
  }
  if (typeof row.retiredAt === 'number') binding.retiredAt = row.retiredAt
  if (typeof row.retiredReason === 'string') binding.retiredReason = row.retiredReason
  if (typeof row.sourceMemberId === 'string') binding.sourceMemberId = row.sourceMemberId
  return binding
}

function parseMembers(path: string, raw: unknown): Record<string, MemberBinding> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SocietyError('CORRUPT_RECORD', `成员表缺对象: ${path}`)
  }
  const members: Record<string, MemberBinding> = {}
  for (const [key, row] of Object.entries(raw)) {
    const binding = parseBinding(path, row)
    if (binding.childId !== key) {
      throw new SocietyError('CORRUPT_RECORD', `成员表的键与 childId 不一致: ${path}`)
    }
    members[key] = binding
  }
  return members
}

function parseSequences(path: string, raw: unknown): Record<string, number> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SocietyError('CORRUPT_RECORD', `团队分片缺 sequences 对象: ${path}`)
  }
  const sequences: Record<string, number> = {}
  for (const [key, seq] of Object.entries(raw)) {
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
      throw new SocietyError('CORRUPT_RECORD', `成员序号不是非负整数: ${path}`)
    }
    sequences[key] = seq
  }
  return sequences
}

function validateRoleInput(role: unknown): InlineRoleSnapshot {
  if (role === null || typeof role !== 'object' || Array.isArray(role)) {
    throw new SocietyError('INVALID_INPUT', 'role 必须是角色快照对象')
  }
  const input = role as Partial<InlineRoleSnapshot>
  const name = requireText(input.name, 'role.name', ROLE_NAME_MAX)
  if (/[\u0000-\u001f]/.test(name)) throw new SocietyError('INVALID_INPUT', 'role.name 不能含控制字符')
  if (typeof input.description !== 'string') {
    throw new SocietyError('INVALID_INPUT', 'role.description 必须是字符串')
  }
  const description = input.description.trim()
  if (description.length > ROLE_DESCRIPTION_MAX) {
    throw new SocietyError('INVALID_INPUT', `role.description 超过 ${ROLE_DESCRIPTION_MAX} 个字符`)
  }
  const promptBody = requireText(input.promptBody, 'role.promptBody', ROLE_PROMPT_MAX)
  const snapshot: InlineRoleSnapshot = { name, description, promptBody }
  if (input.roleId !== undefined) snapshot.roleId = requireText(input.roleId, 'role.roleId', 128)
  return snapshot
}

function optionalSessionId(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '' || value.length > SESSION_ID_MAX) {
    throw new SocietyError('INVALID_INPUT', `${field} 必须是不超过 ${SESSION_ID_MAX} 个字符的非空字符串`)
  }
  return value
}

function validateChildIdKey(childId: unknown): string {
  if (typeof childId !== 'string' || childId === '') {
    throw new SocietyError('INVALID_INPUT', 'childId 不能为空')
  }
  return childId
}

function cloneShard(shard: TeamShardFile): TeamShardFile {
  return JSON.parse(JSON.stringify(shard)) as TeamShardFile
}

function sortBindings(rows: MemberBinding[]): MemberBinding[] {
  return rows.sort(
    (a, b) =>
      a.createdAt - b.createdAt ||
      a.seq - b.seq ||
      (a.childId < b.childId ? -1 : a.childId > b.childId ? 1 : 0),
  )
}

export function createTeamRegistry(dataDir: string, deps: TeamRegistryDeps = {}): TeamRegistry {
  const fs: SocietyFs = deps.fs ?? nodeFs()
  const now = deps.now ?? (() => Date.now())
  const enqueue: WriteQueue = deps.queue ?? createWriteQueue()
  const indexPath = join(dataDir, MEMBERS_INDEX_FILE)

  const readIndex = async (): Promise<MembersIndexFile> => {
    const parsed = await readJsonFile(fs, indexPath, '成员索引')
    if (parsed === undefined) return { members: {} }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SocietyError('CORRUPT_RECORD', `成员索引不是对象: ${indexPath}`)
    }
    const raw = (parsed as { members?: unknown }).members
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new SocietyError('CORRUPT_RECORD', `成员索引缺 members 对象: ${indexPath}`)
    }
    return { members: parseMembers(indexPath, raw) }
  }

  const writeIndex = (index: MembersIndexFile): Promise<void> =>
    atomicWrite(fs, indexPath, `${JSON.stringify(index, null, 2)}\n`)

  const readShard = async (projectDir: string, rootSessionId: string): Promise<TeamShardFile> => {
    const path = teamShardPathOf(projectDir, rootSessionId)
    const parsed = await readJsonFile(fs, path, '团队名册')
    if (parsed === undefined) {
      return { rootSessionId, projectDir, sequences: {}, members: {} }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SocietyError('CORRUPT_RECORD', `团队名册不是对象: ${path}`)
    }
    const raw = parsed as { rootSessionId?: unknown; projectDir?: unknown; sequences?: unknown; members?: unknown }
    if (typeof raw.rootSessionId !== 'string' || raw.rootSessionId !== rootSessionId) {
      throw new SocietyError('CORRUPT_RECORD', `团队名册的 rootSessionId 与路径不一致: ${path}`)
    }
    if (typeof raw.projectDir !== 'string' || raw.projectDir !== projectDir) {
      throw new SocietyError('CORRUPT_RECORD', `团队名册的 projectDir 与路径不一致: ${path}`)
    }
    return {
      rootSessionId,
      projectDir,
      sequences: parseSequences(path, raw.sequences),
      members: parseMembers(path, raw.members),
    }
  }

  const writeShard = (shard: TeamShardFile): Promise<void> =>
    atomicWrite(fs, teamShardPathOf(shard.projectDir, shard.rootSessionId), `${JSON.stringify(shard, null, 2)}\n`)

  /**
   * 先写分片再写索引；索引写失败时把分片回滚到 snapshot 再抛出原错误。
   * 回滚本身失败不掩盖原错误（原错误优先）。
   */
  const commit = async (
    shard: TeamShardFile,
    index: MembersIndexFile,
    snapshot: TeamShardFile,
  ): Promise<void> => {
    await writeShard(shard)
    try {
      await writeIndex(index)
    } catch (error) {
      await writeShard(snapshot).catch(() => undefined)
      throw error
    }
  }

  const listByWorkspace = async (rootSessionId: string): Promise<MemberBinding[]> => {
    const id = validateRootSessionId(rootSessionId)
    const index = await readIndex()
    const indexed: MemberBinding[] = []
    for (const row of Object.values(index.members)) {
      if (row.rootSessionId === id) indexed.push(row)
    }
    if (indexed.length === 0) return []
    const projectDir = indexed[0]!.projectDir
    const shard = await readShard(projectDir, id)
    const rows = new Map<string, MemberBinding>()
    for (const childId of Object.keys(shard.members)) {
      // 索引为准：分片里有、索引里没有的行（写索引前崩溃）不算。
      const live = index.members[childId]
      if (live !== undefined && live.rootSessionId === id) rows.set(childId, live)
    }
    for (const row of indexed) {
      if (!rows.has(row.childId)) rows.set(row.childId, row)
    }
    return sortBindings([...rows.values()])
  }

  return {
    async reserve(input: ReserveMemberInput, guard) {
      const rootSessionId = validateRootSessionId(input.rootSessionId)
      const projectDir = validateProjectDir(input.projectDir)
      const role = validateRoleInput(input.role)
      const roleKey =
        input.roleKey === undefined
          ? roleKeyOf(role)
          : requireText(input.roleKey, 'roleKey', ROLE_KEY_MAX)
      if (!ROLE_KEY_PATTERN.test(roleKey)) {
        throw new SocietyError('INVALID_INPUT', `roleKey 只能含字母数字下划线连字符: ${roleKey}`)
      }
      const sourceMemberId = optionalSessionId(input.sourceMemberId, 'sourceMemberId')
      return enqueue(async () => {
        const [index, shard] = await Promise.all([readIndex(), readShard(projectDir, rootSessionId)])
        // 守卫最先跑：前置条件已不成立就什么都不写，序号也不消耗。
        await guard?.()
        // 序号 = 该工作空间该 roleKey 已用序号 + 1；撞到已存在的 childId 就继续往后取。
        let seq = (shard.sequences[roleKey] ?? 0) + 1
        let childId = formatChildId(rootSessionId, roleKey, seq)
        while (index.members[childId] !== undefined || shard.members[childId] !== undefined) {
          seq += 1
          childId = formatChildId(rootSessionId, roleKey, seq)
        }
        const binding: MemberBinding = {
          childId,
          rootSessionId,
          projectDir,
          role: { ...role },
          phase: 'reserved',
          seq,
          createdAt: now(),
        }
        if (sourceMemberId !== undefined) binding.sourceMemberId = sourceMemberId
        shard.sequences[roleKey] = seq
        shard.members[childId] = binding
        index.members[childId] = binding
        // 索引写失败时回滚分片：撤掉成员行，但已消耗的序号不回退（childId 永不复用）。
        const rollback = cloneShard(shard)
        delete rollback.members[childId]
        await commit(shard, index, rollback)
        return binding
      })
    },

    async markStarted(childId) {
      const id = validateChildIdKey(childId)
      return enqueue(async () => {
        const index = await readIndex()
        const row = index.members[id]
        if (row === undefined) throw new SocietyError('NOT_FOUND', `成员不存在: ${id}`)
        if (row.phase === 'active') return row
        if (row.phase === 'retired') {
          throw new SocietyError('CONFLICT', `成员已下线，不能重新启动: ${id}`)
        }
        const shard = await readShard(row.projectDir, row.rootSessionId)
        const snapshot = cloneShard(shard)
        const started: MemberBinding = { ...row, phase: 'active' }
        shard.members[id] = started
        index.members[id] = started
        await commit(shard, index, snapshot)
        return started
      })
    },

    async release(childId) {
      const id = validateChildIdKey(childId)
      return enqueue(async () => {
        const index = await readIndex()
        const row = index.members[id]
        if (row === undefined) return false
        if (row.phase !== 'reserved') {
          throw new SocietyError('CONFLICT', `只有预留中的成员可以撤销，当前阶段 ${row.phase}: ${id}`)
        }
        const shard = await readShard(row.projectDir, row.rootSessionId)
        const snapshot = cloneShard(shard)
        // 只删成员行；sequences 不动，序号不回退。
        delete index.members[id]
        delete shard.members[id]
        await commit(shard, index, snapshot)
        return true
      })
    },

    async retire(childId, reason, guard) {
      const id = validateChildIdKey(childId)
      let retiredReason: string | undefined
      if (reason !== undefined) {
        if (typeof reason !== 'string') throw new SocietyError('INVALID_INPUT', 'reason 必须是字符串')
        const trimmed = reason.trim()
        if (trimmed.length > REASON_MAX) {
          throw new SocietyError('INVALID_INPUT', `reason 超过 ${REASON_MAX} 个字符`)
        }
        retiredReason = trimmed === '' ? undefined : trimmed
      }
      return enqueue(async () => {
        const index = await readIndex()
        const row = index.members[id]
        if (row === undefined) throw new SocietyError('NOT_FOUND', `成员不存在: ${id}`)
        // 幂等：已下线原样返回，不改时间戳与原因，也不再写盘。
        if (row.phase === 'retired') return row
        await guard?.(row)
        const shard = await readShard(row.projectDir, row.rootSessionId)
        const snapshot = cloneShard(shard)
        const retired: MemberBinding = { ...row, phase: 'retired', retiredAt: now() }
        if (retiredReason !== undefined) retired.retiredReason = retiredReason
        shard.members[id] = retired
        index.members[id] = retired
        await commit(shard, index, snapshot)
        return retired
      })
    },

    async get(childId) {
      if (typeof childId !== 'string' || childId === '') return undefined
      return (await readIndex()).members[childId]
    },

    async listByWorkspace(rootSessionId) {
      return listByWorkspace(rootSessionId)
    },

    async listActiveByWorkspace(rootSessionId) {
      return (await listByWorkspace(rootSessionId)).filter((row) => row.phase === 'active')
    },

    async listAll() {
      return sortBindings(Object.values((await readIndex()).members))
    },
  }
}
