# DR: 不再为新建会话预设固定标题，交由 DSH 自动命名

Status: implemented

## Problem

插件创建面板讨论会话时写入 `[面板名] 立项讨论`，创建需求会话时写入 `[统筹] 需求名` 或 `[项目名] 需求名`。DSH 的 `sessionTitle.rename()` 会把标题记录为 `source.kind === 'user'` 的用户固定标题：后续用户消息不再触发自动标题生成，所有新建会话同名，用户无法从标题区分会话，也失去了模型根据对话内容生成标题的能力。

## Decision

`HubController.createPanelDiscussionSession` 与 `createRequirementSession` 默认不传标题，仅在调用方显式提供非空 `title` 时调用 DSH 的 `rename()`。未显式指定时，会话标题完全由 DSH 的会话标题服务负责（启用“随对话更新的标题”时由模型生成，否则回退为第一条用户消息的确定性摘要）；用户仍可在 DSH 会话列表手动重命名。

## Alternatives considered

- **保留固定前缀并附加时间戳/序号区分** —— 仍然通过 `rename()` 写入用户标题，钉住后 DSH 自动标题永远不会更新，只是把“同名”换成“不可读”。
- **在 Workspace Hub 新建按钮旁增加标题输入框** —— 可以让用户在创建时命名，但讨论/需求场景下多数用户希望直接开始对话，输入框增加操作成本；用户需要自定义时可在创建后通过 DSH 侧栏或显式传参重命名。若后续产品体验需要，可在不改变 Host 语义的前提下增加可选输入。

## Consequences

- 会话创建后的初始标题为空，直到第一条用户消息触发 DSH 回退或模型标题生成；在此之前 UI 会显示临时兜底名（如会话 ID）。
- 自动标题与对话内容相关，能区分多个讨论会话；显式传入 `title` 的调用方仍可固定标题。
- 需求会话的统筹/子项目角色与归属继续由 Workspace Hub 的 role badge、项目 badge 与 workspace 标题表达，不再依赖会话标题前缀。
