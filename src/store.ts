import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, open, readFile, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  STORE_VERSION,
  type ManagedSessionRecord,
  type ProductPanel,
  type RegisteredProject,
  type Requirement,
  type RequirementPlanRef,
  type RequirementProjectRef,
  type RequirementStatus,
  type SessionArchiveBatch,
  type WorkspaceHubStore,
} from './types.ts'
import { normalizePath } from './utils/path.ts'

export class SessionOwnershipConflictError extends Error {
  constructor(
    readonly sessionId: string,
    readonly existing: ManagedSessionRecord,
  ) {
    const owner = existing.scope === 'requirement'
      ? `requirement "${existing.requirementId}"`
      : `panel discussion "${existing.panelId}"`
    super(`Session "${sessionId}" is already bound to ${owner}`)
    this.name = 'SessionOwnershipConflictError'
  }
}

export interface StoreDirOptions {
  configuredDir?: string
  profileHome?: string
  env?: NodeJS.ProcessEnv
}

export function resolveStoreDir(options: StoreDirOptions = {}): string {
  const configured = options.configuredDir?.trim()
  if (configured !== undefined && configured !== '') {
    return resolve(configured)
  }
  const profileHome = options.profileHome?.trim()
  if (profileHome !== undefined && profileHome !== '') {
    return join(resolve(profileHome), 'workspace-hub')
  }
  const env = options.env ?? process.env
  const envHome = env.DSH_HOME?.trim()
  if (envHome !== undefined && envHome !== '') {
    return join(resolve(envHome), 'workspace-hub')
  }
  return join(homedir(), '.dsh', 'workspace-hub')
}

export function createEmptyStore(): WorkspaceHubStore {
  return {
    version: STORE_VERSION,
    panels: [],
    requirements: [],
    sessions: {},
    archiveBatches: [],
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateStoreShape(parsed: unknown): WorkspaceHubStore {
  if (!isRecord(parsed)) throw new Error('Store root must be a JSON object')
  if (parsed.version !== STORE_VERSION) {
    throw new Error(`Unsupported store version: ${String(parsed.version)}`)
  }
  if (!Array.isArray(parsed.panels)) throw new Error('Store panels must be an array')
  if (!Array.isArray(parsed.requirements)) throw new Error('Store requirements must be an array')
  if (!isRecord(parsed.sessions)) throw new Error('Store sessions must be an object')
  if (!Array.isArray(parsed.archiveBatches)) throw new Error('Store archiveBatches must be an array')

  return {
    version: STORE_VERSION,
    panels: parsed.panels as ProductPanel[],
    requirements: parsed.requirements as Requirement[],
    sessions: parsed.sessions as Record<string, ManagedSessionRecord>,
    archiveBatches: parsed.archiveBatches as SessionArchiveBatch[],
  }
}

export interface StoreManagerOptions {
  storeDir: string
  onWarning?: (message: string) => void
  now?: () => number
}

export class StoreManager {
  readonly storeDir: string
  readonly storePath: string
  readonly backupPath: string
  readonly tempPath: string

  private state: WorkspaceHubStore = createEmptyStore()
  private loaded = false
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly onWarning?: (message: string) => void
  private readonly now: () => number

  constructor(options: StoreManagerOptions) {
    this.storeDir = resolve(options.storeDir)
    this.storePath = join(this.storeDir, 'store.json')
    this.backupPath = join(this.storeDir, 'store.json.bak')
    this.tempPath = join(this.storeDir, 'store.json.tmp')
    if (options.onWarning !== undefined) this.onWarning = options.onWarning
    this.now = options.now ?? (() => Date.now())
  }

  async load(): Promise<WorkspaceHubStore> {
    if (this.loaded) return this.getSnapshot()
    let loadedFromBackup = false
    let primaryError: unknown

    try {
      const raw = await readFile(this.storePath, 'utf8')
      this.state = validateStoreShape(JSON.parse(raw))
      this.loaded = true
      return this.getSnapshot()
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        primaryError = error
      }
    }

    try {
      const rawBak = await readFile(this.backupPath, 'utf8')
      this.state = validateStoreShape(JSON.parse(rawBak))
      loadedFromBackup = true
    } catch (bakError: unknown) {
      if ((bakError as NodeJS.ErrnoException)?.code !== 'ENOENT' && primaryError !== undefined) {
        this.onWarning?.(
          `Both store.json and store.json.bak failed to load; starting with an empty store: ${String(primaryError)}`,
        )
      }
      this.state = createEmptyStore()
    }

    if (loadedFromBackup && primaryError !== undefined) {
      this.onWarning?.(
        `Primary store.json was corrupted and automatically recovered from store.json.bak: ${String(primaryError)}`,
      )
    }

    this.loaded = true
    return this.getSnapshot()
  }

  getSnapshot(): WorkspaceHubStore {
    return structuredClone(this.state)
  }

  /** Serialize every state mutation and atomic disk persistence through an internal Promise mutex. */
  async mutate<T>(fn: (draft: WorkspaceHubStore, now: number) => T | Promise<T>): Promise<T> {
    let result!: T
    let caughtError: unknown
    let failed = false

    const next = this.writeQueue.then(async () => {
      if (!this.loaded) await this.load()
      const draft = structuredClone(this.state)
      try {
        result = await fn(draft, this.now())
      } catch (error: unknown) {
        failed = true
        caughtError = error
        return
      }
      await this.persistAtomic(draft)
      this.state = draft
    })

    this.writeQueue = next.catch(() => {})
    await next
    if (failed) throw caughtError
    return result
  }

  private async persistAtomic(data: WorkspaceHubStore): Promise<void> {
    await mkdir(this.storeDir, { recursive: true })
    const serialized = `${JSON.stringify(data, null, 2)}\n`
    const handle = await open(this.tempPath, 'w')
    try {
      await handle.writeFile(serialized, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await copyFile(this.storePath, this.backupPath)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        this.onWarning?.(`Failed to update store.json.bak before rename: ${String(error)}`)
      }
    }
    await rename(this.tempPath, this.storePath)
  }

  // ---- Domain convenience operations ----

  async createPanel(input: {
    id?: string
    name: string
    panelRoot: string
    projects?: Array<Omit<RegisteredProject, 'id'> & { id?: string }>
    namingRule?: string
  }): Promise<ProductPanel> {
    const name = input.name.trim()
    const panelRoot = normalizePath(input.panelRoot)
    if (name === '') throw new Error('Panel name must not be empty')
    if (panelRoot === '') throw new Error('Panel root directory must not be empty')

    return this.mutate((draft, now) => {
      const panel: ProductPanel = {
        id: input.id ?? `panel_${randomUUID().slice(0, 8)}`,
        name,
        panelRoot,
        projects: (input.projects ?? []).map(p => ({
          id: p.id?.trim() || `proj_${randomUUID().slice(0, 8)}`,
          name: p.name.trim() || p.path,
          path: normalizePath(p.path),
          ...(p.tags !== undefined && p.tags.length > 0 ? { tags: [...p.tags] } : {}),
          ...(p.note !== undefined && p.note.trim() !== '' ? { note: p.note.trim() } : {}),
        })),
        namingRule: input.namingRule ?? '',
        createdAt: now,
        updatedAt: now,
      }
      draft.panels.push(panel)
      return structuredClone(panel)
    })
  }

  async updatePanel(input: {
    panelId: string
    name?: string
    panelRoot?: string
    projects?: Array<Omit<RegisteredProject, 'id'> & { id?: string }>
    namingRule?: string
    discussionWorkspaceId?: string
  }): Promise<ProductPanel> {
    return this.mutate((draft, now) => {
      const panel = draft.panels.find(p => p.id === input.panelId)
      if (panel === undefined) throw new Error(`Panel "${input.panelId}" not found`)
      if (input.name !== undefined) {
        const trimmed = input.name.trim()
        if (trimmed === '') throw new Error('Panel name must not be empty')
        panel.name = trimmed
      }
      if (input.panelRoot !== undefined) {
        const normalized = normalizePath(input.panelRoot)
        if (normalized === '') throw new Error('Panel root directory must not be empty')
        panel.panelRoot = normalized
      }
      if (input.projects !== undefined) {
        panel.projects = input.projects.map(p => ({
          id: p.id?.trim() || `proj_${randomUUID().slice(0, 8)}`,
          name: p.name.trim() || p.path,
          path: normalizePath(p.path),
          ...(p.tags !== undefined && p.tags.length > 0 ? { tags: [...p.tags] } : {}),
          ...(p.note !== undefined && p.note.trim() !== '' ? { note: p.note.trim() } : {}),
        }))
      }
      if (input.namingRule !== undefined) panel.namingRule = input.namingRule
      if (input.discussionWorkspaceId !== undefined) panel.discussionWorkspaceId = input.discussionWorkspaceId
      panel.updatedAt = now
      return structuredClone(panel)
    })
  }

  async deletePanel(panelId: string): Promise<{ deletedRequirementIds: string[]; unboundSessionIds: string[] }> {
    return this.mutate((draft) => {
      const idx = draft.panels.findIndex(p => p.id === panelId)
      if (idx === -1) throw new Error(`Panel "${panelId}" not found`)
      draft.panels.splice(idx, 1)

      const deletedRequirementIds = draft.requirements
        .filter(r => r.panelId === panelId)
        .map(r => r.id)
      const deletedReqSet = new Set(deletedRequirementIds)
      draft.requirements = draft.requirements.filter(r => r.panelId !== panelId)

      const unboundSessionIds: string[] = []
      for (const [sessionId, record] of Object.entries(draft.sessions)) {
        if (record.panelId === panelId || (record.requirementId !== undefined && deletedReqSet.has(record.requirementId))) {
          unboundSessionIds.push(sessionId)
          delete draft.sessions[sessionId]
        }
      }
      draft.archiveBatches = draft.archiveBatches.filter(b => !deletedReqSet.has(b.requirementId))
      return { deletedRequirementIds, unboundSessionIds }
    })
  }

  async createRequirement(input: {
    id?: string
    panelId: string
    title: string
    description?: string
    dirPath: string
    workspaceId: string
    projects: RequirementProjectRef[]
    worktreeMode?: { enabled: boolean; defaultBranch?: string }
    planArtifacts?: RequirementPlanRef[]
  }): Promise<Requirement> {
    return this.mutate((draft, now) => {
      const panel = draft.panels.find(p => p.id === input.panelId)
      if (panel === undefined) throw new Error(`Panel "${input.panelId}" not found`)
      const title = input.title.trim()
      if (title === '') throw new Error('Requirement title must not be empty')
      const req: Requirement = {
        id: input.id ?? `req_${randomUUID().slice(0, 8)}`,
        panelId: input.panelId,
        title,
        ...(input.description !== undefined && input.description.trim() !== '' ? { description: input.description.trim() } : {}),
        status: 'active',
        dirPath: normalizePath(input.dirPath),
        workspaceId: input.workspaceId,
        projects: input.projects.map(p => ({
          ...p,
          repoPath: normalizePath(p.repoPath),
          mountedPath: normalizePath(p.mountedPath),
          ...(p.worktree !== undefined ? { worktree: { ...p.worktree, path: normalizePath(p.worktree.path) } } : {}),
        })),
        worktreeMode: input.worktreeMode ?? { enabled: false },
        planArtifacts: input.planArtifacts ? [...input.planArtifacts] : [],
        createdAt: now,
        updatedAt: now,
      }
      draft.requirements.unshift(req)
      return structuredClone(req)
    })
  }

  async updateRequirement(
    requirementId: string,
    patch: {
      title?: string
      description?: string
      status?: RequirementStatus
      workspaceId?: string
      projects?: RequirementProjectRef[]
      worktreeMode?: { enabled: boolean; defaultBranch?: string }
      planArtifacts?: RequirementPlanRef[]
    },
  ): Promise<Requirement> {
    return this.mutate((draft, now) => {
      const req = draft.requirements.find(r => r.id === requirementId)
      if (req === undefined) throw new Error(`Requirement "${requirementId}" not found`)
      if (patch.title !== undefined) {
        const trimmed = patch.title.trim()
        if (trimmed === '') throw new Error('Requirement title must not be empty')
        req.title = trimmed
      }
      if (patch.description !== undefined) {
        if (patch.description.trim() === '') delete req.description
        else req.description = patch.description.trim()
      }
      if (patch.status !== undefined) {
        req.status = patch.status
        if (patch.status === 'completed') req.completedAt = req.completedAt ?? now
        else delete req.completedAt
      }
      if (patch.workspaceId !== undefined) req.workspaceId = patch.workspaceId
      if (patch.projects !== undefined) {
        req.projects = patch.projects.map(p => ({
          ...p,
          repoPath: normalizePath(p.repoPath),
          mountedPath: normalizePath(p.mountedPath),
          ...(p.worktree !== undefined ? { worktree: { ...p.worktree, path: normalizePath(p.worktree.path) } } : {}),
        }))
      }
      if (patch.worktreeMode !== undefined) req.worktreeMode = { ...patch.worktreeMode }
      if (patch.planArtifacts !== undefined) req.planArtifacts = [...patch.planArtifacts]
      req.updatedAt = now
      return structuredClone(req)
    })
  }

  /**
   * Bind a session enforcing the single-ownership invariant:
   * - If unbound, creates the binding.
   * - If already bound to the SAME owner (same scope + panelId + requirementId), updates metadata (`projectId`, missing `parentSessionId`, `workspaceId`).
   * - If bound to a DIFFERENT owner, throws `SessionOwnershipConflictError` without mutating state.
   */
  async bindSession(
    input: Omit<ManagedSessionRecord, 'boundAt'> & { boundAt?: number },
    options: { allowSameOwnerUpdate?: boolean } = {},
  ): Promise<ManagedSessionRecord> {
    return this.mutate((draft, now) => {
      const existing = draft.sessions[input.sessionId]
      if (existing !== undefined) {
        const sameOwner = existing.scope === input.scope
          && existing.panelId === input.panelId
          && existing.requirementId === input.requirementId
        if (!sameOwner) {
          throw new SessionOwnershipConflictError(input.sessionId, existing)
        }
        if (options.allowSameOwnerUpdate === false) {
          return structuredClone(existing)
        }
        const merged: ManagedSessionRecord = {
          ...existing,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(existing.parentSessionId === undefined && input.parentSessionId !== undefined
            ? { parentSessionId: input.parentSessionId }
            : {}),
          ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        }
        draft.sessions[input.sessionId] = merged
        return structuredClone(merged)
      }

      const record: ManagedSessionRecord = {
        ...input,
        boundAt: input.boundAt ?? now,
      }
      draft.sessions[input.sessionId] = record
      return structuredClone(record)
    })
  }

  async unbindSession(sessionId: string): Promise<boolean> {
    return this.mutate((draft) => {
      if (draft.sessions[sessionId] === undefined) return false
      delete draft.sessions[sessionId]
      return true
    })
  }

  async removeSessions(sessionIds: readonly string[]): Promise<string[]> {
    if (sessionIds.length === 0) return []
    return this.mutate((draft) => {
      const removed: string[] = []
      for (const id of sessionIds) {
        if (draft.sessions[id] !== undefined) {
          delete draft.sessions[id]
          removed.push(id)
        }
      }
      return removed
    })
  }

  async recordArchiveBatch(input: {
    requirementId: string
    sessionIds: string[]
    pinnedSessionIds?: string[]
  }): Promise<SessionArchiveBatch> {
    return this.mutate((draft, now) => {
      const batch: SessionArchiveBatch = {
        id: `arch_${randomUUID().slice(0, 8)}`,
        requirementId: input.requirementId,
        sessionIds: [...input.sessionIds],
        ...(input.pinnedSessionIds !== undefined && input.pinnedSessionIds.length > 0
          ? { pinnedSessionIds: [...input.pinnedSessionIds] }
          : {}),
        createdAt: now,
      }
      draft.archiveBatches.unshift(batch)
      return structuredClone(batch)
    })
  }

  async markArchiveBatchReverted(batchId: string): Promise<SessionArchiveBatch> {
    return this.mutate((draft, now) => {
      const batch = draft.archiveBatches.find(b => b.id === batchId)
      if (batch === undefined) throw new Error(`Archive batch "${batchId}" not found`)
      if (batch.revertedAt === undefined) {
        batch.revertedAt = now
      }
      return structuredClone(batch)
    })
  }
}
