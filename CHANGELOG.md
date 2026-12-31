# 更新日志

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范。

## [Unreleased]

### Added

- 初始发布 `@laoyuehanni/dsh-workspace-hub` V1：
  - 产品面板与预注册子项目池（零工作区入侵）及面板级自然语言命名规则运行时注入；
  - 面板讨论区懒建工作区与按需求懒建 DSH 0.4 多目录工作区（含 `Environment.resources` 幂等同步、目录可用性探测与丢失自愈）；
  - `AGENTS.md` 受控标记区块幂等同步（同时覆盖面板根目录与需求目录）；
  - `dsh-session-tools` 实时事件订阅与信封旁路兜底收编、单会话唯一归属约束、批量归档（含运行中跳过/可选停止与置顶状态还原）及一键撤销；
  - `dsh-git-worktree` 可选服务探测、一键工作树需求模式（含主仓分支防冲突、多目录 Sandbox `.git` 写授权与安全清理预检）及零报错置灰降级；
  - 4 个全局 Agent 读写工具（`panel_overview`、`requirement_create`、`requirement_update`、`requirement_session_bind`）；
  - 左侧一级侧栏工作台与三视图（列表视图、SVG 关系拓扑图、零大包原生 SVG Mermaid 流程图/甘特图视图）及公共产物轻量只读预览与会话侧栏跳转。

### Licensing

- 以 MIT 许可证开源：补充根目录 `LICENSE` 文件，中英文 README 增加许可证章节。
