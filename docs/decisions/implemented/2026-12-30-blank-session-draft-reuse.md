# DR: 新建会话复用空白草稿并在列表隐藏未开始会话

Status: implemented

## Problem

Workspace Hub 的「新建讨论会话」「新建会话」每次点击都调用 `sessionController.create({ workspaceId })` 新建一个 DSH 会话，即便用户没有发送任何消息，也会立即产生一条绑定了工作区的新会话并显示在 Hub 列表与 DSH 侧栏中。连续误点或探索后，会产生大量同名的「幽灵会话」，既污染列表也难以区分。DSH 自身的新建会话行为并非如此：它在同一工作区中查找 `sessionListMetadata.blank === true` 的空白会话并复用（`sessionId` 传入 Host 的 `create`），且侧栏只展示当前选中的空白会话。

## Decision

`HubController.createPanelDiscussionSession` 与 `createRequirementSession` 在调用方未显式指定标题时，先从目标工作区中寻找可复用的空白会话：

- 依据 DSH 的 `sessionListMetadata.blank`（收集到 `SessionRuntimeInfo.blank`）判断会话尚未开始任何 turn；
- 跳过已归档、已被用户 `rename()` 钉住标题的空白会话（避免复用出旧固定标题）；
- 讨论会话要求绑定记录属于当前面板讨论区或未绑定；需求会话要求绑定记录属于同一需求、同一 role 与 projectId，未绑定时自动补绑；
- 命中则直接返回该会话，不再新建。

Hub 前端在讨论区、需求会话树与需求会话计数中过滤 `sessionRuntime[sessionId].blank === true` 的会话；首次 turn 开始后 `blank` 变为 false，会话自然出现在列表中。点击新建仍会打开 DSH 的空白会话页，这是 DSH 渲染聊天输入区的前提。

## Alternatives considered

- **完全延迟到首条消息发送后再创建会话** —— DSH 的聊天输入区依附于已存在的 Session（`uiWorkspace.openSession(sessionId)`），Hub 面板无法直接打开无 Session 的编辑态；要这样做需自建输入框并通过 DSH 发送接口创建会话，复杂且偏离 DSH 原生草稿流程。
- **每次新建后自动删除空会话** —— 会话是用户资产，自动删除具破坏性且可能与其他窗口或 DSH 侧栏的引用冲突；复用与隐藏已足够消除堆积。
- **在 Hub 列表保留空白会话并标为「新会话」** —— 每次点击仍会看到新的一行，无法解决用户对幽灵会话的直观感受；隐藏并在开始时自动出现更符合 DSH 侧栏「仅当前 blank 可见」的体验。

## Consequences

- 重复点击新建只会复用同一个空白草稿，不再累积新会话；第一个点击仍会创建一个空白会话（DSH 原生语义）。
- 历史遗留的空白会话（尤其是带旧固定标题的）不会消失，也不会被复用；它们从 Hub 列表隐藏，可通过 DSH 的归档/清理机制处理。
- 会话在第一条 turn 开始前不出现在 Hub 列表中；开始后重新进入 Hub 页面即可看到带自动标题的会话。
