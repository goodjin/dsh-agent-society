/**
 * WP4 测试装配：内存文件系统 + v2 存储 + 假宿主 + 根服务 / 工具行 / UI 行装配钩子。
 *
 * 假宿主严格模拟宿主契约，测试靠它验证插件真的按宿主规则行事：
 *  - startActivation：label 必须是非空字符串（真实宿主写子会话档案的要求），provider 只接受 spawn；
 *    agentPreset 与 cwd 原样记录并原样传给启动调用，供测试断言透传；
 *  - sendMessage：严格模拟「直接父子邻接」——只有直接父↔子会话之间才能投递，
 *    兄弟成员直接互发会被拒绝（插件经 rootAgent 句柄代转才能成功）；
 *  - interrupt / drainChildren：按顺序记录，验证下线清理真的发生；
 *  - readSurface：表面事件可按会话注入（conversationEvents 造出 user/assistant 对话摘录），供 clone 使用。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'

import { apply as applyEntry, type AgentSocietyService } from '../../src/entry.ts'
import { createWriteQueue } from '../../src/society/fs.ts'
import { createRoleStore } from '../../src/society/role-store.ts'
import type { SocietyRouteContext } from '../../src/society/routes.ts'
import {
  createSessionLifecycle,
  type SessionLifecycle,
  type SessionQueryFace,
  type SubagentsFace,
} from '../../src/society/session-lifecycle.ts'
import { createTeamRegistry } from '../../src/society/team-registry.ts'
import { buildSocietyTools, type ToolDefinition } from '../../src/society/tools.ts'
import type { RoleStore, TeamRegistry, WorkspaceStore } from '../../src/society/types.ts'
import { createWorkspaceStore } from '../../src/society/workspace-store.ts'
import { apply as applyTools } from '../../src/tools.ts'
import { apply as applyUi } from '../../src/ui.ts'
import { MemoryFs } from './memory-fs.ts'

export const DATA_DIR = '/data'
export const ROOT_ID = 'session-root-1'
export const PROJECT_DIR = '/project'

export type StartSpec = Parameters<SubagentsFace['startActivation']>[0]
type InterruptAuthority = Parameters<NonNullable<SubagentsFace['interrupt']>>[1]

export interface SentMessage {
  sender: unknown
  targetId: string
  content: string
  signal: AbortSignal
}

export interface InterruptCall {
  targetSessionId: string
  authority: InterruptAuthority
}

export interface DrainCall {
  parent: unknown
  childIds: string[]
}

function idOf(agent: unknown): string | undefined {
  const id = (agent as { id?: unknown } | null | undefined)?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** 假宿主子代理服务：严格邻接校验 + 完整调用记录 + 可注入失败。 */
export class FakeSubagents implements SubagentsFace {
  readonly activations: StartSpec[] = []
  /** 成功投进收件箱的消息。 */
  readonly messages: SentMessage[] = []
  /** 被邻接校验拒绝的直接调用（兄弟直发会落在这里）。 */
  readonly rejectedMessages: SentMessage[] = []
  readonly interrupts: InterruptCall[] = []
  readonly drains: DrainCall[] = []
  /** interrupt / drainChildren 的调用顺序。 */
  readonly order: string[] = []
  /** 宿主记下的直接父子关系：childId → 父会话 ID。 */
  readonly parentOf = new Map<string, string>()
  /** startActivation 校验完、返回回执之前执行（可观察此刻的落盘状态）。 */
  onStart: (spec: StartSpec) => void | Promise<void> = () => {}
  startError: Error | undefined
  sendError: Error | undefined
  interruptError: Error | undefined
  drainError: Error | undefined
  echoChildId: ((spec: StartSpec) => string) | undefined
  resultFactory: (() => Promise<unknown>) | undefined
  private messageSeq = 0

  async startActivation(spec: StartSpec): Promise<{ childId: string; result?: Promise<unknown> }> {
    this.activations.push(spec)
    // 照真实宿主把关：continuable 子会话的档案要求 label 是非空字符串。
    if (typeof spec.label !== 'string' || spec.label.trim() === '') {
      throw new Error('session event "subagent/descriptor" carries non-JSON-serializable data')
    }
    if (spec.agentPreset !== undefined && (typeof spec.agentPreset !== 'string' || spec.agentPreset.trim() === '')) {
      throw new Error('INVALID_INPUT: agentPreset 必须是非空字符串')
    }
    if (spec.cwd !== undefined && typeof spec.cwd !== 'string') {
      throw new Error('INVALID_INPUT: cwd 必须是字符串')
    }
    if ((spec.provider as string) !== 'spawn') {
      throw new Error(`NO_PROVIDER: unknown provider ${String(spec.provider)}`)
    }
    await this.onStart(spec)
    if (this.startError !== undefined) throw this.startError
    const parentId = idOf(spec.parent)
    if (parentId !== undefined) this.parentOf.set(spec.childId, parentId)
    const result = this.resultFactory?.()
    return {
      childId: this.echoChildId?.(spec) ?? spec.childId,
      ...(result === undefined ? {} : { result }),
    }
  }

  async sendMessage(
    sender: unknown,
    targetId: string,
    content: Array<{ type: 'text'; text: string }>,
    options: { signal: AbortSignal },
  ): Promise<string> {
    const text = content.map((block) => block.text).join('')
    const senderId = idOf(sender)
    // 严格模拟宿主直接父子邻接：只有直接父→子或子→父可投递，兄弟之间直接发会被拒绝。
    const parentToChild = senderId !== undefined && this.parentOf.get(targetId) === senderId
    const childToParent = senderId !== undefined && this.parentOf.get(senderId) === targetId
    if (!parentToChild && !childToParent) {
      this.rejectedMessages.push({ sender, targetId, content: text, signal: options.signal })
      throw new Error(`FORBIDDEN: 会话 ${senderId ?? '?'} 不能直接给非直接父子会话 ${targetId} 发消息`)
    }
    if (this.sendError !== undefined) throw this.sendError
    this.messages.push({ sender, targetId, content: text, signal: options.signal })
    this.messageSeq += 1
    return `msg-${this.messageSeq}`
  }

  async interrupt(targetSessionId: string, authority: InterruptAuthority): Promise<void> {
    this.order.push('interrupt')
    this.interrupts.push({ targetSessionId, authority })
    if (this.interruptError !== undefined) throw this.interruptError
  }

  async drainChildren(parent: unknown, childIds: readonly string[]): Promise<void> {
    this.order.push('drain')
    this.drains.push({ parent, childIds: [...childIds] })
    if (this.drainError !== undefined) throw this.drainError
  }

  /** 成功投进某个会话收件箱的消息（用来断言 Root 收件箱没被成员互聊打扰）。 */
  inboxOf(sessionId: string): SentMessage[] {
    return this.messages.filter((message) => message.targetId === sessionId)
  }
}

/** 假宿主会话查询服务：记录 readSurface 调用，可按会话注入表面事件、可注入失败。 */
export class FakeSessionQuery implements SessionQueryFace {
  readonly calls: string[] = []
  readonly surfaces = new Map<string, unknown[]>()
  error: Error | undefined
  result: unknown

  async readSurface(sessionId: string): Promise<{ events: unknown[] }> {
    this.calls.push(sessionId)
    if (this.error !== undefined) throw this.error
    if (this.result !== undefined) return this.result as { events: unknown[] }
    return { events: this.surfaces.get(sessionId) ?? [] }
  }
}

export interface ConversationTurn {
  user: string
  assistant: string
}

/**
 * 造一段宿主表面事件：每轮一条 user/message + 一条 assistant/message，
 * 形状与 clone-context.ts 的口径一致（user/message 的 data 是消息本身，assistant 在 data.message 里）。
 */
export function conversationEvents(turns: ConversationTurn[]): Array<{ seq: number; type: string; data: unknown }> {
  const events: Array<{ seq: number; type: string; data: unknown }> = []
  let seq = 0
  for (const turn of turns) {
    seq += 1
    events.push({
      seq,
      type: 'user/message',
      data: { id: `u-${seq}`, role: 'user', content: [{ type: 'text', text: turn.user }] },
    })
    seq += 1
    events.push({
      seq,
      type: 'assistant/message',
      data: {
        id: `a-${seq}`,
        message: { id: `a-${seq}`, role: 'assistant', content: [{ type: 'text', text: turn.assistant }] },
      },
    })
  }
  return events
}

/** 工具执行上下文（宿主传给 execute 的 exec）：调用方会话身份 + 可选 signal。 */
export interface ToolExec {
  agent: { id: string; cwd: string }
  signal?: AbortSignal
}

export interface HarnessOptions {
  fs?: MemoryFs
  rootId?: string
  projectDir?: string
  /** 行配置 projectDir 兜底（模拟 @goodjin2/dsh-agent-society 行的 config.projectDir）。 */
  defaultProjectDir?: string
}

export interface Harness {
  fs: MemoryFs
  roles: RoleStore
  workspaces: WorkspaceStore
  team: TeamRegistry
  host: FakeSubagents
  sessionQuery: FakeSessionQuery
  lifecycle: SessionLifecycle
  tools: ToolDefinition[]
  tool(name: string): ToolDefinition
  rootId: string
  projectDir: string
  workspaceDir: string
  metaDir: string
  rootExec: ToolExec
  /** 成员调用工具时的调用方身份（同一 childId 返回同一对象，便于断言 sender）。 */
  memberExec(childId: string): ToolExec
  call(name: string, args: unknown, exec?: unknown): Promise<unknown>
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const fs = options.fs ?? new MemoryFs()
  const rootId = options.rootId ?? ROOT_ID
  const projectDir = options.projectDir ?? PROJECT_DIR
  const defaultProjectDir = options.defaultProjectDir ?? ''
  let tick = 0
  const now = (): number => 1_700_000_000_000 + ++tick
  // 与 entry.ts 相同：角色、工作空间、团队名册共用一个写队列（身份类写全部串行）。
  const queue = createWriteQueue()
  const roles = createRoleStore(DATA_DIR, { fs, queue })
  const workspaces = createWorkspaceStore(DATA_DIR, { fs, queue, now })
  const team = createTeamRegistry(DATA_DIR, { fs, queue, now })
  const host = new FakeSubagents()
  const sessionQuery = new FakeSessionQuery()
  const lifecycle = createSessionLifecycle({ subagents: () => host, sessionQuery: () => sessionQuery })
  const tools = buildSocietyTools({
    workspaces,
    team,
    roles,
    lifecycle,
    defaultProjectDir: () => defaultProjectDir,
  })
  const rootExec: ToolExec = { agent: { id: rootId, cwd: projectDir } }
  const memberAgents = new Map<string, ToolExec['agent']>()
  const memberExec = (childId: string): ToolExec => {
    let agent = memberAgents.get(childId)
    if (agent === undefined) {
      agent = { id: childId, cwd: projectDir }
      memberAgents.set(childId, agent)
    }
    return { agent }
  }
  return {
    fs,
    roles,
    workspaces,
    team,
    host,
    sessionQuery,
    lifecycle,
    tools,
    tool(name) {
      const found = tools.find((definition) => definition.name === name)
      if (found === undefined) throw new Error(`工具不存在: ${name}`)
      return found
    },
    rootId,
    projectDir,
    workspaceDir: join(projectDir, '.agent-society', rootId),
    metaDir: join(projectDir, '.agent-society', rootId, '.meta'),
    rootExec,
    memberExec,
    call(name, args, exec: unknown = rootExec) {
      return this.tool(name).execute(args, exec)
    },
  }
}

/* ───────────────────────── 根服务 / 工具行 / UI 行装配 ───────────────────────── */

type RouteHandler = (request: IncomingMessage, response: ServerResponse, peer?: unknown) => void | Promise<void>

export interface FakeCordisContext {
  provide(name: string, value: unknown): () => void
  get(name: string): unknown
  setService(name: string, value: unknown): void
  inject(deps: string[], callback: (child: unknown) => void): { dispose(): void }
  effect(factory: () => unknown, label?: string): unknown
}

export interface FakeRootContext {
  ctx: FakeCordisContext
  root: { provide(name: string, value: unknown): () => void }
  provided: Record<string, unknown>
  services: Map<string, unknown>
  /** ctx.effect 收集的清理函数（路由注销器）。 */
  effectCleanups: Array<() => void>
}

/**
 * 假 Cordis 根上下文：根服务经 Symbol.for('cordis.root') 发布到根作用域（与 entry.ts 取法一致），
 * inject 立即以当前服务快照回调一次，effect 记下清理函数供卸载时统一执行。
 */
export function createFakeRootContext(initialServices: Record<string, unknown> = {}): FakeRootContext {
  const services = new Map<string, unknown>(Object.entries(initialServices))
  const provided: Record<string, unknown> = {}
  const effectCleanups: Array<() => void> = []
  const fiberCleanups: Array<() => void> = []
  const root = {
    provide(name: string, value: unknown): () => void {
      provided[name] = value
      return () => {
        delete provided[name]
      }
    },
  }
  const ctx: FakeCordisContext = {
    provide: root.provide,
    get(name: string): unknown {
      return services.get(name)
    },
    setService(name: string, value: unknown): void {
      services.set(name, value)
    },
    inject(deps: string[], callback: (child: unknown) => void): { dispose(): void } {
      const child = {
        ...Object.fromEntries(deps.map((dep) => [dep, services.get(dep)])),
        effect(factory: () => unknown): unknown {
          const cleanup = factory()
          if (typeof cleanup === 'function') fiberCleanups.push(cleanup as () => void)
          return cleanup
        },
      }
      callback(child)
      return {
        dispose(): void {
          for (const cleanup of fiberCleanups.splice(0).reverse()) cleanup()
        },
      }
    },
    effect(factory: () => unknown, _label?: string): unknown {
      const cleanup = factory()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => void)
      return cleanup
    },
  }
  Object.defineProperty(ctx, Symbol.for('cordis.root'), { value: root, enumerable: false })
  return { ctx, root, provided, services, effectCleanups }
}

export interface MountSocietyOptions {
  dataDir: string
  projectDir?: string
  host?: FakeSubagents
  sessionQuery?: FakeSessionQuery
}

export interface MountedSociety {
  ctx: FakeCordisContext
  root: FakeRootContext['root']
  provided: Record<string, unknown>
  service: AgentSocietyService
  /** 工具行注册的工具（卸载后清空）。 */
  tools: ToolDefinition[]
  /** UI 行挂上的路由（卸载后清空）。 */
  routes: Map<string, RouteHandler>
  host: FakeSubagents
  sessionQuery: FakeSessionQuery
  dispose(): void
}

/**
 * 三行入口装配：根服务行 → 工具行 → UI 行，并给出卸载钩子。
 * 卸载后根服务从根上下文撤销、工具注销、路由撤销（测试据此验证清理纪律）。
 */
export function mountSociety(options: MountSocietyOptions): MountedSociety {
  const host = options.host ?? new FakeSubagents()
  const sessionQuery = options.sessionQuery ?? new FakeSessionQuery()
  const routes = new Map<string, RouteHandler>()
  const webServer = {
    register(route: { kind: 'exact'; path: string; handler: RouteHandler }): () => void {
      routes.set(route.path, route.handler)
      return () => {
        routes.delete(route.path)
      }
    },
  }
  const connection = {
    admit(_request: IncomingMessage): { peer: unknown } {
      return { peer: { id: 'test-peer' } }
    },
  }
  const fake = createFakeRootContext({ subagents: host, sessionQuery, webServer, connection })
  const disposeEntry = applyEntry(fake.ctx, {
    dataDir: options.dataDir,
    ...(options.projectDir === undefined ? {} : { projectDir: options.projectDir }),
  })
  const service = fake.provided.agentSociety as AgentSocietyService
  const registered: ToolDefinition[] = []
  const disposeTools = applyTools({
    tools: {
      register(definition: ToolDefinition): unknown {
        registered.push(definition)
        return () => {
          const index = registered.indexOf(definition)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    agentSociety: service,
  })
  const uiCtx: SocietyRouteContext & { agentSociety: AgentSocietyService } = {
    effect: fake.ctx.effect,
    webServer,
    connection,
    agentSociety: service,
  }
  const disposeUi = applyUi(uiCtx)

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    disposeUi()
    disposeTools()
    disposeEntry()
    for (const cleanup of fake.effectCleanups.splice(0).reverse()) cleanup()
  }
  return {
    ctx: fake.ctx,
    root: fake.root,
    provided: fake.provided,
    service,
    tools: registered,
    routes,
    host,
    sessionQuery,
    dispose,
  }
}
