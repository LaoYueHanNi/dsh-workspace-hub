# DR: 统一任务派发与认领闭环（`task_dispatch` / `task_claim` 与部分失败返回）

Status: implemented

## Problem

Workspace Hub V2 落地后，人和 Agent 派发任务走了两条不对称的路径：

1. 人在工作台点击启动时调用 `task.dispatch`，会把任务标记为 `in_progress` 并写入 `ownerSessionId`；而统筹会话的 Prompt 指引 Agent 调用外部插件 `dsh-session-tools` 的 `session_create` / `session_send`，事件收编只会绑定会话记录，不会更新任务状态与负责会话，导致看板和需求详情看不到“谁在做”，且可能引发人机重复派发同一任务。
2. `TaskService.dispatchTasks` 此前不拦截未就绪、已完成或已被他人认领的任务，写入时也不携带 `expectedRevision` 防并发；批量派发中途任一项失败会整批抛错且不发送 `tasks.changed`，前面已创建的会话和状态变更既不回滚也不回报。
3. Host 派发时曾随 `session.changed` 广播伪造的 `runtime.active = true` 与用会话 ID 充当的标题，导致前端在宿主 `uiSession:sessionStatus` 结束后仍把会话卡在“运行中”。

## Decision

> [!NOTE]
> 本决策中的会话派发回程闭环机制已于 2027-01-02 由 [DR: 会话派发任务的波次回传与父会话闭环](../implemented/2027-01-02-task-dispatch-wave-callback.md) 补充扩展：`task_dispatch` 在携带 `callerSessionId` 且 `autoPrompt: true` 时记录批次派发元数据，子任务 `task_handoff` 在批次收齐、解锁下游任务或卡住时自动汇总回传给发起派发的父会话。

统一人类 UI 与 Agent 的任务认领与派发路径，并将 Agent 工具数从 7 个扩展到 9 个：

1. **统一核心原语（`src/host/services/task-service.ts`）**：
   - 抽出 `TaskService.claimTask({ requirementId, taskId, sessionId, expectedRevision, reassign, publishEvent })`，校验任务必须处于 `ready` 或允许改派，CAS 校验 `expectedRevision`，原子置为 `in_progress` 并设置 `ownerSessionId` 与 `sessionIds`，同时补齐会话记录的 `taskId`。
   - `TaskService.dispatchTasks` 逐项预检任务资格（`task-not-ready` / `task-already-claimed`）、使用进程内 per-task 并发锁 + `expectedRevision` CAS 抢占，单条失败收拢到 `failed: TaskDispatchFailure[]` 而继续处理其余任务；会话创建成功但 `promptSession` 失败时保留会话关联并回退任务状态；`finally` 中按需发一次 `tasks.changed`；事件 `session.changed` 不再伪造 `runtime`。
2. **新增两个 Agent 工具（`src/host/agent-tools.ts`）**：
   - `task_dispatch`：供统筹会话派发一个或多个就绪任务，返回 `{ dispatched, failed, warnings }`，支持 `autoPrompt`（默认 `true`）、`customPromptPrefix` 与 `reassign`。
   - `task_claim`：供任务会话、项目会话和子会话在动手前显式认领任务（自动推断 `requirementId` 和 `taskId`）；统筹会话本身不因认领任务被写入 `taskId`（详见 [DR: 独立 `task` 任务会话角色与存量派发记录迁移](../implemented/2027-01-02-task-session-role.md)）。
3. **同步 Prompt 约束（`src/host/prompt-hook.ts`）**：
   - 统筹会话改为优先使用 `task_dispatch` 派发任务，`session_create` / `session_send` 仅用于与任务无关的临时协作；
   - 任务会话、项目会话和子会话明确指引动手前先调用 `task_claim`。
4. **保留 `dsh-session-tools` 收编通道作为兜底**：不破坏与外部插件的零强依赖软联动。

## Alternatives considered

- **只新增 `task_dispatch`，将认领隐式并入 `task_upsert`（把状态改成 `in_progress` 时自动设置 `ownerSessionId`）** —— 虽少一个工具，但将写状态与认领归属耦合为隐式副作用，统筹会话修改他人任务状态时容易误把统筹会话自己写成负责会话，违背“显式优于隐式”的边界原则。
- **完全依赖 `dsh-session-tools` 事件携带 `taskId` 来更新任务状态** —— 需要外部插件强配合且无法在派发前做 CAS 版本校验、就绪校验与防并发，依然存在两条不对称路径。

## Consequences

- **所得**：人类 UI 与 Agent 共用同一套认领、派发、防并发与部分失败汇报机制；看板、需求详情与依赖图实时反映“谁在做”；彻底消除派发后状态灯卡死在“运行中”的问题。
- **代价**：Agent 工具从 7 个增加到 9 个，`task.dispatch` RPC 返回体新增 `failed` 数组，需要前端 `FanOutModal` 展示成功与失败明细。
