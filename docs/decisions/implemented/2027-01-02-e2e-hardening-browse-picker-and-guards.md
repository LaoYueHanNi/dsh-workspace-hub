# DR: Web 端浏览器目录选择适配、Worktree 原子清理预检与目录/标题实时同步

Status: implemented

## Problem

在 DSH 0.4 Web Profile 全流程端到端实测中暴露出四类影响真实可用性的系统性缺陷：

1. **Web `browse` 模式目录选择器瘫痪**：宿主在远程/SSH/非回环信任域下将目录选择能力解析为 `browse`（通过 `uiWorkspace.listDirectory` 提供应用内目录列表），但客户端直接调用仅支持桌面原生弹窗的 `uiWorkspace.pickDirectory()` 且未捕获异常，导致所有「选择目录」按钮静默失败。
2. **脏 Worktree 清理非原子与非 Git 目录误报冲突**：未勾选强制清理时，后端按项目顺序删除 Worktree，会先删掉干净仓库再在脏仓库抛出 `500` 泛化错误；同时 `computeRepoCollisions` 未区分磁盘上真实存在的非 Git 普通目录，导致文档目录被误判为「仓库冲突」并诱导已开启 Worktree 的需求继续点击「开 Worktree」。
3. **需求目录丢失缺乏全局同步**：`state.get` 仅读取内存 `summaryCache`，且 `inspectHealth` 检出 `dirExists: false` 后未回写缓存或广播事件，导致目录被外部移走后刷新看板依然无红标、顶栏仍显示「一切正常」。
4. **会话标题滞后暴露 UUID 及文档/视图信息损耗**：宿主异步生成会话标题时未监听 `session/title` 事件推送，前端缺语义兜底导致多处显示原始 `session-<uuid>`；斜杠命令直接输出内部 ID；「仓库状态」冗余表格溢挤 Git 状态列；Mermaid 渲染器不解析 `<br/>` 换行；需求文件新建后无法直接编辑。

## Decision

1. **双模式目录选择与优雅降级**：客户端检测 `window.__DSH_DIRECTORY_PICKER_BACKEND__?.kind` 与 `uiWorkspace.listDirectory` 能力；在 `browse` 模式（或 `native` 调用失败时）打开内置 `DirectoryBrowseModal`，驱动 `listDirectory` / `createDirectory` 完成面包屑浏览、筛选、新建文件夹与选中，并统一用 `try/catch` 展示降级提示。
2. **原子预检与非 Git 冲突过滤**：
   - `WorktreeBridge.cleanForRequirement` 在非 `force` 模式下先并行预检全部待清理 Worktree，只要任一目录存在未提交改动、冲突或进行中操作即返回结构化 `409 worktree-dirty`，不删除任何干净目录；前端 `WorktreeModal` 同步在未勾选强制清理时禁用确认并提示。
   - `computeGitRepoCollisions` 在主机端对碰撞候选路径检查 `.git`：仅当目录在磁盘上真实存在且无 `.git` 时排除出冲突集合（保留虚拟测试路径行为）；启用 Worktree 跳过非 Git 目录时返回结构化 `worktree-non-git-skipped` 警告；基准分支下拉优先排序当前分支与主干分支并将其他需求临时 Worktree 分支后置。
3. **目录可访问性轻量巡检与全局联动**：`TaskStore` 新增 `refreshDirectoryAvailability` / `markDirectoryAvailability`，在 `state.get` 刷新与 `inspectHealth` 后同步更新 `summaryCache` 并按变化广播 `requirement.changed`；`AttentionBar` 新增不可访问需求聚合告警并隐藏正常连接态的冗余绿点。
4. **标题实时推送、语义兜底与视图去重**：
   - `SessionBridge` 监听 `session/event` 中的 `session/title` 实时广播标题；客户端通过 `resolveSessionDisplayTitle` 按「真实标题 → 关联任务 → 关联项目与角色 → 角色短 ID」兜底；`/hub` 与 `/task` 映射人类可读项目名与需求标题。
   - `DeliverySection` 移除溢出表格，将 Git 分支与脏状态融合进项目卡片并在首次进入时自动检查；`ArtifactSection` 借 `artifacts.create({ overwrite: true })` 支持非托管文件内联编辑保存；`PlanDiagramView` 支持 `<br/>` 多行自适应尺寸与补全「未开始」图例；`TopologyView` 等多处改用中间路径省略 `formatPathCompact`；`activity.title` 更名为「并行协作动态」消除会话面板重名区块。

## Alternatives considered

- **直接挂载宿主 `directory.browser.web` Slot Factory 替代自建弹窗** —— 需要依赖宿主未作为公开插件 API 稳定的内部 Slot 协议与 props 约束，跨版本耦合风险高；复用宿主公开的 `uiWorkspace.listDirectory` / `createDirectory` 并渲染符合 DSH Tokens 的弹窗更可控且支持与 native 模式无缝降级。
- **把非 Git 标记持久化进 `ProductPanel.projects` Schema** —— 用户可能随时对已有目录执行 `git init`，静态持久化易陈旧；在冲突计算时只对已命中的碰撞候选路径做一次轻量 `stat(.git)`，零 Schema 迁移成本且实时准确。

## Consequences

- 代价：`state.get` 每次调用会对需求根目录执行一次并行的轻量 `fs.access`，且碰撞候选路径增加少量 `stat(.git)` 调用；新增错误码 `worktree-dirty` 与警告码 `worktree-non-git-skipped`。
- 换来：Web 远程/SSH 与桌面端目录选择均完整可用；脏 Worktree 清理绝不删一半留一半；目录丢失在看板与顶栏即时可见；非 Git 目录不再误报冲突；多 Agent 并行视图与斜杠命令彻底告别裸 UUID / 内部 ID 和布局溢出。
