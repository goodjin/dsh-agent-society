# dsh-agent-society

DSH 插件：**预设驱动的自治团队底座**。用户选择「社会智能体」预设开局后，当前会话就是 Root（导演），负责理解需求、组建团队、维护公共背景、向用户汇总并裁决争议；具体讨论和执行由 Root 派发的成员完成。

这是 v2 全新重构，**不兼容 v1 数据与工作方式**。旧的任务流水线、固定看板、产物审批流、十七条工具和 `root-preset.md` 注入机制均已移除。

## 快速开始

1. 安装或接入 `@goodjin2/dsh-agent-society`，确保桌面宿主已加载插件的 `cordis.patch.yml`。
2. 新建会话，在预设中选择 **「社会智能体」**（`agent-society`）。
3. 直接描述目标，例如：「组建两人小组，检查这个项目的 README 是否清楚，并产出一页修改建议。」
4. Root 会按需初始化工作空间、建立角色或临时角色，并用 `society_team(action: "add")` 派发成员。成员固定使用 **「社会智能体·成员（内部派发用）」** 预设（`agent-society-member`），不需要用户手动切换。

`agent-society-member` 会出现在宿主预设列表中，因为宿主没有内部预设的隐藏开关；它的排序靠后，正常应由 Root 增员时自动指定，不要用它直接开始用户的 Root 会话。

## 两个预设的分工

| 预设 | 使用方式 | 职责与工具边界 |
| --- | --- | --- |
| `agent-society`（社会智能体） | 用户直接选择 | Root 理解意图、组建和调整团队、维护公共上下文、汇总结果、向用户提问、裁决争议。保留文件读写与检索工具，**不挂 `bash`、`jobs`、`web`**；业务执行交给成员。 |
| `agent-society-member`（社会智能体·成员，内部派发用） | Root 增员时自动指定 | 成员在共享工作空间中自由讨论、分工和执行，用 `society_message` 与队友沟通并向 Root 上报。除团队工具外，还挂载文件、搜索、命令、网页、待办、后台任务和展示工具；Windows 下命令工具按配置禁用。 |

Root 不参与业务讨论、不亲自执行，是预设中的职责约束；插件没有给 Root 加操作系统级沙箱。Root 仍可用文件工具查看工作空间和项目内容。

## 工作空间

每个 Root 会话在当前项目中拥有一个独立目录：

```text
<project>/.agent-society/<rootSessionId>/
├── .meta/                 # 插件元数据，成员不要手工修改
│   ├── workspace.json     # rootSessionId、projectDir、workspaceDir、contextVersion、createdAt
│   ├── context.md         # Root 维护的公共上下文；调用 update_context 后生成
│   └── team.json          # 成员名册、角色快照、序号与 reserved/active/retired 状态
└── <团队自由组织的目录和文件>
```

- Root 首次调用 `society_workspace(action: "info")` 或 `society_team(action: "add")` 时自动初始化。
- 项目目录优先从调用方会话的 `cwd` / `projectDir` 获取；都拿不到时使用插件根行配置的 `projectDir`。
- `.meta/` 之外的文档、代码、讨论记录和产物没有固定命名或阶段目录，由团队自行约定。
- 全局索引与可选角色模板默认放在 `~/.dsh/agent-society/`，可用根行配置 `dataDir` 改位置：

```text
<dataDir>/
├── workspaces-index.json
├── members-index.json
└── roles/<roleId>.md
```

同一 `rootSessionId` 只能绑定一个项目目录。v2 不读取或迁移 v1 的 `tasks/<taskId>/` 数据。

## 四条统一工具

工具名统一使用 `society_` 前缀，避免与宿主原生的 `send_message`、`list_agents` 冲突。身份由调用会话反查，不能靠参数冒充。

### `society_team`：团队管理

| 动作 | 主要参数 | 权限与结果 |
| --- | --- | --- |
| `add` | `roleId` 或内联 `role` 二选一；`briefing`；`mode: "spawn" \| "clone"`；clone 时需 `sourceMemberId` | 仅 Root。预分配 `childId`、先落盘预留、再以成员预设启动会话；启动成功标记 `active`，失败只撤销本次预留。 |
| `retire` | `memberId`；可选 `reason` | 仅 Root。先标记 `retired`，再调用宿主中断并释放成员执行句柄；宿主能力缺失时在 `warnings` 中说明。 |
| `list` | 无 | Root 与活跃成员可调，返回工作空间路径和完整名册。 |

`childId` 形如 `s<rootShortId>-<roleKey>-<seq>`。序号按「工作空间 + 角色键」单调递增，撤销预留或下线成员都不会回退或复用。

`spawn` 启动全新成员；`clone` 先摘录同工作空间某位源成员的最近完整对话，再以新成员身份启动。clone 不是等价复制：它不继承工具调用与工具输出，源成员还没有完整回合时不能 clone。v2 不支持从 Root `fork`，以免成员继承 Root 缺少执行工具的预设。

### `society_message`：团队通信

```text
society_message({
  to: "<memberId>" | "all" | "root",
  content: "消息正文",
  kind?: "chat" | "proposal" | "question" | "dispute" | "ruling" | "notice",
  refs?: ["<工作空间内的关联文件路径>"]
})
```

- 成员发给队友：插件使用当前在线的 Root 句柄代转，绕开宿主只允许直接父子互发消息的限制；不会因此触发 Root 的模型回合。
- 成员发给 `all`：投递给除自己外的全部活跃成员，已下线成员排除在外。
- 成员发给 `root`：沿成员与 Root 的直属父子关系上报。
- Root 发给成员或 `all`：直接投递，正文末尾自动附工作空间路径和该成员的角色要点。
- 成员消息首行带真实署名，正文逐行加引用前缀；正文里伪造的署名不生效。
- 跨工作空间不能直发；已下线成员不能收发消息。
- 返回的 `messageId` 只表示消息进入对方收件箱，**不表示已读或已处理**。重要结论应同时写入工作空间文件，并用 `refs` 指路。

### `society_workspace`：工作空间与公共上下文

| 动作 | 参数 | 权限与结果 |
| --- | --- | --- |
| `info` | 无 | Root 与活跃成员可调。Root 首次调用会初始化工作空间；返回 `rootSessionId`、`projectDir`、`workspaceDir`、`contextVersion`、活跃成员数和当前公共段全文。 |
| `update_context` | `content: string` | 仅 Root。重写 `.meta/context.md`；内容确有变化时 `contextVersion + 1`，传空串表示清空。 |

公共上下文会进入**之后新加入成员**的启动提示词。已经启动的成员不会自动获得新版本；Root 需要把新裁决或新背景写进公共上下文，再用 `society_message` 通知在队成员。

### `society_role`：全局角色模板

| 动作 | 主要参数 | 权限与结果 |
| --- | --- | --- |
| `create` | `name`、`description`、`promptBody` | 仅 Root。新建可复用角色，返回 `roleId`。 |
| `delete` | `roleId`（也接受角色名称） | 仅 Root。删除全局模板。 |
| `list` | 无 | 全员可调，返回角色 ID、名称、摘要和读不出来的坏文件清单，不返回职责正文。 |

角色模板是可选的复用层。成员创建时会把角色内容作为内联快照写入绑定；之后即使删除全局模板，已有成员续投和上下文提醒仍使用自己的快照。

## 成员启动与消息提示词

成员启动提示词固定为两段：

1. **公共段在前**：工作空间路径、`.meta/` 约定、自治协作原则和当前公共上下文。同一工作空间、同一 `contextVersion` 下，所有成员逐字节一致；不包含成员 ID、序号或时间戳。
2. **个体段在后**：角色名、摘要、职责正文、本次交办和可选的 clone 摘录。

公共段按 `rootSessionId@contextVersion` 在进程内缓存，默认最多保留 64 个版本。插件不向 `ctx.systemPrompt.context` 注入按会话变化的内容。

## 装载与只读接口

宿主读取 `package.json` 中的 `dsh.bundle.patch`（`./cordis.patch.yml`），装载根服务、只读 UI 行和两个预设：

- 根服务：`@goodjin2/dsh-agent-society`
- 工具入口：`@goodjin2/dsh-agent-society/tools`
- 只读路由入口：`@goodjin2/dsh-agent-society/ui`

只读 JSON 路由：

| 路由 | 内容 |
| --- | --- |
| `GET /agent-society/workspaces` | 已登记的工作空间 |
| `GET /agent-society/team?rootSessionId=<id>` | 指定工作空间的成员名册；省略过滤参数时列出全部成员 |
| `GET /agent-society/roles` | 全局角色模板摘要与坏文件清单 |

路由只接受 `GET`，不提供写入接口。团队变更统一走四条 `society_*` 工具。

## 构建与验证

在仓库根目录执行：

```bash
npm run typecheck
npm test
npm run build
node /Users/good/github/dsh-plugins/scripts/check-host-rows.mjs dsh-agent-society
```

- `npm run typecheck`：分别检查源码与测试两套 TypeScript 配置。
- `npm test`：运行 Vitest；宿主调用使用假宿主，不要求桌面 App 在线。
- `npm run build`：生成 `dist/entry.js`、`dist/tools.js`、`dist/ui.js` 及对应 source map。
- `check-host-rows.mjs`：在构建后核查桌面版与 CLI 两个宿主能否导入所有声明行、配置是否通过 schema。

宿主侧代码只在宿主启动时加载。修改源码或重新构建后，需要退出并重新打开 DeepSeek Harness；不要只刷新页面。

## 桌面宿主 5 步冒烟清单

> 以下清单**尚未在桌面宿主实跑**，留作用户验收。请先确认桌面版已接入本插件，并在加载最新 `dist/` 后重新启动。使用一个临时测试项目，避免让验收过程改动重要文件。

### 1. 选择「社会智能体」预设开局

**用户操作**：新建会话，选择「社会智能体」，发送：「组建两人小组，检查这个项目的 README 是否清楚，并产出一页修改建议。」

**预期看到**：Root 以导演身份回复，先确认目标和工作空间，随后调用 `society_workspace` 或 `society_team`；它不会自己运行命令或直接写业务产物。项目中开始出现 `<project>/.agent-society/<rootSessionId>/.meta/workspace.json`。

### 2. 建队并派发成员

**用户操作**：让 Root 增员两名成员，例如「请增加一名实现者和一名评审者，分别检查 README 和独立复核。」

**预期看到**：Root 使用内联角色或先创建角色模板，再调用 `society_team(action: "add")`。每次返回不同的 `childId`（形如 `s<rootShortId>-<roleKey>-<seq>`）、角色名和 `phase: "active"`；两个子会话都以 `agent-society-member` 预设启动，工作目录是测试项目根目录。

### 3. 队友互聊并向 Root 上报

**用户操作**：继续对 Root 说：「让实现者把发现发给评审者，评审者复核后用 society_message 向 Root 上报结论和证据位置。」

**预期看到**：实现者调用 `society_message` 点对点发给评审者，返回 `delivered` 且 `failed` 为空；消息带真实署名和引用正文。评审者再用 `to: "root"` 上报，Root 收到一条成员报告。实现者与评审者互聊时，Root 不应被这条队友消息唤醒；重要结论能在工作空间文件中找到。

### 4. 增减员与下线

**用户操作**：先让 Root 增加第三名成员，再让 Root 下线其中一名，并尝试让已下线成员继续发消息。

**预期看到**：新成员获得新的、序号不回退的 `childId`。下线返回 `phase: "retired"`，宿主支持时 `interrupted` 与 `drained` 都为 `true`，`warnings` 为空。该成员再调用团队工具或发消息时收到 `FORBIDDEN`；Root 发送 `all` 时也不再投递给它。

### 5. 检查工作空间目录

**用户操作**：让 Root 调用 `society_workspace(action: "info")` 取得 `workspaceDir`，再更新一次公共上下文；随后在终端查看该目录。

**预期看到**：

```text
<project>/.agent-society/<rootSessionId>/
├── .meta/
│   ├── workspace.json
│   ├── context.md
│   └── team.json
└── <团队自行创建的需求、讨论、建议等文件>
```

`workspace.json` 中的 `rootSessionId`、`projectDir`、`workspaceDir` 与当前会话和项目一致；更新不同内容后 `contextVersion` 增加。`team.json` 中保留各成员的 `active` / `retired` 状态和角色快照。`.meta/` 之外的文件由团队组织，没有固定的任务或产物目录要求。

## 已知边界与未验证项

- **真实宿主的启动请求形状尚未验证**：自动测试覆盖了 `startActivation` 的扁平参数形状，但没有在真实桌面宿主跑通增员。实机验收若在 `society_team(add)` 报错，应优先核对宿主当前 API 与插件传参是否一致。
- **桌面全链路尚未实跑**：预设选择、成员启动、Root 句柄代转、成员上报、下线和目录落盘目前只有假宿主测试与上述清单，不能等同于真实宿主验收通过。
- **Windows 未实机验证**：成员预设在 Windows 下禁用 `bash`，但未在 Windows 桌面宿主验证加载与执行表现。
- **Root 隔离不是强制沙箱**：Root 预设不挂 `bash` / `jobs` / `web`，但仍保留文件工具；是否亲自动手写业务文件依赖 Persona 约束，不能按权限系统强行限制。
- **公共段缓存只在当前进程内有效**：按 `rootSessionId@contextVersion` 缓存，最多 64 个版本；宿主重启或插件服务重载后缓存清空，需要重新渲染。它不跨进程共享。
- **Root 句柄也只在进程内**：成员互聊依赖已登记的 Root 会话句柄。根服务重载或进程退出后，需要 Root 再调用一次 `society_*` 工具刷新句柄。
- **公共上下文不会自动推送给老成员**：更新只影响之后新加入的成员；在队成员需要 Root 另行通知。
- **重复下线会有重复宿主调用**：对已经 `retired` 的成员再次执行下线，名册状态保持幂等，但宿主侧的 `interrupt` / `drainChildren` 可能被重复调用。目前这是已知的幂等收敛点，不会破坏名册状态。
- **宿主缺少下线能力时只做软下线**：`interrupt` 或 `drainChildren` 不可用会记入 `warnings`，成员在名册中仍是 `retired`，不能再收发消息，但宿主执行句柄可能尚未释放。
- **启动成功但阶段标记失败不会回滚活会话**：工具会返回 `phaseError` 和 `reserved` 状态，避免撤销对已经启动会话的跟踪；这种情况需要人工核对，不能把预留记录当成普通启动失败直接重试。
- **消息投递不等于处理完成**：`messageId` 只表示进入收件箱。要紧事项必须落盘，不能只依赖消息。
- **clone 不是完整复制**：只带源成员最近完整回合的文本摘录，不带工具调用与输出，也不继承源会话身份。
- **没有 v1 兼容层**：旧任务、看板、产物与固定预设数据不会自动迁移；不要直接编辑 `.meta/` 试图转换旧数据。
