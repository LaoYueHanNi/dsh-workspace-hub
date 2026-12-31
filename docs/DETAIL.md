# Workspace hub

Manage multiple independent repositories from a single product panel and spin up focused DeepSeek Harness (DSH) 0.4 multi-directory workspaces on demand for each cross-repo requirement.

## Highlights

- **Zero-intrusion product panels**: Register dozens of fixed local repositories in a panel pool without creating cluttered DSH workspaces.
- **On-demand 0.4 multi-directory workspaces**: Creating a requirement lazily creates one multi-directory DSH workspace with the requirement artifact folder as the main directory and only the selected repositories (or isolated Git worktrees) attached.
- **Controlled `AGENTS.md` sync + runtime naming rules**: Project topology stays synced inside `<!-- dsh-workspace-hub:begin/end -->` markers without touching hand-written notes, while natural-language naming rules are injected dynamically at runtime via `systemPrompt.context`.
- **Session lineage & safe archiving**: Track coordinator, project-focus, manually bound, and derived sub-sessions (with real-time events + envelope fallback from `dsh-session-tools`), archive in batches without touching workspaces, and undo with one click.
- **Three workbench views**: Split list view, interactive SVG requirement-project-session topology graph, and a zero-bloat native SVG Mermaid renderer for `flowchart` and `gantt` diagrams.
- **Optional Git worktree mode**: Soft-integrates with `@laoyuehanni/dsh-git-worktree` when installed to create per-requirement isolated worktrees and clean them safely with preflight checks.
