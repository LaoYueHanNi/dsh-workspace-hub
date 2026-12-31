export const STORE_VERSION = 1 as const

export const RPC_PATH = '/api/workspace-hub/rpc' as const
export const RPC_ROUTE = 'api/workspace-hub/rpc' as const
export const STATE_PATH = '/api/workspace-hub/state' as const
export const STATE_ROUTE = 'api/workspace-hub/state' as const

export interface WorkspaceHubStore {
  version: typeof STORE_VERSION
  panels: ProductPanel[]
  requirements: Requirement[]
  /**
   * Unique session ownership index keyed by sessionId.
   * Invariant: any sessionId belongs to at most one requirement or one panel discussion.
   */
  sessions: Record<string, ManagedSessionRecord>
  /** Session archive batches for one-click undo (including pin restoration). */
  archiveBatches: SessionArchiveBatch[]
}

export interface ProductPanel {
  id: string
  name: string
  /** Normalized absolute panel root directory holding requirement dirs and panelRoot/AGENTS.md. */
  panelRoot: string
  /** Pre-registered project pool maintained solely by this plugin (no automatic DSH workspaces). */
  projects: RegisteredProject[]
  /** Natural-language naming & scoping rules (injected dynamically via systemPrompt.context, never written to AGENTS.md). */
  namingRule: string
  /** Lazily created DSH workspace id for panel-level discussion sessions. */
  discussionWorkspaceId?: string
  createdAt: number
  updatedAt: number
}

export interface RegisteredProject {
  id: string
  name: string
  /** Fixed absolute local directory path. */
  path: string
  tags?: string[]
  note?: string
}

export type RequirementStatus = 'active' | 'completed'

export interface Requirement {
  id: string
  panelId: string
  title: string
  description?: string
  status: RequirementStatus
  /** Requirement-dedicated shared artifact directory (normalized absolute path). */
  dirPath: string
  /**
   * DSH 0.4 multi-directory workspace ID.
   * resources[0] = dirPath (main directory)
   * resources[1..M] = projects[].mountedPath (attached sub-projects or isolated worktrees)
   */
  workspaceId: string
  projects: RequirementProjectRef[]
  worktreeMode: {
    enabled: boolean
    defaultBranch?: string
  }
  planArtifacts: RequirementPlanRef[]
  createdAt: number
  updatedAt: number
  completedAt?: number
}

export interface RequirementProjectRef {
  projectId: string
  nameSnapshot: string
  repoPath: string
  mountedPath: string
  worktree?: {
    path: string
    branch: string
    baseBranch: string
    createdByHub: boolean
  }
}

export type ManagedSessionScope = 'panel-discussion' | 'requirement'
export type ManagedSessionRole = 'discussion' | 'coordinator' | 'project-focus' | 'derived'
export type ManagedSessionSource =
  | 'hub-ui'
  | 'manual-bind'
  | 'workspace-auto'
  | 'session-tools-event'
  | 'envelope-fallback'

export interface ManagedSessionRecord {
  sessionId: string
  scope: ManagedSessionScope
  panelId: string
  requirementId?: string
  role: ManagedSessionRole
  projectId?: string
  parentSessionId?: string
  source: ManagedSessionSource
  workspaceId?: string
  boundAt: number
}

export interface SessionArchiveBatch {
  id: string
  requirementId: string
  sessionIds: string[]
  /** Sessions that were pinned prior to archiving, restored when undoing the batch. */
  pinnedSessionIds?: string[]
  createdAt: number
  revertedAt?: number
}

export type PlanArtifactKind = 'flowchart' | 'gantt' | 'mixed'

export interface RequirementPlanRef {
  relativePath: string
  kind: PlanArtifactKind
  title?: string
}

// ---- Cross-plugin soft-integration contracts (zero hard npm dependency) ----

export interface SessionToolsCreatedEvent {
  fromSessionId: string
  toSessionId: string
  title?: string
  workspaceId: string
  cwd: string
  createdAt: number
}

export interface SessionToolsMessageSentEvent {
  fromSessionId: string
  toSessionId: string
  reply: boolean
  sentAt: number
}

export type WorktreeInProgressOp = 'merge' | 'rebase' | 'cherry-pick' | 'revert'

export interface GitWorktreeRepoInspection {
  isGitRepo: boolean
  currentBranch?: string
  branches?: string[]
}

export interface GitWorktreeEnsureInput {
  repoPath: string
  branch: string
  baseBranch?: string
  registerWorkspace?: false
}

export interface GitWorktreeEnsureResult {
  worktreePath: string
  branch: string
  reused: boolean
}

export interface GitWorktreeInspectResult {
  exists: boolean
  /** Normalized count of uncommitted changes (mapped from uncommittedCount or dirty). */
  uncommittedCount?: number
  dirty?: number
  /** Count of commits ahead of upstream when upstream exists. */
  aheadCount?: number
  ahead?: number
  branch?: string
  inProgressOp?: WorktreeInProgressOp
  conflicted?: boolean
}

export interface GitWorktreeBridgeService {
  readonly apiVersion: 1
  inspectRepo(repoPath: string): Promise<GitWorktreeRepoInspection>
  ensureWorktree(input: GitWorktreeEnsureInput): Promise<GitWorktreeEnsureResult>
  inspectWorktree(worktreePath: string): Promise<GitWorktreeInspectResult>
  removeWorktree(input: { worktreePath: string; force?: boolean }): Promise<{ removed: boolean }>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    gitWorktreeService?: GitWorktreeBridgeService
  }
  interface Events {
    /**
     * Emitted by @laoyuehanni/dsh-session-tools when session_create creates a derived session.
     * @mode emit
     * @param event - Created session lineage payload.
     */
    'session-tools/session-created'(event: SessionToolsCreatedEvent): void
    /**
     * Emitted by @laoyuehanni/dsh-session-tools when session_send dispatches a message.
     * @mode emit
     * @param event - Dispatched message payload.
     */
    'session-tools/message-sent'(event: SessionToolsMessageSentEvent): void
  }
}

// ---- Wire / Client-Host RPC types ----

export interface SessionRuntimeInfo {
  sessionId: string
  title: string
  cwd?: string
  workspaceId?: string
  archived: boolean
  pinned: boolean
  active: boolean
  /** DSH list metadata: true while this session has not started any turn (empty draft). */
  blank?: boolean
  updatedAt?: number
  existsInHost: boolean
}

export interface RequirementWorkspaceHealth {
  workspaceExists: boolean
  unavailablePaths: string[]
  reusedExistingWorkspace?: boolean
}

export interface HubStateSnapshot {
  version: typeof STORE_VERSION
  panels: ProductPanel[]
  requirements: Requirement[]
  sessions: Record<string, ManagedSessionRecord>
  archiveBatches: SessionArchiveBatch[]
  sessionRuntime: Record<string, SessionRuntimeInfo>
  unboundSessions: SessionRuntimeInfo[]
  requirementHealth: Record<string, RequirementWorkspaceHealth>
  capabilities: {
    gitWorktreeAvailable: boolean
    windowsSandboxRestricted: boolean
  }
}

export interface HostDirectoryItem {
  workspaceId: string
  title: string
  path: string
}

export interface ArtifactEntry {
  name: string
  relativePath: string
  absolutePath: string
  isDirectory: boolean
  size?: number
  updatedAt?: number
  managed?: boolean
  children?: ArtifactEntry[]
}

export interface PlanDiagramEntry {
  id: string
  relativePath: string
  absolutePath: string
  title: string
  kind: 'flowchart' | 'gantt'
  source: string
  registered: boolean
}

export interface WorktreeInspectItem {
  projectId: string
  name: string
  repoPath: string
  mountedPath: string
  isGitRepo: boolean
  currentBranch?: string
  branches: string[]
  worktreePath?: string
  worktreeBranch?: string
  exists?: boolean
  uncommittedCount?: number
  aheadCount?: number
  inProgressOp?: WorktreeInProgressOp
  conflicted?: boolean
  occupiedByRequirement?: { requirementId: string; title: string }
}

export interface ArchiveSessionsResult {
  batch?: SessionArchiveBatch
  archivedIds: string[]
  skippedActive: Array<{ sessionId: string; reasons: string[] }>
  errors: Array<{ sessionId: string; message: string }>
}

export interface UnarchiveSessionsResult {
  batchId: string
  restoredIds: string[]
  restoredPinnedIds: string[]
}

export interface CreatePanelInput {
  name: string
  panelRoot: string
  projects?: Array<Omit<RegisteredProject, 'id'> & { id?: string }>
  namingRule?: string
}

export interface UpdatePanelInput {
  panelId: string
  name?: string
  panelRoot?: string
  projects?: Array<Omit<RegisteredProject, 'id'> & { id?: string }>
  namingRule?: string
}

export interface CreateRequirementInput {
  panelId: string
  title: string
  description?: string
  dirMode?: 'auto' | 'custom' | 'existing'
  dirName?: string
  existingDirPath?: string
  projectIds: string[]
  enableWorktree?: boolean
  branchName?: string
  baseBranches?: Record<string, string>
}

export interface UpdateRequirementInput {
  requirementId: string
  title?: string
  description?: string
  status?: RequirementStatus
  addProjectIds?: string[]
  removeProjectIds?: string[]
  planArtifacts?: RequirementPlanRef[]
}

export type HubRpcRequest =
  | { action: 'state.get'; payload?: Record<string, never> }
  | { action: 'panel.create'; payload: CreatePanelInput }
  | { action: 'panel.update'; payload: UpdatePanelInput }
  | { action: 'panel.delete'; payload: { panelId: string } }
  | { action: 'panel.discussionSession'; payload: { panelId: string; title?: string } }
  | { action: 'requirement.create'; payload: CreateRequirementInput }
  | { action: 'requirement.update'; payload: UpdateRequirementInput }
  | { action: 'requirement.rebuildWorkspace'; payload: { requirementId: string } }
  | { action: 'session.create'; payload: { requirementId: string; projectId?: string; title?: string } }
  | {
      action: 'session.bind'
      payload: {
        requirementId?: string
        sessionId: string
        action: 'bind' | 'unbind'
        projectId?: string
      }
    }
  | { action: 'session.archive'; payload: { requirementId: string; stopActivity?: boolean } }
  | { action: 'session.unarchive'; payload: { requirementId: string; batchId?: string } }
  | { action: 'worktree.inspect'; payload: { requirementId?: string; panelId?: string; projectIds?: string[]; branchName?: string; mode: 'enable' | 'clean' } }
  | { action: 'worktree.enable'; payload: { requirementId: string; branchName: string; baseBranches?: Record<string, string> } }
  | { action: 'worktree.clean'; payload: { requirementId: string; force?: boolean } }
  | { action: 'artifacts.list'; payload: { requirementId: string } }
  | { action: 'artifacts.read'; payload: { requirementId: string; relativePath: string } }
  | { action: 'artifacts.create'; payload: { requirementId: string; relativePath: string; content?: string } }
  | { action: 'host.directories'; payload?: Record<string, never> }

export type HubRpcResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } }
