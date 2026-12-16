/**
 * 宿主根服务行入口（`@goodjin2/dsh-agent-society`）。
 *
 * 负责建六个模块的单实例并发布根服务 `agentSociety`（TaskLedger / RoleStore /
 * AgentRegistry / ArtifactStore / BoardStore / SessionLifecycle），工具行与 UI 行都从它取同一份实例。
 * 本行不做按会话的事：没有系统提示词注入，没有监听。root 导演指引只在建任务那一刻
 * 随 society_create_task 的返回值注入（见 root-guidance.ts），不经过这里之外的任何通道。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

import { createAgentRegistry } from './society/agent-registry.ts'
import { createArtifactStore } from './society/artifact-store.ts'
import { createBoardStore } from './society/board-store.ts'
import { createWriteQueue, nodeFs } from './society/fs.ts'
import { createRoleStore } from './society/role-store.ts'
import { loadRootGuidance, ROOT_GUIDANCE, ROOT_PRESET_FILE } from './society/root-guidance.ts'
import {
  createSessionLifecycle,
  type SessionLifecycle,
  type SessionQueryFace,
  type SubagentsFace,
} from './society/session-lifecycle.ts'
import { createTaskLedger } from './society/task-ledger.ts'
import type { AgentRegistry, ArtifactStore, BoardStore, LedgerDeps, RoleStore, TaskLedger } from './society/types.ts'

/** 插件名：必须恰好等于包名（裸包名行同时是宿主根服务行）。 */
export const name = '@goodjin2/dsh-agent-society'

export const inject = [] as const

export const Config = Schema.object({
  /** 数据目录；留空则用 ~/.dsh/agent-society/ */
  dataDir: Schema.string().default(''),
})

/** 根服务面：工具行与 UI 行经 inject 取到的是同一个对象。 */
export interface AgentSocietyService {
  dataDir: string
  tasks: TaskLedger
  roles: RoleStore
  agents: AgentRegistry
  artifacts: ArtifactStore
  board: BoardStore
  lifecycle: SessionLifecycle
  /** root 导演指引全文（建任务时随 create_task 返回值注入；来源见 root-guidance.ts）。 */
  rootGuidance: string
}

interface EntryContext {
  provide(name: string, value: unknown): unknown
  inject?(deps: string[], callback: (child: unknown) => void): unknown
  get?(name: string): unknown
}

function isSubagentsFace(value: unknown): value is SubagentsFace {
  const face = value as Partial<SubagentsFace> | null | undefined
  return (
    face !== null &&
    face !== undefined &&
    typeof face.startActivation === 'function' &&
    typeof face.sendMessage === 'function'
  )
}

function isSessionQueryFace(value: unknown): value is SessionQueryFace {
  const face = value as Partial<SessionQueryFace> | null | undefined
  return face !== null && face !== undefined && typeof face.readSurface === 'function'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function apply(ctx: EntryContext, rawConfig: unknown): () => void {
  const config = (rawConfig ?? {}) as { dataDir?: unknown }
  const dataDir =
    typeof config.dataDir === 'string' && config.dataDir.trim() !== ''
      ? config.dataDir.trim()
      : join(homedir(), '.dsh', 'agent-society')

  // 任务记录与看板互相要用到对方（公共段带看板摘要；改栏目要 bump 公共上下文版本）：
  // 先建任务记录，建好看板后再把看板挂到任务记录的依赖上（调用时才读，不提前）。
  const ledgerDeps: LedgerDeps = {}
  const tasks = createTaskLedger(dataDir, ledgerDeps)
  // 「删角色」与「预留成员绑定」必须互斥：两处共用同一个写队列，
  // 否则一个删角色可以在预留写到一半时插进来，留下指向已删角色的绑定。
  const identityQueue = createWriteQueue()
  const roles = createRoleStore(dataDir, { queue: identityQueue })
  const agents = createAgentRegistry(dataDir, { queue: identityQueue })
  const artifacts = createArtifactStore(dataDir, { ledger: tasks })
  const board = createBoardStore({ dataDir, ledger: tasks })
  ledgerDeps.board = board
  // root 导演指引：缺失种入内置默认、已存在永不覆盖、读失败用内置默认。加载只做一次；
  // 用户改了盘上的文件要重开宿主才生效。
  const rootGuidance = loadRootGuidance(nodeFs(), dataDir)

  // 宿主子代理服务：机会式依赖。行不声明 subagents（缺它时整行会停在待装载），
  // 而是在调用时现取；取不到就让 create_agent / send_message 明确报 HOST_UNAVAILABLE。
  let subagentsFace: SubagentsFace | undefined
  let sessionQueryFace: SessionQueryFace | undefined
  const lifecycle = createSessionLifecycle({
    subagents: () => {
      if (subagentsFace !== undefined) return subagentsFace
      // 注入回调没跟上（服务重挂/换实例）时，直接向 ctx 现取一次。
      let live: unknown
      try {
        live = ctx.get?.('subagents')
      } catch {
        live = undefined
      }
      if (isSubagentsFace(live)) {
        subagentsFace = live
        return live
      }
      return undefined
    },
    // 会话查询服务（clone 读源成员的会话表面用）：同样是机会式依赖，取不到时 clone 明确报 HOST_UNAVAILABLE。
    sessionQuery: () => {
      if (sessionQueryFace !== undefined) return sessionQueryFace
      let live: unknown
      try {
        live = ctx.get?.('sessionQuery')
      } catch {
        live = undefined
      }
      if (isSessionQueryFace(live)) {
        sessionQueryFace = live
        return live
      }
      return undefined
    },
  })

  const service: AgentSocietyService = {
    dataDir,
    tasks,
    roles,
    agents,
    artifacts,
    board,
    lifecycle,
    get rootGuidance() {
      return loadedGuidance
    },
  }
  let loadedGuidance: string = ROOT_GUIDANCE
  void rootGuidance.then(
    (text) => {
      loadedGuidance = text
    },
    (error: unknown) => console.warn(`[dsh-agent-society] 读取 ${ROOT_PRESET_FILE} 失败，用内置指引: ${messageOf(error)}`),
  )

  // 启动对账：补登记「有文件、没登记」的产物（只增不减），顺手清崩溃残留的临时文件；失败只警告，不挡装载。
  void artifacts.reconcile().then(
    ({ attached, missing, removedTemp }) => {
      if (attached.length === 0 && missing.length === 0 && removedTemp.length === 0) return
      console.warn(
        `[dsh-agent-society] 产物启动对账：补登记 ${attached.join('、') || '无'}；` +
          `登记了但文件不在 ${missing.join('、') || '无'}；清掉残留临时文件 ${removedTemp.length} 个`,
      )
    },
    (error: unknown) => console.warn(`[dsh-agent-society] 产物启动对账失败: ${messageOf(error)}`),
  )

  // 服务必须发布到根作用域：预设内部行（tools / ui）经 isolate 解析服务，
  // 只有根级 provide 才能让子上下文看见。根上下文的取法跨 cordis 版本：
  //  1. 全局符号 Symbol.for('cordis.root')（cordis 4.2 恒设，跨模块实例共享）；
  //  2. 插件自带 cordis 的静态 Context.root；
  //  3. 普通属性 ctx.root（旧版宿主）；
  //  4. 兜底 ctx 自身。
  // 第 3 步在未声明属性读取时会抛，必须 try/catch。
  type Providable = { provide(name: string, value: unknown): unknown }
  const ctxAny = ctx as unknown as Record<PropertyKey, unknown>
  const globalRoot = ctxAny[Symbol.for('cordis.root')] as Providable | undefined
  const staticRoot = (Context as { root?: PropertyKey }).root
  const staticRootValue = staticRoot !== undefined ? (ctxAny[staticRoot] as Providable | undefined) : undefined
  let legacyRoot: Providable | undefined
  try {
    legacyRoot = (ctx as { root?: Providable }).root
  } catch {
    legacyRoot = undefined
  }
  const rootCtx = globalRoot ?? staticRootValue ?? legacyRoot ?? (ctx as unknown as Providable)
  const useRoot = typeof rootCtx?.provide === 'function'
  const released = useRoot ? rootCtx.provide('agentSociety', service) : ctx.provide('agentSociety', service)
  const disposeService = typeof released === 'function' ? (released as () => void) : () => {}

  const fibers: Array<{ dispose?: () => void | Promise<void> }> = []
  const track = (fiber: unknown): void => {
    if (typeof fiber === 'object' && fiber !== null) fibers.push(fiber as { dispose?: () => void | Promise<void> })
  }
  track(
    ctx.inject?.(['subagents'], (child) => {
      const subagents = (child as { subagents?: unknown }).subagents
      if (isSubagentsFace(subagents)) subagentsFace = subagents
      // per-inject 清理：fiber 卸载（服务变化/消失）时只清本次注入的这一份。
      const injected = subagents
      ;(child as { effect?: (factory: () => unknown) => unknown }).effect?.(() => () => {
        if (subagentsFace === injected) subagentsFace = undefined
      })
    }),
  )
  track(
    ctx.inject?.(['sessionQuery'], (child) => {
      const sessionQuery = (child as { sessionQuery?: unknown }).sessionQuery
      if (isSessionQueryFace(sessionQuery)) sessionQueryFace = sessionQuery
      // per-inject 清理：fiber 卸载（服务变化/消失）时只清本次注入的这一份。
      const injected = sessionQuery
      ;(child as { effect?: (factory: () => unknown) => unknown }).effect?.(() => () => {
        if (sessionQueryFace === injected) sessionQueryFace = undefined
      })
    }),
  )

  return () => {
    for (const fiber of fibers) {
      try {
        const result = fiber.dispose?.()
        if (result !== undefined && typeof (result as Promise<void>).then === 'function') {
          void (result as Promise<void>).catch(() => {})
        }
      } catch (error) {
        console.warn(`[dsh-agent-society] 释放注入 fiber 失败: ${messageOf(error)}`)
      }
    }
    try {
      disposeService()
    } catch (error) {
      console.warn(`[dsh-agent-society] 撤销根服务失败: ${messageOf(error)}`)
    }
    subagentsFace = undefined
    sessionQueryFace = undefined
  }
}
