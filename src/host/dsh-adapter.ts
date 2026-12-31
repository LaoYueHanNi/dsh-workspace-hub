import { mkdir, realpath, stat } from 'node:fs/promises'
import type {
  ArchiveSessionsResult,
  HostDirectoryItem,
  ProductPanel,
  RequirementWorkspaceHealth,
  SessionRuntimeInfo,
  UnarchiveSessionsResult,
} from '../types.ts'
import { normalizePath, pathCompareKey } from '../utils/path.ts'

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
  findByMainDirectory?(path: string): Promise<readonly DshWorkspaceLike[]>
  resolveBySession(sessionId: string): DshWorkspaceLike | undefined
  archiveSession(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  pinSession?(sessionId: string): Promise<void>
}

export interface DshSessionControllerLike {
  create(request: { readonly workspaceId?: string; readonly cwd?: string }): Promise<{ readonly sessionId: string }>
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
  getProjections?(session: unknown, keys: readonly string[]): { readonly values?: DshSessionProjectionValues } | undefined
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

export interface DshHostServices {
  workspaceRegistry: DshWorkspaceRegistryLike
  getSessionController?: () => DshSessionControllerLike | undefined
  getAgents?: () => DshAgentRegistryLike | undefined
  getSessions?: () => DshSessionStoreLike | undefined
  getSessionTitle?: () => DshSessionTitleLike | undefined
  getSessionProjections?: () => DshSessionProjectionsLike | undefined
  getSessionQuery?: () => DshSessionQueryLike | undefined
  getWorkingDirectory?: () => DshWorkingDirectoryLike | undefined
  onWarning?: (message: string) => void
}

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isDirectory()
  } catch {
    return false
  }
}

async function tryRealpath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return path
  }
}

function extractTitleFromProjection(values: DshSessionProjectionValues | undefined): string | undefined {
  if (values === undefined) return undefined
  const raw = values.title
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  if (typeof raw === 'object' && raw !== null && 'title' in raw) {
    const nested = (raw as { title?: unknown }).title
    if (typeof nested === 'string' && nested.trim() !== '') return nested.trim()
  }
  return undefined
}

function toTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

export interface EnsureWorkspaceResult {
  workspaceId: string
  reusedExistingWorkspace: boolean
  warnings: string[]
}

/**
 * Single host adapter encapsulating all DSH 0.4 Workspace, Environment, Session, and Projection calls.
 */
export class DshAdapter {
  constructor(private readonly services: DshHostServices) {}

  get workspaceRegistry(): DshWorkspaceRegistryLike {
    return this.services.workspaceRegistry
  }

  /**
   * Ensure a DSH 0.4 multi-directory workspace for a requirement.
   * Guards against accidental clobbering when `dirPath` already owns an existing workspace.
   */
  async ensureRequirementWorkspace(input: {
    panelName: string
    requirementTitle: string
    dirPath: string
    mountedPaths: readonly string[]
  }): Promise<EnsureWorkspaceResult> {
    const warnings: string[] = []
    await mkdir(input.dirPath, { recursive: true })

    let existingMatches: readonly DshWorkspaceLike[] = []
    if (typeof this.workspaceRegistry.findByMainDirectory === 'function') {
      try {
        existingMatches = await this.workspaceRegistry.findByMainDirectory(input.dirPath)
      } catch {
        existingMatches = []
      }
    }

    const reusedExistingWorkspace = existingMatches.length > 0
    const workspace = await this.workspaceRegistry.create(input.dirPath)
    if (!reusedExistingWorkspace) {
      try {
        await workspace.setTitle(`[${input.panelName}] ${input.requirementTitle}`)
      } catch (error: unknown) {
        warnings.push(`Failed to set workspace title: ${String(error)}`)
      }
    } else {
      warnings.push(
        `Directory "${input.dirPath}" already had an existing DSH workspace ("${workspace.title}"); reused it without overwriting its title.`,
      )
    }

    const syncWarnings = await this.syncRequirementResources(workspace.id, input.dirPath, input.mountedPaths)
    warnings.push(...syncWarnings)

    return {
      workspaceId: workspace.id,
      reusedExistingWorkspace,
      warnings,
    }
  }

  /**
   * Synchronize DSH 0.4 `Environment.resources` keeping `resources[0]` pinned to `dirPath`.
   * Deduplicates via `realpath` and filters non-existent newly added directories so
   * `setResources` never fails atomically due to one missing sub-project.
   */
  async syncRequirementResources(
    workspaceId: string,
    dirPath: string,
    mountedPaths: readonly string[],
  ): Promise<string[]> {
    const warnings: string[] = []
    const ws = this.workspaceRegistry.get(workspaceId)
    if (ws === undefined) {
      warnings.push(`Workspace "${workspaceId}" no longer exists in host registry.`)
      return warnings
    }

    const currentEnv = this.workspaceRegistry.environments.get(ws.defaultEnvironmentId)
    const existingByKey = new Map<string, string>()
    for (const r of currentEnv?.resources ?? []) {
      existingByKey.set(pathCompareKey(r.path), r.path)
    }

    const seenKeys = new Set<string>()
    const nextResources: DshDirectoryResource[] = []

    const addResource = async (candidate: string, requiredMain: boolean): Promise<void> => {
      const normalized = normalizePath(candidate)
      if (normalized === '') return
      if (requiredMain) {
        await mkdir(normalized, { recursive: true })
      }
      const real = await tryRealpath(normalized)
      const realKey = pathCompareKey(real)
      const rawKey = pathCompareKey(normalized)
      if (seenKeys.has(realKey) || seenKeys.has(rawKey)) return

      const storedPath = existingByKey.get(realKey) ?? existingByKey.get(rawKey)
      const alreadyStored = storedPath !== undefined
      if (!requiredMain && !alreadyStored) {
        const exists = await isExistingDirectory(real)
        if (!exists) {
          warnings.push(`Skipped attaching missing directory "${candidate}" to workspace resources.`)
          return
        }
      }

      seenKeys.add(realKey)
      seenKeys.add(rawKey)
      nextResources.push({ kind: 'dir', path: storedPath ?? normalizePath(real) })
    }

    await addResource(dirPath, true)
    for (const mounted of mountedPaths) {
      await addResource(mounted, false)
    }

    if (nextResources.length === 0) {
      return warnings
    }

    await this.workspaceRegistry.environments.setResources(ws.defaultEnvironmentId, nextResources)
    return warnings
  }

  /**
   * Lazily create or reuse the single-directory workspace for a panel's discussion area.
   */
  async ensurePanelDiscussionWorkspace(panel: ProductPanel): Promise<{ workspaceId: string; created: boolean }> {
    if (panel.discussionWorkspaceId !== undefined) {
      const existing = this.workspaceRegistry.get(panel.discussionWorkspaceId)
      if (existing !== undefined) {
        return { workspaceId: existing.id, created: false }
      }
    }

    await mkdir(panel.panelRoot, { recursive: true })
    let hadExisting = false
    if (typeof this.workspaceRegistry.findByMainDirectory === 'function') {
      try {
        hadExisting = (await this.workspaceRegistry.findByMainDirectory(panel.panelRoot)).length > 0
      } catch {
        hadExisting = false
      }
    }

    const ws = await this.workspaceRegistry.create(panel.panelRoot)
    if (!hadExisting) {
      try {
        await ws.setTitle(`[${panel.name}] 面板讨论`)
      } catch {
        // Best-effort workspace title.
      }
    }
    return { workspaceId: ws.id, created: !hadExisting }
  }

  /**
   * Resolve the DSH workspace for a requirement's project-focus session.
   *
   * A DSH environment belongs to a workspace, and every session attached to or
   * created inside that workspace follows the workspace's default environment.
   * Creating a focus session in the requirement workspace would therefore hand
   * it every attached project; instead anchor it in the project's own
   * workspace (reusing an existing one unchanged, never adding other
   * requirement directories to a shared project workspace).
   */
  async ensureProjectFocusWorkspace(input: {
    panelName: string
    projectName: string
    path: string
  }): Promise<{ workspaceId: string; created: boolean; warnings: string[] }> {
    const warnings: string[] = []
    await mkdir(input.path, { recursive: true })
    let hadExisting = false
    if (typeof this.workspaceRegistry.findByMainDirectory === 'function') {
      try {
        hadExisting = (await this.workspaceRegistry.findByMainDirectory(input.path)).length > 0
      } catch {
        hadExisting = false
      }
    }

    const ws = await this.workspaceRegistry.create(input.path)
    if (!hadExisting) {
      try {
        await ws.setTitle(`[${input.panelName}] ${input.projectName}`)
      } catch (error: unknown) {
        warnings.push(`Failed to set project workspace title: ${String(error)}`)
      }
    }
    return { workspaceId: ws.id, created: !hadExisting, warnings }
  }

  /**
   * Whether the session's latest title was explicitly pinned by a user rename.
   * DSH never auto-updates such titles, so reusing them would keep a stale fixed name.
   */
  async isSessionTitlePinned(sessionId: string): Promise<boolean> {
    const query = this.services.getSessionQuery?.()
    if (typeof query?.readTitleSnapshot === 'function') {
      try {
        const observation = await query.readTitleSnapshot(sessionId)
        return observation.title?.source?.kind === 'user'
      } catch {
        // Fall back to the live title service below.
      }
    }
    const live = this.services.getSessions?.()?.get(sessionId)
      ?? this.services.getAgents?.()?.get(sessionId)?.session
    return live !== undefined && this.services.getSessionTitle?.()?.get?.(live)?.source?.kind === 'user'
  }

  /**
   * Create a new session inside a target workspace using `sessionController.create({ workspaceId })`
   * (never passing both `workspaceId` and `cwd`), with optional best-effort title assignment.
   */
  async createSessionInWorkspace(workspaceId: string, title?: string): Promise<{ sessionId: string; cwd?: string }> {
    const ws = this.workspaceRegistry.get(workspaceId)
    if (ws === undefined) {
      throw new Error(`Target workspace "${workspaceId}" does not exist in DSH host`)
    }
    const mainDir = this.workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId)
    const controller = this.services.getSessionController?.()

    let sessionId: string
    if (controller !== undefined) {
      const created = await controller.create({ workspaceId })
      sessionId = created.sessionId
    } else {
      const agents = this.services.getAgents?.()
      if (agents?.create === undefined) {
        throw new Error('Neither sessionController nor agents.create is available on host')
      }
      const handle = await agents.create({ meta: { cwd: mainDir } })
      sessionId = handle.id
      await ws.attachSession(sessionId)
    }

    this.applySessionTitle(sessionId, title)

    return { sessionId, cwd: mainDir }
  }

  /**
   * Create a session whose starting directory is `startDir` and then account it
   * to `workspaceId` so it follows that workspace's environment.
   *
   * DSH forbids passing both `workspaceId` and `cwd`, and a session created by
   * `workspaceId` always starts at the workspace main directory. Attaching a
   * session created with an explicit `cwd` keeps the requirement artifact
   * directory as its main folder while the workspace environment contributes
   * only that workspace's directories as DSH "other directories".
   */
  async createSessionAttachedToWorkspace(
    workspaceId: string,
    startDir: string,
    title?: string,
  ): Promise<{ sessionId: string; cwd: string }> {
    const ws = this.workspaceRegistry.get(workspaceId)
    if (ws === undefined) {
      throw new Error(`Target workspace "${workspaceId}" does not exist in DSH host`)
    }
    const controller = this.services.getSessionController?.()

    let sessionId: string
    if (controller !== undefined) {
      const created = await controller.create({ cwd: startDir })
      sessionId = created.sessionId
    } else {
      const agents = this.services.getAgents?.()
      if (agents?.create === undefined) {
        throw new Error('Neither sessionController nor agents.create is available on host')
      }
      const handle = await agents.create({ meta: { cwd: startDir } })
      sessionId = handle.id
    }

    try {
      await ws.attachSession(sessionId)
    } catch (error: unknown) {
      throw new Error(`Session "${sessionId}" was created but could not attach to workspace "${workspaceId}": ${String(error)}`)
    }

    this.applySessionTitle(sessionId, title)
    return { sessionId, cwd: startDir }
  }

  /** Best-effort explicit title assignment; caller opt-in only so DSH auto-titles stay effective. */
  private applySessionTitle(sessionId: string, title?: string): void {
    if (title === undefined || title.trim() === '') return
    const liveSession = this.services.getSessions?.()?.get(sessionId)
      ?? this.services.getAgents?.()?.get(sessionId)?.session
    const titleService = this.services.getSessionTitle?.()
    if (liveSession !== undefined && titleService !== undefined) {
      try {
        titleService.rename(liveSession, title.trim())
      } catch (error: unknown) {
        this.services.onWarning?.(`Best-effort session rename failed for ${sessionId}: ${String(error)}`)
      }
    }
  }

  /**
   * Batch archive requirement sessions safely:
   * - Skips sessions already archived.
   * - Captures `WorkspaceActiveSessionError` without aborting idle sessions.
   * - Records previously pinned session IDs so undo can restore pin state too.
   */
  async archiveSessions(
    sessionIds: readonly string[],
    options: { stopActivity?: boolean } = {},
  ): Promise<ArchiveSessionsResult & { pinnedSessionIds: string[] }> {
    const alreadyArchived = new Set(this.workspaceRegistry.archivedSessionIds)
    const pinnedSet = new Set(this.workspaceRegistry.pinnedSessionIds ?? [])

    const archivedIds: string[] = []
    const pinnedSessionIds: string[] = []
    const skippedActive: Array<{ sessionId: string; reasons: string[] }> = []
    const errors: Array<{ sessionId: string; message: string }> = []

    for (const sessionId of sessionIds) {
      if (alreadyArchived.has(sessionId)) continue
      const wasPinned = pinnedSet.has(sessionId)
      try {
        await this.workspaceRegistry.archiveSession(
          sessionId,
          options.stopActivity === true ? { stopActivity: true } : undefined,
        )
        archivedIds.push(sessionId)
        if (wasPinned) pinnedSessionIds.push(sessionId)
      } catch (error: unknown) {
        if (isActiveSessionError(error)) {
          const reasons = Array.isArray(error.activity)
            ? error.activity.map(item => String((item as { kind?: unknown })?.kind ?? 'active'))
            : ['active']
          skippedActive.push({ sessionId, reasons })
        } else {
          errors.push({
            sessionId,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }

    return { archivedIds, pinnedSessionIds, skippedActive, errors }
  }

  /**
   * Undo one archived batch: unarchive sessions and best-effort restore original pins.
   */
  async unarchiveSessions(
    batchId: string,
    sessionIds: readonly string[],
    pinnedSessionIds: readonly string[] = [],
  ): Promise<UnarchiveSessionsResult> {
    const restoredIds: string[] = []
    const restoredPinnedIds: string[] = []
    const pinnedSet = new Set(pinnedSessionIds)

    for (const sessionId of sessionIds) {
      await this.workspaceRegistry.unarchiveSession(sessionId)
      restoredIds.push(sessionId)
      if (pinnedSet.has(sessionId) && typeof this.workspaceRegistry.pinSession === 'function') {
        try {
          await this.workspaceRegistry.pinSession(sessionId)
          restoredPinnedIds.push(sessionId)
        } catch {
          // Best-effort pin restoration.
        }
      }
    }

    return { batchId, restoredIds, restoredPinnedIds }
  }

  /**
   * Inspect workspace existence and directory availability via `environments.unavailable`.
   */
  async inspectWorkspaceHealth(
    workspaceId: string,
    expectedPaths: readonly string[],
  ): Promise<RequirementWorkspaceHealth> {
    const ws = this.workspaceRegistry.get(workspaceId)
    if (ws === undefined) {
      return { workspaceExists: false, unavailablePaths: [] }
    }

    const env = this.workspaceRegistry.environments.get(ws.defaultEnvironmentId)
    const resources: DshDirectoryResource[] = env !== undefined
      ? [...env.resources]
      : expectedPaths.map(path => ({ kind: 'dir' as const, path }))

    // Also include expected paths not yet stored so missing sub-projects surface in UI.
    const resourceKeys = new Set(resources.map(r => pathCompareKey(r.path)))
    for (const expected of expectedPaths) {
      if (!resourceKeys.has(pathCompareKey(expected))) {
        resources.push({ kind: 'dir', path: expected })
        resourceKeys.add(pathCompareKey(expected))
      }
    }

    try {
      const missing = await this.workspaceRegistry.environments.unavailable(resources)
      return {
        workspaceExists: true,
        unavailablePaths: missing.map(item => normalizePath(item.path)),
      }
    } catch {
      return { workspaceExists: true, unavailablePaths: [] }
    }
  }

  listHostDirectories(): HostDirectoryItem[] {
    const items: HostDirectoryItem[] = []
    const seen = new Set<string>()
    for (const ws of this.workspaceRegistry.list()) {
      let path: string
      try {
        path = normalizePath(this.workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId))
      } catch {
        continue
      }
      const key = pathCompareKey(path)
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ workspaceId: ws.id, title: ws.title, path })
    }
    return items
  }

  resolveWorkspaceIdForSession(sessionId: string): string | undefined {
    return this.workspaceRegistry.resolveBySession(sessionId)?.id
  }

  getSessionCwd(sessionId: string): string | undefined {
    const live = this.services.getSessions?.()?.get(sessionId)
      ?? this.services.getAgents?.()?.get(sessionId)?.session
    if (live !== undefined) {
      const dynamicCwd = this.services.getWorkingDirectory?.()?.get(live)
      if (dynamicCwd !== undefined && dynamicCwd.trim() !== '') return normalizePath(dynamicCwd)
      if (live.header?.cwd !== undefined) return normalizePath(live.header.cwd)
    }
    const ws = this.workspaceRegistry.resolveBySession(sessionId)
    if (ws !== undefined) {
      try {
        return normalizePath(this.workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId))
      } catch {
        return undefined
      }
    }
    return undefined
  }

  /**
   * Collect live & projected session metadata for managed sessions and discover unbound host sessions.
   */
  async collectSessionRuntime(managedSessionIds: ReadonlySet<string>): Promise<{
    sessionRuntime: Record<string, SessionRuntimeInfo>
    unboundSessions: SessionRuntimeInfo[]
  }> {
    const archivedSet = new Set(this.workspaceRegistry.archivedSessionIds)
    const pinnedSet = new Set(this.workspaceRegistry.pinnedSessionIds ?? [])
    const projections = this.services.getSessionProjections?.()
    const sessionStore = this.services.getSessions?.()
    const agents = this.services.getAgents?.()
    const sessionQuery = this.services.getSessionQuery?.()
    const titleService = this.services.getSessionTitle?.()

    const headersById = new Map<string, DshSessionHeaderLike>()
    if (sessionQuery?.listSessions !== undefined) {
      try {
        const listed = await sessionQuery.listSessions()
        for (const row of listed) {
          const header = 'header' in row && row.header !== undefined ? row.header : (row as DshSessionHeaderLike)
          if (typeof header?.id === 'string' && header.id !== '') {
            headersById.set(header.id, header)
          }
        }
      } catch {
        // Ignore query backend failure and fall back to live sessions & workspace headers.
      }
    }

    for (const ws of this.workspaceRegistry.list()) {
      if (typeof ws.getSessionHeaders === 'function') {
        try {
          for (const header of ws.getSessionHeaders()) {
            if (typeof header?.id === 'string' && !headersById.has(header.id)) {
              headersById.set(header.id, header)
            }
          }
        } catch {
          // Best-effort workspace header index read.
        }
      }
    }

    const allCandidateIds = new Set<string>([...managedSessionIds, ...headersById.keys()])
    for (const ws of this.workspaceRegistry.list()) {
      for (const sid of ws.sessionIds) allCandidateIds.add(sid)
    }

    const sessionRuntime: Record<string, SessionRuntimeInfo> = {}
    const unboundSessions: SessionRuntimeInfo[] = []
    const PROJECTION_KEYS = ['title', 'subagent', 'sessionListMetadata'] as const

    for (const sessionId of allCandidateIds) {
      const liveSession = sessionStore?.get(sessionId) ?? agents?.get(sessionId)?.session
      const header = liveSession?.header ?? headersById.get(sessionId)
      const existsInHost = liveSession !== undefined || header !== undefined || this.workspaceRegistry.resolveBySession(sessionId) !== undefined

      let projValues: DshSessionProjectionValues | undefined
      if (liveSession !== undefined && projections?.getProjections !== undefined) {
        try {
          projValues = projections.getProjections(liveSession, PROJECTION_KEYS)?.values
        } catch {
          projValues = undefined
        }
      } else if (header !== undefined && projections?.getProjectionsFromCache !== undefined) {
        try {
          projValues = projections.getProjectionsFromCache(header, PROJECTION_KEYS, { acceptLowerFormatVersion: true })?.values
        } catch {
          projValues = undefined
        }
      }

      // Skip delegated subagent sessions from unbound picker list.
      const isSubagent = projValues?.subagent != null || header?.parentSession !== undefined

      const titleFromService = liveSession !== undefined ? titleService?.get?.(liveSession)?.title : undefined
      const title = titleFromService
        ?? extractTitleFromProjection(projValues)
        ?? sessionId
      const cwd = liveSession !== undefined
        ? (this.services.getWorkingDirectory?.()?.get(liveSession) ?? liveSession.header?.cwd)
        : header?.cwd
      const workspaceId = this.workspaceRegistry.resolveBySession(sessionId)?.id
      const updatedAt = toTimestamp(projValues?.sessionListMetadata?.lastPromptAt)
        ?? toTimestamp(liveSession !== undefined ? sessionQuery?.getListMetadata?.(liveSession)?.lastPromptAt : undefined)
        ?? toTimestamp(header?.createdAt)
      const active = agents?.get(sessionId)?.running === true
      const listBlank = liveSession !== undefined
        ? sessionQuery?.getListMetadata?.(liveSession)?.blank
        : undefined
      const projectionBlank = projValues?.sessionListMetadata?.blank
      const blank = typeof listBlank === 'boolean'
        ? listBlank
        : (typeof projectionBlank === 'boolean' ? projectionBlank : undefined)

      const info: SessionRuntimeInfo = {
        sessionId,
        title,
        ...(cwd !== undefined ? { cwd: normalizePath(cwd) } : {}),
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        archived: archivedSet.has(sessionId),
        pinned: pinnedSet.has(sessionId),
        active,
        ...(blank === undefined ? {} : { blank }),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        existsInHost,
      }

      if (managedSessionIds.has(sessionId)) {
        sessionRuntime[sessionId] = info
      } else if (!isSubagent && existsInHost) {
        unboundSessions.push(info)
      }
    }

    unboundSessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    return { sessionRuntime, unboundSessions }
  }
}

function isActiveSessionError(error: unknown): error is Error & { activity?: readonly unknown[] } {
  return error instanceof Error && error.name === 'WorkspaceActiveSessionError'
}
