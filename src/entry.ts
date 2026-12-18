/**
 * 宿主根服务行入口（`@goodjin2/dsh-agent-society`）。
 *
 * 负责建存储与生命周期的单实例并发布根服务 `agentSociety`
 * （WorkspaceStore / TeamRegistry / RoleStore / SessionLifecycle），工具行与 UI 行都从它取同一份实例。
 * 本行不做按会话的事：没有系统提示词注入，没有监听。公共段与个体段只进成员的 user prompt
 * （见 prompt.ts），Root 侧不注入任何按会话变化的内容。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

import { createWriteQueue } from './society/fs.ts'
import { createRoleStore } from './society/role-store.ts'
import {
  createSessionLifecycle,
  type SessionLifecycle,
  type SessionQueryFace,
  type SubagentsFace,
} from './society/session-lifecycle.ts'
import { createTeamRegistry } from './society/team-registry.ts'
import type { RoleStore, TeamRegistry, WorkspaceStore } from './society/types.ts'
import { createWorkspaceStore } from './society/workspace-store.ts'

/** 插件名：必须恰好等于包名（裸包名行同时是宿主根服务行）。 */
export const name = '@goodjin2/dsh-agent-society'

export const inject = [] as const

export const Config = Schema.object({
  /** 数据目录；留空则用 ~/.dsh/agent-society/ */
  dataDir: Schema.string().default(''),
  /** 项目根目录兜底；调用方 agent 上拿不到 cwd/projectDir 时用这个（留空表示未配置）。 */
  projectDir: Schema.string().default(''),
})

/** 根服务面：工具行与 UI 行经 inject 取到的是同一个对象。 */
export interface AgentSocietyService {
  dataDir: string
  workspaces: WorkspaceStore
  team: TeamRegistry
  roles: RoleStore
  lifecycle: SessionLifecycle
  /** 项目根目录兜底（行配置 projectDir）：agent 上拿不到 cwd/projectDir 时的默认项目根目录；空串表示未配置。 */
  defaultProjectDir: string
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

/** 清空在线 Root 句柄表。SessionLifecycle 目前未声明 clearRootHandles（句柄表随实例回收），
 *  有这个方法就调，没有就跳过——卸载纪律：不给下一个 apply 留活引用。 */
function dropRootHandles(lifecycle: SessionLifecycle): void {
  const candidate = lifecycle as unknown as { clearRootHandles?: () => void }
  try {
    candidate.clearRootHandles?.()
  } catch (error) {
    console.warn(`[dsh-agent-society] 清空 Root 句柄表失败: ${messageOf(error)}`)
  }
}

export function apply(ctx: EntryContext, rawConfig: unknown): () => void {
  const config = (rawConfig ?? {}) as { dataDir?: unknown; projectDir?: unknown }
  const dataDir =
    typeof config.dataDir === 'string' && config.dataDir.trim() !== ''
      ? config.dataDir.trim()
      : join(homedir(), '.dsh', 'agent-society')
  const defaultProjectDir = typeof config.projectDir === 'string' ? config.projectDir.trim() : ''

  // 「删角色」与「预留成员绑定」必须互斥：两处共用同一个写队列（v2 成员绑定拷贝的是角色快照，
  // 但共用队列仍是最稳的排他纪律）。工作空间元信息与成员名册同住
  // <project>/.agent-society/<rootSessionId>/.meta/，也一并共用，跨文件写全部串行。
  const identityQueue = createWriteQueue()
  const roles = createRoleStore(dataDir, { queue: identityQueue })
  const workspaces = createWorkspaceStore(dataDir, { queue: identityQueue })
  const team = createTeamRegistry(dataDir, { queue: identityQueue })

  // 宿主子代理服务：机会式依赖。行不声明 subagents（缺它时整行会停在待装载），
  // 而是在调用时现取；取不到就让组队 / 通信 / 下线明确报 HOST_UNAVAILABLE。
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
    workspaces,
    team,
    roles,
    lifecycle,
    defaultProjectDir,
  }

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
    dropRootHandles(lifecycle)
    try {
      disposeService()
    } catch (error) {
      console.warn(`[dsh-agent-society] 撤销根服务失败: ${messageOf(error)}`)
    }
    subagentsFace = undefined
    sessionQueryFace = undefined
  }
}
