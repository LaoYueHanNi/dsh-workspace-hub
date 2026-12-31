# Phase 2 实施交接与上下文备忘（三件套合拢）

> 本文档用于在会话压缩或跨会话继续开发时无损保留 Phase 1 已确认事实与 Phase 2（`@laoyuehanni/dsh-session-tools` + `@laoyuehanni/dsh-git-worktree`）的精确改造规格、源码行号与关键避坑项。

---

## 一、Phase 1 现状（已完成并端到端验收通过）

- **仓库路径**：`/Users/laoyuehanni/Documents/code/haruhi/dsh-workspace-hub`（`main` 分支）
- **定稿规格**：`docs/SPEC-V1.md`
- **架构决策**：`docs/decisions/implemented/2026-12-30-workspace-hub-v1-architecture.md`
- **测试基线**：`pnpm run typecheck && pnpm run check:decisions && pnpm run build:all && pnpm test`（9 测试文件 / 29 用例全绿）；已完成隔离 DSH `0.4.0-rc.1` Web 浏览器端到端 7 项全流程验收（0 Console 报错、0 失败请求）。
- **已落地的消费端跨插件契约（唯一真相：`src/types.ts`）**：
  1. `dsh-session-tools` 事件：
     - `'session-tools/session-created'`: `{ fromSessionId: string; toSessionId: string; title?: string; workspaceId: string; cwd: string; createdAt: number }`
     - `'session-tools/message-sent'`: `{ fromSessionId: string; toSessionId: string; reply: boolean; sentAt: number }`
  2. `dsh-git-worktree` 可选 Cordis 服务 `ctx.gitWorktreeService`（`apiVersion: 1`）：
     ```ts
     export interface GitWorktreeBridgeService {
       readonly apiVersion: 1
       inspectRepo(repoPath: string): Promise<{
         isGitRepo: boolean
         currentBranch?: string
         branches?: string[]
       }>
       ensureWorktree(input: {
         repoPath: string
         branch: string
         baseBranch?: string
         registerWorkspace?: false
       }): Promise<{
         worktreePath: string
         branch: string
         reused: boolean
       }>
       inspectWorktree(worktreePath: string): Promise<{
         exists: boolean
         uncommittedCount?: number
         dirty?: number
         aheadCount?: number
         ahead?: number
         branch?: string
         inProgressOp?: 'merge' | 'rebase' | 'cherry-pick' | 'revert'
         conflicted?: boolean
       }>
       removeWorktree(input: {
         worktreePath: string
         force?: boolean
       }): Promise<{ removed: boolean }>
     }
     ```

---

## 二、Phase 2A：`@laoyuehanni/dsh-session-tools` 增量改造清单

- **仓库路径**：`/Users/laoyuehanni/Documents/code/haruhi/dsh-session-tools`
- **仓库约束（见其 `AGENTS.md`）**：
  - 保持 `0.3.x + 0.4.x` 双版本兼容（`engines.dsh: >=0.3.0-rc.1`）；
  - 严禁引入“发起方读取或轮询目标会话”路径（投递单向契约）；
  - 非平凡变更须同提交新增/更新 `docs/decisions/`（先审计既有提案 `docs/decisions/proposed/2026-12-26-dsh-0-4-alpha2-compat-and-followup.md`）；
  - 未获明确指令禁止 bump `package.json` 的 `version`；
  - 完整验证链：`pnpm run typecheck && pnpm run check:decisions && pnpm run build:all && pnpm test`。

### 精确改动点（`src/index.ts`）

1. **Cordis 事件类型声明（`src/index.ts:36-51`）**：
   - 在 `declare module '@deepseek-ai/cordis' { interface Events { ... } }` 中补充 `'session-tools/session-created'` 与 `'session-tools/message-sent'`（附 `@mode emit` 与 `@param` JSDoc），并导出对应 payload 类型。
2. **`session_create` 省略 `cwd` 时复用调用方所属多目录 Workspace（`src/index.ts:1003-1035`）**：
   - **现状问题**：省略 `cwd` 时当前只读取 `facts.agent?.session?.header?.cwd` 再调 `registry.create(cwd)`；在 0.4 多目录工作区（附加目录）或共享主目录的第二个工作区下会误建/误落单目录工作区。
   - **改法**：
     - 省略 `cwd` 且 `registry !== undefined` 时，优先通过 `registry.resolveBySession?.(senderId)` 或遍历 `registry.list()` 匹配 `ws.sessionIds.includes(senderId)` 查找调用方所属 `Workspace`，拿到 `workspaceId` 直接传给 `ctx.sessionController.create({ workspaceId, agentPreset? })`；
     - **DSH 0.4 硬约束**：`sessionController.create` 严格禁止同时传 `workspaceId` 与 `cwd`，且传 `workspaceId` 时新会话的 `cwd` 会被宿主设为 `workspaceMainDirectory(registry, ws)`，因此返回值与事件里的 `cwd` 必须同步取 `workspaceMainDirectory(registry, ws)`；
     - 显式传入 `cwd` 时保持现有行为不变；
     - `forkFrom` 分支（`959-1001` 行）建完后通过 `resolveBySession(created.sessionId)` 反查 `workspaceId`，供事件携带。
3. **事件发射与测试兼容性**：
   - `session_create` 建会话成功且投递返回后，安全发射 `'session-tools/session-created'`；
   - `session_send` 投递成功后（`status === 'accepted'`），安全发射 `'session-tools/message-sent'`；
   - **避坑**：Cordis `ctx.emit` 为同步调用且不捕获 listener 异常，并且 `tests/host-contracts.mjs:15-21` 中的测试 double 未 mock `ctx.emit`。发射前务必用 `if (typeof ctx.emit === 'function') { try { ctx.emit(...) } catch { ... } }` 隔离，并补齐单元测试覆盖新事件与省略 `cwd` 复用多目录工作区。

---

## 三、Phase 2B：`@laoyuehanni/dsh-git-worktree` 增量改造清单

- **仓库路径**：`/Users/laoyuehanni/Documents/code/haruhi/dsh-git-worktree`
- **仓库约束（见其 `AGENTS.md`）**：
  - 保持 `0.3.x + 0.4.x` 双版本兼容；
  - 零破坏性，不影响现有分支树、提交图、PR/MR 检出与独立 Worktree 管理器任何行为；
  - 非平凡变更须同提交新增/更新 `docs/decisions/` 记录；
  - 未获明确指令禁止 bump `package.json` 的 `version`；
  - 完整验证链：`pnpm run typecheck && pnpm test && pnpm run build:all && pnpm run check:compat`（含 `node docs/decisions/check.mjs`）。

### 精确改动点（`src/index.ts` + 新增 `src/bridge-service.ts`）

1. **实现 `GitWorktreeBridgeService`（`apiVersion: 1`）**：
   - 直接复用现有纯函数（`probeRepo`、`listBranches`、`listWorktrees`、`appendWorktreeExclude`、`sanitizeBranchDir`、`inspectWorktree`、`removeWorktree`）与 `baseDeps()`（天然继承配置热读取）：
   - `inspectRepo(repoPath)`：调用 `probeRepo`；非 Git 目录返回 `{ isGitRepo: false }` 不抛错；Git 仓库返回 `{ isGitRepo: true, currentBranch, branches }`。
   - `ensureWorktree({ repoPath, branch, baseBranch, registerWorkspace })`：
     - 复用 `<repoRoot>/.dsh/gitworktree/<sanitizeBranchDir(branch)>/` 布局与 `appendWorktreeExclude`（写 `/.dsh/gitworktree/` 至 `.git/info/exclude`）；
     - **高危避坑**：底层 `addWorktree`（`src/git.ts:624-639`）在目标分支已被**主仓（`main === true`）**检出时会直接返回主仓路径复用而不报错！`ensureWorktree` **必须先检查 `listWorktrees`，若目标分支已由 `w.main === true` 检出，直接抛出冲突错误**，绝不将主仓路径作为隔离工作树返回；
     - 若目标分支已存在于非主仓的 live linked worktree，直接返回 `{ worktreePath: existing.path, branch, reused: true }`；
     - 若本地分支存在但尚无 worktree，执行 `git worktree add <targetPath> <branch>`；若本地分支不存在，基于 `baseBranch`（缺省当前分支）执行 `git worktree add -b <branch> <targetPath> <baseBranch>`；
     - 当 `registerWorkspace === false` 时，**不**向 `workspaceRegistry` 单独注册子仓 Workspace。
   - `inspectWorktree(worktreePath)`：目录不存在返回 `{ exists: false, uncommittedCount: 0, dirty: 0 }`；存在时调用现有 `inspectWorktree(exec, worktreePath)` 透出 `exists: true`、`uncommittedCount: res.dirty`、`dirty: res.dirty`、`aheadCount: res.ahead`、`ahead: res.ahead`、`branch`、`inProgressOp`、`conflicted`。
   - `removeWorktree({ worktreePath, force })`：调用现有 `probeRepo` + `removeWorktree`（保留本地分支，不删 DSH Workspace），返回 `{ removed: true }`。
2. **Cordis 服务挂载与单测避坑**：
   - 在 `src/index.ts` 中 `declare module '@deepseek-ai/cordis' { interface Context { gitWorktreeService: GitWorktreeBridgeService } }` 并导出类型；
   - 在 `apply(ctx, config)` 中挂载 `ctx.provide('gitWorktreeService', service)`；
   - **高危避坑**：`tests/dsh-0-4-compat.spec.ts:127-151` 的 `fakeHostCtx` 仅包含 `{ inject, effect }`，未实现 `provide`。调用前须守卫 `if (typeof ctx.provide === 'function')`（或同步更新该 mock），并新增完整单元测试覆盖 `inspectRepo`、`ensureWorktree`（新建/复用/主仓分支冲突拦截/`registerWorkspace: false`）、`inspectWorktree` 与 `removeWorktree`。

---

## 四、三件套合拢后的联合端到端验收清单

在独立隔离 `DSH_HOME` 中同时 `link:` 安装三个本地仓库：
```sh
DSH_HOME=/tmp/dsh-suite-e2e/home dsh plugin --profile web add \
  link:/Users/laoyuehanni/Documents/code/haruhi/dsh-workspace-hub \
  link:/Users/laoyuehanni/Documents/code/haruhi/dsh-session-tools \
  link:/Users/laoyuehanni/Documents/code/haruhi/dsh-git-worktree
```
启动 Web 服务（带 `--patch /Users/laoyuehanni/Documents/code/haruhi/deepseek-harness/apps/web/tests/pin-browse-picker.overlay.yml --no-open --port 0`），用真实测试 Git 仓库验证：
1. Workspace Hub 工作台内「开启工作树模式」按钮亮起可用（不再置灰）；
2. 对含 2 个 Git 仓 + 1 个非 Git 目录的需求一键开启工作树模式：Git 仓生成 `<repo>/.dsh/gitworktree/<sanitizedBranch>/` 并挂载进 0.4 多目录 `Environment.resources`，非 Git 目录保持原挂载，左侧 DSH 侧栏**不新增多余子仓独立 Workspace**；
3. 向某个工作树写入未提交文件后点击「清理工作树」：预检弹窗标红未提交数，勾选强制清理后安全移树并切回主仓目录挂载，同时本地分支保留；
4. 验证 `dsh-session-tools` 的 `session-tools/session-created` 事件自动将派生子会话收编至需求会话父子树并按 `cwd` 打子项目标签；省略 `cwd` 时正确复用需求多目录 Workspace。
