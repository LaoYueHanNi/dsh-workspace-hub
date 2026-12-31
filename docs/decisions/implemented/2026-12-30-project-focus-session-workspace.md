# DR: 项目聚焦会话以需求公共产物目录为主目录、仅附加点击的项目目录

Status: implemented

## Problem

在需求页点击某个子项目的「开会话」会创建 `project-focus` 会话。原实现把它创建在需求的多目录工作区中，而 DSH 的 Environment 归属于 Workspace、同工作区的所有会话都会跟随该默认 Environment；因此聚焦 `baoku-train-server` 的会话同样挂载了同需求的 `baoku-proxy-web` 等其他子项目，与「聚焦」语义不符。同时，需求公共产物目录（`AGENTS.md`、流程图、共享文档）应继续作为聚焦会话的主目录，点击的项目只作为唯一附属目录，不能因为隔离其他项目而把需求目录也移出会话。

## Decision

`HubController.createRequirementSession` 在指定 `projectId` 时：

1. 通过 `DshAdapter.ensureProjectFocusWorkspace` 以该项目的 `mountedPath` 为主目录复用现有工作区或懒建新工作区（新建时标题为 `[面板名] 项目名`，不修改已有项目工作区的目录集合）；
2. 用 `sessionController.create({ cwd: req.dirPath })` 以需求公共产物目录为会话 `cwd` 创建会话（不传 `workspaceId`），随后 `workspace.attachSession(sessionId)` 挂到项目工作区。这样 DSH `session-environment` 在首次 turn 时记录项目工作区的环境，其「其余目录」为环境目录去除会话主文件夹后的列表——即只包含项目目录（新建项目工作区时仅该项目），主目录仍是需求 `dirPath`；
3. 未显式指定标题时只复用该项目工作区中已绑定到同一需求、同一 role/projectId 的空白草稿，绝不收养项目工作区中无关的未绑定空白会话。统筹（coordinator）会话仍使用需求多目录工作区。

`workspace-hub/session-mainline` 上下文对 `project-focus` 会话注入需求标题/ID、主目录（需求公共产物目录）、唯一附属项目名称/ID/路径，并提示跨项目改动交给统筹或派生子会话。

## Alternatives considered

- **继续在需求工作区创建，只靠提示词要求模型忽略其他项目** —— 环境与沙箱目录仍实际挂载并可被工具访问，需求 AGENTS.md 也列出所有子项目路径，无法真正隔离。
- **把聚焦会话的主目录改为项目目录（仅挂项目工作区）** —— 隔离了兄弟项目但丢失需求公共产物目录与需求 AGENTS.md 作为主目录，与用户期望不符。
- **为「需求+项目」新建主目录为需求目录的专用工作区并挂项目目录** —— DSH `workspaceRegistry.create(path)` 按主目录唯一识别工作区，该主目录已被需求工作区占用，无法再创建第二个；若以项目目录为主目录再追加需求目录，又违反主目录语义并会把需求目录泄漏给项目工作区的其他会话。
- **不关联工作区，以 `cwd` 创建独立会话并手工授予可写根** —— 可做到主目录为需求目录，但会话不跟随任何 Environment，DSH 不会自动列出/授权唯一附属目录，还需自定义沙箱与上下文；将其挂到项目工作区可复用 DSH 原生机制。

## Consequences

- 新建项目聚焦会话的主目录是需求公共产物目录，DSH 自动列出的附属目录只有项目自身工作区目录（新建时仅点击的项目），不再附带同需求其他子项目。
- 聚焦会话在 DSH 侧栏归属于项目工作区，在 Workspace Hub 中仍归属于对应需求并带「聚焦」与项目徽标。
- 复用已有项目工作区时，该工作区用户既有的其他目录也会作为附属目录出现（属于项目工作区自身配置，不是需求的其他子项目）；新建项目工作区仅含该项目目录。
- 历史上创建在需求工作区的聚焦会话无法迁移 Environment，会继续共享需求全部目录；重新点击「开会话」可得到隔离的新会话。
