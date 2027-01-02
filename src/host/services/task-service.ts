import { randomUUID } from 'node:crypto'
import type {
  HubRpcPayloadMap,
  HubRpcResultMap,
  HubWarning,
  Requirement,
  RequirementTaskSummary,
  TaskDispatchFailure,
  TaskDispatchItemResult,
  TaskHandoffParentNotification,
  WorkTask,
  WorkTaskDispatchMeta,
  WorkTaskHandoff,
  WorkTaskStatus,
  WorkTaskView,
} from '../../shared/types.ts'
import {
  computeTaskSummary,
  computeTaskViews,
  detectBatchWriteScopeCollisions,
  validateTaskDag,
} from '../../shared/dag.ts'
import { normalizeManagedSessionRole } from '../../shared/session-tree.ts'
import type {
  DshAdapterLike,
  HubEventBusLike,
  RegistryStoreLike,
  RequirementServiceLike,
  TaskServiceLike,
  TaskStoreLike,
} from '../contracts.ts'
import { HubDomainError, isHubDomainError } from '../errors.ts'

export interface TaskServiceDeps {
  registry: RegistryStoreLike
  taskStore: TaskStoreLike
  dsh: DshAdapterLike
  requirementService: RequirementServiceLike
  eventBus: HubEventBusLike
  onWarning?: (message: string) => void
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

function assertValidTaskDag(tasks: readonly WorkTask[], previous?: readonly WorkTask[]): void {
  const result = validateTaskDag(tasks, previous !== undefined ? { previous } : undefined)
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
    ...(task.dispatch !== undefined ? { dispatch: { ...task.dispatch } } : {}),
  }
}

function isTaskStuck(task: Pick<WorkTask, 'status' | 'blockedReason'>): boolean {
  return task.status !== 'done'
    && task.status !== 'canceled'
    && task.blockedReason !== undefined
    && task.blockedReason.trim() !== ''
}

function isBatchTaskInFlight(task: WorkTask): boolean {
  return task.status === 'pending' || (task.status === 'in_progress' && !isTaskStuck(task))
}

function isBatchTaskReportable(task: WorkTask): boolean {
  return task.status === 'done' || (task.status === 'in_progress' && isTaskStuck(task))
}

type WaveCallbackPlan =
  | { kind: 'none' }
  | { kind: 'deferred'; sessionId: string }
  | { kind: 'skipped'; sessionId: string; reason: string }
  | {
      kind: 'send'
      sessionId: string
      triggerReasonLabel: string
      reportedTasks: WorkTask[]
      inFlightTasks: WorkTask[]
      newlyReadyTasks: WorkTaskView[]
    }

function buildWaveCallbackMessage(
  req: Requirement,
  triggerReasonLabel: string,
  reportedTasks: readonly WorkTask[],
  inFlightTasks: readonly WorkTask[],
  newlyReadyTasks: readonly WorkTaskView[],
  summary: RequirementTaskSummary,
): string {
  const projectNameById = new Map(req.projects.map(p => [p.projectId, p.nameSnapshot]))
  const progressParts = [
    `共 ${summary.total} 个`,
    `可开始 ${summary.ready}`,
    `进行中 ${summary.inProgress}`,
    ...(summary.blocked > 0 ? [`卡住 ${summary.blocked}`] : []),
    `已完成 ${summary.done}`,
    ...(summary.canceled > 0 ? [`已取消 ${summary.canceled}`] : []),
  ]

  const lines: string[] = [
    '[Workspace Hub · 派发任务进度回报]',
    `- 所属需求：${req.title}（${req.id}）`,
    `- 触发原因：${triggerReasonLabel}`,
    `- 需求任务总进度：${progressParts.join('｜')}`,
    '',
    `### 本次回报任务（${reportedTasks.length} 项）`,
  ]

  for (const task of reportedTasks) {
    const stuck = isTaskStuck(task)
    const statusLabel = stuck ? '卡住（blocked）' : '已完成（done）'
    const projName = task.projectId !== undefined ? projectNameById.get(task.projectId) : undefined
    const projTag = projName !== undefined ? ` · ${projName}` : ''
    lines.push(`- **${task.id}** ${task.title}${projTag} — ${statusLabel}`)

    const blockedReason = task.blockedReason?.trim()
    const handoffSummary = task.handoff?.summary.trim()
    if (stuck && blockedReason !== undefined && blockedReason !== '') {
      lines.push(`  - 卡住原因：${blockedReason}`)
      if (handoffSummary !== undefined && handoffSummary !== '' && handoffSummary !== blockedReason) {
        lines.push(`  - 说明：${handoffSummary}`)
      }
    } else if (handoffSummary !== undefined && handoffSummary !== '') {
      lines.push(`  - 说明：${handoffSummary}`)
    }

    const verification = task.handoff?.verification?.trim()
    if (verification !== undefined && verification !== '') {
      lines.push(`  - 验证：${verification}`)
    }

    const artifacts = task.handoff?.artifacts
    if (artifacts !== undefined && artifacts.length > 0) {
      lines.push(`  - 产出：${artifacts.map(item => `\`${item}\``).join('、')}`)
    }
  }

  if (inFlightTasks.length > 0) {
    lines.push('', `### 同批仍在进行的任务（${inFlightTasks.length} 项）`)
    for (const task of inFlightTasks) {
      const projName = task.projectId !== undefined ? projectNameById.get(task.projectId) : undefined
      const projTag = projName !== undefined ? ` · ${projName}` : ''
      lines.push(`- **${task.id}** ${task.title}${projTag}（${task.status}）`)
    }
  }

  if (newlyReadyTasks.length > 0) {
    lines.push('', `### 新解锁的可开始任务（${newlyReadyTasks.length} 项）`)
    for (const task of newlyReadyTasks) {
      const projName = task.projectId !== undefined ? projectNameById.get(task.projectId) : undefined
      const projTag = projName !== undefined ? ` · ${projName}` : ''
      lines.push(`- **${task.id}** ${task.title}${projTag}`)
    }
  }

  lines.push(
    '',
    '### 下一步指引',
    '请先审视上述产出与验收结果：若下游任务明确且无待定分歧，可按需细化说明后调用 `task_dispatch` 继续派发；若遇到卡住、方案分歧、需用户决策或全部任务已完成，请停下向用户汇报进展（全部任务已完成时可建议推进需求阶段到 `in_review`）。',
  )

  return lines.join('\n')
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

  lines.push('请执行以下 Workspace Hub 任务：')
  lines.push(`- 所属需求：${req.title}（${req.id}）`)
  lines.push(`- 需求目录：${req.dirPath}`)
  lines.push(`- 任务：${task.id} — ${task.title}`)

  if (task.priority !== undefined) {
    lines.push(`- 优先级：${task.priority}`)
  }

  if (task.projectId !== undefined) {
    const project = req.projects.find(p => p.projectId === task.projectId)
    if (project !== undefined) {
      lines.push(`- 目标项目：${project.nameSnapshot}（${project.mountedPath}）`)
    }
  }

  if (task.description !== undefined && task.description.trim() !== '') {
    lines.push('')
    lines.push('### 任务说明')
    lines.push(task.description.trim())
  }

  if (task.writeScopes.length > 0) {
    lines.push('')
    lines.push('### 建议改动范围（writeScopes）')
    for (const scope of task.writeScopes) {
      lines.push(`- \`${scope}\``)
    }
  }

  if (task.acceptanceCriteria.length > 0) {
    lines.push('')
    lines.push('### 验收标准')
    task.acceptanceCriteria.forEach((criterion, index) => {
      lines.push(`${index}. [${criterion.done ? 'x' : ' '}] ${criterion.text}`)
    })
  }

  lines.push('')
  lines.push(
    `完成后调用 \`task_handoff\`（requirementId="${req.id}", taskId="${task.id}"）提交完成说明、验证记录、相关文件和已完成的验收标准下标。`,
  )

  return lines.join('\n')
}

export class TaskService implements TaskServiceLike {
  private readonly inFlightDispatches = new Set<string>()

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

  async upsertTasks(
    input: HubRpcPayloadMap['task.upsert'],
    options?: { requireExpectedRevision?: boolean },
  ): Promise<
    HubRpcResultMap['task.upsert'] & {
      changedTasks: WorkTaskView[]
      newlyReadyTasks: WorkTaskView[]
    }
  > {
    const req = this.requireRequirement(input.requirementId)
    if (input.items.length === 0) {
      throw new HubDomainError('bad-request', 400, 'items must not be empty', { field: 'items' })
    }

    const validProjectIds = new Set(req.projects.map(p => p.projectId))

    const { result: meta, tasks: persistedTasks } = await this.deps.taskStore.mutateTasks(req, (tasks, now) => {
      const beforeViews = computeTaskViews(tasks)
      const wasReadyIds = new Set(beforeViews.filter(v => v.ready).map(v => v.id))

      // Apply all edits onto an isolated clone so CAS or DAG failures never mutate stored state.
      const working = tasks.map(cloneTask)
      const knownIds = new Set(working.map(t => t.id))
      const changedIds: string[] = []

      for (const item of input.items) {
        if (item.projectId !== undefined && item.projectId !== null && !validProjectIds.has(item.projectId)) {
          throw new HubDomainError(
            'bad-request',
            400,
            `Project "${item.projectId}" is not attached to requirement "${req.id}"`,
            { field: 'projectId', requirementId: req.id, projectId: item.projectId },
          )
        }

        const itemId = item.id?.trim()
        const existingIndex = itemId !== undefined && itemId !== ''
          ? working.findIndex(t => t.id === itemId)
          : -1

        if (existingIndex >= 0) {
          const existing = working[existingIndex]!
          if (options?.requireExpectedRevision === true && item.expectedRevision === undefined) {
            throw new HubDomainError(
              'bad-request',
              400,
              `expectedRevision is required when updating existing task "${existing.id}" (current revision: ${existing.revision}; re-read with task_ready)`,
              { field: 'expectedRevision', taskId: existing.id, actualRevision: existing.revision },
            )
          }

          if (item.expectedRevision !== undefined && item.expectedRevision !== existing.revision) {
            throw new HubDomainError(
              'task-revision-conflict',
              409,
              `Task "${existing.id}" revision conflict: expected ${item.expectedRevision}, actual ${existing.revision}; re-read with task_ready`,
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
              throw new HubDomainError('bad-request', 400, `Task "${existing.id}" title must not be empty`, {
                field: 'title',
              })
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
          const nextStatus = item.status ?? existing.status

          let nextBlockedReason = item.blockedReason === null
            ? undefined
            : (item.blockedReason !== undefined
                ? (item.blockedReason.trim() === '' ? undefined : item.blockedReason.trim())
                : existing.blockedReason)
          if (nextStatus === 'done' || nextStatus === 'canceled') {
            nextBlockedReason = undefined
          }

          const reopenedFromTerminal = (existing.status === 'done' || existing.status === 'canceled')
            && nextStatus === 'pending'
          const nextDispatch: WorkTaskDispatchMeta | undefined = reopenedFromTerminal
            ? undefined
            : (existing.dispatch !== undefined ? { ...existing.dispatch } : undefined)

          const updated: WorkTask = {
            id: existing.id,
            requirementId: existing.requirementId,
            revision: existing.revision + 1,
            title: nextTitle,
            ...(nextDescription !== undefined ? { description: nextDescription } : {}),
            status: nextStatus,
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
            ...(nextBlockedReason !== undefined ? { blockedReason: nextBlockedReason } : {}),
            ...(existing.handoff !== undefined ? { handoff: existing.handoff } : {}),
            ...(nextDispatch !== undefined ? { dispatch: nextDispatch } : {}),
            createdAt: existing.createdAt,
            updatedAt: now,
          }
          working[existingIndex] = updated
          changedIds.push(existing.id)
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
            throw new HubDomainError('bad-request', 400, 'Task title is required when creating a new task', {
              field: 'title',
            })
          }

          const assignedId = itemId !== undefined && itemId !== ''
            ? itemId
            : allocateNextTaskId(knownIds)
          knownIds.add(assignedId)

          const cleanBlockedReason = item.blockedReason !== undefined && item.blockedReason !== null
            && item.blockedReason.trim() !== ''
            ? item.blockedReason.trim()
            : undefined
          const nextStatus = item.status ?? 'pending'

          const created: WorkTask = {
            id: assignedId,
            requirementId: req.id,
            revision: 1,
            title,
            ...(item.description !== undefined && item.description !== null ? { description: item.description } : {}),
            status: nextStatus,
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
            ...(cleanBlockedReason !== undefined && nextStatus !== 'done' && nextStatus !== 'canceled'
              ? { blockedReason: cleanBlockedReason }
              : {}),
            sessionIds: [],
            createdAt: now,
            updatedAt: now,
          }
          working.push(created)
          changedIds.push(assignedId)
        }
      }

      assertValidTaskDag(working, tasks)
      tasks.splice(0, tasks.length, ...working)
      return { changedIds, wasReadyIds }
    })

    const views = computeTaskViews(persistedTasks)
    const summary = computeTaskSummary(views)
    const changedSet = new Set(meta.changedIds)
    const changedTasks = views.filter(v => changedSet.has(v.id))
    const newlyReadyTasks = views.filter(v => v.ready && !meta.wasReadyIds.has(v.id) && !changedSet.has(v.id))

    const warnings: HubWarning[] = []
    const seenWarn = new Set<string>()
    for (const view of views) {
      for (const w of view.writeScopeWarnings) {
        const key = `${view.id}::${w.taskId}::${w.scope}`
        if (seenWarn.has(key)) continue
        seenWarn.add(key)
        warnings.push({
          code: 'write-scope-overlap',
          params: { taskId: view.id, otherTaskId: w.taskId, scope: w.scope },
          message: `Task ${view.id} overlaps writeScope "${w.scope}" with in-progress task ${w.taskId} ("${w.title}")`,
        })
      }
    }

    this.publishTasksChanged(req.id, views, summary)
    return { tasks: views, summary, warnings, changedTasks, newlyReadyTasks }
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

    // M-3: clear dangling taskId references from sessions belonging to this requirement.
    const snap = this.deps.registry.getSnapshot()
    for (const session of Object.values(snap.sessions)) {
      if (
        session.scope === 'requirement'
        && session.requirementId === req.id
        && session.taskId === input.taskId
      ) {
        const updatedSession = await this.deps.registry.updateSession(session.sessionId, { taskId: null })
        if (updatedSession !== undefined) {
          this.deps.eventBus.publish({ kind: 'session.changed', record: updatedSession })
        }
      }
    }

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
    options?: { callerSessionId?: string; requireRevisionForNonOwner?: boolean },
  ): Promise<HubRpcResultMap['task.handoff']> {
    const req = this.requireRequirement(input.requirementId)
    const summaryText = input.summary.trim()
    if (summaryText === '') {
      throw new HubDomainError('bad-request', 400, 'Handoff summary must not be empty', { field: 'summary' })
    }

    const callerSid = options?.callerSessionId?.trim()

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
      if (
        options?.requireRevisionForNonOwner === true
        && input.expectedRevision === undefined
        && (callerSid === undefined || callerSid === '' || existing.ownerSessionId !== callerSid)
      ) {
        throw new HubDomainError(
          'bad-request',
          400,
          `expectedRevision is required when calling task_handoff from a non-owner session (current revision: ${existing.revision}; re-read with task_ready)`,
          { field: 'expectedRevision', taskId: existing.id, actualRevision: existing.revision },
        )
      }

      if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
        throw new HubDomainError(
          'task-revision-conflict',
          409,
          `Task "${existing.id}" revision conflict: expected ${input.expectedRevision}, actual ${existing.revision}; re-read with task_ready`,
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

      // M-1: handoff status='done' marks done & clears blockedReason;
      // status='blocked' keeps task in_progress and records blockedReason.
      const nextStatus: WorkTaskStatus = input.status === 'done' ? 'done' : 'in_progress'
      const updatedTask: WorkTask = {
        ...existing,
        revision: existing.revision + 1,
        status: nextStatus,
        acceptanceCriteria: nextCriteria,
        sessionIds: nextSessionIds,
        handoff,
        updatedAt: now,
      }
      if (input.status === 'blocked') {
        updatedTask.blockedReason = summaryText
      } else {
        delete updatedTask.blockedReason
      }

      tasks[idx] = updatedTask

      const preliminaryViews = computeTaskViews(tasks)
      const newlyReadyTasks = preliminaryViews.filter(
        v => v.id !== input.taskId && v.ready && !wasReadyIds.has(v.id),
      )

      let callbackPlan: WaveCallbackPlan = { kind: 'none' }
      const dispatchMeta = updatedTask.dispatch
      if (dispatchMeta !== undefined) {
        const bySessionId = dispatchMeta.bySessionId
        if (callerSid !== undefined && callerSid !== '' && callerSid === bySessionId) {
          callbackPlan = { kind: 'skipped', sessionId: bySessionId, reason: 'self-handoff' }
        } else {
          const batchTasks = tasks.filter(
            t => t.dispatch?.batchId === dispatchMeta.batchId && t.dispatch?.bySessionId === bySessionId,
          )
          const unreportedTasks = batchTasks.filter(
            t => isBatchTaskReportable(t) && t.dispatch?.reportedRevision !== t.revision,
          )
          const inFlightTasks = batchTasks.filter(isBatchTaskInFlight)

          const isBlockedTrigger = input.status === 'blocked'
          const isUnlockedTrigger = newlyReadyTasks.length > 0
          const isBatchDrained = inFlightTasks.length === 0

          if (!isBlockedTrigger && !isUnlockedTrigger && !isBatchDrained) {
            callbackPlan = { kind: 'deferred', sessionId: bySessionId }
          } else if (!this.deps.dsh.isPromptDispatchAvailable()) {
            callbackPlan = { kind: 'skipped', sessionId: bySessionId, reason: 'prompt-dispatch-unavailable' }
          } else if (this.deps.registry.getSnapshot().sessions[bySessionId] === undefined) {
            callbackPlan = { kind: 'skipped', sessionId: bySessionId, reason: 'parent-session-not-found' }
          } else if (this.deps.dsh.workspaceRegistry?.archivedSessionIds?.includes(bySessionId) === true) {
            callbackPlan = { kind: 'skipped', sessionId: bySessionId, reason: 'parent-session-archived' }
          } else {
            for (const item of unreportedTasks) {
              if (item.dispatch !== undefined) {
                item.dispatch = {
                  ...item.dispatch,
                  reportedRevision: item.revision,
                }
              }
            }

            const reasons: string[] = []
            if (isBlockedTrigger) {
              reasons.push('有任务卡住')
            }
            if (isUnlockedTrigger) {
              reasons.push('已解锁新下游任务')
            }
            if (isBatchDrained && !isBlockedTrigger) {
              reasons.push(batchTasks.some(isTaskStuck) ? '同批已无进行中任务（仍有任务卡住）' : '批次全部完成')
            }

            callbackPlan = {
              kind: 'send',
              sessionId: bySessionId,
              triggerReasonLabel: reasons.join(' / '),
              reportedTasks: unreportedTasks.map(cloneTask),
              inFlightTasks: inFlightTasks.map(cloneTask),
              newlyReadyTasks,
            }
          }
        }
      }

      const afterViews = computeTaskViews(tasks)
      const updatedView = afterViews.find(v => v.id === input.taskId)!
      const finalNewlyReadyTasks = afterViews.filter(
        v => v.id !== input.taskId && v.ready && !wasReadyIds.has(v.id),
      )

      return { updatedView, newlyReadyTasks: finalNewlyReadyTasks, afterViews, callbackPlan }
    })

    const summary = computeTaskSummary(result.afterViews)
    this.publishTasksChanged(req.id, result.afterViews, summary)

    let parentNotification: TaskHandoffParentNotification | undefined
    const plan = result.callbackPlan
    if (plan.kind === 'deferred') {
      parentNotification = { sessionId: plan.sessionId, status: 'deferred' }
    } else if (plan.kind === 'skipped') {
      parentNotification = { sessionId: plan.sessionId, status: 'skipped', reason: plan.reason }
    } else if (plan.kind === 'send') {
      const text = buildWaveCallbackMessage(
        req,
        plan.triggerReasonLabel,
        plan.reportedTasks,
        plan.inFlightTasks,
        plan.newlyReadyTasks,
        summary,
      )
      try {
        await this.deps.dsh.promptSession({
          sessionId: plan.sessionId,
          text,
          mode: 'queue',
        })
        parentNotification = { sessionId: plan.sessionId, status: 'sent' }
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error)
        this.deps.onWarning?.(
          `Failed to deliver dispatch wave callback to parent session "${plan.sessionId}" for requirement "${req.id}": ${reason}`,
        )
        parentNotification = { sessionId: plan.sessionId, status: 'failed', reason }
      }
    }

    return {
      task: result.updatedView,
      newlyReadyTasks: result.newlyReadyTasks,
      summary,
      ...(parentNotification !== undefined ? { parentNotification } : {}),
    }
  }

  /**
   * Unified task claim primitive used by both `task.dispatch` (human UI / coordinator)
   * and `task_claim` (task / project-focus / derived Agent sessions).
   */
  async claimTask(input: {
    requirementId: string
    taskId: string
    sessionId: string
    expectedRevision?: number
    reassign?: boolean
    publishEvent?: boolean
    dispatch?: { batchId: string; bySessionId: string; dispatchedAt?: number } | null
  }): Promise<{ task: WorkTaskView; summary: RequirementTaskSummary }> {
    const req = this.requireRequirement(input.requirementId)
    const sessionId = input.sessionId.trim()
    if (sessionId === '') {
      throw new HubDomainError('bad-request', 400, 'sessionId is required to claim a task', { field: 'sessionId' })
    }

    const { result } = await this.deps.taskStore.mutateTasks(req, (tasks, now) => {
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
          `Task "${existing.id}" revision conflict: expected ${input.expectedRevision}, actual ${existing.revision}; re-read with task_ready`,
          {
            taskId: existing.id,
            expectedRevision: input.expectedRevision,
            actualRevision: existing.revision,
          },
        )
      }

      if (existing.status === 'done' || existing.status === 'canceled') {
        throw new HubDomainError(
          'task-not-ready',
          409,
          `Task "${existing.id}" is already ${existing.status} and cannot be claimed`,
          { taskId: existing.id, status: existing.status },
        )
      }

      if (existing.status === 'in_progress') {
        if (existing.ownerSessionId === sessionId) {
          // Idempotent self-claim.
          const nextSessionIds = existing.sessionIds.includes(sessionId)
            ? existing.sessionIds
            : [...existing.sessionIds, sessionId]
          if (nextSessionIds !== existing.sessionIds || input.dispatch !== undefined) {
            const nextTask: WorkTask = { ...existing, sessionIds: nextSessionIds, updatedAt: now }
            if (input.dispatch === null) {
              delete nextTask.dispatch
            } else if (input.dispatch !== undefined) {
              nextTask.dispatch = {
                batchId: input.dispatch.batchId,
                bySessionId: input.dispatch.bySessionId,
                dispatchedAt: input.dispatch.dispatchedAt ?? now,
              }
            }
            tasks[idx] = nextTask
          }
          const afterViews = computeTaskViews(tasks)
          return { taskView: afterViews.find(v => v.id === existing.id)!, afterViews }
        }
        if (existing.ownerSessionId !== undefined && input.reassign !== true) {
          throw new HubDomainError(
            'task-already-claimed',
            409,
            `Task "${existing.id}" is already claimed by session "${existing.ownerSessionId}"`,
            { taskId: existing.id, ownerSessionId: existing.ownerSessionId },
          )
        }
      } else {
        // status === 'pending': must be ready unless explicitly reassigning an already-started task.
        const currentView = computeTaskViews(tasks).find(v => v.id === existing.id)!
        if (!currentView.ready) {
          throw new HubDomainError(
            'task-not-ready',
            409,
            currentView.unresolvedBlockers.length > 0
              ? `Task "${existing.id}" is waiting on unresolved blockers: ${currentView.unresolvedBlockers.join(', ')}`
              : `Task "${existing.id}" is currently blocked (${existing.blockedReason ?? 'unknown reason'})`,
            {
              taskId: existing.id,
              unresolvedBlockers: currentView.unresolvedBlockers,
              ...(existing.blockedReason !== undefined ? { blockedReason: existing.blockedReason } : {}),
            },
          )
        }
      }

      const nextSessionIds = existing.sessionIds.includes(sessionId)
        ? existing.sessionIds
        : [...existing.sessionIds, sessionId]
      const nextTask: WorkTask = {
        ...existing,
        status: 'in_progress',
        ownerSessionId: sessionId,
        sessionIds: nextSessionIds,
        revision: existing.revision + 1,
        updatedAt: now,
      }
      delete nextTask.blockedReason
      if (input.dispatch === null) {
        delete nextTask.dispatch
      } else if (input.dispatch !== undefined) {
        nextTask.dispatch = {
          batchId: input.dispatch.batchId,
          bySessionId: input.dispatch.bySessionId,
          dispatchedAt: input.dispatch.dispatchedAt ?? now,
        }
      }
      tasks[idx] = nextTask

      const afterViews = computeTaskViews(tasks)
      return { taskView: afterViews.find(v => v.id === existing.id)!, afterViews }
    })

    // Ensure non-coordinator claiming sessions also carry taskId when missing.
    // Coordinator sessions stay unbound from any single task so they retain coordinator framing.
    const existingSession = this.deps.registry.getSnapshot().sessions[sessionId]
    if (
      existingSession !== undefined
      && existingSession.scope === 'requirement'
      && existingSession.requirementId === req.id
      && existingSession.taskId === undefined
      && normalizeManagedSessionRole(existingSession) !== 'coordinator'
    ) {
      const updatedSession = await this.deps.registry.updateSession(sessionId, { taskId: input.taskId })
      if (updatedSession !== undefined) {
        this.deps.eventBus.publish({ kind: 'session.changed', record: updatedSession })
      }
    }

    const summary = computeTaskSummary(result.afterViews)
    if (input.publishEvent !== false) {
      this.publishTasksChanged(req.id, result.afterViews, summary)
    }
    return { task: result.taskView, summary }
  }

  async dispatchTasks(
    input: HubRpcPayloadMap['task.dispatch'],
    options?: { callerSessionId?: string },
  ): Promise<HubRpcResultMap['task.dispatch']> {
    const req = this.requireRequirement(input.requirementId)
    const rawCallerSessionId = options?.callerSessionId?.trim()
    const effectiveCallerSessionId = rawCallerSessionId !== undefined && rawCallerSessionId !== ''
      ? rawCallerSessionId
      : undefined
    const batchId = effectiveCallerSessionId !== undefined && input.autoPrompt
      ? `batch_${randomUUID().slice(0, 8)}`
      : undefined
    const uniqueTaskIds = [...new Set(input.taskIds.map(id => id.trim()).filter(Boolean))]
    if (uniqueTaskIds.length === 0) {
      throw new HubDomainError('bad-request', 400, 'taskIds must not be empty', { field: 'taskIds' })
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

    const eligibleViews: WorkTaskView[] = []
    const dispatched: TaskDispatchItemResult[] = []
    const failed: TaskDispatchFailure[] = []
    const warnings: HubWarning[] = []

    for (const taskId of uniqueTaskIds) {
      const view = viewById.get(taskId)
      if (view === undefined) {
        failed.push({
          taskId,
          code: 'not-found',
          message: `Task "${taskId}" not found in requirement "${req.id}"`,
          details: { requirementId: req.id, taskId },
        })
        continue
      }

      if (view.status === 'done' || view.status === 'canceled') {
        failed.push({
          taskId,
          code: 'task-not-ready',
          message: `Task "${taskId}" is already ${view.status} and cannot be dispatched`,
          details: { taskId, status: view.status },
        })
        continue
      }

      if (view.status === 'in_progress') {
        if (view.ownerSessionId !== undefined && input.reassign !== true) {
          failed.push({
            taskId,
            code: 'task-already-claimed',
            message: `Task "${taskId}" is already claimed by session "${view.ownerSessionId}"`,
            details: { taskId, ownerSessionId: view.ownerSessionId },
          })
          continue
        }
      } else if (!view.ready) {
        failed.push({
          taskId,
          code: 'task-not-ready',
          message: view.unresolvedBlockers.length > 0
            ? `Task "${taskId}" is waiting on unresolved blockers: ${view.unresolvedBlockers.join(', ')}`
            : `Task "${taskId}" is currently blocked`,
          details: {
            taskId,
            unresolvedBlockers: view.unresolvedBlockers,
            ...(view.blockedReason !== undefined ? { blockedReason: view.blockedReason } : {}),
          },
        })
        continue
      }

      eligibleViews.push(view)
    }

    const batchCollisions = detectBatchWriteScopeCollisions(eligibleViews)
    for (const collision of batchCollisions) {
      const displayScope = collision.scopeA.length >= collision.scopeB.length ? collision.scopeA : collision.scopeB
      warnings.push({
        code: 'write-scope-batch-overlap',
        params: { taskA: collision.taskAId, taskB: collision.taskBId, scope: displayScope },
        message: `Write-scope overlap between ${collision.taskAId} ("${collision.taskATitle}", ${collision.scopeA}) and ${collision.taskBId} ("${collision.taskBTitle}", ${collision.scopeB})`,
      })
    }

    for (const task of eligibleViews) {
      for (const activeWarn of task.writeScopeWarnings) {
        warnings.push({
          code: 'write-scope-overlap',
          params: { taskId: task.id, otherTaskId: activeWarn.taskId, scope: activeWarn.scope },
          message: `Task ${task.id} overlaps writeScope "${activeWarn.scope}" with active task ${activeWarn.taskId} ("${activeWarn.title}")`,
        })
      }
    }

    let mutatedTasks = false

    try {
      for (const task of eligibleViews) {
        const lockKey = `${req.id}::${task.id}`
        if (this.inFlightDispatches.has(lockKey)) {
          failed.push({
            taskId: task.id,
            code: 'task-revision-conflict',
            message: `Task "${task.id}" is already being dispatched concurrently`,
            details: { taskId: task.id },
          })
          continue
        }

        this.inFlightDispatches.add(lockKey)
        try {
          const created = await this.deps.requirementService.createSession(
            {
              requirementId: req.id,
              ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
              taskId: task.id,
            },
            { reuseBlankDraft: !input.autoPrompt, publishTaskEvent: false },
          )

          let record = created.record
          const shouldRecordDispatcher = effectiveCallerSessionId !== undefined && input.autoPrompt
          if (
            record.source !== 'task-dispatch'
            || (shouldRecordDispatcher && record.dispatchedBySessionId !== effectiveCallerSessionId)
          ) {
            const updatedRecord = await this.deps.registry.updateSession(created.sessionId, {
              source: 'task-dispatch',
              taskId: task.id,
              ...(shouldRecordDispatcher ? { dispatchedBySessionId: effectiveCallerSessionId } : {}),
            })
            if (updatedRecord !== undefined) {
              record = updatedRecord
            }
          }

          if (!input.autoPrompt) {
            mutatedTasks = true
            this.deps.eventBus.publish({ kind: 'session.changed', record })
            dispatched.push({
              taskId: task.id,
              sessionId: created.sessionId,
              workspaceId: created.workspaceId,
              prompted: false,
              record,
            })
            continue
          }

          // CAS claim with expectedRevision from pre-flight read before sending prompt.
          const prevStatus = task.status
          const prevOwner = task.ownerSessionId
          const prevDispatch = task.dispatch !== undefined ? { ...task.dispatch } : undefined
          await this.claimTask({
            requirementId: req.id,
            taskId: task.id,
            sessionId: created.sessionId,
            expectedRevision: task.revision,
            ...(input.reassign === true ? { reassign: true } : {}),
            dispatch: batchId !== undefined && effectiveCallerSessionId !== undefined
              ? { batchId, bySessionId: effectiveCallerSessionId }
              : null,
            publishEvent: false,
          })
          mutatedTasks = true

          const promptText = buildTaskDispatchPrompt(req, task, input.customPromptPrefix)
          try {
            await this.deps.dsh.promptSession({
              sessionId: created.sessionId,
              text: promptText,
              mode: 'queue',
            })
          } catch (promptError: unknown) {
            // Keep session linked to the task, but revert task status and dispatch metadata back to pre-dispatch state.
            await this.deps.taskStore.mutateTasks(req, (tasks, now) => {
              const target = tasks.find(t => t.id === task.id)
              if (target === undefined) return
              target.status = prevStatus
              if (prevOwner !== undefined) {
                target.ownerSessionId = prevOwner
              } else {
                delete target.ownerSessionId
              }
              if (prevDispatch !== undefined) {
                target.dispatch = { ...prevDispatch }
              } else {
                delete target.dispatch
              }
              target.revision += 1
              target.updatedAt = now
            })
            this.deps.eventBus.publish({ kind: 'session.changed', record })
            throw promptError
          }

          // S-2: never publish fabricated `runtime` with `active: true`; host uiSession owns live status.
          this.deps.eventBus.publish({ kind: 'session.changed', record })

          dispatched.push({
            taskId: task.id,
            sessionId: created.sessionId,
            workspaceId: created.workspaceId,
            prompted: true,
            record,
          })
        } catch (error: unknown) {
          if (isHubDomainError(error)) {
            failed.push({
              taskId: task.id,
              code: error.code,
              message: error.message,
              ...(error.details !== undefined ? { details: error.details } : {}),
            })
          } else {
            failed.push({
              taskId: task.id,
              code: 'internal-error',
              message: error instanceof Error ? error.message : String(error),
            })
          }
        } finally {
          this.inFlightDispatches.delete(lockKey)
        }
      }
    } finally {
      if (mutatedTasks) {
        try {
          const latestTasks = await this.deps.taskStore.listTasks(req)
          const latestViews = computeTaskViews(latestTasks)
          const latestSummary = computeTaskSummary(latestViews)
          this.publishTasksChanged(req.id, latestViews, latestSummary)
        } catch {
          // Best-effort broadcast if directory disappeared mid-flight.
        }
      }
    }

    return { dispatched, failed, warnings }
  }

  async getReadySummary(
    requirementId: string,
    projectId?: string,
    options?: { includeAll?: boolean },
  ): Promise<{
    readyTasks: WorkTaskView[]
    blockedTasks: WorkTaskView[]
    inProgressTasks: WorkTaskView[]
    allTasks?: WorkTaskView[]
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
        v =>
          (v.status !== 'done' && v.status !== 'canceled' && v.blockedReason !== undefined && v.blockedReason.trim() !== '')
          || (v.status === 'pending' && v.unresolvedBlockers.length > 0),
      ),
      inProgressTasks: scoped.filter(v => v.status === 'in_progress'),
      ...(options?.includeAll === true ? { allTasks: scoped } : {}),
      summary,
    }
  }
}
