import { mkdir, stat } from 'node:fs/promises'
import type {
  ArchiveSessionsResult,
  ArtifactEntry,
  CreatePanelInput,
  CreateRequirementInput,
  HostDirectoryItem,
  HubStateSnapshot,
  ManagedSessionRecord,
  PlanDiagramEntry,
  ProductPanel,
  Requirement,
  RequirementPlanRef,
  RequirementProjectRef,
  RequirementWorkspaceHealth,
  UnarchiveSessionsResult,
  UpdatePanelInput,
  UpdateRequirementInput,
  WorktreeInspectItem,
} from '../types.ts'
import type { StoreManager } from '../store.ts'
import { syncPanelAgentsMd, syncRequirementAgentsMd } from './agents-md.ts'
import {
  createRequirementArtifact,
  discoverRequirementDiagrams,
  listRequirementArtifacts,
  readRequirementArtifact,
} from './artifacts.ts'
import type { DshAdapter } from './dsh-adapter.ts'
import type { WorktreeBridge } from './worktree-bridge.ts'
import {
  buildDefaultRequirementDirName,
  normalizePath,
  resolvePathWithinRoot,
  sanitizeDirSegment,
  slugifyBranchName,
} from '../utils/path.ts'

export interface HubControllerOptions {
  store: StoreManager
  dsh: DshAdapter
  worktree: WorktreeBridge
  isWindowsSandboxRestricted?: () => boolean
  onWarning?: (message: string) => void
  now?: () => Date
}

export class HubController {
  private readonly store: StoreManager
  private readonly dsh: DshAdapter
  private readonly worktree: WorktreeBridge
  private readonly isWindowsSandboxRestricted: () => boolean
  private readonly onWarning?: (message: string) => void
  private readonly now: () => Date

  constructor(options: HubControllerOptions) {
    this.store = options.store
    this.dsh = options.dsh
    this.worktree = options.worktree
    this.isWindowsSandboxRestricted = options.isWindowsSandboxRestricted ?? (() => false)
    if (options.onWarning !== undefined) this.onWarning = options.onWarning
    this.now = options.now ?? (() => new Date())
  }

  async getState(): Promise<HubStateSnapshot> {
    const snap = this.store.getSnapshot()
    const managedIds = new Set(Object.keys(snap.sessions))
    const { sessionRuntime, unboundSessions } = await this.dsh.collectSessionRuntime(managedIds)

    const requirementHealth: Record<string, RequirementWorkspaceHealth> = {}
    await Promise.all(snap.requirements.map(async (req) => {
      const expectedPaths = [req.dirPath, ...req.projects.map(p => p.mountedPath)]
      requirementHealth[req.id] = await this.dsh.inspectWorkspaceHealth(req.workspaceId, expectedPaths)
    }))

    return {
      ...snap,
      sessionRuntime,
      unboundSessions,
      requirementHealth,
      capabilities: {
        gitWorktreeAvailable: this.worktree.isAvailable(),
        windowsSandboxRestricted: this.isWindowsSandboxRestricted(),
      },
    }
  }

  async createPanel(input: CreatePanelInput): Promise<{ panel: ProductPanel; warnings: string[] }> {
    const warnings: string[] = []
    const rootDir = normalizePath(input.panelRoot)
    if (rootDir === '') throw new Error('panelRoot must not be empty')
    await mkdir(rootDir, { recursive: true })

    // Zero-intrusion invariant: creating a panel NEVER creates any DSH workspace.
    const panel = await this.store.createPanel({
      name: input.name,
      panelRoot: rootDir,
      ...(input.projects !== undefined ? { projects: input.projects } : {}),
      ...(input.namingRule !== undefined ? { namingRule: input.namingRule } : {}),
    })

    const agentsRes = await syncPanelAgentsMd(panel, this.store.getSnapshot().requirements, (w) => {
      warnings.push(w)
      this.onWarning?.(w)
    })
    if (agentsRes.status === 'skipped-malformed-markers') {
      warnings.push(agentsRes.warning)
    }

    return { panel, warnings }
  }

  async updatePanel(input: UpdatePanelInput): Promise<{ panel: ProductPanel; warnings: string[] }> {
    const warnings: string[] = []
    if (input.panelRoot !== undefined) {
      const nextRoot = normalizePath(input.panelRoot)
      if (nextRoot === '') throw new Error('panelRoot must not be empty')
      await mkdir(nextRoot, { recursive: true })
    }

    const panel = await this.store.updatePanel(input)
    if (input.name !== undefined || input.panelRoot !== undefined || input.projects !== undefined) {
      const agentsRes = await syncPanelAgentsMd(panel, this.store.getSnapshot().requirements, (w) => {
        warnings.push(w)
        this.onWarning?.(w)
      })
      if (agentsRes.status === 'skipped-malformed-markers') {
        warnings.push(agentsRes.warning)
      }
    }
    return { panel, warnings }
  }

  async deletePanel(panelId: string): Promise<{ deletedRequirementIds: string[]; unboundSessionIds: string[] }> {
    // Only deletes plugin metadata — NEVER removes disk directories, DSH workspaces, or worktrees.
    return this.store.deletePanel(panelId)
  }

  async createPanelDiscussionSession(panelId: string, title?: string): Promise<{
    sessionId: string
    workspaceId: string
    record: ManagedSessionRecord
  }> {
    const snap = this.store.getSnapshot()
    const panel = snap.panels.find(p => p.id === panelId)
    if (panel === undefined) throw new Error(`Panel "${panelId}" not found`)

    const ensured = await this.dsh.ensurePanelDiscussionWorkspace(panel)
    if (panel.discussionWorkspaceId !== ensured.workspaceId) {
      await this.store.updatePanel({
        panelId: panel.id,
        discussionWorkspaceId: ensured.workspaceId,
      })
    }

    // Mirror DSH's own New Session semantics: reuse an existing empty draft in
    // this workspace instead of minting another ghost session on every click.
    if (title === undefined || title.trim() === '') {
      const reusable = await this.findReusableBlankSession(
        ensured.workspaceId,
        record => record === undefined
          || (record.scope === 'panel-discussion' && record.panelId === panel.id),
      )
      if (reusable !== undefined) {
        const record = reusable.record ?? await this.store.bindSession({
          sessionId: reusable.sessionId,
          scope: 'panel-discussion',
          panelId: panel.id,
          role: 'discussion',
          source: 'hub-ui',
          workspaceId: ensured.workspaceId,
        })
        return { sessionId: reusable.sessionId, workspaceId: ensured.workspaceId, record }
      }
    }

    // Never pin a generated default title here: DSH records an explicit rename as a
    // user title, which stops its automatic session-title generation and leaves every
    // discussion session with the same repeated name. Leave the title to DSH unless
    // the caller explicitly supplies one.
    const created = await this.dsh.createSessionInWorkspace(ensured.workspaceId, title)
    const record = await this.store.bindSession({
      sessionId: created.sessionId,
      scope: 'panel-discussion',
      panelId: panel.id,
      role: 'discussion',
      source: 'hub-ui',
      workspaceId: ensured.workspaceId,
    })

    return {
      sessionId: created.sessionId,
      workspaceId: ensured.workspaceId,
      record,
    }
  }

  async createRequirement(input: CreateRequirementInput): Promise<{
    requirement: Requirement
    warnings: string[]
  }> {
    const warnings: string[] = []
    const snap = this.store.getSnapshot()
    const panel = snap.panels.find(p => p.id === input.panelId)
    if (panel === undefined) throw new Error(`Panel "${input.panelId}" not found`)

    const title = input.title.trim()
    if (title === '') throw new Error('Requirement title must not be empty')

    const projectById = new Map(panel.projects.map(p => [p.id, p]))
    const uniqueProjectIds = [...new Set(input.projectIds)]
    let projects: RequirementProjectRef[] = []
    for (const pid of uniqueProjectIds) {
      const reg = projectById.get(pid)
      if (reg === undefined) {
        throw new Error(`Project "${pid}" does not exist in panel "${panel.name}"`)
      }
      projects.push({
        projectId: reg.id,
        nameSnapshot: reg.name,
        repoPath: reg.path,
        mountedPath: reg.path,
      })
    }

    // Resolve requirement directory: existingDirPath > panelRoot/dirName > panelRoot/YYYY-MM-DD-<title>
    let dirPath: string
    if (input.existingDirPath !== undefined && input.existingDirPath.trim() !== '') {
      dirPath = normalizePath(input.existingDirPath)
    } else if (input.dirName !== undefined && input.dirName.trim() !== '') {
      const segment = sanitizeDirSegment(input.dirName, 'req')
      dirPath = normalizePath(resolvePathWithinRoot(panel.panelRoot, segment).absolutePath)
    } else {
      const defaultName = buildDefaultRequirementDirName(title, this.now())
      dirPath = normalizePath(resolvePathWithinRoot(panel.panelRoot, defaultName).absolutePath)
    }

    await mkdir(dirPath, { recursive: true })

    let worktreeMode: { enabled: boolean; defaultBranch?: string } = { enabled: false }
    if (input.enableWorktree === true) {
      if (this.worktree.isAvailable()) {
        const branchName = input.branchName?.trim() || slugifyBranchName(title)
        const enabled = await this.worktree.enableForProjects({
          projects,
          branchName,
          ...(input.baseBranches !== undefined ? { baseBranches: input.baseBranches } : {}),
        })
        projects = enabled.projects
        warnings.push(...enabled.warnings)
        worktreeMode = { enabled: true, defaultBranch: branchName }
      } else {
        warnings.push('dsh-git-worktree service is unavailable; requirement created with original repository paths.')
      }
    }

    const ensuredWs = await this.dsh.ensureRequirementWorkspace({
      panelName: panel.name,
      requirementTitle: title,
      dirPath,
      mountedPaths: projects.map(p => p.mountedPath),
    })
    warnings.push(...ensuredWs.warnings)

    const requirement = await this.store.createRequirement({
      panelId: panel.id,
      title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      dirPath,
      workspaceId: ensuredWs.workspaceId,
      projects,
      worktreeMode,
    })

    const nextSnap = this.store.getSnapshot()
    await syncPanelAgentsMd(panel, nextSnap.requirements, w => warnings.push(w))
    await syncRequirementAgentsMd(panel, requirement, w => warnings.push(w))

    return { requirement, warnings }
  }

  async updateRequirement(input: UpdateRequirementInput): Promise<{
    requirement: Requirement
    warnings: string[]
  }> {
    const warnings: string[] = []
    const snap = this.store.getSnapshot()
    const existing = snap.requirements.find(r => r.id === input.requirementId)
    if (existing === undefined) throw new Error(`Requirement "${input.requirementId}" not found`)
    const panel = snap.panels.find(p => p.id === existing.panelId)
    if (panel === undefined) throw new Error(`Panel "${existing.panelId}" not found`)

    let projects = [...existing.projects]
    let projectsChanged = false

    if (input.removeProjectIds !== undefined && input.removeProjectIds.length > 0) {
      const removeSet = new Set(input.removeProjectIds)
      const filtered = projects.filter(p => !removeSet.has(p.projectId))
      if (filtered.length !== projects.length) {
        projects = filtered
        projectsChanged = true
      }
    }

    if (input.addProjectIds !== undefined && input.addProjectIds.length > 0) {
      const projectById = new Map(panel.projects.map(p => [p.id, p]))
      const currentIds = new Set(projects.map(p => p.projectId))
      const added: RequirementProjectRef[] = []
      for (const pid of input.addProjectIds) {
        if (currentIds.has(pid)) continue
        const reg = projectById.get(pid)
        if (reg === undefined) {
          throw new Error(`Project "${pid}" does not exist in panel "${panel.name}"`)
        }
        added.push({
          projectId: reg.id,
          nameSnapshot: reg.name,
          repoPath: reg.path,
          mountedPath: reg.path,
        })
        currentIds.add(pid)
      }

      if (added.length > 0) {
        let finalizedAdded = added
        if (existing.worktreeMode.enabled && this.worktree.isAvailable()) {
          const branch = existing.worktreeMode.defaultBranch || slugifyBranchName(existing.title)
          const wtResult = await this.worktree.enableForProjects({
            projects: added,
            branchName: branch,
          })
          finalizedAdded = wtResult.projects
          warnings.push(...wtResult.warnings)
        }
        projects = [...projects, ...finalizedAdded]
        projectsChanged = true
      }
    }

    let validatedArtifacts: RequirementPlanRef[] | undefined
    if (input.planArtifacts !== undefined) {
      validatedArtifacts = []
      for (const ref of input.planArtifacts) {
        const resolved = resolvePathWithinRoot(existing.dirPath, ref.relativePath)
        let fileStat
        try {
          fileStat = await stat(resolved.absolutePath)
        } catch {
          throw new Error(`Plan artifact "${ref.relativePath}" does not exist inside "${existing.dirPath}"`)
        }
        if (!fileStat.isFile()) {
          throw new Error(`Plan artifact "${ref.relativePath}" is not a file`)
        }
        validatedArtifacts.push({
          relativePath: resolved.relativePath,
          kind: ref.kind,
          ...(ref.title !== undefined && ref.title.trim() !== '' ? { title: ref.title.trim() } : {}),
        })
      }
    }

    if (projectsChanged) {
      const syncWarnings = await this.dsh.syncRequirementResources(
        existing.workspaceId,
        existing.dirPath,
        projects.map(p => p.mountedPath),
      )
      warnings.push(...syncWarnings)
    }

    // Conservative lifecycle invariant: completing a requirement NEVER removes workspace, archives sessions, or removes worktrees.
    const requirement = await this.store.updateRequirement(existing.id, {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(projectsChanged ? { projects } : {}),
      ...(validatedArtifacts !== undefined ? { planArtifacts: validatedArtifacts } : {}),
    })

    const nextSnap = this.store.getSnapshot()
    await syncPanelAgentsMd(panel, nextSnap.requirements, w => warnings.push(w))
    await syncRequirementAgentsMd(panel, requirement, w => warnings.push(w))

    return { requirement, warnings }
  }

  /**
   * Self-healing: rebuild a missing DSH workspace for an existing requirement and persist the new workspaceId.
   */
  async rebuildRequirementWorkspace(requirementId: string): Promise<{
    requirement: Requirement
    warnings: string[]
  }> {
    const snap = this.store.getSnapshot()
    const existing = snap.requirements.find(r => r.id === requirementId)
    if (existing === undefined) throw new Error(`Requirement "${requirementId}" not found`)
    const panel = snap.panels.find(p => p.id === existing.panelId)
    if (panel === undefined) throw new Error(`Panel "${existing.panelId}" not found`)

    const ensured = await this.dsh.ensureRequirementWorkspace({
      panelName: panel.name,
      requirementTitle: existing.title,
      dirPath: existing.dirPath,
      mountedPaths: existing.projects.map(p => p.mountedPath),
    })

    const requirement = await this.store.updateRequirement(existing.id, {
      workspaceId: ensured.workspaceId,
    })
    return { requirement, warnings: ensured.warnings }
  }

  async createRequirementSession(input: {
    requirementId: string
    projectId?: string
    title?: string
  }): Promise<{
    sessionId: string
    workspaceId: string
    record: ManagedSessionRecord
  }> {
    const snap = this.store.getSnapshot()
    const req = snap.requirements.find(r => r.id === input.requirementId)
    if (req === undefined) throw new Error(`Requirement "${input.requirementId}" not found`)

    const explicitTitle = input.title?.trim()
    let role: 'coordinator' | 'project-focus' = 'coordinator'
    let focusProjectPath: string | undefined
    let focusProjectName: string | undefined
    if (input.projectId !== undefined) {
      const proj = req.projects.find(p => p.projectId === input.projectId)
      if (proj === undefined) {
        throw new Error(`Project "${input.projectId}" is not attached to requirement "${req.title}"`)
      }
      role = 'project-focus'
      focusProjectPath = proj.mountedPath
      focusProjectName = proj.nameSnapshot
    }

    // A project-focus session keeps the requirement artifact directory as its
    // main working directory and only attaches the clicked project via a
    // workspace whose environment contains that project directory alone.
    let targetWorkspaceId = req.workspaceId
    if (focusProjectPath !== undefined) {
      const panel = snap.panels.find(p => p.id === req.panelId)
      if (panel === undefined) throw new Error(`Panel "${req.panelId}" not found`)
      const ensured = await this.dsh.ensureProjectFocusWorkspace({
        panelName: panel.name,
        projectName: focusProjectName ?? input.projectId ?? 'project',
        path: focusProjectPath,
      })
      for (const warning of ensured.warnings) this.onWarning?.(warning)
      targetWorkspaceId = ensured.workspaceId
    }

    if (explicitTitle === undefined || explicitTitle === '') {
      const reusable = await this.findReusableBlankSession(
        targetWorkspaceId,
        record => (role === 'project-focus' ? record !== undefined : true)
          && (record === undefined
          || (record.scope === 'requirement'
            && record.requirementId === req.id
            && record.role === role
            && (record.projectId ?? undefined) === (input.projectId ?? undefined))),
      )
      if (reusable !== undefined) {
        const record = reusable.record ?? await this.store.bindSession({
          sessionId: reusable.sessionId,
          scope: 'requirement',
          panelId: req.panelId,
          requirementId: req.id,
          role,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          source: 'hub-ui',
          workspaceId: targetWorkspaceId,
        })
        return { sessionId: reusable.sessionId, workspaceId: targetWorkspaceId, record }
      }
    }

    // Same rule as panel discussions: only an explicitly supplied title is pinned;
    // otherwise DSH's automatic title generation owns the session title.
    const created = focusProjectPath !== undefined
      ? await this.dsh.createSessionAttachedToWorkspace(targetWorkspaceId, req.dirPath, explicitTitle)
      : await this.dsh.createSessionInWorkspace(targetWorkspaceId, explicitTitle)
    const record = await this.store.bindSession({
      sessionId: created.sessionId,
      scope: 'requirement',
      panelId: req.panelId,
      requirementId: req.id,
      role,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      source: 'hub-ui',
      workspaceId: targetWorkspaceId,
    })

    return {
      sessionId: created.sessionId,
      workspaceId: targetWorkspaceId,
      record,
    }
  }

  /**
   * Find an empty (no turn started) session attached to `workspaceId` that
   * `accept` allows. Blank sessions pinned with a user title are skipped so
   * legacy fixed titles are never reused as stale names.
   */
  private async findReusableBlankSession(
    workspaceId: string,
    accept: (record: ManagedSessionRecord | undefined) => boolean,
  ): Promise<{ sessionId: string; record?: ManagedSessionRecord } | undefined> {
    const snap = this.store.getSnapshot()
    const { sessionRuntime, unboundSessions } = await this.dsh.collectSessionRuntime(
      new Set(Object.keys(snap.sessions)),
    )
    const candidates = [...Object.values(sessionRuntime), ...unboundSessions]
      .filter(s => s.workspaceId === workspaceId && s.blank === true && !s.archived && s.existsInHost)
      .filter(s => accept(snap.sessions[s.sessionId]))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

    for (const candidate of candidates) {
      if (await this.dsh.isSessionTitlePinned(candidate.sessionId)) continue
      const record = snap.sessions[candidate.sessionId]
      return record === undefined
        ? { sessionId: candidate.sessionId }
        : { sessionId: candidate.sessionId, record }
    }
    return undefined
  }

  async bindOrUnbindSession(input: {
    sessionId: string
    action: 'bind' | 'unbind'
    requirementId?: string
    projectId?: string
  }): Promise<{
    action: 'bind' | 'unbind'
    record?: ManagedSessionRecord
    unbound?: boolean
  }> {
    if (input.action === 'unbind') {
      const unbound = await this.store.unbindSession(input.sessionId)
      return { action: 'unbind', unbound }
    }

    if (input.requirementId === undefined || input.requirementId.trim() === '') {
      throw new Error('requirementId is required when action is "bind"')
    }
    const snap = this.store.getSnapshot()
    const req = snap.requirements.find(r => r.id === input.requirementId)
    if (req === undefined) throw new Error(`Requirement "${input.requirementId}" not found`)

    if (input.projectId !== undefined && input.projectId !== '') {
      const valid = req.projects.some(p => p.projectId === input.projectId)
      if (!valid) {
        throw new Error(`Project "${input.projectId}" is not attached to requirement "${req.title}"`)
      }
    }

    const workspaceId = this.dsh.resolveWorkspaceIdForSession(input.sessionId)
    const record = await this.store.bindSession({
      sessionId: input.sessionId,
      scope: 'requirement',
      panelId: req.panelId,
      requirementId: req.id,
      role: input.projectId ? 'project-focus' : 'coordinator',
      ...(input.projectId ? { projectId: input.projectId } : {}),
      source: 'manual-bind',
      ...(workspaceId !== undefined ? { workspaceId } : {}),
    })

    return { action: 'bind', record }
  }

  async archiveRequirementSessions(
    requirementId: string,
    options: { stopActivity?: boolean } = {},
  ): Promise<ArchiveSessionsResult> {
    const snap = this.store.getSnapshot()
    const req = snap.requirements.find(r => r.id === requirementId)
    if (req === undefined) throw new Error(`Requirement "${requirementId}" not found`)

    const sessionIds = Object.values(snap.sessions)
      .filter(s => s.scope === 'requirement' && s.requirementId === requirementId)
      .map(s => s.sessionId)

    const result = await this.dsh.archiveSessions(sessionIds, options)
    let batch
    if (result.archivedIds.length > 0) {
      batch = await this.store.recordArchiveBatch({
        requirementId,
        sessionIds: result.archivedIds,
        ...(result.pinnedSessionIds.length > 0 ? { pinnedSessionIds: result.pinnedSessionIds } : {}),
      })
    }

    return {
      ...(batch !== undefined ? { batch } : {}),
      archivedIds: result.archivedIds,
      skippedActive: result.skippedActive,
      errors: result.errors,
    }
  }

  async unarchiveRequirementSessions(
    requirementId: string,
    batchId?: string,
  ): Promise<UnarchiveSessionsResult> {
    const snap = this.store.getSnapshot()
    const batch = batchId !== undefined
      ? snap.archiveBatches.find(b => b.id === batchId && b.requirementId === requirementId)
      : snap.archiveBatches.find(b => b.requirementId === requirementId && b.revertedAt === undefined)

    if (batch === undefined) {
      throw new Error('No restorable archive batch found for this requirement')
    }
    if (batch.revertedAt !== undefined) {
      return {
        batchId: batch.id,
        restoredIds: [],
        restoredPinnedIds: [],
      }
    }

    const res = await this.dsh.unarchiveSessions(
      batch.id,
      batch.sessionIds,
      batch.pinnedSessionIds ?? [],
    )
    await this.store.markArchiveBatchReverted(batch.id)
    return res
  }

  async inspectWorktrees(input: {
    mode: 'enable' | 'clean'
    requirementId?: string
    panelId?: string
    projectIds?: string[]
    branchName?: string
  }): Promise<WorktreeInspectItem[]> {
    const snap = this.store.getSnapshot()
    if (input.mode === 'clean') {
      if (input.requirementId === undefined) throw new Error('requirementId is required for clean inspection')
      const req = snap.requirements.find(r => r.id === input.requirementId)
      if (req === undefined) throw new Error(`Requirement "${input.requirementId}" not found`)
      return this.worktree.inspectForClean(req)
    }

    let panel: ProductPanel | undefined
    let projectIds: string[]
    let currentRequirementId: string | undefined

    if (input.requirementId !== undefined) {
      const req = snap.requirements.find(r => r.id === input.requirementId)
      if (req === undefined) throw new Error(`Requirement "${input.requirementId}" not found`)
      panel = snap.panels.find(p => p.id === req.panelId)
      projectIds = input.projectIds ?? req.projects.map(p => p.projectId)
      currentRequirementId = req.id
    } else if (input.panelId !== undefined) {
      panel = snap.panels.find(p => p.id === input.panelId)
      projectIds = input.projectIds ?? []
    } else {
      throw new Error('Either requirementId or panelId is required for enable inspection')
    }

    if (panel === undefined) throw new Error('Panel not found')
    return this.worktree.inspectForEnable({
      panel,
      projectIds,
      ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
      allRequirements: snap.requirements,
      ...(currentRequirementId !== undefined ? { currentRequirementId } : {}),
    })
  }

  async enableWorktreeMode(input: {
    requirementId: string
    branchName: string
    baseBranches?: Record<string, string>
  }): Promise<{ requirement: Requirement; warnings: string[] }> {
    const snap = this.store.getSnapshot()
    const req = snap.requirements.find(r => r.id === input.requirementId)
    if (req === undefined) throw new Error(`Requirement "${input.requirementId}" not found`)
    const panel = snap.panels.find(p => p.id === req.panelId)
    if (panel === undefined) throw new Error(`Panel "${req.panelId}" not found`)

    const enabled = await this.worktree.enableForProjects({
      projects: req.projects,
      branchName: input.branchName,
      ...(input.baseBranches !== undefined ? { baseBranches: input.baseBranches } : {}),
    })

    const syncWarnings = await this.dsh.syncRequirementResources(
      req.workspaceId,
      req.dirPath,
      enabled.projects.map(p => p.mountedPath),
    )
    const warnings = [...enabled.warnings, ...syncWarnings]

    const requirement = await this.store.updateRequirement(req.id, {
      projects: enabled.projects,
      worktreeMode: { enabled: true, defaultBranch: input.branchName.trim() },
    })

    await syncRequirementAgentsMd(panel, requirement, w => warnings.push(w))
    return { requirement, warnings }
  }

  async cleanWorktrees(input: {
    requirementId: string
    force?: boolean
  }): Promise<{ requirement: Requirement; removedPaths: string[]; warnings: string[] }> {
    const snap = this.store.getSnapshot()
    const req = snap.requirements.find(r => r.id === input.requirementId)
    if (req === undefined) throw new Error(`Requirement "${input.requirementId}" not found`)
    const panel = snap.panels.find(p => p.id === req.panelId)
    if (panel === undefined) throw new Error(`Panel "${req.panelId}" not found`)

    const cleaned = await this.worktree.cleanForRequirement(req, {
      ...(input.force !== undefined ? { force: input.force } : {}),
    })
    const syncWarnings = await this.dsh.syncRequirementResources(
      req.workspaceId,
      req.dirPath,
      cleaned.projects.map(p => p.mountedPath),
    )
    const warnings = [...cleaned.warnings, ...syncWarnings]

    const requirement = await this.store.updateRequirement(req.id, {
      projects: cleaned.projects,
      worktreeMode: { enabled: false },
    })

    await syncRequirementAgentsMd(panel, requirement, w => warnings.push(w))
    return { requirement, removedPaths: cleaned.removedPaths, warnings }
  }

  async listArtifactsAndDiagrams(requirementId: string): Promise<{
    artifacts: ArtifactEntry[]
    diagrams: PlanDiagramEntry[]
  }> {
    const req = this.store.getSnapshot().requirements.find(r => r.id === requirementId)
    if (req === undefined) throw new Error(`Requirement "${requirementId}" not found`)
    const artifacts = await listRequirementArtifacts(req)
    const diagrams = await discoverRequirementDiagrams(req, artifacts)
    return { artifacts, diagrams }
  }

  async readArtifact(requirementId: string, relativePath: string): Promise<{
    relativePath: string
    absolutePath: string
    content: string
    truncated: boolean
  }> {
    const req = this.store.getSnapshot().requirements.find(r => r.id === requirementId)
    if (req === undefined) throw new Error(`Requirement "${requirementId}" not found`)
    return readRequirementArtifact(req, relativePath)
  }

  async createArtifact(requirementId: string, relativePath: string, content?: string): Promise<ArtifactEntry> {
    const req = this.store.getSnapshot().requirements.find(r => r.id === requirementId)
    if (req === undefined) throw new Error(`Requirement "${requirementId}" not found`)
    return createRequirementArtifact(req, relativePath, content)
  }

  listHostDirectories(): HostDirectoryItem[] {
    return this.dsh.listHostDirectories()
  }
}
