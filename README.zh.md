<p align="center">
  <img src="./icon.svg" width="72" height="72" alt="项目面板" />
</p>

<h1 align="center">@laoyuehanni/dsh-workspace-hub</h1>

<p align="center">
  把一个产品的多个仓库放进同一个面板：按需求开工作区、拆任务、让多个 Agent 并行开发，并跟踪进度。
</p>

<p align="center">
  <a href="./README.md">English</a> · <a href="./docs/DETAIL.zh.md">使用与开发手册</a> · <a href="./docs/SPEC-V2.md">V2 规格书</a> · <a href="./CHANGELOG.md">更新日志</a>
</p>

## 解决什么问题

面向同时维护多个仓库的 DeepSeek Harness（DSH 0.4）开发者。你可以在面板里登记产品涉及的本地仓库（不会自动往 DSH 侧栏建工作区），只在创建具体需求时生成一个包含需求目录和相关仓库的多目录工作区，用任务列表协调多个 Agent 并行开发，并在看板、需求详情与 Chat 页面间同步查看进展。

## 主要功能

- **两级工作台与看板**：顶栏放面板级视图（看板、仓库占用）；点击需求卡片进入需求详情（任务、依赖图、仓库状态、会话、需求文件）。看板支持拖拽和卡片菜单改阶段、同时开发上限提醒（默认 `3`），以及仓库冲突标记。
- **强约束需求阶段**：支持待整理（`triage`）、方案中（`shaping`）、开发中（`in_progress`）、验收中（`in_review`）、已完成（`completed`）和已取消（`canceled`），按迁移表校验合法目标并给出建议提示。
- **目录共存的任务存储与防丢保护**：任务存储在 `<需求目录>/.workspace-hub/tasks.jsonl`（4 态：`pending` / `in_progress` / `done` / `canceled`，外加 `blockedReason`）；目录暂时不可访问时拒绝覆盖写入，发现外部修改会自动重新读取，坏行覆盖前会先备份原文件。`<需求目录>/.workspace-hub/manifest.json` 仅作为导出副本。
- **统一的任务派发、认领与波次回传**：人与 Agent 共用同一套派发和认领逻辑，自动校验任务是否可开始、防止并发覆盖并支持部分失败明细回报；通过会话 `task_dispatch` 派发的任务在批次收齐、解锁新下游任务或卡住时，会自动汇总进展回传给发起派发的父会话（工作台 UI 手动派发不打扰统筹会话）。
- **9 个 Agent 工具与 5 类会话指引**：提供 `panel_overview`、`requirement_create`、`requirement_update`、`requirement_session_bind`、`task_upsert`、`task_ready`、`task_dispatch`、`task_claim`、`task_handoff`，并为讨论、统筹、项目、任务、子会话注入对应指引和命名约定。
- **实时同步与 DSH 扩展联动**：支持 SSE 实时更新、顶栏「需要关注」（读取宿主 `uiSession:sessionStatus`）、Chat 侧栏需求卡片、动态岛并行会话提醒，以及 `/hub` 与 `/task` 命令；与 `@laoyuehanni/dsh-git-worktree` 和 `@laoyuehanni/dsh-session-tools` 软联动，未安装时自动降级。
- **保守的生命周期**：需求完成或取消不会删除本地目录、DSH 工作区或 Worktree；开启 Worktree 失败会自动回滚已新建的目录；归档会话支持 10 秒内撤销。

## 架构速览

| 组成部分 | 路径 / 接口 |
|---|---|
| 全局数据分片 | `$DSH_HOME/workspace-hub/{registry,sessions,archives}.json`（含 `.bak`） |
| 需求目录数据 | `<需求目录>/.workspace-hub/tasks.jsonl`（任务唯一存储）与 `manifest.json`（导出副本） |
| RPC 接口 | `POST /api/workspace-hub/rpc`（27 个 Schemastery 校验 Action，返回结构化错误与 `HubWarning[]`） |
| 实时事件流 | `GET /api/workspace-hub/events`（SSE，单调 `rev` 与断线补发） |
| 工作台视图 | 看板（`KanbanBoardView`）、仓库占用（`TopologyView`）、需求详情（`RequirementCockpit` 含依赖图/仓库状态/会话/需求文件） |
| 斜杠命令 | `/hub`、`/task [ready \| done <id> [summary] \| add <title>]` |
| Agent 工具（9 个） | `panel_overview`、`requirement_create`、`requirement_update`、`requirement_session_bind`、`task_upsert`、`task_ready`、`task_dispatch`、`task_claim`、`task_handoff` |

## 安装

需要 DeepSeek Harness `^0.4.0-rc.1` 和 Node `>= 22.19`。

```sh
dsh plugin --profile web add @laoyuehanni/dsh-workspace-hub
```

本地源码调试：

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

基于 [MIT License](./LICENSE) 开源。
