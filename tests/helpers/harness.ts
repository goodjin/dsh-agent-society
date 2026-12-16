/**
 * 测试装配：内存文件系统 + 各个存储 + 假宿主（subagents / sessionQuery）。
 * 宿主调用一律走 fake，不拉真实宿主。
 */

import { createAgentRegistry } from '../../src/society/agent-registry.ts'
import { createArtifactStore } from '../../src/society/artifact-store.ts'
import { createBoardStore } from '../../src/society/board-store.ts'
import { createWriteQueue } from '../../src/society/fs.ts'
import { ROOT_GUIDANCE } from '../../src/society/root-guidance.ts'
import { createRoleStore } from '../../src/society/role-store.ts'
import {
  createSessionLifecycle,
  type SessionLifecycle,
  type SessionQueryFace,
  type SubagentsFace,
} from '../../src/society/session-lifecycle.ts'
import { createTaskLedger } from '../../src/society/task-ledger.ts'
import { buildSocietyTools, type ToolDefinition } from '../../src/society/tools.ts'
import type { AgentRegistry, ArtifactStore, BoardStore, LedgerDeps, RoleStore, TaskLedger } from '../../src/society/types.ts'
import { MemoryFs } from './memory-fs.ts'

export const DATA_DIR = '/data'

export type StartSpec = Parameters<SubagentsFace['startActivation']>[0]

export interface SentMessage {
  sender: unknown
  childId: string
  content: string
  signal: AbortSignal
}

/** 假宿主子代理服务：记录每次调用，可注入失败与回调。 */
export class FakeSubagents implements SubagentsFace {
  readonly activations: StartSpec[] = []
  readonly messages: SentMessage[] = []
  /** startActivation 调用时执行（在存储读写之后、返回回执之前）。 */
  onStart: (spec: StartSpec) => void | Promise<void> = () => {}
  startError: Error | undefined
  /** 伪造回执里的 childId（默认原样回显）。 */
  echoChildId: ((spec: StartSpec) => string) | undefined
  /** 伪造回执里的 result（默认没有）。 */
  resultFactory: (() => Promise<unknown>) | undefined
  sendError: Error | undefined
  private messageSeq = 0

  async startActivation(spec: StartSpec): Promise<{ childId: string; result?: Promise<unknown> }> {
    this.activations.push(spec)
    // 照真实宿主把关：continuable 子会话的档案要求 label 是字符串，缺了宿主就抛这条错。
    if (typeof spec.label !== 'string' || spec.label === '') {
      throw new Error('session event "subagent/descriptor" carries non-JSON-serializable data')
    }
    if (spec.provider !== 'spawn' && spec.provider !== 'fork') {
      throw new Error(`NO_PROVIDER: unknown provider ${String(spec.provider)}`)
    }
    // 照真实宿主把关：fork 后端不支持另选预设（assertCapabilities → UNSUPPORTED_CAPABILITY）。
    if (spec.provider === 'fork' && (spec.agentPreset !== undefined || spec.agentOptions?.agentPreset !== undefined)) {
      throw new Error('UNSUPPORTED_CAPABILITY: fork provider does not support agentPreset')
    }
    await this.onStart(spec)
    if (this.startError !== undefined) throw this.startError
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
    this.messages.push({
      sender,
      childId: targetId,
      content: content.map((block) => block.text).join(''),
      signal: options.signal,
    })
    if (this.sendError !== undefined) throw this.sendError
    this.messageSeq += 1
    return `msg-${this.messageSeq}`
  }
}

/**
 * 假宿主会话查询服务：记录每次 readSurface 的会话 ID，可按会话给事件、可注入失败。
 * readSurface 是方法调用（真实实现内部用 this），所以这里也只以方法形式提供。
 */
export class FakeSessionQuery implements SessionQueryFace {
  readonly calls: string[] = []
  /** 会话 ID → 表面事件；没登记的会话返回空事件列表。 */
  readonly surfaces = new Map<string, unknown[]>()
  error: Error | undefined
  /** 伪造返回值（默认按 surfaces 给）；用来测「宿主返回的形状不对」。 */
  result: unknown

  async readSurface(sessionId: string): Promise<{ events: unknown[] }> {
    this.calls.push(sessionId)
    if (this.error !== undefined) throw this.error
    if (this.result !== undefined) return this.result as { events: unknown[] }
    return { events: this.surfaces.get(sessionId) ?? [] }
  }
}

export interface Harness {
  fs: MemoryFs
  tasks: TaskLedger
  roles: RoleStore
  agents: AgentRegistry
  artifacts: ArtifactStore
  board: BoardStore
  host: FakeSubagents
  sessionQuery: FakeSessionQuery
  lifecycle: SessionLifecycle
  tools: ToolDefinition[]
  tool(name: string): ToolDefinition
  /** 工具执行上下文：宿主传入的调用方会话。 */
  exec: { agent: { id: string }; signal?: AbortSignal }
  indexPath: string
  shardPath(taskId: string): string
}

export function createHarness(fs: MemoryFs = new MemoryFs()): Harness {
  let taskSeq = 0
  const ledgerDeps: LedgerDeps = {
    fs,
    uuid: () => `task-${String(++taskSeq).padStart(4, '0')}`,
    now: () => 1_700_000_000_000 + taskSeq,
  }
  const tasks = createTaskLedger(DATA_DIR, ledgerDeps)
  // 与 entry.ts 一样：角色与成员登记共用一个写队列。
  const identityQueue = createWriteQueue()
  const roles = createRoleStore(DATA_DIR, { fs, queue: identityQueue })
  const agents = createAgentRegistry(DATA_DIR, { fs, now: () => 1_700_000_000_000 + taskSeq, queue: identityQueue })
  let artifactSeq = 0
  const artifacts = createArtifactStore(DATA_DIR, {
    fs,
    ledger: tasks,
    now: () => 1_700_000_000_000 + ++artifactSeq,
  })
  let boardSeq = 0
  const board = createBoardStore({ dataDir: DATA_DIR, ledger: tasks, fs, now: () => 1_700_000_000_000 + ++boardSeq })
  // 与 entry.ts 同样的挂法：建好看板后挂到任务记录的依赖上（测试装配里 ledgerDeps 是同一个对象）。
  Object.assign(ledgerDeps, { board })
  const host = new FakeSubagents()
  const sessionQuery = new FakeSessionQuery()
  const lifecycle = createSessionLifecycle({ subagents: () => host, sessionQuery: () => sessionQuery })
  const tools = buildSocietyTools({ tasks, roles, agents, lifecycle, artifacts, board, rootGuidance: () => ROOT_GUIDANCE })
  return {
    fs,
    tasks,
    roles,
    agents,
    artifacts,
    board,
    host,
    sessionQuery,
    lifecycle,
    tools,
    tool(name) {
      const found = tools.find((definition) => definition.name === name)
      if (found === undefined) throw new Error(`工具不存在: ${name}`)
      return found
    },
    exec: { agent: { id: 'parent-session' } },
    indexPath: `${DATA_DIR}/agents-index.json`,
    shardPath: (taskId) => `${DATA_DIR}/tasks/${taskId}/agents.json`,
  }
}

/** 建一个任务和一个角色，返回两者的 id。 */
export async function seedTaskAndRole(
  h: Harness,
  role: { name?: string; description?: string; promptBody?: string } = {},
): Promise<{ taskId: string; roleId: string }> {
  const task = await h.tasks.create({
    title: '实现登录接口',
    goal: '登录接口可用且有测试',
    rootSessionId: h.exec.agent.id,
  })
  const created = await h.roles.create({
    name: role.name ?? '编码员',
    description: role.description ?? '按规格写代码并自测',
    promptBody: role.promptBody ?? '按任务说明实现。\n\n写完自测，报告先说结论。',
  })
  return { taskId: task.id, roleId: created.id }
}
