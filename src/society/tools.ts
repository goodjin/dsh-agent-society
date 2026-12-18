/**
 * 面向模型的四条统一工具（v2）：society_team / society_message / society_workspace / society_role。
 *
 * 设计约定（docs/v2-architecture.md §4–§5）：
 * - 工具名一律带 society_ 前缀：宿主原生自带 send_message / list_agents，同名注册会被宿主
 *   静默遮蔽（v1 M1 实机验收确认过），所以四条名字都带前缀。
 * - 身份只从 exec 反查、不信模型传参：在成员索引里查调用会话 ID，查到绑定就是成员，
 *   查不到就按工作空间 Root 处理（rootSessionId = 调用会话 ID）。已下线成员一律 FORBIDDEN。
 * - 每次确认调用方是 Root，都 registerRootHandle 刷新在线句柄：成员互聊经它代转，
 *   绕开宿主兄弟邻接限制，也不触发 Root 的推理轮次。
 * - add 是生命周期编排的汇合点，顺序不可调换：预分配 childId（序号只增不退）→ 先落盘预留
 *   （team.json + members-index.json）→ 启动会话（成员预设 + cwd=项目根目录）→ 标记 active。
 *   启动失败只撤销本次预留行，序号不回退；clone 在预留之前先读源成员会话表面，失败不留预留行。
 * - 参数与输出都用原生 JSON Schema（与 dsh-router 等容内插件同一写法）；返回值只带输出 schema
 *   里声明过的字段，可选字段用条件展开省略。
 * - 本模块不做任何落盘：写盘一律在存储层（atomicWrite + 写队列）完成，这里只校验与编排。
 */

import { join } from 'node:path'

import { buildCarriedContext, type CarriedContext } from './clone-context.ts'
import { messageOf, requireText } from './fs.ts'
import {
  composeActivationPrompt,
  composeFollowUp,
  composeSocietyMessage,
  renderIndividualContext,
} from './prompt.ts'
import type { SessionLifecycle } from './session-lifecycle.ts'
import {
  SocietyError,
  toInlineRoleSnapshot,
  type InlineRoleSnapshot,
  type MemberBinding,
  type MemberPhase,
  type RoleStore,
  type TeamRegistry,
  type WorkspaceMeta,
  type WorkspaceStore,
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
  workspaces: WorkspaceStore
  team: TeamRegistry
  roles: RoleStore
  lifecycle: SessionLifecycle
  /** 项目根目录兜底：调用方 agent 上拿不到 cwd/projectDir 时用行配置的这个值。 */
  defaultProjectDir: () => string
}

/* ───────────────────────── 边界守卫 ───────────────────────── */

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SocietyError('INVALID_INPUT', `${what} 必须是对象`)
  }
  return value as Record<string, unknown>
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

/** 可选的非空字符串；没给返回 undefined，给了就走 requireText。 */
function optionalText(value: unknown, field: string, max: number): string | undefined {
  return value === undefined ? undefined : requireText(value, field, max)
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

const MESSAGE_KINDS = ['chat', 'proposal', 'question', 'dispute', 'ruling', 'notice'] as const
type MessageKind = (typeof MESSAGE_KINDS)[number]

const DELIVERED_NOTE =
  'messageId 只表示消息已投进对方收件箱，不代表对方已读或已处理；对方可能正在忙，' +
  '要紧的内容请同时写进工作空间文档，供对方随时读取。'

const ROLE_ITEM_OUTPUT = objectSchema({
  roleId: STRING('角色 ID'),
  name: STRING('角色名称'),
  description: STRING('一句话摘要'),
})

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

const MEMBER_ITEM_OUTPUT = objectSchema({
  childId: STRING('成员会话 ID（childId）'),
  roleId: STRING('全局角色 ID（内联临时角色时没有）'),
  roleName: STRING('角色名称'),
  phase: { type: 'string', enum: ['reserved', 'active', 'retired'], description: '成员阶段' },
  seq: { type: 'number', description: '该工作空间该角色的序号（1 起，只增不退）' },
  createdAt: { type: 'number', description: '创建时间（毫秒时间戳）' },
  retiredAt: { type: 'number', description: '下线时间（毫秒时间戳）' },
  retiredReason: STRING('下线原因'),
  sourceMemberId: STRING('clone 模式的来源成员 childId'),
})

/** 同一工具的多个 action 共用一份输出 schema；只声明会出现的字段，除 action 外全部可选。 */
const TEAM_OUTPUT = objectSchema({
  action: { type: 'string', enum: ['add', 'retire', 'list'] },
  childId: STRING('新成员会话 ID（预分配）'),
  roleId: STRING('全局角色 ID（内联临时角色时没有）'),
  roleName: STRING('角色名称'),
  phase: { type: 'string', enum: ['reserved', 'active', 'retired'], description: '成员阶段' },
  seq: { type: 'number', description: '该工作空间该角色的序号' },
  mode: { type: 'string', enum: ['spawn', 'clone'] },
  contextVersion: { type: 'number', description: '启动 prompt 公共段版本' },
  carriedContext: CARRIED_OUTPUT,
  phaseError: STRING('成员已启动但阶段标记失败时的说明'),
  memberId: STRING('被下线成员 childId'),
  interrupted: { type: 'boolean', description: '是否成功中断了进行中的轮次' },
  drained: { type: 'boolean', description: '是否成功释放了子会话执行句柄' },
  warnings: { type: 'array', items: { type: 'string' }, description: '宿主能力缺失等警告' },
  rootSessionId: STRING('工作空间根会话 ID'),
  workspaceDir: STRING('工作空间目录 <project>/.agent-society/<rootSessionId>'),
  members: { type: 'array', items: MEMBER_ITEM_OUTPUT, description: '成员名册（含 reserved / active / retired）' },
}, ['action'])

const MESSAGE_OUTPUT = objectSchema({
  to: STRING('收件方原样'),
  kind: STRING('消息类别'),
  delivered: {
    type: 'array',
    items: objectSchema({ memberId: STRING('收件成员 ID 或 Root 会话 ID'), messageId: STRING('宿主返回的消息 ID') }),
  },
  failed: {
    type: 'array',
    items: objectSchema({
      memberId: STRING('投递失败的目标 ID'),
      code: STRING('错误码'),
      message: STRING('错误说明'),
    }),
  },
  note: STRING('入箱语义说明'),
}, ['to', 'kind', 'delivered', 'failed', 'note'])

const WORKSPACE_OUTPUT = objectSchema({
  action: { type: 'string', enum: ['info', 'update_context'] },
  rootSessionId: STRING('工作空间根会话 ID'),
  projectDir: STRING('项目根目录'),
  workspaceDir: STRING('工作空间目录 <project>/.agent-society/<rootSessionId>'),
  contextVersion: { type: 'number', description: '公共上下文版本（内容变化才递增）' },
  activeMembers: { type: 'number', description: '当前活跃成员数（info）' },
  sharedContext: STRING('当前公共段全文（info）'),
  note: STRING('说明'),
}, ['action', 'rootSessionId'])

const ROLE_OUTPUT = objectSchema({
  action: { type: 'string', enum: ['create', 'delete', 'list'] },
  roleId: STRING('角色 ID'),
  name: STRING('角色名称'),
  description: STRING('一句话摘要'),
  roles: { type: 'array', items: ROLE_ITEM_OUTPUT, description: '角色清单（list；不含职责正文）' },
  problems: {
    type: 'array',
    items: objectSchema({ file: STRING('文件名'), reason: STRING('读不出来的原因') }),
    description: '读不出来的角色文件（list；坏文件不拖垮其余角色）',
  },
}, ['action'])

/* ───────────────────────── 工具 ───────────────────────── */

export function buildSocietyTools(deps: SocietyToolDeps): ToolDefinition[] {
  /** 调用方身份：成员索引里查得到绑定就是成员，查不到按 Root 处理。 */
  interface CallerIdentity {
    agent: unknown
    callerId: string
    member: MemberBinding | undefined
  }

  async function resolveCaller(exec: unknown): Promise<CallerIdentity> {
    const agent = callerOf(exec)
    const callerId = callerIdOf(exec)
    return { agent, callerId, member: await deps.team.get(callerId) }
  }

  /** 活跃成员门槛：retired 一律拒绝；reserved 的会话还没起来，正常到不了这里，防御性拒掉。 */
  function requireActiveMember(identity: CallerIdentity): MemberBinding {
    if (identity.member === undefined) {
      throw new SocietyError('FORBIDDEN', '只有工作空间成员可以这么调用；你是 Root，请用对应的 Root 动作')
    }
    if (identity.member.phase === 'retired') {
      throw new SocietyError('FORBIDDEN', `成员 ${identity.member.childId} 已下线，不能继续调用团队工具`)
    }
    if (identity.member.phase === 'reserved') {
      throw new SocietyError('CONFLICT', `成员 ${identity.member.childId} 尚未启动完成，还不能调用团队工具`)
    }
    return identity.member
  }

  /**
   * Root 身份确认：调用方必须不是成员。确认后立即刷新在线 Root 句柄——成员互聊经它代转，
   * 所以 Root 每次调工具都要把最新的 agent 引用登记进去。
   */
  function requireRootIdentity(identity: CallerIdentity): void {
    if (identity.member !== undefined) {
      throw new SocietyError('FORBIDDEN', '只有工作空间 Root（根会话）可以这么调用；成员请用对应的成员动作')
    }
    deps.lifecycle.registerRootHandle(identity.callerId, identity.agent)
  }

  /** Root 身份确认 + 懒初始化工作空间（首调 Root 动作时自动建 .meta/）。 */
  async function requireRootWorkspace(identity: CallerIdentity): Promise<WorkspaceMeta> {
    requireRootIdentity(identity)
    const projectDir = projectDirOf(identity.agent) ?? deps.defaultProjectDir()
    if (projectDir === undefined) {
      throw new SocietyError(
        'INVALID_INPUT',
        '无法确定项目根目录（调用方 agent 上没有 cwd/projectDir，行配置也没给 projectDir）；' +
          '请在 @goodjin2/dsh-agent-society 行配置 projectDir 后重试',
      )
    }
    return deps.workspaces.ensure(identity.callerId, projectDir)
  }

  /** 从调用方 agent 上提取项目根目录：cwd 优先，其次 projectDir；都没有返回 undefined。 */
  function projectDirOf(agent: unknown): string | undefined {
    const cwd = (agent as { cwd?: unknown }).cwd
    if (typeof cwd === 'string' && cwd.trim() !== '') return cwd.trim()
    const fallback = (agent as { projectDir?: unknown }).projectDir
    if (typeof fallback === 'string' && fallback.trim() !== '') return fallback.trim()
    return undefined
  }

  /** 工作空间目录约定：<projectDir>/.agent-society/<rootSessionId>（与 workspace-store 同一推导）。 */
  function workspaceDirOf(projectDir: string, rootSessionId: string): string {
    return join(projectDir, '.agent-society', rootSessionId)
  }

  /** 单个显式收件目标的校验：存在、同工作空间、活跃；retired 拒收、reserved 还收不了。 */
  async function resolveSingleTarget(childId: string, rootSessionId: string, selfId?: string): Promise<MemberBinding> {
    const target = await deps.team.get(childId)
    if (target === undefined) throw new SocietyError('NOT_FOUND', `成员不存在: ${childId}`)
    if (target.rootSessionId !== rootSessionId) {
      throw new SocietyError(
        'FORBIDDEN',
        `成员 ${childId} 属于工作空间 ${target.rootSessionId}，不在当前工作空间里，不能直发`,
      )
    }
    if (selfId !== undefined && target.childId === selfId) {
      throw new SocietyError('INVALID_INPUT', '不能给自己发消息')
    }
    if (target.phase === 'retired') {
      throw new SocietyError('FORBIDDEN', `成员 ${childId} 已下线，不能作为收件目标`)
    }
    if (target.phase === 'reserved') {
      throw new SocietyError('CONFLICT', `成员 ${childId} 尚未启动完成，还不能收消息`)
    }
    return target
  }

  /** 名册行的输出投影（可选字段条件展开省略，与输出 schema 一致）。 */
  function memberOutput(binding: MemberBinding): Record<string, unknown> {
    return {
      childId: binding.childId,
      roleName: binding.role.name,
      ...(binding.role.roleId === undefined ? {} : { roleId: binding.role.roleId }),
      phase: binding.phase,
      seq: binding.seq,
      createdAt: binding.createdAt,
      ...(binding.retiredAt === undefined ? {} : { retiredAt: binding.retiredAt }),
      ...(binding.retiredReason === undefined ? {} : { retiredReason: binding.retiredReason }),
      ...(binding.sourceMemberId === undefined ? {} : { sourceMemberId: binding.sourceMemberId }),
    }
  }

  function requireKind(value: unknown): MessageKind {
    if (value === undefined) return 'chat'
    const kind = requireText(value, 'kind', 32)
    if (!(MESSAGE_KINDS as readonly string[]).includes(kind)) {
      throw new SocietyError('INVALID_INPUT', `kind 只支持 ${MESSAGE_KINDS.join(' / ')}，收到: ${kind}`)
    }
    return kind as MessageKind
  }

  function requireRefs(value: unknown): string[] | undefined {
    if (value === undefined) return undefined
    if (!Array.isArray(value)) throw new SocietyError('INVALID_INPUT', 'refs 必须是字符串数组')
    return value.map((ref, index) => requireText(ref, `refs[${index}]`, 1024))
  }

  const societyTeam: ToolDefinition = {
    name: 'society_team',
    description:
      '组建与调整自治团队：action=add 新增成员（spawn 全新会话起步，或 clone 摘录同队成员最近对话后起步；' +
      '先落盘预留再启动会话，启动失败自动撤销预留）、action=retire 下线成员（软下线并中断进行中的轮次）、' +
      'action=list 查看名册。add / retire 仅 Root 可调；list Root 与活跃成员均可调。',
    parameters: objectSchema(
      {
        action: { type: 'string', enum: ['add', 'retire', 'list'], description: '动作' },
        roleId: STRING('add 用：全局角色库的角色 ID（与 role 二选一）'),
        role: objectSchema(
          {
            name: STRING('角色名称'),
            description: STRING('一句话摘要'),
            promptBody: STRING('职责正文：进成员启动 prompt 的个体段'),
          },
          ['name', 'description', 'promptBody'],
        ),
        briefing: STRING('add 用：给新成员的一次性交办/背景说明'),
        mode: { type: 'string', enum: ['spawn', 'clone'], description: 'add 用：组队方式，默认 spawn' },
        sourceMemberId: STRING('add 用：mode=clone 时必填，同工作空间源成员的 childId'),
        memberId: STRING('retire 用：要下线的成员 childId'),
        reason: STRING('retire 用：下线原因（记入名册）'),
      },
      ['action'],
    ),
    output: jsonOutput(TEAM_OUTPUT),
    async execute(args, exec) {
      const input = asObject(args, 'society_team 参数')
      const action = requireText(input.action, 'action', 16)
      const identity = await resolveCaller(exec)
      const signal = signalOf(exec)

      if (action === 'add') {
        const workspace = await requireRootWorkspace(identity)
        const mode = input.mode === undefined ? 'spawn' : requireText(input.mode, 'mode', 16)
        if (mode !== 'spawn' && mode !== 'clone') {
          throw new SocietyError('INVALID_INPUT', 'mode 只支持 spawn / clone')
        }
        const briefing = optionalText(input.briefing, 'briefing', 100_000)

        // 角色二选一：全局角色（读库；预留写队列里复查一次，防止读完即被删）或内联临时角色
        //（形状与长度由 team.reserve 的角色校验统一把关）。
        let snapshot: InlineRoleSnapshot
        let roleGuard: (() => Promise<void>) | undefined
        if (input.roleId !== undefined && input.role !== undefined) {
          throw new SocietyError('INVALID_INPUT', 'roleId 与 role 二选一，不要同时给')
        }
        if (input.roleId !== undefined) {
          const template = await deps.roles.read(requireText(input.roleId, 'roleId', 128))
          snapshot = toInlineRoleSnapshot(template)
          roleGuard = async () => {
            await deps.roles.read(template.id)
          }
        } else if (input.role !== undefined) {
          snapshot = asObject(input.role, 'role') as unknown as InlineRoleSnapshot
        } else {
          throw new SocietyError('INVALID_INPUT', 'add 需要给出 roleId（全局角色库）或 role（内联临时角色）')
        }

        // clone：先读源成员会话表面（读失败/没内容都不留预留行）；来源必须在本工作空间。
        let carried: CarriedContext | undefined
        let sourceMemberId: string | undefined
        if (mode === 'clone') {
          sourceMemberId = requireText(input.sourceMemberId, 'sourceMemberId', 160)
          const source = await deps.team.get(sourceMemberId)
          if (source === undefined) throw new SocietyError('NOT_FOUND', `源成员不存在: ${sourceMemberId}`)
          if (source.rootSessionId !== identity.callerId) {
            throw new SocietyError('FORBIDDEN', `源成员 ${sourceMemberId} 不在你的工作空间里，不能 clone`)
          }
          if (source.phase === 'reserved') {
            throw new SocietyError('CONFLICT', `源成员 ${sourceMemberId} 还没启动过，没有可摘录的对话`)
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

        // ①② 预分配 childId 并先落盘预留（分片 team.json 与全局 members-index.json 都写成功才往下走）。
        const binding = await deps.team.reserve(
          {
            rootSessionId: identity.callerId,
            projectDir: workspace.projectDir,
            role: snapshot,
            ...(sourceMemberId === undefined ? {} : { sourceMemberId }),
          },
          roleGuard,
        )
        try {
          const shared = await deps.workspaces.sharedContext(identity.callerId)
          const prompt = composeActivationPrompt(
            shared.text,
            renderIndividualContext(binding.role, briefing, carried?.text),
          )
          // ③ 启动会话：固定成员预设 + cwd=项目根目录（prompt 两段式见 prompt.ts）。
          await deps.lifecycle.startActivation({
            parent: identity.agent,
            prompt,
            childId: binding.childId,
            label: `${binding.role.name}·${binding.childId}`,
            cwd: workspace.projectDir,
            agentPreset: 'agent-society-member',
            signal,
          })

          // ④ 成员已起来：标记 active 失败不能回滚（回滚会丢掉对活会话的跟踪），如实带回。
          let phase: MemberPhase = 'active'
          let phaseError: string | undefined
          try {
            const marked = await deps.team.markStarted(binding.childId)
            phase = marked.phase
          } catch (error) {
            phase = 'reserved'
            phaseError = `成员已启动，但阶段更新失败：${messageOf(error)}`
          }
          return {
            action,
            childId: binding.childId,
            roleName: binding.role.name,
            ...(binding.role.roleId === undefined ? {} : { roleId: binding.role.roleId }),
            phase,
            seq: binding.seq,
            mode,
            contextVersion: shared.contextVersion,
            ...(carried === undefined ? {} : { carriedContext: carried.summary }),
            ...(phaseError === undefined ? {} : { phaseError }),
          }
        } catch (error) {
          // 只撤销本次预留的那一行；撤销失败也只告警，不盖住原始错误。
          try {
            await deps.team.release(binding.childId)
          } catch (rollbackError) {
            console.warn(`[dsh-agent-society] 撤销预留 ${binding.childId} 失败: ${messageOf(rollbackError)}`)
          }
          throw error
        }
      }

      if (action === 'retire') {
        requireRootIdentity(identity)
        const memberId = requireText(input.memberId, 'memberId', 160)
        const reason = optionalText(input.reason, 'reason', 500)
        const existing = await deps.team.get(memberId)
        if (existing === undefined) throw new SocietyError('NOT_FOUND', `成员不存在: ${memberId}`)
        if (existing.rootSessionId !== identity.callerId) {
          throw new SocietyError(
            'FORBIDDEN',
            `成员 ${memberId} 属于工作空间 ${existing.rootSessionId}，不能由别的 Root 下线`,
          )
        }
        // 软下线（写队列内置 retired + 记原因；此后该成员所有调用一律 FORBIDDEN），
        // 再中断宿主会话；宿主缺 interrupt/drainChildren 时 warnings 如实带回，不回滚软下线。
        const binding = await deps.team.retire(memberId, reason, (row) => {
          if (row.rootSessionId !== identity.callerId) {
            throw new SocietyError('FORBIDDEN', `成员 ${memberId} 不在你的工作空间，不能下线`)
          }
        })
        const retirement = await deps.lifecycle.retireMember({ parent: identity.agent, childId: memberId })
        return {
          action,
          memberId: binding.childId,
          roleName: binding.role.name,
          phase: binding.phase,
          interrupted: retirement.interrupted,
          drained: retirement.drained,
          warnings: retirement.warnings,
        }
      }

      if (action === 'list') {
        let rootSessionId: string
        let projectDir: string
        if (identity.member === undefined) {
          // Root：list 也走懒初始化，保证首次调用就有目录与名册可看。
          const workspace = await requireRootWorkspace(identity)
          rootSessionId = workspace.rootSessionId
          projectDir = workspace.projectDir
        } else {
          const member = requireActiveMember(identity)
          rootSessionId = member.rootSessionId
          projectDir = member.projectDir
        }
        const members = await deps.team.listByWorkspace(rootSessionId)
        return {
          action,
          rootSessionId,
          workspaceDir: workspaceDirOf(projectDir, rootSessionId),
          members: members.map(memberOutput),
        }
      }

      throw new SocietyError('INVALID_INPUT', `action 只支持 add / retire / list，收到: ${action}`)
    },
  }

  const societyMessage: ToolDefinition = {
    name: 'society_message',
    description:
      "团队内统一发消息：to=队友 childId 点对点、to='all' 广播给除自己外的全部活跃队友、to='root' 上报 Root（仅成员可用）。" +
      '成员互聊经在线 Root 句柄代转（Root 不会被唤醒）；消息首行强制署名并逐行引用防伪造；' +
      "Root 发消息时末尾自动附一行上下文提醒。已下线成员不能收发，跨工作空间不能直发。",
    parameters: objectSchema(
      {
        to: STRING("收件方：队友 childId、'all' 广播活跃队友、'root' 上报 Root（仅成员可用）"),
        content: STRING('消息正文'),
        kind: { type: 'string', enum: [...MESSAGE_KINDS], description: '消息类别，默认 chat' },
        refs: { type: 'array', items: { type: 'string' }, description: '关联的工作空间文件路径（可选）' },
      },
      ['to', 'content'],
    ),
    output: jsonOutput(MESSAGE_OUTPUT),
    async execute(args, exec) {
      const input = asObject(args, 'society_message 参数')
      const to = requireText(input.to, 'to', 160)
      const content = requireText(input.content, 'content', 100_000)
      const kind = requireKind(input.kind)
      const refs = requireRefs(input.refs)
      const identity = await resolveCaller(exec)
      const signal = signalOf(exec)

      // 成员路径：带真实署名并逐行引用后投递；retired 一律拒绝。
      if (identity.member !== undefined) {
        const member = requireActiveMember(identity)
        const composed = composeSocietyMessage({
          fromLabel: `${member.childId}（${member.role.name}）`,
          kind,
          content,
          refs,
        })

        if (to === 'root') {
          // 子→父直连（成员与 Root 本就是直接父子），不依赖 Root 在线句柄。
          const { messageId } = await deps.lifecycle.sendMessage({
            sender: identity.agent,
            targetId: member.rootSessionId,
            content: composed,
            signal,
          })
          return { to, kind, delivered: [{ memberId: member.rootSessionId, messageId }], failed: [], note: DELIVERED_NOTE }
        }

        const targets =
          to === 'all'
            ? (await deps.team.listActiveByWorkspace(member.rootSessionId)).filter(
                (row) => row.childId !== member.childId,
              )
            : [await resolveSingleTarget(to, member.rootSessionId, member.childId)]

        // 经在线 Root 句柄代转（绕开宿主兄弟邻接限制）；Root 离线等失败逐个记入 failed，不静默吞错。
        const delivered: Array<{ memberId: string; messageId: string }> = []
        const failed: Array<{ memberId: string; code: string; message: string }> = []
        for (const target of targets) {
          try {
            const { messageId } = await deps.lifecycle.relayMemberMessage({
              rootSessionId: member.rootSessionId,
              targetChildId: target.childId,
              content: composed,
              signal,
            })
            delivered.push({ memberId: target.childId, messageId })
          } catch (error) {
            failed.push({
              memberId: target.childId,
              code: error instanceof SocietyError ? error.code : 'HOST_ERROR',
              message: messageOf(error),
            })
          }
        }
        return { to, kind, delivered, failed, note: DELIVERED_NOTE }
      }

      // Root 路径：刷新在线句柄；消息末尾附单行上下文（工作空间路径 + 角色职责摘要），防长对话压缩后忘掉定位。
      const workspace = await requireRootWorkspace(identity)
      if (to === 'root') {
        throw new SocietyError('INVALID_INPUT', "Root 不能给 'root' 发消息；to=root 只供成员上报")
      }
      const targets =
        to === 'all'
          ? await deps.team.listActiveByWorkspace(workspace.rootSessionId)
          : [await resolveSingleTarget(to, workspace.rootSessionId)]

      const delivered: Array<{ memberId: string; messageId: string }> = []
      const failed: Array<{ memberId: string; code: string; message: string }> = []
      for (const target of targets) {
        try {
          const { messageId } = await deps.lifecycle.sendMessage({
            sender: identity.agent,
            targetId: target.childId,
            content: composeFollowUp(content, workspace.workspaceDir, target.role),
            signal,
          })
          delivered.push({ memberId: target.childId, messageId })
        } catch (error) {
          failed.push({
            memberId: target.childId,
            code: error instanceof SocietyError ? error.code : 'HOST_ERROR',
            message: messageOf(error),
          })
        }
      }
      return { to, kind, delivered, failed, note: DELIVERED_NOTE }
    },
  }

  const societyWorkspace: ToolDefinition = {
    name: 'society_workspace',
    description:
      '查看与维护团队工作空间：action=info 返回工作空间路径、公共上下文版本与当前公共段全文' +
      '（Root 与成员均可调，Root 首次调用自动初始化工作空间）；action=update_context 由 Root 重写 ' +
      '.meta/context.md（内容变化才升版本；空串表示清空）。',
    parameters: objectSchema(
      {
        action: { type: 'string', enum: ['info', 'update_context'], description: '动作' },
        content: STRING('update_context 用：公共上下文全文（空串表示清空）'),
      },
      ['action'],
    ),
    output: jsonOutput(WORKSPACE_OUTPUT),
    async execute(args, exec) {
      const input = asObject(args, 'society_workspace 参数')
      const action = requireText(input.action, 'action', 32)
      const identity = await resolveCaller(exec)

      if (action === 'info') {
        const workspace =
          identity.member === undefined
            ? await requireRootWorkspace(identity)
            : await deps.workspaces.get(requireActiveMember(identity).rootSessionId)
        const [active, shared] = await Promise.all([
          deps.team.listActiveByWorkspace(workspace.rootSessionId),
          deps.workspaces.sharedContext(workspace.rootSessionId),
        ])
        return {
          action,
          rootSessionId: workspace.rootSessionId,
          projectDir: workspace.projectDir,
          workspaceDir: workspace.workspaceDir,
          contextVersion: workspace.contextVersion,
          activeMembers: active.length,
          sharedContext: shared.text,
        }
      }

      if (action === 'update_context') {
        const workspace = await requireRootWorkspace(identity)
        if (input.content === undefined || typeof input.content !== 'string') {
          throw new SocietyError('INVALID_INPUT', 'update_context 需要给出 content（字符串；空串表示清空）')
        }
        // 长度上限由 WorkspaceStore.updateContext 统一把关（超限抛 INVALID_INPUT）。
        const updated = await deps.workspaces.updateContext(workspace.rootSessionId, input.content)
        return {
          action,
          rootSessionId: updated.rootSessionId,
          contextVersion: updated.contextVersion,
          note: '公共上下文已重写；公共段版本只在内容变化时递增，下一次组队起生效。',
        }
      }

      throw new SocietyError('INVALID_INPUT', `action 只支持 info / update_context，收到: ${action}`)
    },
  }

  const societyRole: ToolDefinition = {
    name: 'society_role',
    description:
      '维护全局角色模板库（成员创建时会把角色内容拷进绑定，之后删模板不影响已有成员）：' +
      'action=create 由 Root 新建、action=delete 由 Root 删除、action=list 全员可查（不带职责正文）。',
    parameters: objectSchema(
      {
        action: { type: 'string', enum: ['create', 'delete', 'list'], description: '动作' },
        name: STRING('create 用：角色名称（全局唯一）'),
        description: STRING('create 用：一句话摘要'),
        promptBody: STRING('create 用：职责正文（进成员启动 prompt 的个体段）'),
        roleId: STRING('delete 用：角色 ID 或名称'),
      },
      ['action'],
    ),
    output: jsonOutput(ROLE_OUTPUT),
    async execute(args, exec) {
      const input = asObject(args, 'society_role 参数')
      const action = requireText(input.action, 'action', 16)
      const identity = await resolveCaller(exec)

      if (action === 'create') {
        requireRootIdentity(identity)
        const role = await deps.roles.create({
          name: requireText(input.name, 'name', 64),
          description: requireText(input.description, 'description', 500),
          promptBody: requireText(input.promptBody, 'promptBody', 100_000),
        })
        return { action, roleId: role.id, name: role.name, description: role.description }
      }

      if (action === 'delete') {
        requireRootIdentity(identity)
        const key = requireText(input.roleId, 'roleId', 128)
        const role = await deps.roles.read(key)
        const removed = await deps.roles.remove(role.id)
        if (!removed) throw new SocietyError('NOT_FOUND', `角色不存在: ${key}`)
        return { action, roleId: role.id, name: role.name, description: role.description }
      }

      if (action === 'list') {
        // 全员可查；已下线成员与其他动作同一防线，一并拒绝。
        if (identity.member?.phase === 'retired') {
          throw new SocietyError('FORBIDDEN', `成员 ${identity.member.childId} 已下线，不能继续调用团队工具`)
        }
        const [roles, problems] = await Promise.all([deps.roles.list(), deps.roles.problems()])
        return {
          action,
          roles: roles.map((role) => ({ roleId: role.id, name: role.name, description: role.description })),
          problems,
        }
      }

      throw new SocietyError('INVALID_INPUT', `action 只支持 create / delete / list，收到: ${action}`)
    },
  }

  return [societyTeam, societyMessage, societyWorkspace, societyRole]
}
