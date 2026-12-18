/**
 * Agent Society v2 共享类型、存储接口与结构化错误（已冻结契约）。
 *
 * 设计要点：
 *  - 文件系统走注入式窄面（SocietyFs），生产用 nodeFs()，测试可换内存实现；
 *  - 所有存储只认「原子写」这一种落盘方式（fs.ts 的 atomicWrite + createWriteQueue）；
 *  - 结构化错误 SocietyError 贯穿存储 → 工具 → 路由，工具层原样上抛、路由层映射成 HTTP；
 *  - 不保留 v1 的 TaskLedger / BoardStore / ArtifactStore / AgentRegistry 类型。
 *
 * 续投（WP2/WP3）只需依赖本文件的接口，不要改动这里的字段名与签名。
 */

/** 结构化错误码。存储与工具共用；路由层按码映射状态码。 */
export type SocietyErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  /** 身份或权限不够（已下线成员、非 Root 调 Root 专属动作等）。 */
  | 'FORBIDDEN'
  | 'CORRUPT_RECORD'
  | 'IO_ERROR'
  | 'HOST_UNAVAILABLE'
  | 'HOST_ERROR'

/** 带错误码的错误。code 是给程序看的，message 是给人看的。 */
export class SocietyError extends Error {
  readonly code: SocietyErrorCode

  constructor(code: SocietyErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'SocietyError'
    this.code = code
  }
}

/** 注入式文件系统窄面：存储模块只用到这几个操作。 */
export interface SocietyFs {
  /** 递归建目录（已存在不报错）。 */
  mkdirp(dir: string): Promise<void>
  /** 读文本文件（UTF-8）；不存在时抛 ENOENT。 */
  readFile(path: string): Promise<string>
  /** 列目录项；不存在时抛 ENOENT。 */
  readdir(dir: string): Promise<string[]>
  writeFile(path: string, content: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  /** 删除文件或空目录；不存在不报错。 */
  remove(path: string): Promise<void>
}

/**
 * 串行写队列：把「读-改-写」整段排队，避免并发调用互相覆盖。
 * 需要互相排斥的写（如工作空间与成员名册共用）必须共用同一个队列实例。
 */
export type WriteQueue = <T>(job: () => Promise<T>) => Promise<T>

/* ───────────────────────── 工作空间 ───────────────────────── */

/** 工作空间元信息（落盘为 <project>/.agent-society/<rootSessionId>/.meta/workspace.json）。 */
export interface WorkspaceMeta {
  rootSessionId: string
  /** 项目根目录（绝对路径）。 */
  projectDir: string
  /** 协作工作空间目录：<projectDir>/.agent-society/<rootSessionId>。 */
  workspaceDir: string
  /** 公共上下文版本号：context.md 内容变化才 +1，只增不减。 */
  contextVersion: number
  createdAt: number
}

/** 渲染好的公共段文本与其版本。 */
export interface SharedContext {
  contextVersion: number
  text: string
}

/**
 * 渲染公共段的纯函数签名（由 WP2 的 prompt.ts 提供）。
 * 同 (workspace.rootSessionId, workspace.contextVersion) 下输出必须逐字节一致；
 * 严禁包含时间戳、childId、序号等按成员变化的信息。
 */
export type RenderSharedContext = (workspace: WorkspaceMeta, contextBody?: string) => string

/**
 * updateContext 的守卫：在写队列内、读完当前状态之后、写盘之前执行；
 * 抛错则不写、不升版本。只能调用不入队的读方法（否则自锁）。
 */
export type ContextGuard = (workspace: WorkspaceMeta, currentContext: string) => Promise<void> | void

/** 工作空间存储：管理 workspace.json、context.md 与全局 workspaces-index.json。 */
export interface WorkspaceStore {
  /**
   * 幂等初始化工作空间：创建 <projectDir>/.agent-society/<rootSessionId>/.meta/ 目录、
   * workspace.json 并登记全局索引；已存在且 projectDir 一致则原样返回（不重写、不刷新 createdAt）。
   * 同一 rootSessionId 已绑定到另一个 projectDir 时抛 CONFLICT；rootSessionId 非法抛 INVALID_INPUT。
   */
  ensure(rootSessionId: string, projectDir: string): Promise<WorkspaceMeta>
  /** 按 rootSessionId 读工作空间元信息；未登记或元数据缺失抛 NOT_FOUND。 */
  get(rootSessionId: string): Promise<WorkspaceMeta>
  /** 列出全部已登记工作空间（按 createdAt 升序，再按 rootSessionId）。 */
  list(): Promise<WorkspaceMeta[]>
  /** 读 .meta/context.md 全文；文件不存在返回空串。工作空间未登记抛 NOT_FOUND。 */
  readContext(rootSessionId: string): Promise<string>
  /**
   * 写 .meta/context.md。内容确有变化才把 contextVersion +1；内容相同不动版本。
   * guard 在写队列内、读到当前状态之后、写盘之前执行（抛错则不写）。
   * 返回更新后的工作空间元信息。
   */
  updateContext(rootSessionId: string, content: string, guard?: ContextGuard): Promise<WorkspaceMeta>
  /**
   * 取当前版本的公共段：按 `rootSessionId@contextVersion` 缓存渲染结果，
   * 同版本复用同一份文本，版本变化才重新委托 renderSharedContext 渲染。
   */
  sharedContext(rootSessionId: string): Promise<SharedContext>
}

export interface WorkspaceStoreDeps {
  fs?: SocietyFs
  now?: () => number
  /** 写队列；不传则本模块自建一个。 */
  queue?: WriteQueue
  /** 公共段渲染器；不传则委托 prompt.ts 的 renderSharedContext。 */
  render?: RenderSharedContext
  /** 公共段缓存条数上限（默认 64，按最近使用淘汰）。 */
  contextCacheLimit?: number
}

/* ───────────────────────── 角色与成员 ───────────────────────── */

/** 角色模板（全局角色库；落盘为 roles/<roleId>.md：围栏元数据 + 职责正文）。 */
export interface RoleTemplate {
  id: string
  name: string
  /** 一句话摘要。 */
  description: string
  /** 职责正文：进成员 user prompt 的个体段。 */
  promptBody: string
}

/**
 * 内联角色快照：成员创建时把角色内容写进绑定本身，
 * 之后即便全局角色模板被删，也不影响已有成员续投。
 */
export interface InlineRoleSnapshot {
  /** 来自全局角色库时记其 roleId；内联临时角色可省略。 */
  roleId?: string
  name: string
  description: string
  promptBody: string
}

/** 成员阶段：reserved（已落盘预留）→ active（会话已启动）→ retired（已下线）。 */
export type MemberPhase = 'reserved' | 'active' | 'retired'

/** 成员绑定（<projectDir>/.agent-society/<rootSessionId>/.meta/team.json 与全局 members-index.json）。 */
export interface MemberBinding {
  /** 预分配会话 ID：s<rootShortId>-<roleKey>-<seq>。 */
  childId: string
  rootSessionId: string
  projectDir: string
  /** 成员的内联角色快照。 */
  role: InlineRoleSnapshot
  phase: MemberPhase
  /** 该工作空间该 roleKey 的序号（1 起，只增不退）。 */
  seq: number
  createdAt: number
  retiredAt?: number
  retiredReason?: string
  /** clone 模式的来源成员 childId；spawn 为空。 */
  sourceMemberId?: string
}

/** reserve 的入参。 */
export interface ReserveMemberInput {
  rootSessionId: string
  /** 项目根目录（决定分片 team.json 的位置）。 */
  projectDir: string
  /** 成员的内联角色快照（reserve 时拷贝保存）。 */
  role: InlineRoleSnapshot
  /** 覆盖自动推导的 roleKey（可选；须匹配 [\p{L}\p{N}_-]{1,64}）。 */
  roleKey?: string
  /** clone 模式的来源成员 childId（可选）。 */
  sourceMemberId?: string
}

/** 成员名册的操作守卫（在写队列内、读完之后、写盘之前执行；抛错则不写）。 */
export type MemberGuard = (binding: MemberBinding) => Promise<void> | void

/**
 * 团队名册：管理分片 team.json（序号 + 成员）与全局 members-index.json（childId → 绑定）。
 * 写顺序永远先分片后索引；索引写失败时回滚分片（已消耗的序号不回退）。
 */
export interface TeamRegistry {
  /**
   * 预分配 childId 并落盘 reserved 绑定：序号 = 该工作空间该 roleKey 已用序号 + 1，只增不退。
   * guard 在写队列内、读完之后、写任何东西之前执行（抛错则不预留、不消耗序号）。
   */
  reserve(input: ReserveMemberInput, guard?: () => Promise<void> | void): Promise<MemberBinding>
  /** 会话启动成功后把阶段从 reserved 推进到 active（已是 active 幂等返回；retired 抛 CONFLICT）。 */
  markStarted(childId: string): Promise<MemberBinding>
  /** 只撤销 reserved 行（分片与索引一并删除），序号不回退；不存在返回 false；非 reserved 抛 CONFLICT。 */
  release(childId: string): Promise<boolean>
  /**
   * 下线成员：置为 retired 并记录 retiredAt / retiredReason（幂等：已 retired 原样返回，不改时间戳与原因）。
   * 不存在抛 NOT_FOUND；guard 在状态确有变化时、写盘之前执行。
   */
  retire(childId: string, reason?: string, guard?: MemberGuard): Promise<MemberBinding>
  /** 按 childId 读绑定；不存在返回 undefined。 */
  get(childId: string): Promise<MemberBinding | undefined>
  /** 列某工作空间的全部成员（含 reserved / active / retired；按 createdAt、seq、childId 排序）。 */
  listByWorkspace(rootSessionId: string): Promise<MemberBinding[]>
  /** 列某工作空间的活跃成员（phase === 'active'）。 */
  listActiveByWorkspace(rootSessionId: string): Promise<MemberBinding[]>
  /** 列全部成员（跨工作空间，排序同上）。 */
  listAll(): Promise<MemberBinding[]>
}

export interface TeamRegistryDeps {
  fs?: SocietyFs
  now?: () => number
  /** 写队列；不传则本模块自建一个。 */
  queue?: WriteQueue
}

/* ───────────────────────── 全局角色库（复用既有 RoleStore） ───────────────────────── */

/** 角色库坏文件记录。 */
export interface RoleProblem {
  file: string
  reason: string
}

export interface RoleStore {
  /** 新建角色；名称已被占用抛 CONFLICT。 */
  create(input: { name: string; description: string; promptBody: string }): Promise<RoleTemplate>
  /** 按 roleId 或名称读角色；不存在抛 NOT_FOUND。 */
  read(key: string): Promise<RoleTemplate>
  /** 列全部角色（按名称排序）。 */
  list(): Promise<RoleTemplate[]>
  /**
   * 按 roleId 或名称删除；不存在返回 false。
   * guard 在写队列内、定位到角色之后、删文件之前执行：它看到的是最新状态，
   * 抛错则角色原样保留。guard 里只能调用不入队的读方法（否则自锁）。
   */
  remove(key: string, guard?: (role: RoleTemplate) => Promise<void> | void): Promise<boolean>
  /** 当前读不出来的角色文件及原因（坏文件不拖垮其余角色，但要说得出坏在哪）。 */
  problems(): Promise<RoleProblem[]>
}

export interface RoleStoreDeps {
  fs?: SocietyFs
  /** 写队列；不传则本模块自建一个。 */
  queue?: WriteQueue
}

/** 把角色模板转成可写入成员绑定的内联快照（保留 roleId 以便溯源）。 */
export function toInlineRoleSnapshot(role: RoleTemplate): InlineRoleSnapshot {
  return { roleId: role.id, name: role.name, description: role.description, promptBody: role.promptBody }
}
