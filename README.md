# dsh-agent-society

DSH 插件：**任务 → 角色 → 成员会话 → 产物** 的编排底座。宿主侧先跑通最小一圈：建任务、
建角色、按角色起成员会话、给成员续投消息、查清单（M1）；M2 加产物登记、评审与定稿；
M2.5 加三种组队方式、成员之间的点对点消息与任务看板；之后加 root 导演指引（随建任务注入）。
只做宿主侧，不含界面。

## 范围（M1 + M2 + M2.5）

- **六个模块**（都在 `src/society/`）
  - `TaskLedger`：任务记录、任务工作区目录、任务上下文模板与公共段；记下创建任务的会话
    （`rootSessionId`）与产物索引（`artifacts`）。
  - `RoleStore`：角色模板（带围栏的 `.md` 文件），建了就能用。
  - `AgentRegistry`：成员绑定登记，`agents-index.json` 为权威，另按任务分片。
  - `ArtifactStore`：产物登记、版本链、评审与定稿（M2）。
  - `BoardStore`：任务看板（BOARD.md 四个栏目 + 追加式帖子，M2.5）。
  - `SessionLifecycle`：全插件唯一调用宿主子代理服务与会话查询服务的地方。
- **十七条工具**：任务 `society_create_task`、`society_close_task`；角色 `society_create_role`、
  `society_delete_role`、`society_list_roles`；成员 `society_create_agent`、`society_send_message`、
  `society_list_agents`；通信与看板 `society_message_member`、`society_board_read`、
  `society_board_post`、`society_board_update`、`society_update_task_context`；产物
  `society_submit_artifact`、`society_review_artifact`、`society_finalize_artifact`、
  `society_list_artifacts`。
  工具名一律带 `society_` 前缀：宿主原生自带 `send_message`、`list_agents`，插件同名注册会被宿主
  静默遮蔽（模型工具表里是宿主定义，插件那两条永远调不到且没有警告）。
- **UIHost**：四条只读 JSON 路由 `/agent-society/tasks`、`/agent-society/roles`、
  `/agent-society/agents`（可带 `?taskId=`）、`/agent-society/artifacts`（可带 `?taskId=`，
  产物含版本链），供界面与排查用。
- **三行入口**：裸包名行发布根服务 `agentSociety`；`/tools` 行注册工具；`/ui` 行挂路由。

四条铁律（代码里各有对应注释与测试）：

1. **childId 预分配**：序号按「任务 + 角色」只增不退，顶层传给宿主。
2. **先写绑定再启动**：两处登记落盘成功才调用宿主启动会话。
3. **系统层零按会话注入**：角色职责只进 user prompt 的个体段，不碰系统提示词通道。
4. **失败只撤销本次预留行**：其余成员原样，序号不回退。

成员启动 prompt 固定两段：公共段在前（任务说明、协作规则、领域宪章、任务上下文模板，
同一任务成员逐字节一致），个体段在后（角色名、职责正文、本次交办）。
`society_send_message` 续投时在原文末尾自动附一行任务上下文与职责要点。
启动成员时除启动 prompt 外还会给宿主传一个 `label`（`角色名·任务 ID`）：宿主给子会话写档案时
要求它是字符串，缺了启动必失败。

## 组队三方式（M2.5）

`society_create_agent` 用 `mode` 选组队方式，四条铁律对三种方式一视同仁：

- **spawn（默认）**：全新会话，只知道本任务的公共上下文与 `briefing`。行为与 M2 一致。
- **fork**：顶层 `provider: 'fork'` 交给宿主，成员继承调用会话的上下文（截到最后一个完整回合）
  并沿用调用会话的预设。宿主对 fork 带 preset 会拒（`UNSUPPORTED_CAPABILITY`），所以插件在启动
  边界主动去掉 preset 相关项并在返回值 `ignored` 里列出，不静默丢；工具面不暴露 preset 参数。
  fork 的成员看得到调用会话的对话，关键结论仍要写进 `briefing`。
- **clone**：`sourceAgentId` 指定本任务的一位成员，插件先读它的会话表面（宿主
  `sessionQuery.readSurface`：在线读当前、离线读持久化，不唤醒对方），选出最近 6 个完整回合的
  问答文本与开头目标段（总预算约 2.4 万字符、单条 6000 字符，超出截断并标记），拼到新成员个体段
  的末尾，再走普通 spawn。返回值带 `carriedContext` 摘要（带了哪几轮、丢了多少、是否截断），
  明说不是等价克隆：看不到工具调用与工具输出。源成员不在本任务 → 拒绝；读表面失败或源成员还没有
  完整回合 → 报错且不产生预留行。
- **模板方式**不加新机制：`society_update_task_context`（仅 root）写任务上下文模板，
  再循环 `society_create_agent`。

三种方式都在绑定里记下 `parentChildId`（调用会话）与 `sourceAgentId`（clone 来源）。

## 成员通信与看板（M2.5）

- **`society_message_member`**：成员之间同步直发。发送者从调用会话反查，消息开头自动注明
  `【来自 <childId>（<roleId>）】`，正文逐行加引用前缀（`> `）放在署名行之下：署名只认第一行，
  正文里再写一行「【来自 …】」也只是引用块里的内容；root 不是成员，不能调。校验顺序：发送者是成员 → 目标存在 →
  同一任务 → 不是自己 → 任务未关闭 → 同一棵会话树（两边都能沿 `parentChildId` 追到树根、而树根
  不同 → 拒绝并提示走看板；老记录没有 `parentChildId` 时跳过这一层，宿主自己的同树校验兜底）。
  返回值的 `note` 与工具描述都写明：messageId 只表示消息进了对方收件箱，不代表对方已读或已处理。
- **看板**：`tasks/<taskId>/board/BOARD.md` 是权威栏目（目标 / 决策 / 分工表 / 规则），
  `board/posts/<seq>.md` 是追加式帖子（序号只增、发后不可改；坏文件进 `problems` 但照样占序号）。
  - `society_board_read`：成员与 root 都能读，`sinceSeq` 做增量读；任务关闭后仍可读。
  - `society_board_post`：都能发，作者以调用会话为准（成员带角色 ID，root 没有）。
  - `society_board_update`：改栏目，**只有 root**（按任务的 `rootSessionId` 判定）；内容没变不写盘。
  - **栏目进成员的公共段**：BOARD.md 四个栏目里填了内容的会作为「看板摘要」进之后创建的成员的启动
    prompt 公共段。栏目确有变化并写盘后，任务的 `contextVersion` +1（与上下文模板共用这一个版本号）；
    帖子不进公共段，发帖不改版本。已启动的成员不会自动收到新摘要。
- **`society_update_task_context`**：只有 root；写 `tasks/<taskId>/context-template.md`，内容进了
  之后创建的成员的公共段，版本 +1；内容没变不 bump。手工改这个文件不会 bump（见已知边界）。已启动的成员不会自动收到新内容。
- 任务关闭后，发帖、改栏目、改模板、发消息都被拒绝（CONFLICT），读不受影响。

## 产物规则（M2）

- **登记**：成员用 `society_submit_artifact` 登记产出，同一任务内同名即同一产物的不同版本。
  每个版本写清变更说明、内容位置与派生来源。提交者以调用会话为准，参数里伪造的提交者被忽略。
- **评审**：`society_review_artifact` 只评当前版本。approve → approved；request_changes → 退回
  draft 并留下意见。多人任务里不能批准自己提交的版本（可以对自己提意见）；单人任务允许自批。
  同一人用同样的结论和意见重复评审（且它是这个版本上最后一条评审）是幂等的：原样返回
  `duplicate: true`，不追加记录；结论或意见变了、或者中间隔着别人的评审，才算新的评审。
- **定稿**：`society_finalize_artifact` 只有创建该任务的会话（root）能调，当前版本必须已通过
  评审；重复定稿原样返回。root 不是成员，不能提交产物。
- **final 之后再改**：加新版本，产物整体回到 draft，旧版本保留各自的历史状态；final 版本
  不能再审。
- **任务关闭后**：提交、评审、定稿都被拒绝，查看仍可用。
- **身份与权限在写队列里判定**：成员数、任务状态以写盘那一刻的记录为准。

## root 导演指引（随 create_task 注入）

调 `society_create_task` 的会话就是这个任务的 root（任务总管）。插件在**建任务那一刻**把一段
「你是本任务的任务总管（root / 导演）」加组队指引（三种方式怎么选、公共上下文写在哪、怎么沟通、
谁负责收口）放进该工具返回值的 `rootGuidance` 字段，只注入这一次：不进成员会话的启动 prompt，
不进任何系统提示词通道，也没有新增注入机制。

- **内置默认**在 `src/society/root-guidance.ts` 的 `ROOT_GUIDANCE`（约 3 KB）；仓库根的
  `root-preset.md` 收录同一份正文（有测试保证一致），只是给人看的副本。
- **可覆盖**：数据目录根下的 `root-preset.md`。插件启动时发现它缺失就种入内置默认；已存在则永不
  覆盖，用用户的那一份；读失败或内容为空时退回内置默认。改完要重开宿主才生效。

## 构建、测试

```bash
npm install
npm run typecheck   # 源码 + 测试两套 tsconfig
npm test            # vitest，宿主调用一律走 fake
npm run build       # tsdown → dist/entry.js、dist/tools.js、dist/ui.js
```

## 装载

宿主读 `package.json` 的 `dsh.bundle.patch`（`./cordis.patch.yml`），按其中三行装载：
`@goodjin2/dsh-agent-society`（根服务）、`@goodjin2/dsh-agent-society/tools`、
`@goodjin2/dsh-agent-society/ui`。

配置项只有 `dataDir`，留空时用 `~/.dsh/agent-society/`：

```
tasks/<taskId>/task.json            任务记录
tasks/<taskId>/context-template.md  任务上下文模板（可没有）
tasks/<taskId>/workspace/           成员产物目录
tasks/<taskId>/agents.json          该任务的成员分片（含各角色序号）
tasks/<taskId>/board/BOARD.md       任务看板栏目（只有 root 能改）
tasks/<taskId>/board/posts/<seq>.md 看板帖子（追加式，发后不可改）
tasks/<taskId>/artifacts/<taskId>-a<序号>.json  产物记录（含版本链与评审）
roles/<roleId>.md                   角色模板
agents-index.json                   成员索引（权威）
root-preset.md                     root 导演指引（可改；缺失时插件种入内置默认）
```

工具行依赖宿主的 `tools` 与本插件的 `agentSociety`；UI 行依赖 `webServer`、`connection`
与 `agentSociety`。宿主子代理服务 `subagents` 是机会式依赖：调用时现取，取不到时
`society_create_agent` / `society_send_message` 明确报 `HOST_UNAVAILABLE`。宿主会话查询服务
`sessionQuery` 同样是机会式依赖，只有 clone 用到，取不到时报 `HOST_UNAVAILABLE`。

## 目录结构

```
src/entry.ts                 根服务行
src/tools.ts                 工具行
src/ui.ts                    UI 行
src/society/types.ts         共享类型、存储接口、结构化错误
src/society/fs.ts            文件系统窄面、原子写、写队列
src/society/prompt.ts        公共段 / 个体段 / 续投行装配（纯函数）
src/society/root-guidance.ts root 导演指引：内置正文、dataDir 覆盖与种入
src/society/task-ledger.ts   TaskLedger
src/society/role-doc.ts      角色文档的序列化与解析
src/society/role-store.ts    RoleStore
src/society/agent-registry.ts AgentRegistry
src/society/artifact-store.ts  ArtifactStore
src/society/board-doc.ts     看板文档与帖子文档的序列化与解析
src/society/board-store.ts   BoardStore
src/society/clone-context.ts clone 选段（纯函数）
src/society/session-lifecycle.ts SessionLifecycle
src/society/tools.ts         十七条工具的定义与执行
src/society/routes.ts        四条只读路由
tests/                       vitest 用例与内存文件系统、假宿主
dist/                        构建产物（入库）
```

## 已知边界

- 没有任务删除；关闭后的任务只读。
- M2 之前建的任务记录没有 `rootSessionId`，这些任务没人能定稿产物（提交、评审不受影响）。
- `contentPath` 与 `derivedFrom` 只做非空字符串校验，不读盘、不校验文件是否存在。
- 启动对账只补登记「有文件、没登记」的产物；「登记了、文件不在」只报告，不自动删登记。对账顺手
  清掉产物目录里其它进程崩溃残留的原子写临时文件（`.tmp-<pid>-<序号>`）；本进程 pid 的临时文件不动。
- `society_close_task` 与 `society_create_agent` 之间仍有先后窗口（先检查任务未关闭、再起成员）。
- 没有角色修改（改角色 = 新建一个）。
- 手工改 `context-template.md` 不会自动 bump 上下文版本，需经 `writeContextTemplate` 写入。
- 路由不做路径守卫，路径安全靠任务 ID、角色 ID 与 childId 的格式校验。
- 启动失败（如宿主拒绝）时，宿主会在自己的会话目录里留下一个没有档案的孤儿子会话。宿主没有
  按会话 ID 清理会话的公开接口，插件不处理；序号不回退，重试会用新的 childId，不会撞上这个孤儿。
- 非 UUID 的 childId（`t<任务短前缀>-<roleId>-<n>`）已在真实宿主 0.3.0-rc.2 上验证可接受；
  带 `society_` 前缀的工具名尚未在真实宿主上复验。
- fork 与 clone 只过了假宿主测试，还没在真实宿主上跑过：fork 实际继承到哪一步、clone 摘录的观感
  都待实机确认。
- 成员没有独立的完结态：`society_message_member` 的「目标已完结」按「任务已关闭」判。
- M2.5 之前建的成员绑定没有 `parentChildId`，插件层的同树校验对它们跳过，只剩宿主自己的同树校验。
- 看板帖子不进成员启动 prompt 的公共段（栏目进，见上），成员要知道帖子得自己 `society_board_read`。
- 看板栏目写盘与 `contextVersion` +1 是两步（先写 BOARD.md、再改任务记录），不在同一个写队列里：
  两步之间崩溃，已缓存的公共段会停在旧摘要，直到下次改栏目。栏目都还是占位内容时公共段里没有摘要。
- 产物没有大小上限：`contentPath` 只记位置，产物文件本身多大、占多少盘都不受插件约束。
- `society_close_task` 与产物的提交 / 评审 / 定稿之间有先后窗口：身份、成员数、任务状态都以写队列里
  守卫执行那一刻的记录为准，关任务请求排在后面时，它之前的那次写照样生效。
- `society_message_member` 的「任务未关闭」校验发生在入队之前，不在宿主投递的同一时刻：校验通过后
  任务才被关闭，这条消息仍会投出去（宿主同树校验照常生效）。
- 旧帖子没有角色回填：发帖人角色补上之前发的帖子，读出来没有 `authorRoleId`，插件不回填。
- 产物读权限按「共享数据」口径：同一任务的任何成员与 root 都能用 `society_list_artifacts` 看到全部
  产物及其评审记录，没有按成员隔离。
- 「多人任务」按操作那一刻的成员数判定（含尚未启动的预留行）：后来成员被撤销或人数变化，不追溯
  之前的评审与批准。
