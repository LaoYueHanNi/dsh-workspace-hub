# 项目面板（Workspace Hub）

面向 DeepSeek Harness（dsh）0.4 的多仓库 AI 需求看板与多 Agent 交付指挥中枢。零入侵管理几十个分散的本地仓库，按需求懒建 DSH 0.4 多目录工作区，以目录共存的任务 DAG 协调并行 Agent，在工作台与 Chat 对话页之间打通全链路交付追踪，且保持零运行时第三方依赖。

## 产品模型与工作流

Workspace Hub V2 采用四层领域模型：

1. **产品面板（`ProductPanel`）**：维护面板根目录、预注册本地项目池（零入侵，不创建 DSH 工作区）、仅运行时注入的 `namingRule`，以及 `in_progress` 列 WIP 软上限（默认 `3`，设为 `0` 关闭提醒）。
2. **需求（`Requirement`）**：创建需求时懒建 1 个 DSH 0.4 多目录工作区（`resources[0]` 为需求公共产物目录 `dirPath`，`resources[1..M]` 为关联子项目或隔离 Git Worktree 挂载路径）。采用固定 5+1 语义状态机：
   - `triage` / `shaping` → **待塑形（Shaping）**列：明确范围、验收标准、子项目与初始任务 DAG；
   - `in_progress` → **实施中（In Progress）**列：并行推进多仓任务，受面板 `wipLimit` 软预警监控；
   - `in_review` → **待验收（In Review）**列：跨仓联调、Diff 检视与测试验证；
   - `completed` → **已完结（Completed）**列：默认折叠，保守保留工作区、会话与工作树；
   - `canceled` → **已取消（Canceled）**：筛选可见，同样遵守保守生命周期策略。
3. **工作任务 DAG（`WorkTask`）**：落盘于 `<reqDir>/.workspace-hub/tasks.jsonl`，具备短编号（`T-1`、`T-2` 等）、单调递增 `revision` CAS 乐观锁、`blockedBy` DFS 有向无环图强校验、`writeScopes` 路径前缀重叠软预警、`acceptanceCriteria` 验收条款，以及结构化 `handoff` 交付回执（`summary`、`verification`、`artifacts`）。
4. **托管会话（`ManagedSessionRecord`）**：任意 `sessionId` 最多归属 1 个面板讨论区或 1 个需求，角色包括 `discussion`、`coordinator`、`project-focus`、`derived`。

### 端到端交付流程

1. **讨论立项**：进入面板讨论区会话收敛目标与边界，调用 `panel_overview` 查重后通过 `requirement_create` 创建需求（可同步传入 `initialTasks` 建图）。
2. **看板流转**：在面板级看板中拖拽卡片跨列变更状态，关注列头 WIP 软预警以及多需求直挂同一主仓时的红色碰撞标记。
3. **驾驶舱执行**：
   - **单任务派发**：默认「打开聚焦会话」（自动复用空草稿），或一键「带任务指令启动」——自动标记任务为 `in_progress`、绑定 `ownerSessionId` 并投递结构化任务指令。
   - **批量 Fan-Out**：勾选多个 `ready` 任务一次发起波次派发；弹窗会先预检 `writeScopes` 是否重叠再为各任务创建隔离会话。任务完成后绝不自动拉起下一波，新解锁的 `ready` 任务经 SSE 实时高亮供人工或统筹会话决策。
4. **跨仓验收与安全清理**：在跨仓交付就绪矩阵中核对各仓分支、未提交数、Ahead 数、冲突态与 DSH `workspaceChanges` 汇总；通过只读抽屉预览公共产物或跳转 Chat 右侧栏；批量归档会话支持一键撤销并还原原置顶状态。

## 工作台视图与 DSH 0.4 融合

- **四大核心视图**：
  - `KanbanBoardView`：面板总览看板，支持 5+1 状态流转、拖拽、WIP 软预警、跨需求主仓碰撞提示与子项目/标签/关键字筛选。
  - `RequirementCockpit`：顶部阶段流转条、任务看板与 `handoff` 回执、跨仓交付就绪矩阵、统筹与子会话血缘树（带实时 `SessionStatusDot`）以及公共产物只读抽屉。
  - `TopologyView`：双模 SVG 拓扑图——切换需求四层拓扑（`需求 → 子项目 → 任务 → 会话`）与面板共享仓库冲突图。
  - `PlanDiagramView`：默认根据 `WorkTask` DAG 实时渲染活体 SVG 流程图（点击节点直接定位任务或对应会话），并保留零大包原生 SVG 渲染器预览静态 Mermaid `flowchart` 与 `gantt` 文档（超纲语法自动回退源码视图）。
- **六个独立弹窗**：`PanelSettingsModal`、`CreateRequirementModal`、`TaskEditModal`、`FanOutModal`、`BindSessionModal`、`WorktreeModal`。
- **顶栏 `AttentionBar`**：可选消费 `uiSession:sessionStatus`，聚合展示 `pendingInteraction`（等待审批/提问）、`completionFailed`、`repoCollisions`、`running` 与 `completionUnread` 会话，点击直达对应会话。
- **Chat 对话页融合**：在 `conversation.session.panel.section` 注册 `ChatRequirementCard`（`id: 'workspace-hub'`，非托管会话自动隐藏），并通过 `sessionPanelActivities` 动态岛上报同需求并行子会话活跃态。
- **零报错平滑降级**：所有非核心扩展点（`uiSession:sessionStatus`、`sessionPanelActivities`、`conversation.session.panel.section`、`workspaceChanges`、`commands`、`sandboxPolicy`）均采用 Cordis 可选注入，缺失时静默降级。

## 双层混合存储布局

全局注册表与索引分片存放在 `$DSH_HOME/workspace-hub/`：

```text
$DSH_HOME/workspace-hub/
├── registry.json        # version: 2 — panels[] 与 requirementIndex[]
├── registry.json.bak
├── sessions.json        # version: 2 — 单归属会话索引
├── sessions.json.bak
├── archives.json        # version: 2 — 可撤销归档批次（含原置顶态）
└── archives.json.bak
```

每个分片通过 `FileShardStore` 统一写入：串行 Promise 写锁 + `.tmp` → `fsync` → `.bak` → `rename`，主文件损坏时自动回退 `.bak`。

需求级可移植真相源与需求目录共存：

```text
<reqDir>/.workspace-hub/
├── manifest.json        # 需求元信息副本
└── tasks.jsonl          # WorkTask DAG 唯一真相源（Git 友好，便于备份与跨机迁移）
```

若某个需求目录临时被移动或不可访问，全局看板仍可从 `registry.json` 正常渲染卡片并标注“目录不可用”，不会阻塞 Hub 启动。

### 受控 `AGENTS.md` 同步

插件仅改写 `<!-- dsh-workspace-hub:begin -->` 与 `<!-- dsh-workspace-hub:end -->` 锚点之间的内容，完整保留外部手写内容。受控区块只写入稳定的拓扑、挂载路径与协作指引，绝不写入易变的需求状态、任务进度或 `namingRule`；动态内容一律通过 `ctx.systemPrompt.context`（`interpolate: false`）注入。

## 通信协议（27 个 RPC Action + SSE）

所有端点挂载于 `ctx.connection.fetch.register`（兼容 Web HTTP 与 Electron IPC，宿主强制校验 owner 权限）。

- **`POST /api/workspace-hub/rpc`**：全部 27 个 Action 均经过 `@deepseek-ai/schemastery` 运行时校验，返回结构化 `HubDomainError`：
  - 状态与健康（3）：`state.get`、`requirement.inspectHealth`、`requirement.inspectChanges`
  - 面板（4）：`panel.create`、`panel.update`、`panel.delete`、`panel.discussionSession`
  - 需求（4）：`requirement.create`、`requirement.update`、`requirement.delete`、`requirement.rebuildWorkspace`
  - 任务 DAG（5）：`task.list`、`task.upsert`、`task.delete`、`task.handoff`、`task.dispatch`
  - 会话（4）：`session.create`、`session.bind`（支持 `projectId: null` / `taskId: null`）、`session.archive`、`session.unarchive`
  - 工作树（3）：`worktree.inspect`、`worktree.enable`、`worktree.clean`（支持 `deleteManagedFocusWorkspaces`）
  - 产物与宿主（4）：`artifacts.list`、`artifacts.read`、`artifacts.create`、`host.directories`
- **`GET /api/workspace-hub/events`**：SSE 增量事件流，携带单调递增 `rev`、定时心跳保活，并支持通过 `Last-Event-ID` 或 `?since=<rev>` 从内存环形缓冲断线恢复（超出窗口时推送 `snapshot.reset`）。

## Agent 工具（7 个）与动态上下文（4 角色）

7 个工具均为 `host: 'independent'`，省略参数时自动根据 `exec.agent?.session?.id` 推断 `panelId`、`requirementId` 与 `taskId`：

| 工具名 | 读写 | 职责说明 |
|---|---|---|
| `panel_overview` | 只读 | 查看面板、项目池、5+1 状态需求、任务计数、跨需求主仓碰撞警告，以及单需求详情（会话树、DAG 摘要与公共产物）。 |
| `requirement_create` | 写入 | 创建需求（默认 `shaping`），支持优先级、标签、关联项目、工作树选项以及可选 `initialTasks` 同步建图。 |
| `requirement_update` | 写入 | 更新需求标题、描述、5+1 状态、优先级、标签、增删关联项目与静态 `planArtifacts`。 |
| `requirement_session_bind` | 写入 | 绑定/解绑会话并强制单归属唯一性，支持显式传 `projectId: null` / `taskId: null` 清空标签。 |
| `task_upsert` | 写入 | 批量创建或按 `expectedRevision` 更新 `WorkTask`，内置 DFS 环校验并返回计算后的 `ready` 与 `writeScopeWarnings`。 |
| `task_ready` | 只读 | 查询当前需求（可按 `projectId` 过滤）的就绪、进行中与阻塞任务及写作用域冲突提示。 |
| `task_handoff` | 写入 | 将任务标记为 `done` / `in_review` / `blocked`，记录结构化 `handoff` 回执并返回本次最新解锁的下游 Ready 任务。 |

动态上下文通过 `ctx.systemPrompt.context` 注入 4 类角色：
- **`panel-discussion`**：立项塑形主线与面板 `namingRule`；
- **`coordinator`**：需求统筹主线、紧凑任务 DAG 计数（Ready / InProgress / Blocked）与面板 `namingRule`；
- **`project-focus`**：单项目边界、挂载路径及绑定任务契约（标题、描述、验收条款、`writeScopes`）；
- **`derived`**：轻量派生任务契约头，让子会话明确范围并知道通过 `task_handoff` 回写结果。

## 斜杠命令

通过 `ctx.commands` 可选注册，零模型耗时直接执行：

```text
/hub                                    # 查看当前会话所属面板或需求概览、主仓碰撞告警与 Ready 任务
/task                                   # 等同于 /task ready
/task ready [projectId]                 # 查看 Ready、进行中与阻塞任务（可选按项目过滤）
/task done <taskId> [summary]           # 标记任务完成并返回新解锁的下游 Ready 任务
/task add <title>                       # 快速向当前需求新增一条任务
```

## Worktree 与三件套软联动指南

Workspace Hub 保持零运行时第三方依赖，并按需软联动两个伴生插件：

- **`@laoyuehanni/dsh-git-worktree`（`gitWorktreeService`，`apiVersion: 1`）**：
  - 支持一键为需求下多个 Git 子项目创建隔离工作树，并内置 **Saga 失败回滚补偿**（若第 *k* 个仓库建树失败，将逆序清理前序新建的临时工作树）。
  - 自动为 linked worktree 注册 `<repo>/.git`（`commondir`）沙箱可写根。
  - 为跨仓交付就绪矩阵提供只读 Git 检查（分支、dirty 数、ahead 数、冲突与进行中操作）。
  - 清理工作树弹窗支持勾选一并注销由 Hub 懒建的临时聚焦工作区，仅移除侧栏分组并保留全部会话日志。
- **`@laoyuehanni/dsh-session-tools`**：
  - 监听 `session-tools/session-created` 与 `session-tools/message-sent` 事件（含信封正则旁路兜底），自动将派生子会话收编进需求会话血缘树。

## 排障要点

- **缺少可选插件或宿主服务**：未安装 `@laoyuehanni/dsh-git-worktree` 或宿主未提供 `uiSession:sessionStatus`、`sessionPanelActivities`、`ctx.commands` 时不会报错，会自动降级为目录健康检查、基础运行态指示和工作台内操作。
- **需求目录不可用**：检查 `<reqDir>` 是否被移动或删除；全局看板仍会从 `registry.json` 展示该需求卡片并给出状态警示。
- **任务版本冲突（`task-revision-conflict`）**：先调用 `task_ready` 或刷新驾驶舱获取最新 `revision`，再重试 `task_upsert` 或 `task_handoff`。
- **任务依赖成环（`task-cycle-detected`）**：移除 `blockedBy` 中的循环引用后重试。
- **跨需求同主仓碰撞**：为冲突的 `in_progress` / `in_review` 需求之一开启 Worktree 隔离，避免多个 Agent 并发修改同一工作目录。
- **旧版 V1 `store.json`**：V2 使用 `version: 2` 分片存储（`registry.json`、`sessions.json`、`archives.json`）与 `<reqDir>/.workspace-hub/tasks.jsonl`，不提供从 V1 `store.json` 的自动迁移。
- **RPC 参数校验失败**：全部 27 个 RPC Action 均经 Schemastery 校验，非法入参返回 HTTP `400` 及字段级错误详情。
