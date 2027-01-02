# DR: 独立 `task` 任务会话角色与存量派发记录迁移

Status: implemented

## Problem

在无关联项目的需求或无 `projectId` 的任务上调用 `task_dispatch` 或 `session.create({ requirementId, taskId })` 时，`RequirementService.createSession` 此前只在 `effectiveProjectId !== undefined` 时才把会话角色设为 `project-focus`，其余情况一律回落为 `coordinator`；`updateRequirement` 移除项目与 `bindOrUnbindSession` 重算角色时也只区分 `project-focus` 与 `coordinator`。这导致无项目任务的派发会话被持久化为 `role: 'coordinator'`：

1. **Prompt 角色串台**：`prompt-hook.ts` 对 `role === 'coordinator'` 直接注入「需求统筹会话」主线和面板 `namingRule`，不检查 `record.taskId`，导致任务执行会话每轮都收到 `task_dispatch` 与 `requirement_update` 等统筹指引，反而拿不到当前任务的描述、验收标准与 `task_handoff` 契约，存在不执行自身任务或继续派生任务的风险。
2. **界面归类与标签误导**：`SessionSection` 按 `role === 'coordinator'` 把任务执行会话归入「统筹会话」区，`session-display.ts` 在任务标题未加载时拼出 `T-1 · 统筹`。
3. **存量数据残留**：此前已派发并落盘到 `$DSH_HOME/workspace-hub/sessions.json` 的无项目任务会话仍为 `role: 'coordinator'` 且带有 `taskId`，仅修新建链路无法纠正既有会话。

## Decision

将需求域会话模型扩展为 5 类角色，新增独立的 `task`（任务执行会话）角色，并通过共享判定函数、加载迁移与读取归一化形成全链路闭环：

1. **统一角色枚举与判定优先级（`src/shared/types.ts`、`src/shared/session-tree.ts`）**：
   - `ManagedSessionRole` 扩展为 `'discussion' | 'coordinator' | 'project-focus' | 'task' | 'derived'`，排序顺序依次为 `discussion < coordinator < project-focus < task < derived`。
   - 抽出同构纯函数 `resolveRequirementSessionRole({ projectId, taskId, currentRole })` 统一判定需求会话角色：
     - 保留 `derived` 派生子会话身份；
     - 存在 `projectId` → `project-focus`（保持项目隔离工作区并可附带任务契约）；
     - 无 `projectId` 但存在 `taskId` → `task`（运行在需求工作区、专责执行单个任务）；
     - 两者均无 → `coordinator`（需求统筹会话）。
   - `RequirementService.createSession`、`RequirementService.updateRequirement`（移除项目时）、`RequirementService.bindOrUnbindSession` 与 `SessionBridge.handleSessionToolsCreated` 全部复用统一规则；空白草稿复用保持仅纯 `coordinator`（无 `projectId`、无 `taskId`）可收养未绑定草稿，`task` 会话仅复用绑定同一需求/角色/任务的草稿。
   - `TaskService.claimTask` 仅对非 `coordinator` 会话自动补填 `taskId`，避免统筹会话偶发认领任务时污染出 `coordinator + taskId` 记录；`TaskService.deleteTask` 清除失效 `taskId` 时保留会话原有 `task` 角色，不把已删除任务的执行会话静默提权为 `coordinator`。
2. **第五类 Prompt 主线注入（`src/host/prompt-hook.ts`）**：
   - 新增 `buildTaskSessionPromptText`（`[Workspace Hub · 任务执行会话]`），注入需求背景、需求目录、可选关联项目清单、当前任务契约（`formatTaskContractLines`：目标、卡住原因、未完成验收标准、`writeScopes`、`task_claim`、`task_handoff`），并明确职责边界：聚焦执行与验证当前任务，不调用 `task_dispatch` 派发其他任务，不调用 `requirement_update` 推进需求阶段。
   - 仅归一化角色为 `coordinator` 的需求会话接收统筹主线与面板 `namingRule`。
3. **存量数据双层兼容（`src/host/storage/registry-store.ts` + 全消费端）**：
   - 提供同构读取归一化函数 `normalizeManagedSessionRole(record)`：凡 `scope === 'requirement' && role === 'coordinator'` 且带有非空 `taskId` 的记录，按是否有 `projectId` 归一化为 `project-focus` 或 `task`。
   - `RegistryStore.load()` 在校验 `sessions.json` 时自动识别并归一化存量 `coordinator + taskId` 记录，命中时通过原子写（保留 `.bak`）落盘迁移一次；`bindSession` 与 `updateSession` 写入前同样执行归一化守卫。
   - `prompt-hook`、`SessionSection`、`session-display`、`AttentionBar`、`ChatRequirementCard`、`HubClientStore`、`agent-tools` 与 `/hub` 命令均经 `normalizeManagedSessionRole` 消费角色，确保未经磁盘迁移的内存快照也不会误判。
4. **界面分组与双语标签（`src/client/`、`locale/*.json`）**：
   - `SessionSection` 通过 `partitionRequirementSessionRoots` 仅将纯 `coordinator` 归入「统筹会话」，`task` / `project-focus` / `derived` 归入「其他会话」。
   - 三份字典同步新增 `session.role.task`（中文 `任务`、英文 `Task`），`session-display` 兜底展示 `T-1 · 任务`。

## Alternatives considered

- **不新增 `task` 角色，在 `coordinator` 分支中按 `record.taskId !== undefined` 特判切换 Prompt 与 UI 分组** —— 会让 `role: 'coordinator'` 在领域模型中同时承载“统筹”与“任务执行”两种相反语义，所有新增消费者（`/hub`、AttentionBar、ChatRequirementCard、agent-tools、排序与草稿复用）都必须额外记住“判断 `coordinator` 时还得再判 `!taskId`”，极易反复漏判；显式引入 `task` 角色使类型系统与 UI 语义一一对应。
- **要求无项目需求挂载一个虚拟项目来复用 `project-focus`** —— 污染面板与需求的项目列表、`AGENTS.md` 和仓库状态检查，违背“零入侵”与“需求允许无关联项目”的设计原则。
- **把无项目任务派发会话归为 `derived`** —— `derived` 语义专指由 `dsh-session-tools` 或信封链路产生、具有 `parentSessionId` 父子血缘的派生子会话；由用户或 `task_dispatch` 直接发起的任务会话没有父子血缘语义，混用会导致界面误显示为「子会话」并混淆两种来源。
- **仅在读取时归一化，不落盘迁移 `sessions.json`** —— 虽能修正运行时行为，但磁盘上的 `sessions.json` 会长期残留失真的 `role: 'coordinator'`，排查或外部读取时仍具误导性；加载时一次性原子落盘迁移加读取归一化双保险成本极低且幂等。

## Consequences

- **所得**：无关联项目或跨项目任务经 `task_dispatch` / `session.create` / 手动绑定创建时拥有明确的 `task` 身份，拿到完整的任务契约与防越权边界，不再混入「统筹会话」区；存量误标会话在重启加载后自动无损迁移。
- **代价**：`ManagedSessionRole` 枚举由 4 项增至 5 项，涉及排序表、双语标签字典与 5 角色 Prompt 维护；历史已派发的任务会话虽然在重载后即刻切换为正确角色与后续轮次主线，但会话早先轮次已产生的对话历史不会被重写，必要时仍可由用户决定继续推进或使用 `reassign: true` 重新派发。

## Related

- [DR: 需求统筹会话始终注入统筹主线提示](../implemented/2026-12-30-coordinator-mainline-prompt.md)
- [DR: 统一任务派发与认领闭环](../implemented/2027-01-01-unified-task-dispatch.md)
- [DR: Workspace Hub V2 架构重构](../implemented/2026-12-31-workspace-hub-v2-architecture.md)
