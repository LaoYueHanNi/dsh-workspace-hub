<p align="center">
  <img src="./icon.svg" width="72" height="72" alt="Workspace Hub" />
</p>

<h1 align="center">@laoyuehanni/dsh-workspace-hub</h1>

<p align="center">
  Manage multiple repositories for a product in one DeepSeek Harness (dsh) 0.4 panel: open requirement workspaces, split tasks, run multiple agents in parallel, and track progress.
</p>

<p align="center">
  <a href="./README.zh.md">中文文档</a> · <a href="./docs/DETAIL.md">Full guide</a> · <a href="./docs/SPEC-V2.md">Architecture spec (V2)</a> · <a href="./CHANGELOG.md">Changelog</a>
</p>

## What it does

Built for DeepSeek Harness (DSH 0.4) developers working across multiple repositories. Register a product's local repositories inside a panel without creating cluttered DSH workspaces upfront, spin up one multi-directory workspace per requirement when needed, coordinate parallel agents through a local task file, and follow progress across the board, requirement detail, and Chat view.

## Key capabilities

- **Two-level workbench and board**: Top navigation stays focused on panel views (Board and Repo map); clicking a requirement opens its detail view with sub-tabs (Tasks, Dependencies, Repositories, Sessions, Files). Supports drag-and-drop plus accessible card menus, soft WIP limit warnings (default `3`), and direct main-repo conflict indicators.
- **Enforced requirement workflow**: Transitions across `triage`, `shaping`, `in_progress`, `in_review`, `completed`, and `canceled` follow a shared transition table with flexible rollbacks and advisory next-stage hints.
- **Local-first task storage with data-loss protection**: Tasks live in `<reqDir>/.workspace-hub/tasks.jsonl` using a 4-status model (`pending`, `in_progress`, `done`, `canceled`) plus optional `blockedReason`. Read failures never overwrite tasks with an empty cache; external edits are detected via `mtime`/`size` before writes; corrupt lines trigger a `.corrupt-*` backup before rewrite. `manifest.json` is an exported copy only.
- **Unified task dispatch, claiming, and wave callbacks**: Humans and agents share the same readiness checks, CAS concurrency protection, and partial-failure reporting (`{ dispatched, failed, warnings }`). Tasks dispatched by a session via `task_dispatch` automatically aggregate and report progress back to the dispatching parent session when a batch completes, unlocks downstream tasks, or hits a blocker (while UI-dispatched tasks stay silent).
- **9 agent tools and 5-role prompt context**: Provides `panel_overview`, `requirement_create`, `requirement_update`, `requirement_session_bind`, `task_upsert`, `task_ready`, `task_dispatch`, `task_claim`, and `task_handoff`, along with role-scoped context for discussion, coordinator, project, task, and derived sessions.
- **Real-time sync and optional DSH integrations**: Streams incremental SSE updates, powers the top-bar Attention summary (with `uiSession:sessionStatus` as authority when bound), adds a Chat requirement card and parallel session activity notifications, and registers `/hub` and `/task` commands. Soft-integrates with `@laoyuehanni/dsh-git-worktree` and `@laoyuehanni/dsh-session-tools`.
- **Conservative lifecycle**: Completing or canceling a requirement never deletes local folders, DSH workspaces, or Worktrees. Multi-repo Worktree creation rolls back newly created trees on partial failure; session archiving offers a 10-second undo action in notifications.

## Architecture at a glance

| Surface | Path / contract |
|---|---|
| Global storage shards | `$DSH_HOME/workspace-hub/{registry,sessions,archives}.json` (with `.bak`) |
| Requirement folder files | `<reqDir>/.workspace-hub/tasks.jsonl` (source of truth) and `manifest.json` (exported copy) |
| RPC endpoint | `POST /api/workspace-hub/rpc` (27 Schemastery-validated actions, structured errors and `HubWarning[]`) |
| Real-time stream | `GET /api/workspace-hub/events` (SSE with monotonic `rev` and replay buffer) |
| Workbench views | Board (`KanbanBoardView`), Repo map (`TopologyView`), Requirement detail (`RequirementCockpit` with Tasks / Dependencies / Repositories / Sessions / Files) |
| Slash commands | `/hub`, `/task [ready \| done <id> [summary] \| add <title>]` |
| Agent tools (9) | `panel_overview`, `requirement_create`, `requirement_update`, `requirement_session_bind`, `task_upsert`, `task_ready`, `task_dispatch`, `task_claim`, `task_handoff` |

## Installation

Requires DeepSeek Harness `^0.4.0-rc.1` and Node `>= 22.19`.

```sh
dsh plugin --profile web add @laoyuehanni/dsh-workspace-hub
```

Local development link:

```sh
pnpm install
pnpm run build:all
dsh plugin --profile web add link:/path/to/dsh-workspace-hub
```

## Verification

```sh
pnpm run typecheck && pnpm run check:decisions && pnpm run build:all && pnpm test
```

## License

Released under the [MIT License](./LICENSE).
