/**
 * ArtifactStore：任务产物登记（提交版本 → 评审 → 定稿）。
 *
 * 落盘布局：
 *   <dataDir>/tasks/<taskId>/artifacts/<artifactId>.json
 *   artifactId = <taskId>-a<seq>（seq 从 1 起，目录内只增不退）
 *
 * task.json 的 artifacts 列表只是索引：先写产物文件、再登记进任务记录；
 * 中间崩溃留下的「有文件、没登记」由启动对账（reconcile）补上，不做实时事务。
 *
 * 状态机（三态）：
 *   draft（待审）──review(approve)──▶ approved ──finalize──▶ final
 *   draft / approved ──review(request_changes)──▶ draft
 *   任意状态 ──submit 新版本──▶ 新版本 draft（产物整体回到 draft，旧版本各自保留历史状态）
 * final 版本不可再审；finalize 只认 approved。身份与权限（谁能提交、谁能批、谁能定稿）
 * 不在存储层判断：调用方通过守卫传入，守卫在写队列内、读完之后、写之前执行。
 */

import { join } from 'node:path'

import { atomicWrite, createWriteQueue, isEnoent, messageOf, nodeFs, requireText } from './fs.ts'
import { isTaskId } from './task-ledger.ts'
import {
  SocietyError,
  type Artifact,
  type ArtifactProblem,
  type ArtifactReview,
  type ArtifactStatus,
  type ArtifactStore,
  type ArtifactStoreDeps,
  type ArtifactVersion,
} from './types.ts'

const TASKS_DIR = 'tasks'
const ARTIFACTS_DIR = 'artifacts'
const RECORD_SUFFIX = '.json'

const NAME_MAX = 200
const CATEGORY_MAX = 64
const SUMMARY_MAX = 2_000
const PATH_MAX = 2_000
const DERIVED_FROM_MAX = 200
const COMMENT_MAX = 2_000
const AGENT_ID_MAX = 160
const SEQ_MAX = 999_999_999

/** 产物 ID：<taskId>-a<seq>。taskId 取「最后一个 -a<数字>」之前的部分，挡住路径穿越。 */
/** 原子写留下的临时文件名：<目标文件名>.tmp-<pid>-<序号>（见 fs.ts 的 atomicWrite）。 */
const ORPHAN_TEMP_PATTERN = /^(.+)\.tmp-([0-9]+)-([0-9]+)$/

const ARTIFACT_ID_PATTERN = /^([A-Za-z0-9][A-Za-z0-9-]{0,63})-a([1-9][0-9]{0,8})$/

export function parseArtifactId(value: string): { taskId: string; seq: number } | undefined {
  const match = ARTIFACT_ID_PATTERN.exec(value)
  if (match === null) return undefined
  return { taskId: match[1]!, seq: Number(match[2]!) }
}

/** 产物当前版本（版本链的最后一个；每次提交新版本都成为当前版本）。 */
export function currentVersionOf(artifact: Artifact): ArtifactVersion {
  return artifact.versions[artifact.versions.length - 1]!
}

/** 对外形状（工具输出与路由共用）：产物记录 + 派生的 status。落盘记录里没有顶层 status。 */
export interface ArtifactView {
  artifactId: string
  taskId: string
  name: string
  category: string
  createdByAgentId: string
  /** 当前版本的状态（派生值，不落盘）。 */
  status: ArtifactStatus
  currentVersion: number
  versions: ArtifactVersion[]
}

export function projectArtifact(artifact: Artifact): ArtifactView {
  return {
    artifactId: artifact.id,
    taskId: artifact.taskId,
    name: artifact.name,
    category: artifact.category,
    createdByAgentId: artifact.createdByAgentId,
    status: currentVersionOf(artifact).status,
    currentVersion: artifact.currentVersion,
    versions: artifact.versions,
  }
}

function requireTaskId(value: unknown): string {
  if (typeof value !== 'string' || !isTaskId(value)) {
    throw new SocietyError('INVALID_INPUT', `非法任务 ID: ${String(value)}`)
  }
  return value
}

function requireArtifactId(taskId: string, value: unknown): string {
  const parsed = typeof value === 'string' ? parseArtifactId(value) : undefined
  if (parsed === undefined) throw new SocietyError('INVALID_INPUT', `非法产物 ID: ${String(value)}`)
  if (parsed.taskId !== taskId) throw new SocietyError('INVALID_INPUT', `产物 ${value} 不属于任务 ${taskId}`)
  return value as string
}

/* ───────────────────────── 记录校验 ───────────────────────── */

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

function checkReview(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return '不是对象'
  const review = value as Record<string, unknown>
  if (!isNonEmptyString(review.reviewer)) return 'reviewer 缺失'
  if (review.verdict !== 'approve' && review.verdict !== 'request_changes') return 'verdict 不合法'
  if (typeof review.at !== 'number' || !Number.isFinite(review.at)) return 'at 不合法'
  if (review.comment !== undefined && typeof review.comment !== 'string') return 'comment 不合法'
  return undefined
}

function checkVersion(value: unknown, expected: number): string | undefined {
  if (typeof value !== 'object' || value === null) return '不是对象'
  const version = value as Record<string, unknown>
  if (version.version !== expected) return `版本号应为 ${expected}`
  if (!isNonEmptyString(version.changeSummary)) return 'changeSummary 缺失'
  if (typeof version.createdAt !== 'number' || !Number.isFinite(version.createdAt)) return 'createdAt 不合法'
  if (!isNonEmptyString(version.createdByAgentId)) return 'createdByAgentId 缺失'
  if (!isNonEmptyString(version.contentPath)) return 'contentPath 缺失'
  if (version.derivedFrom !== undefined && !isNonEmptyString(version.derivedFrom)) return 'derivedFrom 不合法'
  if (version.status !== 'draft' && version.status !== 'approved' && version.status !== 'final') return 'status 不合法'
  if (!Array.isArray(version.reviews)) return 'reviews 不合法'
  for (const [index, review] of version.reviews.entries()) {
    const reason = checkReview(review)
    if (reason !== undefined) return `reviews[${index}]: ${reason}`
  }
  return undefined
}

/** 记录形状不对时返回原因；对就返回 undefined。不判断状态机是否自洽。 */
function checkArtifact(value: unknown, fileId: string): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return '不是对象'
  const artifact = value as Record<string, unknown>
  const parsedId = typeof artifact.id === 'string' ? parseArtifactId(artifact.id) : undefined
  if (parsedId === undefined) return 'id 不是合法产物 ID'
  if (artifact.id !== fileId) return `id（${artifact.id}）与文件名不一致`
  if (artifact.taskId !== parsedId.taskId) return 'taskId 与产物 ID 前缀不一致'
  if (!isNonEmptyString(artifact.name)) return 'name 缺失'
  if (!isNonEmptyString(artifact.category)) return 'category 缺失'
  if (!isNonEmptyString(artifact.createdByAgentId)) return 'createdByAgentId 缺失'
  if (!Array.isArray(artifact.versions) || artifact.versions.length === 0) return 'versions 为空'
  for (const [index, version] of artifact.versions.entries()) {
    const reason = checkVersion(version, index + 1)
    if (reason !== undefined) return `versions[${index}]: ${reason}`
  }
  if (artifact.currentVersion !== currentVersionOf(artifact as unknown as Artifact).version) {
    return 'currentVersion 不是最后一个版本'
  }
  return undefined
}

/* ───────────────────────── 存储 ───────────────────────── */

export function createArtifactStore(dataDir: string, deps: ArtifactStoreDeps): ArtifactStore {
  const fs = deps.fs ?? nodeFs()
  const now = deps.now ?? (() => Date.now())
  const enqueue = deps.queue ?? createWriteQueue()
  const ledger = deps.ledger

  const artifactsDir = (taskId: string): string => join(dataDir, TASKS_DIR, taskId, ARTIFACTS_DIR)
  const artifactPath = (taskId: string, artifactId: string): string =>
    join(artifactsDir(taskId), `${artifactId}${RECORD_SUFFIX}`)

  const writeArtifact = (artifact: Artifact): Promise<void> =>
    atomicWrite(fs, artifactPath(artifact.taskId, artifact.id), `${JSON.stringify(artifact, null, 2)}\n`)

  const readArtifact = async (taskId: string, artifactId: string): Promise<Artifact> => {
    const id = requireArtifactId(taskId, artifactId)
    const path = artifactPath(taskId, id)
    let text: string
    try {
      text = await fs.readFile(path)
    } catch (error) {
      if (isEnoent(error)) throw new SocietyError('NOT_FOUND', `产物不存在: ${id}`)
      throw new SocietyError('IO_ERROR', `读取失败: ${path}`, { cause: error })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new SocietyError('CORRUPT_RECORD', `产物记录不是合法 JSON: ${path}`, { cause: error })
    }
    const reason = checkArtifact(parsed, id)
    if (reason !== undefined) throw new SocietyError('CORRUPT_RECORD', `产物记录无效（${reason}）: ${path}`)
    return parsed as Artifact
  }

  interface Scan {
    artifacts: Artifact[]
    problems: ArtifactProblem[]
    /** 目录里实际存在的文件名（含读不出来的）。 */
    names: Set<string>
  }

  /** 以目录为准扫一遍该任务的产物：读不出来的文件进 problems，不静默消失。 */
  const scan = async (taskId: string): Promise<Scan> => {
    const dir = artifactsDir(taskId)
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if (isEnoent(error)) return { artifacts: [], problems: [], names: new Set() }
      throw new SocietyError('IO_ERROR', `读取失败: ${dir}`, { cause: error })
    }
    const result: Scan = { artifacts: [], problems: [], names: new Set(names) }
    for (const name of [...names].sort()) {
      const id = name.endsWith(RECORD_SUFFIX) ? name.slice(0, -RECORD_SUFFIX.length) : undefined
      const parsed = id === undefined ? undefined : parseArtifactId(id)
      if (id === undefined || parsed === undefined || parsed.taskId !== taskId) {
        result.problems.push({ file: name, reason: '不是本任务的产物记录文件名' })
        continue
      }
      try {
        result.artifacts.push(await readArtifact(taskId, id))
      } catch (error) {
        result.problems.push({ file: name, reason: messageOf(error) })
      }
    }
    result.artifacts.sort((a, b) => parseArtifactId(a.id)!.seq - parseArtifactId(b.id)!.seq)
    return result
  }

  const maxSeq = (artifacts: Artifact[]): number =>
    artifacts.reduce((max, artifact) => Math.max(max, parseArtifactId(artifact.id)!.seq), 0)

  const replaceCurrent = (artifact: Artifact, version: ArtifactVersion): Artifact => ({
    ...artifact,
    versions: [...artifact.versions.slice(0, -1), version],
    currentVersion: version.version,
  })

  return {
    async submit(input, guard) {
      const taskId = requireTaskId(input.taskId)
      const name = requireText(input.name, 'name', NAME_MAX)
      const category = requireText(input.category, 'category', CATEGORY_MAX)
      const changeSummary = requireText(input.changeSummary, 'changeSummary', SUMMARY_MAX)
      const contentPath = requireText(input.contentPath, 'contentPath', PATH_MAX)
      const derivedFrom =
        input.derivedFrom === undefined ? undefined : requireText(input.derivedFrom, 'derivedFrom', DERIVED_FROM_MAX)
      const agentId = requireText(input.agentId, 'agentId', AGENT_ID_MAX)

      return enqueue(async () => {
        await ledger.read(taskId)
        const { artifacts } = await scan(taskId)
        const existing = artifacts.find((artifact) => artifact.name === name)
        let artifact: Artifact
        let version: ArtifactVersion
        let created = false
        if (existing !== undefined) {
          if (existing.category !== category) {
            throw new SocietyError('CONFLICT', `产物「${name}」已登记为分类「${existing.category}」，分类建后不改`)
          }
          version = {
            version: currentVersionOf(existing).version + 1,
            changeSummary,
            createdAt: now(),
            createdByAgentId: agentId,
            contentPath,
            status: 'draft',
            reviews: [],
            ...(derivedFrom === undefined ? {} : { derivedFrom }),
          }
          artifact = { ...existing, versions: [...existing.versions, version], currentVersion: version.version }
        } else {
          const seq = maxSeq(artifacts) + 1
          if (seq > SEQ_MAX) throw new SocietyError('CONFLICT', `任务 ${taskId} 的产物序号已用尽`)
          version = {
            version: 1,
            changeSummary,
            createdAt: now(),
            createdByAgentId: agentId,
            contentPath,
            status: 'draft',
            reviews: [],
            ...(derivedFrom === undefined ? {} : { derivedFrom }),
          }
          artifact = {
            id: `${taskId}-a${seq}`,
            taskId,
            name,
            category,
            createdByAgentId: agentId,
            versions: [version],
            currentVersion: 1,
          }
          created = true
        }
        await guard?.(artifact, version)
        await writeArtifact(artifact)
        // 先写产物文件、再登记进任务记录；两步之间崩溃留下的缺口由启动对账补。
        if (created) await ledger.attachArtifact(taskId, artifact.id)
        return { artifact, version, created }
      })
    },

    async review(input, guard) {
      const taskId = requireTaskId(input.taskId)
      const artifactId = requireArtifactId(taskId, input.artifactId)
      const verdict = input.verdict
      if (verdict !== 'approve' && verdict !== 'request_changes') {
        throw new SocietyError('INVALID_INPUT', `verdict 必须是 approve 或 request_changes: ${String(verdict)}`)
      }
      const comment = input.comment === undefined ? undefined : requireText(input.comment, 'comment', COMMENT_MAX)
      const reviewerId = requireText(input.reviewerId, 'reviewerId', AGENT_ID_MAX)

      return enqueue(async () => {
        await ledger.read(taskId)
        const artifact = await readArtifact(taskId, artifactId)
        const version = currentVersionOf(artifact)
        if (version.status === 'final') {
          throw new SocietyError('CONFLICT', `产物「${artifact.name}」当前版本已定稿，不能再评审；要改请提交新版本`)
        }
        await guard?.(artifact, version)
        // 幂等：与这个版本上「最后一条」评审同人、同结论、同意见 → 原样返回，不追加记录。
        // 结论或意见有变化、或中间隔着别人的评审，都算新的评审，照常追加。
        const last = version.reviews.at(-1)
        if (
          last !== undefined &&
          last.reviewer === reviewerId &&
          last.verdict === verdict &&
          last.comment === comment
        ) {
          return { artifact, version, duplicate: true }
        }
        const review: ArtifactReview = {
          reviewer: reviewerId,
          verdict,
          at: now(),
          ...(comment === undefined ? {} : { comment }),
        }
        const next: ArtifactVersion = {
          ...version,
          status: verdict === 'approve' ? 'approved' : 'draft',
          reviews: [...version.reviews, review],
        }
        const nextArtifact = replaceCurrent(artifact, next)
        await writeArtifact(nextArtifact)
        return { artifact: nextArtifact, version: next, duplicate: false }
      })
    },

    async finalize(input, guard) {
      const taskId = requireTaskId(input.taskId)
      const artifactId = requireArtifactId(taskId, input.artifactId)

      return enqueue(async () => {
        await ledger.read(taskId)
        const artifact = await readArtifact(taskId, artifactId)
        const version = currentVersionOf(artifact)
        await guard?.(artifact, version)
        // 幂等：已经定稿的版本原样返回。
        if (version.status === 'final') return { artifact, version, alreadyFinal: true }
        if (version.status !== 'approved') {
          throw new SocietyError('CONFLICT', `产物「${artifact.name}」当前版本是 ${version.status}，只有 approved 才能定稿`)
        }
        const next: ArtifactVersion = { ...version, status: 'final' }
        const nextArtifact = replaceCurrent(artifact, next)
        await writeArtifact(nextArtifact)
        return { artifact: nextArtifact, version: next, alreadyFinal: false }
      })
    },

    read: readArtifact,

    async list(filter) {
      const taskId = requireTaskId(filter.taskId)
      const task = await ledger.read(taskId)
      const { artifacts, problems, names } = await scan(taskId)
      // 任务记录里登记了、文件却不在：如实列出，不动记录（对账也只报告）。
      for (const id of task.artifacts) {
        if (!names.has(`${id}${RECORD_SUFFIX}`)) {
          problems.push({ file: `${id}${RECORD_SUFFIX}`, reason: '任务记录已登记，但产物文件不存在' })
        }
      }
      return {
        artifacts: artifacts.filter(
          (artifact) =>
            (filter.category === undefined || artifact.category === filter.category) &&
            (filter.status === undefined || currentVersionOf(artifact).status === filter.status),
        ),
        problems,
      }
    },

    async reconcile() {
      const attached: string[] = []
      const missing: string[] = []
      const removedTemp: string[] = []
      for (const task of await ledger.list()) {
        const listed = new Set(task.artifacts)
        const { artifacts, names } = await scan(task.id)
        // 顺手清崩溃残留的原子写临时文件（<产物>.json.tmp-<pid>-<序号>）：不清掉会被 list 永久报成坏文件。
        // 本进程 pid 的临时文件可能是在写的，跳过；删不掉只警告。
        for (const name of names) {
          const match = ORPHAN_TEMP_PATTERN.exec(name)
          if (match === null || match[2] === String(process.pid)) continue
          try {
            await fs.remove(join(artifactsDir(task.id), name))
            removedTemp.push(name)
          } catch (error) {
            console.warn(`[dsh-agent-society] 清理临时文件失败 ${name}: ${messageOf(error)}`)
          }
        }
        for (const artifact of artifacts) {
          if (listed.has(artifact.id)) continue
          await ledger.attachArtifact(task.id, artifact.id)
          attached.push(artifact.id)
        }
        for (const id of task.artifacts) {
          if (!names.has(`${id}${RECORD_SUFFIX}`)) missing.push(id)
        }
      }
      return { attached, missing, removedTemp }
    },
  }
}
