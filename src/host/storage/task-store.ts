import { access, copyFile, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { computeTaskSummary, computeTaskViews } from '../../shared/dag.ts'
import {
  HUB_SCHEMA_VERSION,
  type Requirement,
  type RequirementTaskSummary,
  type WorkTask,
  type WorkTaskDispatchMeta,
  type WorkTaskStatus,
} from '../../shared/types.ts'
import type { TaskStoreLike } from '../contracts.ts'
import { HubDomainError } from '../errors.ts'
import { writeFileAtomic } from './shard-store.ts'

const HUB_META_DIR = '.workspace-hub'
const MANIFEST_FILENAME = 'manifest.json'
const TASKS_FILENAME = 'tasks.jsonl'

const VALID_TASK_STATUSES = new Set<string>([
  'pending',
  'in_progress',
  'done',
  'canceled',
])

const LEGACY_TASK_STATUSES = new Set<string>([
  'in_review',
  'blocked',
])

type TaskReadResult =
  | { kind: 'ok'; tasks: WorkTask[]; skippedLines: number; mtimeMs: number; size: number }
  | { kind: 'unavailable'; reason: string }

interface CachedTaskEntry {
  tasks: WorkTask[]
  mtimeMs: number
  size: number
  skippedLines: number
}

function createEmptySummary(unavailable = false): RequirementTaskSummary {
  return {
    total: 0,
    pending: 0,
    ready: 0,
    inProgress: 0,
    done: 0,
    blocked: 0,
    canceled: 0,
    ...(unavailable ? { unavailable: true } : {}),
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

/**
 * Parse and migrate a raw JSONL record into a valid 4-status `WorkTask`.
 * Automatically migrates legacy V2 statuses:
 * - `in_review` -> `done`
 * - `blocked` -> `pending` with `blockedReason` (preserving handoff summary or `(migrated)`)
 */
function parseAndMigrateWorkTask(value: unknown): WorkTask | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || value.id.trim() === '') return undefined
  if (typeof value.requirementId !== 'string' || value.requirementId.trim() === '') return undefined
  if (typeof value.revision !== 'number' || !Number.isFinite(value.revision)) return undefined
  if (typeof value.title !== 'string') return undefined
  if (typeof value.status !== 'string') return undefined
  if (!VALID_TASK_STATUSES.has(value.status) && !LEGACY_TASK_STATUSES.has(value.status)) return undefined
  if (!Array.isArray(value.blockedBy)) return undefined
  if (!Array.isArray(value.writeScopes)) return undefined
  if (!Array.isArray(value.acceptanceCriteria)) return undefined
  if (!Array.isArray(value.sessionIds)) return undefined
  if (typeof value.createdAt !== 'number' || typeof value.updatedAt !== 'number') return undefined

  let status: WorkTaskStatus
  let blockedReason = typeof value.blockedReason === 'string' && value.blockedReason.trim() !== ''
    ? value.blockedReason.trim()
    : undefined

  if (value.status === 'in_review') {
    status = 'done'
  } else if (value.status === 'blocked') {
    status = 'pending'
    if (blockedReason === undefined) {
      const handoff = isRecord(value.handoff) ? value.handoff : undefined
      const summary = typeof handoff?.summary === 'string' && handoff.summary.trim() !== ''
        ? handoff.summary.trim()
        : undefined
      blockedReason = summary ?? '(migrated)'
    }
  } else {
    status = value.status as WorkTaskStatus
  }

  const normalized: WorkTask = {
    ...(value as unknown as WorkTask),
    status,
  }
  if (blockedReason !== undefined) {
    normalized.blockedReason = blockedReason
  } else {
    delete normalized.blockedReason
  }

  if (isRecord(value.dispatch)) {
    const rawBatchId = typeof value.dispatch.batchId === 'string' ? value.dispatch.batchId.trim() : ''
    const rawBySessionId = typeof value.dispatch.bySessionId === 'string' ? value.dispatch.bySessionId.trim() : ''
    const rawDispatchedAt = value.dispatch.dispatchedAt
    const rawReportedRev = value.dispatch.reportedRevision
    if (rawBatchId !== '' && rawBySessionId !== '' && typeof rawDispatchedAt === 'number' && Number.isFinite(rawDispatchedAt)) {
      const dispatch: WorkTaskDispatchMeta = {
        batchId: rawBatchId,
        bySessionId: rawBySessionId,
        dispatchedAt: rawDispatchedAt,
        ...(typeof rawReportedRev === 'number' && Number.isFinite(rawReportedRev)
          ? { reportedRevision: rawReportedRev }
          : {}),
      }
      normalized.dispatch = dispatch
    } else {
      delete normalized.dispatch
    }
  } else {
    delete normalized.dispatch
  }
  return normalized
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
 * - `manifest.json`: exported snapshot of requirement metadata (serialized through the per-requirement queue)
 * - `tasks.jsonl`: single source of truth for `WorkTask` DAG, sorted deterministically by task ID
 */
export class TaskStore implements TaskStoreLike {
  private readonly cache = new Map<string, CachedTaskEntry>()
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

  private enqueue<T>(requirementId: string, operation: () => Promise<T>): Promise<T> {
    let outcome!: T
    let caughtError: unknown
    let failed = false

    const prev = this.queues.get(requirementId) ?? Promise.resolve()
    const next = prev.then(async () => {
      try {
        outcome = await operation()
      } catch (error: unknown) {
        failed = true
        caughtError = error
      }
    })

    const tail = next.catch(() => {})
    this.queues.set(requirementId, tail)

    return next.then(() => {
      if (this.queues.get(requirementId) === tail) {
        this.queues.delete(requirementId)
      }
      if (failed) throw caughtError
      return outcome
    })
  }

  async syncManifest(req: Requirement): Promise<void> {
    await this.enqueue(req.id, async () => {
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
    })
  }

  async listTasks(req: Requirement): Promise<WorkTask[]> {
    const read = await this.readTasksFromDisk(req)
    if (read.kind === 'unavailable') {
      this.summaryCache.set(req.id, createEmptySummary(true))
      throw new HubDomainError(
        'requirement-dir-unavailable',
        409,
        `Requirement "${req.id}" directory or tasks file is unavailable: ${read.reason}`,
        { requirementId: req.id, dirPath: req.dirPath, reason: read.reason },
      )
    }
    this.updateCache(req.id, read)
    return structuredClone(read.tasks)
  }

  getCachedTasks(requirementId: string): WorkTask[] | undefined {
    const cached = this.cache.get(requirementId)
    return cached !== undefined ? structuredClone(cached.tasks) : undefined
  }

  getCachedSummary(requirementId: string): RequirementTaskSummary {
    const cached = this.summaryCache.get(requirementId)
    return cached !== undefined ? { ...cached } : createEmptySummary()
  }

  async preloadSummaries(requirements: readonly Requirement[]): Promise<Record<string, RequirementTaskSummary>> {
    const entries = await Promise.all(
      requirements.map(async (req): Promise<[string, RequirementTaskSummary]> => {
        const read = await this.readTasksFromDisk(req)
        if (read.kind === 'unavailable') {
          const unavailableSummary = createEmptySummary(true)
          this.summaryCache.set(req.id, unavailableSummary)
          return [req.id, { ...unavailableSummary }]
        }
        const summary = this.updateCache(req.id, read)
        return [req.id, { ...summary }]
      }),
    )
    return Object.fromEntries(entries)
  }

  async refreshDirectoryAvailability(
    requirements: readonly Requirement[],
  ): Promise<Record<string, RequirementTaskSummary>> {
    const entries = await Promise.all(
      requirements.map(async (req): Promise<[string, RequirementTaskSummary]> => {
        let dirExists = true
        try {
          await access(req.dirPath)
        } catch {
          dirExists = false
        }
        const summary = await this.markDirectoryAvailability(req, dirExists)
        return [req.id, summary]
      }),
    )
    return Object.fromEntries(entries)
  }

  async markDirectoryAvailability(req: Requirement, dirExists: boolean): Promise<RequirementTaskSummary> {
    if (!dirExists) {
      const unavailableSummary = createEmptySummary(true)
      this.summaryCache.set(req.id, unavailableSummary)
      return { ...unavailableSummary }
    }
    const existing = this.summaryCache.get(req.id)
    if (existing !== undefined && existing.unavailable !== true) {
      return { ...existing }
    }
    const read = await this.readTasksFromDisk(req)
    if (read.kind === 'unavailable') {
      const unavailableSummary = createEmptySummary(true)
      this.summaryCache.set(req.id, unavailableSummary)
      return { ...unavailableSummary }
    }
    const summary = this.updateCache(req.id, read)
    return { ...summary }
  }

  async mutateTasks<T>(
    req: Requirement,
    fn: (tasks: WorkTask[], now: number) => T | Promise<T>,
  ): Promise<{ result: T; tasks: WorkTask[] }> {
    return this.enqueue(req.id, async () => {
      const tasksPath = getTasksPath(req.dirPath)

      // Always verify requirement dir & check on-disk mtime/size before mutating.
      let diskMtimeMs = 0
      let diskSize = 0
      try {
        await access(req.dirPath)
      } catch (error: unknown) {
        const reason = String(error)
        this.summaryCache.set(req.id, createEmptySummary(true))
        throw new HubDomainError(
          'requirement-dir-unavailable',
          409,
          `Requirement "${req.id}" directory "${req.dirPath}" is unavailable: ${reason}`,
          { requirementId: req.id, dirPath: req.dirPath, reason },
        )
      }

      try {
        const info = await stat(tasksPath)
        diskMtimeMs = info.mtimeMs
        diskSize = info.size
      } catch (error: unknown) {
        if (getErrorCode(error) !== 'ENOENT') {
          const reason = String(error)
          this.summaryCache.set(req.id, createEmptySummary(true))
          throw new HubDomainError(
            'requirement-dir-unavailable',
            409,
            `Failed to stat "${tasksPath}": ${reason}`,
            { requirementId: req.id, dirPath: req.dirPath, reason },
          )
        }
      }

      let activeEntry = this.cache.get(req.id)
      const cacheStale = activeEntry === undefined
        || activeEntry.mtimeMs !== diskMtimeMs
        || activeEntry.size !== diskSize

      if (cacheStale || activeEntry === undefined) {
        const read = await this.readTasksFromDisk(req)
        if (read.kind === 'unavailable') {
          this.summaryCache.set(req.id, createEmptySummary(true))
          throw new HubDomainError(
            'requirement-dir-unavailable',
            409,
            `Requirement "${req.id}" tasks file is unavailable: ${read.reason}`,
            { requirementId: req.id, dirPath: req.dirPath, reason: read.reason },
          )
        }
        this.updateCache(req.id, read)
        activeEntry = {
          tasks: structuredClone(read.tasks),
          mtimeMs: read.mtimeMs,
          size: read.size,
          skippedLines: read.skippedLines,
        }
      }

      const draft = structuredClone(activeEntry.tasks)
      const result = await fn(draft, this.now())

      // Preserve the original file before overwriting when corrupted lines were skipped during read.
      if (activeEntry.skippedLines > 0) {
        const backupPath = `${tasksPath}.corrupt-${this.now()}`
        try {
          await copyFile(tasksPath, backupPath)
          this.onWarning?.(
            `Backed up "${tasksPath}" (with ${activeEntry.skippedLines} skipped line(s)) to "${backupPath}" before rewriting.`,
          )
        } catch (error: unknown) {
          this.onWarning?.(`Failed to back up corrupted "${tasksPath}" to "${backupPath}": ${String(error)}`)
        }
      }

      draft.sort((a, b) => compareTaskIds(a.id, b.id))
      const serialized = draft.length > 0
        ? `${draft.map(task => JSON.stringify(task)).join('\n')}\n`
        : ''
      await writeFileAtomic(tasksPath, serialized, {
        ...(this.onWarning !== undefined ? { onWarning: this.onWarning } : {}),
      })

      let nextMtimeMs = this.now()
      let nextSize = Buffer.byteLength(serialized, 'utf8')
      try {
        const afterStat = await stat(tasksPath)
        nextMtimeMs = afterStat.mtimeMs
        nextSize = afterStat.size
      } catch {
        // Fallback to estimated values if immediate stat fails.
      }

      this.updateCache(req.id, {
        kind: 'ok',
        tasks: draft,
        skippedLines: 0,
        mtimeMs: nextMtimeMs,
        size: nextSize,
      })

      return { result, tasks: structuredClone(draft) }
    })
  }

  evictCache(requirementId: string): void {
    this.cache.delete(requirementId)
    this.summaryCache.delete(requirementId)
  }

  private updateCache(
    requirementId: string,
    read: Extract<TaskReadResult, { kind: 'ok' }>,
  ): RequirementTaskSummary {
    const cloned = structuredClone(read.tasks)
    this.cache.set(requirementId, {
      tasks: cloned,
      mtimeMs: read.mtimeMs,
      size: read.size,
      skippedLines: read.skippedLines,
    })
    const summary = computeTaskSummary(computeTaskViews(cloned))
    this.summaryCache.set(requirementId, summary)
    return summary
  }

  private async readTasksFromDisk(req: Requirement): Promise<TaskReadResult> {
    try {
      await access(req.dirPath)
    } catch (error: unknown) {
      const reason = String(error)
      this.onWarning?.(
        `Requirement "${req.id}" directory "${req.dirPath}" is unavailable (${reason}).`,
      )
      return { kind: 'unavailable', reason }
    }

    const tasksPath = getTasksPath(req.dirPath)
    let raw: string
    let mtimeMs = 0
    let size = 0
    try {
      const [content, fileStat] = await Promise.all([
        readFile(tasksPath, 'utf8'),
        stat(tasksPath),
      ])
      raw = content
      mtimeMs = fileStat.mtimeMs
      size = fileStat.size
    } catch (error: unknown) {
      if (getErrorCode(error) === 'ENOENT') {
        return { kind: 'ok', tasks: [], skippedLines: 0, mtimeMs: 0, size: 0 }
      }
      const reason = String(error)
      this.onWarning?.(`Failed to read "${tasksPath}" (${reason}).`)
      return { kind: 'unavailable', reason }
    }

    const byId = new Map<string, WorkTask>()
    let skippedLines = 0
    const lines = raw.replace(/\r\n/g, '\n').split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!.trim()
      if (line === '') continue
      try {
        const parsed: unknown = JSON.parse(line)
        const task = parseAndMigrateWorkTask(parsed)
        if (task === undefined) {
          skippedLines += 1
          this.onWarning?.(`Skipped malformed WorkTask record at ${tasksPath}:${i + 1}`)
          continue
        }
        byId.set(task.id, task)
      } catch (error: unknown) {
        skippedLines += 1
        this.onWarning?.(`Skipped corrupted JSONL line at ${tasksPath}:${i + 1}: ${String(error)}`)
      }
    }

    const tasks = [...byId.values()]
    tasks.sort((a, b) => compareTaskIds(a.id, b.id))
    return { kind: 'ok', tasks, skippedLines, mtimeMs, size }
  }
}
