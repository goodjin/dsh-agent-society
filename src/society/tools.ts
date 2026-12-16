/**
 * 面向模型的八个工具：任务（society_create_task / society_close_task）、角色
 * （society_create_role / society_delete_role / society_list_roles）、成员
 * （society_create_agent / society_send_message / society_list_agents）。
 *
 * 【工具名一律带 society_ 前缀】宿主原生自带 send_message、list_agents，插件同名注册会被宿主
 * 静默遮蔽：模型工具表里是宿主定义，插件这两条永远调不到且没有任何警告（M1 实机验收踩过）。
 * 容器惯例也是插件工具带前缀（router_、mileone_）。
 *
 * 参数用原生 JSON Schema 描述；execute 在边界守卫后转交存储或会话生命周期；
 * SocietyError 原样上抛（宿主按 code 收敛为 isError），render 输出与返回值一致的 JSON 文本。
 *
 * create_agent 是四条铁律的汇合点，顺序不能调换：
 *   ① 预分配 childId（序号只增不退）→ ② 两处落盘绑定 → 启动会话 → 标记 active；
 *   启动失败 → ④ 只撤销本次预留行。
 */

import { messageOf, requireText } from './fs.ts'
import { composeActivationPrompt, composeFollowUp, renderIndividualContext } from './prompt.ts'
import type { SessionLifecycle } from './session-lifecycle.ts'
import { SocietyError, type AgentRegistry, type RoleStore, type TaskLedger } from './types.ts'

/** 面向模型的一个内容块（与宿主工具输出内容块同形）。 */
export interface ToolContentBlock {
  type: 'text'
  text: string
}

/** 宿主 ctx.tools.register 接受的裸定义形状。 */
export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render(args: unknown, value: unknown): ToolContentBlock[]
  }
  execute(args: unknown, exec: unknown): Promise<unknown>
}

export interface SocietyToolDeps {
  tasks: TaskLedger
  roles: RoleStore
  agents: AgentRegistry
  lifecycle: SessionLifecycle
}

/* ───────────────────────── 边界守卫 ───────────────────────── */

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SocietyError('INVALID_INPUT', `${what} 必须是对象`)
  }
  return value as Record<string, unknown>
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  return value === undefined ? undefined : requireText(value, field, max)
}

/** 调用方会话（exec.agent）；缺失即拒绝，且在 tool 侧不产生任何副作用。 */
function callerOf(exec: unknown): unknown {
  const agent = (exec as { agent?: unknown } | null | undefined)?.agent
  if (agent === undefined || agent === null) {
    throw new SocietyError('INVALID_INPUT', '无法识别调用方会话（exec.agent 缺失）')
  }
  return agent
}

function signalOf(exec: unknown): AbortSignal {
  const signal = (exec as { signal?: unknown } | null | undefined)?.signal
  return signal instanceof AbortSignal ? signal : new AbortController().signal
}

/* ───────────────────────── Schema 片段 ───────────────────────── */

const STRING = (description: string): Record<string, unknown> => ({ type: 'string', description })

function objectSchema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', additionalProperties: false, properties, required }
}

function jsonOutput(schema: Record<string, unknown>): ToolDefinition['output'] {
  return {
    schema,
    render(_args: unknown, value: unknown): ToolContentBlock[] {
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
    },
  }
}

const TASK_OUTPUT = objectSchema({
  taskId: STRING('任务 ID'),
  title: STRING('任务标题'),
  goal: STRING('任务目标'),
  status: { type: 'string', enum: ['open', 'closed'] },
  createdAt: { type: 'number', description: '创建时间（毫秒时间戳）' },
  contextVersion: { type: 'number', description: '公共上下文版本' },
  workspace: STRING('成员共享的工作区目录'),
})

const ROLE_OUTPUT = objectSchema({
  roleId: STRING('角色 ID'),
  name: STRING('角色名称'),
  description: STRING('一句话摘要'),
})

const BINDING_OUTPUT = objectSchema({
  childId: STRING('成员会话 ID（预分配）'),
  taskId: STRING('任务 ID'),
  roleId: STRING('角色 ID'),
  roleName: STRING('角色名称'),
  phase: { type: 'string', enum: ['reserved', 'active'] },
  seq: { type: 'number', description: '该任务该角色的序号' },
  createdAt: { type: 'number', description: '创建时间（毫秒时间戳）' },
})

/* ───────────────────────── 工具 ───────────────────────── */

export function buildSocietyTools(deps: SocietyToolDeps): ToolDefinition[] {
  const createTask: ToolDefinition = {
    name: 'society_create_task',
    description:
      '新建一个 Agent Society 任务：落盘任务记录并建工作区目录。返回 taskId，后续 society_create_agent / society_list_agents 都用它。',
    parameters: objectSchema(
      {
        title: STRING('任务标题（单行）'),
        goal: STRING('任务目标：这次要达成什么、怎么算完成'),
      },
      ['title', 'goal'],
    ),
    output: jsonOutput(TASK_OUTPUT),
    async execute(args) {
      const input = asObject(args, 'society_create_task 参数')
      const task = await deps.tasks.create({
        title: requireText(input.title, 'title', 200),
        goal: requireText(input.goal, 'goal', 20_000),
      })
      return {
        taskId: task.id,
        title: task.title,
        goal: task.goal,
        status: task.status,
        createdAt: task.createdAt,
        contextVersion: task.contextVersion,
        workspace: task.workspace,
      }
    },
  }

  const closeTask: ToolDefinition = {
    name: 'society_close_task',
    description: '关闭任务（幂等）。任务关闭后不能再创建成员，也不能再给它的成员发消息。',
    parameters: objectSchema({ taskId: STRING('任务 ID') }, ['taskId']),
    output: jsonOutput(objectSchema({ taskId: STRING('任务 ID'), status: { type: 'string', enum: ['closed'] } })),
    async execute(args) {
      const input = asObject(args, 'society_close_task 参数')
      const task = await deps.tasks.close(requireText(input.taskId, 'taskId', 64))
      return { taskId: task.id, status: task.status }
    },
  }

  const createRole: ToolDefinition = {
    name: 'society_create_role',
    description:
      '新建一个角色：名称全局唯一。description 是一句话摘要，promptBody 是职责正文（会作为成员个体段注入给该角色的每个成员）。',
    parameters: objectSchema(
      {
        name: STRING('角色名称（唯一）'),
        description: STRING('一句话摘要：这个角色负责什么'),
        promptBody: STRING('职责正文：具体怎么做、边界在哪'),
      },
      ['name', 'description', 'promptBody'],
    ),
    output: jsonOutput(ROLE_OUTPUT),
    async execute(args) {
      const input = asObject(args, 'society_create_role 参数')
      const role = await deps.roles.create({
        name: requireText(input.name, 'name', 64),
        description: requireText(input.description, 'description', 500),
        promptBody: requireText(input.promptBody, 'promptBody', 100_000),
      })
      return { roleId: role.id, name: role.name, description: role.description }
    },
  }

  const deleteRole: ToolDefinition = {
    name: 'society_delete_role',
    description: '按 roleId 删除角色。仍被未关闭任务的成员使用的角色不能删除（先关任务或不再使用）。',
    parameters: objectSchema({ roleId: STRING('角色 ID') }, ['roleId']),
    output: jsonOutput(objectSchema({ roleId: STRING('角色 ID'), deleted: { type: 'boolean' } })),
    async execute(args) {
      const input = asObject(args, 'society_delete_role 参数')
      const role = await deps.roles.read(requireText(input.roleId, 'roleId', 128))
      // 成员续投消息要读角色文件取职责要点；删掉在用角色会让 send_message 失效，所以拒绝。
      // 占用检查放进 remove 的写队列里（与预留成员绑定共用同一个队列）：
      // 检查与删除之间不会再插进一条新的绑定。
      const deleted = await deps.roles.remove(role.id, async (target) => {
        const bindings = (await deps.agents.listAll()).filter((binding) => binding.roleId === target.id)
        const openTasks = new Set<string>()
        for (const binding of bindings) {
          if (openTasks.has(binding.taskId)) continue
          if ((await deps.tasks.read(binding.taskId)).status === 'open') openTasks.add(binding.taskId)
        }
        if (openTasks.size > 0) {
          throw new SocietyError('CONFLICT', `角色 ${target.name} 仍被未关闭任务的成员使用（任务 ${[...openTasks].join('、')}），不能删除`)
        }
      })
      // 读之后、排队之前角色已被别人删掉。
      if (!deleted) throw new SocietyError('NOT_FOUND', `角色不存在: ${role.id}`)
      return { roleId: role.id, deleted }
    },
  }

  const listRoles: ToolDefinition = {
    name: 'society_list_roles',
    description: '列出全部角色（roleId、名称、摘要）。',
    parameters: objectSchema({}),
    output: jsonOutput(objectSchema({ roles: { type: 'array', items: ROLE_OUTPUT } })),
    async execute(args) {
      asObject(args, 'society_list_roles 参数')
      const roles = await deps.roles.list()
      return { roles: roles.map((role) => ({ roleId: role.id, name: role.name, description: role.description })) }
    },
  }

  const createAgent: ToolDefinition = {
    name: 'society_create_agent',
    description:
      '给任务创建一个成员会话（spawn 模式）：预分配 childId、先落盘绑定、再启动会话。briefing 是给这个成员的一次性交办，可省略。返回 childId。',
    parameters: objectSchema(
      {
        taskId: STRING('任务 ID'),
        roleId: STRING('角色 ID（用 society_list_roles 查）'),
        briefing: STRING('给这个成员的一次性交办（可选）'),
      },
      ['taskId', 'roleId'],
    ),
    output: jsonOutput({
      ...BINDING_OUTPUT,
      properties: {
        ...(BINDING_OUTPUT.properties as Record<string, unknown>),
        contextVersion: { type: 'number', description: '启动 prompt 用的公共上下文版本' },
        phaseError: STRING('成员已启动但阶段更新失败时的说明'),
      },
    }),
    async execute(args, exec) {
      const input = asObject(args, 'society_create_agent 参数')
      const taskId = requireText(input.taskId, 'taskId', 64)
      const roleId = requireText(input.roleId, 'roleId', 128)
      const briefing = optionalText(input.briefing, 'briefing', 20_000)
      // 调用方先确认，避免为必然失败的启动留下预留行。
      const parent = callerOf(exec)
      const signal = signalOf(exec)

      const task = await deps.tasks.read(taskId)
      if (task.status !== 'open') throw new SocietyError('CONFLICT', `任务已关闭，不能创建成员: ${task.id}`)
      const role = await deps.roles.read(roleId)

      // ① + ②：预分配 childId，两处落盘成功才往下走。
      // 上面那次读角色不入队：读完之后角色可能已被删。在预留的写队列里（与删角色共用）复查一次，
      // 角色不在就拒绝，不留下指向已删角色的绑定。roles.read 是不入队的纯读，不会自锁。
      const binding = await deps.agents.reserve({ taskId: task.id, roleId: role.id }, async () => {
        await deps.roles.read(role.id)
      })
      try {
        const shared = await deps.tasks.sharedContext(task.id)
        const prompt = composeActivationPrompt(shared.text, renderIndividualContext(role, briefing))
        // label 必须是字符串（宿主写子会话档案时要求），格式照 dsh-router 的惯例。
        const started = await deps.lifecycle.startActivation({
          parent,
          prompt,
          childId: binding.childId,
          label: `${role.name}·${task.id}`,
          signal,
        })

        // 成员已经起来了：阶段更新失败不能回滚（回滚会丢掉对活会话的跟踪），如实带回。
        let phase: 'reserved' | 'active' = 'active'
        let phaseError: string | undefined
        try {
          await deps.agents.markStarted(started.childId)
        } catch (error) {
          phase = 'reserved'
          phaseError = `成员已启动，但阶段更新失败：${messageOf(error)}`
        }
        return {
          childId: binding.childId,
          taskId: task.id,
          roleId: role.id,
          roleName: role.name,
          phase,
          seq: binding.seq,
          contextVersion: shared.contextVersion,
          ...(phaseError === undefined ? {} : { phaseError }),
        }
      } catch (error) {
        // ④ 只撤销本次预留的那一行；撤销本身失败也只告警，不盖住原始错误。
        try {
          await deps.agents.release(binding.childId)
        } catch (rollbackError) {
          console.warn(`[dsh-agent-society] 撤销预留 ${binding.childId} 失败: ${messageOf(rollbackError)}`)
        }
        throw error
      }
    },
  }

  const sendMessage: ToolDefinition = {
    name: 'society_send_message',
    description: '给已有成员会话续投一条消息。消息末尾自动附一行「任务上下文 + 职责要点」，防止成员压缩后忘了自己的职责。',
    parameters: objectSchema(
      {
        agentId: STRING('成员会话 ID（society_create_agent 返回的 childId）'),
        content: STRING('消息内容'),
      },
      ['agentId', 'content'],
    ),
    output: jsonOutput(objectSchema({ agentId: STRING('成员会话 ID'), messageId: STRING('宿主返回的消息 ID') })),
    async execute(args, exec) {
      const input = asObject(args, 'society_send_message 参数')
      const agentId = requireText(input.agentId, 'agentId', 160)
      const content = requireText(input.content, 'content', 100_000)
      const binding = await deps.agents.get(agentId)
      if (binding === undefined) throw new SocietyError('NOT_FOUND', `成员不存在: ${agentId}`)
      const task = await deps.tasks.read(binding.taskId)
      if (task.status !== 'open') throw new SocietyError('CONFLICT', `任务已关闭，不能给成员发消息: ${task.id}`)
      const role = await deps.roles.read(binding.roleId)
      const sender = callerOf(exec)
      const { messageId } = await deps.lifecycle.sendMessage({
        sender,
        childId: agentId,
        content: composeFollowUp(content, task, role),
        signal: signalOf(exec),
      })
      return { agentId, messageId }
    },
  }

  const listAgents: ToolDefinition = {
    name: 'society_list_agents',
    description: '列出任务下的成员（childId、角色、阶段、序号）。',
    parameters: objectSchema({ taskId: STRING('任务 ID') }, ['taskId']),
    output: jsonOutput(objectSchema({ taskId: STRING('任务 ID'), agents: { type: 'array', items: BINDING_OUTPUT } })),
    async execute(args) {
      const input = asObject(args, 'society_list_agents 参数')
      const task = await deps.tasks.read(requireText(input.taskId, 'taskId', 64))
      const [bindings, roles] = await Promise.all([deps.agents.listByTask(task.id), deps.roles.list()])
      const nameOf = new Map(roles.map((role) => [role.id, role.name]))
      return {
        taskId: task.id,
        agents: bindings.map((binding) => ({
          childId: binding.childId,
          taskId: binding.taskId,
          roleId: binding.roleId,
          roleName: nameOf.get(binding.roleId) ?? binding.roleId,
          phase: binding.phase,
          seq: binding.seq,
          createdAt: binding.createdAt,
        })),
      }
    },
  }

  return [createTask, closeTask, createRole, deleteRole, listRoles, createAgent, sendMessage, listAgents]
}
