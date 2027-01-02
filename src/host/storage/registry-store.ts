import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  HUB_SCHEMA_VERSION,
  type ManagedSessionRecord,
  type PriorityLevel,
  type ProductPanel,
  type RegisteredProject,
  type RegisteredProjectInput,
  type Requirement,
  type RequirementPlanRef,
  type RequirementProjectRef,
  type RequirementStatus,
  type SessionArchiveBatch,
} from '../../shared/types.ts'
import { normalizePath } from '../../shared/naming.ts'
import { normalizeManagedSessionRole } from '../../shared/session-tree.ts'
import type {
  BindSessionStoreInput,
  RegistrySnapshot,
  RegistryStoreLike,
  UpdateSessionStorePatch,
} from '../contracts.ts'
import { HubDomainError } from '../errors.ts'
import { FileShardStore } from './shard-store.ts'

const DEFAULT_WIP_LIMIT = 3

interface RegistryShardData {
  version: typeof HUB_SCHEMA_VERSION
  panels: ProductPanel[]
  requirements: Requirement[]
}

interface SessionsShardData {
  version: typeof HUB_SCHEMA_VERSION
  sessions: Record<string, ManagedSessionRecord>
}

interface ArchivesShardData {
  version: typeof HUB_SCHEMA_VERSION
  archiveBatches: SessionArchiveBatch[]
}

export interface StoreDirOptions {
  configuredDir?: string
  profileHome?: string
  env?: NodeJS.ProcessEnv
}

/** Resolve the global `$DSH_HOME/workspace-hub` directory for V2 shards. */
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateRegistryShard(parsed: unknown): RegistryShardData {
  if (!isRecord(parsed)) throw new Error('registry.json root must be a JSON object')
  if (parsed.version !== HUB_SCHEMA_VERSION) {
    throw new Error(`Unsupported registry.json version: ${String(parsed.version)}`)
  }
  if (!Array.isArray(parsed.panels)) throw new Error('registry.json panels must be an array')
  if (!Array.isArray(parsed.requirements)) throw new Error('registry.json requirements must be an array')
  return {
    version: HUB_SCHEMA_VERSION,
    panels: parsed.panels as ProductPanel[],
    requirements: parsed.requirements as Requirement[],
  }
}

function validateSessionsShard(parsed: unknown): { data: SessionsShardData; migrated: boolean } {
  if (!isRecord(parsed)) throw new Error('sessions.json root must be a JSON object')
  if (parsed.version !== HUB_SCHEMA_VERSION) {
    throw new Error(`Unsupported sessions.json version: ${String(parsed.version)}`)
  }
  if (!isRecord(parsed.sessions)) throw new Error('sessions.json sessions must be an object')
  const sessions: Record<string, ManagedSessionRecord> = {}
  let migrated = false
  for (const [id, raw] of Object.entries(parsed.sessions)) {
    const record = raw as ManagedSessionRecord
    const normalizedRole = normalizeManagedSessionRole(record)
    if (normalizedRole !== record.role) {
      sessions[id] = { ...record, role: normalizedRole }
      migrated = true
    } else {
      sessions[id] = record
    }
  }
  return {
    data: {
      version: HUB_SCHEMA_VERSION,
      sessions,
    },
    migrated,
  }
}

function validateArchivesShard(parsed: unknown): ArchivesShardData {
  if (!isRecord(parsed)) throw new Error('archives.json root must be a JSON object')
  if (parsed.version !== HUB_SCHEMA_VERSION) {
    throw new Error(`Unsupported archives.json version: ${String(parsed.version)}`)
  }
  if (!Array.isArray(parsed.archiveBatches)) throw new Error('archives.json archiveBatches must be an array')
  return {
    version: HUB_SCHEMA_VERSION,
    archiveBatches: parsed.archiveBatches as SessionArchiveBatch[],
  }
}

function validateWipLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_WIP_LIMIT
  if (!Number.isInteger(value) || value < 0) {
    throw new HubDomainError('bad-request', 400, 'Panel wipLimit must be a non-negative integer', {
      wipLimit: value,
    })
  }
  return value
}

function normalizeRegisteredProjects(projects: readonly RegisteredProjectInput[]): RegisteredProject[] {
  return projects.map((project) => {
    const normalizedPath = normalizePath(project.path)
    if (normalizedPath === '') {
      throw new HubDomainError('bad-request', 400, 'Registered project path must not be empty', {
        projectName: project.name,
      })
    }
    const name = project.name.trim() || normalizedPath
    const cleanTags = project.tags?.map(t => t.trim()).filter(t => t !== '')
    const cleanNote = project.note?.trim()
    return {
      id: project.id?.trim() || `proj_${randomUUID().slice(0, 8)}`,
      name,
      path: normalizedPath,
      ...(cleanTags !== undefined && cleanTags.length > 0 ? { tags: cleanTags } : {}),
      ...(cleanNote !== undefined && cleanNote !== '' ? { note: cleanNote } : {}),
    }
  })
}

function normalizeRequirementProjects(projects: readonly RequirementProjectRef[]): RequirementProjectRef[] {
  return projects.map((project) => ({
    ...project,
    repoPath: normalizePath(project.repoPath),
    mountedPath: normalizePath(project.mountedPath),
    ...(project.worktree !== undefined
      ? { worktree: { ...project.worktree, path: normalizePath(project.worktree.path) } }
      : {}),
  }))
}

function normalizeTags(tags: readonly string[] | undefined): string[] | undefined {
  if (tags === undefined) return undefined
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const tag of tags) {
    const trimmed = tag.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    cleaned.push(trimmed)
  }
  return cleaned
}

function normalizeOptionalStringList(values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const value of values) {
    const trimmed = value.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    cleaned.push(trimmed)
  }
  return cleaned
}

export interface RegistryStoreOptions {
  onWarning?: (msg: string) => void
  now?: () => number
}

/**
 * Three-shard global store for Workspace Hub V2 under `$DSH_HOME/workspace-hub/`:
 * - `registry.json`: panels & requirements index
 * - `sessions.json`: single-owner managed session bindings
 * - `archives.json`: undoable session archive batches
 */
export class RegistryStore implements RegistryStoreLike {
  readonly storeDir: string

  private readonly registryShard: FileShardStore<RegistryShardData>
  private readonly sessionsShard: FileShardStore<SessionsShardData>
  private readonly archivesShard: FileShardStore<ArchivesShardData>
  private readonly now: () => number
  private sessionsMigratedOnLoad = false

  constructor(storeDir: string, options?: RegistryStoreOptions) {
    this.storeDir = resolve(storeDir)
    this.now = options?.now ?? (() => Date.now())
    const warningOpt = options?.onWarning !== undefined ? { onWarning: options.onWarning } : {}

    this.registryShard = new FileShardStore<RegistryShardData>({
      filePath: join(this.storeDir, 'registry.json'),
      createInitial: () => ({ version: HUB_SCHEMA_VERSION, panels: [], requirements: [] }),
      validate: validateRegistryShard,
      ...warningOpt,
    })

    this.sessionsShard = new FileShardStore<SessionsShardData>({
      filePath: join(this.storeDir, 'sessions.json'),
      createInitial: () => ({ version: HUB_SCHEMA_VERSION, sessions: {} }),
      validate: (parsed) => {
        const res = validateSessionsShard(parsed)
        if (res.migrated) {
          this.sessionsMigratedOnLoad = true
        }
        return res.data
      },
      ...warningOpt,
    })

    this.archivesShard = new FileShardStore<ArchivesShardData>({
      filePath: join(this.storeDir, 'archives.json'),
      createInitial: () => ({ version: HUB_SCHEMA_VERSION, archiveBatches: [] }),
      validate: validateArchivesShard,
      ...warningOpt,
    })
  }

  async load(): Promise<RegistrySnapshot> {
    const [reg, sess, arch] = await Promise.all([
      this.registryShard.load(),
      this.sessionsShard.load(),
      this.archivesShard.load(),
    ])
    let sessions = sess.sessions
    if (this.sessionsMigratedOnLoad) {
      this.sessionsMigratedOnLoad = false
      sessions = await this.sessionsShard.mutate((draft) => {
        for (const [id, record] of Object.entries(draft.sessions)) {
          const normalizedRole = normalizeManagedSessionRole(record)
          if (normalizedRole !== record.role) {
            draft.sessions[id] = { ...record, role: normalizedRole }
          }
        }
        return structuredClone(draft.sessions)
      })
    }
    return {
      version: HUB_SCHEMA_VERSION,
      panels: reg.panels,
      requirements: reg.requirements,
      sessions,
      archiveBatches: arch.archiveBatches,
    }
  }

  getSnapshot(): RegistrySnapshot {
    const reg = this.registryShard.getSnapshot()
    const sess = this.sessionsShard.getSnapshot()
    const arch = this.archivesShard.getSnapshot()
    return {
      version: HUB_SCHEMA_VERSION,
      panels: reg.panels,
      requirements: reg.requirements,
      sessions: sess.sessions,
      archiveBatches: arch.archiveBatches,
    }
  }

  async createPanel(input: {
    id?: string
    name: string
    panelRoot: string
    projects?: RegisteredProjectInput[]
    namingRule?: string
    wipLimit?: number
  }): Promise<ProductPanel> {
    const name = input.name.trim()
    const panelRoot = normalizePath(input.panelRoot)
    if (name === '') {
      throw new HubDomainError('bad-request', 400, 'Panel name must not be empty')
    }
    if (panelRoot === '') {
      throw new HubDomainError('bad-request', 400, 'Panel root directory must not be empty')
    }
    const wipLimit = validateWipLimit(input.wipLimit)
    const projects = normalizeRegisteredProjects(input.projects ?? [])

    return this.registryShard.mutate((draft) => {
      const now = this.now()
      const panel: ProductPanel = {
        id: input.id?.trim() || `panel_${randomUUID().slice(0, 8)}`,
        name,
        panelRoot,
        projects,
        namingRule: input.namingRule ?? '',
        wipLimit,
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
    projects?: RegisteredProjectInput[]
    namingRule?: string
    wipLimit?: number
    discussionWorkspaceId?: string
  }): Promise<ProductPanel> {
    const validatedWip = input.wipLimit !== undefined ? validateWipLimit(input.wipLimit) : undefined
    const normalizedProjects = input.projects !== undefined
      ? normalizeRegisteredProjects(input.projects)
      : undefined

    return this.registryShard.mutate((draft) => {
      const panel = draft.panels.find(p => p.id === input.panelId)
      if (panel === undefined) {
        throw new HubDomainError('not-found', 404, `Panel "${input.panelId}" not found`, {
          panelId: input.panelId,
        })
      }

      if (input.name !== undefined) {
        const trimmed = input.name.trim()
        if (trimmed === '') {
          throw new HubDomainError('bad-request', 400, 'Panel name must not be empty')
        }
        panel.name = trimmed
      }
      if (input.panelRoot !== undefined) {
        const normalized = normalizePath(input.panelRoot)
        if (normalized === '') {
          throw new HubDomainError('bad-request', 400, 'Panel root directory must not be empty')
        }
        panel.panelRoot = normalized
      }
      if (normalizedProjects !== undefined) {
        panel.projects = normalizedProjects
      }
      if (input.namingRule !== undefined) {
        panel.namingRule = input.namingRule
      }
      if (validatedWip !== undefined) {
        panel.wipLimit = validatedWip
      }
      if (input.discussionWorkspaceId !== undefined) {
        const trimmedWs = input.discussionWorkspaceId.trim()
        if (trimmedWs === '') {
          delete panel.discussionWorkspaceId
        } else {
          panel.discussionWorkspaceId = trimmedWs
        }
      }

      panel.updatedAt = this.now()
      return structuredClone(panel)
    })
  }

  async deletePanel(panelId: string): Promise<{ deletedRequirementIds: string[]; unboundSessionIds: string[] }> {
    const deletedRequirementIds = await this.registryShard.mutate((draft) => {
      const idx = draft.panels.findIndex(p => p.id === panelId)
      if (idx === -1) {
        throw new HubDomainError('not-found', 404, `Panel "${panelId}" not found`, { panelId })
      }
      draft.panels.splice(idx, 1)
      const reqIds = draft.requirements.filter(r => r.panelId === panelId).map(r => r.id)
      draft.requirements = draft.requirements.filter(r => r.panelId !== panelId)
      return reqIds
    })

    const deletedReqSet = new Set(deletedRequirementIds)

    const unboundSessionIds = await this.sessionsShard.mutate((draft) => {
      const removed: string[] = []
      for (const [sessionId, record] of Object.entries(draft.sessions)) {
        if (
          record.panelId === panelId
          || (record.requirementId !== undefined && deletedReqSet.has(record.requirementId))
        ) {
          removed.push(sessionId)
          delete draft.sessions[sessionId]
        }
      }
      return removed
    })

    if (deletedReqSet.size > 0) {
      await this.archivesShard.mutate((draft) => {
        draft.archiveBatches = draft.archiveBatches.filter(b => !deletedReqSet.has(b.requirementId))
      })
    }

    return { deletedRequirementIds, unboundSessionIds }
  }

  async createRequirement(input: {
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
  }): Promise<Requirement> {
    const title = input.title.trim()
    if (title === '') {
      throw new HubDomainError('bad-request', 400, 'Requirement title must not be empty')
    }
    const dirPath = normalizePath(input.dirPath)
    if (dirPath === '') {
      throw new HubDomainError('bad-request', 400, 'Requirement directory path must not be empty')
    }

    const description = input.description?.trim()
    const cleanTags = normalizeTags(input.tags)
    const cleanFocusWs = normalizeOptionalStringList(input.managedFocusWorkspaceIds)
    const status: RequirementStatus = input.status ?? 'shaping'

    return this.registryShard.mutate((draft) => {
      const panel = draft.panels.find(p => p.id === input.panelId)
      if (panel === undefined) {
        throw new HubDomainError('not-found', 404, `Panel "${input.panelId}" not found`, {
          panelId: input.panelId,
        })
      }
      const now = this.now()
      const req: Requirement = {
        id: input.id?.trim() || `req_${randomUUID().slice(0, 8)}`,
        panelId: input.panelId,
        title,
        ...(description !== undefined && description !== '' ? { description } : {}),
        status,
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(cleanTags !== undefined && cleanTags.length > 0 ? { tags: cleanTags } : {}),
        dirPath,
        workspaceId: input.workspaceId,
        projects: normalizeRequirementProjects(input.projects),
        worktreeMode: input.worktreeMode !== undefined ? { ...input.worktreeMode } : { enabled: false },
        planArtifacts: input.planArtifacts !== undefined ? [...input.planArtifacts] : [],
        ...(cleanFocusWs !== undefined && cleanFocusWs.length > 0
          ? { managedFocusWorkspaceIds: cleanFocusWs }
          : {}),
        createdAt: now,
        updatedAt: now,
        ...(status === 'completed' ? { completedAt: now } : {}),
      }
      draft.requirements.unshift(req)
      return structuredClone(req)
    })
  }

  async updateRequirement(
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
  ): Promise<Requirement> {
    return this.registryShard.mutate((draft) => {
      const req = draft.requirements.find(r => r.id === requirementId)
      if (req === undefined) {
        throw new HubDomainError('not-found', 404, `Requirement "${requirementId}" not found`, {
          requirementId,
        })
      }

      const now = this.now()

      if (patch.title !== undefined) {
        const trimmed = patch.title.trim()
        if (trimmed === '') {
          throw new HubDomainError('bad-request', 400, 'Requirement title must not be empty')
        }
        req.title = trimmed
      }

      if (patch.description === null) {
        delete req.description
      } else if (patch.description !== undefined) {
        const trimmed = patch.description.trim()
        if (trimmed === '') delete req.description
        else req.description = trimmed
      }

      if (patch.priority === null) {
        delete req.priority
      } else if (patch.priority !== undefined) {
        req.priority = patch.priority
      }

      if (patch.tags !== undefined) {
        const cleanTags = normalizeTags(patch.tags)
        if (cleanTags === undefined || cleanTags.length === 0) {
          delete req.tags
        } else {
          req.tags = cleanTags
        }
      }

      if (patch.status !== undefined) {
        req.status = patch.status
        if (patch.status === 'completed') {
          req.completedAt = req.completedAt ?? now
        } else {
          delete req.completedAt
        }
      }

      if (patch.workspaceId !== undefined) {
        req.workspaceId = patch.workspaceId
      }

      if (patch.projects !== undefined) {
        req.projects = normalizeRequirementProjects(patch.projects)
      }

      if (patch.worktreeMode !== undefined) {
        req.worktreeMode = { ...patch.worktreeMode }
      }

      if (patch.planArtifacts !== undefined) {
        req.planArtifacts = [...patch.planArtifacts]
      }

      if (patch.managedFocusWorkspaceIds !== undefined) {
        const cleanFocusWs = normalizeOptionalStringList(patch.managedFocusWorkspaceIds)
        if (cleanFocusWs === undefined || cleanFocusWs.length === 0) {
          delete req.managedFocusWorkspaceIds
        } else {
          req.managedFocusWorkspaceIds = cleanFocusWs
        }
      }

      req.updatedAt = now
      return structuredClone(req)
    })
  }

  async deleteRequirement(requirementId: string): Promise<{ deleted: boolean; unboundSessionIds: string[] }> {
    const deleted = await this.registryShard.mutate((draft) => {
      const idx = draft.requirements.findIndex(r => r.id === requirementId)
      if (idx === -1) return false
      draft.requirements.splice(idx, 1)
      return true
    })

    if (!deleted) {
      return { deleted: false, unboundSessionIds: [] }
    }

    const unboundSessionIds = await this.sessionsShard.mutate((draft) => {
      const removed: string[] = []
      for (const [sessionId, record] of Object.entries(draft.sessions)) {
        if (record.requirementId === requirementId) {
          removed.push(sessionId)
          delete draft.sessions[sessionId]
        }
      }
      return removed
    })

    await this.archivesShard.mutate((draft) => {
      draft.archiveBatches = draft.archiveBatches.filter(b => b.requirementId !== requirementId)
    })

    return { deleted: true, unboundSessionIds }
  }

  /**
   * Bind a session enforcing the single-ownership invariant:
   * - Cross-owner conflict throws `HubDomainError('session-ownership-conflict', 409, ...)`.
   * - When `allowSameOwnerUpdate` is true (default), passing `projectId: null` or `taskId: null`
   *   explicitly deletes those keys from the persisted `ManagedSessionRecord`.
   */
  async bindSession(
    input: BindSessionStoreInput,
    options: { allowSameOwnerUpdate?: boolean } = {},
  ): Promise<ManagedSessionRecord> {
    const sessionId = input.sessionId.trim()
    const panelId = input.panelId.trim()
    if (sessionId === '') {
      throw new HubDomainError('bad-request', 400, 'Session ID must not be empty')
    }
    if (panelId === '') {
      throw new HubDomainError('bad-request', 400, 'Panel ID must not be empty')
    }
    if (input.scope === 'requirement' && (input.requirementId === undefined || input.requirementId.trim() === '')) {
      throw new HubDomainError('bad-request', 400, 'requirementId is required when scope is "requirement"')
    }

    return this.sessionsShard.mutate((draft) => {
      const now = this.now()
      const existing = draft.sessions[sessionId]

      if (existing !== undefined) {
        const sameOwner = existing.scope === input.scope
          && existing.panelId === panelId
          && existing.requirementId === input.requirementId
        if (!sameOwner) {
          const ownerLabel = existing.scope === 'requirement'
            ? `requirement "${existing.requirementId}"`
            : `panel discussion "${existing.panelId}"`
          throw new HubDomainError(
            'session-ownership-conflict',
            409,
            `Session "${sessionId}" is already bound to ${ownerLabel}`,
            {
              sessionId,
              existingScope: existing.scope,
              existingPanelId: existing.panelId,
              ...(existing.requirementId !== undefined ? { existingRequirementId: existing.requirementId } : {}),
            },
          )
        }

        if (options.allowSameOwnerUpdate === false) {
          return structuredClone(existing)
        }

        const merged: ManagedSessionRecord = { ...existing }

        if (input.projectId === null) {
          delete merged.projectId
        } else if (input.projectId !== undefined) {
          const trimmed = input.projectId.trim()
          if (trimmed === '') delete merged.projectId
          else merged.projectId = trimmed
        }

        if (input.taskId === null) {
          delete merged.taskId
        } else if (input.taskId !== undefined) {
          const trimmed = input.taskId.trim()
          if (trimmed === '') delete merged.taskId
          else merged.taskId = trimmed
        }

        if (existing.parentSessionId === undefined && input.parentSessionId !== undefined) {
          const trimmed = input.parentSessionId.trim()
          if (trimmed !== '') merged.parentSessionId = trimmed
        }

        if (existing.dispatchedBySessionId === undefined && input.dispatchedBySessionId !== undefined) {
          const trimmed = input.dispatchedBySessionId.trim()
          if (trimmed !== '') merged.dispatchedBySessionId = trimmed
        }

        if (input.workspaceId !== undefined) {
          const trimmed = input.workspaceId.trim()
          if (trimmed !== '') merged.workspaceId = trimmed
        }

        merged.role = normalizeManagedSessionRole(merged)
        draft.sessions[sessionId] = merged
        return structuredClone(merged)
      }

      const cleanProjectId = typeof input.projectId === 'string' ? input.projectId.trim() : undefined
      const cleanTaskId = typeof input.taskId === 'string' ? input.taskId.trim() : undefined
      const cleanParentId = input.parentSessionId?.trim()
      const cleanDispatchedById = input.dispatchedBySessionId?.trim()
      const cleanWorkspaceId = input.workspaceId?.trim()

      const record: ManagedSessionRecord = {
        sessionId,
        scope: input.scope,
        panelId,
        ...(input.requirementId !== undefined ? { requirementId: input.requirementId } : {}),
        role: input.role,
        ...(cleanProjectId !== undefined && cleanProjectId !== '' ? { projectId: cleanProjectId } : {}),
        ...(cleanTaskId !== undefined && cleanTaskId !== '' ? { taskId: cleanTaskId } : {}),
        ...(cleanParentId !== undefined && cleanParentId !== '' ? { parentSessionId: cleanParentId } : {}),
        ...(cleanDispatchedById !== undefined && cleanDispatchedById !== ''
          ? { dispatchedBySessionId: cleanDispatchedById }
          : {}),
        source: input.source,
        ...(cleanWorkspaceId !== undefined && cleanWorkspaceId !== '' ? { workspaceId: cleanWorkspaceId } : {}),
        boundAt: input.boundAt ?? now,
      }
      record.role = normalizeManagedSessionRole(record)
      draft.sessions[sessionId] = record
      return structuredClone(record)
    })
  }

  async updateSession(
    sessionId: string,
    patch: UpdateSessionStorePatch,
  ): Promise<ManagedSessionRecord | undefined> {
    return this.sessionsShard.mutate((draft) => {
      const existing = draft.sessions[sessionId]
      if (existing === undefined) return undefined

      if (patch.role !== undefined) existing.role = patch.role
      if (patch.source !== undefined) existing.source = patch.source

      if (patch.projectId === null) {
        delete existing.projectId
      } else if (patch.projectId !== undefined) {
        const trimmed = patch.projectId.trim()
        if (trimmed === '') delete existing.projectId
        else existing.projectId = trimmed
      }

      if (patch.taskId === null) {
        delete existing.taskId
      } else if (patch.taskId !== undefined) {
        const trimmed = patch.taskId.trim()
        if (trimmed === '') delete existing.taskId
        else existing.taskId = trimmed
      }

      if (patch.parentSessionId === null) {
        delete existing.parentSessionId
      } else if (patch.parentSessionId !== undefined) {
        const trimmed = patch.parentSessionId.trim()
        if (trimmed === '') delete existing.parentSessionId
        else existing.parentSessionId = trimmed
      }

      if (patch.dispatchedBySessionId === null) {
        delete existing.dispatchedBySessionId
      } else if (patch.dispatchedBySessionId !== undefined) {
        const trimmed = patch.dispatchedBySessionId.trim()
        if (trimmed === '') delete existing.dispatchedBySessionId
        else existing.dispatchedBySessionId = trimmed
      }

      if (patch.workspaceId === null) {
        delete existing.workspaceId
      } else if (patch.workspaceId !== undefined) {
        const trimmed = patch.workspaceId.trim()
        if (trimmed === '') delete existing.workspaceId
        else existing.workspaceId = trimmed
      }

      existing.role = normalizeManagedSessionRole(existing)
      return structuredClone(existing)
    })
  }

  async unbindSession(sessionId: string): Promise<boolean> {
    return this.sessionsShard.mutate((draft) => {
      if (draft.sessions[sessionId] === undefined) return false
      delete draft.sessions[sessionId]
      return true
    })
  }

  async removeSessions(sessionIds: readonly string[]): Promise<string[]> {
    if (sessionIds.length === 0) return []
    return this.sessionsShard.mutate((draft) => {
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
    return this.archivesShard.mutate((draft) => {
      const batch: SessionArchiveBatch = {
        id: `arch_${randomUUID().slice(0, 8)}`,
        requirementId: input.requirementId,
        sessionIds: [...input.sessionIds],
        ...(input.pinnedSessionIds !== undefined && input.pinnedSessionIds.length > 0
          ? { pinnedSessionIds: [...input.pinnedSessionIds] }
          : {}),
        createdAt: this.now(),
      }
      draft.archiveBatches.unshift(batch)
      return structuredClone(batch)
    })
  }

  async markArchiveBatchReverted(batchId: string): Promise<SessionArchiveBatch> {
    return this.archivesShard.mutate((draft) => {
      const batch = draft.archiveBatches.find(b => b.id === batchId)
      if (batch === undefined) {
        throw new HubDomainError('not-found', 404, `Archive batch "${batchId}" not found`, { batchId })
      }
      if (batch.revertedAt === undefined) {
        batch.revertedAt = this.now()
      }
      return structuredClone(batch)
    })
  }
}
