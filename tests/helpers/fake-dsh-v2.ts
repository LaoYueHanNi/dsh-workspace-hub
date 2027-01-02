import { realpath } from 'node:fs/promises'
import {
  HUB_SCHEMA_VERSION,
  type GitWorktreeBridgeService,
  type ManagedSessionRecord,
  type ProductPanel,
  type RegisteredProject,
  type Requirement,
  type RequirementTaskSummary,
  type SessionArchiveBatch,
  type WorkTask,
} from '../../src/shared/types.ts'
import { computeTaskSummary, computeTaskViews } from '../../src/shared/dag.ts'
import { normalizePath, pathCompareKey } from '../../src/shared/naming.ts'
import type {
  AgentsMdSyncLike,
  ArtifactsServiceLike,
  BindSessionStoreInput,
  DshAgentHandleLike,
  DshCommandsLike,
  DshDirectoryResource,
  DshEnvironmentLike,
  DshHostContextLike,
  DshSandboxPolicyLike,
  DshSessionControllerLike,
  DshSessionLike,
  DshSessionProjectionsLike,
  DshSessionQueryLike,
  DshSessionTitleLike,
  DshWorkspaceChangesLike,
  DshWorkspaceChangesSummaryLike,
  DshWorkspaceLike,
  DshWorkspaceRegistryLike,
  RegistrySnapshot,
  RegistryStoreLike,
  TaskStoreLike,
  UpdateSessionStorePatch,
} from '../../src/host/contracts.ts'
import { HubDomainError } from '../../src/host/errors.ts'

export class FakeWorkspaceActiveSessionError extends Error {
  constructor(readonly sessionId: string, readonly activity: readonly { kind: string }[]) {
    super(`Session ${sessionId} is active`)
    this.name = 'WorkspaceActiveSessionError'
  }
}

export interface RecordedPromptRequest {
  requestId: string
  sessionId: string
  mode: 'queue' | 'steer'
  text: string
}

export interface FakeDshV2Options {
  enablePromptDispatch?: boolean
  enableWorkspaceChanges?: boolean
  enableCommands?: boolean
  sandboxResolvedPolicy?: Record<string, unknown>
}

export interface FakeDshV2Harness {
  ctx: DshHostContextLike
  registry: DshWorkspaceRegistryLike
  sessions: Map<string, DshSessionLike>
  agents: Map<string, DshAgentHandleLike>
  titles: Map<string, string>
  pinnedTitleSessions: Set<string>
  blankSessions: Set<string>
  activeSessionIds: Set<string>
  unavailablePaths: Set<string>
  pinSessionIds: Set<string>
  archivedSessionIds: Set<string>
  promptRequests: RecordedPromptRequest[]
  workspaceChangesSummaries: Map<string, DshWorkspaceChangesSummaryLike>
  writableRootsBySession: Map<object, string[]>
  warnings: string[]
  unavailableCallCount: number
  setGitWorktreeService(service: GitWorktreeBridgeService | undefined): void
  setPromptDispatchEnabled(enabled: boolean): void
  setWorkspaceChangesEnabled(enabled: boolean): void
  setSandboxPolicy(policy: DshSandboxPolicyLike | undefined): void
  setWorkspaceChangesSummary(sessionId: string, seq: number, summary: DshWorkspaceChangesSummaryLike): void
  emit(event: string, ...args: unknown[]): Promise<void>
  deleteWorkspaceDirectly(workspaceId: string): void
}

export function createFakeDshV2(options: FakeDshV2Options = {}): FakeDshV2Harness {
  let wsSeq = 0
  let envSeq = 0
  let sessSeq = 0

  const workspaces = new Map<string, DshWorkspaceLike & { _title: string; _sessionIds: string[] }>()
  const environments = new Map<string, DshEnvironmentLike>()
  const sessions = new Map<string, DshSessionLike>()
  const agents = new Map<string, DshAgentHandleLike>()
  const titles = new Map<string, string>()
  const pinnedTitleSessions = new Set<string>()
  const blankSessions = new Set<string>()
  const activeSessionIds = new Set<string>()
  const unavailablePaths = new Set<string>()
  const pinSessionIds = new Set<string>()
  const archivedSessionIds = new Set<string>()
  const promptRequests: RecordedPromptRequest[] = []
  const workspaceChangesSummaries = new Map<string, DshWorkspaceChangesSummaryLike>()
  const writableRootsBySession = new Map<object, string[]>()
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const warnings: string[] = []

  let promptDispatchEnabled = options.enablePromptDispatch ?? true
  let workspaceChangesEnabled = options.enableWorkspaceChanges ?? true
  const commandsEnabled = options.enableCommands ?? false
  let gitWorktreeService: GitWorktreeBridgeService | undefined
  let unavailableCallCount = 0

  let sandboxPolicy: DshSandboxPolicyLike | undefined = {
    resolve({ session }) {
      const existing = writableRootsBySession.get(session) ?? []
      return {
        additionalWritableRoots: existing,
        ...(options.sandboxResolvedPolicy ?? { mode: 'full-access' }),
      }
    },
    registerWritableRoot(session, directory) {
      const list = writableRootsBySession.get(session) ?? []
      list.push(normalizePath(directory))
      writableRootsBySession.set(session, list)
      return () => {
        const current = writableRootsBySession.get(session)
        if (current === undefined) return
        const idx = current.indexOf(normalizePath(directory))
        if (idx >= 0) current.splice(idx, 1)
      }
    },
  }

  const registry: DshWorkspaceRegistryLike = {
    environments: {
      get(id) {
        return environments.get(id)
      },
      mainDirectory(id) {
        const env = environments.get(id)
        if (env === undefined || env.resources.length === 0) {
          throw new Error(`Unknown environment ${id}`)
        }
        return env.resources[0]!.path
      },
      async setResources(id, resources) {
        if (resources.length === 0) throw new Error('EnvironmentResourcesInvalidError: empty')
        const seen = new Set<string>()
        for (const res of resources) {
          const k = pathCompareKey(res.path)
          if (seen.has(k)) throw new Error(`EnvironmentResourcesInvalidError: duplicate ${res.path}`)
          seen.add(k)
        }
        const next: DshEnvironmentLike = {
          id,
          resources: resources.map(r => ({ kind: 'dir', path: normalizePath(r.path) })),
        }
        environments.set(id, next)
        return next
      },
      async unavailable(resources) {
        unavailableCallCount += 1
        const missing: DshDirectoryResource[] = []
        for (const res of resources) {
          if (unavailablePaths.has(pathCompareKey(res.path))) {
            missing.push(res)
          }
        }
        return missing
      },
    },
    get archivedSessionIds() {
      return [...archivedSessionIds]
    },
    get pinnedSessionIds() {
      return [...pinSessionIds]
    },
    list() {
      return [...workspaces.values()]
    },
    get(id) {
      return workspaces.get(id)
    },
    async findByMainDirectory(path) {
      let target = path
      try {
        target = await realpath(path)
      } catch {
        target = path
      }
      const key = pathCompareKey(target)
      return [...workspaces.values()].filter((ws) => {
        const env = environments.get(ws.defaultEnvironmentId)
        return env !== undefined && pathCompareKey(env.resources[0]?.path ?? '') === key
      })
    },
    async create(path, title) {
      let canonical = path
      try {
        canonical = await realpath(path)
      } catch {
        canonical = path
      }
      const existing = await this.findByMainDirectory!(canonical)
      if (existing.length > 0) return existing[0]!

      const id = `ws_${++wsSeq}`
      const envId = `env_${++envSeq}`
      environments.set(envId, {
        id: envId,
        resources: [{ kind: 'dir', path: normalizePath(canonical) }],
      })

      const entry: DshWorkspaceLike & { _title: string; _sessionIds: string[] } = {
        id,
        defaultEnvironmentId: envId,
        _title: title ?? normalizePath(canonical).split('/').pop() ?? id,
        _sessionIds: [],
        get title() {
          return this._title
        },
        get sessionIds() {
          return this._sessionIds
        },
        async setTitle(nextTitle) {
          this._title = nextTitle
        },
        async attachSession(sessionId) {
          if (!this._sessionIds.includes(sessionId)) {
            this._sessionIds.unshift(sessionId)
          }
        },
        async detachSession(sessionId) {
          this._sessionIds = this._sessionIds.filter(s => s !== sessionId)
        },
      }
      workspaces.set(id, entry)
      return entry
    },
    async delete(id) {
      const ws = workspaces.get(id)
      if (ws === undefined) return false
      environments.delete(ws.defaultEnvironmentId)
      workspaces.delete(id)
      return true
    },
    resolveBySession(sessionId) {
      for (const ws of workspaces.values()) {
        if (ws.sessionIds.includes(sessionId)) return ws
      }
      return undefined
    },
    async archiveSession(sessionId, opts) {
      if (activeSessionIds.has(sessionId) && opts?.stopActivity !== true) {
        throw new FakeWorkspaceActiveSessionError(sessionId, [{ kind: 'turn' }])
      }
      archivedSessionIds.add(sessionId)
      pinSessionIds.delete(sessionId)
    },
    async unarchiveSession(sessionId) {
      archivedSessionIds.delete(sessionId)
    },
    async pinSession(sessionId) {
      if (archivedSessionIds.has(sessionId)) throw new Error('Cannot pin archived session')
      pinSessionIds.add(sessionId)
    },
  }

  const createSessionController = (): DshSessionControllerLike => {
    const base: DshSessionControllerLike = {
      async create(request) {
        if (request.workspaceId !== undefined && request.cwd !== undefined) {
          throw new Error('session.create accepts workspaceId or cwd, not both')
        }
        const ws = request.workspaceId !== undefined ? workspaces.get(request.workspaceId) : undefined
        if (request.workspaceId !== undefined && ws === undefined) {
          throw new Error(`workspace ${request.workspaceId} not found`)
        }
        const cwd = ws !== undefined ? registry.environments.mainDirectory(ws.defaultEnvironmentId) : request.cwd
        const sessionId = `sess_${++sessSeq}`
        const session: DshSessionLike = {
          id: sessionId,
          header: {
            id: sessionId,
            ...(cwd !== undefined ? { cwd } : {}),
            createdAt: Date.now(),
          },
        }
        sessions.set(sessionId, session)
        agents.set(sessionId, { id: sessionId, session, running: false })
        blankSessions.add(sessionId)
        if (ws !== undefined) await ws.attachSession(sessionId)
        return { sessionId }
      },
    }

    if (!promptDispatchEnabled) return base

    return {
      ...base,
      async prompt(request, _signal) {
        const text = request.content.map(c => c.text).join('\n')
        promptRequests.push({
          requestId: request.requestId,
          sessionId: request.sessionId,
          mode: request.mode,
          text,
        })
        blankSessions.delete(request.sessionId)
        return { accepted: true, admitted: true }
      },
    }
  }

  const sessionTitle: DshSessionTitleLike = {
    rename(session, title) {
      titles.set(session.id, title)
      pinnedTitleSessions.add(session.id)
    },
    get(session) {
      const title = titles.get(session.id)
      if (title === undefined) return undefined
      return {
        title,
        ...(pinnedTitleSessions.has(session.id) ? { source: { kind: 'user' } } : {}),
      }
    },
  }

  const sessionProjections: DshSessionProjectionsLike = {
    getProjections(session) {
      const id = (session as { id?: string }).id
      return {
        values: {
          title: id === undefined ? undefined : titles.get(id),
          sessionListMetadata: {
            blank: id !== undefined && blankSessions.has(id),
            lastPromptAt: null,
          },
        },
      }
    },
  }

  const sessionQuery: DshSessionQueryLike = {
    async listSessions() {
      return [...sessions.values()].map(s => ({
        header: s.header ?? { id: s.id },
      }))
    },
    getListMetadata(session) {
      const id = (session as { id?: string }).id
      return {
        blank: id !== undefined && blankSessions.has(id),
        lastPromptAt: null,
      }
    },
    async readTitleSnapshot(sessionId) {
      if (!pinnedTitleSessions.has(sessionId)) return {}
      return { title: { source: { kind: 'user' } } }
    },
  }

  const workspaceChanges: DshWorkspaceChangesLike = {
    summary(sessionId, seq) {
      return workspaceChangesSummaries.get(`${sessionId}::${seq}`)
    },
  }

  const commands: DshCommandsLike = {
    register() {
      return () => {}
    },
  }

  const ctx: DshHostContextLike = {
    workspaceRegistry: registry,
    logger: {
      warn(...args) {
        warnings.push(args.map(String).join(' '))
      },
    },
    get(key) {
      switch (key) {
        case 'sessionController':
          return createSessionController()
        case 'sessions':
          return { get: (id: string) => sessions.get(id) }
        case 'agents':
          return { get: (id: string) => agents.get(id) }
        case 'sessionTitle':
          return sessionTitle
        case 'sessionProjections':
          return sessionProjections
        case 'sessionQuery':
          return sessionQuery
        case 'workspaceChanges':
          return workspaceChangesEnabled ? workspaceChanges : undefined
        case 'commands':
          return commandsEnabled ? commands : undefined
        case 'sandboxPolicy':
          return sandboxPolicy
        case 'gitWorktreeService':
          return gitWorktreeService
        default:
          return undefined
      }
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event)
        if (current === undefined) return
        const idx = current.indexOf(listener)
        if (idx >= 0) current.splice(idx, 1)
      }
    },
    effect(fn) {
      const disposer = fn()
      return () => {
        if (typeof disposer === 'function') {
          void disposer()
        }
      }
    },
    inject(_deps, callback) {
      callback(ctx)
    },
  }

  return {
    ctx,
    registry,
    sessions,
    agents,
    titles,
    pinnedTitleSessions,
    blankSessions,
    activeSessionIds,
    unavailablePaths,
    pinSessionIds,
    archivedSessionIds,
    promptRequests,
    workspaceChangesSummaries,
    writableRootsBySession,
    warnings,
    get unavailableCallCount() {
      return unavailableCallCount
    },
    setGitWorktreeService(service) {
      gitWorktreeService = service
    },
    setPromptDispatchEnabled(enabled) {
      promptDispatchEnabled = enabled
    },
    setWorkspaceChangesEnabled(enabled) {
      workspaceChangesEnabled = enabled
    },
    setSandboxPolicy(policy) {
      sandboxPolicy = policy
    },
    setWorkspaceChangesSummary(sessionId, seq, summary) {
      workspaceChangesSummaries.set(`${sessionId}::${seq}`, summary)
    },
    async emit(event, ...args) {
      const list = [...(listeners.get(event) ?? [])]
      for (const fn of list) {
        await fn(...args)
      }
    },
    deleteWorkspaceDirectly(workspaceId) {
      const ws = workspaces.get(workspaceId)
      if (ws !== undefined) {
        environments.delete(ws.defaultEnvironmentId)
        workspaces.delete(workspaceId)
      }
    },
  }
}

export function createInMemoryRegistryStore(storeDir = '/memory/workspace-hub'): RegistryStoreLike {
  let panelSeq = 0
  let reqSeq = 0
  let projSeq = 0
  let batchSeq = 0
  let clock = 1_700_000_000_000

  const nextTime = (): number => {
    clock += 10
    return clock
  }

  const state: RegistrySnapshot = {
    version: HUB_SCHEMA_VERSION,
    panels: [],
    requirements: [],
    sessions: {},
    archiveBatches: [],
  }

  const normalizeProjects = (
    items: ReadonlyArray<Omit<RegisteredProject, 'id'> & { id?: string }> | undefined,
  ): RegisteredProject[] => {
    if (items === undefined) return []
    return items.map(item => ({
      id: item.id ?? `proj_${++projSeq}`,
      name: item.name,
      path: normalizePath(item.path),
      ...(item.tags !== undefined ? { tags: [...item.tags] } : {}),
      ...(item.note !== undefined ? { note: item.note } : {}),
    }))
  }

  return {
    storeDir,
    async load() {
      return state
    },
    getSnapshot() {
      return state
    },
    async createPanel(input) {
      const now = nextTime()
      const panel: ProductPanel = {
        id: input.id ?? `panel_${++panelSeq}`,
        name: input.name,
        panelRoot: normalizePath(input.panelRoot),
        projects: normalizeProjects(input.projects),
        namingRule: input.namingRule ?? '',
        wipLimit: input.wipLimit ?? 3,
        createdAt: now,
        updatedAt: now,
      }
      state.panels.push(panel)
      return panel
    },
    async updatePanel(input) {
      const idx = state.panels.findIndex(p => p.id === input.panelId)
      if (idx < 0) throw new HubDomainError('not-found', 404, `Panel "${input.panelId}" not found`)
      const current = state.panels[idx]!
      const updated: ProductPanel = {
        ...current,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.panelRoot !== undefined ? { panelRoot: normalizePath(input.panelRoot) } : {}),
        ...(input.projects !== undefined ? { projects: normalizeProjects(input.projects) } : {}),
        ...(input.namingRule !== undefined ? { namingRule: input.namingRule } : {}),
        ...(input.wipLimit !== undefined ? { wipLimit: input.wipLimit } : {}),
        ...(input.discussionWorkspaceId !== undefined
          ? { discussionWorkspaceId: input.discussionWorkspaceId }
          : {}),
        updatedAt: nextTime(),
      }
      state.panels[idx] = updated
      return updated
    },
    async deletePanel(panelId) {
      const idx = state.panels.findIndex(p => p.id === panelId)
      if (idx < 0) throw new HubDomainError('not-found', 404, `Panel "${panelId}" not found`)
      state.panels.splice(idx, 1)

      const deletedRequirementIds = state.requirements
        .filter(r => r.panelId === panelId)
        .map(r => r.id)
      const deletedReqSet = new Set(deletedRequirementIds)
      state.requirements = state.requirements.filter(r => r.panelId !== panelId)

      const unboundSessionIds: string[] = []
      for (const [sid, rec] of Object.entries(state.sessions)) {
        if (rec.panelId === panelId || (rec.requirementId !== undefined && deletedReqSet.has(rec.requirementId))) {
          delete state.sessions[sid]
          unboundSessionIds.push(sid)
        }
      }
      return { deletedRequirementIds, unboundSessionIds }
    },
    async createRequirement(input) {
      const now = nextTime()
      const status = input.status ?? 'shaping'
      const req: Requirement = {
        id: input.id ?? `req_${++reqSeq}`,
        panelId: input.panelId,
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        status,
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
        dirPath: normalizePath(input.dirPath),
        workspaceId: input.workspaceId,
        projects: input.projects.map(p => ({ ...p })),
        worktreeMode: input.worktreeMode ?? { enabled: false },
        planArtifacts: input.planArtifacts ?? [],
        ...(input.managedFocusWorkspaceIds !== undefined
          ? { managedFocusWorkspaceIds: [...input.managedFocusWorkspaceIds] }
          : {}),
        createdAt: now,
        updatedAt: now,
        ...(status === 'completed' ? { completedAt: now } : {}),
      }
      state.requirements.push(req)
      return req
    },
    async updateRequirement(requirementId, patch) {
      const idx = state.requirements.findIndex(r => r.id === requirementId)
      if (idx < 0) throw new HubDomainError('not-found', 404, `Requirement "${requirementId}" not found`)
      const current = state.requirements[idx]!
      const now = nextTime()
      const nextStatus = patch.status ?? current.status
      const nextDescription = patch.description === null
        ? undefined
        : (patch.description !== undefined ? patch.description : current.description)
      const nextPriority = patch.priority === null
        ? undefined
        : (patch.priority !== undefined ? patch.priority : current.priority)
      const nextCompletedAt = nextStatus === 'completed'
        ? (current.completedAt ?? now)
        : undefined
      const nextManagedFocus = patch.managedFocusWorkspaceIds !== undefined
        ? [...patch.managedFocusWorkspaceIds]
        : current.managedFocusWorkspaceIds

      const updated: Requirement = {
        id: current.id,
        panelId: current.panelId,
        title: patch.title ?? current.title,
        ...(nextDescription !== undefined ? { description: nextDescription } : {}),
        status: nextStatus,
        ...(nextPriority !== undefined ? { priority: nextPriority } : {}),
        ...(patch.tags !== undefined
          ? { tags: [...patch.tags] }
          : (current.tags !== undefined ? { tags: [...current.tags] } : {})),
        dirPath: current.dirPath,
        workspaceId: patch.workspaceId ?? current.workspaceId,
        projects: patch.projects ?? current.projects,
        worktreeMode: patch.worktreeMode ?? current.worktreeMode,
        planArtifacts: patch.planArtifacts ?? current.planArtifacts,
        ...(nextManagedFocus !== undefined && nextManagedFocus.length > 0
          ? { managedFocusWorkspaceIds: nextManagedFocus }
          : {}),
        createdAt: current.createdAt,
        updatedAt: now,
        ...(nextCompletedAt !== undefined ? { completedAt: nextCompletedAt } : {}),
      }
      state.requirements[idx] = updated
      return updated
    },
    async deleteRequirement(requirementId) {
      const idx = state.requirements.findIndex(r => r.id === requirementId)
      if (idx < 0) throw new HubDomainError('not-found', 404, `Requirement "${requirementId}" not found`)
      state.requirements.splice(idx, 1)

      const unboundSessionIds: string[] = []
      for (const [sid, rec] of Object.entries(state.sessions)) {
        if (rec.requirementId === requirementId) {
          delete state.sessions[sid]
          unboundSessionIds.push(sid)
        }
      }
      return { deleted: true, unboundSessionIds }
    },
    async bindSession(input: BindSessionStoreInput, options) {
      const existing = state.sessions[input.sessionId]
      if (existing !== undefined) {
        const sameOwner = existing.scope === input.scope
          && existing.panelId === input.panelId
          && existing.requirementId === input.requirementId
        if (!sameOwner || options?.allowSameOwnerUpdate === false) {
          throw new HubDomainError('session-ownership-conflict', 409, `Session "${input.sessionId}" already bound`)
        }
      }
      const nextProjectId = input.projectId === null ? undefined : input.projectId
      const nextTaskId = input.taskId === null ? undefined : input.taskId
      const record: ManagedSessionRecord = {
        sessionId: input.sessionId,
        scope: input.scope,
        panelId: input.panelId,
        ...(input.requirementId !== undefined ? { requirementId: input.requirementId } : {}),
        role: input.role,
        ...(nextProjectId !== undefined ? { projectId: nextProjectId } : {}),
        ...(nextTaskId !== undefined ? { taskId: nextTaskId } : {}),
        ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
        ...(input.dispatchedBySessionId !== undefined ? { dispatchedBySessionId: input.dispatchedBySessionId } : {}),
        source: input.source,
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        boundAt: input.boundAt ?? existing?.boundAt ?? nextTime(),
      }
      state.sessions[input.sessionId] = record
      return record
    },
    async updateSession(sessionId: string, patch: UpdateSessionStorePatch) {
      const existing = state.sessions[sessionId]
      if (existing === undefined) return undefined
      const nextProjectId = patch.projectId === null
        ? undefined
        : (patch.projectId !== undefined ? patch.projectId : existing.projectId)
      const nextTaskId = patch.taskId === null
        ? undefined
        : (patch.taskId !== undefined ? patch.taskId : existing.taskId)
      const nextParentId = patch.parentSessionId === null
        ? undefined
        : (patch.parentSessionId !== undefined ? patch.parentSessionId : existing.parentSessionId)
      const nextDispatchedById = patch.dispatchedBySessionId === null
        ? undefined
        : (patch.dispatchedBySessionId !== undefined ? patch.dispatchedBySessionId : existing.dispatchedBySessionId)
      const nextWorkspaceId = patch.workspaceId === null
        ? undefined
        : (patch.workspaceId !== undefined ? patch.workspaceId : existing.workspaceId)

      const updated: ManagedSessionRecord = {
        sessionId: existing.sessionId,
        scope: existing.scope,
        panelId: existing.panelId,
        ...(existing.requirementId !== undefined ? { requirementId: existing.requirementId } : {}),
        role: patch.role ?? existing.role,
        ...(nextProjectId !== undefined ? { projectId: nextProjectId } : {}),
        ...(nextTaskId !== undefined ? { taskId: nextTaskId } : {}),
        ...(nextParentId !== undefined ? { parentSessionId: nextParentId } : {}),
        ...(nextDispatchedById !== undefined ? { dispatchedBySessionId: nextDispatchedById } : {}),
        source: patch.source ?? existing.source,
        ...(nextWorkspaceId !== undefined ? { workspaceId: nextWorkspaceId } : {}),
        boundAt: existing.boundAt,
      }
      state.sessions[sessionId] = updated
      return updated
    },
    async unbindSession(sessionId) {
      if (state.sessions[sessionId] === undefined) return false
      delete state.sessions[sessionId]
      return true
    },
    async removeSessions(sessionIds) {
      const removed: string[] = []
      for (const sid of sessionIds) {
        if (state.sessions[sid] !== undefined) {
          delete state.sessions[sid]
          removed.push(sid)
        }
      }
      return removed
    },
    async recordArchiveBatch(input) {
      const batch: SessionArchiveBatch = {
        id: `batch_${++batchSeq}`,
        requirementId: input.requirementId,
        sessionIds: [...input.sessionIds],
        ...(input.pinnedSessionIds !== undefined && input.pinnedSessionIds.length > 0
          ? { pinnedSessionIds: [...input.pinnedSessionIds] }
          : {}),
        createdAt: nextTime(),
      }
      state.archiveBatches.unshift(batch)
      return batch
    },
    async markArchiveBatchReverted(batchId) {
      const batch = state.archiveBatches.find(b => b.id === batchId)
      if (batch === undefined) throw new HubDomainError('not-found', 404, `Archive batch "${batchId}" not found`)
      batch.revertedAt = nextTime()
      return batch
    },
  }
}

export interface InMemoryTaskStoreWithSpies extends TaskStoreLike {
  syncedManifests: Map<string, Requirement>
  evictedRequirementIds: string[]
}

export function createInMemoryTaskStore(): InMemoryTaskStoreWithSpies {
  const tasksByReq = new Map<string, WorkTask[]>()
  const queues = new Map<string, Promise<void>>()
  const syncedManifests = new Map<string, Requirement>()
  const evictedRequirementIds: string[] = []
  let clock = 1_700_100_000_000

  const enqueue = <T>(requirementId: string, op: () => Promise<T>): Promise<T> => {
    let outcome!: T
    let caughtError: unknown
    let failed = false

    const prev = queues.get(requirementId) ?? Promise.resolve()
    const next = prev.then(async () => {
      try {
        outcome = await op()
      } catch (err: unknown) {
        failed = true
        caughtError = err
      }
    })

    const tail = next.catch(() => {})
    queues.set(requirementId, tail)

    return next.then(() => {
      if (queues.get(requirementId) === tail) {
        queues.delete(requirementId)
      }
      if (failed) throw caughtError
      return outcome
    })
  }

  const emptySummary = (): RequirementTaskSummary => ({
    total: 0,
    pending: 0,
    ready: 0,
    inProgress: 0,
    inReview: 0,
    done: 0,
    blocked: 0,
    canceled: 0,
  })

  return {
    syncedManifests,
    evictedRequirementIds,
    async syncManifest(req) {
      syncedManifests.set(req.id, structuredClone(req))
    },
    async listTasks(req) {
      return structuredClone(tasksByReq.get(req.id) ?? [])
    },
    getCachedTasks(requirementId) {
      const list = tasksByReq.get(requirementId)
      return list === undefined ? undefined : structuredClone(list)
    },
    getCachedSummary(requirementId) {
      const list = tasksByReq.get(requirementId)
      if (list === undefined) return emptySummary()
      return computeTaskSummary(computeTaskViews(list))
    },
    async preloadSummaries(requirements) {
      const out: Record<string, RequirementTaskSummary> = {}
      for (const req of requirements) {
        out[req.id] = this.getCachedSummary(req.id)
      }
      return out
    },
    async mutateTasks(req, fn) {
      return enqueue(req.id, async () => {
        const current = structuredClone(tasksByReq.get(req.id) ?? [])
        clock += 10
        const result = await fn(current, clock)
        tasksByReq.set(req.id, structuredClone(current))
        return { result, tasks: structuredClone(current) }
      })
    },
    evictCache(requirementId) {
      tasksByReq.delete(requirementId)
      evictedRequirementIds.push(requirementId)
    },
  }
}

export interface FakeAgentsMdSpy extends AgentsMdSyncLike {
  panelSyncCount: number
  requirementSyncCount: number
}

export function createFakeAgentsMdSync(): FakeAgentsMdSpy {
  const spy: FakeAgentsMdSpy = {
    panelSyncCount: 0,
    requirementSyncCount: 0,
    async syncPanelAgentsMd() {
      spy.panelSyncCount += 1
      return { status: 'updated', content: '' }
    },
    async syncRequirementAgentsMd() {
      spy.requirementSyncCount += 1
      return { status: 'updated', content: '' }
    },
  }
  return spy
}

export function createFakeArtifactsService(): ArtifactsServiceLike {
  return {
    async listArtifacts() {
      return []
    },
    async discoverDiagrams() {
      return []
    },
    async listArtifactsAndDiagrams() {
      return { artifacts: [], diagrams: [] }
    },
    async readArtifact(_req, relativePath) {
      return { relativePath, absolutePath: relativePath, content: '', truncated: false }
    },
    async createArtifact(_req, relativePath) {
      return {
        name: relativePath,
        relativePath,
        absolutePath: relativePath,
        isDirectory: false,
      }
    },
  }
}
