# DR: 面板讨论会话始终注入立项主线提示

Status: implemented

## Problem

面板讨论会话原先只在面板配置了 `namingRule` 时注入命名规则上下文，没有任何内容说明该会话的主线任务。用户自带的开发类 skill 会按「先要任务编号、建分支、在目标仓库开发」的流程要求补充信息，模型随对话被带走，直接在面板讨论会话里分析代码、索要任务编号、准备开发提示词，却迟迟不调用 `requirement_create` 创建需求并绑定相关项目，用户不得不手动纠正。

## Decision

新增独立的动态上下文 `workspace-hub/session-mainline`，通过 `ctx.systemPrompt.context(...)` 对所有 `panel-discussion` 会话无条件注入（不依赖 `namingRule` 是否配置），明确：

- 本会话是面板立项讨论会话，不是编码开发会话；
- 主线为「收敛需求 → `panel_overview` 查项目池与已有需求 → `requirement_create` 创建需求并绑定 `projectIds` → 将分析结论写入 `description` / 需求目录 / `planArtifacts` → 引导用户进入需求会话继续开发」；
- 开发、部署、提交类 skill 仅作为领域知识参考，不改变会话主线，不因缺少任务编号/分支名推迟创建需求或绑定项目，不在讨论会话里直接改代码、建分支、提交或部署。

命名规则上下文保持不变，两个提供者由 `registerWorkspaceHubPromptHooks` 成对注册与释放。`requirement_create` 工具描述也补充了「讨论会话主交付物是绑定项目并把分析结论写入 description」的提示。

## Alternatives considered

- **把主线写进面板根目录 `AGENTS.md`** —— 会让磁盘上的面板文件承载运行时角色说明，且 `AGENTS.md` 对所有落在该目录的会话生效、难以随面板讨论区语义演进；`systemPrompt.context` 本身就是该仓库既定的动态注入机制。
- **只在讨论会话首条消息时注入一次性提示** —— 对话变长后容易在上下文中被稀释，也不利于 skill 内容插入后的持续约束；DSH 的 `RuntimeContextProjection` 会对不变内容去重，每轮常驻几乎零成本。
- **在插件里禁用开发类 skills** —— 越权且误伤用户合法使用场景；只需明确会话主线，skill 仍可作为知识参考。

## Consequences

- 所有面板讨论会话每轮都会携带一段主线说明，token 消耗小幅增加但内容恒定、受 DSH 上下文投影去重保护 KV Cache。
- 模型被 skill 带偏时仍有持续的主线约束；真正开始开发仍需切换到需求会话，讨论会话不执行编码流程。
- 该讨论主线只注入 `panel-discussion` 会话；`project-focus` 与 `coordinator` 分别由各自的上下文提供者注入（[项目聚焦会话](../implemented/2026-12-30-project-focus-session-workspace.md)、[需求统筹会话](../implemented/2026-12-30-coordinator-mainline-prompt.md)），`derived` 不注入。
