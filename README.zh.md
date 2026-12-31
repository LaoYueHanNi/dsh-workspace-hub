<p align="center">
  <img src="./icon.svg" width="72" height="72" alt="项目面板" />
</p>

<h1 align="center">@laoyuehanni/dsh-workspace-hub</h1>

<p align="center">
  面向 DeepSeek Harness（dsh）0.4 的多仓库 AI 需求看板与多 Agent 交付指挥中枢。
</p>

<p align="center">
  <a href="./README.md">English</a> · <a href="./docs/DETAIL.zh.md">详细手册</a> · <a href="./docs/SPEC-V2.md">V2 架构规格书</a> · <a href="./CHANGELOG.md">更新日志</a>
</p>

## 概览

Workspace Hub V2 将多项目管理升级为四层领域模型：`ProductPanel → Requirement → WorkTask DAG → ManagedSession`。在零工作区入侵的前提下预注册几十个本地仓库，按需求懒建 DSH 0.4 多目录工作区，以目录共存的任务 DAG 协调并行 Agent，在工作台与 Chat 对话页之间实现全链路交付追踪，且保持零运行时第三方依赖。

## 核心能力

- **固定 5+1 需求状态机与面板级看板**：需求在 `triage`、`shaping`、`in_progress`、`in_review`、`completed`、`canceled` 间流转，支持看板拖拽流转、WIP 软上限预警（默认 `3`）以及跨需求同主仓碰撞红标提示。
- **需求驾驶舱与可移植任务 DAG**：需求元信息与任务图共存于 `<reqDir>/.workspace-hub/{manifest.json,tasks.jsonl}`，内置 `revision` CAS 乐观锁、DFS 环校验、`writeScopes` 写作用域重叠预警、结构化 `handoff` 交付回执、单任务与批量 Fan-Out 派发、跨仓交付就绪矩阵、统筹与子会话血缘树，以及公共产物只读预览抽屉。
- **双模 SVG 拓扑图与活体任务 DAG / 静态 Mermaid 视图**：支持切换需求四层拓扑图与面板级共享仓库冲突图；默认渲染与任务/会话直连的活体任务 DAG 流程图，同时保留零大包原生 SVG 渲染器以预览静态 Mermaid `flowchart` 与 `gantt` 文档。
- **DSH 0.4 全链路原生融合与平滑降级**：以可选注入接入顶栏 `AttentionBar`（消费 `uiSession:sessionStatus`）、Chat 右侧 `ui-session-panel` 需求侧翼卡（`ChatRequirementCard`）、`sessionPanelActivities` 动态岛、`/hub` 与 `/task` 斜杠命令（`ctx.commands`），以及基于 SSE 的增量实时推送（`GET /api/workspace-hub/events`）与 27 个 Schemastery 强校验 RPC Action（`POST /api/workspace-hub/rpc`）；缺失可选宿主服务时零报错降级。
- **保守生命周期与安全治理**：多仓开启 Worktree 具备 Saga 失败回滚补偿；清理 Worktree 时支持可选注销临时聚焦工作区并保留全部会话日志；批量归档自动跳过运行中会话，支持一键撤销并还原原置顶状态。
- **7 个 Agent 工具与 4 角色动态上下文**：提供 `panel_overview`、`requirement_create`、`requirement_update`、`requirement_session_bind`、`task_upsert`、`task_ready`、`task_handoff`，并为 `discussion`、`coordinator`、`project-focus` 与 `derived` 四类角色动态注入 `systemPrompt.context` 契约。
- **双层混合存储与三件套软联动**：全局索引分片存 `$DSH_HOME/workspace-hub/{registry,sessions,archives}.json`（原子写 + `.bak` 回退），需求任务图存 `<reqDir>/.workspace-hub/{manifest.json,tasks.jsonl}`；零强依赖软联动 `@laoyuehanni/dsh-session-tools` 与 `@laoyuehanni/dsh-git-worktree`。

## 架构速览

| 维度 | 路径 / 契约 |
|---|---|
| 全局存储分片 | `$DSH_HOME/workspace-hub/{registry,sessions,archives}.json`（带 `.bak` 备份） |
| 需求可移植目录 | `<reqDir>/.workspace-hub/{manifest.json,tasks.jsonl}` |
| RPC 通信通道 | `POST /api/workspace-hub/rpc`（27 个 Schemastery 强校验 Action） |
| 实时事件流 | `GET /api/workspace-hub/events`（SSE，单调 `rev` 与环形缓冲恢复） |
| 工作台四大视图 | `KanbanBoardView`、`RequirementCockpit`、`TopologyView`、`PlanDiagramView` |
| 六个弹窗 | 面板设置、创建需求、任务编辑、批量 Fan-Out、绑定会话、工作树管理 |
| 斜杠命令 | `/hub`、`/task [ready \| done <id> [summary] \| add <title>]` |
| Agent 工具 | `panel_overview`、`requirement_create`、`requirement_update`、`requirement_session_bind`、`task_upsert`、`task_ready`、`task_handoff` |

## 安装

要求 DeepSeek Harness `^0.4.0-rc.1` 与 Node `>= 22.19`。

```sh
dsh plugin --profile web add @laoyuehanni/dsh-workspace-hub
```

本地源码联动调试：

```sh
pnpm install
pnpm run build:all
dsh plugin --profile web add link:/path/to/dsh-workspace-hub
```

## 本地验证

```sh
pnpm run typecheck && pnpm run check:decisions && pnpm run build:all && pnpm test
```

## 许可证

本项目基于 [MIT License](./LICENSE) 开源。
