/**
 * WorkspaceStore：v2 工作空间存储。
 *
 * 落盘布局：
 *   <projectDir>/.agent-society/<rootSessionId>/.meta/workspace.json   工作空间元信息
 *   <projectDir>/.agent-society/<rootSessionId>/.meta/context.md       Root 维护的公共上下文
 *   <dataDir>/workspaces-index.json                                    全局索引（rootSessionId → 元信息）
 *
 * 约定：
 *  - rootSessionId 必须通过路径安全校验（禁 `..`、路径分隔符与控制字符），防止穿越；
 *  - ensure 幂等：已存在且 projectDir 一致就原样返回，不重写、不刷新 createdAt；
 *  - updateContext 内容确有变化才把 contextVersion +1（只增不减），写盘失败回滚 context.md；
 *  - sharedContext 按 `rootSessionId@contextVersion` 缓存公共段文本，版本不变不重新渲染；
 *  - 所有写盘走 fs.ts 的 atomicWrite，读改写走 createWriteQueue。
 */

import { join } from 'node:path'

import { atomicWrite, createWriteQueue, isEnoent, messageOf, nodeFs, readJsonFile, requireText } from './fs.ts'
import { renderSharedContext as promptRenderSharedContext } from './prompt.ts'
import {
  SocietyError,
  type RenderSharedContext,
  type SocietyFs,
  type WorkspaceMeta,
  type WorkspaceStore,
  type WorkspaceStoreDeps,
  type WriteQueue,
} from './types.ts'

export const SOCIETY_DIR_NAME = '.agent-society'
export const META_DIR_NAME = '.meta'
export const WORKSPACE_META_FILE = 'workspace.json'
export const CONTEXT_FILE = 'context.md'
export const WORKSPACES_INDEX_FILE = 'workspaces-index.json'

const ROOT_SESSION_ID_MAX = 160
const PROJECT_DIR_MAX = 1024
const CONTEXT_MAX = 200_000
const DEFAULT_CONTEXT_CACHE_LIMIT = 64

/** 校验 rootSessionId：非空、限长、禁 `..` 与路径分隔符及控制字符。非法抛 INVALID_INPUT。 */
export function validateRootSessionId(value: unknown): string {
  const id = requireText(value, 'rootSessionId', ROOT_SESSION_ID_MAX)
  if (id === '.' || id === '..' || id.includes('..')) {
    throw new SocietyError('INVALID_INPUT', 'rootSessionId 不能包含 ..')
  }
  if (/[\\/]/.test(id)) {
    throw new SocietyError('INVALID_INPUT', 'rootSessionId 不能包含路径分隔符')
  }
  if (/[\u0000-\u001f\u007f]/.test(id)) {
    throw new SocietyError('INVALID_INPUT', 'rootSessionId 不能含控制字符')
  }
  return id
}

/** 校验 projectDir：非空字符串、限长、无控制字符。 */
export function validateProjectDir(value: unknown): string {
  if (typeof value !== 'string') throw new SocietyError('INVALID_INPUT', 'projectDir 必须是字符串')
  const dir = value.trim()
  if (dir === '') throw new SocietyError('INVALID_INPUT', 'projectDir 不能为空')
  if (dir.length > PROJECT_DIR_MAX) throw new SocietyError('INVALID_INPUT', `projectDir 超过 ${PROJECT_DIR_MAX} 个字符`)
  if (/[\u0000-\u001f\u007f]/.test(dir)) throw new SocietyError('INVALID_INPUT', 'projectDir 不能含控制字符')
  return dir
}

/** 工作空间目录：<projectDir>/.agent-society/<rootSessionId>。 */
export function workspaceDirOf(projectDir: string, rootSessionId: string): string {
  return join(projectDir, SOCIETY_DIR_NAME, rootSessionId)
}

/** .meta 目录。 */
export function metaDirOf(projectDir: string, rootSessionId: string): string {
  return join(workspaceDirOf(projectDir, rootSessionId), META_DIR_NAME)
}

/** workspace.json 路径。 */
export function workspaceMetaPathOf(projectDir: string, rootSessionId: string): string {
  return join(metaDirOf(projectDir, rootSessionId), WORKSPACE_META_FILE)
}

/** context.md 路径。 */
export function contextPathOf(projectDir: string, rootSessionId: string): string {
  return join(metaDirOf(projectDir, rootSessionId), CONTEXT_FILE)
}

interface WorkspacesIndexFile {
  workspaces: Record<string, WorkspaceMeta>
}

function parseMeta(path: string, value: unknown): WorkspaceMeta {
  const row = value as Partial<WorkspaceMeta> | null
  const ok =
    row !== null &&
    typeof row === 'object' &&
    !Array.isArray(row) &&
    typeof row.rootSessionId === 'string' &&
    row.rootSessionId !== '' &&
    typeof row.projectDir === 'string' &&
    row.projectDir !== '' &&
    typeof row.workspaceDir === 'string' &&
    row.workspaceDir !== '' &&
    typeof row.contextVersion === 'number' &&
    Number.isInteger(row.contextVersion) &&
    row.contextVersion >= 0 &&
    typeof row.createdAt === 'number' &&
    Number.isFinite(row.createdAt)
  if (!ok) throw new SocietyError('CORRUPT_RECORD', `工作空间元信息字段不完整或类型不对: ${path}`)
  return {
    rootSessionId: row.rootSessionId as string,
    projectDir: row.projectDir as string,
    workspaceDir: row.workspaceDir as string,
    contextVersion: row.contextVersion as number,
    createdAt: row.createdAt as number,
  }
}

const defaultRender: RenderSharedContext = (workspace, contextBody) =>
  (promptRenderSharedContext as unknown as RenderSharedContext)(workspace, contextBody)

export function createWorkspaceStore(dataDir: string, deps: WorkspaceStoreDeps = {}): WorkspaceStore {
  const fs: SocietyFs = deps.fs ?? nodeFs()
  const now = deps.now ?? (() => Date.now())
  const enqueue: WriteQueue = deps.queue ?? createWriteQueue()
  const render = deps.render ?? defaultRender
  const cacheLimit = Math.max(1, deps.contextCacheLimit ?? DEFAULT_CONTEXT_CACHE_LIMIT)
  const indexPath = join(dataDir, WORKSPACES_INDEX_FILE)
  /** 公共段缓存：key = `${rootSessionId}@${contextVersion}`。 */
  const contextCache = new Map<string, string>()

  const readIndex = async (): Promise<WorkspacesIndexFile> => {
    const parsed = await readJsonFile(fs, indexPath, '工作空间索引')
    if (parsed === undefined) return { workspaces: {} }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SocietyError('CORRUPT_RECORD', `工作空间索引不是对象: ${indexPath}`)
    }
    const raw = (parsed as { workspaces?: unknown }).workspaces
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new SocietyError('CORRUPT_RECORD', `工作空间索引缺 workspaces 对象: ${indexPath}`)
    }
    const workspaces: Record<string, WorkspaceMeta> = {}
    for (const [key, entry] of Object.entries(raw)) {
      const meta = parseMeta(indexPath, entry)
      if (meta.rootSessionId !== key) {
        throw new SocietyError('CORRUPT_RECORD', `工作空间索引的键与 rootSessionId 不一致: ${indexPath}`)
      }
      workspaces[key] = meta
    }
    return { workspaces }
  }

  const writeIndex = (index: WorkspacesIndexFile): Promise<void> =>
    atomicWrite(fs, indexPath, `${JSON.stringify(index, null, 2)}\n`)

  const readMeta = async (projectDir: string, rootSessionId: string): Promise<WorkspaceMeta | undefined> => {
    const path = workspaceMetaPathOf(projectDir, rootSessionId)
    const parsed = await readJsonFile(fs, path, '工作空间元信息')
    if (parsed === undefined) return undefined
    const meta = parseMeta(path, parsed)
    if (meta.rootSessionId !== rootSessionId) {
      throw new SocietyError('CORRUPT_RECORD', `workspace.json 的 rootSessionId 与路径不一致: ${path}`)
    }
    return meta
  }

  /** 读 context.md 全文；不存在返回 ''；读失败或非 UTF-8 走 IO_ERROR。 */
  const readContextFile = async (projectDir: string, rootSessionId: string): Promise<{ text: string; exists: boolean }> => {
    const path = contextPathOf(projectDir, rootSessionId)
    try {
      return { text: await fs.readFile(path), exists: true }
    } catch (error) {
      if (isEnoent(error)) return { text: '', exists: false }
      throw new SocietyError('IO_ERROR', `读取失败: ${path}`, { cause: error })
    }
  }

  /** 不经写队列的读：先查索引确定 projectDir，再读 workspace.json（权威）。 */
  const getMeta = async (rootSessionId: string): Promise<WorkspaceMeta> => {
    const id = validateRootSessionId(rootSessionId)
    const index = await readIndex()
    const entry = index.workspaces[id]
    if (entry === undefined) throw new SocietyError('NOT_FOUND', `工作空间不存在: ${id}`)
    const meta = await readMeta(entry.projectDir, id)
    if (meta === undefined) {
      throw new SocietyError('NOT_FOUND', `工作空间元数据不存在: ${entry.projectDir}`)
    }
    return meta
  }

  const remember = (key: string, text: string): void => {
    contextCache.delete(key)
    contextCache.set(key, text)
    while (contextCache.size > cacheLimit) {
      const oldest = contextCache.keys().next().value
      if (oldest === undefined) break
      contextCache.delete(oldest)
    }
  }

  return {
    async ensure(rootSessionId, projectDir) {
      const id = validateRootSessionId(rootSessionId)
      const dir = validateProjectDir(projectDir)
      return enqueue(async () => {
        const index = await readIndex()
        const byIndex = index.workspaces[id]
        if (byIndex !== undefined && byIndex.projectDir !== dir) {
          throw new SocietyError('CONFLICT', `工作空间 ${id} 已绑定到另一个项目目录: ${byIndex.projectDir}`)
        }
        const existing = await readMeta(dir, id)
        if (existing !== undefined) {
          if (existing.projectDir !== dir) {
            throw new SocietyError('CONFLICT', `工作空间 ${id} 的 workspace.json 指向另一个项目目录: ${existing.projectDir}`)
          }
          // 幂等：文件与索引都在且一致时零写盘；索引缺这一条就补登记。
          if (byIndex === undefined) {
            index.workspaces[id] = existing
            await writeIndex(index)
          }
          return existing
        }
        const workspaceDir = workspaceDirOf(dir, id)
        const meta: WorkspaceMeta = {
          rootSessionId: id,
          projectDir: dir,
          workspaceDir,
          contextVersion: 0,
          createdAt: byIndex?.createdAt ?? now(),
        }
        await fs.mkdirp(metaDirOf(dir, id))
        await atomicWrite(fs, workspaceMetaPathOf(dir, id), `${JSON.stringify(meta, null, 2)}\n`)
        index.workspaces[id] = meta
        try {
          await writeIndex(index)
        } catch (error) {
          // 索引写失败：撤掉刚建的分片元信息，避免留下索引里查不到的孤儿。
          await fs.remove(workspaceMetaPathOf(dir, id)).catch(() => undefined)
          throw error
        }
        return meta
      })
    },

    async get(rootSessionId) {
      return getMeta(rootSessionId)
    },

    async list() {
      const index = await readIndex()
      const rows: WorkspaceMeta[] = []
      for (const entry of Object.values(index.workspaces)) {
        const meta = await readMeta(entry.projectDir, entry.rootSessionId)
        rows.push(meta ?? entry)
      }
      rows.sort(
        (a, b) =>
          a.createdAt - b.createdAt ||
          (a.rootSessionId < b.rootSessionId ? -1 : a.rootSessionId > b.rootSessionId ? 1 : 0),
      )
      return rows
    },

    async readContext(rootSessionId) {
      const meta = await getMeta(rootSessionId)
      return (await readContextFile(meta.projectDir, meta.rootSessionId)).text
    },

    async updateContext(rootSessionId, content, guard) {
      const id = validateRootSessionId(rootSessionId)
      if (typeof content !== 'string') throw new SocietyError('INVALID_INPUT', 'content 必须是字符串')
      if (content.length > CONTEXT_MAX) throw new SocietyError('INVALID_INPUT', `content 超过 ${CONTEXT_MAX} 个字符`)
      return enqueue(async () => {
        const meta = await getMeta(id)
        const current = await readContextFile(meta.projectDir, meta.rootSessionId)
        await guard?.(meta, current.text)
        if (content === current.text) return meta
        const next: WorkspaceMeta = { ...meta, contextVersion: meta.contextVersion + 1 }
        const contextPath = contextPathOf(meta.projectDir, meta.rootSessionId)
        await atomicWrite(fs, contextPath, content)
        try {
          await atomicWrite(fs, workspaceMetaPathOf(meta.projectDir, meta.rootSessionId), `${JSON.stringify(next, null, 2)}\n`)
        } catch (error) {
          // 版本没写成功：把 context.md 恢复到旧内容（文件原先不存在则删掉），保持内容与版本一致。
          await (current.exists
            ? atomicWrite(fs, contextPath, current.text).catch(() => undefined)
            : fs.remove(contextPath).catch(() => undefined))
          throw error
        }
        return next
      })
    },

    async sharedContext(rootSessionId) {
      const meta = await getMeta(rootSessionId)
      const key = `${meta.rootSessionId}@${meta.contextVersion}`
      const cached = contextCache.get(key)
      if (cached !== undefined) {
        // 命中后移到队尾（最近使用）。
        remember(key, cached)
        return { contextVersion: meta.contextVersion, text: cached }
      }
      const body = (await readContextFile(meta.projectDir, meta.rootSessionId)).text
      let text: string
      try {
        text = render(meta, body === '' ? undefined : body)
      } catch (error) {
        throw new SocietyError('IO_ERROR', `渲染公共段失败: ${messageOf(error)}`, { cause: error })
      }
      remember(key, text)
      return { contextVersion: meta.contextVersion, text }
    },
  }
}
