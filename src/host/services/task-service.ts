import type {
  HubRpcPayloadMap,
  HubRpcResultMap,
  Requirement,
  RequirementTaskSummary,
  TaskDispatchItemResult,
  WorkTask,
  WorkTaskHandoff,
  WorkTaskView,
} from '../../shared/types.ts'
import {
  computeTaskSummary,
  computeTaskViews,
  detectBatchWriteScopeCollisions,
  validateTaskDag,
} from '../../shared/dag.ts'
import type {
  DshAdapterLike,
  HubEventBusLike,
  RegistryStoreLike,
  RequirementServiceLike,
  TaskServiceLike,
  TaskStoreLike,
} from '../contracts.ts'
import { HubDomainError } from '../errors.ts'

export interface TaskServiceDeps {
  registry: RegistryStoreLike
  taskStore: TaskStoreLike
  dsh: DshAdapterLike
  requirementService: RequirementServiceLike
  eventBus: HubEventBusLike
}

function allocateNextTaskId(existingIds: ReadonlySet<string>): string {
  let maxNumber = 0
  for (const id of existingIds) {
    const match = /^T-(\d+)$/.exec(id)
    if (match !== null) {
      const n = Number(match[1])
      if (Number.isSafeInteger(n) && n > maxNumber) {
        maxNumber = n
      }
    }
  }
  let candidate = maxNumber + 1
  while (existingIds.has(`T-${candidate}`)) {
    candidate += 1
  }
  return `T-${candidate}`
}

function assertValidTaskDag(tasks: readonly WorkTask[]): void {
  const result = validateTaskDag(tasks)
  if (result.ok) return
  if (result.reason === 'cycle' || result.reason === 'self-loop') {
    throw new HubDomainError('task-cycle-detected', 409, result.message, {
      taskId: result.taskId,
      ...(result.blockerId !== undefined ? { blockerId: result.blockerId } : {}),
      ...(result.cyclePath !== undefined ? { cyclePath: result.cyclePath } : {}),
    })
  }
  throw new HubDomainError('bad-request', 400, result.message, {
    reason: result.reason,
    taskId: result.taskId,
    ...(result.blockerId !== undefined ? { blockerId: result.blockerId } : {}),
  })
}

function cloneTask(task: WorkTask): WorkTask {
  return {
    ...task,
    blockedBy: [...task.blockedBy],
    writeScopes: [...task.writeScopes],
    acceptanceCriteria: task.acceptanceCriteria.map(c => ({ ...c })),
    sessionIds: [...task.sessionIds],
    ...(task.handoff !== undefined
      ? {
          handoff: {
            ...task.handoff,
            ...(task.handoff.artifacts !== undefined ? { artifacts: [...task.handoff.artifacts] } : {}),
          },
        }
      : {}),
  }
}

function buildTaskDispatchPrompt(
  req: Requirement,
  task: WorkTaskView,
  customPromptPrefix?: string,
): string {
  const lines: string[] = []
  const prefix = customPromptPrefix?.trim()
  if (prefix !== undefined && prefix !== '') {
    lines.push(prefix)
    lines.push('')
  }

  lines.push(`请执行以下 Workspace Hub 任务：`)
  lines.push(`- 所属需求：${req.title}（${req.id}）`)
  lines.push(`- 需求公共目录：${req.dirPath}`)
  lines.push(`- 任务编号与标题：${task.id} — ${task.title}`)

  if (task.priority !== undefined) {
    lines.push(`- 优先级：${task.priority}`)
  }

  if (task.projectId !== undefined) {
    const project = req.projects.find(p => p.projectId === task.projectId)
    if (project !== undefined) {
      lines.push(`- 目标子项目：${project.nameSnapshot}（${project.mountedPath}）`)
    }
  }

  if (task.description !== undefined && task.description.trim() !== '') {
    lines.push('')
    lines.push('### 任务说明')
    lines.push(task.description.trim())
  }

  if (task.writeScopes.length > 0) {
    lines.push('')
    lines.push('### 建议修改路径范围（writeScopes）')
    for (const scope of task.writeScopes) {
      lines.push(`- \`${scope}\``)
    }
  }

  if (task.acceptanceCriteria.length > 0) {
    lines.push('')
    lines.push('### 验收条款')
    task.acceptanceCriteria.forEach((criterion, index) => {
      lines.push(`${index}. [${criterion.done ? 'x' : ' '}] ${criterion.text}`)
    })
  }

  lines.push('')
  lines.push(
    `完成实现与验证后，请调用 \`task_handoff\`（requirementId="${req.id}", taskId="${task.id}"）写回结构化交付摘要、验证结果、相关产物路径及已完成的验收条款下标。`,
  )

  return lines.join('\n')
}

export class TaskService implements TaskServiceLike {
  constructor(private readonly deps: TaskServiceDeps) {}

  private requireRequirement(requirementId: string): Requirement {
    const req = this.deps.registry.getSnapshot().requirements.find(r => r.id === requirementId)
    if (req === undefined) {
      throw new HubDomainError('not-found', 404, `Requirement "${requirementId}" not found`, {
        requirementId,
      })
    }
    return req
  }

  private publishTasksChanged(
    requirementId: string,
    tasks: WorkTaskView[],
    summary: RequirementTaskSummary,
  ): void {
    this.deps.eventBus.publish({
      kind: 'tasks.changed',
      requirementId,
      tasks,
      summary,
    })
  }

  async listTasks(input: HubRpcPayloadMap['task.list']): Promise<HubRpcResultMap['task.list']> {
    const req = this.requireRequirement(input.requirementId)
    const rawTasks = await this.deps.taskStore.listTasks(req)
    const allViews = computeTaskViews(rawTasks)
    const summary = computeTaskSummary(allViews)

    let filtered = allViews
    if (input.projectId !== undefined) {
      filtered = filtered.filter(t => t.projectId === input.projectId)
    }
    if (input.onlyReady === true) {
      filtered = filtered.filter(t => t.ready)
    }

    return {
      requirementId: req.id,
      tasks: filtered,
      summary,
    }
  }

  async upsertTasks(input: HubRpcPayloadMap['task.upsert']): Promise<HubRpcResultMap['task.upsert']> {
    const req = this.requireRequirement(input.requirementId)
    if (input.items.length === 0) {
      throw new HubDomainError('bad-request', 400, 'items must not be empty')
    }

    const validProjectIds = new Set(req.projects.map(p => p.projectId))

    const { tasks: persistedTasks } = await this.deps.taskStore.mutateTasks(req, (tasks, now) => {
      // Apply all edits onto an isolated clone so CAS or DAG failures never mutate stored state.
      const working = tasks.map(cloneTask)
      const knownIds = new Set(working.map(t => t.id))

      for (const item of input.items) {
        if (item.projectId !== undefined && item.projectId !== null && !validProjectIds.has(item.projectId)) {
          throw new HubDomainError(
            'bad-request',
            400,
            `Project "${item.projectId}" is not attached to requirement "${req.id}"`,
            { requirementId: req.id, projectId: item.projectId },
          )
        }

        const itemId = item.id?.trim()
        const existingIndex = itemId !== undefined && itemId !== ''
          ? working.findIndex(t => t.id === itemId)
          : -1

        if (existingIndex >= 0) {
          const existing = working[existingIndex]!
          if (item.expectedRevision !== undefined && item.expectedRevision !== existing.revision) {
            throw new HubDomainError(
              'task-revision-conflict',
              409,
              `Task "${existing.id}" revision conflict: expected ${item.expectedRevision}, actual ${existing.revision}`,
              {
                taskId: existing.id,
                expectedRevision: item.expectedRevision,
                actualRevision: existing.revision,
              },
            )
          }

          let nextTitle = existing.title
          if (item.title !== undefined) {
            const trimmed = item.title.trim()
            if (trimmed === '') {
              throw new HubDomainError('bad-request', 400, `Task "${existing.id}" title must not be empty`)
            }
            nextTitle = trimmed
          }

          const nextDescription = item.description === null
            ? undefined
            : (item.description !== undefined ? item.description : existing.description)
          const nextPriority = item.priority === null
            ? undefined
            : (item.priority !== undefined ? item.priority : existing.priority)
          const nextProjectId = item.projectId === null
            ? undefined
            : (item.projectId !== undefined ? item.projectId : existing.projectId)

          const updated: WorkTask = {
            id: existing.id,
            requirementId: existing.requirementId,
            revision: existing.revision + 1,
            title: nextTitle,
            ...(nextDescription !== undefined ? { description: nextDescription } : {}),
            status: item.status ?? existing.status,
            ...(nextPriority !== undefined ? { priority: nextPriority } : {}),
            ...(nextProjectId !== undefined ? { projectId: nextProjectId } : {}),
            blockedBy: item.blockedBy !== undefined
              ? [...new Set(item.blockedBy.map(s => s.trim()).filter(Boolean))]
              : existing.blockedBy,
            writeScopes: item.writeScopes !== undefined
              ? item.writeScopes.map(s => s.trim()).filter(Boolean)
              : existing.writeScopes,
            acceptanceCriteria: item.acceptanceCriteria !== undefined
              ? item.acceptanceCriteria.map(c => ({ text: c.text.trim(), done: Boolean(c.done) }))
              : existing.acceptanceCriteria,
            ...(existing.ownerSessionId !== undefined ? { ownerSessionId: existing.ownerSessionId } : {}),
            sessionIds: existing.sessionIds,
            ...(existing.handoff !== undefined ? { handoff: existing.handoff } : {}),
            createdAt: existing.createdAt,
            updatedAt: now,
          }
          working[existingIndex] = updated
        } else {
          if (item.expectedRevision !== undefined && item.expectedRevision > 0) {
            throw new HubDomainError(
              'not-found',
              404,
              `Task "${itemId ?? ''}" not found in requirement "${req.id}"`,
              { requirementId: req.id, taskId: itemId },
            )
          }

          const title = item.title?.trim() ?? ''
          if (title === '') {
            throw new HubDomainError('bad-request', 400, 'Task title is required when creating a new task')
          }

          const assignedId = itemId !== undefined && itemId !== ''
            ? itemId
            : allocateNextTaskId(knownIds)
          knownIds.add(assignedId)

          const created: WorkTask = {
            id: assignedId,
            requirementId: req.id,
            revision: 1,
            title,
            ...(item.description !== undefined && item.description !== null ? { description: item.description } : {}),
            status: item.status ?? 'pending',
            ...(item.priority !== undefined && item.priority !== null ? { priority: item.priority } : {}),
            ...(item.projectId !== undefined && item.projectId !== null ? { projectId: item.projectId } : {}),
            blockedBy: item.blockedBy !== undefined
              ? [...new Set(item.blockedBy.map(s => s.trim()).filter(Boolean))]
              : [],
            writeScopes: item.writeScopes !== undefined
              ? item.writeScopes.map(s => s.trim()).filter(Boolean)
              : [],
            acceptanceCriteria: item.acceptanceCriteria !== undefined
              ? item.acceptanceCriteria.map(c => ({ text: c.text.trim(), done: Boolean(c.done) }))
              : [],
            sessionIds: [],
            createdAt: now,
            updatedAt: now,
          }
          working.push(created)
        }
      }

      assertValidTaskDag(working)
      tasks.splice(0, tasks.length, ...working)
    })

    const views = computeTaskViews(persistedTasks)
    const summary = computeTaskSummary(views)

    const warnings: string[] = []
    const seenWarn = new Set<string>()
    for (const view of views) {
      for (const w of view.writeScopeWarnings) {
        const msg = `Task ${view.id} overlaps writeScope "${w.scope}" with in-progress task ${w.taskId} ("${w.title}")`
        if (!seenWarn.has(msg)) {
          seenWarn.add(msg)
          warnings.push(msg)
        }
      }
    }

    this.publishTasksChanged(req.id, views, summary)
    return { tasks: views, summary, warnings }
  }

  async deleteTask(input: HubRpcPayloadMap['task.delete']): Promise<HubRpcResultMap['task.delete']> {
    const req = this.requireRequirement(input.requirementId)

    const { tasks: persistedTasks } = await this.deps.taskStore.mutateTasks(req, (tasks, now) => {
      const idx = tasks.findIndex(t => t.id === input.taskId)
      if (idx < 0) {
        throw new HubDomainError(
          'not-found',
          404,
          `Task "${input.taskId}" not found in requirement "${req.id}"`,
          { requirementId: req.id, taskId: input.taskId },
        )
      }

      tasks.splice(idx, 1)

      // Clean downstream blockedBy references so the remaining DAG stays valid.
      for (const task of tasks) {
        if (task.blockedBy.includes(input.taskId)) {
          task.blockedBy = task.blockedBy.filter(id => id !== input.taskId)
          task.revision += 1
          task.updatedAt = now
        }
      }
    })

    const views = computeTaskViews(persistedTasks)
    const summary = computeTaskSummary(views)
    this.publishTasksChanged(req.id, views, summary)

    return {
      deleted: true,
      tasks: views,
      summary,
    }
  }

  async handoffTask(
    input: HubRpcPayloadMap['task.handoff'],
    options?: { callerSessionId?: string },
  ): Promise<HubRpcResultMap['task.handoff']> {
    const req = this.requireRequirement(input.requirementId)
    const summaryText = input.summary.trim()
    if (summaryText === '') {
      throw new HubDomainError('bad-request', 400, 'Handoff summary must not be empty')
    }

    const { result } = await this.deps.taskStore.mutateTasks(req, (tasks, now) => {
      const beforeViews = computeTaskViews(tasks)
      const wasReadyIds = new Set(beforeViews.filter(v => v.ready).map(v => v.id))

      const idx = tasks.findIndex(t => t.id === input.taskId)
      if (idx < 0) {
        throw new HubDomainError(
          'not-found',
          404,
          `Task "${input.taskId}" not found in requirement "${req.id}"`,
          { requirementId: req.id, taskId: input.taskId },
        )
      }

      const existing = tasks[idx]!
      if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
        throw new HubDomainError(
          'task-revision-conflict',
          409,
          `Task "${existing.id}" revision conflict: expected ${input.expectedRevision}, actual ${existing.revision}`,
          {
            taskId: existing.id,
            expectedRevision: input.expectedRevision,
            actualRevision: existing.revision,
          },
        )
      }

      const nextCriteria = existing.acceptanceCriteria.map(c => ({ ...c }))
      if (input.completedCriteriaIndices !== undefined) {
        for (const index of input.completedCriteriaIndices) {
          const target = nextCriteria[index]
          if (target !== undefined) {
            target.done = true
          }
        }
      }

      const nextSessionIds = [...existing.sessionIds]
      const callerSid = options?.callerSessionId?.trim()
      if (callerSid !== undefined && callerSid !== '' && !nextSessionIds.includes(callerSid)) {
        nextSessionIds.push(callerSid)
      }

      const trimmedVerification = input.verification?.trim()
      const cleanedArtifacts = input.artifacts?.map(a => a.trim()).filter(Boolean)
      const handoff: WorkTaskHandoff = {
        summary: summaryText,
        ...(trimmedVerification !== undefined && trimmedVerification !== ''
          ? { verification: trimmedVerification }
          : {}),
        ...(cleanedArtifacts !== undefined && cleanedArtifacts.length > 0
          ? { artifacts: cleanedArtifacts }
          : {}),
        updatedAt: now,
      }

      tasks[idx] = {
        ...existing,
        revision: existing.revision + 1,
        status: input.status,
        acceptanceCriteria: nextCriteria,
        sessionIds: nextSessionIds,
        handoff,
        updatedAt: now,
      }

      const afterViews = computeTaskViews(tasks)
      const updatedView = afterViews.find(v => v.id === input.taskId)!
      const newlyReadyTasks = afterViews.filter(
        v => v.id !== input.taskId && v.ready && !wasReadyIds.has(v.id),
      )

      return { updatedView, newlyReadyTasks, afterViews }
    })

    const summary = computeTaskSummary(result.afterViews)
    this.publishTasksChanged(req.id, result.afterViews, summary)

    return {
      task: result.updatedView,
      newlyReadyTasks: result.newlyReadyTasks,
      summary,
    }
  }

  async dispatchTasks(input: HubRpcPayloadMap['task.dispatch']): Promise<HubRpcResultMap['task.dispatch']> {
    const req = this.requireRequirement(input.requirementId)
    const uniqueTaskIds = [...new Set(input.taskIds.map(id => id.trim()).filter(Boolean))]
    if (uniqueTaskIds.length === 0) {
      throw new HubDomainError('bad-request', 400, 'taskIds must not be empty')
    }

    if (input.autoPrompt && !this.deps.dsh.isPromptDispatchAvailable()) {
      throw new HubDomainError(
        'prompt-dispatch-unavailable',
        503,
        'Host sessionController.prompt is unavailable; disable autoPrompt or upgrade DSH host',
        { requirementId: req.id },
      )
    }

    const rawTasks = await this.deps.taskStore.listTasks(req)
    const allViews = computeTaskViews(rawTasks)
    const viewById = new Map(allViews.map(v => [v.id, v]))

    const targetViews: WorkTaskView[] = []
    for (const taskId of uniqueTaskIds) {
      const view = viewById.get(taskId)
      if (view === undefined) {
        throw new HubDomainError(
          'not-found',
          404,
          `Task "${taskId}" not found in requirement "${req.id}"`,
          { requirementId: req.id, taskId },
        )
      }
      targetViews.push(view)
    }

    const warnings: string[] = []
    const batchCollisions = detectBatchWriteScopeCollisions(targetViews)
    for (const collision of batchCollisions) {
      warnings.push(
        `Write-scope overlap between ${collision.taskAId} ("${collision.taskATitle}", ${collision.scopeA}) and ${collision.taskBId} ("${collision.taskBTitle}", ${collision.scopeB})`,
      )
    }

    for (const task of targetViews) {
      if (task.unresolvedBlockers.length > 0) {
        warnings.push(
          `Task ${task.id} ("${task.title}") still has unresolved blockers: ${task.unresolvedBlockers.join(', ')}`,
        )
      }
      for (const activeWarn of task.writeScopeWarnings) {
        warnings.push(
          `Task ${task.id} overlaps writeScope "${activeWarn.scope}" with active task ${activeWarn.taskId} ("${activeWarn.title}")`,
        )
      }
    }

    const dispatched: TaskDispatchItemResult[] = []
    let mutatedTasks = false

    for (const task of targetViews) {
      const created = await this.deps.requirementService.createSession(
        {
          requirementId: req.id,
          ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
          taskId: task.id,
        },
        // When autoPrompt is enabled, always isolate into a fresh session so prompts are never
        // delivered into an unrelated, stray, or previously dispatched blank draft.
        { reuseBlankDraft: !input.autoPrompt },
      )

      let record = created.record
      if (record.source !== 'task-dispatch') {
        const updatedRecord = await this.deps.registry.updateSession(created.sessionId, {
          source: 'task-dispatch',
          taskId: task.id,
        })
        if (updatedRecord !== undefined) {
          record = updatedRecord
          if (!input.autoPrompt) {
            this.deps.eventBus.publish({ kind: 'session.changed', record })
          }
        }
      }

      let prompted = false
      if (input.autoPrompt) {
        const promptText = buildTaskDispatchPrompt(req, task, input.customPromptPrefix)
        await this.deps.dsh.promptSession({
          sessionId: created.sessionId,
          text: promptText,
          mode: 'queue',
        })
        prompted = true

        this.deps.eventBus.publish({
          kind: 'session.changed',
          record,
          runtime: {
            sessionId: created.sessionId,
            title: created.sessionId,
            workspaceId: created.workspaceId,
            archived: false,
            pinned: false,
            active: true,
            blank: false,
            existsInHost: true,
          },
        })

        await this.deps.taskStore.mutateTasks(req, (tasks, now) => {
          const target = tasks.find(t => t.id === task.id)
          if (target === undefined) return
          target.status = 'in_progress'
          target.ownerSessionId = created.sessionId
          if (!target.sessionIds.includes(created.sessionId)) {
            target.sessionIds = [...target.sessionIds, created.sessionId]
          }
          target.revision += 1
          target.updatedAt = now
        })
        mutatedTasks = true
      }

      dispatched.push({
        taskId: task.id,
        sessionId: created.sessionId,
        workspaceId: created.workspaceId,
        prompted,
        record,
      })
    }

    if (mutatedTasks) {
      const latestTasks = await this.deps.taskStore.listTasks(req)
      const latestViews = computeTaskViews(latestTasks)
      const latestSummary = computeTaskSummary(latestViews)
      this.publishTasksChanged(req.id, latestViews, latestSummary)
    }

    return { dispatched, warnings }
  }

  async getReadySummary(
    requirementId: string,
    projectId?: string,
  ): Promise<{
    readyTasks: WorkTaskView[]
    blockedTasks: WorkTaskView[]
    inProgressTasks: WorkTaskView[]
    summary: RequirementTaskSummary
  }> {
    const req = this.requireRequirement(requirementId)
    const rawTasks = await this.deps.taskStore.listTasks(req)
    const allViews = computeTaskViews(rawTasks)
    const summary = computeTaskSummary(allViews)
    const scoped = projectId !== undefined ? allViews.filter(v => v.projectId === projectId) : allViews

    return {
      readyTasks: scoped.filter(v => v.ready),
      blockedTasks: scoped.filter(
        v => v.status === 'blocked' || (v.status === 'pending' && v.unresolvedBlockers.length > 0),
      ),
      inProgressTasks: scoped.filter(v => v.status === 'in_progress'),
      summary,
    }
  }
}
