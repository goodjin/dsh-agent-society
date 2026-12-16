/**
 * TaskLedger：任务记录与公共上下文。
 *
 * 落盘布局：
 *   <dataDir>/tasks/<taskId>/task.json              任务记录（含 rootSessionId 与产物索引 artifacts）
 *   <dataDir>/tasks/<taskId>/workspace/             成员共享的工作区
 *   <dataDir>/tasks/<taskId>/context-template.md    任务上下文模板（可选）
 *
 * 公共段按 (taskId, contextVersion) 缓存文本：同版本复用同一份，
 * 保证同一任务的成员拿到逐字节一致的前缀。手工改 context-template.md 不会 bump 版本，
 * 已缓存的文本继续沿用（M1 已知限制）。
 *
 * 公共段还带一段「看板摘要」：BOARD.md 的四个固定栏目（不含帖子）。栏目由 BoardStore 在写盘后
 * 调 bumpContextVersion 让版本 +1；帖子不进公共段，发帖不 bump。
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { atomicWrite, createWriteQueue, isEnoent, nodeFs, requireText } from './fs.ts'
import { renderBoardSummary, renderSharedContext } from './prompt.ts'
import { SocietyError, type LedgerDeps, type SocietyTask, type TaskLedger } from './types.ts'

const TASKS_DIR = 'tasks'
const TASK_FILE = 'task.json'
const TEMPLATE_FILE = 'context-template.md'
const WORKSPACE_DIR = 'workspace'

const TITLE_MAX = 200
const GOAL_MAX = 20_000

/** 任务 id 只允许字母数字与连字符（我们生成的是 uuid），挡住路径穿越。 */
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/

export function isTaskId(value: string): boolean {
  return TASK_ID_PATTERN.test(value)
}

function requireTaskId(value: unknown): string {
  if (typeof value !== 'string' || !TASK_ID_PATTERN.test(value)) {
    throw new SocietyError('INVALID_INPUT', `非法任务 ID: ${String(value)}`)
  }
  return value
}

/** 任务记录里的产物 ID：只要是「字母数字与连字符」的安全串，格式由 ArtifactStore 负责。 */
const ARTIFACT_ID_SAFE = /^[A-Za-z0-9][A-Za-z0-9-]{0,80}$/

function parseTask(path: string, value: unknown): SocietyTask {
  const record = (value ?? {}) as Partial<SocietyTask>
  // M2 之前的老记录没有 rootSessionId 与 artifacts：前者读成 undefined，后者读成空数组。
  const rootOk =
    record.rootSessionId === undefined || (typeof record.rootSessionId === 'string' && record.rootSessionId !== '')
  const artifactsOk =
    record.artifacts === undefined ||
    (Array.isArray(record.artifacts) && record.artifacts.every((id) => typeof id === 'string' && id !== ''))
  const ok =
    record !== null &&
    typeof record === 'object' &&
    typeof record.id === 'string' &&
    isTaskId(record.id) &&
    typeof record.title === 'string' &&
    typeof record.goal === 'string' &&
    (record.status === 'open' || record.status === 'closed') &&
    typeof record.createdAt === 'number' &&
    Number.isFinite(record.createdAt) &&
    typeof record.contextVersion === 'number' &&
    Number.isInteger(record.contextVersion) &&
    record.contextVersion >= 1 &&
    typeof record.workspace === 'string' &&
    rootOk &&
    artifactsOk
  if (!ok) throw new SocietyError('CORRUPT_RECORD', `任务记录字段不完整或类型不对: ${path}`)
  return {
    id: record.id as string,
    title: record.title as string,
    goal: record.goal as string,
    status: record.status as SocietyTask['status'],
    createdAt: record.createdAt as number,
    contextVersion: record.contextVersion as number,
    workspace: record.workspace as string,
    ...(record.rootSessionId === undefined ? {} : { rootSessionId: record.rootSessionId }),
    artifacts: record.artifacts === undefined ? [] : [...record.artifacts],
  }
}

export function createTaskLedger(dataDir: string, deps: LedgerDeps = {}): TaskLedger {
  const fs = deps.fs ?? nodeFs()
  const now = deps.now ?? (() => Date.now())
  const uuid = deps.uuid ?? (() => randomUUID())
  const enqueue = deps.queue ?? createWriteQueue()

  const tasksDir = join(dataDir, TASKS_DIR)
  const taskDir = (id: string): string => join(tasksDir, id)
  const taskPath = (id: string): string => join(taskDir(id), TASK_FILE)
  const templatePath = (id: string): string => join(taskDir(id), TEMPLATE_FILE)
  const workspacePath = (id: string): string => join(taskDir(id), WORKSPACE_DIR)

  /** `${taskId}@${contextVersion}` → 公共段文本。 */
  const snapshots = new Map<string, string>()
  const warned = new Set<string>()

  const writeTask = (task: SocietyTask): Promise<void> =>
    atomicWrite(fs, taskPath(task.id), `${JSON.stringify(task, null, 2)}\n`)

  const readTask = async (taskId: string): Promise<SocietyTask> => {
    const id = requireTaskId(taskId)
    const path = taskPath(id)
    let text: string
    try {
      text = await fs.readFile(path)
    } catch (error) {
      if (isEnoent(error)) throw new SocietyError('NOT_FOUND', `任务不存在: ${id}`)
      throw new SocietyError('IO_ERROR', `读取失败: ${path}`, { cause: error })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new SocietyError('CORRUPT_RECORD', `任务记录不是合法 JSON: ${path}`, { cause: error })
    }
    return parseTask(path, parsed)
  }

  const readTemplate = async (taskId: string): Promise<string | undefined> => {
    const id = requireTaskId(taskId)
    try {
      return await fs.readFile(templatePath(id))
    } catch (error) {
      if (isEnoent(error)) return undefined
      throw new SocietyError('IO_ERROR', `读取失败: ${templatePath(id)}`, { cause: error })
    }
  }

  return {
    async create(input) {
      const title = requireText(input.title, 'title', TITLE_MAX).replace(/\s+/g, ' ')
      const goal = requireText(input.goal, 'goal', GOAL_MAX)
      const rootSessionId = requireText(input.rootSessionId, 'rootSessionId', 160)
      const id = uuid()
      if (!isTaskId(id)) throw new SocietyError('INVALID_INPUT', `生成的任务 ID 不合法: ${id}`)
      const task: SocietyTask = {
        id,
        title,
        goal,
        status: 'open',
        createdAt: now(),
        contextVersion: 1,
        workspace: workspacePath(id),
        rootSessionId,
        artifacts: [],
      }
      await fs.mkdirp(task.workspace)
      await writeTask(task)
      return task
    },

    read: readTask,

    async list() {
      let names: string[]
      try {
        names = await fs.readdir(tasksDir)
      } catch (error) {
        if (isEnoent(error)) return []
        throw new SocietyError('IO_ERROR', `读取失败: ${tasksDir}`, { cause: error })
      }
      const tasks: SocietyTask[] = []
      for (const name of names) {
        if (!isTaskId(name)) continue
        try {
          tasks.push(await readTask(name))
        } catch (error) {
          if (error instanceof SocietyError && error.code === 'NOT_FOUND') continue
          // 坏掉的任务记录不进清单，但要说得出坏在哪（每个文件只警告一次）。
          if (!warned.has(name)) {
            warned.add(name)
            console.warn(`[dsh-agent-society] 跳过读不出来的任务 ${name}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      tasks.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      return tasks
    },

    // 读-改-写整段排队：并发的 close / writeContextTemplate 不会互相覆盖（丢 bump 或把任务改回 open）。
    async close(taskId) {
      return enqueue(async () => {
        const task = await readTask(taskId)
        if (task.status === 'closed') return task
        const closed: SocietyTask = { ...task, status: 'closed' }
        await writeTask(closed)
        return closed
      })
    },

    readContextTemplate: readTemplate,

    async writeContextTemplate(taskId, content, guard) {
      if (typeof content !== 'string') throw new SocietyError('INVALID_INPUT', 'content 必须是字符串')
      return enqueue(async () => {
        const task = await readTask(taskId)
        // 守卫看到的是此刻的任务记录（身份、是否已关闭都在这里判）；抛错则什么都不写。
        await guard?.(task)
        const current = await readTemplate(task.id)
        if (current === content) return task
        await atomicWrite(fs, templatePath(task.id), content)
        const bumped: SocietyTask = { ...task, contextVersion: task.contextVersion + 1 }
        await writeTask(bumped)
        return bumped
      })
    },

    // 读-改-写整段排队：与 close / writeContextTemplate 互斥。
    async attachArtifact(taskId, artifactId) {
      const id = requireTaskId(taskId)
      const artifact = requireText(artifactId, 'artifactId', 81)
      if (!ARTIFACT_ID_SAFE.test(artifact)) {
        throw new SocietyError('INVALID_INPUT', `非法产物 ID: ${artifact}`)
      }
      return enqueue(async () => {
        const task = await readTask(id)
        if (task.artifacts.includes(artifact)) return task
        const next: SocietyTask = { ...task, artifacts: [...task.artifacts, artifact] }
        await writeTask(next)
        return next
      })
    },

    // 读-改-写整段排队：与 close / writeContextTemplate / attachArtifact 互斥。
    async bumpContextVersion(taskId) {
      return enqueue(async () => {
        const task = await readTask(taskId)
        const bumped: SocietyTask = { ...task, contextVersion: task.contextVersion + 1 }
        await writeTask(bumped)
        return bumped
      })
    },

    async sharedContext(taskId) {
      const task = await readTask(taskId)
      const key = `${task.id}@${task.contextVersion}`
      const cached = snapshots.get(key)
      if (cached !== undefined) return { contextVersion: task.contextVersion, text: cached }
      const boardSections = deps.board === undefined ? [] : await deps.board.readSections(task.id)
      const text = renderSharedContext(task, await readTemplate(task.id), renderBoardSummary(boardSections))
      snapshots.set(key, text)
      return { contextVersion: task.contextVersion, text }
    },
  }
}
