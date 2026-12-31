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

Workspace Hub V2 采用彻底清零重写落地，直接启用 `version: 2` 存储与通信协议，不提供 V1 `store.json` 自动迁移与旧 RPC 兼容层：

1. **四层领域模型与固定 5+1 需求状态机（`src/shared/types.ts`、`src/shared/dag.ts`）**：
   - 领域层级确立为 `ProductPanel → Requirement → WorkTask DAG → ManagedSession`；
   - 需求状态采用固定 5+1 语义状态（`triage` / `shaping` / `in_progress` / `in_review` / `completed` / `canceled`），面板级看板 `KanbanBoardView` 提供拖拽流转与 `in_progress` WIP 软上限预警（默认 `3`，`0` 关闭）；
   - `WorkTask` 包含 `revision` CAS 乐观锁、`blockedBy` DFS 有向无环图强校验、`writeScopes` 前缀重叠碰撞软预警、`acceptanceCriteria` 与结构化 `handoff` 交付回执；活体流程图由 `WorkTask DAG` 实时生成，静态 Mermaid 作为架构与排期文档补充。
2. **双层混合持久化与 `AGENTS.md` 受控区块瘦身（`src/host/storage/`、`src/host/agents-md.ts`）**：
   - 全局注册表与索引按域分片存放于 `$DSH_HOME/workspace-hub/`（`registry.json`、`sessions.json`、`archives.json`），通过 `shard-store.ts` 实现串行 Promise 写锁、`.tmp` → `fsync` → `.bak` → `rename` 原子写与损坏回退；
   - 需求清单与任务图存放于 `<reqDir>/.workspace-hub/`（`manifest.json` + `tasks.jsonl`），以 `tasks.jsonl` 为任务唯一真相源；需求目录不可访问时降级标黄而不阻塞全局列表加载；
   - `AGENTS.md` 受控区块仅落盘稳定拓扑、挂载路径与工具指引，不写入高频易变状态或 `namingRule`。
3. **隔离治理、跨需求碰撞预警与 Worktree Saga 补偿（`src/host/worktree-bridge.ts`、`src/host/services/delivery-service.ts`）**：
   - 维持「需求级统一分支」为默认隔离模式，实时检测 `in_progress`/`in_review` 需求同时直挂同一主仓的 `RepoCollisionWarning`；
   - `WorktreeBridge.enableForProjects` 按仓记录本次新建的 worktree 路径，任意仓库建树失败时逆序执行 `removeWorktree` Saga 回滚补偿；
   - 清理工作树时支持通过 `deleteManagedFocusWorkspaces` 一并注销由 Hub 懒建的临时聚焦工作区（仅移除侧栏分组，保留全部会话日志）；
   - 保持与 `@laoyuehanni/dsh-session-tools`、`@laoyuehanni/dsh-git-worktree` 的零强依赖软联动契约，并自动为 linked worktree 注册 `<repo>/.git` 沙箱可写根。
4. **半自动「人机共驾」多 Agent 编排闭环（`src/host/agent-tools.ts`、`src/host/prompt-hook.ts`）**：
   - 提供 7 个 `host: 'independent'` Agent 工具：`panel_overview`、`requirement_create`、`requirement_update`、`requirement_session_bind`（支持显式 `null` 清空 `projectId` / `taskId`）、`task_upsert`、`task_ready`、`task_handoff`；
   - `prompt-hook.ts` 为 `panel-discussion`、`coordinator`、`project-focus`、`derived` 全部 4 类角色通过 `ctx.systemPrompt.context`（`interpolate: false`）注入动态上下文契约与面板 `namingRule`；
   - 需求驾驶舱支持对 Ready 任务单选「开空草稿 / 一键带指令启动」及多选「批量 Fan-Out（含 `writeScopes` 碰撞预检）」，不内置无人值守自动连锁触发。
5. **Schemastery 强校验 RPC、SSE 实时同步与 DSH 0.4 全链路界面融合（`src/shared/rpc-schema.ts`、`src/host/routes.ts`、`src/host/event-bus.ts`、`src/host/commands.ts`、`src/client/`）**：
   - `POST /api/workspace-hub/rpc` 覆盖 27 个强校验 RPC Action，全部由 `@deepseek-ai/schemastery` 运行时校验并返回结构化 `HubDomainError`；`GET /api/workspace-hub/events` 提供带单调 `rev`、心跳保活与环形缓冲断线恢复的 SSE 增量事件流；昂贵的健康与跨仓变更检查按选中需求惰性执行；
   - 前端解耦为 React-free Observable Store（`src/client/store/hub-store.ts`）、四大核心视图（`KanbanBoardView`、`RequirementCockpit`、`TopologyView`、`PlanDiagramView`）、独立组件与 6 个弹窗（`PanelSettingsModal`、`CreateRequirementModal`、`TaskEditModal`、`FanOutModal`、`BindSessionModal`、`WorktreeModal`）；共享纯逻辑集中于 `src/shared/`；
   - 全部以 Cordis 可选注入接入 DSH 0.4 原生扩展点：顶栏 `AttentionBar`（消费 `uiSession:sessionStatus`）、Chat 页 `ChatRequirementCard`（`conversation.session.panel.section`）、`sessionPanelActivities` 动态岛、跨仓 Git/变更就绪矩阵，以及 Host 端 `/hub` 与 `/task` 斜杠命令（`ctx.commands`），缺失可选服务时零报错平滑降级。

## Alternatives considered

- **不引入 `WorkTask` 或仅做平铺 Checklist / 直接桥接 DSH `agent-team`** —— 仅做状态机或平铺 Checklist 无法解决跨会话上下文压缩后的依赖续传与 Markdown 计划漂移问题；DSH 原生 `agent-team` 绑定在单棵 root Session 树内，无法原生承载需求下多个独立会话与重启后的持久化任务图。
- **支持每个面板自定义看板列与状态名** —— 自由配置会破坏 Agent 提示词主线、状态流转工具与 WIP 语义的一致性；固定 5+1 语义状态既覆盖全生命周期又保持人机心智零歧义。
- **全部状态继续收口于 `$DSH_HOME`（分片 JSON / `node:sqlite` / DSH `storageDomain`）** —— `dsh-storage-domain` 会引入 `zod` 运行时依赖；纯收口于 `$DSH_HOME` 丧失需求目录自包含、便于备份与 Git 追踪任务图的优势；双层混合存储兼顾全局索引性能与需求目录可移植性。
- **支持任务级独立 Worktree 或取消 `project-focus` 独立工作区** —— 任务级独立 Worktree 在多仓库联调场景下会急剧放大分支管理与跨仓合并复杂度；取消 `project-focus` 独立工作区则失去 DSH 0.4 物理目录级聚焦隔离。维持需求级统一分支 + 主仓碰撞预警 + 清理时注销临时聚焦工作区更为平衡。
- **内置全自动无人值守 DAG 调度器（任务完成自动拉起下一波 Agent）** —— 跨多仓代码变更场景下容易因上游隐性误差引发连锁返工与失控 token 消耗；半自动「人机共驾」把波次决策权留给人或统筹会话更可控安全。
- **保留 V1 `store.json` 自动迁移与旧 RPC 兼容层** —— 项目尚处开发期、无历史用户包袱，清零重写可避免遗留数据结构长期拖累 V2 清晰度。

## Consequences

- **代价**：不兼容 V1 `store.json` 与旧 RPC 协议；不提供自定义看板列、单需求内任务级独立 Worktree 分支以及无人值守 DAG 自动连锁调度；全局 `registry.json` 与需求目录 `<reqDir>/.workspace-hub/manifest.json` 存在双写，需约定以 `registry.json` 为路由索引、以 `tasks.jsonl` 为任务真相源。
- **换来**：获得完整的多仓需求看板流动视野、可随目录备份/纳入 Git 的任务 DAG、零轮询 SSE 实时同步、Schemastery 边界强校验与结构化错误体系、Worktree Saga 回滚保护、Chat 页与动态岛全链路融合，以及面向插件市场与多 Agent 并行交付的可维护分层架构。
- **主动放弃的能力**：主动放弃 V1 `store.json` 自动迁移、自定义看板列配置、任务级独立 Worktree 分支与全自动无人值守 DAG 调度。
