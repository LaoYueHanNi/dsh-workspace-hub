# DR: Workspace Hub V2 架构重构：四层领域模型、双层存储、实时同步与 DSH 全链路融合

Status: implemented

## Problem

`@laoyuehanni/dsh-workspace-hub` V1（见 [V1 架构决策](../implemented/2026-12-30-workspace-hub-v1-architecture.md)）验证了“面板零入侵 + 按需求懒建 DSH 0.4 多目录工作区 + 三件套软联动”的可行性，但在真实多仓并行研发场景下暴露出 6 类深层架构瓶颈：

1. **缺乏流动视野与工作流阶段**：需求仅有 `active | completed` 二态且只能单选列表查看，无法从产品面板全局俯瞰立项塑形、并行实施、联调验收与 WIP 瓶颈。
2. **需求到会话存在领域断层**：缺少需求级跨会话持久化的原子任务实体，计划依赖手写 Markdown / Mermaid 易与真实进度漂移，上下文压缩或新开会话后 Agent 无法机器可读地发现已解除阻塞的任务（ready）；`derived` 派生子会话也缺乏上下文契约注入。
3. **多 Agent 并行存在注意力黑洞与手动刷新问题**：仅采样 `agent.running` 布尔值，无法识别等待审批/提问的挂起会话与失败/未读完成态；前端无服务端推送，Agent 调工具或 `SessionBridge` 入账后页面静默过期，且全量 `state.get` 对全部需求做磁盘健康探测。
4. **工作台与对话页割裂且缺少跨仓收口检视**：跳入 Chat 后即丢失所属需求、任务清单与兄弟会话视野；需求页缺少跨仓 Git 脏状态/变更摘要汇总，也未对多需求同时挂同一主仓发出碰撞预警。
5. **隔离与健壮性边界存在隐患**：Worktree 模式下 `project-focus` 懒建的临时工作树工作区在清理工作树后残留于 DSH 侧栏；多仓开启 Worktree 缺少部分失败 Saga 回滚补偿；RPC 边界缺少 Schemastery 运行时校验，前端单体膨胀且存在清空会话项目标签失效等状态缺陷。
6. **单文件大 JSON 扩展受限**：引入高频任务 DAG 后，单一 `store.json` 全量克隆写放大明显，且需求任务状态与 `<reqDir>` 物理分离，无法随需求目录备份或纳入 Git 版本控制。

由于项目尚处开发期，在不背负历史兼容包袱的前提下完成一次性架构升级，完整规格见 [SPEC-V2.md](../../SPEC-V2.md)。

## Decision

> [!NOTE]
> 本决策中的任务派发与认领设计已于 2027-01-01 由 [DR: 统一任务派发与认领闭环](../implemented/2027-01-01-unified-task-dispatch.md) 取代，并于 2027-01-02 由 [DR: 会话派发任务的波次回传与父会话闭环](../implemented/2027-01-02-task-dispatch-wave-callback.md) 补充「谁派发，向谁闭环」的波次回传机制；任务 6 状态枚举设计已于 2027-01-01 由 [DR: 任务状态精简为四态并支持 blockedReason 与已有取消依赖宽容校验](../implemented/2027-01-01-work-task-status-simplification.md) 取代；4 类会话角色与 Prompt 注入模型已于 2027-01-02 由 [DR: 独立 `task` 任务会话角色与存量派发记录迁移](../implemented/2027-01-02-task-session-role.md) 扩展为 5 类角色（新增独立 `task` 任务执行会话）。

Workspace Hub V2 采用彻底清零重写落地，直接启用 `version: 2` 存储与通信协议，不提供 V1 `store.json` 自动迁移与旧 RPC 兼容层：

1. **四层领域模型与强约束 5+1 需求状态机（`src/shared/types.ts`、`src/shared/workflow.ts`、`src/shared/dag.ts`）**：
   - 领域层级确立为 `ProductPanel → Requirement → WorkTask → ManagedSession`；
   - 需求阶段采用强约束加宽松回退迁移表，由 `src/shared/workflow.ts` 在前后端共用并强制执行，并在 `RequirementService.updateRequirement` 中拦截非法跳转（返回 `requirement-invalid-transition` 及允许目标列表）：
     - `triage` → `shaping`、`in_progress`、`canceled`
     - `shaping` → `triage`、`in_progress`、`canceled`
     - `in_progress` → `shaping`、`in_review`、`canceled`
     - `in_review` → `in_progress`、`completed`、`canceled`
     - `completed` → `in_progress`
     - `canceled` → `triage`
   - `requirement_create` 仅允许初始状态 `triage` / `shaping` / `in_progress`，且 `projectIds` 可选（允许待整理想法暂不绑定项目）；系统同时基于任务进度给出非自动执行的建议提示（如全部任务完成后建议进入验收）；
   - 任务采用 4 态（`pending` / `in_progress` / `done` / `canceled`）加可选 `blockedReason`，具备 `revision` CAS 乐观锁、`blockedBy` DFS 环校验、`writeScopes` 重叠提示、`acceptanceCriteria` 与 `handoff` 完成说明。
2. **双层混合持久化与防丢保护（`src/host/storage/`、`src/host/agents-md.ts`）**：
   - 全局注册表与索引按域分片存放于 `$DSH_HOME/workspace-hub/`（`registry.json`、`sessions.json`、`archives.json`），通过 `shard-store.ts` 实现串行 Promise 写锁、`.tmp` → `fsync` → `.bak` → `rename` 原子写与损坏回退；
   - 需求任务存放在 `<reqDir>/.workspace-hub/tasks.jsonl`（唯一存储），`<reqDir>/.workspace-hub/manifest.json` 仅作为导出副本供备份查阅，插件本身不读取 `manifest.json`；
   - `TaskStore` 仅将 `ENOENT` 视为“没有任务”，任何其他读失败返回 `requirement-dir-unavailable`（409）且绝不写入空缓存或覆盖文件；写入前通过 `mtimeMs/size` 检查外部修改；读取遇到坏行时先备份为 `tasks.jsonl.corrupt-<timestamp>`；`syncManifest` 复用同一需求级写队列；
   - `AGENTS.md` 受控区块仅写入稳定的面板/需求信息、项目挂载路径与工具指引，不写入易变状态或 `namingRule`。
3. **隔离治理、跨需求冲突提醒与 Worktree Saga 补偿（`src/host/worktree-bridge.ts`、`src/host/services/delivery-service.ts`）**：
   - 维持“需求级统一分支”为默认隔离模式，实时检测 `in_progress`/`in_review` 需求同时直接修改同一主目录的 `RepoCollisionWarning`；
   - `WorktreeBridge.enableForProjects` 按仓记录本次新建的 worktree 路径，任意仓库建树失败时逆序执行 `removeWorktree` Saga 回滚补偿；
   - 清理工作树时支持通过 `deleteManagedFocusWorkspaces` 一并注销由 Hub 创建的临时聚焦工作区（仅移除侧栏分组，保留全部会话日志）；
   - 保持与 `@laoyuehanni/dsh-session-tools`、`@laoyuehanni/dsh-git-worktree` 的零强依赖软联动契约，并自动为 linked worktree 注册 `<repo>/.git` 沙箱可写根。
4. **统一多 Agent 编排闭环（`src/host/agent-tools.ts`、`src/host/prompt-hook.ts`）**：
   - 提供 9 个 `host: 'independent'` Agent 工具：`panel_overview`、`requirement_create`、`requirement_update`、`requirement_session_bind`、`task_upsert`、`task_ready`、`task_dispatch`、`task_claim`、`task_handoff`；
   - 更新已有任务时 `task_upsert` 强制要求 `expectedRevision`，非负责会话调用 `task_handoff` 强制要求 `expectedRevision`；`panel_overview` 与 `task_upsert` 返回精简载荷，完整列表通过 `task_ready({ includeAll: true })` 获取；
   - `prompt-hook.ts` 为 `panel-discussion`、`coordinator`、`project-focus`、`task`、`derived` 全部 5 类角色通过 `ctx.systemPrompt.context`（`interpolate: false`）注入动态上下文，并为 `panel-discussion` 与 `coordinator` 注入面板 `namingRule`。
5. **Schemastery 强校验 RPC、结构化警告、SSE 同步与两级导航界面（`src/shared/rpc-schema.ts`、`src/host/routes.ts`、`src/host/event-bus.ts`、`src/host/commands.ts`、`src/client/`）**：
   - `POST /api/workspace-hub/rpc` 覆盖 27 个强校验 RPC Action，全部由 `@deepseek-ai/schemastery` 运行时校验并返回结构化 `HubDomainError`（含字段路径）与结构化 `HubWarning[]`（由前端按语言翻译）；
   - `GET /api/workspace-hub/events` 提供带单调 `rev`、心跳保活与环形缓冲断线恢复的 SSE 增量事件流；客户端启动时先完成首次 `state.get` 获取 `rev` 再带 `sinceRev` 建立 SSE，避免启动竞态丢事件；
   - 宿主绑定 `uiSession:sessionStatus` 时以宿主状态为唯一运行态来源，`runtime.active` 仅作为无宿主服务时的降级来源；
   - 前端采用两级导航（顶栏仅保留面板级的“看板”和“仓库占用”；点击需求进入带面包屑与 5 个子页签的模块化 `RequirementCockpit`，原需求内拓扑并入依赖图），配以队列式通知（最多 3 条，支持 10 秒归档撤销按钮）和精简弹窗，缺失可选宿主服务时零报错降级。

## Alternatives considered

- **需求阶段完全自由切换（不校验迁移表）** —— 虽最简单，但阶段会退化为无约束标签，看板数据失真且 Agent 改错阶段时无法收到合法目标反馈。
- **严格照 SPEC 初版状态图（禁止 `triage→in_progress`、`shaping→triage`、`in_progress→shaping`）** —— 小需求跳过方案阶段或开发中回退重新整理方案是高频场景，过于死板会迫使用户多走无意义步骤；强约束加宽松回退在数据可信与日常顺手之间取得平衡。
- **不引入 `WorkTask` 或仅做平铺 Checklist / 直接桥接 DSH `agent-team`** —— 仅做状态机或平铺 Checklist 无法解决跨会话上下文压缩后的依赖续传与 Markdown 计划漂移问题；DSH 原生 `agent-team` 绑定在单棵 root Session 树内，无法原生承载需求下多个独立会话与重启后的持久化任务图。
- **保留独立的需求内四层拓扑视图** —— 与依赖图高度重叠，且导致顶栏同一页签随选中状态切换两种含义；将负责会话状态灯直接合入依赖图任务节点、顶栏只保留面板级“仓库占用”后信息架构更清晰。
- **本轮把 `manifest.json` 做成双向可导入真相源** —— 会引入和 `registry.json` 的冲突合并问题；明确其为单向导出副本、以 `registry.json` 为路由索引、以 `tasks.jsonl` 为任务唯一存储边界最清晰。
- **内置全自动无人值守 DAG 调度器（任务完成自动拉起下一波 Agent）** —— 跨多仓代码变更场景下容易因上游隐性误差引发连锁返工与失控 token 消耗；半自动模式把波次决策权留给人或统筹会话更可控安全。
- **保留 V1 `store.json` 自动迁移与旧 RPC 兼容层** —— 项目尚处开发期、无历史用户包袱，清零重写可避免遗留数据结构长期拖累 V2 清晰度。

## Consequences

- **代价**：不兼容 V1 `store.json` 与旧 RPC 协议；RPC `warnings` 字段改为结构化 `HubWarning[]`；不提供自定义看板列、单需求内任务级独立 Worktree 分支以及无人值守 DAG 自动连锁调度；`manifest.json` 仅作导出副本不提供反向导入。
- **换来**：获得防丢数据的任务存储保护、可信的需求阶段流转、统一的人机派发与认领闭环、准确的实时会话状态与无竞态 SSE 同步、全量中英文结构化错误与警告反馈，以及层次清晰的两级工作台交互。
- **主动放弃的能力**：主动放弃 V1 `store.json` 自动迁移、自定义看板列配置、独立需求内拓扑模式、任务级独立 Worktree 分支与全自动无人值守 DAG 调度。
