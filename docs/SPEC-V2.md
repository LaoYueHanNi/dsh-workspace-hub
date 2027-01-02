# `@laoyuehanni/dsh-workspace-hub` 产品与架构权威规格书（V2 蓝图定稿）

> **目标包名**：`@laoyuehanni/dsh-workspace-hub`
> **目标宿主**：`@deepseek-ai/dsh ^0.4.0-rc.1`（纯 0.4 架构，`platform: web`，兼顾 Electron Desktop 连接桥）
> **运行环境**：Node `>= 22.19`，**零运行时第三方依赖**（所有 `@deepseek-ai/*` 为 `import type` 或宿主运行时提供；配置与 RPC 校验使用 `peerDependencies` 中的 `@deepseek-ai/schemastery`）
> **兼容性策略**：项目处于开发期，V2 采用**彻底清零重写**策略——不背负 V1 `store.json` 迁移壳与旧 RPC 兼容层，直接建立最纯粹的 V2 存储格式、通信协议与组件树；与 `@laoyuehanni/dsh-session-tools`、`@laoyuehanni/dsh-git-worktree` 保持既有 Phase 2 零强依赖软联动契约兼容。
> **关联决策**：[DR: Workspace Hub V2 架构重构](./decisions/implemented/2026-12-31-workspace-hub-v2-architecture.md)、[DR: 统一任务派发与认领闭环](./decisions/implemented/2027-01-01-unified-task-dispatch.md)、[DR: 任务状态精简为四态](./decisions/implemented/2027-01-01-work-task-status-simplification.md)

---

## 1. 产品定位、权威理论依据与八条架构铁律

### 1.1 产品定位

Workspace Hub V2 从 V1 的「多仓工作区台账管理器」升维为面向 DSH 0.4 的 **「多仓库 AI 需求看板与多 Agent 交付指挥中枢」**：

- **差异化核心壁垒**：市面主流 AI 编程编排工具（Vibe Kanban、Conductor、Crystal、Superset）普遍采用 `1 Task = 1 Repo = 1 Worktree` 单仓模型；本插件保留并强化「**需求公共产物主目录 + 多子项目/多工作树附属目录**」的多仓聚合能力，同时补齐看板流动视野、原子任务 DAG、注意力收件箱与对话页内嵌融合。
- **人机共驾边界**：采用半自动共驾闭环——Agent 负责方案塑形、拆解任务 DAG、认领执行与结构化回执；推进波次、人工阻塞决策与收口验收保持清晰可控，不做黑盒无人值守自动连锁触发。

### 1.2 权威设计依据映射表

每一项核心架构选择均对应经行业验证的工程方法论或 DSH 0.4 宿主原生契约：

| 架构决策 | 权威依据 / 标杆来源 | 在本规格中的具体落点 |
|---|---|---|
| 多阶段需求流 + 面板级看板 + WIP 软预警 | **Kanban Method**（David J. Anderson / Kanban University）与 **Little's Law**（$L = \lambda \cdot W$） | 可视化流动状态、显式阶段策略、用 `in_progress` WIP 上限预警抑制无限并行导致的上下文爆炸 |
| 四层实体结构 + 固定语义状态类别 | **Linear Method**（Initiatives → Projects → Issues → States） | `ProductPanel → Requirement → WorkTask → Session`，以固定 5+1 语义状态取代无约束自由列与二元开关 |
| 立项塑形与并行构建显式分离 | **Shape Up**（Basecamp：Shaping / Building / Hill Chart） | `triage / shaping`（消除未知）与 `in_progress / in_review`（并行构建与联调）拥有不同的工作台聚焦与 Prompt 主线 |
| 需求级结构化任务 DAG + 目录共存 JSONL | **Beads**（Steve Yegge：`bd ready` / `.beads/*.jsonl`）+ **GitHub Spec Kit**（SDD） | 终结 Markdown 主计划漂移；Spec 管契约、`<reqDir>/.workspace-hub/tasks.jsonl` 管跨会话依赖与续传 |
| 写作用域碰撞检测 + CAS 乐观锁 | **DSH 0.4 `agent-team` 子系统**（`revision` / `blockedBy` / `writeScopes`） | 沿用宿主已验证的多 Agent 协作原语，保持生态语义一致，同时突破单棵 root Session 树限制 |
| 隔离 Worktree + 统一跨仓交付检视 | **Vibe Kanban**（BloopAI）与 **Conductor** | 工程经理视角俯瞰并行 Agent；需求驾驶舱内置跨仓 Git/变更就绪矩阵，补齐执行到验收闭环 |
| 全局注意力/阻塞收件箱（消灭 Tab-Hunting） | **Conductor / Crystal / Superset (Paradev)** + **DSH `ui-session-status`** | 消费宿主 `pendingInteraction` / `completionFailed` / `completionUnread` / `running`，顶栏一键直达阻塞会话 |
| 增量事件推送 + 规范化客户端 Store | **Linear Sync Engine** + **DSH `connection.fetch` Stream & `dsh-client-store`** | `GET /api/workspace-hub/events` SSE 增量推送 + React-free Observable Store，消灭全量轮询与手动刷新 |
| 工作台与对话页双面融合 | **DSH `ui-session-panel`**（`conversation.session.panel.section` / `sessionPanelActivities`）+ **`ctx.commands`** | 在 Chat 页停靠需求上下文卡、动态岛显示并行子会话、提供 `/hub` `/task` 斜杠命令，全量可选注入降级 |

### 1.3 八条不可违背的架构铁律

在继承 V1 六条铁律基础上，结合 V2 重构经验升级为八条铁律：

1. **面板零入侵**：产品面板与预注册子项目池仅由插件自身维护，新建面板或登记子项目**绝不**自动创建任何 DSH Workspace。
2. **按需求懒建 0.4 多目录工作区**：仅在需求进入需要工作区时（创建需求时）懒建 1 个 DSH 0.4 多目录 Workspace（`resources[0]` 为需求公共产物目录 `dirPath`，`resources[1..M]` 为关联子项目或 Worktree 挂载路径）。
3. **会话单归属唯一性**：任意 `sessionId` 最多归属 1 个需求或 1 个面板讨论区；一个 `WorkTask` 可由多个历史会话接力，但每个会话的归属需求唯一。
4. **保守生命周期与显式事务**：需求完结/取消**绝不**自动销毁工作区、自动归档会话或删除 Git Worktree；所有破坏性或跨仓批操作必须具备预检、Saga 失败回滚补偿或一键撤销批次快照（含原置顶态恢复）。
5. **稳态落盘、动态注入、双轨净化**：磁盘 `AGENTS.md` 受控区块仅写入**相对稳定的拓扑与目录约定**，绝不写入高频变动的阶段状态、任务进度或 `namingRule`；动态角色主线、任务契约与命名规则一律通过 `ctx.systemPrompt.context` 注入，保护 KV Cache 前缀且遵守 `Model-visible ⟺ logged`。
6. **跨插件与宿主高级扩展零强依赖软联动**：不将 `dsh-session-tools`、`dsh-git-worktree` 写入 `dependencies`；对宿主非核心 UI/命令能力（`uiSession:sessionStatus`、`sessionPanelActivities`、`conversation.session.panel.section`、`workspaceChanges`、`commands`、`sandboxPolicy`）一律通过 Cordis 可选 `inject` 动态挂载，缺失时零报错降级。
7. **需求级任务图目录共存（Local-First）**：`WorkTask DAG` 与需求清单落盘于 `<reqDir>/.workspace-hub/`（`manifest.json` + `tasks.jsonl`），可随需求目录备份、跨机拷贝或纳入 Git 版本控制；全局索引与会话归属分片存 `$DSH_HOME/workspace-hub/`。
8. **边界强校验与事件驱动同步**：所有 Host RPC 入参必须通过 Schemastery 运行时校验并返回结构化错误码；Host 状态变更统一发射单调递增 `revision` 领域事件经 SSE 推向客户端，客户端组件严禁手写轮询与直接操作 `ctx`。

---

## 2. 四层领域模型与工作流状态机

### 2.1 实体关系总览

```mermaid
erDiagram
  PRODUCT_PANEL ||--o{ REGISTERED_PROJECT : "预注册项目池"
  PRODUCT_PANEL ||--o{ REQUIREMENT : "包含需求"
  REQUIREMENT ||--o{ REQUIREMENT_PROJECT : "挂载主仓或Worktree"
  REQUIREMENT ||--o{ WORK_TASK : "拆解为无环任务DAG"
  WORK_TASK }o--o{ WORK_TASK : "blockedBy 前置依赖"
  REQUIREMENT ||--o{ MANAGED_SESSION : "单归属会话索引"
  WORK_TASK ||--o{ MANAGED_SESSION : "认领与多轮接力"
  REQUIREMENT ||--o{ ARCHIVE_BATCH : "可撤销归档批次"
```

### 2.2 需求 5+1 语义状态机（Kanban + Linear + Shape Up）

```mermaid
stateDiagram-v2
  [*] --> triage : 讨论初建 / 灵感录入
  triage --> shaping : 开始方案整理
  triage --> in_progress : 小需求直接开始开发
  shaping --> triage : 退回待整理
  shaping --> in_progress : 范围与项目明确，进入开发
  in_progress --> shaping : 范围变化，回到方案阶段
  in_progress --> in_review : 核心任务完成，进入验收
  in_review --> in_progress : 验收打回 / 补充修复
  in_review --> completed : 验收通过（保留工作区与工作树）
  triage --> canceled : 取消
  shaping --> canceled : 取消
  in_progress --> canceled : 取消
  in_review --> canceled : 取消
  completed --> in_progress : 重新打开
  canceled --> triage : 重新激活
```

| 当前阶段 | 中文名称 | 允许迁移的目标阶段 |
|---|---|---|
| `triage` | 待整理 | `shaping`、`in_progress`、`canceled` |
| `shaping` | 方案中 | `triage`、`in_progress`、`canceled` |
| `in_progress` | 开发中 | `shaping`、`in_review`、`canceled` |
| `in_review` | 验收中 | `in_progress`、`completed`、`canceled` |
| `completed` | 已完成 | `in_progress` |
| `canceled` | 已取消 | `triage` |

> **WIP 软预警策略**：`ProductPanel.wipLimit`（默认 `3`，可设为 `0` 关闭）针对 `in_progress` 列生效。超出阈值时在看板列头高亮提醒，**绝不硬性阻塞**用户或 Agent 操作（遵循 Kanban Method 引导聚焦而非官僚卡死）。

### 2.3 核心 TypeScript 类型契约（`src/shared/types.ts`）

```ts
export const HUB_SCHEMA_VERSION = 2 as const

export type RequirementStatus =
  | 'triage'
  | 'shaping'
  | 'in_progress'
  | 'in_review'
  | 'completed'
  | 'canceled'

export type PriorityLevel = 'urgent' | 'high' | 'medium' | 'low'

export type WorkTaskStatus =
  | 'pending'
  | 'in_progress'
  | 'done'
  | 'canceled'

export interface ProductPanel {
  id: string
  name: string
  /** 面板根目录（规范化绝对路径，存放需求目录与 panelRoot/AGENTS.md） */
  panelRoot: string
  /** 预注册子项目池（纯插件内维护，零入侵） */
  projects: RegisteredProject[]
  /** 自然语言命名与立项规则（仅运行时注入，绝不落盘进 AGENTS.md） */
  namingRule: string
  /** in_progress 需求列 WIP 软上限（默认 3；0 表示不提醒） */
  wipLimit: number
  /** 懒建的面板讨论区 DSH Workspace ID */
  discussionWorkspaceId?: string
  createdAt: number
  updatedAt: number
}

export interface RegisteredProject {
  id: string
  name: string
  path: string
  tags?: string[]
  note?: string
}

export interface Requirement {
  id: string
  panelId: string
  title: string
  description?: string
  status: RequirementStatus
  priority?: PriorityLevel
  tags?: string[]
  /** 需求公共产物目录（主目录，规范化绝对路径） */
  dirPath: string
  /** DSH 0.4 多目录工作区 ID（resources[0]=dirPath, resources[1..M]=projects[].mountedPath） */
  workspaceId: string
  projects: RequirementProjectRef[]
  worktreeMode: {
    enabled: boolean
    defaultBranch?: string
  }
  /** 补充性的静态 Mermaid 设计文档登记（活体执行流程图直接由 WorkTask DAG 生成） */
  planArtifacts: RequirementPlanRef[]
  /** 由 Hub 为该项目聚焦临时 Worktree 懒建的 DSH Workspace ID，供清理工作树时可选一并注销 */
  managedFocusWorkspaceIds?: string[]
  createdAt: number
  updatedAt: number
  completedAt?: number
}

export interface RequirementProjectRef {
  projectId: string
  nameSnapshot: string
  repoPath: string
  mountedPath: string
  worktree?: {
    path: string
    branch: string
    baseBranch: string
    createdByHub: boolean
  }
}

export interface WorkTaskHandoff {
  summary: string
  verification?: string
  artifacts?: string[]
  updatedAt: number
}

export interface WorkTaskDispatchMeta {
  batchId: string
  bySessionId: string
  dispatchedAt: number
  reportedRevision?: number
}

/** 需求级跨会话持久化任务节点（存放于 <reqDir>/.workspace-hub/tasks.jsonl） */
export interface WorkTask {
  /** 需求内可读短编号，如 "T-1"、"T-2" */
  id: string
  requirementId: string
  /** 乐观锁 CAS 版本号，每次变更单调递增 */
  revision: number
  title: string
  description?: string
  status: WorkTaskStatus
  priority?: PriorityLevel
  /** 绑定的子项目 ID；跨仓联调或公共设计任务可为空 */
  projectId?: string
  /** 前置阻塞任务 ID 列表（写入时强校验有向无环图 DAG） */
  blockedBy: string[]
  /** 建议修改的路径前缀（相对于项目或需求目录），用于多会话碰撞软预警 */
  writeScopes: string[]
  /** 验收条款清单 */
  acceptanceCriteria: Array<{ text: string; done: boolean }>
  /** 当前认领该任务的活跃会话 ID */
  ownerSessionId?: string
  /** 历史参与过该任务的所有会话 ID（支持多轮接力追踪） */
  sessionIds: string[]
  /** 任务完成或交接时的结构化回执 */
  handoff?: WorkTaskHandoff
  /** 仅由会话经 `task_dispatch`（autoPrompt: true）派发时记录的波次回传元数据 */
  dispatch?: WorkTaskDispatchMeta
  createdAt: number
  updatedAt: number
}

/** 派生任务视图（不落盘，实时计算） */
export interface WorkTaskView extends WorkTask {
  /** 所有 blockedBy 均已 done 且自身为 pending 时为 true */
  ready: boolean
  /** 尚未满足的前置任务 ID */
  unresolvedBlockers: string[]
  /** 与同需求其他 in_progress 任务存在 writeScopes 前缀重叠的告警列表 */
  writeScopeWarnings: Array<{ taskId: string; title: string; scope: string }>
}

export type ManagedSessionScope = 'panel-discussion' | 'requirement'
export type ManagedSessionRole = 'discussion' | 'coordinator' | 'project-focus' | 'task' | 'derived'
export type ManagedSessionSource =
  | 'hub-ui'
  | 'task-dispatch'
  | 'manual-bind'
  | 'workspace-auto'
  | 'session-tools-event'
  | 'envelope-fallback'

export interface ManagedSessionRecord {
  sessionId: string
  scope: ManagedSessionScope
  panelId: string
  requirementId?: string
  role: ManagedSessionRole
  projectId?: string
  /** 当前聚焦或派发绑定的 WorkTask ID */
  taskId?: string
  parentSessionId?: string
  /** 发起 `task_dispatch` 的父会话 ID（独立于 `parentSessionId`，不改变左右分栏结构） */
  dispatchedBySessionId?: string
  source: ManagedSessionSource
  workspaceId?: string
  boundAt: number
}

export interface SessionArchiveBatch {
  id: string
  requirementId: string
  sessionIds: string[]
  pinnedSessionIds?: string[]
  createdAt: number
  revertedAt?: number
}

export interface RepoCollisionWarning {
  repoPath: string
  projectName: string
  requirementIds: string[]
}
```

---

## 3. 双层混合持久化架构与写一致策略

### 3.1 目录布局（零第三方运行时依赖）

彻底摒弃 V1 的单一大 `store.json`，按变更频率与归属边界拆分为两层：

#### 第一层：全局注册表与索引（`$DSH_HOME/workspace-hub/`）

```text
$DSH_HOME/workspace-hub/
├── registry.json          # version: 2, panels[], requirementIndex[] (需求元信息与 dirPath/workspaceId 指针)
├── registry.json.bak      # 上一次原子写成功备份
├── sessions.json          # version: 2, sessions: Record<sessionId, ManagedSessionRecord>
├── sessions.json.bak
├── archives.json          # version: 2, archiveBatches: SessionArchiveBatch[]
└── archives.json.bak
```

- 每个分片均采用 `FileShardStore` 统一原语：串行 Promise 写锁 + `writeFile(.tmp)` → `fsync` → `copyFile(.bak)` → `rename`，主文件损坏时自动回退 `.bak` 并发告警。
- 拆分后，高频会话绑定/派生事件仅重写 `sessions.json`，任务更新绝不触碰全局分片，彻底消除写放大。

#### 第二层：需求级可移植真相源（`<reqDir>/.workspace-hub/`）

```text
<reqDir>/.workspace-hub/
├── manifest.json          # 需求元信息导出副本（仅用于导出与备份查阅，插件本身不读取）
└── tasks.jsonl            # 按行存储的 WorkTask 记录（唯一存储），Git 友好且便于跨机迁移
```

- **真相源归属**：
  - `WorkTask` 集合以 `<reqDir>/.workspace-hub/tasks.jsonl` 为**唯一真相源**；内存按需求 ID 缓存在 `TaskDagStore` 中，并附带每个需求独立的写队列。
  - `tasks.jsonl` 每行一条完整 `WorkTask` JSON（按任务 ID 排序稳定输出以减少 Git Diff 噪音，或追加后按阈值压缩）；校验强约束：
    1. 每次变更必须校验 `expectedRevision`（CAS 乐观锁，Agent 工具传入失配时返回冲突错误提示先读取最新态）；
    2. 写入 `blockedBy` 时强制运行 DFS 环检测，拒绝任何自环或有向环，并校验引用的前置任务存在且未 `canceled`；
    3. 按 `writeScopes` 规范化路径前缀计算非阻塞 `writeScopeWarnings`。
  - **目录离线容错**：若某需求目录临时被移动或不可访问，全局列表仍可从 `registry.json` 正常渲染需求卡片并标注“目录不可用”，而不会导致整个 Hub 启动失败。

### 3.2 `AGENTS.md` 受控区块瘦身契约

维持成对锚点 `<!-- dsh-workspace-hub:begin -->` / `<!-- dsh-workspace-hub:end -->` 与逐字节保留外部手写内容规则，同时按铁律 5 净化写入内容：

- **`panelRoot/AGENTS.md`**：仅写入面板 ID、根目录、预注册子项目池表格与工具指引（不再因某个需求改状态频繁重写面板根文件；**绝不写入 `namingRule`**）。
- **`<reqDir>/AGENTS.md`**：仅写入稳定的需求静态身份（面板名、需求 ID、标题、主目录路径）、关联附属子项目挂载路径/Worktree 分支表、以及「改子项目前先读其 `AGENTS.md` + 优先通过 `task_ready` / `task_handoff` 读写 `.workspace-hub/tasks.jsonl`」的协作指引。**不再写入易变的 `status` 字段**，减少 Git 脏 diff。

---

## 4. DSH 0.4 宿主适配、工作区治理与跨插件软联动

### 4.1 工作区、空草稿复用与自动标题（继承 V1 成熟实践并补强）

- 继续使用 `ctx.workspaceRegistry.environments`（`mainDirectory` / `setResources` / `unavailable`）、防同目录碰撞保护、工作区丢失一键自愈。
- 继续遵守默认不钉住预设标题（交由 DSH 自动标题生成）与 `blank === true` 空草稿复用并在 Hub 列表隐藏未开始会话（**同步修正 V1 中 `completedReqs` 漏过滤 `blank` 的缺陷**）。
- **项目聚焦工作区治理（新增）**：
  - `project-focus` 会话仍采用 `sessionController.create({ cwd: req.dirPath })` + `attachSession` 到以项目 `mountedPath` 为主目录的工作区（确保主目录为需求目录、唯一附属目录为该项目）。
  - 若 `mountedPath` 属于需求 Worktree 且该工作区是 Hub 懒建的新工作区，将其 `workspaceId` 记录进 `req.managedFocusWorkspaceIds`。
  - 当用户执行「清理工作树」时，弹窗默认提供勾选项 **「同时注销本次 Worktree 产生的临时聚焦工作区（仅移除侧栏分组，保留全部会话历史）」**，勾选后调用 `workspaceRegistry.delete(wsId)`（仅注销空壳或临时工作树聚焦工作区，绝不删磁盘与会话日志），根治 DSH 侧栏僵尸项堆积。

### 4.2 跨需求主仓碰撞防护与 Worktree Saga 补偿

1. **跨需求主仓碰撞检测（`RepoCollisionWarning`）**：
   - 在 `in_progress`（及 `in_review`）需求集合中，统计每个规范化 `repoPath` 被多少个**未开启 Worktree**（即 `mountedPath === repoPath`）的需求同时挂载。
   - 命中 `>= 2` 时，在 `HubStateSnapshot.repoCollisions`、看板卡片、需求驾驶舱与 `panel_overview` 工具返回中实时发出红标告警，并提供「一键开启 Worktree」快捷入口。
2. **多仓 Worktree 开启 Saga 事务补偿**：
   - `WorktreeBridge.enableForProjects` 逐仓调用 `ensureWorktree` 时，记录 `newlyCreatedPaths: string[]`（仅记录 `reused === false` 的新建树）。
   - 若第 $k$ 个仓库校验或建树失败，在向上抛错前自动逆序对 `newlyCreatedPaths` 执行 `removeWorktree({ worktreePath, force: true })` 回滚补偿（若回滚自身异常则写入结构化警告），彻底杜绝半途失败残留孤儿 worktree。
3. **三件套零强依赖契约保持兼容**：
   - 继续消费 `@laoyuehanni/dsh-session-tools` 的 `'session-tools/session-created'`、`'session-tools/message-sent'` 与信封正则旁路兜底；如未来事件携带可选 `taskId` 字段则自动写入 `ManagedSessionRecord.taskId`。
   - 继续消费 `@laoyuehanni/dsh-git-worktree` 的 `ctx.gitWorktreeService`（`apiVersion: 1`），以及 linked worktree 的 `<repo>/.git`（`commondir`）`sandboxPolicy.registerWritableRoot` 自动授权。
   - **跨仓 Git 就绪矩阵复用既有接口**：需求驾驶舱按需调用 `worktree.inspect` 检查所有关联 Git 仓库（Worktree 模式与主仓直挂模式均支持只读检查分支、dirty 数、ahead 数、进行中操作与冲突态）；未安装 `dsh-git-worktree` 时优雅提示并降级为仅展示目录健康度与 DSH `workspaceChanges` 摘要。

---

## 5. 多 Agent 编排闭环：5 角色 Prompt + 9 个原子工具 + 统一任务派发

### 5.1 五角色动态上下文注入（`src/host/prompt-hook.ts`）

通过 `ctx.systemPrompt.context(...)` 注册两组提供者（`interpolate: false`，利用 `RuntimeContextProjection` 去重保护 KV Cache）：

| 会话归属与角色 | 注入内容 | 核心职责约束 |
|---|---|---|
| `panel-discussion` | 讨论会话指引 +（非空时）面板 `namingRule` | 收敛目标、范围与验收标准；用 `panel_overview` 查重 → `requirement_create` 建需求 → 可选 `task_upsert` 产出初始任务；不直接改业务代码 |
| `requirement / coordinator` | 需求统筹指引 + 当前任务紧凑摘要与建议阶段提示 + 面板 `namingRule` | 维护任务和依赖，用 `task_dispatch` 派发任务（并在批次收齐、解锁下游或卡住时自动接收回传；`session_create`/`session_send` 仅用于临时协作），推进需求阶段 |
| `requirement / project-focus` | 项目会话指引（需求目录、唯一附属项目、若绑定 `taskId` 则附带任务目标/验收标准/`writeScopes`） | 只改绑定项目；动手前先调用 `task_claim`，完成后调用 `task_handoff` 写回完成说明 |
| `requirement / task` | 任务执行指引（需求目录、关联项目概览、绑定任务的目标/验收标准/`writeScopes`） | 聚焦执行并验证当前任务；不调用 `task_dispatch` 派发其他任务、不调用 `requirement_update` 推进需求阶段；完成后调用 `task_handoff` 写回说明 |
| `requirement / derived` | 需求子会话指引（所属需求、需求目录、可选绑定任务详情） | 聚焦子目标；动手前先调用 `task_claim`，完成后调用 `task_handoff` 写回结果 |

### 5.2 九个高内聚 Agent 工具（`src/host/agent-tools.ts`）

全部 `host: 'independent'`，自动经 `exec.agent?.session?.id` 推断默认 `panelId` / `requirementId` / `taskId`：

1. **`panel_overview`**（只读）：查看面板、项目列表、需求（含阶段、任务计数、仓库冲突提示）及选中需求的精简摘要（会话树、任务计数、可开始与进行中任务）。需要全量任务时调用 `task_ready({ includeAll: true })`。
2. **`requirement_create`**（写入）：创建需求（初始状态仅允许 `triage`/`shaping`/`in_progress`，默认 `shaping`；`projectIds` 可选），支持初始任务和 Worktree 选项。
3. **`requirement_update`**（写入）：更新需求标题、描述、阶段（按状态机迁移表校验）、优先级、标签、关联项目与静态 `planArtifacts`。
4. **`requirement_session_bind`**（写入）：绑定/解绑会话并强制单归属唯一性，支持显式传 `projectId: null` / `taskId: null` 清空标签。
5. **`task_upsert`**（写入）：批量创建或更新任务（更新已有任务必填 `expectedRevision`），支持 `blockedReason: null` 解除卡住，返回本次改动任务及新解锁的可开始任务。
6. **`task_ready`**（只读）：查询可开始、进行中、卡住/等依赖的任务和改动范围重叠提示；支持 `includeAll: true` 返回全量任务。
7. **`task_dispatch`**（写入）：统筹会话专用派发工具，为就绪任务开新会话、认领、记录批次派发来源（`WorkTask.dispatch` 与 `dispatchedBySessionId`）并发送任务说明，返回 `{ dispatched, failed, warnings }`。
8. **`task_claim`**（写入）：任务会话、项目会话与子会话专用认领工具，把就绪任务设为 `in_progress` 并记录负责会话。
9. **`task_handoff`**（写入）：将任务标记为 `done`（清空 `blockedReason`）或 `blocked`（保持 `in_progress` 并写入 `blockedReason`），非负责会话调用时必填 `expectedRevision`，返回新解锁的可开始任务；若该任务由会话通过 `task_dispatch` 派发，则在串行事务内按批次判定触发条件（卡住 / 解锁下游 / 批次收齐），并在事务外以 `mode: 'queue'` 自动汇总回传给发起派发的父会话（返回 `parentNotification`）。

### 5.3 半自动任务派发（Single Dispatch & Batch Fan-Out）

在需求驾驶舱的任务区，面向处于 `ready` 态的任务提供两种完全受控的人机共驾派发方式：

1. **单任务启动**：
   - 默认模式：**「打开聚焦会话」**——复用或新建绑定该 `taskId` + `projectId` 的空白草稿会话，注入任务契约上下文后直接切入聊天页，由用户决定首句措辞。
   - 可选模式：**「带任务指令一键启动」**——勾选或点击带指令启动时，创建绑定该 `taskId` 的会话，标记任务 `status = 'in_progress'` 与 `ownerSessionId`，并通过 `ctx.sessionController.prompt`（或兼容回退）投递一条结构化启动指令（引用任务 ID、目标、验收条款与 `writeScopes`），会话立即在后台开始执行。
2. **多选批量 Fan-Out（波次派发）**：
   - 用户在需求驾驶舱勾选多个 `ready` 任务，点击「批量派发」；
   - 弹窗预检选定任务之间的 `writeScopes` 是否重叠（有重叠时高亮提示，由用户确认继续或取消重叠项）；
   - 确认后依次为每个选中任务创建隔离会话（按各自 `projectId` 路由到对应聚焦工作区或需求工作区）、标记 `in_progress` 并投递任务启动指令，用户留在工作台通过 Attention Bar 监控并行进展。
   - **波次回传闭环（仅限会话 `task_dispatch` 派发）**：由统筹会话通过 `task_dispatch`（`autoPrompt: true`）派发的批次任务在卡住、解锁新下游任务或整批收齐时，Host 以 `[Workspace Hub · 派发任务进度回报]` 排队回传汇总进展给发起派发的父会话（UI 手动派发不触发）；Host 依然**绝不**自动无人值守拉起下一波任务，由统筹会话审视产出后再决定继续派发或停下向用户汇报。

---

## 6. Host-Client 通信协议：Schemastery 强校验 RPC + SSE 实时同步

所有路由继续挂载于 DSH 0.4 官方共享通道 `ctx.connection.fetch.register`（天然兼容 Web HTTP 与 Electron Desktop IPC，宿主强制校验 `peer.principal.kind === 'owner'`）。

### 6.1 统一强校验 RPC 通道：`POST /api/workspace-hub/rpc`

- 使用 `@deepseek-ai/schemastery` 为每个 RPC action 定义严格的运行时校验 Schema，**拒绝非法字段与畸形入参**（返回 `400 bad-request` + 字段级错误信息）。
- 引入结构化领域异常基类 `HubDomainError(code, httpStatus, message, details?)`，彻底淘汰 V1 依赖正则匹配英文错误消息字符串的分类逻辑。
- V2 RPC Action 清单：
  - **状态与健康**：`state.get`（快速内存索引快照，**不做全量磁盘探测**）、`requirement.inspectHealth`（按需单需求目录与工作区健康检查）、`requirement.inspectChanges`（按需汇总该需求跨仓 Git 状态与活跃会话 `workspaceChanges` 摘要）
  - **面板**：`panel.create` / `panel.update` / `panel.delete` / `panel.discussionSession`
  - **需求**：`requirement.create` / `requirement.update` / `requirement.delete`（仅删 Hub 元数据）/ `requirement.rebuildWorkspace`
  - **任务 DAG**：`task.list` / `task.upsert` / `task.delete` / `task.handoff` / `task.dispatch`（单任务或批量 Fan-Out）
  - **会话**：`session.create` / `session.bind`（支持 `projectId: null` / `taskId: null`）/ `session.archive` / `session.unarchive`
  - **工作树**：`worktree.inspect` / `worktree.enable` / `worktree.clean`（支持 `deleteManagedFocusWorkspaces?: boolean`）
  - **产物与宿主目录**：`artifacts.list` / `artifacts.read` / `artifacts.create` / `host.directories`

### 6.2 实时增量事件流：`GET /api/workspace-hub/events`（SSE）

```ts
export interface HubDomainEvent {
  /** 单调递增服务端序列号（SSE id 字段） */
  rev: number
  timestamp: number
  kind:
    | 'snapshot.reset'
    | 'panel.changed'
    | 'panel.deleted'
    | 'requirement.changed'
    | 'requirement.deleted'
    | 'tasks.changed'
    | 'session.changed'
    | 'session.removed'
    | 'archive.changed'
    | 'capabilities.changed'
  panelId?: string
  requirementId?: string
  payload?: unknown
}
```

- **实现机制**：`ctx.connection.fetch.register` 声明 `methods: ['GET']`，返回 `Content-Type: text/event-stream; charset=utf-8` 的 `ReadableStream`，连接建立即刻推送当前 `rev` 握手帧，定时心跳保活，请求 `request.signal` abort 时自动注销监听器。
- **断线恢复**：客户端重连时附带 `Last-Event-ID`（或 query `?since=<rev>`）；若落后在内存环形缓冲区（默认最近 200 条）内则增量补发，超出则下发 `snapshot.reset` 触发一次全量对齐。
- **触发源覆盖**：UI 操作、Agent 工具调用、`SessionBridge` 自动收编/删除、`gitWorktreeService` 热插拔、斜杠命令变更，全部通过统一的 `HubEventBus` 广播，实现毫秒级界面同步。

---

## 7. 前端工作台与 DSH 0.4 全链路界面融合

### 7.1 客户端分层架构（拆解巨石组件）

将 V1 单体 1864 行的 `WorkbenchPage.tsx` 彻底解耦为清晰分层目录：

```text
src/
├── shared/                       # Host 与 Client 共享的纯逻辑与类型（消除重复手写）
│   ├── types.ts                  # V2 完整领域与 wire 类型
│   ├── rpc-schema.ts             # Schemastery RPC 入参校验定义
│   ├── dag.ts                    # DAG 环检测、拓扑分层、Ready 计算、writeScope 重叠检测
│   ├── session-tree.ts           # 会话父子树构建纯函数
│   ├── naming.ts                 # 目录名清洗与分支名 slugify（前后端唯一实现）
│   └── mermaid.ts                # 轻量零依赖 Mermaid flowchart/gantt 解析器
├── host/
│   ├── errors.ts                 # 结构化 HubDomainError 错误体系
│   ├── event-bus.ts              # 单调 rev 领域事件总线与 SSE 环形缓冲
│   ├── storage/
│   │   ├── shard-store.ts        # 原子写 + .bak + 串行队列分片存储原语
│   │   ├── registry-store.ts     # 全局 registry / sessions / archives 三分片管理
│   │   └── task-store.ts         # <reqDir>/.workspace-hub/ manifest + tasks.jsonl 管理
│   ├── services/
│   │   ├── panel-service.ts
│   │   ├── requirement-service.ts
│   │   ├── task-service.ts       # DAG 校验、CAS、Fan-Out 编排、Handoff
│   │   └── delivery-service.ts   # 跨仓 Git 状态 + workspaceChanges 聚合
│   ├── dsh-adapter.ts            # DSH 0.4 Workspace / Session / Projection / Deliverables 适配
│   ├── worktree-bridge.ts        # Worktree 软联动 + Saga 补偿 + Sandbox .git 授权
│   ├── session-bridge.ts         # session-tools 事件 + 信封兜底 + session-deleted 清理
│   ├── agents-md.ts              # 瘦身后的受控区块同步
│   ├── prompt-hook.ts            # 4 角色动态上下文 + 命名规则注入
│   ├── agent-tools.ts            # 7 个 Agent 工具注册
│   ├── commands.ts               # /hub 与 /task 斜杠命令注册（可选注入 ctx.commands）
│   └── routes.ts                 # Schemastery RPC 路由 + SSE 事件流路由
└── client/
    ├── index.ts                  # 插件入口：全量可选注入（slots / uiSession / sessionPanel / commands 等）
    ├── api.ts                    # RPC 客户端 + SSE EventSource/Stream 订阅器
    ├── store/
    │   └── hub-store.ts          # React-free Observable Store（合并 SSE 增量 + DSH sessionStatus）
    ├── locales.ts                # 中英双语词典
    ├── styles/                   # CSS Modules（严格使用 DSH --dsw-alias-* / --dsw-specific-* Tokens）
    ├── components/
    │   ├── AttentionBar.tsx      # 顶栏全局注意力与阻塞收件箱
    │   ├── SessionStatusDot.tsx  # 统一会话实时态指示器（running/attention/failed/unread）
    │   ├── ChatRequirementCard.tsx # Chat 页 ui-session-panel 需求上下文停靠卡
    │   └── Checkbox.tsx
    ├── views/
    │   ├── KanbanBoardView.tsx   # 面板级需求看板（含 WIP 软预警、碰撞提示、拖拽流转）
    │   ├── RequirementCockpit.tsx# 需求驾驶舱（任务 DAG、跨仓就绪矩阵、会话树、产物抽屉）
    │   ├── TopologyView.tsx      # 双模拓扑图（需求 4 层拓扑 + 面板跨需求共享仓冲突图）
    │   └── PlanDiagramView.tsx   # 活体任务 DAG 流程图/时间线 + 静态 Mermaid 文档双模视图
    └── modals/
        ├── PanelSettingsModal.tsx
        ├── CreateRequirementModal.tsx
        ├── TaskEditModal.tsx
        ├── FanOutModal.tsx
        ├── BindSessionModal.tsx
        └── WorktreeModal.tsx
```

### 7.2 顶栏全局注意力中心（`AttentionBar`）

- 客户端可选注入 `uiSession` 与 `uiSession:sessionStatus`（缺失时平滑降级为仅基于 Host `running` 布尔态）。
- 实时聚合当前面板（或全部面板）中所有托管会话的状态，以紧凑胶囊常驻工作台顶栏：
  - 🔴 **待人工处理（Attention）**：`pendingInteraction !== undefined`（等待审批 / 等待回答），点击直跳对应会话；
  - 🟠 **异常 / 风险**：`completionFailed === true` 会话 + `repoCollisions` 跨需求同主仓碰撞警告；
  - 🔵 **执行中（Running）**：当前活跃运行的 Agent 总数，展开下拉可秒切任意运行中会话；
  - 🟢 **已完成待查看（Unread）**：`completionUnread === true` 的会话，提示及时验收。

### 7.3 四大核心视图设计

1. **看板视图（`KanbanBoardView`，面板默认总览）**
   - 左侧精简产品面板切换器 + 面板立项讨论区入口；右侧主区域呈现看板列：`待塑形 (triage/shaping)` ｜ `实施中 (in_progress, 显示 N/WIP)` ｜ `待验收 (in_review)` ｜ `已完结 (completed, 可一键展开/折叠)`。
   - 需求卡片紧凑展示：标题、优先级色标、关联子项目胶囊、**任务完成进度条（如 `4/7`）**、实时会话脉搏/阻塞红点、Worktree 标志与主仓碰撞警示。
   - 支持拖拽卡片跨列变更状态、按子项目/标签/关键字筛选；点击卡片进入该需求的「需求驾驶舱」。
2. **需求驾驶舱（`RequirementCockpit`）**
   - **顶部**：返回看板面包屑 + 阶段流转条（6 态切换）+ 需求目录复制 + Worktree 开关/清理 + 批量归档/撤销。
   - **任务执行区（Task Board & List）**：按状态或子项目分组展示 `WorkTaskView`（高亮 `ready` 任务与 `writeScopeWarnings`）；支持内联新建/编辑、勾选验收条款、单任务「开会话 / 一键带指令启动」以及多选 **批量 Fan-Out**；点击已完成任务展开结构化 `handoff` 交付回执。
   - **跨仓交付就绪矩阵（Delivery Readiness Matrix）**：展示每个关联子项目的挂载路径、分支、Worktree 状态、未提交数、Ahead 数、冲突/进行中操作状态，以及关联活跃会话的 DSH `workspaceChanges` 变更文件数/增删行汇总（按需加载，支持点击刷新与跳转对应会话右侧文件栏）。
   - **会话血缘区**：分栏展示「需求统筹会话」与「关联子会话树（聚焦/派生）」，每行自带实时 `SessionStatusDot`、所属任务标签、所属项目标签（可清空）与解绑操作。
   - **公共产物区**：目录树浏览、工作台内只读抽屉预览（`MarkdownText` / `FenceCodeBlock`）及跳转会话右侧栏。
3. **活体关系拓扑图（`TopologyView`）**
   - **需求内视图**：四层 SVG 有向图（`需求 → 子项目 → 任务 → 会话`），虚线表达会话派发血缘，高亮 `writeScope` 重叠节点与路径异常目录；点击节点可筛选或直跳聊天。
   - **面板全景视图（新增）**：`活跃需求 × 预注册子项目池` 关系图，直观高亮被多个非 Worktree 需求共同引用的冲突仓库。
4. **活体计划图（`PlanDiagramView`）**
   - **活体 DAG 模式（默认）**：基于当前需求的 `WorkTask` 与 `blockedBy` 实时渲染分层 SVG 流程图，节点自带状态着色（灰=Pending/青=Ready/蓝=InProgress/红=Blocked/绿=Done）、子项目副标题与活跃脉搏，**点击节点直接定位任务或跳转负责会话**。
   - **静态 Mermaid 文档模式**：保留零依赖原生 SVG `flowchart`/`gantt` 渲染器，用于预览架构设计图与排期文档，超纲语法平滑回退源码视图。

### 7.4 Chat 对话页融合与斜杠命令（全量可选注入平滑降级）

1. **`conversation.session.panel.section`（「需求上下文」停靠卡）**：
   - 在 DSH Chat 视图右侧 Session Panel 注册 `id: 'workspace-hub'`、`order: 50` 区块；非 Hub 托管会话返回 `null` 自动隐藏。
   - 紧凑呈现：所属面板与需求名 + 阶段徽章、当前会话关联任务与验收条款勾选、**同需求兄弟会话快捷切换列表（带实时 `running/attention/failed/unread` 灯）**、公共产物快捷入口、一键「回到工作台驾驶舱」。
2. **`ctx.sessionPanelActivities`（Session Dynamic Island 动态岛联动）**：
   - 当当前对话为需求统筹会话且同需求存在正在运行或待人工处理的子会话时，在 Chat 顶栏动态岛上报同需求并行会话活跃态（`running` / `attention`），不离开当前对话即可感知并行子 Agent 脉搏。
3. **斜杠命令（`ctx.commands`，Host 端可选注册）**：
   - `/hub`：零模型耗时直接输出当前会话所属需求概览、阶段、关联项目、跨仓碰撞警告与 Ready 任务列表；
   - `/task [ready|done <id>|add <title>]`：快速查看就绪任务、标记完成或新增任务。

---

## 8. 分期实施与验收路线图（M1 → M2 → M3）

每完成一个里程碑均须满足 `pnpm run typecheck && pnpm run check:decisions && pnpm run build:all && pnpm test` 全绿，并同步更新双语文案（`locale/en.json`、`locale/zh.json`、`src/client/locales.ts`）与 README/DETAIL 文档。

| 里程碑 | 范围与核心交付 | 验收标准 |
|---|---|---|
| **M1：领域底座、双层存储与实时通道** | ① 落盘 `src/shared/`（V2 类型、Schemastery RPC Schema、DAG/命名/树纯函数）；<br>② 实现双层存储（`registry/sessions/archives` 三分片 + `<reqDir>/.workspace-hub/` 清单与 `tasks.jsonl`）；<br>③ 重构 Host 分层 Service + 结构化错误码 + SSE 推送总线 + Worktree Saga 补偿 + 瘦身 `AGENTS.md` + 7 个 Agent 工具 + 4 角色 Prompt；<br>④ 搭建前端 `HubClientStore` 并彻底拆解 `WorkbenchPage.tsx`；<br>⑤ 补齐完整单元测试（DAG 环检测/CAS/writeScopes、双层存储、Saga 补偿、SSE、7 工具、4 角色 Prompt）。 | 全量单测与类型检查全绿；Agent 调工具变更需求/任务后，前端经 SSE 自动同步无需刷新；V1 已知 5 项缺陷全部根治。 |
| **M2：看板总览、注意力中心与 Chat 侧翼** | ① 上线面板级 `KanbanBoardView`（含 5+1 状态列、拖拽流转、WIP 软预警、跨需求主仓碰撞红标）；<br>② 接入 `uiSession:sessionStatus`，上线顶栏 `AttentionBar`；<br>③ 重构 `RequirementCockpit`（内嵌任务看板与交付回执）、升级双模 `TopologyView` 与活体 `PlanDiagramView`；<br>④ 注册 DSH Chat `ui-session-panel` 需求上下文停靠卡与 `sessionPanelActivities` 动态岛联动。 | DSH 0.4 Web 隔离实例端到端验收通过：看板全流程、阻塞提示点击秒跳、Chat 页侧翼无缝切换兄弟会话；缺失可选宿主服务时零报错降级。 |
| **M3：半自动 Fan-Out、跨仓验收与斜杠命令** | ① 上线单任务「带指令一键启动」与多选「批量 Fan-Out（含 writeScopes 碰撞预检）」；<br>② 集成 DSH `workspaceChanges` 与 `dsh-git-worktree` 打造需求驾驶舱「跨仓交付就绪矩阵」；<br>③ 清理工作树弹窗支持一并注销由 Hub 懒建的临时聚焦工作区（保留会话日志）；<br>④ 注册 `/hub` 与 `/task` 斜杠命令并完成三件套联合端到端验收。 | 完整跑通「立项讨论 → 建需求拆 DAG → 批量 Fan-Out 并行多仓开发 → 跨仓就绪矩阵验收 → 归档/安全清理」全闭环，且将本提案 ADR 迁移为 `implemented`。 |
