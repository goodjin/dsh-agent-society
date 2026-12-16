/**
 * 面向模型的十七个工具：任务（society_create_task / society_close_task）、角色
 * （society_create_role / society_delete_role / society_list_roles）、成员
 * （society_create_agent / society_send_message / society_message_member / society_list_agents）、
 * 看板（society_board_read / society_board_post / society_board_update）、
 * 上下文模板（society_update_task_context）、产物
 * （society_submit_artifact / society_review_artifact / society_finalize_artifact / society_list_artifacts）。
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
 * 三种组队方式共用这条顺序：spawn / fork 走同一个启动请求（provider 不同），
 * clone 在 ① 之前先读源成员的会话表面（读失败则不产生预留行）。
 *
 * 产物三条写工具（submit / review / finalize）、看板两条写工具与上下文模板的身份与权限都在守卫里判：
 * 守卫由各自的存储在写队列内、读完记录之后、写盘之前调用，
 * 成员数、任务状态都以守卫执行那一刻的记录为准。
 */

import { projectArtifact } from './artifact-store.ts'
import { renderRootGuidance } from './root-guidance.ts'
import { BOARD_SECTION_IDS } from './board-doc.ts'
import { buildCarriedContext } from './clone-context.ts'
import { messageOf, requireText } from './fs.ts'
import { composeActivationPrompt, composeFollowUp, composeMemberMessage, renderIndividualContext } from './prompt.ts'
import type { SessionLifecycle } from './session-lifecycle.ts'
import {
  SocietyError,
  type AgentBinding,
  type AgentRegistry,
  type ArtifactStore,
  type BoardSectionId,
  type BoardStore,
  type RoleStore,
  type SocietyTask,
  type TaskLedger,
} from './types.ts'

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
  artifacts: ArtifactStore
  board: BoardStore
  /** root 导演指引全文（调用时现取：装载初期可能还是内置默认）。 */
  rootGuidance: () => string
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

/** 调用方会话 ID：宿主传入的 exec.agent.id（成员会话里就是它的 childId）。 */
function callerIdOf(exec: unknown): string {
  const id = (callerOf(exec) as { id?: unknown }).id
  if (typeof id !== 'string' || id.trim() === '') {
    throw new SocietyError('INVALID_INPUT', '无法识别调用方会话 ID（exec.agent.id 缺失）')
  }
  return id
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
  rootGuidance: STRING('任务总管（root / 导演）指引：组队怎么选、怎么沟通、怎么收口'),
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

const PROBLEMS_OUTPUT = {
  type: 'array',
  items: objectSchema({ file: STRING('文件名'), reason: STRING('读不出来的原因') }),
}

const CARRIED_OUTPUT = objectSchema({
  sourceAgentId: STRING('源成员会话 ID'),
  completeTurns: { type: 'number', description: '源会话里的完整回合总数' },
  carriedTurnSeqs: { type: 'array', items: { type: 'number' }, description: '带进新成员的回合序号（升序）' },
  openingIncluded: { type: 'boolean', description: '是否单独带了开头目标段' },
  droppedTurns: { type: 'number', description: '因超出条数或预算没带的完整回合数' },
  characters: { type: 'number', description: '带入文本的字符数' },
  truncated: { type: 'boolean', description: '是否有单条消息被截断' },
  note: STRING('这不是等价克隆的说明'),
})

const BOARD_SECTION_OUTPUT = objectSchema({
  id: { type: 'string', enum: [...BOARD_SECTION_IDS], description: '栏目 ID' },
  title: STRING('栏目标题'),
  content: STRING('栏目内容（文件里还没有这个栏目时为空串）'),
})

const BOARD_POST_OUTPUT = objectSchema({
  seq: { type: 'number', description: '帖子序号（只增）' },
  category: STRING('分类'),
  title: STRING('标题'),
  body: STRING('正文'),
  authorAgentId: STRING('作者会话 ID'),
  authorRoleId: STRING('作者角色 ID（root 发帖时没有）'),
  createdAt: { type: 'number', description: '发帖时刻（毫秒时间戳）' },
})

/* ───────────────────────── 工具 ───────────────────────── */

export function buildSocietyTools(deps: SocietyToolDeps): ToolDefinition[] {
  const createTask: ToolDefinition = {
    name: 'society_create_task',
    description:
      '新建一个 Agent Society 任务：落盘任务记录并建工作区目录。调用它的会话成为这个任务的 root（任务总管），返回值里附一段 root 指引（组队、沟通、收口）。返回 taskId，后续 society_create_agent / society_list_agents 都用它。',
    parameters: objectSchema(
      {
        title: STRING('任务标题（单行）'),
        goal: STRING('任务目标：这次要达成什么、怎么算完成'),
      },
      ['title', 'goal'],
    ),
    output: jsonOutput(TASK_OUTPUT),
    async execute(args, exec) {
      const input = asObject(args, 'society_create_task 参数')
      const task = await deps.tasks.create({
        title: requireText(input.title, 'title', 200),
        goal: requireText(input.goal, 'goal', 20_000),
        // 记下创建它的会话：之后只有它能定稿这个任务的产物。
        rootSessionId: callerIdOf(exec),
      })
      return {
        taskId: task.id,
        title: task.title,
        goal: task.goal,
        status: task.status,
        createdAt: task.createdAt,
        contextVersion: task.contextVersion,
        workspace: task.workspace,
        // 只在建任务这一刻注入一次：调用会话从此是这个任务的 root。
        rootGuidance: renderRootGuidance(deps.rootGuidance()),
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
      '给任务创建一个成员会话：预分配 childId、先落盘绑定、再启动会话。mode 选组队方式：spawn（默认，全新会话，只知道本任务的公共上下文和 briefing 里的交办）；fork（继承你当前会话的上下文、沿用你的预设，不能另选预设，关键背景请写进 briefing）；clone（带上 sourceAgentId 指定的同任务成员最近的对话摘录，不是等价克隆）。briefing 是给这个成员的一次性交办，可省略。返回 childId。',
    parameters: objectSchema(
      {
        taskId: STRING('任务 ID'),
        roleId: STRING('角色 ID（用 society_list_roles 查）'),
        briefing: STRING('给这个成员的一次性交办（可选）'),
        mode: { type: 'string', enum: ['spawn', 'fork', 'clone'], description: '组队方式，默认 spawn' },
        sourceAgentId: STRING('clone 模式的源成员会话 ID（仅 clone 必填）'),
      },
      ['taskId', 'roleId'],
    ),
    output: jsonOutput({
      ...BINDING_OUTPUT,
      properties: {
        ...(BINDING_OUTPUT.properties as Record<string, unknown>),
        contextVersion: { type: 'number', description: '启动 prompt 用的公共上下文版本' },
        mode: { type: 'string', enum: ['spawn', 'fork', 'clone'], description: '实际用的组队方式' },
        carriedContext: CARRIED_OUTPUT,
        note: STRING('fork 模式的说明'),
        ignored: { type: 'array', items: STRING('被忽略的 preset 参数'), description: 'fork 模式下被忽略的 preset 参数' },
        phaseError: STRING('成员已启动但阶段更新失败时的说明'),
      },
    }),
    async execute(args, exec) {
      const input = asObject(args, 'society_create_agent 参数')
      const taskId = requireText(input.taskId, 'taskId', 64)
      const roleId = requireText(input.roleId, 'roleId', 128)
      const briefing = optionalText(input.briefing, 'briefing', 20_000)
      const mode = input.mode ?? 'spawn'
      if (mode !== 'spawn' && mode !== 'fork' && mode !== 'clone') {
        throw new SocietyError('INVALID_INPUT', `mode 必须是 spawn、fork 或 clone: ${String(mode)}`)
      }
      const sourceAgentId = optionalText(input.sourceAgentId, 'sourceAgentId', 160)
      if (mode !== 'clone' && sourceAgentId !== undefined) {
        throw new SocietyError('INVALID_INPUT', 'sourceAgentId 只在 mode=clone 时可用')
      }
      // 调用方先确认，避免为必然失败的启动留下预留行。
      const parent = callerOf(exec)
      const callerId = callerIdOf(exec)
      const signal = signalOf(exec)

      const task = await deps.tasks.read(taskId)
      if (task.status !== 'open') throw new SocietyError('CONFLICT', `任务已关闭，不能创建成员: ${task.id}`)
      const role = await deps.roles.read(roleId)

      // clone：先读源成员的会话表面并选段。放在预留之前——读失败就不产生预留行。
      let carried: ReturnType<typeof buildCarriedContext> | undefined
      if (mode === 'clone') {
        if (sourceAgentId === undefined) throw new SocietyError('INVALID_INPUT', 'mode=clone 必须给出 sourceAgentId')
        const source = await deps.agents.get(sourceAgentId)
        if (source === undefined) throw new SocietyError('NOT_FOUND', `源成员不存在: ${sourceAgentId}`)
        if (source.taskId !== task.id) {
          throw new SocietyError('FORBIDDEN', `源成员 ${sourceAgentId} 不属于任务 ${task.id}，不能 clone`)
        }
        const { events } = await deps.lifecycle.readSurface({ sessionId: source.childId })
        carried = buildCarriedContext(source.childId, events)
        if (carried.text === '') {
          throw new SocietyError(
            'CONFLICT',
            `源成员 ${source.childId} 还没有完整回合（没结束过一轮对话），现在 clone 不到内容；等它回完一轮再试`,
          )
        }
      }

      // ① + ②：预分配 childId，两处落盘成功才往下走。
      // 上面那次读角色不入队：读完之后角色可能已被删。在预留的写队列里（与删角色共用）复查一次，
      // 角色不在就拒绝，不留下指向已删角色的绑定。roles.read 是不入队的纯读，不会自锁。
      // parentChildId 记下是谁组的队（会话树归属），message_member 的同树校验靠它。
      const binding = await deps.agents.reserve(
        {
          taskId: task.id,
          roleId: role.id,
          parentChildId: callerId,
          ...(sourceAgentId === undefined ? {} : { sourceAgentId }),
        },
        async () => {
          await deps.roles.read(role.id)
        },
      )
      try {
        const shared = await deps.tasks.sharedContext(task.id)
        const prompt = composeActivationPrompt(shared.text, renderIndividualContext(role, briefing, carried?.text))
        // label 必须是字符串（宿主写子会话档案时要求），格式照 dsh-router 的惯例。
        const started = await deps.lifecycle.startActivation({
          parent,
          prompt,
          childId: binding.childId,
          label: `${role.name}·${task.id}`,
          mode: mode === 'fork' ? 'fork' : 'spawn',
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
          mode,
          ...(carried === undefined ? {} : { carriedContext: carried.summary }),
          ...(mode === 'fork'
            ? { note: 'fork 继承的是调用会话的上下文（截到调用会话最后一个完整回合），沿用调用会话的预设，不能另选预设；关键背景请写进 briefing。' }
            : {}),
          ...(started.ignored === undefined ? {} : { ignored: started.ignored }),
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

  const DELIVERED_NOTE =
    'messageId 只表示消息已投进对方收件箱，不代表对方已读或已处理；对方可能正在忙，要紧的事请在看板上留帖。'

  /**
   * 成员所属会话树的根：沿 parentChildId 往上走，父不是本任务成员时那个父就是树根（root 会话）。
   * 老记录没有 parentChildId、链断了或成环时返回 undefined（不可知，同树校验跳过）。
   */
  function treeRootOf(binding: AgentBinding, byId: Map<string, AgentBinding>): string | undefined {
    let current = binding
    const seen = new Set<string>()
    for (;;) {
      const parentId = current.parentChildId
      if (parentId === undefined || seen.has(current.childId)) return undefined
      seen.add(current.childId)
      const parent = byId.get(parentId)
      if (parent === undefined) return parentId
      current = parent
    }
  }

  const messageMember: ToolDefinition = {
    name: 'society_message_member',
    description:
      '给同一任务里的另一位成员同步直发一条消息（成员之间点对点），消息开头自动注明发送者。返回的 messageId 只表示消息已投进对方收件箱，不代表对方已读或已处理；需要留痕、让全任务都看得到的内容请用 society_board_post。root 给成员发消息请用 society_send_message。',
    parameters: objectSchema(
      {
        targetAgentId: STRING('收件成员会话 ID（society_list_agents 里的 childId）'),
        content: STRING('消息内容'),
      },
      ['targetAgentId', 'content'],
    ),
    output: jsonOutput(
      objectSchema({
        targetAgentId: STRING('收件成员会话 ID'),
        messageId: STRING('宿主返回的消息 ID'),
        from: objectSchema({ agentId: STRING('发送成员会话 ID'), roleId: STRING('发送成员角色 ID') }),
        note: STRING('入箱语义说明'),
      }),
    ),
    async execute(args, exec) {
      const input = asObject(args, 'society_message_member 参数')
      const targetAgentId = requireText(input.targetAgentId, 'targetAgentId', 160)
      const content = requireText(input.content, 'content', 100_000)
      const sender = callerOf(exec)
      // 发送者从调用会话反查：模型传什么都不改变它。
      const from = await deps.agents.get(callerIdOf(exec))
      if (from === undefined) {
        throw new SocietyError('FORBIDDEN', '只有任务成员可以给成员发消息（root 给成员发消息请用 society_send_message）')
      }

      const target = await deps.agents.get(targetAgentId)
      if (target === undefined) throw new SocietyError('NOT_FOUND', `成员不存在: ${targetAgentId}`)
      if (target.taskId !== from.taskId) {
        throw new SocietyError(
          'FORBIDDEN',
          `成员 ${targetAgentId} 属于任务 ${target.taskId}，不在你所属的任务 ${from.taskId} 里；跨任务请走各自任务的看板`,
        )
      }
      if (target.childId === from.childId) throw new SocietyError('INVALID_INPUT', '不能给自己发消息')
      const task = await deps.tasks.read(target.taskId)
      if (task.status !== 'open') throw new SocietyError('CONFLICT', `任务已关闭，不能给成员发消息: ${task.id}`)

      // 同树校验：两边都能追到树根且树根不同，说明分属两组，直发会越界；任一边追不到（老记录）就跳过，
      // 宿主自己的同树校验仍然兜底。
      const byId = new Map((await deps.agents.listByTask(task.id)).map((binding) => [binding.childId, binding]))
      const fromRoot = treeRootOf(from, byId)
      const targetRoot = treeRootOf(target, byId)
      if (fromRoot !== undefined && targetRoot !== undefined && fromRoot !== targetRoot) {
        throw new SocietyError(
          'FORBIDDEN',
          `你与成员 ${targetAgentId} 不在同一棵会话树下（分属不同的组），不能直发；请改用看板 society_board_post`,
        )
      }

      const { messageId } = await deps.lifecycle.sendMessage({
        sender,
        childId: target.childId,
        content: composeMemberMessage(from.childId, from.roleId, content),
        signal: signalOf(exec),
      })
      return {
        targetAgentId: target.childId,
        messageId,
        from: { agentId: from.childId, roleId: from.roleId },
        note: DELIVERED_NOTE,
      }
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

  /* ───────────────────────── 产物（M2） ───────────────────────── */

  const STATUS_ENUM = { type: 'string', enum: ['draft', 'approved', 'final'] }
  const ARTIFACT_VERSION_OUTPUT = objectSchema({
    version: { type: 'number', description: '版本号' },
    status: STATUS_ENUM,
    changeSummary: STRING('这一版改了什么'),
    createdAt: { type: 'number', description: '提交时刻（毫秒时间戳）' },
    createdByAgentId: STRING('提交这一版的成员会话 ID'),
    contentPath: STRING('产物内容位置'),
    derivedFrom: STRING('派生来源（可选）'),
    reviews: {
      type: 'array',
      items: objectSchema({
        reviewer: STRING('评审人会话 ID'),
        verdict: { type: 'string', enum: ['approve', 'request_changes'] },
        comment: STRING('评审意见（可选）'),
        at: { type: 'number', description: '评审时刻（毫秒时间戳）' },
      }),
    },
  })
  const ARTIFACT_OUTPUT = objectSchema({
    artifactId: STRING('产物 ID'),
    taskId: STRING('任务 ID'),
    name: STRING('产物名称'),
    category: STRING('分类'),
    createdByAgentId: STRING('首个版本的提交者会话 ID'),
    status: STATUS_ENUM,
    currentVersion: { type: 'number', description: '当前版本号' },
    versions: { type: 'array', items: ARTIFACT_VERSION_OUTPUT },
  })

  interface TaskCaller {
    task: SocietyTask
    /** 调用方是不是创建该任务的会话（root）。 */
    isRoot: boolean
    /** 调用方是不是该任务的成员。 */
    isMember: boolean
    /** 调用方在该任务里的成员绑定（是成员时）。 */
    member?: AgentBinding
    /** 该任务的成员数（含尚未启动的预留行）：≥2 算多人任务。 */
    memberCount: number
  }

  /**
   * 以此刻的记录判定调用方在任务里的身份。只调不入队的读方法，
   * 所以能安全地在各存储写队列的守卫里调用（守卫里调排队方法会自锁）。
   */
  async function callerInTask(deps: SocietyToolDeps, callerId: string, taskId: string): Promise<TaskCaller> {
    const task = await deps.tasks.read(taskId)
    const bindings = await deps.agents.listByTask(task.id)
    const member = bindings.find((binding) => binding.childId === callerId)
    return {
      task,
      isRoot: task.rootSessionId !== undefined && task.rootSessionId === callerId,
      isMember: member !== undefined,
      ...(member === undefined ? {} : { member }),
      memberCount: bindings.length,
    }
  }

  function requireOpenTask(task: SocietyTask, action = '再改动产物'): void {
    if (task.status !== 'open') {
      throw new SocietyError('CONFLICT', `任务已关闭，不能${action}: ${task.id}`)
    }
  }

  const submitArtifact: ToolDefinition = {
    name: 'society_submit_artifact',
    description:
      '登记你的产出（任务成员专用）。同名产物加一个新版本（新版本回到待审 draft），异名则新建。changeSummary 写清这一版改了什么，contentPath 写产物内容在哪，derivedFrom 注明派生来源。提交者以调用会话为准，不接受参数指定。',
    parameters: objectSchema(
      {
        taskId: STRING('任务 ID'),
        name: STRING('产物名称（同一任务内同名即同一产物的不同版本）'),
        category: STRING('分类（如 report / code / design；建后不改）'),
        changeSummary: STRING('这一版改了什么'),
        contentPath: STRING('产物内容位置（如工作区里的文件路径）'),
        derivedFrom: STRING('派生来源：基于哪个产物或版本改的（可选）'),
      },
      ['taskId', 'name', 'category', 'changeSummary', 'contentPath'],
    ),
    output: jsonOutput(
      objectSchema({
        artifactId: STRING('产物 ID'),
        taskId: STRING('任务 ID'),
        name: STRING('产物名称'),
        category: STRING('分类'),
        version: { type: 'number', description: '这次提交的版本号' },
        status: STATUS_ENUM,
        createdByAgentId: STRING('这一版的提交者会话 ID'),
        created: { type: 'boolean', description: 'true 新建了产物；false 给已有产物加了新版本' },
      }),
    ),
    async execute(args, exec) {
      const input = asObject(args, 'society_submit_artifact 参数')
      const taskId = requireText(input.taskId, 'taskId', 64)
      const callerId = callerIdOf(exec)
      const { artifact, version, created } = await deps.artifacts.submit(
        {
          taskId,
          name: requireText(input.name, 'name', 200),
          category: requireText(input.category, 'category', 64),
          changeSummary: requireText(input.changeSummary, 'changeSummary', 2_000),
          contentPath: requireText(input.contentPath, 'contentPath', 2_000),
          derivedFrom: optionalText(input.derivedFrom, 'derivedFrom', 200),
          // 提交者从调用会话反查：模型传什么都不改变它。
          agentId: callerId,
        },
        async () => {
          const caller = await callerInTask(deps, callerId, taskId)
          requireOpenTask(caller.task)
          if (!caller.isMember) {
            throw new SocietyError(
              'FORBIDDEN',
              `只有任务 ${taskId} 的成员可以提交产物（创建任务的 root 会话不是成员）`,
            )
          }
        },
      )
      return {
        artifactId: artifact.id,
        taskId: artifact.taskId,
        name: artifact.name,
        category: artifact.category,
        version: version.version,
        status: version.status,
        createdByAgentId: version.createdByAgentId,
        created,
      }
    },
  }

  const reviewArtifact: ToolDefinition = {
    name: 'society_review_artifact',
    description:
      '评审产物的当前版本。approve → approved；request_changes → 退回 draft 并留下评审意见。多人任务里不能批准自己提交的版本；已定稿的版本不能再审。任务成员与创建该任务的会话可调用。',
    parameters: objectSchema(
      {
        taskId: STRING('任务 ID'),
        artifactId: STRING('产物 ID'),
        verdict: { type: 'string', enum: ['approve', 'request_changes'], description: '评审结论' },
        comment: STRING('评审意见（可选；退回时建议写清要改什么）'),
      },
      ['taskId', 'artifactId', 'verdict'],
    ),
    output: jsonOutput(
      objectSchema({
        artifactId: STRING('产物 ID'),
        taskId: STRING('任务 ID'),
        version: { type: 'number', description: '被评审的版本号（当前版本）' },
        status: STATUS_ENUM,
        reviewer: STRING('评审人会话 ID'),
        verdict: { type: 'string', enum: ['approve', 'request_changes'] },
        comment: STRING('评审意见（可选）'),
        duplicate: { type: 'boolean', description: 'true 表示与这一版本上你最后一条评审完全相同，本次没有追加记录' },
      }),
    ),
    async execute(args, exec) {
      const input = asObject(args, 'society_review_artifact 参数')
      const taskId = requireText(input.taskId, 'taskId', 64)
      const artifactId = requireText(input.artifactId, 'artifactId', 81)
      const verdict = input.verdict
      if (verdict !== 'approve' && verdict !== 'request_changes') {
        throw new SocietyError('INVALID_INPUT', `verdict 必须是 approve 或 request_changes: ${String(verdict)}`)
      }
      const comment = optionalText(input.comment, 'comment', 2_000)
      const callerId = callerIdOf(exec)
      const { artifact, version, duplicate } = await deps.artifacts.review(
        { taskId, artifactId, verdict, comment, reviewerId: callerId },
        async (_artifact, target) => {
          const caller = await callerInTask(deps, callerId, taskId)
          requireOpenTask(caller.task)
          if (!caller.isMember && !caller.isRoot) {
            throw new SocietyError('FORBIDDEN', `只有任务 ${taskId} 的成员或创建它的会话可以评审产物`)
          }
          // 只禁自批：作者可以对自己提交的版本提修改意见。
          if (verdict === 'approve' && caller.memberCount >= 2 && target.createdByAgentId === callerId) {
            throw new SocietyError('FORBIDDEN', '多人任务里不能批准自己提交的版本，请交给别的成员评审')
          }
        },
      )
      return {
        artifactId: artifact.id,
        taskId: artifact.taskId,
        version: version.version,
        status: version.status,
        reviewer: callerId,
        verdict,
        ...(comment === undefined ? {} : { comment }),
        duplicate,
      }
    },
  }

  const finalizeArtifact: ToolDefinition = {
    name: 'society_finalize_artifact',
    description:
      '把产物的当前版本定稿（final）。只有创建该任务的会话（root）能调用，且当前版本必须已通过评审（approved）；已经定稿的原样返回。',
    parameters: objectSchema(
      {
        taskId: STRING('任务 ID'),
        artifactId: STRING('产物 ID'),
      },
      ['taskId', 'artifactId'],
    ),
    output: jsonOutput(
      objectSchema({
        artifactId: STRING('产物 ID'),
        taskId: STRING('任务 ID'),
        version: { type: 'number', description: '定稿的版本号（当前版本）' },
        status: STATUS_ENUM,
        alreadyFinal: { type: 'boolean', description: 'true 表示本来就是 final，本次没有改动' },
      }),
    ),
    async execute(args, exec) {
      const input = asObject(args, 'society_finalize_artifact 参数')
      const taskId = requireText(input.taskId, 'taskId', 64)
      const artifactId = requireText(input.artifactId, 'artifactId', 81)
      const callerId = callerIdOf(exec)
      const { artifact, version, alreadyFinal } = await deps.artifacts.finalize({ taskId, artifactId }, async () => {
        const caller = await callerInTask(deps, callerId, taskId)
        requireOpenTask(caller.task)
        if (!caller.isRoot) {
          throw new SocietyError('FORBIDDEN', `只有创建任务 ${taskId} 的会话（root）可以定稿产物`)
        }
      })
      return {
        artifactId: artifact.id,
        taskId: artifact.taskId,
        version: version.version,
        status: version.status,
        alreadyFinal,
      }
    },
  }

  const listArtifacts: ToolDefinition = {
    name: 'society_list_artifacts',
    description:
      '列出任务下的产物（含版本链与评审记录）。可按 category、status 过滤；读不出来的产物文件会在 problems 里如实列出。任务关闭后仍可查看。',
    parameters: objectSchema(
      {
        taskId: STRING('任务 ID'),
        category: STRING('只看这个分类（可选）'),
        status: { type: 'string', enum: ['draft', 'approved', 'final'], description: '只看当前版本处于这个状态的产物（可选）' },
      },
      ['taskId'],
    ),
    output: jsonOutput(
      objectSchema({
        taskId: STRING('任务 ID'),
        artifacts: { type: 'array', items: ARTIFACT_OUTPUT },
        problems: PROBLEMS_OUTPUT,
      }),
    ),
    async execute(args) {
      const input = asObject(args, 'society_list_artifacts 参数')
      const taskId = requireText(input.taskId, 'taskId', 64)
      const category = optionalText(input.category, 'category', 64)
      const status = input.status
      if (status !== undefined && status !== 'draft' && status !== 'approved' && status !== 'final') {
        throw new SocietyError('INVALID_INPUT', `status 必须是 draft、approved 或 final: ${String(status)}`)
      }
      const { artifacts, problems } = await deps.artifacts.list({ taskId, category, status })
      return { taskId, artifacts: artifacts.map(projectArtifact), problems }
    },
  }

  /* ───────────────────────── 看板与上下文模板（M2.5） ───────────────────────── */

  const SECTION_ENUM = { type: 'string', enum: [...BOARD_SECTION_IDS], description: '栏目：goal 目标 / decisions 决策 / assignments 分工表 / rules 规则' }

  const boardRead: ToolDefinition = {
    name: 'society_board_read',
    description:
      '读任务看板：BOARD.md 的四个栏目（目标 / 决策 / 分工表 / 规则）与全部帖子。sinceSeq 只返回序号大于它的帖子（增量读）。任务成员与创建该任务的会话可调用；任务关闭后仍可读。',
    parameters: objectSchema(
      {
        taskId: STRING('任务 ID'),
        sinceSeq: { type: 'number', description: '只返回序号大于它的帖子（可选）' },
      },
      ['taskId'],
    ),
    output: jsonOutput(
      objectSchema({
        taskId: STRING('任务 ID'),
        sections: { type: 'array', items: BOARD_SECTION_OUTPUT },
        text: STRING('BOARD.md 的完整文本'),
        posts: { type: 'array', items: BOARD_POST_OUTPUT },
        latestSeq: { type: 'number', description: '当前最大帖子序号（没有帖子时为 0）' },
        problems: PROBLEMS_OUTPUT,
      }),
    ),
    async execute(args, exec) {
      const input = asObject(args, 'society_board_read 参数')
      const taskId = requireText(input.taskId, 'taskId', 64)
      const sinceSeq = input.sinceSeq
      if (sinceSeq !== undefined && (typeof sinceSeq !== 'number' || !Number.isInteger(sinceSeq) || sinceSeq < 0)) {
        throw new SocietyError('INVALID_INPUT', `sinceSeq 必须是非负整数: ${String(sinceSeq)}`)
      }
      const caller = await callerInTask(deps, callerIdOf(exec), taskId)
      if (!caller.isRoot && !caller.isMember) {
        throw new SocietyError('FORBIDDEN', `只有任务 ${taskId} 的成员或创建它的会话可以查看板`)
      }
      return { taskId: caller.task.id, ...(await deps.board.read(caller.task.id, sinceSeq)) }
    },
  }

  const boardPost: ToolDefinition = {
    name: 'society_board_post',
    description:
      '在任务看板上发一个帖子：追加式，序号只增，发布后不能修改或删除。适合公告、决策、提问、进展这类需要留痕、让全任务都看得到的内容；点对点的急事用 society_message_member。作者以调用会话为准，不接受参数指定。',
    parameters: objectSchema(
      {
        taskId: STRING('任务 ID'),
        category: STRING('分类（建议：公告 / 决策 / 提问 / 进展）'),
        title: STRING('标题（单行）'),
        body: STRING('正文'),
      },
      ['taskId', 'category', 'title', 'body'],
    ),
    output: jsonOutput(
      objectSchema({
        taskId: STRING('任务 ID'),
        ...(BOARD_POST_OUTPUT.properties as Record<string, unknown>),
        note: STRING('发布说明'),
      }),
    ),
    async execute(args, exec) {
      const input = asObject(args, 'society_board_post 参数')
      const taskId = requireText(input.taskId, 'taskId', 64)
      const callerId = callerIdOf(exec)
      // 角色要在入队前反查好：它要写进落盘的帖子文件，不只是返回值。
      // （root 不是成员，没有角色。）
      const caller = await callerInTask(deps, callerId, taskId)
      const authorRoleId = caller.member?.roleId
      // 分类、标题、正文由 BoardStore 统一校验（长度、单行化）。
      const post = await deps.board.post(
        taskId,
        {
          category: input.category as string,
          title: input.title as string,
          body: input.body as string,
          authorAgentId: callerId,
          ...(authorRoleId === undefined ? {} : { authorRoleId }),
        },
        async () => {
          // 权限仍在写队列里、写盘前按此刻的记录判定。
          const current = await callerInTask(deps, callerId, taskId)
          requireOpenTask(current.task, '再发帖')
          if (!current.isRoot && !current.isMember) {
            throw new SocietyError('FORBIDDEN', `只有任务 ${taskId} 的成员或创建它的会话可以在看板上发帖`)
          }
        },
      )
      return {
        taskId,
        ...post,
        note: '帖子已发布：序号只增，发布后不可修改或删除。',
      }
    },
  }

  const boardUpdate: ToolDefinition = {
    name: 'society_board_update',
    description:
      '改任务看板 BOARD.md 的一个栏目（goal 目标 / decisions 决策 / assignments 分工表 / rules 规则）。只有创建该任务的会话（root）能调用；content 整体替换该栏目，其它栏目与帖子不变。',
    parameters: objectSchema(
      {
        taskId: STRING('任务 ID'),
        section: SECTION_ENUM,
        content: STRING('栏目新内容（整体替换；空串表示清空）'),
      },
      ['taskId', 'section', 'content'],
    ),
    output: jsonOutput(
      objectSchema({
        taskId: STRING('任务 ID'),
        section: SECTION_ENUM,
        changed: { type: 'boolean', description: '内容有变化并已写盘时为 true；与原内容相同为 false' },
        sections: { type: 'array', items: BOARD_SECTION_OUTPUT },
        text: STRING('更新后的 BOARD.md 完整文本'),
      }),
    ),
    async execute(args, exec) {
      const input = asObject(args, 'society_board_update 参数')
      const taskId = requireText(input.taskId, 'taskId', 64)
      const section = input.section
      if (typeof section !== 'string' || !(BOARD_SECTION_IDS as readonly string[]).includes(section)) {
        throw new SocietyError('INVALID_INPUT', `未知看板栏目: ${String(section)}（可选 ${BOARD_SECTION_IDS.join(' / ')}）`)
      }
      if (typeof input.content !== 'string') throw new SocietyError('INVALID_INPUT', 'content 必须是字符串')
      const callerId = callerIdOf(exec)
      const result = await deps.board.updateSection(taskId, section as BoardSectionId, input.content, async () => {
        const caller = await callerInTask(deps, callerId, taskId)
        requireOpenTask(caller.task, '再改看板')
        if (!caller.isRoot) {
          throw new SocietyError('FORBIDDEN', `只有创建任务 ${taskId} 的会话（root）可以改看板栏目`)
        }
      })
      return { taskId, section, ...result }
    },
  }

  const updateTaskContext: ToolDefinition = {
    name: 'society_update_task_context',
    description:
      '写任务的公共上下文模板：内容会进之后创建的每个成员的启动 prompt（公共段）。只有创建该任务的会话（root）能调用；已经启动的成员不会自动收到新内容。空串表示清空。',
    parameters: objectSchema(
      {
        taskId: STRING('任务 ID'),
        content: STRING('公共上下文模板内容（空串表示清空）'),
      },
      ['taskId', 'content'],
    ),
    output: jsonOutput(
      objectSchema({
        taskId: STRING('任务 ID'),
        contextVersion: { type: 'number', description: '改动后的公共上下文版本（内容没变时版本不变）' },
      }),
    ),
    async execute(args, exec) {
      const input = asObject(args, 'society_update_task_context 参数')
      const taskId = requireText(input.taskId, 'taskId', 64)
      if (typeof input.content !== 'string') throw new SocietyError('INVALID_INPUT', 'content 必须是字符串')
      if (input.content.length > 200_000) throw new SocietyError('INVALID_INPUT', 'content 超过 200000 个字符')
      const callerId = callerIdOf(exec)
      // 守卫在台账的写队列里、读到任务之后执行：身份以那一刻的 task.json 为准。
      const task = await deps.tasks.writeContextTemplate(taskId, input.content, (current) => {
        if (current.status !== 'open') {
          throw new SocietyError('CONFLICT', `任务已关闭，不能再改公共上下文: ${current.id}`)
        }
        if (current.rootSessionId === undefined || current.rootSessionId !== callerId) {
          throw new SocietyError('FORBIDDEN', `只有创建任务 ${taskId} 的会话（root）可以改公共上下文模板`)
        }
      })
      return { taskId: task.id, contextVersion: task.contextVersion }
    },
  }

  return [
    createTask,
    closeTask,
    createRole,
    deleteRole,
    listRoles,
    createAgent,
    sendMessage,
    messageMember,
    listAgents,
    boardRead,
    boardPost,
    boardUpdate,
    updateTaskContext,
    submitArtifact,
    reviewArtifact,
    finalizeArtifact,
    listArtifacts,
  ]
}
