# Workspace hub

Multi-repo AI requirement kanban and multi-agent delivery command center for DeepSeek Harness (dsh) 0.4. Register dozens of local repositories in zero-intrusion product panels, lazily create one multi-directory DSH workspace per requirement, orchestrate parallel agents through a portable task DAG, and track delivery across the workbench and Chat view with zero third-party runtime dependencies.

## Product model and workflows

Workspace Hub V2 organizes work into four layers:

1. **Product panel (`ProductPanel`)**: Holds the panel root directory, a pre-registered pool of local repositories (zero DSH workspaces created), a runtime-only `namingRule`, and a soft `wipLimit` (default `3`; `0` disables alerts).
2. **Requirement (`Requirement`)**: Lazily creates one multi-directory DSH 0.4 workspace (`resources[0]` is the shared requirement directory `dirPath`; `resources[1..M]` are attached repositories or isolated Git worktrees). Uses a fixed 5+1 semantic state machine:
   - `triage` / `shaping` → **Shaping** column (define scope, acceptance criteria, repositories, and initial task DAG)
   - `in_progress` → **In Progress** column (parallel implementation across repositories; monitored by `wipLimit`)
   - `in_review` → **In Review** column (cross-repo integration, diff checks, and verification)
   - `completed` → **Completed** column (collapsible by default; keeps workspace, sessions, and worktrees intact)
   - `canceled` → **Canceled** (filter-visible; follows the same conservative lifecycle)
3. **Work task DAG (`WorkTask`)**: Persisted inside `<reqDir>/.workspace-hub/tasks.jsonl` with short IDs (`T-1`, `T-2`, ...), monotonic `revision` CAS optimistic locking, `blockedBy` DFS cycle validation, `writeScopes` prefix-overlap soft warnings, `acceptanceCriteria`, and structured `handoff` receipts (`summary`, `verification`, `artifacts`).
4. **Managed session (`ManagedSessionRecord`)**: Every `sessionId` belongs to at most one panel discussion or one requirement. Roles are `discussion`, `coordinator`, `project-focus`, and `derived`.

### End-to-end delivery flow

1. **Shape in discussion**: Open the panel discussion session to brainstorm goals, check duplicates with `panel_overview`, and create a requirement (optionally with `initialTasks`) using `requirement_create`.
2. **Manage on the kanban board**: Drag requirement cards across columns, inspect WIP alerts, and watch red collision badges when multiple `in_progress`/`in_review` requirements mount the same non-worktree repository.
3. **Execute in the requirement cockpit**:
   - **Single dispatch**: Open a focused session (reusing blank drafts when available) or launch with a structured task prompt that marks the task `in_progress` and assigns `ownerSessionId`.
   - **Batch Fan-Out**: Select multiple `ready` tasks and dispatch them in one wave. The modal preflights `writeScopes` overlaps before creating isolated sessions. Completed tasks never auto-launch downstream waves; newly unlocked `ready` tasks surface via SSE for human or coordinator review.
4. **Review and clean up**: Check the cross-repo delivery readiness matrix (branch, dirty count, ahead count, conflicts, and DSH `workspaceChanges` summary), preview shared artifacts in the read-only drawer or jump to the Chat right panel, and archive sessions in batches with one-click undo (restoring pinned state).

## Workbench views and DSH 0.4 integration

- **Four workbench views**:
  - `KanbanBoardView`: Panel overview with 5+1 stages, drag-and-drop transitions, WIP soft alerts, repo collision indicators, and repository/tag/keyword filtering.
  - `RequirementCockpit`: Stage bar, task board and handoff receipts, cross-repo delivery readiness matrix, coordinator/sub-session lineage tree with live `SessionStatusDot`, and shared artifact drawer.
  - `TopologyView`: Switch between the requirement four-layer SVG graph (`requirement → project → task → session`) and the panel shared-repo collision graph.
  - `PlanDiagramView`: Default live SVG flowchart generated from `WorkTask` DAG dependencies (click any node to focus the task or session), plus a zero-bloat native SVG renderer for static Mermaid `flowchart` and `gantt` documents (unsupported syntax falls back to source view).
- **Six modals**: `PanelSettingsModal`, `CreateRequirementModal`, `TaskEditModal`, `FanOutModal`, `BindSessionModal`, and `WorktreeModal`.
- **Top-bar `AttentionBar`**: Optionally consumes `uiSession:sessionStatus` to surface `pendingInteraction` (approval/question), `completionFailed`, `repoCollisions`, `running`, and `completionUnread` sessions with one-click navigation.
- **Chat view fusion**: Registers `ChatRequirementCard` at `conversation.session.panel.section` (`id: 'workspace-hub'`, auto-hidden for unmanaged sessions) and reports parallel sub-session activity to `sessionPanelActivities` (Session Dynamic Island).
- **Graceful degradation**: All non-core host and client integrations (`uiSession:sessionStatus`, `sessionPanelActivities`, `conversation.session.panel.section`, `workspaceChanges`, `commands`, `sandboxPolicy`) use optional Cordis injection and degrade silently when unavailable.

## Two-layer storage layout

Global registry shards live under `$DSH_HOME/workspace-hub/`:

```text
$DSH_HOME/workspace-hub/
├── registry.json        # version: 2 — panels[] and requirementIndex[]
├── registry.json.bak
├── sessions.json        # version: 2 — single-ownership session index
├── sessions.json.bak
├── archives.json        # version: 2 — undoable archive batches (with pinned IDs)
└── archives.json.bak
```

Each shard uses `FileShardStore` (serialized Promise write queue, `.tmp` → `fsync` → `.bak` → `rename`, automatic fallback to `.bak` on corruption).

Per-requirement portable state lives alongside the requirement directory:

```text
<reqDir>/.workspace-hub/
├── manifest.json        # Requirement metadata copy
└── tasks.jsonl          # Single source of truth for WorkTask DAG (Git-friendly)
```

If a requirement directory is temporarily unavailable, the global board still renders the card from `registry.json` with a directory-unavailable indicator instead of failing startup.

### Controlled `AGENTS.md` sync

Workspace Hub updates only content inside `<!-- dsh-workspace-hub:begin -->` and `<!-- dsh-workspace-hub:end -->` while preserving all external text verbatim. Only stable topology, directory paths, and collaboration instructions are written; volatile requirement statuses, task progress, and `namingRule` stay out of disk files and are injected dynamically via `ctx.systemPrompt.context` (`interpolate: false`).

## Communication protocol (27 RPC actions + SSE)

All endpoints are registered via `ctx.connection.fetch.register` (compatible with Web HTTP and Electron IPC, with owner authentication enforced by the host).

- **`POST /api/workspace-hub/rpc`**: Validated with `@deepseek-ai/schemastery` and structured `HubDomainError` responses across 27 actions:
  - State & health (3): `state.get`, `requirement.inspectHealth`, `requirement.inspectChanges`
  - Panels (4): `panel.create`, `panel.update`, `panel.delete`, `panel.discussionSession`
  - Requirements (4): `requirement.create`, `requirement.update`, `requirement.delete`, `requirement.rebuildWorkspace`
  - Task DAG (5): `task.list`, `task.upsert`, `task.delete`, `task.handoff`, `task.dispatch`
  - Sessions (4): `session.create`, `session.bind` (accepts `projectId: null` / `taskId: null`), `session.archive`, `session.unarchive`
  - Worktrees (3): `worktree.inspect`, `worktree.enable`, `worktree.clean` (accepts `deleteManagedFocusWorkspaces`)
  - Artifacts & host (4): `artifacts.list`, `artifacts.read`, `artifacts.create`, `host.directories`
- **`GET /api/workspace-hub/events`**: SSE stream carrying monotonic `rev` IDs, keepalive heartbeats, and `Last-Event-ID` / `?since=<rev>` replay from an in-memory ring buffer (falling back to `snapshot.reset` when outside the window).

## Agent tools (7) and dynamic context (4 roles)

All seven tools run with `host: 'independent'` and infer `panelId`, `requirementId`, and `taskId` from `exec.agent?.session?.id` when omitted:

| Tool | Mode | Purpose |
|---|---|---|
| `panel_overview` | Read | Inspect panels, project pools, 5+1 requirements, task summaries, main-repo collisions, and single-requirement details (session tree, DAG summary, artifacts). |
| `requirement_create` | Write | Create a requirement (defaults to `shaping`) with priority, tags, repositories, optional worktrees, and optional `initialTasks`. |
| `requirement_update` | Write | Update title, description, 5+1 status, priority, tags, attached projects, or static `planArtifacts`. |
| `requirement_session_bind` | Write | Bind or unbind sessions with strict single-ownership checks; supports `projectId: null` and `taskId: null` to clear tags. |
| `task_upsert` | Write | Batch-create or update `WorkTask` items with `expectedRevision` CAS checks and DFS cycle detection; returns `ready` state and `writeScopeWarnings`. |
| `task_ready` | Read | List ready, in-progress, and blocked tasks (optionally filtered by `projectId`) plus write-scope conflict warnings. |
| `task_handoff` | Write | Mark a task `done`, `in_review`, or `blocked` with a structured `handoff` receipt and return newly unlocked downstream ready tasks. |

Dynamic prompt context is injected for four roles via `ctx.systemPrompt.context`:
- **`panel-discussion`**: Shaping workflow and panel `namingRule`.
- **`coordinator`**: Coordination guidance, compact DAG counters (Ready / InProgress / Blocked), and panel `namingRule`.
- **`project-focus`**: Single-repository boundary, attached path, and bound task contract (title, description, acceptance criteria, `writeScopes`).
- **`derived`**: Lightweight task contract header for spawned sub-sessions so they stay scoped and report back via `task_handoff`.

## Slash commands

Registered optionally via `ctx.commands` (zero-LLM latency):

```text
/hub                                    # Show current panel or requirement overview, collisions, and ready tasks
/task                                   # Same as /task ready
/task ready [projectId]                 # List ready, in-progress, and blocked tasks (optional project filter)
/task done <taskId> [summary]           # Mark a task done and list newly unlocked downstream tasks
/task add <title>                       # Add a new task to the current requirement
```

## Worktree and companion plugin integration

Workspace Hub has zero runtime dependencies and soft-integrates with two optional companion plugins:

- **`@laoyuehanni/dsh-git-worktree` (`gitWorktreeService`, `apiVersion: 1`)**:
  - Enables per-requirement isolated worktrees across multiple Git repositories with **Saga rollback compensation** (if repository *k* fails, newly created worktrees from steps `1..k-1` are removed in reverse order).
  - Automatically registers `<repo>/.git` (`commondir`) as a sandbox writable root for linked worktrees.
  - Powers Git inspection in the cross-repo delivery readiness matrix (branch, dirty count, ahead count, conflicts, in-progress operations).
  - Cleaning worktrees offers an optional checkbox to unregister temporary focus workspaces created by Hub while preserving all session logs.
- **`@laoyuehanni/dsh-session-tools`**:
  - Listens to `session-tools/session-created` and `session-tools/message-sent` events (with envelope-regex fallback) to automatically attach derived sub-sessions into the requirement lineage tree.

## Troubleshooting

- **Missing optional integrations**: If `@laoyuehanni/dsh-git-worktree`, `uiSession:sessionStatus`, `sessionPanelActivities`, or `ctx.commands` are not installed, Workspace Hub logs no errors and falls back gracefully to directory health checks, basic running indicators, and workbench-only controls.
- **Requirement directory unavailable**: Verify the directory path on disk or relocate it. The kanban card stays visible from `registry.json` with a warning badge.
- **Task revision conflict (`task-revision-conflict`)**: Call `task_ready` or refresh the cockpit to fetch the latest `revision` before retrying `task_upsert` or `task_handoff`.
- **Dependency cycle (`task-cycle-detected`)**: Remove circular references in `blockedBy` and retry.
- **Cross-requirement main-repo collision**: Enable Worktree mode on one of the conflicting `in_progress`/`in_review` requirements so parallel agents do not edit the same working tree.
- **Broken or stale `store.json` from V1**: V2 uses `version: 2` sharded storage (`registry.json`, `sessions.json`, `archives.json`) and `<reqDir>/.workspace-hub/tasks.jsonl`; there is no automatic migration from V1 `store.json`.
- **RPC validation errors**: All 27 RPC actions validate payloads with Schemastery and return HTTP `400` with field-level details.
