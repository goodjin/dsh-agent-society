/**
 * Agent Society 共享类型、存储接口与结构化错误。
 *
 * 设计要点（与 M1 规范一致）：
 *  - 文件系统走注入式窄面（SocietyFs），生产用 nodeFs()，测试可换内存实现；
 *  - 三个存储（TaskLedger / RoleStore / AgentRegistry）都只认「原子写」这一种落盘方式；
 *  - 结构化错误 SocietyError 贯穿存储 → 工具 → 路由，工具层原样上抛、路由层映射成 HTTP。
 */

/** 结构化错误码。存储与工具共用；路由层按码映射状态码。 */
export type SocietyErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  /** 身份或权限不够（不是任务成员、批自己提交的版本、非 root 定稿）。 */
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
 * 需要互相排斥的两处写（如「删角色」与「写成员绑定」）必须共用同一个队列实例。
 */
export type WriteQueue = <T>(job: () => Promise<T>) => Promise<T>

export type TaskStatus = 'open' | 'closed'

/** 任务记录（落盘为 tasks/<id>/task.json）。 */
export interface SocietyTask {
  id: string
  title: string
  goal: string
  status: TaskStatus
  createdAt: number
  /**
   * 公共上下文版本。context-template.md 内容变更、或 BOARD.md 权威栏目变更时 +1；
   * 同一 (taskId, contextVersion) 渲染出的公共段逐字节一致（帖子不进公共段，发帖不 bump）。
   */
  contextVersion: number
  /** 成员共享的工作区目录（绝对路径）。 */
  workspace: string
  /**
   * 创建该任务的会话 ID（root）。M2 之前的老记录没有这个字段，读出来是 undefined：
   * 这种任务的产物没人能定稿（见 README 已知边界）。
   */
  rootSessionId?: string
  /** 已登记的产物 ID 列表。只是索引，以 artifacts/ 目录里的文件为准；老记录读出来是空数组。 */
  artifacts: string[]
}

/** 角色模板（落盘为 roles/<roleId>.md：围栏元数据 + 职责正文）。 */
export interface RoleTemplate {
  id: string
  name: string
  /** 一句话摘要。 */
  description: string
  /** 职责正文：进成员 user prompt 的个体段。 */
  promptBody: string
}

/**
 * 成员阶段。M1 只有两个：
 *  - reserved：childId 已预分配、绑定已落盘，会话尚未启动；
 *  - active：会话已启动。
 * 后续里程碑（归档、回收等）在此基础上加值。
 */
export type AgentPhase = 'reserved' | 'active'

/** 成员绑定（childId → 任务 / 角色 / 阶段）。 */
export interface AgentBinding {
  childId: string
  taskId: string
  roleId: string
  phase: AgentPhase
  /** 该任务该角色的序号（1 起，只增不退）。 */
  seq: number
  createdAt: number
  /**
   * 创建这个成员的会话 ID（树归属：成员挂在谁下面）。M2.5 之前的记录没有这个字段，
   * 读出来是 undefined：这种绑定在插件层判不了树归属，成员互发时跳过插件的同树校验
   * （宿主自己的同树校验仍然生效）。
   */
  parentChildId?: string
  /** clone 模式的来源成员会话 ID；spawn / fork 为空。 */
  sourceAgentId?: string
}

/** 渲染好的公共段与其版本。 */
export interface SharedContext {
  contextVersion: number
  text: string
}

export interface TaskLedger {
  /** 新建任务：落盘 task.json 并建 workspace/ 目录。rootSessionId 记创建它的会话。 */
  create(input: { title: string; goal: string; rootSessionId: string }): Promise<SocietyTask>
  /** 读任务；不存在抛 NOT_FOUND。 */
  read(taskId: string): Promise<SocietyTask>
  /** 列全部任务（按创建时间升序）。 */
  list(): Promise<SocietyTask[]>
  /** 关闭任务（幂等：已关闭原样返回）。 */
  close(taskId: string): Promise<SocietyTask>
  /** 读 context-template.md 全文；文件不存在返回 undefined。 */
  readContextTemplate(taskId: string): Promise<string | undefined>
  /**
   * 写 context-template.md。内容确有变化才把 contextVersion +1；
   * 内容相同不动版本（避免无谓地让公共段失效）。
   * guard 在写队列内、读到任务之后、写任何东西之前执行（抛错则不写）；只能调用不入队的读方法。
   */
  writeContextTemplate(
    taskId: string,
    content: string,
    guard?: (task: SocietyTask) => Promise<void> | void,
  ): Promise<SocietyTask>
  /** 取（或渲染）该任务当前版本的公共段：同版本复用同一份文本。 */
  sharedContext(taskId: string): Promise<SharedContext>
  /**
   * 公共上下文版本 +1（内容没变不调）。给 TaskLedger 之外、也会进公共段的内容用：
   * 目前只有 BOARD.md 的权威栏目（由 BoardStore 在栏目写盘之后调）。排队读-改-写。
   */
  bumpContextVersion(taskId: string): Promise<SocietyTask>
  /**
   * 把产物 ID 登记进任务记录（幂等；排队读-改-写）。
   * 产物文件由 ArtifactStore 先写好再调它，两步之间崩溃留下的缺口由启动对账补。
   */
  attachArtifact(taskId: string, artifactId: string): Promise<SocietyTask>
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

export interface RoleProblem {
  file: string
  reason: string
}

export interface AgentRegistry {
  /**
   * 铁律① + ②：预分配 childId（序号 = 该任务该角色已用序号 + 1，只增不退），
   * 并把绑定以 reserved 阶段同时写进 agents-index.json 与任务 agents.json。落盘成功才返回。
   */
  reserve(
    input: { taskId: string; roleId: string; parentChildId?: string; sourceAgentId?: string },
    /**
     * 写队列内、写任何东西之前执行的守卫（抛错则不预留、不消耗序号）。
     * 调用方用它复查前置条件（如角色是否仍存在）；只能调用不入队的读方法（否则自锁）。
     */
    guard?: () => Promise<void> | void,
  ): Promise<AgentBinding>
  /** 会话启动成功后把阶段推进到 active。 */
  markStarted(childId: string): Promise<AgentBinding>
  /** 铁律④：只删该 childId 这一行（两处），序号不回退；非 reserved 行拒绝撤销。 */
  release(childId: string): Promise<boolean>
  get(childId: string): Promise<AgentBinding | undefined>
  listByTask(taskId: string): Promise<AgentBinding[]>
  listAll(): Promise<AgentBinding[]>
}

export interface LedgerDeps {
  fs?: SocietyFs
  /**
   * 看板栏目来源（只读 BOARD.md 的固定栏目）：给了就渲染进公共段的「看板摘要」。
   * BoardStore 反过来依赖 isTaskId，所以这里不直接构造，由装配方在两边都建好后挂上。
   */
  board?: Pick<BoardStore, 'readSections'>
  now?: () => number
  uuid?: () => string
  /** 写队列；不传则本模块自建一个。 */
  queue?: WriteQueue
}

export interface RoleStoreDeps {
  fs?: SocietyFs
  /** 写队列；不传则本模块自建一个。与 AgentRegistry 共用同一个实例才能互斥。 */
  queue?: WriteQueue
}

export interface RegistryDeps {
  fs?: SocietyFs
  now?: () => number
  /** 写队列；不传则本模块自建一个。与 RoleStore 共用同一个实例才能互斥。 */
  queue?: WriteQueue
}

/* ───────────────────────── 产物（M2） ───────────────────────── */

/** 产物版本状态：draft（待审）→ approved → final。 */
export type ArtifactStatus = 'draft' | 'approved' | 'final'

export type ReviewVerdict = 'approve' | 'request_changes'

/** 一条评审记录：谁、什么结论、什么意见、什么时候。 */
export interface ArtifactReview {
  reviewer: string
  verdict: ReviewVerdict
  comment?: string
  at: number
}

export interface ArtifactVersion {
  /** 版本号（1 起，连续）。 */
  version: number
  /** 这一版改了什么。 */
  changeSummary: string
  createdAt: number
  /** 提交这一版的成员会话 ID（判定「不能批自己」用）。 */
  createdByAgentId: string
  /** 产物内容在哪（只记位置，不读盘、不校验引用完整性）。 */
  contentPath: string
  /** 派生来源（如另一个产物的版本号），可选。 */
  derivedFrom?: string
  status: ArtifactStatus
  reviews: ArtifactReview[]
}

/** 产物记录（落盘为 tasks/<taskId>/artifacts/<artifactId>.json）。没有顶层 status：状态看当前版本。 */
export interface Artifact {
  /** <taskId>-a<seq>。 */
  id: string
  taskId: string
  name: string
  category: string
  /** 首个版本的提交者。 */
  createdByAgentId: string
  versions: ArtifactVersion[]
  /** 恒为最后一个版本的版本号。 */
  currentVersion: number
}

export interface ArtifactProblem {
  file: string
  reason: string
}

export interface ArtifactSubmitInput {
  taskId: string
  name: string
  category: string
  changeSummary: string
  contentPath: string
  derivedFrom?: string
  /** 提交者会话 ID：由工具层从调用会话反查，不信模型参数。 */
  agentId: string
}

export interface ArtifactReviewInput {
  taskId: string
  artifactId: string
  verdict: ReviewVerdict
  comment?: string
  /** 评审人会话 ID：同样由工具层反查。 */
  reviewerId: string
}

export interface ArtifactFinalizeInput {
  taskId: string
  artifactId: string
}

/**
 * 守卫：在产物写队列内、读完记录之后、写盘之前执行（抛错则不写）。
 * 身份、成员数、任务是否开放都在这里按此刻的记录判定；只能调用不入队的读方法（否则自锁）。
 */
export type ArtifactGuard = (artifact: Artifact, version: ArtifactVersion) => Promise<void> | void

export interface ArtifactStore {
  /** 提交新版本：同名加版本（version = 最大 + 1，draft），异名新建产物。 */
  submit(
    input: ArtifactSubmitInput,
    guard?: ArtifactGuard,
  ): Promise<{ artifact: Artifact; version: ArtifactVersion; created: boolean }>
  /**
   * 评审当前版本：approve → approved；request_changes → draft。final 版本拒绝。
   * 幂等：同人同结论同意见重复评审（且是这一版本的最后一条）原样返回，duplicate=true，不追加记录。
   */
  review(
    input: ArtifactReviewInput,
    guard?: ArtifactGuard,
  ): Promise<{ artifact: Artifact; version: ArtifactVersion; duplicate: boolean }>
  /** 定稿当前版本：只认 approved；已是 final 则原样返回（alreadyFinal）。 */
  finalize(
    input: ArtifactFinalizeInput,
    guard?: ArtifactGuard,
  ): Promise<{ artifact: Artifact; version: ArtifactVersion; alreadyFinal: boolean }>
  read(taskId: string, artifactId: string): Promise<Artifact>
  /** 以 artifacts/ 目录为准列产物；读不出来的文件进 problems。 */
  list(filter: {
    taskId: string
    category?: string
    status?: ArtifactStatus
  }): Promise<{ artifacts: Artifact[]; problems: ArtifactProblem[] }>
  /**
   * 启动对账：文件在、没登记的补登记；登记了、文件不在的只报告（只增不减）；
   * 顺手清掉产物目录里其它进程崩溃残留的原子写临时文件。
   */
  reconcile(): Promise<{ attached: string[]; missing: string[]; removedTemp: string[] }>
}

export interface ArtifactStoreDeps {
  ledger: TaskLedger
  fs?: SocietyFs
  now?: () => number
  queue?: WriteQueue
}

/* ───────────────────────── 看板（M2.5） ───────────────────────── */

/** BOARD.md 的四个固定栏目。 */
export type BoardSectionId = 'goal' | 'decisions' | 'assignments' | 'rules'

export interface BoardSection {
  id: BoardSectionId
  title: string
  content: string
}

/** 看板帖子（落盘为 tasks/<taskId>/board/posts/<seq>.md）。发后不可改。 */
export interface BoardPost {
  /** 追加式序号（1 起，只增不退），与文件名 <seq>.md 一致。 */
  seq: number
  category: string
  title: string
  body: string
  /** 发帖人：成员会话 ID，或 root 会话 ID。由工具层从调用会话反查。 */
  authorAgentId: string
  /** 发帖人的角色 ID；root 发帖没有。 */
  authorRoleId?: string
  createdAt: number
}

export interface BoardProblem {
  file: string
  reason: string
}

export interface BoardPostInput {
  category: string
  title: string
  body: string
  authorAgentId: string
  authorRoleId?: string
}

/** 守卫：在看板写队列内、读完目录之后、写盘之前执行（抛错则不写）；只能调用不入队的读方法。 */
export type BoardGuard = () => Promise<void> | void

export interface BoardSnapshot {
  sections: BoardSection[]
  /** BOARD.md 全文（文件还不存在时是初始模板）。 */
  text: string
  posts: BoardPost[]
  /** 已有的最大帖子序号（没有帖子为 0）。 */
  latestSeq: number
  /** 读不出来的帖子文件及原因（坏文件不拖垮其余帖子，但要说得出坏在哪）。 */
  problems: BoardProblem[]
}

/**
 * BoardStore：任务看板。BOARD.md 是权威栏目（只有 root 能改），
 * posts/ 是追加式帖子（序号只增，发后不可改）。身份与权限不在存储层判断，由守卫传入。
 */
export interface BoardStore {
  /** 只读 BOARD.md 的四个固定栏目（不读帖子；文件不存在返回初始占位栏目）。 */
  readSections(taskId: string): Promise<BoardSection[]>
  /** 读 BOARD.md（不存在返回初始四栏目）与 sinceSeq 之后的帖子（不给则全部）。 */
  read(taskId: string, sinceSeq?: number): Promise<BoardSnapshot>
  /** 改一个栏目（内容确有变化才写盘）。 */
  updateSection(
    taskId: string,
    section: BoardSectionId,
    content: string,
    guard?: BoardGuard,
  ): Promise<{ sections: BoardSection[]; text: string; changed: boolean }>
  /** 追加一个帖子：序号 = 已有最大序号 + 1。 */
  post(taskId: string, input: BoardPostInput, guard?: BoardGuard): Promise<BoardPost>
}

export interface BoardStoreDeps {
  /** 数据目录（<dataDir>/tasks/<taskId>/board/…）。 */
  dataDir: string
  /**
   * 任务记录：栏目确有变化并写盘之后把公共上下文版本 +1（公共段带看板摘要，摘要要跟着变）。
   * 不给则不 bump（只有测试会省）。
   */
  ledger?: Pick<TaskLedger, 'bumpContextVersion'>
  fs?: SocietyFs
  now?: () => number
  queue?: WriteQueue
}
