# Workspace hub

Multi-repository requirement management plugin for DeepSeek Harness (DSH 0.4): group a product's repositories in one panel, open multi-directory workspaces per requirement, split tasks, coordinate parallel agents, and track progress across the workbench and Chat view.

## Domain model and workflow

Workspace Hub manages four core entities:

1. **Panel (`ProductPanel`)**: Represents one product, holding its root folder, registered projects (without creating DSH workspaces upfront), runtime naming/scoping guidelines, and a soft in-progress limit (default `3`; `0` disables warnings).
2. **Requirement (`Requirement`)**: Creates one multi-directory DSH workspace containing the requirement folder and attached projects. Stage transitions follow an enforced table with flexible rollbacks:
   - `triage` → `shaping`, `in_progress`, `canceled`
   - `shaping` → `triage`, `in_progress`, `canceled`
   - `in_progress` → `shaping`, `in_review`, `canceled`
   - `in_review` → `in_progress`, `completed`, `canceled`
   - `completed` → `in_progress` (reopen)
   - `canceled` → `triage` (reactivate)
   - New requirements may start in `triage`, `shaping`, or `in_progress`, with optional `projectIds`.
3. **Task (`WorkTask`)**: Stored in `<reqDir>/.workspace-hub/tasks.jsonl` using 4 statuses (`pending`, `in_progress`, `done`, `canceled`) plus optional `blockedReason`. Includes CAS `revision` checks, acyclic `blockedBy` validation (allowing pre-existing edges to canceled blockers while rejecting newly added ones), `writeScopes` overlap warnings, `acceptanceCriteria`, `handoff` notes, and optional `dispatch` wave metadata (`batchId`, `bySessionId`, `dispatchedAt`, `reportedRevision`) for session-dispatched tasks. Legacy 6-status files auto-migrate on read (`in_review` → `done`, `blocked` → `pending` + `blockedReason`).
4. **Session (`ManagedSessionRecord`)**: Each session belongs to at most one panel discussion or one requirement, with roles `discussion`, `coordinator`, `project-focus`, `task` (task execution session without a bound project), and `derived`. Sessions spawned via Agent `task_dispatch` record `dispatchedBySessionId` independently from `parentSessionId`, keeping coordinator sessions cleanly separated in the Sessions view. Legacy `sessions.json` entries carrying `role: 'coordinator'` with a `taskId` auto-migrate on load to `task` (or `project-focus` when `projectId` is present).

## Views and interaction

- **Two-level navigation**:
  - Top bar shows panel views (**Board** and **Repo map**) alongside the **Attention** summary.
  - Clicking a card or one of the 5 most recent requirements in the sidebar opens the **Requirement detail** view with breadcrumb navigation and sub-tabs: **Tasks**, **Dependencies**, **Repositories**, **Sessions**, and **Files**.
- **Board**: Supports drag-and-drop (invalid target columns dim and reject drops) plus an accessible `…` menu per card, directory-unavailable badges, repo conflict flags, and advisory next-stage hints.
- **Requirement detail**:
  - Compact 2-row header with legal target stage dropdown, contextual primary CTA, and overflow menu.
  - Status-aware task cards show write-scope overlap chips, direct jumps to owner sessions with live status dots, and expandable handoff notes.
  - Force-stopping running sessions during archive asks for confirmation with the affected session count, and the archive notice includes a 10-second Undo action.
- **Dependencies and Repo map**:
  - Dependencies renders topological task layers with owner-session status badges and previews static Mermaid flowcharts/Gantt charts.
  - Repo map visualizes panel-wide requirement-to-repository links, highlighting direct main-repo conflicts and Worktree isolation.
- **Chat integration**: Shows requirement context and acceptance checklist in the Chat side panel, plus parallel session activity in the dynamic island.

## Storage and data-loss protection

Global shards live under `$DSH_HOME/workspace-hub/`:

```text
$DSH_HOME/workspace-hub/
├── registry.json        # Panels and requirements index
├── registry.json.bak
├── sessions.json        # Single-owner session bindings
├── sessions.json.bak
├── archives.json        # Undoable archive batches
└── archives.json.bak
```

Each requirement directory holds:

```text
<reqDir>/.workspace-hub/
├── manifest.json        # Exported metadata copy (not read by the plugin)
└── tasks.jsonl          # Single source of truth for tasks (Git-friendly)
```

Task persistence guarantees:
- Only `ENOENT` means "no tasks". Any other read/access failure returns `requirement-dir-unavailable` without populating an empty cache or overwriting disk data.
- Before writing, `mtime`/`size` is compared against the cache so external edits are reloaded automatically.
- If corrupted lines were skipped on read, the original file is backed up to `tasks.jsonl.corrupt-<timestamp>` prior to rewriting.

## Protocol (27 RPC actions + SSE)

- `POST /api/workspace-hub/rpc`: Schemastery-validated payloads returning `400 bad-request` with field paths on invalid inputs, and structured `HubWarning[]` (`{ code, params?, message }`) translated client-side.
- `GET /api/workspace-hub/events`: SSE stream with monotonic `rev` and replay buffer. The client completes its initial `state.get` before connecting with `sinceRev` to avoid startup race drops.
- Live session status: When `uiSession:sessionStatus` is bound, it is the sole authority for running state; `runtime.active` is used only as a fallback when unbound.

## Agent tools (9) and slash commands

All tools infer `panelId`, `requirementId`, and `taskId` from the calling session when omitted:

| Tool | Mode | Purpose |
|---|---|---|
| `panel_overview` | Read | Inspect panels, projects, active requirements, and repo conflicts; returns compact counts plus ready/in-progress tasks for the selected requirement (use `task_ready({ includeAll: true })` for the full list). |
| `requirement_create` | Write | Create a requirement (`triage`/`shaping`/`in_progress`, optional `projectIds`). |
| `requirement_update` | Write | Update requirement fields, stage (enforcing transitions), projects, and `planArtifacts`. |
| `requirement_session_bind` | Write | Bind/unbind sessions; pass `null` to clear project or task tags. |
| `task_upsert` | Write | Batch-create or update tasks (`expectedRevision` required on updates; `blockedReason: null` unblocks); returns modified and newly ready tasks only. |
| `task_ready` | Read | List ready, in-progress, and blocked tasks plus write-scope overlaps; pass `includeAll: true` for all tasks. |
| `task_dispatch` | Write | Coordinator dispatch tool: opens sessions, claims tasks, records wave dispatch metadata for the calling session, and sends instructions, returning `{ dispatched, failed, warnings }`. |
| `task_claim` | Write | Explicit claim tool for task, project-focus, or derived sessions before starting work. |
| `task_handoff` | Write | Record `done` or `blocked` handoff notes (`expectedRevision` required for non-owner callers); for session-dispatched batches, queues an aggregated wave callback to the dispatching session when the batch finishes, unlocks downstream tasks, or becomes blocked. |

Slash commands (optionally registered via `ctx.commands`):

```text
/hub                                    # Overview of current panel/requirement, repo conflicts, and ready tasks
/task                                   # Same as /task ready
/task ready [projectId]                 # List ready, in-progress, and blocked tasks
/task done <taskId> [summary]           # Mark a task done and list newly ready tasks
/task add <title>                       # Quickly add a task
```

## Companion plugins and troubleshooting

- **`@laoyuehanni/dsh-git-worktree` (`apiVersion: 1`)**: Enables multi-repo Worktrees with Saga rollback, Git status inspection, and Worktree cleanup. Degrades cleanly when absent.
- **`@laoyuehanni/dsh-session-tools`**: Retained as a fallback channel for ad-hoc collaborative sessions unrelated to specific tasks.
- **Troubleshooting**:
  - `requirement-dir-unavailable`: Restore directory access before modifying tasks.
  - `requirement-invalid-transition`: Pick one of the allowed target stages listed in the error.
  - `task-revision-conflict`: Re-read the latest revision with `task_ready` (the edit modal reloads automatically) before saving.
  - `task-not-ready` / `task-already-claimed`: Check unmet dependencies or pass `reassign: true` if intentionally reassigning.
