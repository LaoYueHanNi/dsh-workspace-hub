import type {
  RequirementTaskSummary,
  WorkTask,
  WorkTaskView,
  WorkTaskWriteScopeWarning,
} from './types.ts'

export type TaskDagValidationResult =
  | { ok: true }
  | {
      ok: false
      reason: 'duplicate-id' | 'self-loop' | 'missing-blocker' | 'canceled-blocker' | 'cycle'
      message: string
      taskId: string
      blockerId?: string
      cyclePath?: string[]
    }

export interface BatchWriteScopeCollision {
  taskAId: string
  taskATitle: string
  taskBId: string
  taskBTitle: string
  scopeA: string
  scopeB: string
}

export interface ValidateTaskDagOptions {
  /**
   * Previous task list before the current mutation.
   * When provided, pre-existing edges pointing to a `canceled` blocker are allowed,
   * while newly added edges pointing to a `canceled` blocker are still rejected.
   */
  previous?: readonly WorkTask[]
}

/**
 * Validate a requirement's task list as a strict Directed Acyclic Graph (DAG):
 * - Rejects duplicate task IDs.
 * - Rejects self-loops (`task.id` in `task.blockedBy`).
 * - Rejects missing blockers and newly added blockers whose status is `canceled`.
 * - Runs three-color DFS cycle detection and reports the exact cycle path when found.
 */
export function validateTaskDag(
  tasks: readonly WorkTask[],
  options?: ValidateTaskDagOptions,
): TaskDagValidationResult {
  const taskMap = new Map<string, WorkTask>()
  for (const task of tasks) {
    if (taskMap.has(task.id)) {
      return {
        ok: false,
        reason: 'duplicate-id',
        taskId: task.id,
        message: `Duplicate task ID "${task.id}"`,
      }
    }
    taskMap.set(task.id, task)
  }

  const prevBlockersByTask = options?.previous !== undefined
    ? new Map(options.previous.map(t => [t.id, new Set(t.blockedBy)]))
    : undefined

  for (const task of tasks) {
    const prevBlockers = prevBlockersByTask?.get(task.id)
    for (const blockerId of task.blockedBy) {
      if (blockerId === task.id) {
        return {
          ok: false,
          reason: 'self-loop',
          taskId: task.id,
          blockerId,
          cyclePath: [task.id, task.id],
          message: `Task "${task.id}" cannot depend on itself`,
        }
      }
      const blocker = taskMap.get(blockerId)
      if (blocker === undefined) {
        return {
          ok: false,
          reason: 'missing-blocker',
          taskId: task.id,
          blockerId,
          message: `Task "${task.id}" references missing blocker "${blockerId}"`,
        }
      }
      if (blocker.status === 'canceled' && !prevBlockers?.has(blockerId)) {
        return {
          ok: false,
          reason: 'canceled-blocker',
          taskId: task.id,
          blockerId,
          message: `Task "${task.id}" cannot depend on canceled blocker "${blockerId}"`,
        }
      }
    }
  }

  // Three-color DFS: 0 = unvisited, 1 = visiting (in stack), 2 = done.
  const color = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []

  const dfs = (id: string): string[] | undefined => {
    color.set(id, 1)
    stack.push(id)

    const task = taskMap.get(id)
    if (task !== undefined) {
      for (const blockerId of task.blockedBy) {
        const state = color.get(blockerId) ?? 0
        if (state === 1) {
          const startIdx = stack.indexOf(blockerId)
          return [...stack.slice(startIdx), blockerId]
        }
        if (state === 0) {
          const cycle = dfs(blockerId)
          if (cycle !== undefined) return cycle
        }
      }
    }

    stack.pop()
    color.set(id, 2)
    return undefined
  }

  for (const task of tasks) {
    if ((color.get(task.id) ?? 0) !== 0) continue
    const cyclePath = dfs(task.id)
    if (cyclePath !== undefined) {
      return {
        ok: false,
        reason: 'cycle',
        taskId: cyclePath[0]!,
        cyclePath,
        message: `Task dependency cycle detected: ${cyclePath.join(' -> ')}`,
      }
    }
  }

  return { ok: true }
}

/**
 * Normalize a relative write-scope path for segment-boundary prefix comparison.
 * - Converts backslashes to forward slashes and collapses repeated slashes.
 * - Strips leading `./` and leading/trailing slashes; root-level `.` or `/` maps to `.`.
 */
export function normalizeWriteScope(scope: string): string {
  const trimmed = scope.trim()
  if (trimmed === '') return ''

  const slashed = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  if (slashed === '.' || slashed === '/' || slashed === './') return '.'

  const rawSegments = slashed.split('/')
  const segments: string[] = []
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue
    segments.push(seg)
  }

  if (segments.length === 0) return '.'
  return segments.join('/')
}

/**
 * Returns true when two normalized write scopes overlap along directory segment boundaries
 * (e.g. `src/api` overlaps `src/api/auth`, while `src/api` does not overlap `src/api-v2`).
 */
export function writeScopesOverlap(a: string, b: string): boolean {
  const na = normalizeWriteScope(a)
  const nb = normalizeWriteScope(b)
  if (na === '' || nb === '') return false
  if (na === '.' || nb === '.') return true
  if (na === nb) return true
  return na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`)
}

function projectsCanCollide(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return true
  return a === b
}

function isTerminalTaskStatus(status: WorkTask['status']): boolean {
  return status === 'done' || status === 'canceled'
}

/**
 * Compute derived task views (`ready`, `unresolvedBlockers`, `writeScopeWarnings`).
 * Write-scope warnings compare each non-terminal task only against other `in_progress`
 * tasks in the same requirement that share a compatible `projectId`.
 */
export function computeTaskViews(tasks: readonly WorkTask[]): WorkTaskView[] {
  const taskById = new Map<string, WorkTask>()
  for (const task of tasks) {
    taskById.set(task.id, task)
  }

  const inProgressTasks = tasks.filter(task => task.status === 'in_progress' && task.writeScopes.length > 0)

  return tasks.map((task): WorkTaskView => {
    const unresolvedBlockers: string[] = []
    const canceledBlockers: string[] = []
    const seenBlockers = new Set<string>()
    for (const blockerId of task.blockedBy) {
      if (seenBlockers.has(blockerId)) continue
      seenBlockers.add(blockerId)
      const blocker = taskById.get(blockerId)
      if (blocker === undefined) {
        unresolvedBlockers.push(blockerId)
      } else if (blocker.status === 'canceled') {
        canceledBlockers.push(blockerId)
      } else if (blocker.status !== 'done') {
        unresolvedBlockers.push(blockerId)
      }
    }

    const hasBlockedReason = task.blockedReason !== undefined && task.blockedReason.trim() !== ''
    const ready = task.status === 'pending' && !hasBlockedReason && unresolvedBlockers.length === 0
    const writeScopeWarnings: WorkTaskWriteScopeWarning[] = []

    if (!isTerminalTaskStatus(task.status) && task.writeScopes.length > 0) {
      const seenWarningKey = new Set<string>()
      for (const other of inProgressTasks) {
        if (other.id === task.id) continue
        if (!projectsCanCollide(task.projectId, other.projectId)) continue

        for (const myScope of task.writeScopes) {
          const normMy = normalizeWriteScope(myScope)
          if (normMy === '') continue
          for (const otherScope of other.writeScopes) {
            if (!writeScopesOverlap(normMy, otherScope)) continue
            const normOther = normalizeWriteScope(otherScope)
            const displayScope = normMy.length >= normOther.length ? normMy : normOther
            const key = `${other.id}::${displayScope}`
            if (seenWarningKey.has(key)) continue
            seenWarningKey.add(key)
            writeScopeWarnings.push({
              taskId: other.id,
              title: other.title,
              scope: displayScope,
            })
          }
        }
      }
    }

    return {
      ...task,
      ready,
      unresolvedBlockers,
      canceledBlockers,
      writeScopeWarnings,
    }
  })
}

/** Aggregate compact status and ready counters for a requirement's derived task views. */
export function computeTaskSummary(views: readonly WorkTaskView[]): RequirementTaskSummary {
  let pending = 0
  let ready = 0
  let inProgress = 0
  let done = 0
  let blocked = 0
  let canceled = 0

  for (const view of views) {
    const isStuck = view.blockedReason !== undefined && view.blockedReason.trim() !== ''
    switch (view.status) {
      case 'pending':
        pending += 1
        if (view.ready) ready += 1
        if (isStuck) blocked += 1
        break
      case 'in_progress':
        inProgress += 1
        if (isStuck) blocked += 1
        break
      case 'done':
        done += 1
        break
      case 'canceled':
        canceled += 1
        break
    }
  }

  return {
    total: views.length,
    pending,
    ready,
    inProgress,
    done,
    blocked,
    canceled,
  }
}

/**
 * Partition tasks into deterministic topological layers (Kahn's algorithm)
 * for direct layered layout in the live DAG PlanDiagramView.
 * Any remaining cyclic nodes (defensive fallback) are appended in a final layer.
 */
export function computeTopologicalLayers(views: readonly WorkTaskView[]): WorkTaskView[][] {
  if (views.length === 0) return []

  const indexById = new Map<string, number>()
  const viewById = new Map<string, WorkTaskView>()
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()

  views.forEach((view, idx) => {
    indexById.set(view.id, idx)
    viewById.set(view.id, view)
    inDegree.set(view.id, 0)
    dependents.set(view.id, [])
  })

  for (const view of views) {
    const seenDeps = new Set<string>()
    for (const blockerId of view.blockedBy) {
      if (blockerId === view.id || seenDeps.has(blockerId) || !viewById.has(blockerId)) continue
      seenDeps.add(blockerId)
      inDegree.set(view.id, (inDegree.get(view.id) ?? 0) + 1)
      dependents.get(blockerId)!.push(view.id)
    }
  }

  const layers: WorkTaskView[][] = []
  const placed = new Set<string>()
  let frontier: string[] = views
    .filter(view => (inDegree.get(view.id) ?? 0) === 0)
    .map(view => view.id)

  while (frontier.length > 0) {
    frontier.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0))
    const layer: WorkTaskView[] = []
    const nextFrontier: string[] = []

    for (const id of frontier) {
      if (placed.has(id)) continue
      placed.add(id)
      const view = viewById.get(id)
      if (view !== undefined) layer.push(view)

      for (const depId of dependents.get(id) ?? []) {
        const remaining = (inDegree.get(depId) ?? 0) - 1
        inDegree.set(depId, remaining)
        if (remaining === 0 && !placed.has(depId)) {
          nextFrontier.push(depId)
        }
      }
    }

    if (layer.length > 0) layers.push(layer)
    frontier = nextFrontier
  }

  const leftovers = views.filter(view => !placed.has(view.id))
  if (leftovers.length > 0) {
    layers.push(leftovers)
  }

  return layers
}

/**
 * Pairwise pre-flight collision detection for batch Fan-Out dispatch.
 * Reports every overlapping `writeScopes` pair among tasks sharing a compatible `projectId`.
 */
export function detectBatchWriteScopeCollisions(
  tasks: readonly WorkTaskView[],
): BatchWriteScopeCollision[] {
  const collisions: BatchWriteScopeCollision[] = []
  const seenKeys = new Set<string>()

  for (let i = 0; i < tasks.length; i += 1) {
    const taskA = tasks[i]!
    if (taskA.writeScopes.length === 0) continue

    for (let j = i + 1; j < tasks.length; j += 1) {
      const taskB = tasks[j]!
      if (taskB.writeScopes.length === 0) continue
      if (!projectsCanCollide(taskA.projectId, taskB.projectId)) continue

      for (const rawA of taskA.writeScopes) {
        const scopeA = normalizeWriteScope(rawA)
        if (scopeA === '') continue
        for (const rawB of taskB.writeScopes) {
          const scopeB = normalizeWriteScope(rawB)
          if (scopeB === '') continue
          if (!writeScopesOverlap(scopeA, scopeB)) continue

          const dedupKey = `${taskA.id}::${taskB.id}::${scopeA}::${scopeB}`
          if (seenKeys.has(dedupKey)) continue
          seenKeys.add(dedupKey)
          collisions.push({
            taskAId: taskA.id,
            taskATitle: taskA.title,
            taskBId: taskB.id,
            taskBTitle: taskB.title,
            scopeA,
            scopeB,
          })
        }
      }
    }
  }

  return collisions
}
