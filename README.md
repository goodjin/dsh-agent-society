# dsh-agent-society

DSH 插件：**任务 → 角色 → 成员会话** 的编排底座。宿主侧先跑通最小一圈：建任务、建角色、
按角色起成员会话、给成员续投消息、查清单。M1 只做宿主侧，不含界面。

## M1 范围

- **四个模块**（都在 `src/society/`）
  - `TaskLedger`：任务记录、任务工作区目录、任务上下文模板与公共段。
  - `RoleStore`：角色模板（带围栏的 `.md` 文件），建了就能用。
  - `AgentRegistry`：成员绑定登记，`agents-index.json` 为权威，另按任务分片。
  - `SessionLifecycle`：全插件唯一调用宿主子代理服务的地方。
- **八条工具**：`create_task`、`close_task`、`create_role`、`delete_role`、`list_roles`、
  `create_agent`、`send_message`、`list_agents`。
- **UIHost**：三条只读 JSON 路由 `/agent-society/tasks`、`/agent-society/roles`、
  `/agent-society/agents`（可带 `?taskId=`），供界面与排查用。
- **三行入口**：裸包名行发布根服务 `agentSociety`；`/tools` 行注册工具；`/ui` 行挂路由。

四条铁律（代码里各有对应注释与测试）：

1. **childId 预分配**：序号按「任务 + 角色」只增不退，顶层传给宿主。
2. **先写绑定再启动**：两处登记落盘成功才调用宿主启动会话。
3. **系统层零按会话注入**：角色职责只进 user prompt 的个体段，不碰系统提示词通道。
4. **失败只撤销本次预留行**：其余成员原样，序号不回退。

成员启动 prompt 固定两段：公共段在前（任务说明、协作规则、领域宪章、任务上下文模板，
同一任务成员逐字节一致），个体段在后（角色名、职责正文、本次交办）。
`send_message` 续投时在原文末尾自动附一行任务上下文与职责要点。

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
roles/<roleId>.md                   角色模板
agents-index.json                   成员索引（权威）
```

工具行依赖宿主的 `tools` 与本插件的 `agentSociety`；UI 行依赖 `webServer`、`connection`
与 `agentSociety`。宿主子代理服务 `subagents` 是机会式依赖：调用时现取，取不到时
`create_agent` / `send_message` 明确报 `HOST_UNAVAILABLE`。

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
src/society/session-lifecycle.ts SessionLifecycle
src/society/tools.ts         八条工具的定义与执行
src/society/routes.ts        三条只读路由
tests/                       vitest 用例与内存文件系统、假宿主
dist/                        构建产物（入库）
```

## 已知边界（M1 未做）

- 没有任务删除；关闭后的任务只读。
- 没有角色修改（改角色 = 新建一个）。
- 手工改 `context-template.md` 不会自动 bump 上下文版本，需经 `writeContextTemplate` 写入。
- 路由不做路径守卫，路径安全靠任务 ID、角色 ID 与 childId 的格式校验。
- 尚未在真实宿主上验收：`childId` 非 UUID 格式能否被宿主接受、工具名与其它插件是否冲突。
