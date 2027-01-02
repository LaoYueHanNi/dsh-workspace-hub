# DR: 会话派发任务的波次回传与父会话闭环（Dispatch Wave Callback）

Status: implemented

## Problem

在 [DR: 统一任务派发与认领闭环](../implemented/2027-01-01-unified-task-dispatch.md) 落地后，统筹会话能够通过 `task_dispatch` 创建并启动一个或多个并行任务会话，但协作链路在回程方向依然断开：

1. **父会话对子任务完成/卡住完全失明**：子任务会话执行结束后调用 `task_handoff` 只会更新 `<reqDir>/.workspace-hub/tasks.jsonl` 并通过 SSE 刷新前端 UI，发起派发的父会话收不到任何回报，必须靠用户手动切回统筹会话催促推进。
2. **必须区分人机派发边界**：用户在工作台 UI 手动创建、派发或关联的任务会话预期由人在界面跟进，不应自动向统筹会话发消息打扰。
3. **不能破坏既有会话分栏结构**：`SessionSection` 依赖 `ManagedSessionRecord.parentSessionId` 构建父子缩进树，若为了记录派发关系而把父会话写入 `parentSessionId`，会把被派发的 `task` / `project-focus` 会话折叠塞进左侧「统筹会话」栏，破坏左侧纯净的统筹会话视图。
4. **并行波次下的防抖与并发一致性**：一次 `task_dispatch` 常同时派发多个并行任务，逐条推送会频繁打断父会话且浪费上下文；同批多个子任务近乎同时调用 `task_handoff` 时还必须防止竞态导致的双发或漏报。

## Decision

建立「谁派发，向谁闭环」的波次智能回传机制，将派发批次元数据落盘于 `WorkTask`，并在 `TaskService.handoffTask` 的串行事务内原子判定触发时机与去重水位：

1. **数据结构与持久化（`src/shared/types.ts`、`src/host/storage/task-store.ts`、`src/host/storage/registry-store.ts`）**：
   - `WorkTask` 新增可选字段 `dispatch?: WorkTaskDispatchMeta`（`{ batchId, bySessionId, dispatchedAt, reportedRevision? }`），随 `<reqDir>/.workspace-hub/tasks.jsonl` 持久化并在 `TaskStore` 读取、克隆与序列化中完整保留（畸形数据在读取时自动清洗）。
   - `ManagedSessionRecord` 新增可选字段 `dispatchedBySessionId?: string` 用于记录发起 `task_dispatch` 的父会话 ID，**严禁**写入 `parentSessionId`，确保左侧「统筹会话」与右侧任务/项目会话分栏保持原样。
   - `HubRpcResultMap['task.handoff']` 新增可选返回字段 `parentNotification?: { sessionId, status: 'sent' | 'deferred' | 'skipped' | 'failed', reason? }`。
2. **派发来源入账、清理与回滚（`src/host/agent-tools.ts`、`src/host/services/task-service.ts`）**：
   - 仅 Agent 工具 `task_dispatch` 将 `inferred.callerSessionId` 作为可选 `options.callerSessionId` 透传给 `TaskService.dispatchTasks`；前端 RPC `task.dispatch` 不传 `callerSessionId`，因此 UI 派发不会产生任何父会话回传。
   - 仅当 `callerSessionId` 存在且 `autoPrompt === true` 时生成单批 `batchId`（`batch_<8位UUID>`），在 `claimTask` 落盘时写入 `task.dispatch`，并在新建会话记录上写入 `dispatchedBySessionId`。
   - UI 派发/改派（无 `callerSessionId`）或 `upsertTasks` 将已结束任务（`done` / `canceled`）重开为 `pending` 时清除旧 `task.dispatch`；有 `callerSessionId` 的改派覆写为新批次；`promptSession` 失败回滚任务状态时同步还原原有 `task.dispatch`。
3. **串行事务内波次智能汇总判定（`TaskService.handoffTask`）**：
   - 在 `TaskStore.mutateTasks` 的需求级串行队列内完成全部状态读写与回传判定，天然杜绝同批并发 `task_handoff` 的双发或漏报：
     - 无 `task.dispatch` → 不通知；
     - `callerSessionId === task.dispatch.bySessionId` → 跳过防自环（`status: 'skipped'`）；
     - 扫描同需求内相同 `batchId` 与 `bySessionId` 的任务，收集未汇报的已完成/卡住项（`reportedRevision !== task.revision`）与仍在进行的任务（`pending` 或未卡住的 `in_progress`）；
     - 满足以下任一拐点条件即触发汇报，否则暂缓（`status: 'deferred'`）：
       1. 本次 `status === 'blocked'`（卡住立即报）；
       2. 本次解锁了新下游任务（`newlyReadyTasks.length > 0`）；
       3. 同批已无仍在进行的任务（整批收齐立即报）。
   - 触发前同步校验 `dsh.isPromptDispatchAvailable()`、父会话仍在 `registry` 且未被归档（`dsh.workspaceRegistry.archivedSessionIds`）；任一不满足则跳过（`status: 'skipped'`）且不改写 `reportedRevision`。
   - 确认投递时在事务内预先为本次待汇报任务写入 `dispatch.reportedRevision = task.revision`（不递增任务 `revision`），防止中途解锁提前汇报后在整批收齐时重复粘贴旧摘要。
4. **事务外投递、消息隔离与 Prompt 同步（`src/host/services/task-service.ts`、`src/host/prompt-hook.ts`）**：
   - 在 `mutateTasks` 事务外以 `mode: 'queue'` 调用 `dsh.promptSession` 排队投递，不打断父会话当前 turn；投递抛错仅记录 warning 并返回 `status: 'failed'`，绝不导致已落盘的 `task_handoff` 失败或回滚。
   - 回传消息固定以 `[Workspace Hub · 派发任务进度回报]` 开头（禁止使用 `[来自会话「...」(...)]` 以免误触发 `SessionBridge` 的 `SESSION_TOOLS_ENVELOPE_RE`），包含需求标题/ID、触发原因、总任务进度、本次回报明细（ID、标题、状态、`summary`/`blockedReason`、`verification`、`artifacts`）、同批仍在进行的任务、新解锁的下游任务以及下一步行动指引。
   - `buildRequirementCoordinatorPromptText` 补充简洁说明，告知统筹会话通过 `task_dispatch` 派发的任务会在批次收齐、解锁下游任务或卡住时自动回传进展。

## Alternatives considered

- **复用 `ManagedSessionRecord.parentSessionId` 记录派发父会话** —— `buildSessionTree` 会把带 `parentSessionId` 的会话缩进挂载到父节点下，导致被统筹会话派发的 `task` / `project-focus` 会话从右侧栏消失并挤进左侧「统筹会话」栏，破坏分栏语义；独立增加 `dispatchedBySessionId` 使会话树展示与派发回传解耦。
- **子任务每次 `task_handoff` 立即单条回传（不按波次聚合）** —— 统筹会话批量派发多个并行任务时，逐条投递会反复唤醒父会话、切碎上下文并诱发过早介入；按 `batchId` 在整批收齐、解锁下游或卡住三个决策拐点汇总回报，并结合 `reportedRevision` 去重，兼顾及时性与上下文整洁。
- **让工作台 UI 派发的任务也回传给需求统筹会话** —— 人类在 UI 主动操作派发时，控制权在人而非统筹会话，自动给统筹会话发消息既突兀又可能触发非预期改动；严格遵循「谁派发，向谁闭环」边界最可控。
- **复用 `dsh-session-tools` 信封头 `[来自会话「...」(...)]`** —— 会命中 `SessionBridge` 的 `SESSION_TOOLS_ENVELOPE_RE` 兜底收编逻辑，造成无关血缘改写；专属 `[Workspace Hub · 派发任务进度回报]` 标题天然无冲突。
- **由 Host 在波次完成后全自动拉起下一波 `newlyReadyTasks`** —— 延续 V2 架构约束，跨仓研发中上游交付可能存在需审视的方案分歧或验证瑕疵；Host 仅负责把波次结果可靠闭环回传给统筹会话，把下一波派发或停下汇报用户的决策权留在统筹会话与人手中。

## Consequences

- **换来**：统筹会话通过 `task_dispatch` 派发的单任务与并行波次任务在完成、解锁下游或卡住时自动形成闭环，多 Agent 协作无需人工反复切会话催促；UI 派发零打扰，会话左右分栏保持纯净；并发 `task_handoff` 天然无双发/漏报，父会话异常时优雅降级不损主流程。
- **代价**：`WorkTask` 与 `ManagedSessionRecord` 分别新增可选持久化字段（`dispatch` 与 `dispatchedBySessionId`），`TaskService` 在改派、重开与回滚路径需维护 `dispatch` 生命周期一致性；若父会话在 `mutateTasks` 写入 `reportedRevision` 之后恰好因宿主瞬时故障导致 `promptSession` 抛错，该次推送不会自动重试（仅返回 `failed` 并记录 warning），统筹会话仍可通过 `task_ready` 查看最新任务状态。

## Related

- [DR: 统一任务派发与认领闭环](../implemented/2027-01-01-unified-task-dispatch.md)
- [DR: 独立 `task` 任务会话角色与存量派发记录迁移](../implemented/2027-01-02-task-session-role.md)
- [DR: Workspace Hub V2 架构重构](../implemented/2026-12-31-workspace-hub-v2-architecture.md)
