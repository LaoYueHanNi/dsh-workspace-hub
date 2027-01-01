import { randomUUID } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import type {
  ArchiveSessionsResult,
  HostDirectoryItem,
  HubWarning,
  ProductPanel,
  Requirement,
  RequirementHealthReport,
  SessionRuntimeInfo,
  UnarchiveSessionsResult,
} from '../shared/types.ts'
import { normalizePath, pathCompareKey } from '../shared/naming.ts'
import type {
  DshAdapterLike,
  DshAgentRegistryLike,
  DshDirectoryResource,
  DshHostContextLike,
  DshSessionControllerLike,
  DshSessionHeaderLike,
  DshSessionProjectionValues,
  DshSessionProjectionsLike,
  DshSessionQueryLike,
  DshSessionStoreLike,
  DshSessionTitleLike,
  DshWorkingDirectoryLike,
  DshWorkspaceChangesLike,
  DshWorkspaceChangesSummaryLike,
  DshWorkspaceLike,
  DshWorkspaceRegistryLike,
  EnsureWorkspaceResult,
} from './contracts.ts'
import { HubDomainError } from './errors.ts'

export type {
  DshAdapterLike,
  DshAgentRegistryLike,
  DshDirectoryResource,
  DshHostContextLike,
  DshSessionControllerLike,
  DshSessionHeaderLike,
  DshSessionProjectionValues,
  DshSessionProjectionsLike,
  DshSessionQueryLike,
  DshSessionStoreLike,
  DshSessionTitleLike,
  DshWorkingDirectoryLike,
  DshWorkspaceChangesLike,
  DshWorkspaceChangesSummaryLike,
  DshWorkspaceLike,
  DshWorkspaceRegistryLike,
  EnsureWorkspaceResult,
} from './contracts.ts'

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

function isActiveSessionError(error: unknown): error is Error & { activity?: readonly unknown[] } {
  return error instanceof Error && error.name === 'WorkspaceActiveSessionError'
}

/**
 * Single host adapter encapsulating all DSH 0.4 Workspace, Environment, Session,
 * Projection, Prompt Dispatch, and WorkspaceChanges calls.
 */
export class DshAdapter implements DshAdapterLike {
  private readonly latestWorkspaceChanges = new Map<string, { seq: number; turn: number }>()

  constructor(private readonly ctx: DshHostContextLike) {}

  get workspaceRegistry(): DshWorkspaceRegistryLike {
    return this.ctx.workspaceRegistry
  }

  private getSessionController(): DshSessionControllerLike | undefined {
    return this.ctx.get('sessionController') as DshSessionControllerLike | undefined
  }

  private getAgents(): DshAgentRegistryLike | undefined {
    return this.ctx.get('agents') as DshAgentRegistryLike | undefined
  }

  private getSessions(): DshSessionStoreLike | undefined {
    return this.ctx.get('sessions') as DshSessionStoreLike | undefined
  }

  private getSessionTitle(): DshSessionTitleLike | undefined {
    return this.ctx.get('sessionTitle') as DshSessionTitleLike | undefined
  }

  private getSessionProjections(): DshSessionProjectionsLike | undefined {
    return this.ctx.get('sessionProjections') as DshSessionProjectionsLike | undefined
  }

  private getSessionQuery(): DshSessionQueryLike | undefined {
    return this.ctx.get('sessionQuery') as DshSessionQueryLike | undefined
  }

  private getWorkingDirectory(): DshWorkingDirectoryLike | undefined {
    return this.ctx.get('workingDirectory') as DshWorkingDirectoryLike | undefined
  }

  private getWorkspaceChanges(): DshWorkspaceChangesLike | undefined {
    return this.ctx.get('workspaceChanges') as DshWorkspaceChangesLike | undefined
  }

  private warn(message: string): void {
    this.ctx.logger?.warn?.(`[workspace-hub] ${message}`)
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
    const warnings: HubWarning[] = []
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
        warnings.push({
          code: 'workspace-title-failed',
          params: { title: `[${input.panelName}] ${input.requirementTitle}` },
          message: `Failed to set workspace title: ${String(error)}`,
        })
      }
    } else {
      warnings.push({
        code: 'workspace-reused-existing',
        params: { dirPath: input.dirPath, title: workspace.title },
        message: `Directory "${input.dirPath}" already had an existing DSH workspace ("${workspace.title}"); reused it without overwriting its title.`,
      })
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
  ): Promise<HubWarning[]> {
    const warnings: HubWarning[] = []
    const ws = this.workspaceRegistry.get(workspaceId)
    if (ws === undefined) {
      warnings.push({
        code: 'workspace-missing',
        params: { workspaceId },
        message: `Workspace "${workspaceId}" no longer exists in host registry.`,
      })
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
          warnings.push({
            code: 'workspace-resource-missing',
            params: { path: candidate },
            message: `Skipped attaching missing directory "${candidate}" to workspace resources.`,
          })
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
   * Reuses an existing workspace for `path` unchanged without overwriting its title.
   */
  async ensureProjectFocusWorkspace(input: {
    panelName: string
    projectName: string
    path: string
  }): Promise<{ workspaceId: string; created: boolean; warnings: HubWarning[] }> {
    const warnings: HubWarning[] = []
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
        warnings.push({
          code: 'workspace-title-failed',
          params: { title: `[${input.panelName}] ${input.projectName}` },
          message: `Failed to set project workspace title: ${String(error)}`,
        })
      }
    }
    return { workspaceId: ws.id, created: !hadExisting, warnings }
  }

  /**
   * Safely unregister a DSH workspace entry when `workspaceRegistry.delete` is exposed.
   * Never touches disk directories or session logs.
   */
  async deleteWorkspace(workspaceId: string): Promise<boolean> {
    if (typeof this.workspaceRegistry.delete !== 'function') {
      return false
    }
    try {
      return Boolean(await this.workspaceRegistry.delete(workspaceId))
    } catch (error: unknown) {
      this.warn(`Failed to unregister workspace "${workspaceId}": ${String(error)}`)
      return false
    }
  }

  /**
   * Whether the session's latest title was explicitly pinned by a user rename.
   * DSH never auto-updates such titles, so reusing them would keep a stale fixed name.
   */
  async isSessionTitlePinned(sessionId: string): Promise<boolean> {
    const query = this.getSessionQuery()
    if (typeof query?.readTitleSnapshot === 'function') {
      try {
        const observation = await query.readTitleSnapshot(sessionId)
        return observation.title?.source?.kind === 'user'
      } catch {
        // Fall back to the live title service below.
      }
    }
    const live = this.getSessions()?.get(sessionId) ?? this.getAgents()?.get(sessionId)?.session
    return live !== undefined && this.getSessionTitle()?.get?.(live)?.source?.kind === 'user'
  }

  /**
   * Create a new session inside a target workspace using `sessionController.create({ workspaceId })`
   * (never passing both `workspaceId` and `cwd`), with optional explicit title assignment.
   */
  async createSessionInWorkspace(workspaceId: string, title?: string): Promise<{ sessionId: string; cwd?: string }> {
    const ws = this.workspaceRegistry.get(workspaceId)
    if (ws === undefined) {
      throw new HubDomainError('not-found', 404, `Target workspace "${workspaceId}" does not exist in DSH host`, {
        workspaceId,
      })
    }
    const mainDir = this.workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId)
    const controller = this.getSessionController()

    let sessionId: string
    if (controller !== undefined) {
      const created = await controller.create({ workspaceId })
      sessionId = created.sessionId
    } else {
      const agents = this.getAgents()
      if (agents?.create === undefined) {
        throw new HubDomainError('internal-error', 500, 'Neither sessionController nor agents.create is available on host')
      }
      const handle = await agents.create({ meta: { cwd: mainDir } })
      sessionId = handle.id
      await ws.attachSession(sessionId)
    }

    this.applySessionTitle(sessionId, title)

    return { sessionId, cwd: mainDir }
  }

  /**
   * Create a session whose starting directory is `startDir` and then attach it
   * to `workspaceId` so it follows that workspace's environment.
   */
  async createSessionAttachedToWorkspace(
    workspaceId: string,
    startDir: string,
    title?: string,
  ): Promise<{ sessionId: string; cwd: string }> {
    const ws = this.workspaceRegistry.get(workspaceId)
    if (ws === undefined) {
      throw new HubDomainError('not-found', 404, `Target workspace "${workspaceId}" does not exist in DSH host`, {
        workspaceId,
      })
    }
    const controller = this.getSessionController()

    let sessionId: string
    if (controller !== undefined) {
      const created = await controller.create({ cwd: startDir })
      sessionId = created.sessionId
    } else {
      const agents = this.getAgents()
      if (agents?.create === undefined) {
        throw new HubDomainError('internal-error', 500, 'Neither sessionController nor agents.create is available on host')
      }
      const handle = await agents.create({ meta: { cwd: startDir } })
      sessionId = handle.id
    }

    try {
      await ws.attachSession(sessionId)
    } catch (error: unknown) {
      throw new HubDomainError(
        'internal-error',
        500,
        `Session "${sessionId}" was created but could not attach to workspace "${workspaceId}": ${String(error)}`,
        { sessionId, workspaceId },
      )
    }

    this.applySessionTitle(sessionId, title)
    return { sessionId, cwd: startDir }
  }

  /** Best-effort explicit title assignment; caller opt-in only so DSH auto-titles stay effective. */
  private applySessionTitle(sessionId: string, title?: string): void {
    if (title === undefined || title.trim() === '') return
    const liveSession = this.getSessions()?.get(sessionId) ?? this.getAgents()?.get(sessionId)?.session
    const titleService = this.getSessionTitle()
    if (liveSession !== undefined && titleService !== undefined) {
      try {
        titleService.rename(liveSession, title.trim())
      } catch (error: unknown) {
        this.warn(`Best-effort session rename failed for ${sessionId}: ${String(error)}`)
      }
    }
  }

  isPromptDispatchAvailable(): boolean {
    return typeof this.getSessionController()?.prompt === 'function'
  }

  async promptSession(input: {
    sessionId: string
    text: string
    mode?: 'queue' | 'steer'
    signal?: AbortSignal
  }): Promise<{ accepted: true; admitted?: boolean }> {
    const controller = this.getSessionController()
    if (controller === undefined || typeof controller.prompt !== 'function') {
      throw new HubDomainError(
        'prompt-dispatch-unavailable',
        503,
        'Host sessionController.prompt is unavailable for task prompt dispatch',
        { sessionId: input.sessionId },
      )
    }

    return controller.prompt(
      {
        requestId: randomUUID(),
        sessionId: input.sessionId,
        mode: input.mode ?? 'queue',
        content: [{ type: 'text', text: input.text }],
      },
      input.signal ?? new AbortController().signal,
    )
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
   * On-demand single-requirement health check (directory accessibility, workspace presence,
   * and `environments.unavailable`). Never executed globally inside `state.get`.
   */
  async inspectRequirementHealth(req: Requirement): Promise<RequirementHealthReport> {
    const checkedAt = Date.now()
    const dirExists = await isExistingDirectory(req.dirPath)
    const ws = this.workspaceRegistry.get(req.workspaceId)
    if (ws === undefined) {
      return {
        requirementId: req.id,
        workspaceExists: false,
        dirExists,
        unavailablePaths: [],
        checkedAt,
      }
    }

    const expectedPaths = [req.dirPath, ...req.projects.map(p => p.mountedPath)]
    const env = this.workspaceRegistry.environments.get(ws.defaultEnvironmentId)
    const resources: DshDirectoryResource[] = env !== undefined
      ? [...env.resources]
      : expectedPaths.map(path => ({ kind: 'dir' as const, path }))

    const resourceKeys = new Set(resources.map(r => pathCompareKey(r.path)))
    for (const expected of expectedPaths) {
      const key = pathCompareKey(expected)
      if (!resourceKeys.has(key)) {
        resources.push({ kind: 'dir', path: expected })
        resourceKeys.add(key)
      }
    }

    let unavailablePaths: string[] = []
    try {
      const missing = await this.workspaceRegistry.environments.unavailable(resources)
      unavailablePaths = missing.map(item => normalizePath(item.path))
    } catch {
      unavailablePaths = []
    }

    return {
      requirementId: req.id,
      workspaceExists: true,
      dirExists,
      unavailablePaths,
      checkedAt,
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
    const live = this.getSessions()?.get(sessionId) ?? this.getAgents()?.get(sessionId)?.session
    if (live !== undefined) {
      const dynamicCwd = this.getWorkingDirectory()?.get(live)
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
    const projections = this.getSessionProjections()
    const sessionStore = this.getSessions()
    const agents = this.getAgents()
    const sessionQuery = this.getSessionQuery()
    const titleService = this.getSessionTitle()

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
      const existsInHost = liveSession !== undefined
        || header !== undefined
        || this.workspaceRegistry.resolveBySession(sessionId) !== undefined

      let projValues: DshSessionProjectionValues | undefined
      if (liveSession !== undefined && projections?.getProjections !== undefined) {
        try {
          projValues = projections.getProjections(liveSession, PROJECTION_KEYS)?.values
        } catch {
          projValues = undefined
        }
      } else if (header !== undefined && projections?.getProjectionsFromCache !== undefined) {
        try {
          projValues = projections.getProjectionsFromCache(header, PROJECTION_KEYS, {
            acceptLowerFormatVersion: true,
          })?.values
        } catch {
          projValues = undefined
        }
      }

      const isSubagent = projValues?.subagent != null || header?.parentSession !== undefined

      const titleFromService = liveSession !== undefined ? titleService?.get?.(liveSession)?.title : undefined
      const title = titleFromService
        ?? extractTitleFromProjection(projValues)
        ?? sessionId
      const cwd = liveSession !== undefined
        ? (this.getWorkingDirectory()?.get(liveSession) ?? liveSession.header?.cwd)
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

  isWorkspaceChangesAvailable(): boolean {
    return typeof this.getWorkspaceChanges()?.summary === 'function'
  }

  trackWorkspaceChangesEvent(sessionId: string, seq: number, turn: number): void {
    if (sessionId.trim() === '' || !Number.isFinite(seq) || !Number.isFinite(turn)) return
    const prev = this.latestWorkspaceChanges.get(sessionId)
    if (prev !== undefined && prev.seq > seq) return
    this.latestWorkspaceChanges.set(sessionId, { seq, turn })
  }

  getLatestWorkspaceChanges(sessionId: string): {
    turn: number
    seq: number
    summary: DshWorkspaceChangesSummaryLike
  } | undefined {
    const tracked = this.latestWorkspaceChanges.get(sessionId)
    if (tracked === undefined) return undefined
    const svc = this.getWorkspaceChanges()
    if (svc === undefined || typeof svc.summary !== 'function') return undefined
    try {
      const summary = svc.summary(sessionId, tracked.seq)
      if (summary === undefined) return undefined
      return {
        turn: Number.isFinite(summary.turn) ? summary.turn : tracked.turn,
        seq: tracked.seq,
        summary,
      }
    } catch {
      return undefined
    }
  }
}
