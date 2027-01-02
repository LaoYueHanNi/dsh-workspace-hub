import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {
  ArchiveSessionsResult,
  ArtifactEntry,
  CreatePanelInput,
  CreateRequirementInput,
  GitWorktreeBridgeService,
  HostDirectoryItem,
  HUB_SCHEMA_VERSION,
  HubCapabilities,
  HubDomainEvent,
  HubDomainEventInput,
  HubRpcPayloadMap,
  HubRpcResultMap,
  HubStateSnapshot,
  HubWarning,
  ManagedSessionRecord,
  ManagedSessionRole,
  ManagedSessionSource,
  PlanDiagramEntry,
  PriorityLevel,
  ProductPanel,
  RegisteredProjectInput,
  Requirement,
  RequirementDeliverySummary,
  RequirementHealthReport,
  RequirementPlanRef,
  RequirementProjectRef,
  RequirementStatus,
  RequirementTaskSummary,
  SessionArchiveBatch,
  SessionRuntimeInfo,
  SessionToolsCreatedEvent,
  SessionToolsMessageSentEvent,
  UnarchiveSessionsResult,
  UpdatePanelInput,
  UpdateRequirementInput,
  WorkTask,
  WorkTaskView,
  WorktreeInspectItem,
} from '../shared/types.ts'

// ============================================================================
// 1. DSH 0.4 Host Extension Structural (*Like) Contracts (Zero Hard Coupling)
// ============================================================================

export interface DshDirectoryResource {
  readonly kind: 'dir'
  readonly path: string
}

export interface DshEnvironmentLike {
  readonly id: string
  readonly resources: readonly DshDirectoryResource[]
}

export interface DshEnvironmentStoreLike {
  get(id: string): DshEnvironmentLike | undefined
  require?(id: string): DshEnvironmentLike
  mainDirectory(id: string): string
  setResources(id: string, resources: readonly DshDirectoryResource[]): Promise<DshEnvironmentLike>
  unavailable(resources: readonly DshDirectoryResource[]): Promise<DshDirectoryResource[]>
}

export interface DshWorkspaceLike {
  readonly id: string
  readonly defaultEnvironmentId: string
  readonly title: string
  readonly sessionIds: readonly string[]
  getSessionHeaders?(): readonly DshSessionHeaderLike[]
  setTitle(title: string): Promise<void>
  attachSession(sessionId: string): Promise<void>
  detachSession?(sessionId: string): Promise<void>
}

export interface DshWorkspaceRegistryLike {
  readonly environments: DshEnvironmentStoreLike
  readonly archivedSessionIds: readonly string[]
  readonly pinnedSessionIds?: readonly string[]
  list(): readonly DshWorkspaceLike[]
  get(id: string): DshWorkspaceLike | undefined
  create(path: string, title?: string): Promise<DshWorkspaceLike>
  delete?(id: string): Promise<boolean>
  findByMainDirectory?(path: string): Promise<readonly DshWorkspaceLike[]>
  resolveBySession(sessionId: string): DshWorkspaceLike | undefined
  archiveSession(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  pinSession?(sessionId: string): Promise<void>
}

export interface DshSessionControllerLike {
  create(request: { readonly workspaceId?: string; readonly cwd?: string }): Promise<{ readonly sessionId: string }>
  prompt?(
    request: {
      readonly requestId: string
      readonly sessionId: string
      readonly mode: 'queue' | 'steer'
      readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>
    },
    signal: AbortSignal,
  ): Promise<{ readonly accepted: true; readonly admitted?: boolean }>
}

export interface DshSessionHeaderLike {
  readonly id: string
  readonly cwd?: string
  readonly createdAt?: number | string
  readonly parentSession?: string
}

export interface DshSessionLike {
  readonly id: string
  readonly header?: DshSessionHeaderLike
}

export interface DshSessionStoreLike {
  get(id: string): DshSessionLike | undefined
}

export interface DshAgentHandleLike {
  readonly id: string
  readonly session?: DshSessionLike
  readonly running?: boolean
}

export interface DshAgentRegistryLike {
  get(id: string): DshAgentHandleLike | undefined
  create?(options?: { readonly meta?: { readonly cwd?: string } }): Promise<DshAgentHandleLike>
}

export interface DshSessionTitleLike {
  rename(session: DshSessionLike, title: string): unknown
  get?(session: DshSessionLike): {
    readonly title?: string
    readonly source?: { readonly kind?: string }
  } | undefined
}

export interface DshSessionProjectionValues {
  readonly title?: unknown
  readonly subagent?: unknown
  readonly sessionListMetadata?: { readonly lastPromptAt?: unknown; readonly blank?: unknown } | null
}

export interface DshSessionProjectionsLike {
  getProjections?(
    session: unknown,
    keys: readonly string[],
  ): { readonly values?: DshSessionProjectionValues } | undefined
  getProjectionsFromCache?(
    header: unknown,
    keys: readonly string[],
    options?: { readonly acceptLowerFormatVersion?: boolean },
  ): { readonly values?: DshSessionProjectionValues } | undefined
}

export type DshSessionQueryRowLike = DshSessionHeaderLike | { readonly header: DshSessionHeaderLike }

export interface DshSessionQueryLike {
  listSessions?(): Promise<readonly DshSessionQueryRowLike[]> | readonly DshSessionQueryRowLike[]
  getListMetadata?(session: unknown): { readonly lastPromptAt?: unknown; readonly blank?: unknown } | undefined
  readTitleSnapshot?(sessionId: string): Promise<{
    readonly title?: { readonly source?: { readonly kind?: string } }
  }>
}

export interface DshWorkingDirectoryLike {
  get(session: unknown): string | undefined
}

export interface DshSandboxPolicyLike {
  resolve?(request: { readonly session: object }): {
    readonly additionalWritableRoots?: readonly string[]
    readonly mode?: unknown
    readonly type?: unknown
    readonly kind?: unknown
    readonly preset?: unknown
    readonly sandboxMode?: unknown
    readonly enabled?: unknown
    readonly fullAccess?: unknown
    readonly unrestricted?: unknown
  }
  registerWritableRoot(session: object, directory: string): () => void
}

export interface DshWorkspaceChangesFileLike {
  readonly path: string
  readonly display: string
  readonly added: number
  readonly deleted: number
  readonly binary?: true
  readonly oversized?: true
}

export interface DshWorkspaceChangesSummaryLike {
  readonly turn: number
  readonly cwd: string
  readonly files: readonly DshWorkspaceChangesFileLike[]
  readonly total: number
  readonly added: number
  readonly deleted: number
}

export interface DshWorkspaceChangesLike {
  summary(sessionId: string, seq: number): DshWorkspaceChangesSummaryLike | undefined
}

export interface DshCommandInvocationLike {
  readonly commandId: string
  readonly agent: { readonly id: string; readonly session?: { readonly id: string } }
  readonly rawInput: string
  readonly signal: AbortSignal
}

export type DshCommandResultLike =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string }

export interface DshCommandDefinitionLike {
  readonly name: string
  readonly description: string
  readonly input?: { readonly hint: string; readonly attachments?: boolean }
  readonly handler: (invocation: DshCommandInvocationLike) => DshCommandResultLike | Promise<DshCommandResultLike>
}

export interface DshCommandsLike {
  register(definition: DshCommandDefinitionLike): () => void
}

export interface DshPromptAssembleContextLike {
  readonly session?: { readonly id: string }
  readonly agent?: { readonly id: string; readonly session?: { readonly id: string } }
}

export interface DshSystemPromptServiceLike {
  context(definition: {
    readonly name: string
    readonly order: number
    readonly text: (context: DshPromptAssembleContextLike) => string
    readonly interpolate?: boolean
    readonly required?: boolean
  }): () => void
}

export interface DshToolsRegistryLike {
  register(tool: ToolDefinition): () => void
}

export interface DshConnectionFetchRouteLike {
  readonly path: string
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
  readonly requestBody: 'buffered' | 'streaming'
  readonly fetch: (request: Request) => Promise<Response>
}

export interface DshConnectionFetchRegistryLike {
  register(route: DshConnectionFetchRouteLike): () => Promise<void> | void
}

export interface DshHostContextLike {
  readonly workspaceRegistry: DshWorkspaceRegistryLike
  readonly logger?: { warn?(...args: unknown[]): void; info?(...args: unknown[]): void }
  readonly profileContext?: { readonly home?: string }
  get(key: string): unknown
  on(event: string, listener: (...args: unknown[]) => unknown, options?: { readonly prepend?: boolean }): () => void
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): () => void
  inject(deps: readonly string[], callback: (scope: DshHostContextLike) => void): unknown
}

// ============================================================================
// 2. Wave 1A (host-storage) Storage, AGENTS.md, and Artifacts Contracts
// ============================================================================

/** In-memory aggregate view of the three global shards (`registry`, `sessions`, `archives`). */
export interface RegistrySnapshot {
  version: typeof HUB_SCHEMA_VERSION
  panels: ProductPanel[]
  requirements: Requirement[]
  sessions: Record<string, ManagedSessionRecord>
  archiveBatches: SessionArchiveBatch[]
}

export interface BindSessionStoreInput {
  sessionId: string
  scope: ManagedSessionRecord['scope']
  panelId: string
  requirementId?: string
  role: ManagedSessionRole
  projectId?: string | null
  taskId?: string | null
  parentSessionId?: string
  dispatchedBySessionId?: string
  source: ManagedSessionSource
  workspaceId?: string
  boundAt?: number
}

export interface UpdateSessionStorePatch {
  role?: ManagedSessionRole
  source?: ManagedSessionSource
  projectId?: string | null
  taskId?: string | null
  parentSessionId?: string | null
  dispatchedBySessionId?: string | null
  workspaceId?: string | null
}

export interface RegistryStoreLike {
  readonly storeDir: string
  load(): Promise<RegistrySnapshot>
  getSnapshot(): RegistrySnapshot

  createPanel(input: {
    id?: string
    name: string
    panelRoot: string
    projects?: RegisteredProjectInput[]
    namingRule?: string
    wipLimit?: number
  }): Promise<ProductPanel>

  updatePanel(input: {
    panelId: string
    name?: string
    panelRoot?: string
    projects?: RegisteredProjectInput[]
    namingRule?: string
    wipLimit?: number
    discussionWorkspaceId?: string
  }): Promise<ProductPanel>

  deletePanel(panelId: string): Promise<{ deletedRequirementIds: string[]; unboundSessionIds: string[] }>

  createRequirement(input: {
    id?: string
    panelId: string
    title: string
    description?: string
    status?: RequirementStatus
    priority?: PriorityLevel
    tags?: string[]
    dirPath: string
    workspaceId: string
    projects: RequirementProjectRef[]
    worktreeMode?: { enabled: boolean; defaultBranch?: string }
    planArtifacts?: RequirementPlanRef[]
    managedFocusWorkspaceIds?: string[]
  }): Promise<Requirement>

  updateRequirement(
    requirementId: string,
    patch: {
      title?: string
      description?: string | null
      status?: RequirementStatus
      priority?: PriorityLevel | null
      tags?: string[]
      workspaceId?: string
      projects?: RequirementProjectRef[]
      worktreeMode?: { enabled: boolean; defaultBranch?: string }
      planArtifacts?: RequirementPlanRef[]
      managedFocusWorkspaceIds?: string[]
    },
  ): Promise<Requirement>

  deleteRequirement(requirementId: string): Promise<{ deleted: boolean; unboundSessionIds: string[] }>

  bindSession(
    input: BindSessionStoreInput,
    options?: { allowSameOwnerUpdate?: boolean },
  ): Promise<ManagedSessionRecord>

  updateSession(
    sessionId: string,
    patch: UpdateSessionStorePatch,
  ): Promise<ManagedSessionRecord | undefined>

  unbindSession(sessionId: string): Promise<boolean>
  removeSessions(sessionIds: readonly string[]): Promise<string[]>

  recordArchiveBatch(input: {
    requirementId: string
    sessionIds: string[]
    pinnedSessionIds?: string[]
  }): Promise<SessionArchiveBatch>

  markArchiveBatchReverted(batchId: string): Promise<SessionArchiveBatch>
}

export interface TaskStoreLike {
  /** Persist `<reqDir>/.workspace-hub/manifest.json` snapshot alongside `tasks.jsonl`. */
  syncManifest(req: Requirement): Promise<void>
  /** Load and cache tasks from `<reqDir>/.workspace-hub/tasks.jsonl`. */
  listTasks(req: Requirement): Promise<WorkTask[]>
  /** Read cached tasks without touching disk (returns undefined if never loaded). */
  getCachedTasks(requirementId: string): WorkTask[] | undefined
  /** Read cached compact summary without touching disk (zeroed summary if unloaded). */
  getCachedSummary(requirementId: string): RequirementTaskSummary
  /** Preload summaries for requirements at startup or on refresh. */
  preloadSummaries(requirements: readonly Requirement[]): Promise<Record<string, RequirementTaskSummary>>
  /** Lightweight directory accessibility check across requirements without reading task files when cached. */
  refreshDirectoryAvailability?(requirements: readonly Requirement[]): Promise<Record<string, RequirementTaskSummary>>
  /** Synchronize a requirement's directory availability flag into summary cache (e.g. after health check). */
  markDirectoryAvailability?(req: Requirement, dirExists: boolean): Promise<RequirementTaskSummary>
  /** Serialized per-requirement transactional mutation of `tasks.jsonl`. */
  mutateTasks<T>(
    req: Requirement,
    fn: (tasks: WorkTask[], now: number) => T | Promise<T>,
  ): Promise<{ result: T; tasks: WorkTask[] }>
  /** Evict in-memory cache for a deleted requirement. */
  evictCache(requirementId: string): void
}

export type ManagedBlockUpsertResult =
  | { status: 'created' | 'updated' | 'appended'; content: string }
  | { status: 'skipped-malformed-markers'; warning: string }

export interface AgentsMdSyncLike {
  syncPanelAgentsMd(panel: ProductPanel, onWarning?: (msg: string) => void): Promise<ManagedBlockUpsertResult>
  syncRequirementAgentsMd(
    panel: ProductPanel,
    req: Requirement,
    onWarning?: (msg: string) => void,
  ): Promise<ManagedBlockUpsertResult>
}

export interface ArtifactsServiceLike {
  listArtifacts(req: Requirement): Promise<ArtifactEntry[]>
  discoverDiagrams(req: Requirement, artifacts?: readonly ArtifactEntry[]): Promise<PlanDiagramEntry[]>
  listArtifactsAndDiagrams(req: Requirement): Promise<{ artifacts: ArtifactEntry[]; diagrams: PlanDiagramEntry[] }>
  readArtifact(
    req: Requirement,
    relativePath: string,
  ): Promise<{ relativePath: string; absolutePath: string; content: string; truncated: boolean }>
  createArtifact(
    req: Requirement,
    relativePath: string,
    initialContent?: string,
    options?: { overwrite?: boolean },
  ): Promise<ArtifactEntry>
}

// ============================================================================
// 3. Wave 1B (host-services) Adapter, Bridges, and Domain Service Contracts
// ============================================================================

export interface EnsureWorkspaceResult {
  workspaceId: string
  reusedExistingWorkspace: boolean
  warnings: HubWarning[]
}

export interface DshAdapterLike {
  readonly workspaceRegistry: DshWorkspaceRegistryLike
  ensureRequirementWorkspace(input: {
    panelName: string
    requirementTitle: string
    dirPath: string
    mountedPaths: readonly string[]
  }): Promise<EnsureWorkspaceResult>
  syncRequirementResources(workspaceId: string, dirPath: string, mountedPaths: readonly string[]): Promise<HubWarning[]>
  ensurePanelDiscussionWorkspace(panel: ProductPanel): Promise<{ workspaceId: string; created: boolean }>
  ensureProjectFocusWorkspace(input: {
    panelName: string
    projectName: string
    path: string
  }): Promise<{ workspaceId: string; created: boolean; warnings: HubWarning[] }>
  deleteWorkspace(workspaceId: string): Promise<boolean>
  isSessionTitlePinned(sessionId: string): Promise<boolean>
  createSessionInWorkspace(workspaceId: string, title?: string): Promise<{ sessionId: string; cwd?: string }>
  createSessionAttachedToWorkspace(
    workspaceId: string,
    startDir: string,
    title?: string,
  ): Promise<{ sessionId: string; cwd: string }>
  isPromptDispatchAvailable(): boolean
  promptSession(input: {
    sessionId: string
    text: string
    mode?: 'queue' | 'steer'
    signal?: AbortSignal
  }): Promise<{ accepted: true; admitted?: boolean }>
  archiveSessions(
    sessionIds: readonly string[],
    options?: { stopActivity?: boolean },
  ): Promise<ArchiveSessionsResult & { pinnedSessionIds: string[] }>
  unarchiveSessions(
    batchId: string,
    sessionIds: readonly string[],
    pinnedSessionIds?: readonly string[],
  ): Promise<UnarchiveSessionsResult>
  inspectRequirementHealth(req: Requirement): Promise<RequirementHealthReport>
  listHostDirectories(): HostDirectoryItem[]
  resolveWorkspaceIdForSession(sessionId: string): string | undefined
  getSessionCwd(sessionId: string): string | undefined
  collectSessionRuntime(managedSessionIds: ReadonlySet<string>): Promise<{
    sessionRuntime: Record<string, SessionRuntimeInfo>
    unboundSessions: SessionRuntimeInfo[]
  }>
  isWorkspaceChangesAvailable(): boolean
  trackWorkspaceChangesEvent(sessionId: string, seq: number, turn: number): void
  getLatestWorkspaceChanges(sessionId: string): {
    turn: number
    seq: number
    summary: DshWorkspaceChangesSummaryLike
  } | undefined
}

export interface WorktreeBridgeLike {
  getService(): GitWorktreeBridgeService | undefined
  isAvailable(): boolean
  inspectForEnable(input: {
    panel: ProductPanel
    projectIds: readonly string[]
    branchName?: string
    allRequirements: readonly Requirement[]
    currentRequirementId?: string
  }): Promise<WorktreeInspectItem[]>
  inspectForClean(req: Requirement): Promise<WorktreeInspectItem[]>
  inspectStatus(req: Requirement): Promise<WorktreeInspectItem[]>
  enableForProjects(input: {
    projects: readonly RequirementProjectRef[]
    branchName: string
    baseBranches?: Record<string, string>
  }): Promise<{
    projects: RequirementProjectRef[]
    warnings: HubWarning[]
  }>
  cleanForRequirement(
    req: Requirement,
    options?: { force?: boolean },
  ): Promise<{
    projects: RequirementProjectRef[]
    removedPaths: string[]
    warnings: HubWarning[]
  }>
}

export interface SessionBridgeLike {
  install(): () => void
  handleSessionToolsCreated(event: SessionToolsCreatedEvent): Promise<boolean>
  handleSessionToolsMessageSent(event: SessionToolsMessageSentEvent): Promise<boolean>
  handleHostSessionCreated(sessionId: string, cwd?: string): Promise<boolean>
  handleEnvelopeCandidate(sessionId: string, message: unknown, fallbackCwd?: string): Promise<boolean>
}

export interface PanelServiceLike {
  createPanel(input: CreatePanelInput): Promise<HubRpcResultMap['panel.create']>
  updatePanel(input: UpdatePanelInput): Promise<HubRpcResultMap['panel.update']>
  deletePanel(panelId: string): Promise<HubRpcResultMap['panel.delete']>
  createDiscussionSession(panelId: string, title?: string): Promise<HubRpcResultMap['panel.discussionSession']>
}

export interface RequirementServiceLike {
  createRequirement(input: CreateRequirementInput): Promise<HubRpcResultMap['requirement.create']>
  updateRequirement(input: UpdateRequirementInput): Promise<HubRpcResultMap['requirement.update']>
  deleteRequirement(requirementId: string): Promise<HubRpcResultMap['requirement.delete']>
  rebuildWorkspace(requirementId: string): Promise<HubRpcResultMap['requirement.rebuildWorkspace']>
  inspectHealth(requirementId: string): Promise<RequirementHealthReport>
  createSession(
    input: HubRpcPayloadMap['session.create'],
    options?: { reuseBlankDraft?: boolean; publishTaskEvent?: boolean },
  ): Promise<HubRpcResultMap['session.create']>
  bindOrUnbindSession(input: HubRpcPayloadMap['session.bind']): Promise<HubRpcResultMap['session.bind']>
  archiveSessions(requirementId: string, options?: { stopActivity?: boolean }): Promise<ArchiveSessionsResult>
  unarchiveSessions(requirementId: string, batchId?: string): Promise<UnarchiveSessionsResult>
  inspectWorktrees(input: HubRpcPayloadMap['worktree.inspect']): Promise<WorktreeInspectItem[]>
  enableWorktreeMode(input: HubRpcPayloadMap['worktree.enable']): Promise<HubRpcResultMap['worktree.enable']>
  cleanWorktrees(input: HubRpcPayloadMap['worktree.clean']): Promise<HubRpcResultMap['worktree.clean']>
}

export interface TaskServiceLike {
  listTasks(input: HubRpcPayloadMap['task.list']): Promise<HubRpcResultMap['task.list']>
  upsertTasks(
    input: HubRpcPayloadMap['task.upsert'],
    options?: { requireExpectedRevision?: boolean },
  ): Promise<
    HubRpcResultMap['task.upsert'] & {
      changedTasks?: WorkTaskView[]
      newlyReadyTasks?: WorkTaskView[]
    }
  >
  deleteTask(input: HubRpcPayloadMap['task.delete']): Promise<HubRpcResultMap['task.delete']>
  handoffTask(
    input: HubRpcPayloadMap['task.handoff'],
    options?: { callerSessionId?: string; requireRevisionForNonOwner?: boolean },
  ): Promise<HubRpcResultMap['task.handoff']>
  claimTask(input: {
    requirementId: string
    taskId: string
    sessionId: string
    expectedRevision?: number
    reassign?: boolean
    publishEvent?: boolean
    dispatch?: { batchId: string; bySessionId: string; dispatchedAt?: number } | null
  }): Promise<{ task: WorkTaskView; summary: RequirementTaskSummary }>
  dispatchTasks(
    input: HubRpcPayloadMap['task.dispatch'],
    options?: { callerSessionId?: string },
  ): Promise<HubRpcResultMap['task.dispatch']>
  getReadySummary(
    requirementId: string,
    projectId?: string,
    options?: { includeAll?: boolean },
  ): Promise<{
    readyTasks: WorkTaskView[]
    blockedTasks: WorkTaskView[]
    inProgressTasks: WorkTaskView[]
    allTasks?: WorkTaskView[]
    summary: RequirementTaskSummary
  }>
}

export interface DeliveryServiceLike {
  inspectChanges(requirementId: string): Promise<RequirementDeliverySummary>
}

export interface HubEventBusLike {
  readonly currentRev: number
  createConnectedEvent(): Extract<HubDomainEvent, { kind: 'connected' }>
  publish(event: HubDomainEventInput): HubDomainEvent
  subscribe(listener: (event: HubDomainEvent) => void): () => void
  replaySince(sinceRev: number): HubDomainEvent[]
}

// ============================================================================
// 4. Wave 1C (host-surface) Unified Runtime Facade for Routes / Tools / Commands
// ============================================================================

export interface HubRuntimeServices {
  readonly registry: RegistryStoreLike
  readonly taskStore: TaskStoreLike
  readonly eventBus: HubEventBusLike
  readonly dsh: DshAdapterLike
  readonly worktree: WorktreeBridgeLike
  readonly artifacts: ArtifactsServiceLike
  readonly panels: PanelServiceLike
  readonly requirements: RequirementServiceLike
  readonly tasks: TaskServiceLike
  readonly delivery: DeliveryServiceLike

  getState(): Promise<HubStateSnapshot>
  getCapabilities(): HubCapabilities
  listHostDirectories(): HostDirectoryItem[]
}
