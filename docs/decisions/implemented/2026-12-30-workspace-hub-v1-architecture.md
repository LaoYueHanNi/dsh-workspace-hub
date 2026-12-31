# DR: Workspace Hub V1 纯 0.4 架构、通信通道与零大包视图选型

Status: implemented

## Problem

开发者日常维护十余个分散仓库时，跨仓需求面临单仓视角割裂、大目录上下文噪音与会话关系黑盒三大痛点。构建 `@laoyuehanni/dsh-workspace-hub` V1 时，需要在四个关键边界做出长期架构决策：宿主兼容窗口、Host-Client 通信载体、公共产物预览路径与 Mermaid 流程图/甘特图渲染方案。

## Decision

> [!NOTE]
> 本决策中的单文件 `store.json` 持久化、仅二态需求模型、`AGENTS.md` 写入易变状态以及仅含 `GET /api/workspace-hub/state` 的 V1 同步机制，已于 2026-12-31 由 [DR: Workspace Hub V2 架构重构](../implemented/2026-12-31-workspace-hub-v2-architecture.md) 取代。纯 DSH `^0.4.0-rc.1` 架构、共享 `/api` Fetch 通道、零大包原生 SVG Mermaid 渲染器与三件套零强依赖软联动契约仍继续生效。

1. **纯面向 DSH `^0.4.0-rc.1` 架构**：依托 0.4 原生多目录 `EnvironmentStore`（`setResources` / `mainDirectory` / `unavailable`），不维护 0.3 过渡兼容代码；面板与子项目池零入侵维护在 `$DSH_HOME/workspace-hub/store.json`（原子写 + `.bak` 回退 + 串行写队列），仅在创建需求时懒建 1 个多目录工作区。
2. **上下文与命名规则双轨分离**：因 DSH 0.4 多目录工作区仅加载主目录 `AGENTS.md`，由 `agents-md.ts` 通过成对受控标记同步面板根目录与需求目录 `AGENTS.md`（并提示 Agent 改动子仓前读取对应子仓 `AGENTS.md`）；面板自然语言 `namingRule` 不落盘，通过 `ctx.systemPrompt.context(...)` 动态注入，遵守 `Model-visible ⟺ logged` 且保护 KV Cache 前缀。
3. **Host-Client 走 `ctx.connection.fetch.register('/api/workspace-hub/rpc')`**：挂在共享 `/api` 通道，天然兼容 Web HTTP 与 Electron Desktop IPC，并由宿主强制校验 `peer.principal.kind === 'owner'`；另保留只读 `GET /api/workspace-hub/state`。
4. **公共产物双路径预览与零大包原生 SVG Mermaid 渲染**：
   - 因 `ctx.sidebarRight` 强依赖主栏在屏 Session，在一级插件面板内直接调用会抛错，故工作台内置基于宿主 `ui-primitives`（`MarkdownText` / `CodeBlock`）的轻量只读预览抽屉，并辅以「先 `openSession` 切回会话再 `sidebarRight.openResource`」跳转路径；
   - 因宿主未提供 Mermaid 渲染器，自研零依赖原生 SVG 渲染器专攻 `flowchart`/`graph` 与 `gantt`，超纲语法平滑降级为源码视图，避免将数 MB 的 `mermaid` 打包进 `lib/client.js`。
5. **三件套零强依赖软联动与多目录工作树 Sandbox 授权**：通过 Cordis 事件（`session-tools/session-created`）+ 信封旁路兜底联动 `dsh-session-tools`；通过 `ctx.inject(['gitWorktreeService'], ...)` 动态消费 `dsh-git-worktree` 服务，拒绝主仓已检出分支冒充隔离工作树，并为附属 linked worktree 自动注册 `<repo>/.git` 沙箱可写根。

## Alternatives considered

- **维持 `0.3.x + 0.4.x` 双版本兼容矩阵** —— DSH 0.3 无原生多目录 `Environment` 能力，强行兼容只能退化或堆砌大量分支，徒增复杂度。
- **使用 `ctx.webServer.register('/plugin/workspace-hub/*')`** —— 仅限 Web HTTP 载体且需自行实现 owner 鉴权和路径解析；共享 `/api` Fetch 路由在 Web 与 Electron 下语义一致且自带 owner 门禁。
- **将完整 `mermaid` 私有打包进 `lib/client.js`** —— 客户端产物膨胀数 MB 且伴随 d3/dagre 重依赖，影响加载速度；V1 仅需覆盖 `flowchart`/`graph` 与 `gantt`，自研轻量 SVG + 源码降级收益更高。
- **直接将 `namingRule` 写入 `AGENTS.md`** —— 污染仓库/需求产物文件，且用户修改命名规则后难以即时生效而不破坏人工手写内容。

## Consequences

- 代价：不支持 DSH 0.3.x 宿主；原生 SVG Mermaid 渲染器仅覆盖常用 `flowchart`/`graph`/`gantt` 语法，极复杂图表需回退源码查看；`dsh-session-tools` 与 `dsh-git-worktree` 需在 Phase 2 补齐轻量事件发射与服务暴露才能点亮全部高级能力。
- 换来：客户端 bundle 轻量无膨胀、天然兼容 Web/Electron 且默认 Owner 隔离、KV Cache 前缀稳定、三件套零强依赖平滑降级，为后续 V2 扩展留出清晰边界。
