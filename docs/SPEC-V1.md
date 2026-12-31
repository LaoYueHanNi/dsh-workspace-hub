# `@laoyuehanni/dsh-workspace-hub` 产品与架构完整规格书（V1 定稿）

> **目标包名**：`@laoyuehanni/dsh-workspace-hub`
> **目标宿主**：`@deepseek-ai/dsh ^0.4.0-rc.1`（纯 0.4 原生多目录工作区，`platform: web`，兼顾 Electron Desktop 连接桥）
> **运行环境**：Node `>= 22.19`（与 DSH 0.4 兼容），零运行时第三方依赖（所有 `@deepseek-ai/*` 为 `import type`，浏览器端共享库由 Web Shell 冻结模块表 `PLATFORM_MODULES` 提供）
> **定稿依据**：已对照 `deepseek-harness`（`0.4.0-rc.1`）及 `@laoyuehanni/dsh-session-tools`、`@laoyuehanni/dsh-git-worktree`、`@laoyuehanni/dsh-token-usage` 源码逐项核实修订。

---

## 1. 背景与六条架构铁律

### 1.1 六条不可违背的铁律

1. **面板零入侵原则**：产品面板（Panel）与预注册子项目池完全由插件自身维护，新建面板或登记子项目**绝不**在 DSH 中自动创建任何 Workspace。
2. **按需求懒建 0.4 多目录工作区**：仅在创建「需求（Requirement）」时创建 1 个 DSH 0.4 多目录 Workspace——主目录（`resources[0]`）为需求专属公共产物目录 `dirPath`，附属目录（`resources[1..M]`）为勾选的子项目挂载路径（主仓或隔离工作树路径）。
3. **会话单归属唯一性**：任意 `sessionId` 最多归属 1 个需求（或 1 个面板讨论区），杜绝多对多混乱。
4. **保守生命周期**：需求完结仅置 `status = 'completed'`，**绝不自动注销工作区、绝不自动归档会话、绝不自动删除 Git Worktree**；归档会话与清理工作树均为显式按钮操作，归档须保存批次快照支持一键撤销（连同原置顶状态还原）。
5. **上下文与命名规则双轨分离**：项目拓扑、挂载路径与产物约定写入 `AGENTS.md` 受控区块；自然语言命名规则**不落盘**进 `AGENTS.md`，仅通过运行时 `ctx.systemPrompt.context(...)` 动态注入（遵守 `Model-visible ⟺ logged` 且保护 KV Cache 前缀）。
6. **三件套零强依赖软联动**：不将 `@laoyuehanni/dsh-session-tools` 或 `@laoyuehanni/dsh-git-worktree` 写入 `dependencies`；运行时通过 Cordis 事件订阅与可选服务探测动态点亮高级能力，缺失时零报错降级。

---

## 2. 领域模型与持久化设计

### 2.1 存储与原子写

账本存放于 `$DSH_HOME/workspace-hub/`（解析优先级：`ctx.profileContext?.home` → `process.env.DSH_HOME` → `path.join(os.homedir(), '.dsh')`）：

- `store.json`：UTF-8 JSON 主状态文件，原子写流程为 `writeFile(store.json.tmp)` → `fsync` → 保留上一次有效副本为 `store.json.bak` → `rename` 覆盖。
- `store.json.bak`：上一成功落盘备份；启动读主文件解析失败时自动回退 `.bak`。
- `StoreManager` 内部维护串行写队列（Promise mutex），保证高频并发事件与 UI 操作不产生写覆盖。

### 2.2 核心模型（`src/types.ts`）

- `WorkspaceHubStore`：`version: 1`、`panels: ProductPanel[]`、`requirements: Requirement[]`、`sessions: Record<string, ManagedSessionRecord>`、`archiveBatches: SessionArchiveBatch[]`。
- `SessionArchiveBatch`：记录 `id`、`requirementId`、`sessionIds`、**`pinnedSessionIds?: string[]`**（撤销归档时连同原置顶状态还原）、`createdAt`、`revertedAt?`。
- `Requirement`：支持 `status: 'active' | 'completed'`、`dirPath`、`workspaceId`、`projects: RequirementProjectRef[]`、`worktreeMode`、`planArtifacts: RequirementPlanRef[]`。

---

## 3. DSH 0.4 宿主适配层（`src/host/dsh-adapter.ts`）

严格遵循 DSH `0.4.0-rc.1` 源码契约：

- **1:1 Environment 操作**：
  - 主目录读取：`ctx.workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId)`；
  - 附属目录同步：`ctx.workspaceRegistry.environments.setResources(ws.defaultEnvironmentId, resources)`，其中元素为 `{ kind: 'dir', path: string }`（非裸 `string[]`）。写入前做 `fs.realpath` 规范化去重与新增目录存在性过滤，避免触发 `EnvironmentResourcesInvalidError`；
  - 目录健康探测：`ctx.workspaceRegistry.environments.unavailable(resources)`；
  - 实时生效语义：修改 `Environment.resources` 不改变已有会话的起始 `cwd`，但已有跟随该 Environment 的会话会在下一轮 turn 开始时自动获得新附属目录；
  - **工作区防碰撞保护**：因 `workspaceRegistry.create(path)` 在同主目录已有 Workspace 时会直接返回旧 Workspace 且不改标题，建需求/建讨论区前先检查 `findByMainDirectory(dirPath)`；若命中已有工作区则记录警告并在创建新工作区后统一通过 `ws.setTitle(title)` 设置标题；
  - **工作区丢失自愈**：若 `workspaceRegistry.get(req.workspaceId)` 返回 `undefined`，前端提示「工作区已丢失」并提供一键「重建工作区」操作。
- **会话创建与批量归档**：
  - 创建会话：`ctx.sessionController.create({ workspaceId })`（禁止同时传 `cwd`）；仅当调用方显式提供标题时才通过 `ctx.get('sessionTitle')?.rename(session, title)` best-effort 写入，默认不预设标题，交由 DSH 自动会话标题机制与用户重命名，避免以固定前缀钉住（pin）标题导致自动标题失效；
  - 空草稿复用：创建讨论/需求会话前先查目标工作区中由 DSH `sessionListMetadata.blank` 判定为未开始（未启动任何 turn）且未被用户标题钉住的会话，命中则复用（未绑定时补绑），不重复新建；Hub 列表隐藏 `blank` 会话，首次对话开始后才显示，与 DSH 原生「新会话」复用语义一致；
  - 项目聚焦会话工作区：DSH 的 Environment 属于 Workspace，需求工作区挂载全部子项目，因此 `project-focus` 会话不再创建在需求工作区。为满足「需求公共产物目录仍是主目录、只把本次点击的项目作为唯一附属目录」：会话以需求 `dirPath` 为 `cwd` 创建，再挂到以该项目 `mountedPath` 为主目录的项目工作区（复用或懒建，不修改已有项目工作区目录），使 DSH `session-environment` 的「其余目录」= 项目工作区目录（通常仅该项目）而主目录仍是需求目录；只复用该项目工作区中已绑定到同一需求的空白草稿（不收养无关的未绑定空白会话）；统筹会话仍使用需求多目录工作区；
  - 批量归档：逐条调用 `workspaceRegistry.archiveSession(id, { stopActivity })`；捕获 `WorkspaceActiveSessionError` 归入 `skippedActive` 列表而不中断其余闲置会话归档；支持前端勾选「停止运行中任务并归档」；记录归档前已置顶会话并在撤销归档（`unarchiveSession`）时一并调用 `pinSession` 恢复；
  - 监听 `workspace/session-deleted` 自动清理已被用户永久删除的失效会话绑定。

---

## 4. `AGENTS.md` 受控区块与运行时提示词注入

### 4.1 `AGENTS.md` 受控区块（`src/host/agents-md.ts`）

- 成对锚点：`<!-- dsh-workspace-hub:begin -->` 与 `<!-- dsh-workspace-hub:end -->`。
- 幂等规则：不存在则新建；包含完整成对锚点则仅替换区间内容并逐字节保留外部人工内容；无锚点则末尾追加；仅有半边锚点或顺序异常则跳过写入并告警。
- `panelRoot/AGENTS.md`：写入产品面板信息、子项目池表格、活跃需求清单与工具提示；**绝不写入 `panel.namingRule`**。
- `<reqDir>/AGENTS.md`：写入需求信息、关联子项目挂载路径/工作树分支表、公共产物与 Mermaid 登记约定；并因 DSH 0.4 不自动加载附属子项目 `AGENTS.md`，明确提示 Agent 在修改任一附属子项目前先阅读对应挂载目录下的 `AGENTS.md`。

### 4.2 命名规则运行时动态注入（`src/host/prompt-hook.ts`）

- 通过 `ctx.systemPrompt.context(...)` 注册两个动态上下文提供者（读取 `AssembleContext.session?.id`）：
  - `scope === 'panel-discussion'`：始终注入会话主线（不是编码开发会话；用 `panel_overview` → `requirement_create` 创建需求并在 `projectIds` 绑定项目 → 把分析结论写入 `description` / `planArtifacts`，不因缺少任务编号/分支名推迟立项，不直接改代码/提交/部署），与 `panel.namingRule`（非空时）独立生效；
  - `scope === 'requirement' && role === 'coordinator'`：始终注入需求统筹主线（需求已立项；用 `requirement_update` 维护描述/状态/项目与 `planArtifacts`，不重复创建已有需求，不处理无关需求；优先通过 `session_create` / `session_send` 派发到项目聚焦或派生子会话，直接改项目前读取该项目 `AGENTS.md` 且不超出关联项目范围），若 `panel.namingRule` 非空再叠加命名规则注入；
  - `scope === 'requirement' && role === 'project-focus'`：注入项目聚焦会话上下文（需求 ID/标题、需求产物目录、聚焦项目 ID/名称/挂载路径，提示跨项目改动交给统筹或派生子会话）；
  - 其余会话返回空，零额外 token 消耗；
- 利用 `RuntimeContextProjection` 的 `deepEqualJson` 去重机制，内容未变更时不重复落盘消息、完整保留 KV Cache 前缀；用户修改 `namingRule` 后下一 step 立即生效。

---

## 5. 三插件协作契约（零强依赖软联动）

### 5.1 与 `@laoyuehanni/dsh-session-tools` 联动（`src/host/session-bridge.ts`）

- **通道 1（Cordis 实时事件）**：订阅 `session-tools/session-created`（及 `session-tools/message-sent`）；若父会话归属某需求，自动将子会话入账（`role = 'derived'`, `parentSessionId`, `source = 'session-tools-event'`），保持单归属唯一性，并按规范化 `cwd` 前缀匹配自动填充 `projectId`。若父会话为 `panel-discussion` 且 `workspaceId` 命中某需求，同样收编并保留 `parentSessionId`。
- **通道 2（旁路兜底）**：
  - 监听 `'session/created'`：新会话 `workspaceId` 命中某需求且未登记时自动入账（`role = 'coordinator'`, `source = 'workspace-auto'`）；
  - 监听 `'agent/inbox/inserted'` 与 `'session/event'`（`user/message` 且 `source.kind === 'user'`）：用健壮正则 `/^\[来自会话「([^\r\n]+)」\(([^\r\n()]+)\)\](?:\r?\n\r?\n|\r?\n|$)/u` 提取 `fromSessionId`，命中已归属需求的父会话时补齐归属、`parentSessionId`、`role = 'derived'`、`source = 'envelope-fallback'` 及 `projectId`。

### 5.2 与 `@laoyuehanni/dsh-git-worktree` 联动（`src/host/worktree-bridge.ts`）

- 通过 `ctx.inject(['gitWorktreeService'], ...)` 与实时 `ctx.get('gitWorktreeService')` 动态响应服务启停（`apiVersion === 1`）。
- 契约补强：
  - `inspectWorktree` 除 `exists`、`dirty`/`uncommittedCount`、`ahead?: number` 外，同时透出 `inProgressOp?: 'merge' | 'rebase' | 'cherry-pick' | 'revert'` 与 `conflicted?: boolean`；
  - `ensureWorktree` 拒绝将主仓当前已检出的分支路径伪装为隔离工作树返回；
  - 跨需求冲突检查：`worktree/inspect` 标注分支是否已被其他需求或 worktree 占用；
  - **多目录 Sandbox `.git` 写授权**：可选注入 `['fs', 'sandboxPolicy']`，对工作树模式需求的活跃会话自动为每个附属 linked worktree 解析主仓 `<repo>/.git`（common git dir）并调用 `ctx.sandboxPolicy.registerWritableRoot(session, commonGitDir)`（去重），Windows 受限沙箱下返回可读告警；
  - 服务缺失时工作树模式开关置灰并附提示，其余全部功能 100% 正常可用。

---

## 6. Agent 工具规格（`src/host/agent-tools.ts`）

通过 `ctx.tools.register(...)` 注册 4 个全局工具（`host: 'independent'`），执行上下文经 `exec.agent?.session?.id` 推断默认 `panelId` / `requirementId`：

1. `panel_overview`（只读）
2. `requirement_create`（写入）
3. `requirement_update`（写入）
4. `requirement_session_bind`（写入，强制单归属唯一性，不静默覆盖）

---

## 7. Host-Client 通信通道（`src/host/routes.ts`）

采用 DSH 0.4 官方推荐的 **`ctx.connection.fetch.register`** 挂在 `/api` 共享通道（天然兼容 Web HTTP 与 Electron Desktop IPC，且宿主强制校验 `peer.principal.kind === 'owner'`）：

- `POST /api/workspace-hub/rpc`：强类型 JSON RPC 调度器，统一承载全部动作：
  - `state.get`
  - `panel.create` / `panel.update` / `panel.delete` / `panel.discussionSession`
  - `requirement.create` / `requirement.update` / `requirement.rebuildWorkspace`
  - `session.create` / `session.bind` / `session.archive` / `session.unarchive`
  - `worktree.inspect` / `worktree.enable` / `worktree.clean`
  - `artifacts.list` / `artifacts.read` / `artifacts.create`
  - `host.directories`
- `GET /api/workspace-hub/state`：便捷只读快照路由。
- 前端优先走 `window.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch` 访问相对路径 `api/workspace-hub/rpc`。

---

## 8. 前端工作台与三视图（`src/client/`）

- **唯一入口**：成对注册 `ctx.slots.inject('sidebar.panellist', ...)` 与 `ctx.slots.inject('main', ...)`（共用同一 `MainPanelId`），组件严禁直接接触 `ctx`；样式采用 `*.module.css` + DSH `--dsw-alias-*` / `--dsw-specific-*` Tokens；双语文案通过 `src/client/locales.ts` 注册至 `ctx.locale`。
- **公共产物双路径预览**：
  1. 工作台内点击产物名直接打开轻量**只读预览抽屉**（复用 `ui-primitives/client` 的 `MarkdownText` / `CodeBlock`，零依赖，无内置编辑器）；
  2. 需求存在会话时提供「在会话右侧栏打开」按钮：先 `ctx.uiWorkspace.openSession(sessionId)` 切回会话，再 `ctx.sidebarRight.openResource('dsh-resource://file/session/<id>/<encodedPath>')`。
- **目录选择**：复用宿主 `ctx.uiWorkspace.pickDirectory()` / `listDirectory()` / `createDirectory()`。
- **三视图**：
  1. **列表视图**：左右分栏，面板讨论区、需求列表、附属子项目卡片（含目录丢失标黄与工作树分支标记）、独立的「需求会话」栏（仅 `coordinator`）与其下「关联子会话」栏（`project-focus` / `derived` 等，父子缩进）、公共产物区。
  2. **关系拓扑图（`TopologyGraph.tsx`）**：纯 SVG 三层有向图（需求 → 子项目 → 会话），虚线箭头表达 `parentSessionId → childSessionId` 派发链路，悬停高亮上下游，点击会话直跳聊天、点击子项目筛选会话。
  3. **流程图 / 甘特图（`PlanDiagram.tsx`）**：零第三方大包——自研轻量原生 SVG 渲染器，专攻 Mermaid `flowchart`/`graph`（LR/TD/TB/RL/BT 节点/边标签/子图分层布局）与 `gantt`（section/任务条/里程碑/日期轴），贴合 DSH 主题 Tokens，支持缩放与拖拽平移；遇复杂超纲语法无缝回退展示 `CodeBlock` 源码视图。
