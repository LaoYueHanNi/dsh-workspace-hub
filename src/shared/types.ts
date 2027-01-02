export const HUB_SCHEMA_VERSION = 2 as const

export const RPC_PATH = '/api/workspace-hub/rpc' as const
export const RPC_ROUTE = 'api/workspace-hub/rpc' as const
export const STATE_PATH = '/api/workspace-hub/state' as const
export const STATE_ROUTE = 'api/workspace-hub/state' as const
export const EVENTS_PATH = '/api/workspace-hub/events' as const
export const EVENTS_ROUTE = 'api/workspace-hub/events' as const

export type HubErrorCode =
  | 'bad-request'
  | 'not-found'
  | 'session-ownership-conflict'
  | 'task-revision-conflict'
  | 'task-cycle-detected'
  | 'task-not-ready'
  | 'task-already-claimed'
  | 'requirement-invalid-transition'
  | 'requirement-dir-unavailable'
  | 'worktree-branch-conflict'
  | 'worktree-dirty'
  | 'worktree-service-unavailable'
  | 'prompt-dispatch-unavailable'
  | 'internal-error'

export type HubWarningCode =
  | 'write-scope-overlap'
  | 'write-scope-batch-overlap'
  | 'agents-md-malformed-markers'
  | 'manifest-sync-failed'
  | 'worktree-service-unavailable'
  | 'worktree-non-git-skipped'
  | 'worktree-already-absent'
  | 'worktree-removed-project-leftover'
  | 'workspace-reused-existing'
  | 'workspace-title-failed'
  | 'workspace-missing'
  | 'workspace-resource-missing'
  | 'focus-workspace-unregister-failed'
  | 'tasks-corrupt-backup'

export interface HubWarning {
  code: HubWarningCode
  params?: Record<string, string | number>
  /** English fallback message for host logs and Agent tools. */
  message: string
}

export type RequirementStatus =
  | 'triage'
  | 'shaping'
  | 'in_progress'
  | 'in_review'
  | 'completed'
  | 'canceled'

export type PriorityLevel = 'urgent' | 'high' | 'medium' | 'low'

export type WorkTaskStatus =
  | 'pending'
  | 'in_progress'
  | 'done'
  | 'canceled'

export type PlanArtifactKind = 'flowchart' | 'gantt' | 'mixed'

export interface RegisteredProject {
  id: string
  name: string
  /** Fixed absolute local directory path. */
  path: string
  tags?: string[]
  note?: string
}

export type RegisteredProjectInput = Omit<RegisteredProject, 'id'> & { id?: string }

export interface ProductPanel {
  id: string
  name: string
  /** Normalized absolute panel root directory holding requirement dirs and panelRoot/AGENTS.md. */
  panelRoot: string
  /** Pre-registered project pool maintained solely by this plugin (zero DSH workspace intrusion). */
  projects: RegisteredProject[]
  /** Natural-language naming & scoping rules (injected dynamically via systemPrompt.context, never written to AGENTS.md). */
  namingRule: string
  /** Soft WIP limit for the in_progress column (default 3; 0 disables warning). */
  wipLimit: number
  /** Lazily created DSH workspace id for panel-level discussion sessions. */
  discussionWorkspaceId?: string
  createdAt: number
  updatedAt: number
}

export interface RequirementPlanRef {
  relativePath: string
  kind: PlanArtifactKind
  title?: string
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

export interface Requirement {
  id: string
  panelId: string
  title: string
  description?: string
  status: RequirementStatus
  priority?: PriorityLevel
  tags?: string[]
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
  /** Supplemental static Mermaid design document registrations. */
  planArtifacts: RequirementPlanRef[]
  /** Lazily created temporary project-focus DSH workspace IDs for this requirement's worktrees. */
  managedFocusWorkspaceIds?: string[]
  createdAt: number
  updatedAt: number
  completedAt?: number
}

export interface WorkTaskAcceptanceCriterion {
  text: string
  done: boolean
}

export interface WorkTaskHandoff {
  summary: string
  verification?: string
  artifacts?: string[]
  updatedAt: number
}

export interface WorkTaskDispatchMeta {
  batchId: string
  bySessionId: string
  dispatchedAt: number
  reportedRevision?: number
}

export interface TaskHandoffParentNotification {
  sessionId: string
  status: 'sent' | 'deferred' | 'skipped' | 'failed'
  reason?: string
}

/** Requirement-level persistent task node stored in `<reqDir>/.workspace-hub/tasks.jsonl`. */
export interface WorkTask {
  /** Human-readable short task identifier within a requirement (e.g. "T-1"). */
  id: string
  requirementId: string
  /** Monotonic optimistic-lock CAS revision number. */
  revision: number
  title: string
  description?: string
  status: WorkTaskStatus
  priority?: PriorityLevel
  /** Bound sub-project ID; omitted for cross-repo or shared design tasks. */
  projectId?: string
  /** Prerequisite blocker task IDs (validated as a DAG on write). */
  blockedBy: string[]
  /** Suggested path prefixes (relative to project or requirement directory) for write-scope collision warnings. */
  writeScopes: string[]
  acceptanceCriteria: WorkTaskAcceptanceCriterion[]
  /** Active session ID currently owning this task. */
  ownerSessionId?: string
  /** All historical session IDs that participated in this task. */
  sessionIds: string[]
  /** Optional reason explaining why this task is currently stuck/blocked. */
  blockedReason?: string
  handoff?: WorkTaskHandoff
  /** Wave dispatch metadata recorded only when dispatched by an Agent session via `task_dispatch` with `autoPrompt: true`. */
  dispatch?: WorkTaskDispatchMeta
  createdAt: number
  updatedAt: number
}

export interface WorkTaskWriteScopeWarning {
  taskId: string
  title: string
  scope: string
}

/** Derived in-memory task view computed from WorkTask records (never persisted). */
export interface WorkTaskView extends WorkTask {
  /** True when status is `pending`, not manually blocked, and every non-canceled task in `blockedBy` is `done`. */
  ready: boolean
  /** Blocker task IDs whose status is neither `done` nor `canceled`. */
  unresolvedBlockers: string[]
  /** Blocker task IDs whose status is `canceled` (treated as satisfied, surfaced for visibility). */
  canceledBlockers: string[]
  /** Non-blocking warnings for overlapping `writeScopes` with other `in_progress` tasks in the same requirement. */
  writeScopeWarnings: WorkTaskWriteScopeWarning[]
}

export interface RequirementTaskSummary {
  total: number
  pending: number
  ready: number
  inProgress: number
  done: number
  /** Count of non-terminal tasks carrying a non-empty `blockedReason`. */
  blocked: number
  canceled: number
  /** True when the requirement directory or `tasks.jsonl` could not be accessed. */
  unavailable?: boolean
}

export type ManagedSessionScope = 'panel-discussion' | 'requirement'
export type ManagedSessionRole = 'discussion' | 'coordinator' | 'project-focus' | 'task' | 'derived'
export type ManagedSessionSource =
  | 'hub-ui'
  | 'task-dispatch'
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
  /** Focused or dispatched WorkTask ID associated with this session. */
  taskId?: string
  parentSessionId?: string
  /** Session ID that dispatched this session via `task_dispatch` (never written to `parentSessionId`). */
  dispatchedBySessionId?: string
  source: ManagedSessionSource
  workspaceId?: string
  boundAt: number
}

export interface SessionArchiveBatch {
  id: string
  requirementId: string
  sessionIds: string[]
  /** Sessions pinned before archiving, restored when undoing the batch. */
  pinnedSessionIds?: string[]
  createdAt: number
  revertedAt?: number
}

export interface RepoCollisionWarning {
  repoPath: string
  projectName: string
  requirementIds: string[]
}

// ---- Cross-plugin soft-integration contracts (zero hard npm dependency) ----

export interface SessionToolsCreatedEvent {
  fromSessionId: string
  toSessionId: string
  title?: string
  workspaceId: string
  cwd: string
  taskId?: string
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

// ---- Wire / Snapshot / Inspection types ----

export interface SessionRuntimeInfo {
  sessionId: string
  title: string
  cwd?: string
  workspaceId?: string
  archived: boolean
  pinned: boolean
  /** Sampled at `state.get` time; fallback only when host `uiSession:sessionStatus` is unavailable. */
  active: boolean
  /** DSH list metadata: true while this session has not started any turn (empty draft). */
  blank?: boolean
  updatedAt?: number
  existsInHost: boolean
}

export interface HubCapabilities {
  gitWorktreeAvailable: boolean
  windowsSandboxRestricted: boolean
  promptDispatchAvailable: boolean
  workspaceChangesAvailable: boolean
  commandsAvailable: boolean
}

/** Fast in-memory index snapshot returned by `state.get` (never performs full disk or Git probes). */
export interface HubStateSnapshot {
  version: typeof HUB_SCHEMA_VERSION
  rev: number
  panels: ProductPanel[]
  requirements: Requirement[]
  taskSummaries: Record<string, RequirementTaskSummary>
  sessions: Record<string, ManagedSessionRecord>
  archiveBatches: SessionArchiveBatch[]
  sessionRuntime: Record<string, SessionRuntimeInfo>
  unboundSessions: SessionRuntimeInfo[]
  repoCollisions: RepoCollisionWarning[]
  capabilities: HubCapabilities
}

/** On-demand single-requirement directory & workspace health check (`requirement.inspectHealth`). */
export interface RequirementHealthReport {
  requirementId: string
  workspaceExists: boolean
  dirExists: boolean
  unavailablePaths: string[]
  checkedAt: number
}

export interface RequirementDeliveryProjectItem {
  projectId: string
  name: string
  repoPath: string
  mountedPath: string
  isWorktree: boolean
  isGitRepo?: boolean
  branch?: string
  uncommittedCount?: number
  aheadCount?: number
  inProgressOp?: WorktreeInProgressOp
  conflicted?: boolean
  dirAvailable: boolean
}

export interface RequirementDeliverySessionChangeFile {
  path: string
  display: string
  added: number
  deleted: number
  binary?: true
  oversized?: true
}

export interface RequirementDeliverySessionChange {
  sessionId: string
  sessionTitle: string
  turn: number
  seq: number
  cwd: string
  totalFiles: number
  added: number
  deleted: number
  files: RequirementDeliverySessionChangeFile[]
}

/** On-demand cross-repo delivery readiness summary (`requirement.inspectChanges`). */
export interface RequirementDeliverySummary {
  requirementId: string
  gitWorktreeAvailable: boolean
  projects: RequirementDeliveryProjectItem[]
  sessionChanges: RequirementDeliverySessionChange[]
  checkedAt: number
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

// ---- RPC Request / Response Inputs & Maps ----

export interface CreatePanelInput {
  name: string
  panelRoot: string
  projects?: RegisteredProjectInput[]
  namingRule?: string
  wipLimit?: number
}

export interface UpdatePanelInput {
  panelId: string
  name?: string
  panelRoot?: string
  projects?: RegisteredProjectInput[]
  namingRule?: string
  wipLimit?: number
}

export interface CreateWorkTaskInput {
  id?: string
  title: string
  description?: string
  status?: WorkTaskStatus
  priority?: PriorityLevel
  projectId?: string
  blockedBy?: string[]
  writeScopes?: string[]
  acceptanceCriteria?: WorkTaskAcceptanceCriterion[]
  blockedReason?: string
}

export interface UpsertWorkTaskItem {
  id?: string
  expectedRevision?: number
  title?: string
  description?: string | null
  status?: WorkTaskStatus
  priority?: PriorityLevel | null
  projectId?: string | null
  blockedBy?: string[]
  writeScopes?: string[]
  acceptanceCriteria?: WorkTaskAcceptanceCriterion[]
  blockedReason?: string | null
}

export interface CreateRequirementInput {
  panelId: string
  title: string
  description?: string
  status?: RequirementStatus
  priority?: PriorityLevel
  tags?: string[]
  dirMode?: 'auto' | 'custom' | 'existing'
  dirName?: string
  existingDirPath?: string
  projectIds?: string[]
  enableWorktree?: boolean
  branchName?: string
  baseBranches?: Record<string, string>
  initialTasks?: CreateWorkTaskInput[]
}

export interface UpdateRequirementInput {
  requirementId: string
  title?: string
  description?: string | null
  status?: RequirementStatus
  priority?: PriorityLevel | null
  tags?: string[]
  addProjectIds?: string[]
  removeProjectIds?: string[]
  planArtifacts?: RequirementPlanRef[]
}

export interface TaskHandoffInput {
  requirementId: string
  taskId: string
  expectedRevision?: number
  status: 'done' | 'blocked'
  summary: string
  verification?: string
  artifacts?: string[]
  completedCriteriaIndices?: number[]
}

export interface TaskDispatchInput {
  requirementId: string
  taskIds: string[]
  autoPrompt: boolean
  customPromptPrefix?: string
  reassign?: boolean
}

export interface TaskDispatchItemResult {
  taskId: string
  sessionId: string
  workspaceId: string
  prompted: boolean
  record: ManagedSessionRecord
}

export interface TaskDispatchFailure {
  taskId: string
  code: HubErrorCode
  message: string
  details?: Record<string, unknown>
}

export interface HubRpcPayloadMap {
  'state.get': Record<string, never>
  'panel.create': CreatePanelInput
  'panel.update': UpdatePanelInput
  'panel.delete': { panelId: string }
  'panel.discussionSession': { panelId: string; title?: string }
  'requirement.create': CreateRequirementInput
  'requirement.update': UpdateRequirementInput
  'requirement.delete': { requirementId: string }
  'requirement.rebuildWorkspace': { requirementId: string }
  'requirement.inspectHealth': { requirementId: string }
  'requirement.inspectChanges': { requirementId: string }
  'task.list': { requirementId: string; projectId?: string; onlyReady?: boolean }
  'task.upsert': { requirementId: string; items: UpsertWorkTaskItem[] }
  'task.delete': { requirementId: string; taskId: string }
  'task.handoff': TaskHandoffInput
  'task.dispatch': TaskDispatchInput
  'session.create': { requirementId: string; projectId?: string; taskId?: string; title?: string }
  'session.bind': {
    requirementId?: string
    sessionId: string
    action: 'bind' | 'unbind'
    projectId?: string | null
    taskId?: string | null
  }
  'session.archive': { requirementId: string; stopActivity?: boolean }
  'session.unarchive': { requirementId: string; batchId?: string }
  'worktree.inspect': {
    mode: 'enable' | 'clean' | 'status'
    requirementId?: string
    panelId?: string
    projectIds?: string[]
    branchName?: string
  }
  'worktree.enable': { requirementId: string; branchName: string; baseBranches?: Record<string, string> }
  'worktree.clean': { requirementId: string; force?: boolean; deleteManagedFocusWorkspaces?: boolean }
  'artifacts.list': { requirementId: string }
  'artifacts.read': { requirementId: string; relativePath: string }
  'artifacts.create': { requirementId: string; relativePath: string; content?: string; overwrite?: boolean }
  'host.directories': Record<string, never>
}

export interface HubRpcResultMap {
  'state.get': HubStateSnapshot
  'panel.create': { panel: ProductPanel; warnings: HubWarning[] }
  'panel.update': { panel: ProductPanel; warnings: HubWarning[] }
  'panel.delete': { deletedRequirementIds: string[]; unboundSessionIds: string[] }
  'panel.discussionSession': { sessionId: string; workspaceId: string; record: ManagedSessionRecord }
  'requirement.create': { requirement: Requirement; tasks: WorkTaskView[]; warnings: HubWarning[] }
  'requirement.update': { requirement: Requirement; warnings: HubWarning[] }
  'requirement.delete': { deleted: boolean; unboundSessionIds: string[] }
  'requirement.rebuildWorkspace': { requirement: Requirement; warnings: HubWarning[] }
  'requirement.inspectHealth': RequirementHealthReport
  'requirement.inspectChanges': RequirementDeliverySummary
  'task.list': { requirementId: string; tasks: WorkTaskView[]; summary: RequirementTaskSummary }
  'task.upsert': { tasks: WorkTaskView[]; summary: RequirementTaskSummary; warnings: HubWarning[] }
  'task.delete': { deleted: boolean; tasks: WorkTaskView[]; summary: RequirementTaskSummary }
  'task.handoff': {
    task: WorkTaskView
    newlyReadyTasks: WorkTaskView[]
    summary: RequirementTaskSummary
    parentNotification?: TaskHandoffParentNotification
  }
  'task.dispatch': {
    dispatched: TaskDispatchItemResult[]
    failed: TaskDispatchFailure[]
    warnings: HubWarning[]
  }
  'session.create': { sessionId: string; workspaceId: string; record: ManagedSessionRecord }
  'session.bind': { action: 'bind' | 'unbind'; record?: ManagedSessionRecord; unbound?: boolean }
  'session.archive': ArchiveSessionsResult
  'session.unarchive': UnarchiveSessionsResult
  'worktree.inspect': WorktreeInspectItem[]
  'worktree.enable': { requirement: Requirement; warnings: HubWarning[] }
  'worktree.clean': {
    requirement: Requirement
    removedPaths: string[]
    deletedFocusWorkspaceIds: string[]
    warnings: HubWarning[]
  }
  'artifacts.list': { artifacts: ArtifactEntry[]; diagrams: PlanDiagramEntry[] }
  'artifacts.read': { relativePath: string; absolutePath: string; content: string; truncated: boolean }
  'artifacts.create': ArtifactEntry
  'host.directories': HostDirectoryItem[]
}

export type HubRpcAction = keyof HubRpcPayloadMap
export type HubRpcOptionalPayloadAction = 'state.get' | 'host.directories'

export type HubRpcRequest = {
  [K in HubRpcAction]: K extends HubRpcOptionalPayloadAction
    ? { action: K; payload?: HubRpcPayloadMap[K] }
    : { action: K; payload: HubRpcPayloadMap[K] }
}[HubRpcAction]

export interface HubErrorPayload {
  code: HubErrorCode
  message: string
  details?: Record<string, unknown>
}

export type HubRpcResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: HubErrorPayload }

// ---- SSE Incremental Domain Events ----

export type HubDomainEvent =
  | { rev: number; timestamp: number; kind: 'connected' }
  | { rev: number; timestamp: number; kind: 'snapshot.reset' }
  | { rev: number; timestamp: number; kind: 'panel.changed'; panel: ProductPanel }
  | {
      rev: number
      timestamp: number
      kind: 'panel.deleted'
      panelId: string
      deletedRequirementIds: string[]
      unboundSessionIds: string[]
    }
  | {
      rev: number
      timestamp: number
      kind: 'requirement.changed'
      requirement: Requirement
      taskSummary: RequirementTaskSummary
      repoCollisions: RepoCollisionWarning[]
    }
  | {
      rev: number
      timestamp: number
      kind: 'requirement.deleted'
      requirementId: string
      unboundSessionIds: string[]
      repoCollisions: RepoCollisionWarning[]
    }
  | {
      rev: number
      timestamp: number
      kind: 'tasks.changed'
      requirementId: string
      tasks: WorkTaskView[]
      summary: RequirementTaskSummary
    }
  | {
      rev: number
      timestamp: number
      kind: 'session.changed'
      record: ManagedSessionRecord
      runtime?: SessionRuntimeInfo
    }
  | {
      rev: number
      timestamp: number
      kind: 'session.removed'
      sessionIds: string[]
    }
  | {
      rev: number
      timestamp: number
      kind: 'archive.changed'
      batch: SessionArchiveBatch
    }
  | {
      rev: number
      timestamp: number
      kind: 'capabilities.changed'
      capabilities: HubCapabilities
    }

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never

/** Publishable domain event body (rev and timestamp are assigned monotonically by HubEventBus). */
export type HubDomainEventInput = DistributiveOmit<
  Exclude<HubDomainEvent, { kind: 'connected' }>,
  'rev' | 'timestamp'
>
