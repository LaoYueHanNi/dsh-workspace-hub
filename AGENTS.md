# Agent notes for this repository

- **非平凡变更必须带决策记录**：具有长期决策价值的非平凡变更须在同一个提交里新增或更新 `docs/decisions/` 下的决策记录（纯机械/局部及小 UI 调整豁免），规范见 [`docs/decisions/README.md`](./docs/decisions/README.md)。提交前跑 `pnpm run check:decisions`。
- **禁止自动打版本**：无用户明确指令，禁止更新 `package.json` 的 `version` 字段或执行发布流程；发版升号由用户发起，应作独立 `chore` 提交，并同步在根目录 `CHANGELOG.md` 中补充对应版本说明（供 `publish.yml` 自动同步为 GitHub Release）。
- **面向 DSH `^0.4.0-rc.1` 纯 0.4 架构**：不背负 0.3 历史兼容包袱；Host/Client 通信走 `ctx.connection.fetch.register('/api/workspace-hub/rpc')`（自动强制 Owner 鉴权并兼容 Web/Electron）；客户端严禁导出 `Config` Schema，所有样式使用 CSS Modules + DSH `--dsw-alias-*` / `--dsw-specific-*` Tokens。
- **改动后完整验证链**：`pnpm run typecheck && pnpm run check:decisions && pnpm run build:all && pnpm test`，全绿才算完成；`lib/` 构建产物不入库。
- **双语同步**：`locale/en.json`、`locale/zh.json`、`src/client/locales.ts`、`docs/DETAIL.md`、`docs/DETAIL.zh.md`、`README.md`、`README.zh.md` 同步维护；UI 保持紧凑克制。
