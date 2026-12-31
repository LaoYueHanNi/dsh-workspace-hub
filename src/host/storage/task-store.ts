import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { computeTaskSummary, computeTaskViews } from '../../shared/dag.ts'
import {
  HUB_SCHEMA_VERSION,
  type Requirement,
  type RequirementTaskSummary,
  type WorkTask,
} from '../../shared/types.ts'
import type { TaskStoreLike } from '../contracts.ts'
import { writeFileAtomic } from './shard-store.ts'

const HUB_META_DIR = '.workspace-hub'
const MANIFEST_FILENAME = 'manifest.json'
const TASKS_FILENAME = 'tasks.jsonl'

const VALID_TASK_STATUSES = new Set<string>([
  'pending',
  'in_progress',
  'in_review',
  'done',
  'blocked',
  'canceled',
])

function createEmptySummary(): RequirementTaskSummary {
  return {
    total: 0,
    pending: 0,
    ready: 0,
    inProgress: 0,
    inReview: 0,
    done: 0,
    blocked: 0,
    canceled: 0,
  }
}

function getErrorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Natural ordering for task IDs (`T-1`, `T-2`, `T-10`, ...) so `tasks.jsonl`
 * stays deterministic and Git-friendly across rewrites.
 */
export function compareTaskIds(a: string, b: string): number {
  const ma = /^([A-Za-z_-]+?)(\d+)$/.exec(a)
  const mb = /^([A-Za-z_-]+?)(\d+)$/.exec(b)
  if (ma !== null && mb !== null && ma[1] === mb[1]) {
    const diff = Number(ma[2]) - Number(mb[2])
    if (diff !== 0) return diff
  }
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

function isValidWorkTask(value: unknown): value is WorkTask {
  if (!isRecord(value)) return false
  if (typeof value.id !== 'string' || value.id.trim() === '') return false
  if (typeof value.requirementId !== 'string' || value.requirementId.trim() === '') return false
  if (typeof value.revision !== 'number' || !Number.isFinite(value.revision)) return false
  if (typeof value.title !== 'string') return false
  if (typeof value.status !== 'string' || !VALID_TASK_STATUSES.has(value.status)) return false
  if (!Array.isArray(value.blockedBy)) return false
  if (!Array.isArray(value.writeScopes)) return false
  if (!Array.isArray(value.acceptanceCriteria)) return false
  if (!Array.isArray(value.sessionIds)) return false
  if (typeof value.createdAt !== 'number' || typeof value.updatedAt !== 'number') return false
  return true
}

function getManifestPath(reqDir: string): string {
  return join(reqDir, HUB_META_DIR, MANIFEST_FILENAME)
}

function getTasksPath(reqDir: string): string {
  return join(reqDir, HUB_META_DIR, TASKS_FILENAME)
}

export interface TaskStoreOptions {
  onWarning?: (msg: string) => void
  now?: () => number
}

/**
 * Local-first per-requirement storage under `<reqDir>/.workspace-hub/`:
 * - `manifest.json`: atomic snapshot of requirement metadata
 * - `tasks.jsonl`: single source of truth for `WorkTask` DAG, sorted deterministically by task ID
 */
export class TaskStore implements TaskStoreLike {
  private readonly cache = new Map<string, WorkTask[]>()
  private readonly summaryCache = new Map<string, RequirementTaskSummary>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly onWarning?: (msg: string) => void
  private readonly now: () => number

  constructor(options?: TaskStoreOptions) {
    if (options?.onWarning !== undefined) {
      this.onWarning = options.onWarning
    }
    this.now = options?.now ?? (() => Date.now())
  }

  async syncManifest(req: Requirement): Promise<void> {
    const manifest = {
      version: HUB_SCHEMA_VERSION,
      id: req.id,
      panelId: req.panelId,
      title: req.title,
      ...(req.description !== undefined ? { description: req.description } : {}),
      status: req.status,
      ...(req.priority !== undefined ? { priority: req.priority } : {}),
      ...(req.tags !== undefined ? { tags: req.tags } : {}),
      dirPath: req.dirPath,
      workspaceId: req.workspaceId,
      projects: req.projects,
      worktreeMode: req.worktreeMode,
      planArtifacts: req.planArtifacts,
      createdAt: req.createdAt,
      updatedAt: req.updatedAt,
      ...(req.completedAt !== undefined ? { completedAt: req.completedAt } : {}),
    }

    const manifestPath = getManifestPath(req.dirPath)
    try {
      await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
        ...(this.onWarning !== undefined ? { onWarning: this.onWarning } : {}),
      })
    } catch (error: unknown) {
      this.onWarning?.(`Failed to sync requirement manifest "${manifestPath}": ${String(error)}`)
    }
  }

  async listTasks(req: Requirement): Promise<WorkTask[]> {
    const loaded = await this.readTasksFromDisk(req)
    this.updateCache(req.id, loaded)
    return structuredClone(loaded)
  }

  getCachedTasks(requirementId: string): WorkTask[] | undefined {
    const cached = this.cache.get(requirementId)
    return cached !== undefined ? structuredClone(cached) : undefined
  }

  getCachedSummary(requirementId: string): RequirementTaskSummary {
    const cached = this.summaryCache.get(requirementId)
    return cached !== undefined ? { ...cached } : createEmptySummary()
  }

  async preloadSummaries(requirements: readonly Requirement[]): Promise<Record<string, RequirementTaskSummary>> {
    const entries = await Promise.all(
      requirements.map(async (req): Promise<[string, RequirementTaskSummary]> => {
        const tasks = await this.readTasksFromDisk(req)
        const summary = this.updateCache(req.id, tasks)
        return [req.id, { ...summary }]
      }),
    )
    return Object.fromEntries(entries)
  }

  async mutateTasks<T>(
    req: Requirement,
    fn: (tasks: WorkTask[], now: number) => T | Promise<T>,
  ): Promise<{ result: T; tasks: WorkTask[] }> {
    let result!: T
    let savedTasks: WorkTask[] = []
    let caughtError: unknown
    let failed = false

    const prev = this.queues.get(req.id) ?? Promise.resolve()
    const next = prev.then(async () => {
      const current = this.cache.get(req.id) ?? await this.readTasksFromDisk(req)
      const draft = structuredClone(current)
      try {
        result = await fn(draft, this.now())
      } catch (error: unknown) {
        failed = true
        caughtError = error
        return
      }

      draft.sort((a, b) => compareTaskIds(a.id, b.id))
      const serialized = draft.length > 0
        ? `${draft.map(task => JSON.stringify(task)).join('\n')}\n`
        : ''
      await writeFileAtomic(getTasksPath(req.dirPath), serialized, {
        ...(this.onWarning !== undefined ? { onWarning: this.onWarning } : {}),
      })
      this.updateCache(req.id, draft)
      savedTasks = structuredClone(draft)
    })

    const tail = next.catch(() => {})
    this.queues.set(req.id, tail)
    await next
    if (this.queues.get(req.id) === tail) {
      this.queues.delete(req.id)
    }

    if (failed) throw caughtError
    return { result, tasks: savedTasks }
  }

  evictCache(requirementId: string): void {
    this.cache.delete(requirementId)
    this.summaryCache.delete(requirementId)
  }

  private updateCache(requirementId: string, tasks: WorkTask[]): RequirementTaskSummary {
    const cloned = structuredClone(tasks)
    this.cache.set(requirementId, cloned)
    const summary = computeTaskSummary(computeTaskViews(cloned))
    this.summaryCache.set(requirementId, summary)
    return summary
  }

  private async readTasksFromDisk(req: Requirement): Promise<WorkTask[]> {
    try {
      await access(req.dirPath)
    } catch (error: unknown) {
      this.onWarning?.(
        `Requirement "${req.id}" directory "${req.dirPath}" is unavailable (${String(error)}); returning empty task list.`,
      )
      return []
    }

    const tasksPath = getTasksPath(req.dirPath)
    let raw: string
    try {
      raw = await readFile(tasksPath, 'utf8')
    } catch (error: unknown) {
      if (getErrorCode(error) === 'ENOENT') {
        return []
      }
      this.onWarning?.(`Failed to read "${tasksPath}" (${String(error)}); returning empty task list.`)
      return []
    }

    const byId = new Map<string, WorkTask>()
    const lines = raw.replace(/\r\n/g, '\n').split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!.trim()
      if (line === '') continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (!isValidWorkTask(parsed)) {
          this.onWarning?.(`Skipped malformed WorkTask record at ${tasksPath}:${i + 1}`)
          continue
        }
        byId.set(parsed.id, parsed)
      } catch (error: unknown) {
        this.onWarning?.(`Skipped corrupted JSONL line at ${tasksPath}:${i + 1}: ${String(error)}`)
      }
    }

    const tasks = [...byId.values()]
    tasks.sort((a, b) => compareTaskIds(a.id, b.id))
    return tasks
  }
}
