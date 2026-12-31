<p align="center">
  <img src="./icon.svg" width="72" height="72" alt="Workspace Hub" />
</p>

<h1 align="center">@laoyuehanni/dsh-workspace-hub</h1>

<p align="center">
  Multi-repo AI requirement kanban and multi-agent delivery command center for DeepSeek Harness (dsh) 0.4.
</p>

<p align="center">
  <a href="./README.zh.md">中文文档</a> · <a href="./docs/DETAIL.md">Full guide</a> · <a href="./docs/SPEC-V2.md">Architecture spec (V2)</a> · <a href="./CHANGELOG.md">Changelog</a>
</p>

## Overview

Workspace Hub V2 upgrades multi-project management into a four-layer model: `ProductPanel → Requirement → WorkTask DAG → ManagedSession`. Register dozens of local repositories with zero workspace clutter, spin up one multi-directory DSH 0.4 workspace per requirement on demand, coordinate parallel agents through a portable task DAG, and monitor delivery across the workbench and Chat view with zero third-party runtime dependencies.

## Key capabilities

- **Fixed 5+1 requirement state machine and panel kanban**: Move requirements across `triage`, `shaping`, `in_progress`, `in_review`, `completed`, and `canceled` with drag-and-drop columns, soft WIP limit alerts (default `3`), and cross-requirement main-repo collision badges.
- **Requirement cockpit and portable task DAG**: Store requirement metadata and task graphs alongside the requirement directory in `<reqDir>/.workspace-hub/{manifest.json,tasks.jsonl}` with CAS optimistic locking (`revision`), DFS cycle checks, `writeScopes` overlap warnings, structured `handoff` receipts, single or batch Fan-Out dispatch, cross-repo delivery readiness matrix, coordinator/sub-session lineage tree, and read-only shared artifact drawer.
- **Dual-mode topology and live DAG / Mermaid views**: Switch between the requirement four-layer SVG topology graph and panel-level shared-repo collision graph; render live `WorkTask` DAG flowcharts linked directly to tasks and sessions alongside a zero-bloat native SVG renderer for static Mermaid `flowchart` and `gantt` documents.
- **Full DSH 0.4 integration with graceful degradation**: Optional injections power the top-bar `AttentionBar` (consuming `uiSession:sessionStatus`), the Chat right-panel `ChatRequirementCard` (`conversation.session.panel.section`), `sessionPanelActivities` dynamic island updates, `/hub` and `/task` slash commands (`ctx.commands`), and real-time incremental updates via SSE (`GET /api/workspace-hub/events`) backed by 27 Schemastery-validated RPC actions (`POST /api/workspace-hub/rpc`). Missing optional host services degrade silently with zero errors.
- **Conservative lifecycle and safety governance**: Multi-repo worktree creation uses Saga rollback compensation on partial failure; cleaning worktrees optionally unregisters temporary focus workspaces while keeping all session logs; batch archiving skips running sessions and supports one-click undo with pinned-state restoration.
- **7 agent tools and 4-role dynamic context**: Provides `panel_overview`, `requirement_create`, `requirement_update`, `requirement_session_bind`, `task_upsert`, `task_ready`, and `task_handoff`, paired with dynamic `systemPrompt.context` injection for `discussion`, `coordinator`, `project-focus`, and `derived` sessions.
- **Two-layer storage and soft plugin ecosystem**: Global shards live in `$DSH_HOME/workspace-hub/{registry,sessions,archives}.json` (atomic writes with `.bak` fallback); per-requirement data lives in `<reqDir>/.workspace-hub/{manifest.json,tasks.jsonl}`. Soft-integrates with `@laoyuehanni/dsh-session-tools` and `@laoyuehanni/dsh-git-worktree` without adding runtime dependencies.

## Architecture at a glance

| Surface | Path / contract |
|---|---|
| Global storage shards | `$DSH_HOME/workspace-hub/{registry,sessions,archives}.json` (with `.bak`) |
| Requirement portable data | `<reqDir>/.workspace-hub/{manifest.json,tasks.jsonl}` |
| RPC endpoint | `POST /api/workspace-hub/rpc` (27 Schemastery-validated actions) |
| Real-time event stream | `GET /api/workspace-hub/events` (SSE with monotonic `rev` & replay buffer) |
| Workbench views | `KanbanBoardView`, `RequirementCockpit`, `TopologyView`, `PlanDiagramView` |
| Modals | Panel settings, create requirement, task edit, Fan-Out, bind session, worktree |
| Slash commands | `/hub`, `/task [ready \| done <id> [summary] \| add <title>]` |
| Agent tools | `panel_overview`, `requirement_create`, `requirement_update`, `requirement_session_bind`, `task_upsert`, `task_ready`, `task_handoff` |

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
