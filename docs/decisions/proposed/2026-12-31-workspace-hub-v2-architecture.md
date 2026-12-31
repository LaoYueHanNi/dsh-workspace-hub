# DR: Workspace Hub V2 架构重构：四层领域模型、双层存储、实时同步与 DSH 全链路融合

Status: proposed

## Problem

`@laoyuehanni/dsh-workspace-hub` V1（见 [V1 架构决策](../implemented/2026-12-30-workspace-hub-v1-architecture.md)）打通了“面板零入侵 + 按需求懒建 DSH 0.4 多目录工作区 + 三件套软联动”的地基，但在真实多仓并行研发场景下暴露出 6 类深层架构瓶颈：

1. **缺乏流动视野与工作流阶段**：需求仅有 `active | completed` 二态且只能单选列表查看，无法像 Kanban / Linear / Shape Up 那样从产品面板全局俯瞰立项塑形、并行实施、联调验收与 WIP 瓶颈。
2. **需求到会话存在领域断层**：缺少需求级跨会话持久化的原子任务实体，计划依赖手写 Markdown / Mermaid 易与真实进度漂移，上下文压缩或新开会话后 Agent 无法机器可读地发现“下一步哪些任务已解除阻塞（ready）”；`derived` 派生子会话也缺乏上下文契约注入。
3. **多 Agent 并行存在注意力黑洞与手动刷新问题**：仅采样 `agent.running` 布尔值，无法识别等待审批/提问的挂起会话与失败/未读完成态；前端无服务端推送，Agent 调工具或 `SessionBridge` 入账后页面静默过期，且每次全量 `state.get` 对全部需求做磁盘健康探测。
4. **工作台与对话页割裂且缺少跨仓收口检视**：跳入 Chat 后即丢失所属需求、任务清单与兄弟会话视野；需求页缺少跨仓 Git 脏状态/变更摘要汇总，也未对多需求同时挂同一主仓发出碰撞预警。
5. **隔离与健壮性边界存在隐患**：Worktree 模式下 `project-focus` 懒建的临时工作树工作区在清理工作树后残留于 DSH 侧栏；多仓开启 Worktree 缺少部分失败 Saga 回滚补偿；RPC 边界缺少 Schemastery 运行时校验，前端 `WorkbenchPage.tsx` 膨胀为 1864 行单体且包含若干状态同步缺陷（如清空会话项目标签失效）。
6. **单文件大 JSON 扩展受限**：引入高频任务 DAG 后，单一 `store.json` 全量克隆写放大明显，且需求任务状态与 `<reqDir>` 物理分离，无法随需求目录备份或纳入 Git 版本控制。

由于项目尚处早期开发期，应在不背负历史兼容包袱的前提下进行一次性彻底架构升级。

## Proposal

按照完整规格书 [SPEC-V2.md](../../SPEC-V2.md) 将 Workspace Hub 彻底清零重写为 V2 架构，分 M1（底座与模型）→ M2（看板与双面融合）→ M3（编排闭环与交付验收）三个里程碑实施：

1. **四层领域模型与 5+1 需求状态机**：
   - 将领域层级确立为 `ProductPanel → Requirement → WorkTask DAG → ManagedSession`；
   - 需求状态采用固定 5+1 语义状态（`triage` / `shaping` / `in_progress` / `in_review` / `completed` / `canceled`），结合面板级需求看板（含 `in_progress` WIP 软上限预警）与需求驾驶舱内嵌任务看板/活 DAG 双层视图；
   - `WorkTask` 引入 `revision` CAS 乐观锁、`blockedBy` 无环强校验、`writeScopes` 碰撞软预警、`acceptanceCriteria` 与结构化 `handoff` 交付回执；活流程图直接由 `WorkTask DAG` 生成，静态 Mermaid 保留为架构/设计文档补充。
2. **双层混合持久化与 `AGENTS.md` 瘦身（零第三方运行时依赖）**：
   - 全局配置与索引按域分片存放于 `$DSH_HOME/workspace-hub/`（`registry.json`、`sessions.json`、`archives.json`，均带原子写 + `.bak` 回退 + 独立串行队列）；
   - 需求清单与任务图存放于 `<reqDir>/.workspace-hub/`（`manifest.json` + `tasks.jsonl`，Beads 风格目录共存）；
   - 净化 `AGENTS.md` 受控区块，仅落盘稳定拓扑与目录约定，不再刷写高频易变状态；
   - 明确**不提供 V1 `store.json` 自动迁移与旧 RPC 兼容层**，直接启用 `version: 2` 干净协议。
3. **隔离治理与事务补偿**：
   - 保持「需求级统一分支」为默认主力隔离模式；新增跨需求同时挂载同一项目主仓的红标碰撞预警；
   - 多仓开启 Worktree 引入 Saga 补偿，任一仓失败自动清理本次新建的临时工作树；
   - 记录由 Hub 懒建的 Worktree 聚焦工作区 ID，清理工作树时提供一并注销空壳临时工作区的勾选项（仅删侧栏分组、保留会话日志）。
4. **半自动「人机共驾」多 Agent 编排闭环**：
   - Agent 工具扩充至 7 个（在原 4 工具增强基础上新增 `task_upsert`、`task_ready`、`task_handoff`，并支持显式 `null` 清空标签）；
   - 补齐 `derived` 派生子会话的轻量任务契约上下文注入，形成 4 角色完整闭环；
   - 需求驾驶舱支持对 Ready 任务单选「开空草稿 / 一键带指令启动」及多选「批量 Fan-Out（含 `writeScopes` 碰撞预检）」；不做无人值守自动连锁触发，推进权始终留给人或统筹会话；
   - 保持与 `@laoyuehanni/dsh-session-tools`、`@laoyuehanni/dsh-git-worktree` 的既有 Phase 2 软联动契约兼容。
5. **强校验 RPC + SSE 增量同步 + DSH 0.4 全链路界面融合（全量可选注入降级）**：
   - Host RPC 全部接入 Schemastery 运行时校验与结构化 `HubDomainError`，新增 `GET /api/workspace-hub/events` SSE 增量事件流（带单调 `rev` 与断线重连恢复），昂贵磁盘/Git 探测按选中需求惰性执行；
   - 彻底拆分前端单体为 `HubClientStore`（React-free Observable）+ 四大视图（面板看板、需求驾驶舱、双模拓扑图、活体计划/Mermaid 图）+ 独立弹窗，共享纯逻辑收口至 `src/shared/`；
   - 全部以 Cordis 可选注入方式接入 DSH 0.4 原生能力：顶栏 `AttentionBar`（消费 `uiSession:sessionStatus`）、Chat 页 `ui-session-panel` 需求上下文停靠卡与 `sessionPanelActivities` 动态岛、需求驾驶舱跨仓 Git/变更就绪矩阵（结合 `workspaceChanges` 与 `gitWorktreeService`）、以及 `/hub` `/task` 斜杠命令（`ctx.commands`）。

## Alternatives considered

- **不引入 `WorkTask` 或仅做平铺 Checklist / 直接桥接 DSH `agent-team`** —— 仅做状态机或平铺 Checklist 无法解决跨会话上下文压缩后的依赖续传与 Markdown 计划漂移问题；DSH 原生 `agent-team` 绑定在单棵 root Session 树内，无法原生承载需求下多个独立会话与重启后的持久化任务图。
- **支持每个面板自定义看板列与状态名** —— 过早引入自由配置会破坏 Agent 提示词主线、状态流转工具与 WIP 语义的一致性；采用 Linear / Shape Up 启发的固定 5+1 语义状态既覆盖全生命周期又保持人机心智零歧义。
- **全部状态继续收口于 `$DSH_HOME`（分片 JSON / `node:sqlite` / DSH `storageDomain`）** —— `dsh-storage-domain` 会引入 `zod` 运行时依赖；纯收口于 `$DSH_HOME` 虽让 `<reqDir>` 无隐藏目录，但丧失了需求目录自包含、便于备份与 Git 追踪任务图的核心优势；双层混合存储兼顾全局索引性能与需求目录可移植性。
- **支持任务级独立 Worktree 或取消 `project-focus` 独立工作区** —— 任务级独立 Worktree 在多仓库联调场景下会急剧放大分支管理与跨仓合并复杂度；彻底取消 `project-focus` 独立工作区则重新失去 DSH 0.4 物理目录级聚焦隔离。维持需求级统一分支 + 主仓碰撞预警 + 清理时注销临时聚焦工作区是最平衡的解法。
- **内置全自动无人值守 DAG 调度器（任务完成自动拉起下一波 Agent）** —— 在跨多仓库代码变更场景下容易因上游隐性误差引发连锁返工与失控 token 消耗；半自动「人机共驾」把波次决策权留给人或统筹会话更可控安全。
- **保留 V1 `store.json` 自动迁移与旧 RPC 兼容层** —— 项目尚在开发期、尚未形成外部历史用户负担，清零重写可避免第一版遗留数据结构长期拖累 V2 清晰度。

## Acceptance criteria

- `docs/SPEC-V2.md` 与本提案通过 `pnpm run check:decisions` 校验且无死链。
- **M1 验收**：双层存储、DAG 环检测/CAS/`writeScopes` 警告、Worktree Saga 补偿、Schemastery RPC 校验、SSE 增量同步、7 个 Agent 工具、4 角色 Prompt 与拆分后的前端 `HubClientStore` 全部落盘，`pnpm run typecheck && pnpm run check:decisions && pnpm run build:all && pnpm test` 全绿。
- **M2 验收**：隔离 DSH 0.4 Web 实例端到端验证通过——面板看板（含 5+1 列、WIP 预警、同主仓碰撞红标）、顶栏 `AttentionBar`（精准响应审批/提问阻塞与未读完成）、需求驾驶舱活体 DAG 图、以及 Chat 页 `ui-session-panel` 需求卡与动态岛正常运作；关闭可选宿主插件时无报错平滑降级。
- **M3 验收**：端到端跑通「讨论立项 → 拆任务 DAG → 单任务/批量 Fan-Out 派发 → 跨仓就绪矩阵检视 → 归档/安全清理（含注销临时聚焦工作区）」与 `/hub` `/task` 斜杠命令；三件套联合验收通过后，本提案迁入 `implemented/` 并审视对 [V1 架构决策](../implemented/2026-12-30-workspace-hub-v1-architecture.md) 及相关 V1 决策的取代关系。

## Risks

- **范围较大导致单次迭代过长**：通过 M1 → M2 → M3 三期切分控制每次改动边界，每个里程碑均可独立编译、测试与演示，避免长期处于不可用状态。
- **双层存储的跨文件一致性风险**：全局 `registry.json` 与 `<reqDir>/.workspace-hub/manifest.json` 存在双写；约定以 `registry.json` 为需求存在与路由索引、以 `tasks.jsonl` 为任务唯一真相源，目录缺失时降级标黄而不阻塞 Hub 加载。
- **DSH 0.4 实验/客户端扩展点 API 演进风险**：`ui-session-status`、`ui-session-panel`、`workspaceChanges` 与 `commands` 均为预稳定接口；通过集中适配层 + Cordis 可选 `inject` + 严格运行时特性探测隔离风险，宿主接口变动时仅局部降级而不影响核心工作台。
- **主动放弃的能力**：主动放弃 V1 `store.json` 自动升级迁移、自定义看板列配置、单需求内任务级独立 Worktree 分支以及全自动无人值守 DAG 连锁调度。
