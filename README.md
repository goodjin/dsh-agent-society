# dsh-agent-society

DSH 插件：**任务 → 角色 → 成员会话 → 产物** 的编排底座。宿主侧先跑通最小一圈：建任务、
建角色、按角色起成员会话、给成员续投消息、查清单（M1）；M2 加产物登记、评审与定稿。
只做宿主侧，不含界面。

## 范围（M1 + M2）

- **五个模块**（都在 `src/society/`）
  - `TaskLedger`：任务记录、任务工作区目录、任务上下文模板与公共段；记下创建任务的会话
    （`rootSessionId`）与产物索引（`artifacts`）。
  - `RoleStore`：角色模板（带围栏的 `.md` 文件），建了就能用。
  - `AgentRegistry`：成员绑定登记，`agents-index.json` 为权威，另按任务分片。
  - `ArtifactStore`：产物登记、版本链、评审与定稿（M2）。
  - `SessionLifecycle`：全插件唯一调用宿主子代理服务的地方。
- **十二条工具**：任务 `society_create_task`、`society_close_task`；角色 `society_create_role`、
  `society_delete_role`、`society_list_roles`；成员 `society_create_agent`、`society_send_message`、
  `society_list_agents`；产物 `society_submit_artifact`、`society_review_artifact`、
  `society_finalize_artifact`、`society_list_artifacts`。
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

## 产物规则（M2）

- **登记**：成员用 `society_submit_artifact` 登记产出，同一任务内同名即同一产物的不同版本。
  每个版本写清变更说明、内容位置与派生来源。提交者以调用会话为准，参数里伪造的提交者被忽略。
- **评审**：`society_review_artifact` 只评当前版本。approve → approved；request_changes → 退回
  draft 并留下意见。多人任务里不能批准自己提交的版本（可以对自己提意见）；单人任务允许自批。
- **定稿**：`society_finalize_artifact` 只有创建该任务的会话（root）能调，当前版本必须已通过
  评审；重复定稿原样返回。root 不是成员，不能提交产物。
- **final 之后再改**：加新版本，产物整体回到 draft，旧版本保留各自的历史状态；final 版本
  不能再审。
- **任务关闭后**：提交、评审、定稿都被拒绝，查看仍可用。
- **身份与权限在写队列里判定**：成员数、任务状态以写盘那一刻的记录为准。

给 root 会话的提示词要点（插件不自动注入，需写进 root 自己的提示词）：

1. 成员有产出时，让它用 `society_submit_artifact` 登记，并写清变更说明与派生来源。
2. 评审用 `society_review_artifact`，不要批准自己提交的版本。
3. 定稿用 `society_finalize_artifact`，只由 root 做；final 之后再改要重新走一遍评审。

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
tasks/<taskId>/artifacts/<taskId>-a<序号>.json  产物记录（含版本链与评审）
roles/<roleId>.md                   角色模板
agents-index.json                   成员索引（权威）
```

工具行依赖宿主的 `tools` 与本插件的 `agentSociety`；UI 行依赖 `webServer`、`connection`
与 `agentSociety`。宿主子代理服务 `subagents` 是机会式依赖：调用时现取，取不到时
`society_create_agent` / `society_send_message` 明确报 `HOST_UNAVAILABLE`。

## 目录结构

```
src/entry.ts                 根服务行
src/tools.ts                 工具行
src/ui.ts                    UI 行
src/society/types.ts         共享类型、存储接口、结构化错误
src/society/fs.ts            文件系统窄面、原子写、写队列
src/society/prompt.ts        公共段 / 个体段 / 续投行装配（纯函数）
src/society/task-ledger.ts   TaskLedger
src/society/role-doc.ts      角色文档的序列化与解析
src/society/role-store.ts    RoleStore
src/society/agent-registry.ts AgentRegistry
src/society/artifact-store.ts  ArtifactStore
src/society/session-lifecycle.ts SessionLifecycle
src/society/tools.ts         十二条工具的定义与执行
src/society/routes.ts        四条只读路由
tests/                       vitest 用例与内存文件系统、假宿主
dist/                        构建产物（入库）
```

## 已知边界

- 没有任务删除；关闭后的任务只读。
- M2 之前建的任务记录没有 `rootSessionId`，这些任务没人能定稿产物（提交、评审不受影响）。
- `contentPath` 与 `derivedFrom` 只做非空字符串校验，不读盘、不校验文件是否存在。
- 启动对账只补登记「有文件、没登记」的产物；「登记了、文件不在」只报告，不自动删登记。
- `society_close_task` 与 `society_create_agent` 之间仍有先后窗口（先检查任务未关闭、再起成员）。
- 没有角色修改（改角色 = 新建一个）。
- 手工改 `context-template.md` 不会自动 bump 上下文版本，需经 `writeContextTemplate` 写入。
- 路由不做路径守卫，路径安全靠任务 ID、角色 ID 与 childId 的格式校验。
- 启动失败（如宿主拒绝）时，宿主会在自己的会话目录里留下一个没有档案的孤儿子会话。宿主没有
  按会话 ID 清理会话的公开接口，插件不处理；序号不回退，重试会用新的 childId，不会撞上这个孤儿。
- 非 UUID 的 childId（`t<任务短前缀>-<roleId>-<n>`）已在真实宿主 0.3.0-rc.2 上验证可接受；
  带 `society_` 前缀的工具名尚未在真实宿主上复验。
