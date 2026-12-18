# dsh-agent-society v2 多会话任务执行计划

> 配套架构文档：`docs/v2-architecture.md`
> 适用方式：将本计划拆分为 **5 个工作包（WP1 ~ WP5）**，派发给多个独立会话按依赖顺序执行。其中 **WP2 与 WP3 无文件重叠，可完全并行**。

## 执行拓扑与并行关系

```text
WP1（清理旧代码 + 冻结 types.ts + 存储层）
   ├──▶ WP2（session-lifecycle.ts + prompt.ts + 单测）  ──┐
   └──▶ WP3（tools.ts + routes.ts + 三行入口）          ──┴──▶ WP4（双预设 cordis.patch.yml + 全链路集成测试）
                                                                      │
                                                                      ▼
                                                              WP5（构建 + 双宿主校验 + README 更新）
```

## 全局约定（所有执行会话必读）

1. **工作目录**：`/Users/good/github/dsh-plugins/dsh-agent-society`
2. **全新重构原则**：不保留 v1 历史数据兼容逻辑，直接按 `docs/v2-architecture.md` 实施。
3. **文件所有权纪律**：每个会话**只修改本工作包声明拥有的文件**，不得擅自改动其他工作包负责的文件；如发现 `types.ts` 缺字段，必须在回报中说明，由协调方统一调整。
4. **代码与测试标准**：
   - 保持严格 TypeScript（`npm run typecheck` 含源码与测试两套 tsconfig 必须 0 报错）；
   - 所有文件写入走 `fs.ts` 的 `atomicWrite` + `createWriteQueue`，避免并发覆盖；
   - 禁止向 `ctx.systemPrompt.context` 注入按会话变化的内容。
5. **汇报规范**：每个会话完成后，汇报：① 修改/新建/删除的文件清单；② 跑过的检查命令及结果；③ 未验证项或遗留风险（如实说明，不隐瞒）。

## WP1：清理旧模块、冻结共享类型与实现存储层

- **前置依赖**：无（最先执行）
- **文件所有权**：
  - **删除**：
    - `root-preset.md`
    - `src/society/task-ledger.ts`
    - `src/society/board-doc.ts`
    - `src/society/board-store.ts`
    - `src/society/artifact-store.ts`
    - `src/society/root-guidance.ts`
    - `src/society/agent-registry.ts`
    - `tests/task-ledger.spec.ts`
    - `tests/board.spec.ts`
    - `tests/artifact-store.spec.ts`
    - `tests/root-guidance.spec.ts`
    - `tests/agent-registry.spec.ts`
    - `tests/teaming.spec.ts`
  - **新建 / 重写**：
    - `src/society/types.ts`（重写为 v2 契约并冻结）
    - `src/society/workspace-store.ts`（新建）
    - `src/society/team-registry.ts`（新建）
    - `tests/workspace-store.spec.ts`（新建）
    - `tests/team-registry.spec.ts`（新建）
  - **只读复用（保持不动，确认单测通过）**：`src/society/fs.ts`、`src/society/role-doc.ts`、`src/society/role-store.ts`、`src/society/clone-context.ts`、`tests/helpers/memory-fs.ts`、`tests/role-store.spec.ts`、`tests/clone-context.spec.ts`

### 详细要求
1. **`src/society/types.ts`**：
   - 定义 `WorkspaceMeta`：`{ rootSessionId: string; projectDir: string; workspaceDir: string; contextVersion: number; createdAt: number }`。
   - 定义 `InlineRoleSnapshot`：`{ roleId?: string; name: string; description: string; promptBody: string }`（成员创建时把角色快照写入绑定，之后即便全局角色模板被删也不影响已有成员续投）。
   - 定义 `MemberPhase = 'reserved' | 'active' | 'retired'`。
   - 定义 `MemberBinding`：`{ childId: string; rootSessionId: string; projectDir: string; role: InlineRoleSnapshot; phase: MemberPhase; seq: number; createdAt: number; retiredAt?: number; retiredReason?: string; sourceMemberId?: string }`。
   - 定义 `WorkspaceStore`、`TeamRegistry`、`RoleStore`、`SocietyError`（保留 `INVALID_INPUT` / `NOT_FOUND` / `CONFLICT` / `FORBIDDEN` / `IO_ERROR` / `CORRUPT_RECORD` / `HOST_UNAVAILABLE` / `HOST_ERROR`）。
2. **`src/society/workspace-store.ts`**：
   - 管理 `<projectDir>/.agent-society/<rootSessionId>/.meta/workspace.json` 与 `.meta/context.md`，以及 `<dataDir>/workspaces-index.json`。
   - 提供 `ensure(rootSessionId, projectDir)`（幂等创建工作空间目录与 `.meta/`）、`get(rootSessionId)`、`list()`、`readContext(rootSessionId)`、`updateContext(rootSessionId, content, guard?)`（内容变化时 `contextVersion + 1`）、`sharedContext(rootSessionId)`（按 `rootSessionId@contextVersion` 缓存公共段文本，委托 `renderSharedContext` 渲染）。
   - 对 `rootSessionId` 做路径安全校验（防止 `..` 或路径分隔符穿越）。
3. **`src/society/team-registry.ts`**：
   - 管理 `<projectDir>/.agent-society/<rootSessionId>/.meta/team.json` 与全局索引 `<dataDir>/members-index.json`。
   - `childId` 预分配格式：`s<rootShortId>-<roleKey>-<seq>`，按「工作空间 + roleKey」单调递增，永不回退。
   - 提供 `reserve(input, guard?)`、`markStarted(childId)`、`release(childId)`（仅允许撤销 `reserved`）、`retire(childId, reason?, guard?)`（置为 `retired` 并记时间戳与原因，幂等）、`get(childId)`、`listByWorkspace(rootSessionId)`、`listActiveByWorkspace(rootSessionId)`、`listAll()`。
   - 写顺序先分片（`team.json`）后全局索引（`members-index.json`），索引写失败时回滚分片。

### 验收命令
```bash
npx vitest run tests/role-store.spec.ts tests/clone-context.spec.ts tests/workspace-store.spec.ts tests/team-registry.spec.ts
```

### 可直接派发的会话提示词（WP1）
> 请在 `/Users/good/github/dsh-plugins/dsh-agent-society` 执行 v2 重构的 **WP1**。先完整阅读 `docs/v2-architecture.md` 和 `docs/v2-execution-plan.md` 的 WP1 章节。按要求删除旧的 v1 模块与旧测试，重写并冻结 `src/society/types.ts`，新建 `src/society/workspace-store.ts` 与 `src/society/team-registry.ts`（删除旧 `agent-registry.ts`），并补齐 `tests/workspace-store.spec.ts` 与 `tests/team-registry.spec.ts`。不要修改 WP2/WP3/WP4 负责的文件。完成后运行 WP1 验收命令并汇报变更清单与测试结果。

## WP2：宿主生命周期边界与 Prompt 装配（可与 WP3 并行）

- **前置依赖**：WP1 完成
- **文件所有权**：
  - **重写**：
    - `src/society/session-lifecycle.ts`
    - `src/society/prompt.ts`
    - `tests/session-lifecycle.spec.ts`
    - `tests/prompt.spec.ts`

### 详细要求
1. **`src/society/session-lifecycle.ts`**：
   - `SubagentsFace` 扩展为：
     - `startActivation(spec)`：支持 `provider: 'spawn'`、`label`、`parent`、`prompt`、`childId`、`cwd`、`agentPreset`、`signal`、`delivery: 'parent'`。
     - `sendMessage(sender, targetId, content, { signal })`
     - 可选方法：`interrupt?(targetSessionId, authority)`、`drainChildren?(parent, childIds)`（机会式调用，缺失时不抛错，通过返回值 `warnings` 报告）。
   - 保留 `SessionQueryFace`（`readSurface`）供 `clone` 使用。
   - **在线 `rootAgent` 句柄登记**：
     - 提供 `registerRootHandle(rootSessionId: string, agent: unknown): void` 与 `getRootHandle(rootSessionId: string): unknown | undefined`。
     - 提供 `relayMemberMessage({ rootSessionId, targetChildId, content, signal })`：从句柄表取 `rootAgent` 作为 `sender` 调用 `sendMessage`，若 `rootAgent` 缺失则抛明确错误（`HOST_UNAVAILABLE`），不静默吞错。
   - 提供 `retireMember({ parent, childId })`：依次调用 `interrupt(childId, { kind: 'ancestor', agent: parent })` 和 `drainChildren(parent, [childId])`，聚合返回 `{ interrupted: boolean; drained: boolean; warnings: string[] }`。
2. **`src/society/prompt.ts`**：
   - `renderSharedContext(workspace: WorkspaceMeta, contextBody?: string)`：
     - 固定输出工作空间根目录路径、自由文档原则（除 `.meta/` 外自由组织）、自治协作原则（自由讨论、边讨论边执行、疑问汇总报 Root、争议服从 Root 裁决），以及可选的 `## 公共上下文`（`contextBody`）。
     - 严禁包含时间戳、`childId`、序号等按成员变化的字段。
   - `renderIndividualContext(role: InlineRoleSnapshot, briefing?: string, carried?: string)`：角色名、摘要、职责正文、`## 本次交办`、`clone` 摘录。
   - `composeActivationPrompt(shared, individual)`：`[公共段]\n...\n\n[个体段]\n...`。
   - `composeFollowUp(content, workspaceDir, role)`：末尾附单行 `[上下文] 工作空间：<workspaceDir>；你的角色：<role.name>——<首段摘要>`。
   - `composeSocietyMessage({ fromLabel, kind, content, refs? })`：首行署名 `【来自 <fromLabel> | <kind>】`，附防伪造说明，正文逐行加 `> ` 引用前缀，若有 `refs` 则列出关联文件路径。

### 验收命令
```bash
npx vitest run tests/session-lifecycle.spec.ts tests/prompt.spec.ts
```

### 可直接派发的会话提示词（WP2）
> 请在 `/Users/good/github/dsh-plugins/dsh-agent-society` 执行 v2 重构的 **WP2**。先阅读 `docs/v2-architecture.md`、`docs/v2-execution-plan.md` 的 WP2 章节以及 WP1 产出的 `src/society/types.ts`。重写 `src/society/session-lifecycle.ts` 与 `src/society/prompt.ts`，并补齐 `tests/session-lifecycle.spec.ts` 与 `tests/prompt.spec.ts`。只修改 WP2 声明的文件，完成后运行 WP2 验收命令并汇报结果。

## WP3：4 条统一工具、只读路由与三行入口（可与 WP2 并行）

- **前置依赖**：WP1 完成
- **文件所有权**：
  - **重写 / 修改**：
    - `src/society/tools.ts`
    - `src/society/routes.ts`
    - `src/entry.ts`
    - `src/tools.ts`
    - `src/ui.ts`
    - `package.json`（更新 description、去掉 `files` 里的 `root-preset.md`）

### 详细要求
1. **`src/society/tools.ts`**：注册恰好 **4 条工具**：
   - `society_team`（`action: 'add' | 'retire' | 'list'`）
     - `add`：仅 Root 可调；支持 `roleId` 或内联 `role` 二选一；`mode` 支持 `spawn`（默认）和 `clone`（`clone` 时先 `readSurface` + `buildCarriedContext`，失败不留预留行）；预分配 `childId` → 落盘预留 → 调用 `lifecycle.startActivation({ provider: 'spawn', agentPreset: 'agent-society-member', cwd: workspace.projectDir, ... })` → 标记 `active`；启动失败仅 `release` 本次预留。
     - `retire`：仅 Root 可调；先在 `TeamRegistry` 将成员标为 `retired`，再调 `lifecycle.retireMember` 中断并释放句柄。
     - `list`：Root 与活跃成员可调，返回工作空间路径与成员名册。
   - `society_message`（`to`、`content`、`kind?`、`refs?`）
     - 身份判定：先查 `TeamRegistry.get(callerId)`；若是已 `retired` 成员直接抛 `FORBIDDEN`。
     - 成员发给队友或 `'all'`：校验目标在同工作空间且 `phase === 'active'`，经 `lifecycle.relayMemberMessage`（在线 `rootAgent` 句柄代转）投递，**不打扰 Root**。
     - 成员发给 `'root'`：用成员自身 `exec.agent` 调 `lifecycle.sendMessage` 直达 `rootSessionId`。
     - Root 发给队友或 `'all'`：用 Root 自身 `exec.agent` 调 `lifecycle.sendMessage` 投递，正文经 `composeFollowUp` 附上下文行。
   - `society_workspace`（`action: 'info' | 'update_context'`）
     - Root 调用时自动登记 `registerRootHandle(callerId, exec.agent)` 并从 `exec.agent` 提取 `cwd`（兼容 `agent.cwd` / `agent.projectDir` / 配置默认目录）调用 `workspaces.ensure`。
     - `update_context` 仅 Root 可调，写入 `.meta/context.md` 并递增 `contextVersion`。
   - `society_role`（`action: 'create' | 'delete' | 'list'`）
     - `create` / `delete` 仅 Root 可调；`list` 全员可调。
   - **通用防线**：每当确认调用方是某工作空间的 Root 时，同步刷新 `lifecycle.registerRootHandle(callerId, exec.agent)`。
2. **`src/society/routes.ts`**：
   - 挂载 3 条只读 JSON 路由：
     - `GET /agent-society/workspaces`
     - `GET /agent-society/team`（支持 `?rootSessionId=` 过滤）
     - `GET /agent-society/roles`
3. **`src/entry.ts`、`src/tools.ts`、`src/ui.ts`**：
   - `src/entry.ts` 发布根服务 `agentSociety`，包含 `{ dataDir, workspaces, team, roles, lifecycle }`，保持跨 Cordis 版本的根上下文解析与 `subagents`/`sessionQuery` 机会式注入逻辑。
   - `src/tools.ts` 注册 4 条工具；`src/ui.ts` 挂 3 条只读路由。

### 验收命令
```bash
npm run typecheck
```

### 可直接派发的会话提示词（WP3）
> 请在 `/Users/good/github/dsh-plugins/dsh-agent-society` 执行 v2 重构的 **WP3**。先阅读 `docs/v2-architecture.md`、`docs/v2-execution-plan.md` 的 WP3 章节与 `src/society/types.ts`。重写 `src/society/tools.ts`（4 条统一工具：`society_team`、`society_message`、`society_workspace`、`society_role`）、`src/society/routes.ts`（3 条只读路由），并更新 `src/entry.ts`、`src/tools.ts`、`src/ui.ts` 与 `package.json`。只修改 WP3 声明的文件，完成后汇报变更清单与检查结果。

## WP4：双预设装配与全链路测试集成

- **前置依赖**：WP2 与 WP3 均完成
- **文件所有权**：
  - **重写**：
    - `cordis.patch.yml`
    - `tests/helpers/harness.ts`
    - `tests/tools.spec.ts`
    - `tests/routes.spec.ts`
    - `tests/entry.spec.ts`

### 详细要求
1. **`cordis.patch.yml`**：
   - 参考同仓 `dsh-agent-kernel/cordis.patch.yml` 的宿主合规写法，配置 4 条插入行：
     1. `dsh-agent-society`（裸包名根服务行 `@goodjin2/dsh-agent-society`）
     2. `dsh-agent-society-ui`（只读路由行 `@goodjin2/dsh-agent-society/ui`）
     3. `agent-society-preset`（`@deepseek-ai/dsh-agent-preset`，`id: agent-society`，`name: 社会智能体`）：
        - `@deepseek-ai/dsh-persona`（`complete: true`）：写清 Root 导演定位（组建自治团队、不参与讨论与执行、自由工作空间、汇总提问用户、裁决争议、随时增减员、4 条工具用法）。
        - 插件树：`@goodjin2/dsh-agent-society/tools`、`@deepseek-ai/dsh-time-context`、`@deepseek-ai/dsh-tool-fs`、`@deepseek-ai/dsh-tool-fs-search`（带 `sampleOverCapGlobResults: false`）、压缩组 `cordis:group`。**不挂 `bash` / `jobs` / `web`**。
     4. `agent-society-member-preset`（`@deepseek-ai/dsh-agent-preset`，`id: agent-society-member`，`name: 社会智能体·成员（内部派发用）`）：
        - `@deepseek-ai/dsh-persona`（`complete: true`）：写清自治成员定位（共享工作空间自由组织文档、用 `society_message` 与队友讨论和向 Root 汇报、边讨论边执行、服从裁决）。
        - 插件树：`@goodjin2/dsh-agent-society/tools`、`@deepseek-ai/dsh-time-context`、`dsh-tool-bash`（非 win32）、`dsh-tool-fs`、`dsh-tool-fs-search`（`sampleOverCapGlobResults: false`）、`dsh-tool-web`、`dsh-tool-todo`、`dsh-tool-jobs`、`dsh-tool-present`、压缩组 `cordis:group`。
2. **`tests/helpers/harness.ts`**：
   - 假宿主必须校验：`label` 非空字符串、`agentPreset` 与 `cwd` 透传、**严格模拟宿主直接父子邻接校验**（兄弟直接 `sendMessage` 会抛错，验证插件代转唤醒生效）、记录 `interrupt` 与 `drainChildren` 调用。
3. **集成单测（`tools.spec.ts`、`routes.spec.ts`、`entry.spec.ts`）**：
   - 覆盖完整自治场景：
     - Root 自动初始化 `<project>/.agent-society/<rootSessionId>/`；
     - 用内联角色与角色库模板两种方式增员，验证 `agentPreset === 'agent-society-member'` 且 `cwd === projectDir`；
     - 队友 A 通过 `society_message` 给队友 B 和 `'all'` 发消息（验证经 `rootAgent` 代转且不触发 Root 自身收件箱）；
     - 队友向 `'root'` 上报结论/问题/争议；
     - Root 更新公共上下文 `update_context` 后，新加入成员拿到新版本公共段，老成员保持原样；
     - `clone` 摘录同工作空间成员对话并启动新成员；
     - Root 下线成员 `retire`：验证 `interrupt` + `drainChildren` 被调用，且已下线成员再调 `society_message` 被 `FORBIDDEN` 拦截、也不能再收到 `'all'` 广播；
     - 3 条只读 UI 路由与根服务卸载清理测试。

### 验收命令
```bash
npm run typecheck
npm test
```

### 可直接派发的会话提示词（WP4）
> 请在 `/Users/good/github/dsh-plugins/dsh-agent-society` 执行 v2 重构的 **WP4**。先阅读 `docs/v2-architecture.md`、`docs/v2-execution-plan.md` 的 WP4 章节，并参考 `/Users/good/github/dsh-plugins/dsh-agent-kernel/cordis.patch.yml` 的双预设写法。重写 `cordis.patch.yml`（声明根服务、UI 行、`agent-society` 预设和 `agent-society-member` 预设），重写 `tests/helpers/harness.ts` 以及 `tests/tools.spec.ts`、`tests/routes.spec.ts`、`tests/entry.spec.ts`。完成后跑通 `npm run typecheck` 和 `npm test` 并汇报结果。

## WP5：构建产物、双宿主核查与文档收口

- **前置依赖**：WP4 完成
- **文件所有权**：
  - **修改 / 生成**：
    - `README.md`（重写为 v2 文档）
    - `dist/*`（经 `npm run build` 生成）
    - 如核查发现 `cordis.patch.yml` 字段不合规，可微调 `cordis.patch.yml` 并重跑测试

### 详细要求
1. 运行完整校验与构建：
   ```bash
   npm run typecheck
   npm test
   npm run build
   ```
2. 运行双宿主合规核查脚本：
   ```bash
   node /Users/good/github/dsh-plugins/scripts/check-host-rows.mjs dsh-agent-society
   ```
   确保所有预设行、必填配置项（如 `sampleOverCapGlobResults`）、服务隔离（`isolate`）与 exports 均 0 报错。
3. 重写 `README.md`，准确反映 v2 的双预设用法、自由工作空间目录、4 条工具、构建与测试命令以及已知边界。
4. 整理一份给用户做桌面宿主实机验收的 5 步冒烟清单（选「社会智能体」预设开局 → 建队 → 队友互聊与上报 → 增减员/下线 → 检查 `<project>/.agent-society/<rootSessionId>/`）。

### 可直接派发的会话提示词（WP5）
> 请在 `/Users/good/github/dsh-plugins/dsh-agent-society` 执行 v2 重构的 **WP5**。先阅读 `docs/v2-architecture.md` 和 `docs/v2-execution-plan.md` 的 WP5 章节。依次运行 `npm run typecheck`、`npm test`、`npm run build` 和 `node /Users/good/github/dsh-plugins/scripts/check-host-rows.mjs dsh-agent-society`（如有宿主行报错先修复并复测），然后重写 `README.md` 为 v2 版本，最后输出构建校验结果和桌面宿主实机冒烟清单。
