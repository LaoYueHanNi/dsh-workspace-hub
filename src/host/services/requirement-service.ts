import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  ArchiveSessionsResult,
  CreateRequirementInput,
  CreateWorkTaskInput,
  HubRpcPayloadMap,
  HubRpcResultMap,
  HubWarning,
  ManagedSessionRecord,
  ProductPanel,
  Requirement,
  RequirementHealthReport,
  RequirementPlanRef,
  RequirementProjectRef,
  RequirementTaskSummary,
  UnarchiveSessionsResult,
  UpdateRequirementInput,
  WorkTask,
  WorkTaskView,
  WorktreeInspectItem,
} from '../../shared/types.ts'
import { computeTaskSummary, computeTaskViews, validateTaskDag } from '../../shared/dag.ts'
import {
  buildDefaultRequirementDirName,
  normalizePath,
  sanitizeDirSegment,
  slugifyBranchName,
} from '../../shared/naming.ts'
import {
  normalizeManagedSessionRole,
  resolveRequirementSessionRole,
} from '../../shared/session-tree.ts'
import {
  allowedTargets,
  canTransition,
  INITIAL_REQUIREMENT_STATUSES,
  isValidInitialRequirementStatus,
} from '../../shared/workflow.ts'
import type {
  AgentsMdSyncLike,
  DshAdapterLike,
  HubEventBusLike,
  RegistryStoreLike,
  RequirementServiceLike,
  TaskStoreLike,
  WorktreeBridgeLike,
} from '../contracts.ts'
import { HubDomainError } from '../errors.ts'
import { computeGitRepoCollisions, resolvePathWithinRoot } from '../path-utils.ts'

export interface RequirementServiceDeps {
  registry: RegistryStoreLike
  taskStore: TaskStoreLike
  dsh: DshAdapterLike
  worktree: WorktreeBridgeLike
  agentsMd: AgentsMdSyncLike
  eventBus: HubEventBusLike
}

function buildValidatedInitialTasks(
  initialTasks: readonly CreateWorkTaskInput[],
  validProjectIds: ReadonlySet<string>,
): WorkTask[] {
  const usedIds = new Set<string>()
  let seq = 1
  const allocateId = (): string => {
    while (usedIds.has(`T-${seq}`)) {
      seq += 1
    }
    const id = `T-${seq}`
    seq += 1
    return id
  }

  for (const item of initialTasks) {
    if (item.id !== undefined && item.id.trim() !== '') {
      usedIds.add(item.id.trim())
    }
  }

  const seenAssigned = new Set<string>()
  const draft: WorkTask[] = []

  for (const item of initialTasks) {
    const title = item.title.trim()
    if (title === '') {
      throw new HubDomainError('bad-request', 400, 'Initial task title must not be empty')
    }
    if (item.projectId !== undefined && !validProjectIds.has(item.projectId)) {
      throw new HubDomainError(
        'bad-request',
        400,
        `Initial task "${title}" references unknown project "${item.projectId}"`,
        { projectId: item.projectId },
      )
    }

    const explicitId = item.id?.trim()
    let taskId: string
    if (explicitId !== undefined && explicitId !== '') {
      if (seenAssigned.has(explicitId)) {
        throw new HubDomainError('bad-request', 400, `Duplicate initial task ID "${explicitId}"`, {
          taskId: explicitId,
        })
      }
      taskId = explicitId
    } else {
      taskId = allocateId()
      usedIds.add(taskId)
    }
    seenAssigned.add(taskId)

    draft.push({
      id: taskId,
      requirementId: '__pending__',
      revision: 1,
      title,
      ...(item.description !== undefined ? { description: item.description } : {}),
      status: item.status ?? 'pending',
      ...(item.priority !== undefined ? { priority: item.priority } : {}),
      ...(item.projectId !== undefined ? { projectId: item.projectId } : {}),
      blockedBy: item.blockedBy !== undefined ? [...new Set(item.blockedBy.map(s => s.trim()).filter(Boolean))] : [],
      writeScopes: item.writeScopes !== undefined ? item.writeScopes.map(s => s.trim()).filter(Boolean) : [],
      ...(item.acceptanceCriteria !== undefined
        ? {
            acceptanceCriteria: item.acceptanceCriteria.map(c => ({ text: c.text.trim(), done: Boolean(c.done) })),
          }
        : { acceptanceCriteria: [] }),
      ...(item.blockedReason !== undefined && item.blockedReason.trim() !== ''
        ? { blockedReason: item.blockedReason.trim() }
        : {}),
      sessionIds: [],
      createdAt: 0,
      updatedAt: 0,
    })
  }

  const dagCheck = validateTaskDag(draft)
  if (!dagCheck.ok) {
    if (dagCheck.reason === 'cycle' || dagCheck.reason === 'self-loop') {
      throw new HubDomainError('task-cycle-detected', 409, dagCheck.message, {
        taskId: dagCheck.taskId,
        ...(dagCheck.blockerId !== undefined ? { blockerId: dagCheck.blockerId } : {}),
        ...(dagCheck.cyclePath !== undefined ? { cyclePath: dagCheck.cyclePath } : {}),
      })
    }
    throw new HubDomainError('bad-request', 400, dagCheck.message, {
      reason: dagCheck.reason,
      taskId: dagCheck.taskId,
      ...(dagCheck.blockerId !== undefined ? { blockerId: dagCheck.blockerId } : {}),
    })
  }

  return draft
}

export class RequirementService implements RequirementServiceLike {
  constructor(private readonly deps: RequirementServiceDeps) {}

  private requireRequirement(requirementId: string): Requirement {
    const req = this.deps.registry.getSnapshot().requirements.find(r => r.id === requirementId)
    if (req === undefined) {
      throw new HubDomainError('not-found', 404, `Requirement "${requirementId}" not found`, {
        requirementId,
      })
    }
    return req
  }

  private requirePanel(panelId: string): ProductPanel {
    const panel = this.deps.registry.getSnapshot().panels.find(p => p.id === panelId)
    if (panel === undefined) {
      throw new HubDomainError('not-found', 404, `Panel "${panelId}" not found`, { panelId })
    }
    return panel
  }

  private async publishRequirementChanged(
    requirement: Requirement,
    taskSummary?: RequirementTaskSummary,
  ): Promise<void> {
    const summary = taskSummary ?? this.deps.taskStore.getCachedSummary(requirement.id)
    const repoCollisions = await computeGitRepoCollisions(this.deps.registry.getSnapshot().requirements)
    this.deps.eventBus.publish({
      kind: 'requirement.changed',
      requirement,
      taskSummary: summary,
      repoCollisions,
    })
  }

  async createRequirement(input: CreateRequirementInput): Promise<HubRpcResultMap['requirement.create']> {
    const warnings: HubWarning[] = []
    const panel = this.requirePanel(input.panelId)

    const title = input.title.trim()
    if (title === '') {
      throw new HubDomainError('bad-request', 400, 'Requirement title must not be empty', { field: 'title' })
    }

    const initialStatus = input.status ?? 'shaping'
    if (!isValidInitialRequirementStatus(initialStatus)) {
      throw new HubDomainError(
        'bad-request',
        400,
        `Initial requirement status "${initialStatus}" is not allowed. Allowed: ${INITIAL_REQUIREMENT_STATUSES.join(', ')}`,
        {
          field: 'status',
          status: initialStatus,
          allowed: [...INITIAL_REQUIREMENT_STATUSES],
        },
      )
    }

    const projectById = new Map(panel.projects.map(p => [p.id, p]))
    const uniqueProjectIds = [...new Set(input.projectIds ?? [])]
    let projects: RequirementProjectRef[] = []
    for (const pid of uniqueProjectIds) {
      const reg = projectById.get(pid)
      if (reg === undefined) {
        throw new HubDomainError(
          'bad-request',
          400,
          `Project "${pid}" does not exist in panel "${panel.name}"`,
          { field: 'projectIds', panelId: panel.id, projectId: pid },
        )
      }
      projects.push({
        projectId: reg.id,
        nameSnapshot: reg.name,
        repoPath: reg.path,
        mountedPath: reg.path,
      })
    }

    // Pre-validate initial tasks (DAG + projectId membership) before mutating filesystem or DSH workspaces.
    const validProjectIds = new Set(uniqueProjectIds)
    const validatedInitialTasks = input.initialTasks !== undefined && input.initialTasks.length > 0
      ? buildValidatedInitialTasks(input.initialTasks, validProjectIds)
      : []

    // Resolve requirement directory according to dirMode ('auto' | 'custom' | 'existing').
    let dirPath: string
    const dirMode = input.dirMode
    if (dirMode === 'existing' || (dirMode === undefined && input.existingDirPath !== undefined && input.existingDirPath.trim() !== '')) {
      const rawExisting = input.existingDirPath?.trim() ?? ''
      if (rawExisting === '') {
        throw new HubDomainError('bad-request', 400, 'existingDirPath is required when dirMode is "existing"', {
          field: 'existingDirPath',
        })
      }
      dirPath = normalizePath(rawExisting)
    } else if (dirMode === 'custom' || (dirMode === undefined && input.dirName !== undefined && input.dirName.trim() !== '')) {
      const rawName = input.dirName?.trim() ?? ''
      if (rawName === '') {
        throw new HubDomainError('bad-request', 400, 'dirName is required when dirMode is "custom"', {
          field: 'dirName',
        })
      }
      const segment = sanitizeDirSegment(rawName, 'req')
      dirPath = normalizePath(resolvePathWithinRoot(panel.panelRoot, segment).absolutePath)
    } else {
      const defaultName = buildDefaultRequirementDirName(title)
      dirPath = normalizePath(resolvePathWithinRoot(panel.panelRoot, defaultName).absolutePath)
    }

    await mkdir(dirPath, { recursive: true })

    let worktreeMode: { enabled: boolean; defaultBranch?: string } = { enabled: false }
    if (input.enableWorktree === true) {
      if (this.deps.worktree.isAvailable()) {
        const branchName = input.branchName?.trim() || slugifyBranchName(title)
        const enabled = await this.deps.worktree.enableForProjects({
          projects,
          branchName,
          ...(input.baseBranches !== undefined ? { baseBranches: input.baseBranches } : {}),
        })
        projects = enabled.projects
        warnings.push(...enabled.warnings)
        worktreeMode = { enabled: true, defaultBranch: branchName }
      } else {
        warnings.push({
          code: 'worktree-service-unavailable',
          message: 'dsh-git-worktree service is unavailable; requirement created with original repository paths.',
        })
      }
    }

    const ensuredWs = await this.deps.dsh.ensureRequirementWorkspace({
      panelName: panel.name,
      requirementTitle: title,
      dirPath,
      mountedPaths: projects.map(p => p.mountedPath),
    })
    warnings.push(...ensuredWs.warnings)

    const requirement = await this.deps.registry.createRequirement({
      panelId: panel.id,
      title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      status: initialStatus,
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      dirPath,
      workspaceId: ensuredWs.workspaceId,
      projects,
      worktreeMode,
    })

    await this.deps.taskStore.syncManifest(requirement)

    let taskViews: WorkTaskView[] = []
    let taskSummary: RequirementTaskSummary = computeTaskSummary([])
    if (validatedInitialTasks.length > 0) {
      const { tasks: persistedTasks } = await this.deps.taskStore.mutateTasks(requirement, (tasks, now) => {
        for (const draft of validatedInitialTasks) {
          tasks.push({
            ...draft,
            requirementId: requirement.id,
            createdAt: now,
            updatedAt: now,
          })
        }
      })
      taskViews = computeTaskViews(persistedTasks)
      taskSummary = computeTaskSummary(taskViews)
    }

    const agentsRes = await this.deps.agentsMd.syncRequirementAgentsMd(panel, requirement)
    if (agentsRes.status === 'skipped-malformed-markers') {
      warnings.push({
        code: 'agents-md-malformed-markers',
        params: { path: join(requirement.dirPath, 'AGENTS.md') },
        message: agentsRes.warning,
      })
    }

    await this.publishRequirementChanged(requirement, taskSummary)
    if (taskViews.length > 0) {
      this.deps.eventBus.publish({
        kind: 'tasks.changed',
        requirementId: requirement.id,
        tasks: taskViews,
        summary: taskSummary,
      })
    }

    return { requirement, tasks: taskViews, warnings }
  }

  async updateRequirement(input: UpdateRequirementInput): Promise<HubRpcResultMap['requirement.update']> {
    const warnings: HubWarning[] = []
    const existing = this.requireRequirement(input.requirementId)
    const panel = this.requirePanel(existing.panelId)

    if (input.status !== undefined && input.status !== existing.status) {
      if (!canTransition(existing.status, input.status)) {
        const allowed = allowedTargets(existing.status)
        throw new HubDomainError(
          'requirement-invalid-transition',
          409,
          `Cannot move from ${existing.status} to ${input.status}. Allowed: ${allowed.join(', ')}`,
          {
            requirementId: existing.id,
            from: existing.status,
            to: input.status,
            allowed: [...allowed],
          },
        )
      }
    }

    let trimmedTitle: string | undefined
    if (input.title !== undefined) {
      trimmedTitle = input.title.trim()
      if (trimmedTitle === '') {
        throw new HubDomainError('bad-request', 400, 'Requirement title must not be empty', { field: 'title' })
      }
    }

    let projects = [...existing.projects]
    let projectsChanged = false
    const removedProjects: RequirementProjectRef[] = []

    if (input.removeProjectIds !== undefined && input.removeProjectIds.length > 0) {
      const removeSet = new Set(input.removeProjectIds)
      const filtered: RequirementProjectRef[] = []
      for (const proj of projects) {
        if (removeSet.has(proj.projectId)) {
          removedProjects.push(proj)
        } else {
          filtered.push(proj)
        }
      }
      if (removedProjects.length > 0) {
        projects = filtered
        projectsChanged = true
        for (const removed of removedProjects) {
          if (removed.worktree?.createdByHub === true) {
            warnings.push({
              code: 'worktree-removed-project-leftover',
              params: { projectName: removed.nameSnapshot, worktreePath: removed.worktree.path },
              message: `Project "${removed.nameSnapshot}" still has a Hub-created worktree at "${removed.worktree.path}" that was not removed.`,
            })
          }
        }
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
          throw new HubDomainError(
            'bad-request',
            400,
            `Project "${pid}" does not exist in panel "${panel.name}"`,
            { field: 'addProjectIds', panelId: panel.id, projectId: pid },
          )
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
        if (existing.worktreeMode.enabled && this.deps.worktree.isAvailable()) {
          const branch = existing.worktreeMode.defaultBranch || slugifyBranchName(trimmedTitle ?? existing.title)
          const wtResult = await this.deps.worktree.enableForProjects({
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
          throw new HubDomainError(
            'bad-request',
            400,
            `Plan artifact "${ref.relativePath}" does not exist inside "${existing.dirPath}"`,
            { field: 'planArtifacts', relativePath: ref.relativePath },
          )
        }
        if (!fileStat.isFile()) {
          throw new HubDomainError('bad-request', 400, `Plan artifact "${ref.relativePath}" is not a file`, {
            field: 'planArtifacts',
            relativePath: ref.relativePath,
          })
        }
        validatedArtifacts.push({
          relativePath: resolved.relativePath,
          kind: ref.kind,
          ...(ref.title !== undefined && ref.title.trim() !== '' ? { title: ref.title.trim() } : {}),
        })
      }
    }

    if (projectsChanged) {
      const syncWarnings = await this.deps.dsh.syncRequirementResources(
        existing.workspaceId,
        existing.dirPath,
        projects.map(p => p.mountedPath),
      )
      warnings.push(...syncWarnings)
    }

    // Conservative lifecycle: completing/canceling NEVER deletes workspaces, archives sessions, or removes worktrees.
    const requirement = await this.deps.registry.updateRequirement(existing.id, {
      ...(trimmedTitle !== undefined ? { title: trimmedTitle } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      ...(projectsChanged ? { projects } : {}),
      ...(validatedArtifacts !== undefined ? { planArtifacts: validatedArtifacts } : {}),
    })

    // M-3: clean dangling projectId references on requirement sessions & tasks when projects are removed.
    if (removedProjects.length > 0) {
      const removedIds = new Set(removedProjects.map(p => p.projectId))
      const snap = this.deps.registry.getSnapshot()
      for (const session of Object.values(snap.sessions)) {
        if (
          session.scope === 'requirement'
          && session.requirementId === requirement.id
          && session.projectId !== undefined
          && removedIds.has(session.projectId)
        ) {
          const nextRole = session.role === 'project-focus'
            ? resolveRequirementSessionRole({ projectId: null, taskId: session.taskId, currentRole: session.role })
            : undefined
          const updatedSession = await this.deps.registry.updateSession(session.sessionId, {
            projectId: null,
            ...(nextRole !== undefined ? { role: nextRole } : {}),
          })
          if (updatedSession !== undefined) {
            this.deps.eventBus.publish({ kind: 'session.changed', record: updatedSession })
          }
        }
      }

      try {
        const { result: cleanedTasks, tasks: persistedTasks } = await this.deps.taskStore.mutateTasks(
          requirement,
          (list, now) => {
            let changed = false
            for (const task of list) {
              if (task.projectId !== undefined && removedIds.has(task.projectId)) {
                delete task.projectId
                task.revision += 1
                task.updatedAt = now
                changed = true
              }
            }
            return changed
          },
        )
        if (cleanedTasks) {
          const views = computeTaskViews(persistedTasks)
          const summary = computeTaskSummary(views)
          this.deps.eventBus.publish({
            kind: 'tasks.changed',
            requirementId: requirement.id,
            tasks: views,
            summary,
          })
        }
      } catch {
        // Do not block requirement metadata update if tasks directory is currently unavailable.
      }
    }

    try {
      await this.deps.taskStore.syncManifest(requirement)
    } catch (error: unknown) {
      warnings.push({
        code: 'manifest-sync-failed',
        params: { path: join(requirement.dirPath, '.workspace-hub', 'manifest.json') },
        message: `Failed to sync requirement manifest.json: ${String(error)}`,
      })
    }

    // Slim AGENTS.md invariant: rewrite <reqDir>/AGENTS.md on title, description, or project mount changes (never status-only).
    if (trimmedTitle !== undefined || input.description !== undefined || projectsChanged) {
      const agentsRes = await this.deps.agentsMd.syncRequirementAgentsMd(panel, requirement)
      if (agentsRes.status === 'skipped-malformed-markers') {
        warnings.push({
          code: 'agents-md-malformed-markers',
          params: { path: join(requirement.dirPath, 'AGENTS.md') },
          message: agentsRes.warning,
        })
      }
    }

    await this.publishRequirementChanged(requirement)
    return { requirement, warnings }
  }

  async deleteRequirement(requirementId: string): Promise<HubRpcResultMap['requirement.delete']> {
    this.requireRequirement(requirementId)

    // Conservative: only removes Hub metadata and caches, never touches disk, DSH workspaces, or worktrees.
    const result = await this.deps.registry.deleteRequirement(requirementId)
    this.deps.taskStore.evictCache(requirementId)

    const repoCollisions = await computeGitRepoCollisions(this.deps.registry.getSnapshot().requirements)
    this.deps.eventBus.publish({
      kind: 'requirement.deleted',
      requirementId,
      unboundSessionIds: result.unboundSessionIds,
      repoCollisions,
    })

    return result
  }

  async rebuildWorkspace(requirementId: string): Promise<HubRpcResultMap['requirement.rebuildWorkspace']> {
    const existing = this.requireRequirement(requirementId)
    const panel = this.requirePanel(existing.panelId)

    const ensured = await this.deps.dsh.ensureRequirementWorkspace({
      panelName: panel.name,
      requirementTitle: existing.title,
      dirPath: existing.dirPath,
      mountedPaths: existing.projects.map(p => p.mountedPath),
    })

    const requirement = await this.deps.registry.updateRequirement(existing.id, {
      workspaceId: ensured.workspaceId,
    })

    try {
      await this.deps.taskStore.syncManifest(requirement)
    } catch {
      // Best-effort manifest refresh.
    }

    await this.publishRequirementChanged(requirement)
    return { requirement, warnings: ensured.warnings }
  }

  async inspectHealth(requirementId: string): Promise<RequirementHealthReport> {
    const req = this.requireRequirement(requirementId)
    const report = await this.deps.dsh.inspectRequirementHealth(req)
    if (this.deps.taskStore.markDirectoryAvailability !== undefined) {
      const prevUnavailable = this.deps.taskStore.getCachedSummary(req.id).unavailable === true
      const nextSummary = await this.deps.taskStore.markDirectoryAvailability(req, report.dirExists)
      const nextUnavailable = nextSummary.unavailable === true
      if (prevUnavailable !== nextUnavailable) {
        await this.publishRequirementChanged(req, nextSummary)
      }
    }
    return report
  }

  async createSession(
    input: HubRpcPayloadMap['session.create'],
    options: { reuseBlankDraft?: boolean; publishTaskEvent?: boolean } = {},
  ): Promise<HubRpcResultMap['session.create']> {
    let req = this.requireRequirement(input.requirementId)

    // Validate optional taskId and infer projectId from the task when caller omitted projectId.
    let effectiveProjectId = input.projectId
    let matchedTask: WorkTask | undefined
    if (input.taskId !== undefined) {
      const tasks = await this.deps.taskStore.listTasks(req)
      matchedTask = tasks.find(t => t.id === input.taskId)
      if (matchedTask === undefined) {
        throw new HubDomainError(
          'not-found',
          404,
          `Task "${input.taskId}" not found in requirement "${req.id}"`,
          { requirementId: req.id, taskId: input.taskId },
        )
      }
      if (
        effectiveProjectId === undefined
        && matchedTask.projectId !== undefined
        && req.projects.some(p => p.projectId === matchedTask!.projectId)
      ) {
        effectiveProjectId = matchedTask.projectId
      }
    }

    const explicitTitle = input.title?.trim()
    const role = resolveRequirementSessionRole({
      projectId: effectiveProjectId,
      taskId: input.taskId,
    })
    let focusProject: RequirementProjectRef | undefined

    if (effectiveProjectId !== undefined) {
      const proj = req.projects.find(p => p.projectId === effectiveProjectId)
      if (proj === undefined) {
        throw new HubDomainError(
          'bad-request',
          400,
          `Project "${effectiveProjectId}" is not attached to requirement "${req.title}"`,
          { requirementId: req.id, projectId: effectiveProjectId },
        )
      }
      focusProject = proj
    }

    let targetWorkspaceId = req.workspaceId
    if (focusProject !== undefined) {
      const panel = this.requirePanel(req.panelId)
      const ensured = await this.deps.dsh.ensureProjectFocusWorkspace({
        panelName: panel.name,
        projectName: focusProject.nameSnapshot,
        path: focusProject.mountedPath,
      })
      targetWorkspaceId = ensured.workspaceId

      // Track lazily created focus workspaces anchored on requirement worktrees so cleanup can unregister them.
      if (focusProject.worktree !== undefined && ensured.created) {
        const currentManaged = req.managedFocusWorkspaceIds ?? []
        if (!currentManaged.includes(ensured.workspaceId)) {
          req = await this.deps.registry.updateRequirement(req.id, {
            managedFocusWorkspaceIds: [...currentManaged, ensured.workspaceId],
          })
          try {
            await this.deps.taskStore.syncManifest(req)
          } catch {
            // Best-effort manifest refresh.
          }
          await this.publishRequirementChanged(req)
        }
      }
    }

    if (options.reuseBlankDraft !== false && (explicitTitle === undefined || explicitTitle === '')) {
      // Only plain requirement coordinator sessions (no projectId, no taskId) may adopt an unbound workspace draft.
      // Project-focus and task sessions must only reuse a draft already bound to the exact same role/project/task,
      // and never reuse a session already claimed as the task's ownerSessionId (e.g. recently auto-prompted).
      const requireBoundRecord = role !== 'coordinator' || input.taskId !== undefined
      const reusable = await this.findReusableBlankSession(
        targetWorkspaceId,
        record => (requireBoundRecord ? record !== undefined : true)
          && (record === undefined
            || (record.scope === 'requirement'
              && record.requirementId === req.id
              && normalizeManagedSessionRole(record) === role
              && (record.projectId ?? undefined) === (effectiveProjectId ?? undefined)
              && (record.taskId ?? undefined) === (input.taskId ?? undefined)
              && (matchedTask === undefined || matchedTask.ownerSessionId !== record.sessionId))),
      )
      if (reusable !== undefined) {
        let record = reusable.record
        if (record === undefined) {
          record = await this.deps.registry.bindSession({
            sessionId: reusable.sessionId,
            scope: 'requirement',
            panelId: req.panelId,
            requirementId: req.id,
            role,
            ...(effectiveProjectId !== undefined ? { projectId: effectiveProjectId } : {}),
            ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
            source: 'hub-ui',
            workspaceId: targetWorkspaceId,
          })
          this.deps.eventBus.publish({
            kind: 'session.changed',
            record,
            runtime: {
              sessionId: reusable.sessionId,
              title: reusable.sessionId,
              workspaceId: targetWorkspaceId,
              archived: false,
              pinned: false,
              active: false,
              blank: true,
              existsInHost: true,
            },
          })
        }
        if (input.taskId !== undefined) {
          await this.linkSessionToTask(req, input.taskId, reusable.sessionId, options.publishTaskEvent !== false)
        }
        return { sessionId: reusable.sessionId, workspaceId: targetWorkspaceId, record }
      }
    }

    const titleToApply = explicitTitle !== undefined && explicitTitle !== '' ? explicitTitle : undefined
    const created = focusProject !== undefined
      ? await this.deps.dsh.createSessionAttachedToWorkspace(targetWorkspaceId, req.dirPath, titleToApply)
      : await this.deps.dsh.createSessionInWorkspace(targetWorkspaceId, titleToApply)

    const record = await this.deps.registry.bindSession({
      sessionId: created.sessionId,
      scope: 'requirement',
      panelId: req.panelId,
      requirementId: req.id,
      role,
      ...(effectiveProjectId !== undefined ? { projectId: effectiveProjectId } : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      source: 'hub-ui',
      workspaceId: targetWorkspaceId,
    })

    if (input.taskId !== undefined) {
      await this.linkSessionToTask(req, input.taskId, created.sessionId, options.publishTaskEvent !== false)
    }

    this.deps.eventBus.publish({
      kind: 'session.changed',
      record,
      runtime: {
        sessionId: created.sessionId,
        title: titleToApply ?? created.sessionId,
        ...(created.cwd !== undefined ? { cwd: created.cwd } : {}),
        workspaceId: targetWorkspaceId,
        archived: false,
        pinned: false,
        active: false,
        blank: true,
        existsInHost: true,
      },
    })

    return {
      sessionId: created.sessionId,
      workspaceId: targetWorkspaceId,
      record,
    }
  }

  async bindOrUnbindSession(input: HubRpcPayloadMap['session.bind']): Promise<HubRpcResultMap['session.bind']> {
    if (input.action === 'unbind') {
      const unbound = await this.deps.registry.unbindSession(input.sessionId)
      if (unbound) {
        this.deps.eventBus.publish({
          kind: 'session.removed',
          sessionIds: [input.sessionId],
        })
      }
      return { action: 'unbind', unbound }
    }

    if (input.requirementId === undefined || input.requirementId.trim() === '') {
      throw new HubDomainError('bad-request', 400, 'requirementId is required when action is "bind"')
    }
    const req = this.requireRequirement(input.requirementId)

    if (input.projectId !== undefined && input.projectId !== null) {
      const valid = req.projects.some(p => p.projectId === input.projectId)
      if (!valid) {
        throw new HubDomainError(
          'bad-request',
          400,
          `Project "${input.projectId}" is not attached to requirement "${req.title}"`,
          { requirementId: req.id, projectId: input.projectId },
        )
      }
    }

    if (input.taskId !== undefined && input.taskId !== null) {
      const tasks = await this.deps.taskStore.listTasks(req)
      if (!tasks.some(t => t.id === input.taskId)) {
        throw new HubDomainError(
          'not-found',
          404,
          `Task "${input.taskId}" not found in requirement "${req.id}"`,
          { requirementId: req.id, taskId: input.taskId },
        )
      }
    }

    const snap = this.deps.registry.getSnapshot()
    const existing = snap.sessions[input.sessionId]
    if (existing !== undefined && (existing.scope !== 'requirement' || existing.requirementId !== req.id)) {
      throw new HubDomainError(
        'session-ownership-conflict',
        409,
        `Session "${input.sessionId}" already belongs to another ${existing.scope === 'panel-discussion' ? 'panel discussion' : 'requirement'}`,
        {
          sessionId: input.sessionId,
          ownerScope: existing.scope,
          ownerPanelId: existing.panelId,
          ...(existing.requirementId !== undefined ? { ownerRequirementId: existing.requirementId } : {}),
        },
      )
    }

    let record: ManagedSessionRecord
    if (existing !== undefined) {
      const nextProjectId = input.projectId === null
        ? undefined
        : (input.projectId !== undefined ? input.projectId : existing.projectId)
      const nextTaskId = input.taskId === null
        ? undefined
        : (input.taskId !== undefined ? input.taskId : existing.taskId)
      const nextRole = resolveRequirementSessionRole({
        projectId: nextProjectId,
        taskId: nextTaskId,
        currentRole: existing.role,
      })

      const updated = await this.deps.registry.updateSession(input.sessionId, {
        role: nextRole,
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      })
      if (updated === undefined) {
        throw new HubDomainError('not-found', 404, `Session "${input.sessionId}" disappeared during update`, {
          sessionId: input.sessionId,
        })
      }
      record = updated
    } else {
      const effectiveProjectId = input.projectId === null ? undefined : input.projectId
      const effectiveTaskId = input.taskId === null ? undefined : input.taskId
      const workspaceId = this.deps.dsh.resolveWorkspaceIdForSession(input.sessionId)
      record = await this.deps.registry.bindSession({
        sessionId: input.sessionId,
        scope: 'requirement',
        panelId: req.panelId,
        requirementId: req.id,
        role: resolveRequirementSessionRole({
          projectId: effectiveProjectId,
          taskId: effectiveTaskId,
        }),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        source: 'manual-bind',
        ...(workspaceId !== undefined ? { workspaceId } : {}),
      })
    }

    if (input.taskId !== undefined && input.taskId !== null) {
      await this.linkSessionToTask(req, input.taskId, input.sessionId)
    }

    this.deps.eventBus.publish({ kind: 'session.changed', record })
    return { action: 'bind', record }
  }

  async archiveSessions(
    requirementId: string,
    options: { stopActivity?: boolean } = {},
  ): Promise<ArchiveSessionsResult> {
    this.requireRequirement(requirementId)
    const snap = this.deps.registry.getSnapshot()
    const sessionIds = Object.values(snap.sessions)
      .filter(s => s.scope === 'requirement' && s.requirementId === requirementId)
      .map(s => s.sessionId)

    const result = await this.deps.dsh.archiveSessions(sessionIds, options)
    let batch
    if (result.archivedIds.length > 0) {
      batch = await this.deps.registry.recordArchiveBatch({
        requirementId,
        sessionIds: result.archivedIds,
        ...(result.pinnedSessionIds.length > 0 ? { pinnedSessionIds: result.pinnedSessionIds } : {}),
      })
      this.deps.eventBus.publish({ kind: 'archive.changed', batch })
    }

    return {
      ...(batch !== undefined ? { batch } : {}),
      archivedIds: result.archivedIds,
      skippedActive: result.skippedActive,
      errors: result.errors,
    }
  }

  async unarchiveSessions(requirementId: string, batchId?: string): Promise<UnarchiveSessionsResult> {
    this.requireRequirement(requirementId)
    const snap = this.deps.registry.getSnapshot()
    const batch = batchId !== undefined
      ? snap.archiveBatches.find(b => b.id === batchId && b.requirementId === requirementId)
      : snap.archiveBatches.find(b => b.requirementId === requirementId && b.revertedAt === undefined)

    if (batch === undefined) {
      throw new HubDomainError('not-found', 404, 'No restorable archive batch found for this requirement', {
        requirementId,
        ...(batchId !== undefined ? { batchId } : {}),
      })
    }
    if (batch.revertedAt !== undefined) {
      return {
        batchId: batch.id,
        restoredIds: [],
        restoredPinnedIds: [],
      }
    }

    const res = await this.deps.dsh.unarchiveSessions(
      batch.id,
      batch.sessionIds,
      batch.pinnedSessionIds ?? [],
    )
    const updatedBatch = await this.deps.registry.markArchiveBatchReverted(batch.id)
    this.deps.eventBus.publish({ kind: 'archive.changed', batch: updatedBatch })
    return res
  }

  async inspectWorktrees(input: HubRpcPayloadMap['worktree.inspect']): Promise<WorktreeInspectItem[]> {
    const snap = this.deps.registry.getSnapshot()
    if (input.mode === 'status') {
      if (input.requirementId === undefined) {
        throw new HubDomainError('bad-request', 400, 'requirementId is required for status inspection')
      }
      const req = this.requireRequirement(input.requirementId)
      return this.deps.worktree.inspectStatus(req)
    }

    if (input.mode === 'clean') {
      if (input.requirementId === undefined) {
        throw new HubDomainError('bad-request', 400, 'requirementId is required for clean inspection')
      }
      const req = this.requireRequirement(input.requirementId)
      return this.deps.worktree.inspectForClean(req)
    }

    let panel: ProductPanel
    let projectIds: string[]
    let currentRequirementId: string | undefined

    if (input.requirementId !== undefined) {
      const req = this.requireRequirement(input.requirementId)
      panel = this.requirePanel(req.panelId)
      projectIds = input.projectIds ?? req.projects.map(p => p.projectId)
      currentRequirementId = req.id
    } else if (input.panelId !== undefined) {
      panel = this.requirePanel(input.panelId)
      projectIds = input.projectIds ?? []
    } else {
      throw new HubDomainError('bad-request', 400, 'Either requirementId or panelId is required for enable inspection')
    }

    return this.deps.worktree.inspectForEnable({
      panel,
      projectIds,
      ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
      allRequirements: snap.requirements,
      ...(currentRequirementId !== undefined ? { currentRequirementId } : {}),
    })
  }

  async enableWorktreeMode(input: HubRpcPayloadMap['worktree.enable']): Promise<HubRpcResultMap['worktree.enable']> {
    const req = this.requireRequirement(input.requirementId)
    const panel = this.requirePanel(req.panelId)

    const enabled = await this.deps.worktree.enableForProjects({
      projects: req.projects,
      branchName: input.branchName,
      ...(input.baseBranches !== undefined ? { baseBranches: input.baseBranches } : {}),
    })

    const syncWarnings = await this.deps.dsh.syncRequirementResources(
      req.workspaceId,
      req.dirPath,
      enabled.projects.map(p => p.mountedPath),
    )
    const warnings: HubWarning[] = [...enabled.warnings, ...syncWarnings]

    const requirement = await this.deps.registry.updateRequirement(req.id, {
      projects: enabled.projects,
      worktreeMode: { enabled: true, defaultBranch: input.branchName.trim() },
    })

    try {
      await this.deps.taskStore.syncManifest(requirement)
    } catch (error: unknown) {
      warnings.push({
        code: 'manifest-sync-failed',
        params: { path: join(requirement.dirPath, '.workspace-hub', 'manifest.json') },
        message: `Failed to sync requirement manifest.json: ${String(error)}`,
      })
    }

    const agentsRes = await this.deps.agentsMd.syncRequirementAgentsMd(panel, requirement)
    if (agentsRes.status === 'skipped-malformed-markers') {
      warnings.push({
        code: 'agents-md-malformed-markers',
        params: { path: join(requirement.dirPath, 'AGENTS.md') },
        message: agentsRes.warning,
      })
    }

    await this.publishRequirementChanged(requirement)
    return { requirement, warnings }
  }

  async cleanWorktrees(input: HubRpcPayloadMap['worktree.clean']): Promise<HubRpcResultMap['worktree.clean']> {
    const req = this.requireRequirement(input.requirementId)
    const panel = this.requirePanel(req.panelId)

    const cleaned = await this.deps.worktree.cleanForRequirement(req, {
      ...(input.force !== undefined ? { force: input.force } : {}),
    })
    const syncWarnings = await this.deps.dsh.syncRequirementResources(
      req.workspaceId,
      req.dirPath,
      cleaned.projects.map(p => p.mountedPath),
    )
    const warnings: HubWarning[] = [...cleaned.warnings, ...syncWarnings]

    const deletedFocusWorkspaceIds: string[] = []
    let nextManagedFocusIds: string[] | undefined

    if (input.deleteManagedFocusWorkspaces === true && (req.managedFocusWorkspaceIds?.length ?? 0) > 0) {
      const remaining: string[] = []
      for (const wsId of req.managedFocusWorkspaceIds ?? []) {
        const deleted = await this.deps.dsh.deleteWorkspace(wsId)
        if (deleted) {
          deletedFocusWorkspaceIds.push(wsId)
        } else if (this.deps.dsh.workspaceRegistry.get(wsId) !== undefined) {
          remaining.push(wsId)
          warnings.push({
            code: 'focus-workspace-unregister-failed',
            params: { workspaceId: wsId },
            message: `Could not unregister managed project-focus workspace "${wsId}".`,
          })
        }
      }
      nextManagedFocusIds = remaining
    }

    const requirement = await this.deps.registry.updateRequirement(req.id, {
      projects: cleaned.projects,
      worktreeMode: { enabled: false },
      ...(nextManagedFocusIds !== undefined ? { managedFocusWorkspaceIds: nextManagedFocusIds } : {}),
    })

    try {
      await this.deps.taskStore.syncManifest(requirement)
    } catch (error: unknown) {
      warnings.push({
        code: 'manifest-sync-failed',
        params: { path: join(requirement.dirPath, '.workspace-hub', 'manifest.json') },
        message: `Failed to sync requirement manifest.json: ${String(error)}`,
      })
    }

    const agentsRes = await this.deps.agentsMd.syncRequirementAgentsMd(panel, requirement)
    if (agentsRes.status === 'skipped-malformed-markers') {
      warnings.push({
        code: 'agents-md-malformed-markers',
        params: { path: join(requirement.dirPath, 'AGENTS.md') },
        message: agentsRes.warning,
      })
    }

    await this.publishRequirementChanged(requirement)
    return {
      requirement,
      removedPaths: cleaned.removedPaths,
      deletedFocusWorkspaceIds,
      warnings,
    }
  }

  private async linkSessionToTask(
    req: Requirement,
    taskId: string,
    sessionId: string,
    publishEvent = true,
  ): Promise<void> {
    const { result: changed, tasks } = await this.deps.taskStore.mutateTasks(req, (list, now) => {
      const target = list.find(t => t.id === taskId)
      if (target === undefined || target.sessionIds.includes(sessionId)) return false
      target.sessionIds = [...target.sessionIds, sessionId]
      target.updatedAt = now
      return true
    })

    if (changed && publishEvent) {
      const views = computeTaskViews(tasks)
      const summary = computeTaskSummary(views)
      this.deps.eventBus.publish({
        kind: 'tasks.changed',
        requirementId: req.id,
        tasks: views,
        summary,
      })
    }
  }

  private async findReusableBlankSession(
    workspaceId: string,
    accept: (record: ManagedSessionRecord | undefined) => boolean,
  ): Promise<{ sessionId: string; record?: ManagedSessionRecord } | undefined> {
    const snap = this.deps.registry.getSnapshot()
    const { sessionRuntime, unboundSessions } = await this.deps.dsh.collectSessionRuntime(
      new Set(Object.keys(snap.sessions)),
    )
    const candidates = [...Object.values(sessionRuntime), ...unboundSessions]
      .filter(s => s.workspaceId === workspaceId && s.blank === true && !s.archived && s.existsInHost)
      .filter(s => accept(snap.sessions[s.sessionId]))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

    for (const candidate of candidates) {
      if (await this.deps.dsh.isSessionTitlePinned(candidate.sessionId)) continue
      const record = snap.sessions[candidate.sessionId]
      return record === undefined
        ? { sessionId: candidate.sessionId }
        : { sessionId: candidate.sessionId, record }
    }
    return undefined
  }
}
