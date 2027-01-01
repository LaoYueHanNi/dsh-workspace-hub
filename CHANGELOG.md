# 更新日志

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范。

## [Unreleased]

### Changed

- **数据防丢与运行态修复**：
  - `TaskStore` 仅将 `ENOENT` 视为无任务，目录或文件读失败时返回 `requirement-dir-unavailable`（409）且绝不覆盖原文件；写入前按 `mtime`/`size` 校验外部改动；遇坏行先备份为 `tasks.jsonl.corrupt-<时间戳>`；`syncManifest` 纳入同一需求级写队列；看板卡片标出找不到需求目录状态。
  - 宿主绑定 `uiSession:sessionStatus` 时以其为唯一运行态权威，派发任务不再广播伪造的 `runtime.active = true`；客户端启动先完成首次 `state.get` 再带 `sinceRev` 建立 SSE 连接。
- **需求阶段强约束与统一任务派发**：
  - 前后端共享 `src/shared/workflow.ts` 阶段迁移表（含常用回退与跳级）和建议提示，`requirement_create` 放宽 `projectIds` 为可选并限定初始阶段为 `triage` / `shaping` / `in_progress`。
  - 抽出统一认领原语 `claimTask`，新增 `task_dispatch` 与 `task_claim` 两个 Agent 工具（共 9 个工具），`task.dispatch` 强制就绪/并发/归属预检并返回 `{ dispatched, failed, warnings }` 部分失败明细。
  - `task_upsert` 更新已有任务必填 `expectedRevision`，非负责会话调用 `task_handoff` 必填 `expectedRevision`，并精简 `panel_overview` 与 `task_upsert` 返回载荷；`TaskEditModal` 遇冲突自动刷新表单至最新版本。
- **协议与任务模型调整（破坏性变更）**：
  - 所有 RPC 返回的 `warnings` 由 `string[]` 升级为结构化 `HubWarning[]`（`{ code, params?, message }`），由前端统一按语言翻译，英文原文不再直接拼接在中文界面上。
  - `WorkTaskStatus` 精简为 4 态（`pending` / `in_progress` / `done` / `canceled`）加可选 `blockedReason`，读取旧版 6 态 `tasks.jsonl` 时自动迁移；`task_handoff` 状态收口为 `done` / `blocked`；`validateTaskDag` 允许已有指向已取消任务的依赖并放行取消被依赖任务；删除任务与移除项目时同步清理悬空引用。
- **工作台交互与中文文案重写**：
  - 顶栏收口为两级导航（看板、仓库占用；需求内拓扑并入依赖图），左侧栏展示讨论与最近打开的 5 个需求；拆分并瘦身 `RequirementCockpit` 为轻头部与 5 个子页签；任务卡按状态展示主操作与改动范围重叠提示；通知升级为最多 3 条的队列并支持 10 秒归档撤销动作；看板补充卡片 `…` 菜单与非法拖放列变暗；弹窗错误不再重复全局通知，新建需求表单折叠次要字段并支持字段级标红。
  - 按统一术语表全面重写中文文案、Prompt 提示词与中英文文档。

### Added

- 初始发布 `@laoyuehanni/dsh-workspace-hub` V1 与 V2 架构重构基础能力：
  - 产品面板、需求多目录工作区、分片存储、SSE 实时同步、Worktree 软联动、Chat 侧栏卡片、动态岛提醒与 `/hub`、`/task` 斜杠命令。

### Licensing

- 以 MIT 许可证开源：补充根目录 `LICENSE` 文件，中英文 README 增加许可证章节。
