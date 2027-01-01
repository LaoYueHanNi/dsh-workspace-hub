# DR: 任务状态精简为四态并支持 `blockedReason` 与已有取消依赖宽容校验

Status: implemented

## Problem

Workspace Hub V2 最初为 `WorkTask` 定义了 6 个状态（`pending / in_progress / in_review / done / blocked / canceled`），在真实使用中暴露出三类模型问题：

1. **命名与语义撞车**：任务的 `in_review` 与需求的 `in_review` 同名，用户与 Agent 容易混淆“任务待确认”和“需求验收中”。
2. **`blocked` 语义分裂且缺少解锁路径**：任务卡住既有 `blockedBy` 前置依赖未完成（推导态），又有 `task_handoff` 手动标记的 `blocked`（存储态），手动标记为 `blocked` 后缺少显式解除路径。
3. **取消被依赖任务被整个集合校验误杀**：`validateTaskDag` 对全量任务一刀切拒绝任何指向 `canceled` 任务的依赖边，导致一旦某任务被下游依赖就无法取消；若文件中已存在此类边，整个需求下的所有任务都无法继续修改。

## Decision

精简 `WorkTask` 存储模型并收窄 DAG 校验范围（`src/shared/types.ts`、`src/shared/dag.ts`、`src/host/storage/task-store.ts`、`src/host/services/task-service.ts`、`src/host/agent-tools.ts`）：

1. **四态存储模型 + 可选 `blockedReason`**：
   - `WorkTaskStatus` 精简为 `'pending' | 'in_progress' | 'done' | 'canceled'`；
   - 新增可选字段 `blockedReason?: string` 描述“卡住了”的具体原因，任务可保持 `in_progress`（或迁移自旧 `blocked` 时为 `pending`）；`task_upsert` 支持传 `blockedReason: null` 清除原因以解除阻塞；
   - `task_handoff` 的 `status` 收敛为 `'done' | 'blocked'`：选 `done` 置为已完成并清空 `blockedReason`，验收细节记入 `handoff.verification`；选 `blocked` 写入 `blockedReason` 并保持 `in_progress`；
   - `RequirementTaskSummary` 移除 `inReview`，`blocked` 统计携带非空 `blockedReason` 的非终态任务数。
2. **读取旧数据时自动无损迁移**：
   - `TaskStore` 解析 `tasks.jsonl` 时，自动将旧 `in_review` 转为 `done`，将旧 `blocked` 转为 `pending` 并填充 `blockedReason`（优先取 `handoff.summary`，否则填 `'(migrated)'`），下次写入时落盘。
3. **宽容处理既有指向已取消任务的依赖**：
   - `validateTaskDag(tasks, { previous })` 仅拒绝**新增**指向 `canceled` 任务的依赖边；对 `previous` 中已存在的依赖放行；
   - `computeTaskViews` 计算 `ready` 时将 `canceled` 依赖视为已满足（不计入 `unresolvedBlockers`），同时单独输出 `canceledBlockers` 供界面提示“依赖的 T-x 已取消”。

## Alternatives considered

- **保留 6 个任务状态，仅给 `blocked` 补充解除操作并将任务 `in_review` 改译为“待确认”** —— 虽无需改存储格式，但依然在持久化层混杂推导态与手标态，Agent 工具、提示词和前端分组仍需维护 6 套分支，心智负担高。
- **取消前置任务时自动级联删除下游任务的 `blockedBy`** —— 会静默修改其他任务的依赖记录并制造意外的 `revision` 递增，掩盖“原前置被取消”的上下文线索；保留边并在卡片标注“依赖的 T-x 已取消”更透明可控。

## Consequences

- **所得**：任务状态与需求阶段语义完全分离；“等依赖”和“卡住了”界限清晰且可显式解除；取消被依赖任务不再被阻断且不会卡死下游。
- **代价**：改变了 `tasks.jsonl` 与 RPC/Agent 工具的 `WorkTaskStatus` 及 `task_handoff.status` 枚举，需保持 `TaskStore` 的读取迁移逻辑并同步更新前后端、命令与文档。
