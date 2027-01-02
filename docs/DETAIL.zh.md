# 项目面板（Workspace Hub）

面向 DeepSeek Harness（DSH 0.4）的多仓库需求管理插件：把一个产品的多个仓库放进同一个面板，按需求开工作区、拆任务、让多个 Agent 并行开发，并在看板、需求详情与 Chat 页面跟踪进度。

## 核心对象与工作流

插件围绕四层对象组织工作：

1. **面板（`ProductPanel`）**：对应一个产品，维护面板目录、登记的项目列表（不会自动建 DSH 工作区）、在讨论和统筹会话里使用的命名与立项约定，以及同时开发上限（默认 `3`，填 `0` 关闭提醒）。
2. **需求（`Requirement`）**：创建需求时新建一个包含需求目录与相关项目的 DSH 多目录工作区。阶段流转受迁移表约束（同时保留常用回退和跳级）：
   - `triage`（待整理）→ `shaping`、`in_progress`、`canceled`
   - `shaping`（方案中）→ `triage`、`in_progress`、`canceled`
   - `in_progress`（开发中）→ `shaping`、`in_review`、`canceled`
   - `in_review`（验收中）→ `in_progress`、`completed`、`canceled`
   - `completed`（已完成）→ `in_progress`（重新打开）
   - `canceled`（已取消）→ `triage`（重新激活）
   - 创建需求时允许初始阶段为 `triage` / `shaping` / `in_progress`，且 `projectIds` 可选。
3. **任务（`WorkTask`）**：存储在 `<需求目录>/.workspace-hub/tasks.jsonl`，采用 4 态模型（`pending` / `in_progress` / `done` / `canceled`）加可选 `blockedReason`（说明卡住原因），支持 `revision` 并发版本检查、`blockedBy` 依赖环检测、`writeScopes` 改动范围重叠提示、`acceptanceCriteria` 验收标准、`handoff` 完成说明，以及由会话 `task_dispatch` 派发时记录的可选 `dispatch` 波次元数据（`batchId`、`bySessionId`、`dispatchedAt`、`reportedRevision`）。读取旧版 6 态数据时会自动把 `in_review` 转为 `done`、`blocked` 转为 `pending` + `blockedReason`。
4. **会话（`ManagedSessionRecord`）**：每个会话最多归属 1 个面板讨论或 1 个需求，角色包括讨论（`discussion`）、统筹（`coordinator`）、项目（`project-focus`）、任务（`task`，无指定项目但绑定具体任务的执行会话）与子会话（`derived`）。由会话通过 `task_dispatch` 派发出的会话单独记录 `dispatchedBySessionId`（不写入 `parentSessionId`），保持「统筹会话」与任务/项目会话的左右分栏纯净。加载旧版 `sessions.json` 时会自动把带 `taskId` 的 `coordinator` 记录迁移为 `task`（或有 `projectId` 时为 `project-focus`）。

## 视图与交互

- **两级导航**：
  - 顶栏仅保留面板级视图：**看板**与**仓库占用**，以及**需要关注**汇总栏。
  - 点击需求卡片或侧栏“最近打开（最多 5 个）”进入**需求详情**，通过面包屑返回看板，内部按二级页签切换：**任务**、**依赖图**、**仓库状态**、**会话**、**需求文件**。
- **看板**：支持拖拽改阶段（非法目标列自动变暗拒绝放下）和卡片右上角 `…` 菜单改阶段；需求目录不可访问时显示红标；满足推进条件时显示建议提示。
- **需求详情**：
  - 轻量化 2 行头部，带合法目标阶段下拉、随情况变化的主按钮（拆任务 / 开始 N 个任务 / 进入验收）与 `…` 更多菜单。
  - 任务卡按状态展示操作：可开始任务支持单发或全选批量开始，并在卡片上直接标出改动范围重叠；进行中任务显示负责会话状态灯并一键跳转；已完成任务默认一行摘要可展开完整说明。
  - 归档全部会话时若勾选停止运行中会话，会先弹确认并标明将停止的会话数；归档成功通知直接提供 10 秒内有效的“撤销”按钮。
- **依赖图与仓库占用**：
  - 依赖图按拓扑分层展示任务先后顺序与负责会话状态灯，并支持预览需求目录里的 Mermaid 流程图和甘特图。
  - 仓库占用图展示面板内各需求与仓库的直接占用或 Worktree 隔离关系，标红多需求直接改同一仓库的冲突。
- **Chat 融合**：在 Chat 侧栏显示当前会话所属需求与任务验收进度，动态岛展示同需求其他运行中/等待处理的会话。

## 存储与防丢数据保护

全局索引分片存放在 `$DSH_HOME/workspace-hub/`：

```text
$DSH_HOME/workspace-hub/
├── registry.json        # 面板与需求索引
├── registry.json.bak
├── sessions.json        # 会话归属记录
├── sessions.json.bak
├── archives.json        # 可撤销的归档批次
└── archives.json.bak
```

每个需求目录包含：

```text
<需求目录>/.workspace-hub/
├── manifest.json        # 需求信息导出副本（仅用于导出与备份查阅，插件本身不读取）
└── tasks.jsonl          # 任务的唯一存储（按任务 ID 排序，适合纳入 Git）
```

任务读写保护规则：
- 仅 `ENOENT`（文件不存在）视为没有任务；任何其他读取或访问错误都会拒绝写入并返回 `requirement-dir-unavailable`，不会写入空缓存或覆盖原文件。
- 每次写入前检查文件 `mtime`/`size`，发现外部改动后自动重新读取。
- 读取遇到损坏行时，下一次写入前先把原文件备份为 `tasks.jsonl.corrupt-<时间戳>`。

## 通信协议（27 个 RPC Action + SSE）

- `POST /api/workspace-hub/rpc`：全部入参由 `@deepseek-ai/schemastery` 校验，非法字段返回 `400 bad-request` 及字段路径；所有接口的 `warnings` 均返回结构化 `HubWarning[]`（`{ code, params?, message }`），由前端按当前语言翻译，英文原文仅用于日志与工具返回。
- `GET /api/workspace-hub/events`：SSE 实时事件流，客户端启动时先完成首次 `state.get` 获取 `rev` 再带 `sinceRev` 建连，避免启动窗口漏事件。
- 实时运行态：当宿主注入 `uiSession:sessionStatus` 时，以其作为唯一运行态来源；仅在无该服务时降级参考 `state.get` 采样的 `runtime.active`。

## Agent 工具（9 个）与斜杠命令

所有工具均自动从当前会话推断 `panelId`、`requirementId` 与 `taskId`：

| 工具名 | 读写 | 说明 |
|---|---|---|
| `panel_overview` | 只读 | 查看面板、项目、活跃需求与仓库冲突；选定需求时返回精简计数、可开始和进行中任务（全量列表请调 `task_ready({ includeAll: true })`）。 |
| `requirement_create` | 写入 | 创建需求（初始阶段仅允许 `triage`/`shaping`/`in_progress`，`projectIds` 可选）。 |
| `requirement_update` | 写入 | 更新需求信息、阶段（按迁移表校验）、关联项目与 `planArtifacts`。 |
| `requirement_session_bind` | 写入 | 关联或取消关联会话，支持传 `null` 清除项目/任务标签。 |
| `task_upsert` | 写入 | 批量新增或更新任务（更新已有任务必须带 `expectedRevision`），支持 `blockedReason: null` 解除卡住，仅返回改动项与新解锁的可开始任务。 |
| `task_ready` | 只读 | 查询可开始、进行中、卡住/等依赖的任务及改动范围冲突；传 `includeAll: true` 返回全部任务。 |
| `task_dispatch` | 写入 | 统筹会话派发就绪任务：开新会话、认领任务、记录批次派发来源并发送说明，返回 `{ dispatched, failed, warnings }`。 |
| `task_claim` | 写入 | 任务会话、项目会话或子会话在动手前显式认领任务，将任务标记为进行中并绑定负责会话。 |
| `task_handoff` | 写入 | 提交任务完成说明（`done` 或 `blocked`）；非负责会话调用时必须带 `expectedRevision`。对会话派发的任务，在批次收齐、解锁新下游任务或卡住时自动排队汇总回传给发起派发的父会话（返回 `parentNotification`）。 |

斜杠命令（可选注册于 `ctx.commands`）：

```text
/hub                                    # 查看当前面板或需求概览、仓库冲突与可开始任务
/task                                   # 等同于 /task ready
/task ready [projectId]                 # 查看可开始、进行中和卡住的任务
/task done <taskId> [summary]           # 标记任务完成并列出新解锁的可开始任务
/task add <title>                       # 快速新增任务
```

## 伴生插件联动与排障

- **`@laoyuehanni/dsh-git-worktree`（`apiVersion: 1`）**：提供多仓库 Worktree 建树（失败自动 Saga 回滚）、仓库状态 Git 检查、清理 Worktree 并可选移除临时侧栏工作区；未安装时只展示目录和会话改动。
- **`@laoyuehanni/dsh-session-tools`**：保留事件与信封收编兜底，用于和任务无关的临时协作会话。
- **排障**：
  - `requirement-dir-unavailable`：需求目录不可访问，恢复目录后重试。
  - `requirement-invalid-transition`：目标阶段不在允许列表内，按提示中的可选阶段调整。
  - `task-revision-conflict`：任务刚被其他会话修改，重新读取最新 `revision`（弹窗会自动刷新最新值）后再保存。
  - `task-not-ready` / `task-already-claimed`：任务仍有未完成依赖，或已被其他会话认领（有意改派时传 `reassign: true`）。
