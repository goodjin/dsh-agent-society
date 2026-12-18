# dsh-agent-society v2 架构设计文档

> 版本定位：**预设驱动的自治团队 / 社会智能体运行底座**。
> 本版按全新插件重构，**不兼容 v1 数据**，不保留旧的 `tasks/<taskId>`、固定看板、产物审批流与 `root-preset.md` 懒注入机制。

## 1. 设计理念与核心目标

v2 将插件从“通用预设下的任务流水线工具”重构为“**开局即 Root 导演的自治团队底座**”，满足以下核心原则：

1. **预设即入口**：用户使用本插件的唯一方式是在 DSH 中选择 **「社会智能体」预设（`agent-society`）**。会话从第一轮起天然就是 Root 导演，无需先调用某个“建任务”工具才获得导演心智。
2. **Root 权责结构性隔离**：Root 的职责是理解用户意图、组建并动态调整自治团队（随时增员/下线）、统筹与用户的沟通、在团队出现分歧时做出最终裁决。**Root 本身不参与业务讨论，不亲自下场执行**——除 Persona 约束外，Root 预设在工具层不挂载 `bash` / `jobs` 等执行工具，从结构上杜绝越界。
3. **自治协作，不固定流程**：团队不绑定死板的阶段状态机（不设 `phase` 门禁）。团队可以先自由讨论再执行，也可以一边讨论一边执行，或者开展非任务类的开放演化（如自由探索、社会模拟）。预设中只提供**软建议**，不强加协议卡控。
4. **以 Root ID 为根的自由工作空间**：每个 Root 会话在当前项目目录下拥有独立且全员可见的共享工作空间 `<project>/.agent-society/<rootSessionId>/`。插件只占 `.meta/` 存放极简元数据，**工作空间内所有业务/内容文档的结构与命名完全自由**，由 Root 和团队按实际场景自行约定与演化。
5. **极简正交工具面**：将文档管理交还给宿主原生的文件工具（`dsh-tool-fs` / `dsh-tool-fs-search`），插件自身只提供 **4 条合并后的核心工具**：`society_team`、`society_message`、`society_workspace`、`society_role`。

## 2. 双预设与工具隔离设计

在 `cordis.patch.yml` 中静态注册两条 `@deepseek-ai/dsh-agent-preset`（遵循 DSH 宿主双预设范式）：

| 预设 ID | 显示名 | 面向对象 | 核心 Persona 职责 | 挂载工具 |
| :--- | :--- | :--- | :--- | :--- |
| `agent-society` | `社会智能体` | 用户直连会话（Root 导演） | 接收用户需求、维护工作空间公共背景、组建/调整团队、将团队汇总的问题转问用户、对团队争议做最终裁决、汇总结果交付用户；**禁止参与业务讨论与亲自执行** | `@goodjin2/dsh-agent-society/tools`、`dsh-tool-fs`、`dsh-tool-fs-search`、`dsh-time-context`、压缩组（**不挂 `bash`、`jobs`、`web` 等执行工具**） |
| `agent-society-member` | `社会智能体·成员（内部派发用）` | Root 派发的团队成员子会话 | 遵循共享工作空间，主动与队友自由讨论、自由组织与维护文档、分工执行、把结论/疑问/争议上报 Root、服从 Root 最终裁决 | `@goodjin2/dsh-agent-society/tools` + 完整执行与检索工具（`fs`、`fs-search`、`bash`、`web`、`todo`、`jobs`、`present`）+ `dsh-time-context` + 压缩组 |

### 关键约束说明
- **派发预设指定**：Root 增员（`society_team(action: 'add')`）时，底层统一调用宿主 `startActivation({ provider: 'spawn', agentPreset: 'agent-society-member', cwd: projectDir, ... })`。
- **禁用从 Root 直接 `fork`**：DSH 宿主规定 `fork` 必须继承父会话预设且禁止传 `agentPreset`。由于 Root 预设刻意不挂执行工具，从 Root `fork` 出的成员也会丧失执行能力。因此 v2 成员加入仅提供 `spawn`（全新成员）与 `clone`（摘录同团队另一成员最近对话上下文后 `spawn`）。
- **四条底层铁律继续生效**：
  1. `childId` 按「Root 工作空间 + 角色键」单调递增预分配，永不回退；
  2. 先落盘 `.meta/team.json` 预留记录，再调用宿主启动会话；
  3. **系统层零按会话注入**：绝不向 `ctx.systemPrompt.context` 注入按会话变化的内容，保证同团队成员共享 Prompt 公共段缓存前缀；
  4. 启动失败只撤销本次预留行，序号不回退。

## 3. 工作空间与存储布局

工作空间按**项目内协作现场**与**全局角色库**两层划分：

```text
<project>/.agent-society/<rootSessionId>/
├── .meta/                          # 插件独占元数据目录（成员只读，勿手工编辑）
│   ├── workspace.json              # 工作空间元信息（rootSessionId、projectDir、contextVersion、createdAt）
│   ├── context.md                  # Root 维护的公共上下文/宪章/核心裁决要点（进入后续新成员公共段）
│   └── team.json                   # 成员名册（sequences + members: reserved / active / retired）
└── (其余所有文件与目录)             # 完全自由！需求、讨论记录、提案、分工表、代码、产出均由团队自定

~/.dsh/agent-society/               # 可通过插件配置 dataDir 覆盖
├── workspaces-index.json           # Root 会话 ID → projectDir 映射索引（供只读 UI 路由与按 memberId 反查）
├── members-index.json              # 全局成员索引：childId → { rootSessionId, projectDir, ... }
└── roles/
    └── <roleId>.md                 # 全局可复用角色模板库（可选，跨项目共享）
```

### 工作空间初始化与 `cwd` 解析
- **自动懒初始化**：当 Root 首次调用 `society_workspace` 或 `society_team(action: 'add')` 时，自动从调用方 `exec.agent` 解析当前项目目录 `projectDir`（若宿主未提供 `cwd` 则允许通过配置或入参兜底），创建 `<project>/.agent-society/<rootSessionId>/.meta/` 并写入 `workspace.json`，同时更新全局 `workspaces-index.json`。
- **成员 `cwd`**：启动成员时将 `request.cwd` 设为 `<project>`（项目根目录），让成员能直接操作项目文件；同时在 Prompt 公共段中给出 `<project>/.agent-society/<rootSessionId>/` 的精确路径，确保所有成员一眼看到协作空间。

## 4. 自治通信架构（绕开宿主邻接限制）

DSH 宿主 `ctx.subagents.sendMessage(sender, targetId, ...)` 存在**直接父子邻接约束**：只有直接父会话与直接子会话之间能互相 `sendMessage`，兄弟成员直接调用会被宿主拒绝。

v2 通过**根服务内存中的在线 `rootAgent` 句柄登记**优雅解决该限制，实现「成员自由互聊，零打扰 Root」：

1. **在线 `rootAgent` 登记**：每次 Root 调用任意 `society_*` 工具时，工具层把最新的 `exec.agent` 引用登记到 `SessionLifecycle.registerRootHandle(rootSessionId, exec.agent)`（内存弱/活引用，进程退出自动消失）。
2. **队友自由互聊（`society_message(to: '<memberId>' | 'all')`）**：
   - 发送者为活跃成员（`phase === 'active'`），目标为同工作空间内的活跃成员（或除自己外的全部活跃成员）。
   - 插件取出该工作空间的在线 `rootAgent` 句柄，代表合法父级调用 `ctx.subagents.sendMessage(rootAgent, targetChildId, formattedContent)` 唤醒目标队友。
   - **效果**：直接绕过宿主兄弟邻接限制，且**完全不触发 Root 的模型推理轮次**。消息首行强制注入真实署名 `【来自 <childId>（<roleName>）| <kind>】` 并对正文逐行加 `> ` 引用防伪造；若附带 `refs` 则列出关联的工作空间文件路径。
   - **Root 离线兜底**：若 `rootAgent` 当前不在线，明确返回结构化提示（说明目标未能即时唤醒，建议将内容落盘工作空间以便后续读取），不静默吞错。
3. **上报 Root（`society_message(to: 'root')`）**：
   - 发送者为活跃成员，目标为所属工作空间的 `rootSessionId`。
   - 成员与 Root 本身是直接子→父关系，直接以成员自身 `exec.agent` 调用 `ctx.subagents.sendMessage(memberAgent, rootSessionId, formattedContent)` 直达 Root。
   - 适合发送讨论结论（`proposal` / `notice`）、汇总后待问用户的问题（`question`）、需要 Root 拍板的争议（`dispute`）。
4. **Root 广播或定向通知（`society_message(to: '<memberId>' | 'all')`）**：
   - Root 调用时直接使用 Root 自身 `exec.agent` 投递，消息末尾自动附单行 `[上下文]`（工作空间路径 + 成员角色职责首段摘要），防止长对话压缩后成员忘掉定位。

## 5. 4 条统一工具设计

所有工具名统一带 `society_` 前缀（避免被宿主原生 `send_message` / `list_agents` 静默遮蔽）。

### 5.1 `society_team` — 团队管理
- **参数**：
  - `action`: `'add' | 'retire' | 'list'`（必填）
  - `add` 专用：
    - `roleId?`: 引用全局角色库的角色 ID（与 `role` 二选一）
    - `role?`: `{ name: string, description: string, promptBody: string }`（即用临时角色，无需先建角色模板）
    - `briefing?`: 给新成员的一次性交办/背景说明
    - `mode?`: `'spawn' | 'clone'`（默认 `'spawn'`）
    - `sourceMemberId?`: `mode='clone'` 时必填，指定同工作空间的源成员 `childId`
  - `retire` 专用：
    - `memberId`: 要下线的成员 `childId`
    - `reason?`: 下线原因（记入 `team.json`）
- **权限**：`add` / `retire` 仅 Root 可调；`list` Root 与活跃成员均可调。
- **下线（`retire`）执行顺序**：
  1. 在 `TeamRegistry` 写队列中将成员 `phase` 置为 `'retired'`，记录 `retiredAt` 与 `retiredReason`（此后该成员的所有写/发消息调用一律返回 `FORBIDDEN`）；
  2. 调用宿主 `ctx.subagents.interrupt(memberId, { kind: 'ancestor', agent: rootAgent })` 中断正在进行的轮次；
  3. 调用宿主 `ctx.subagents.drainChildren(rootAgent, [memberId])` 释放子会话执行句柄；
  4. 若宿主缺少 `interrupt` 或 `drainChildren`（旧版兼容），不回滚软下线状态，在返回值 `warnings` 中如实说明。

### 5.2 `society_message` — 统一通信
- **参数**：
  - `to`: `'<memberId>' | 'all' | 'root'`（必填）
  - `content`: 消息正文（必填）
  - `kind?`: `'chat' | 'proposal' | 'question' | 'dispute' | 'ruling' | 'notice'`（默认 `'chat'`）
  - `refs?`: `string[]`（可选，关联的工作空间文件路径列表）
- **权限与校验**：
  - 已下线（`retired`）成员禁止发送，也不能作为收件目标；
  - Root 不能给 `'root'` 发消息；
  - 成员发给 `'all'` 时自动排除自己和 `retired` 成员，返回逐个目标的投递结果（`delivered: [{ memberId, messageId }]` 与 `failed?: [...]`）；
  - 返回值 `note` 明示：`messageId` 只代表进入对方收件箱，不代表对方已读或已处理。

### 5.3 `society_workspace` — 工作空间与公共上下文
- **参数**：
  - `action`: `'info' | 'update_context'`（必填）
  - `content?`: `action='update_context'` 必填，更新 `.meta/context.md`（空串表示清空），内容变化时 `contextVersion + 1`。
- **权限**：`info` Root 与成员均可调（Root 首次调用时自动初始化工作空间）；`update_context` 仅 Root 可调。
- **返回值**：包含 `rootSessionId`、`projectDir`、`workspaceDir`（`<project>/.agent-society/<rootSessionId>`）、`contextVersion`、`sharedContext`（当前公共上下文摘要）及活跃成员数。

### 5.4 `society_role` — 全局角色模板库（可选复用）
- **参数**：
  - `action`: `'create' | 'delete' | 'list'`（必填）
  - `create` 专用：`name`、`description`、`promptBody`
  - `delete` 专用：`roleId`
- **权限**：`create` / `delete` 仅 Root 可调；`list` 全员可调。
- **说明**：复用现有 `RoleStore`（存 `~/.dsh/agent-society/roles/<roleId>.md`）。成员绑定中保存了角色快照（`InlineRoleSnapshot`），因此不强依赖外部角色文件是否仍存在。

## 6. 两段式缓存友好 Prompt 设计

延续 v1 的核心优化，成员启动 Prompt 固定分为两段：

1. **`[公共段]`（同工作空间、同 `contextVersion` 下所有成员逐字节一致）**
   - 工作空间根目录绝对路径（`<project>/.agent-society/<rootSessionId>`）与自由文档约定（除 `.meta/` 外自由组织）
   - 自治团队协作原则（自由讨论、边讨论边执行、疑问汇总报 Root、争议服从 Root 裁决）
   - Root 维护的公共上下文正文（`.meta/context.md`，若有）
   - 严禁出现任何成员专属信息（`childId`、序号、时间戳）
2. **`[个体段]`（每个成员不同，置于末尾）**
   - 角色名称、一句话摘要、职责正文（来自角色库或内联临时角色）
   - `## 本次交办`（`briefing`，可选）
   - `clone` 模式摘录的源成员对话上下文（置于个体段最末尾，含非等价克隆说明）

## 7. 目录结构与只读 UI 路由

```text
dsh-agent-society/
├── cordis.patch.yml                 # 根服务 + UI 路由 + agent-society 预设 + agent-society-member 预设
├── package.json                     # 三入口 exports（. / ./tools / ./ui）
├── README.md                        # v2 使用与架构说明
├── docs/
│   ├── v2-architecture.md           # 本文档
│   └── v2-execution-plan.md         # 多会话任务执行计划
├── src/
│   ├── entry.ts                     # 根服务 agentSociety（发布到 Cordis 根作用域）
│   ├── tools.ts                     # 预设树工具行入口（注册 4 条工具）
│   ├── ui.ts                        # UI 只读路由入口
│   └── society/
│       ├── types.ts                 # 共享类型、存储接口、SocietyError
│       ├── fs.ts                    # 复用：原子写、JSON 读取、WriteQueue、文本校验
│       ├── role-doc.ts              # 复用：角色 .md 序列化与解析
│       ├── role-store.ts            # 复用：全局角色模板库
│       ├── clone-context.ts         # 复用：clone 对话摘录纯函数
│       ├── workspace-store.ts       # 新建：工作空间管理、.meta/workspace.json 与 context.md 缓存
│       ├── team-registry.ts         # 新建：团队名册、序号分配、reserved/active/retired 生命周期
│       ├── session-lifecycle.ts     # 重写：spawn(agentPreset+cwd)、interrupt、drainChildren、rootAgent 代转唤醒
│       ├── prompt.ts                # 重写：两段式 Prompt、续投上下文行、成员消息署名引用
│       ├── tools.ts                 # 重写：4 条统一工具定义与权限守卫
│       └── routes.ts                # 重写：只读 JSON 路由
└── tests/
    ├── helpers/
    │   ├── memory-fs.ts             # 复用：内存文件系统
    │   └── harness.ts               # 重写：假宿主（支持 agentPreset、cwd、邻接校验、interrupt、drainChildren）
    ├── role-store.spec.ts           # 复用
    ├── clone-context.spec.ts        # 复用
    ├── workspace-store.spec.ts      # 新建
    ├── team-registry.spec.ts        # 新建
    ├── session-lifecycle.spec.ts    # 重写
    ├── prompt.spec.ts               # 重写
    ├── tools.spec.ts                # 重写
    ├── routes.spec.ts               # 重写
    └── entry.spec.ts                # 重写
```

### UI 只读 JSON 路由（`src/society/routes.ts`）
- `GET /agent-society/workspaces`：列出所有已登记的 Root 工作空间（`rootSessionId`、`projectDir`、`workspaceDir`、`contextVersion`、`createdAt`）。
- `GET /agent-society/team?rootSessionId=<id>`：列出指定或全部工作空间的成员名册（含 `phase: reserved | active | retired`、角色信息、上下线时间）。
- `GET /agent-society/roles`：列出全局角色模板库与坏文件列表。
