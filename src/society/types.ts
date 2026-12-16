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

/** 任务记录（落盘为 tasks/<id>/task.json，字段就是这七个）。 */
export interface SocietyTask {
  id: string
  title: string
  goal: string
  status: TaskStatus
  createdAt: number
  /**
   * 公共上下文版本。context-template.md 内容变更时 +1；
   * 同一 (taskId, contextVersion) 渲染出的公共段逐字节一致。
   */
  contextVersion: number
  /** 成员共享的工作区目录（绝对路径）。 */
  workspace: string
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
}

/** 渲染好的公共段与其版本。 */
export interface SharedContext {
  contextVersion: number
  text: string
}

export interface TaskLedger {
  /** 新建任务：落盘 task.json 并建 workspace/ 目录。 */
  create(input: { title: string; goal: string }): Promise<SocietyTask>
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
   */
  writeContextTemplate(taskId: string, content: string): Promise<SocietyTask>
  /** 取（或渲染）该任务当前版本的公共段：同版本复用同一份文本。 */
  sharedContext(taskId: string): Promise<SharedContext>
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
    input: { taskId: string; roleId: string },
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
