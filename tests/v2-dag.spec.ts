import { describe, expect, it } from 'vitest'
import {
  computeTaskSummary,
  computeTaskViews,
  computeTopologicalLayers,
  detectBatchWriteScopeCollisions,
  normalizeWriteScope,
  validateTaskDag,
  writeScopesOverlap,
} from '../src/shared/dag.ts'
import type { WorkTask } from '../src/shared/types.ts'

function makeTask(overrides: Partial<WorkTask> & { id: string }): WorkTask {
  return {
    requirementId: 'req-1',
    revision: 1,
    title: `Task ${overrides.id}`,
    status: 'pending',
    blockedBy: [],
    writeScopes: [],
    acceptanceCriteria: [],
    sessionIds: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

describe('v2 DAG algorithms', () => {
  describe('validateTaskDag', () => {
    it('accepts an empty or acyclic diamond DAG', () => {
      expect(validateTaskDag([])).toEqual({ ok: true })
      const tasks = [
        makeTask({ id: 'T-1', status: 'done' }),
        makeTask({ id: 'T-2', blockedBy: ['T-1'] }),
        makeTask({ id: 'T-3', blockedBy: ['T-1'] }),
        makeTask({ id: 'T-4', blockedBy: ['T-2', 'T-3'] }),
      ]
      expect(validateTaskDag(tasks)).toEqual({ ok: true })
    })

    it('rejects duplicate task IDs', () => {
      const res = validateTaskDag([makeTask({ id: 'T-1' }), makeTask({ id: 'T-1' })])
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.reason).toBe('duplicate-id')
        expect(res.taskId).toBe('T-1')
      }
    })

    it('rejects self-loops with explicit cyclePath', () => {
      const res = validateTaskDag([makeTask({ id: 'T-1', blockedBy: ['T-1'] })])
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.reason).toBe('self-loop')
        expect(res.cyclePath).toEqual(['T-1', 'T-1'])
      }
    })

    it('detects 2-node and 3-node cycles with exact cycle paths', () => {
      const twoNode = validateTaskDag([
        makeTask({ id: 'T-1', blockedBy: ['T-2'] }),
        makeTask({ id: 'T-2', blockedBy: ['T-1'] }),
      ])
      expect(twoNode.ok).toBe(false)
      if (!twoNode.ok) {
        expect(twoNode.reason).toBe('cycle')
        expect(twoNode.cyclePath).toEqual(['T-1', 'T-2', 'T-1'])
      }

      const threeNode = validateTaskDag([
        makeTask({ id: 'T-0' }),
        makeTask({ id: 'T-1', blockedBy: ['T-2'] }),
        makeTask({ id: 'T-2', blockedBy: ['T-3'] }),
        makeTask({ id: 'T-3', blockedBy: ['T-1'] }),
      ])
      expect(threeNode.ok).toBe(false)
      if (!threeNode.ok) {
        expect(threeNode.reason).toBe('cycle')
        expect(threeNode.cyclePath).toEqual(['T-1', 'T-2', 'T-3', 'T-1'])
      }
    })

    it('rejects missing or canceled blockers', () => {
      const missing = validateTaskDag([makeTask({ id: 'T-1', blockedBy: ['T-99'] })])
      expect(missing.ok).toBe(false)
      if (!missing.ok) {
        expect(missing.reason).toBe('missing-blocker')
        expect(missing.blockerId).toBe('T-99')
      }

      const canceled = validateTaskDag([
        makeTask({ id: 'T-1', status: 'canceled' }),
        makeTask({ id: 'T-2', blockedBy: ['T-1'] }),
      ])
      expect(canceled.ok).toBe(false)
      if (!canceled.ok) {
        expect(canceled.reason).toBe('canceled-blocker')
        expect(canceled.blockerId).toBe('T-1')
      }
    })
  })

  describe('normalizeWriteScope & writeScopesOverlap', () => {
    it('normalizes slashes, leading ./, and root indicators', () => {
      expect(normalizeWriteScope('  ./src\\api//auth/  ')).toBe('src/api/auth')
      expect(normalizeWriteScope('/src/api/')).toBe('src/api')
      expect(normalizeWriteScope('.')).toBe('.')
      expect(normalizeWriteScope('/')).toBe('.')
      expect(normalizeWriteScope('./')).toBe('.')
      expect(normalizeWriteScope('   ')).toBe('')
    })

    it('checks overlap strictly along directory segment boundaries', () => {
      expect(writeScopesOverlap('src/api', 'src/api/auth')).toBe(true)
      expect(writeScopesOverlap('./src/api/', 'src\\api\\auth\\login.ts')).toBe(true)
      expect(writeScopesOverlap('src/api', 'src/api')).toBe(true)
      expect(writeScopesOverlap('src/api', 'src/api-v2')).toBe(false)
      expect(writeScopesOverlap('src/api-v2', 'src/api')).toBe(false)
      expect(writeScopesOverlap('.', 'src/web')).toBe(true)
      expect(writeScopesOverlap('', 'src/web')).toBe(false)
    })
  })

  describe('computeTaskViews & computeTaskSummary', () => {
    it('computes ready, unresolvedBlockers, writeScopeWarnings, and summary accurately', () => {
      const tasks: WorkTask[] = [
        makeTask({ id: 'T-1', status: 'done', projectId: 'proj-api', writeScopes: ['src/api'] }),
        makeTask({
          id: 'T-2',
          status: 'in_progress',
          projectId: 'proj-api',
          blockedBy: ['T-1'],
          writeScopes: ['src/api/auth'],
        }),
        makeTask({
          id: 'T-3',
          status: 'pending',
          projectId: 'proj-api',
          blockedBy: ['T-1'],
          writeScopes: ['src/api/auth/jwt.ts'],
        }),
        makeTask({
          id: 'T-4',
          status: 'pending',
          projectId: 'proj-web',
          blockedBy: ['T-1'],
          writeScopes: ['src/api/auth'],
        }),
        makeTask({
          id: 'T-5',
          status: 'pending',
          blockedBy: ['T-2'],
          writeScopes: ['src/api'],
        }),
        makeTask({ id: 'T-6', status: 'in_review', projectId: 'proj-api', writeScopes: ['src/api-v2'] }),
        makeTask({ id: 'T-7', status: 'blocked', blockedBy: ['T-2'] }),
        makeTask({ id: 'T-8', status: 'canceled', projectId: 'proj-api', writeScopes: ['src/api/auth'] }),
      ]

      const views = computeTaskViews(tasks)
      const byId = new Map(views.map(v => [v.id, v]))

      // Done task has no warnings and is not ready.
      expect(byId.get('T-1')!.ready).toBe(false)
      expect(byId.get('T-1')!.writeScopeWarnings).toEqual([])

      // T-3 is ready (T-1 is done) and collides with in_progress T-2 in same project.
      expect(byId.get('T-3')!.ready).toBe(true)
      expect(byId.get('T-3')!.unresolvedBlockers).toEqual([])
      expect(byId.get('T-3')!.writeScopeWarnings).toEqual([
        { taskId: 'T-2', title: 'Task T-2', scope: 'src/api/auth/jwt.ts' },
      ])

      // T-4 is ready and in a DIFFERENT project -> no write-scope warning despite identical relative path.
      expect(byId.get('T-4')!.ready).toBe(true)
      expect(byId.get('T-4')!.writeScopeWarnings).toEqual([])

      // T-5 is cross-repo (projectId undefined) -> collides with T-2 and is blocked by T-2.
      expect(byId.get('T-5')!.ready).toBe(false)
      expect(byId.get('T-5')!.unresolvedBlockers).toEqual(['T-2'])
      expect(byId.get('T-5')!.writeScopeWarnings).toEqual([
        { taskId: 'T-2', title: 'Task T-2', scope: 'src/api/auth' },
      ])

      // T-6 uses sibling prefix src/api-v2 -> no overlap with src/api/auth.
      expect(byId.get('T-6')!.writeScopeWarnings).toEqual([])

      // Canceled task does not emit write-scope warnings.
      expect(byId.get('T-8')!.writeScopeWarnings).toEqual([])

      const summary = computeTaskSummary(views)
      expect(summary).toEqual({
        total: 8,
        pending: 3,
        ready: 2,
        inProgress: 1,
        inReview: 1,
        done: 1,
        blocked: 1,
        canceled: 1,
      })
    })
  })

  describe('computeTopologicalLayers', () => {
    it('partitions a diamond DAG into deterministic layers', () => {
      const views = computeTaskViews([
        makeTask({ id: 'T-1' }),
        makeTask({ id: 'T-2', blockedBy: ['T-1'] }),
        makeTask({ id: 'T-3', blockedBy: ['T-1'] }),
        makeTask({ id: 'T-4', blockedBy: ['T-2', 'T-3'] }),
        makeTask({ id: 'T-5' }),
      ])

      const layers = computeTopologicalLayers(views)
      expect(layers.map(layer => layer.map(t => t.id))).toEqual([
        ['T-1', 'T-5'],
        ['T-2', 'T-3'],
        ['T-4'],
      ])
    })

    it('appends cyclic leftovers safely without infinite loops', () => {
      const views = computeTaskViews([
        makeTask({ id: 'T-1' }),
        makeTask({ id: 'T-2', blockedBy: ['T-3'] }),
        makeTask({ id: 'T-3', blockedBy: ['T-2'] }),
      ])
      const layers = computeTopologicalLayers(views)
      expect(layers.map(layer => layer.map(t => t.id))).toEqual([
        ['T-1'],
        ['T-2', 'T-3'],
      ])
    })
  })

  describe('detectBatchWriteScopeCollisions', () => {
    it('detects pairwise overlapping write scopes while respecting project boundaries', () => {
      const views = computeTaskViews([
        makeTask({ id: 'T-1', title: 'Auth API', projectId: 'p-api', writeScopes: ['src/auth'] }),
        makeTask({ id: 'T-2', title: 'Auth Tests', projectId: 'p-api', writeScopes: ['src/auth/login.spec.ts'] }),
        makeTask({ id: 'T-3', title: 'Web Auth', projectId: 'p-web', writeScopes: ['src/auth'] }),
        makeTask({ id: 'T-4', title: 'Cross-repo Config', writeScopes: ['src/auth'] }),
      ])

      const collisions = detectBatchWriteScopeCollisions(views)
      expect(collisions).toEqual([
        {
          taskAId: 'T-1',
          taskATitle: 'Auth API',
          taskBId: 'T-2',
          taskBTitle: 'Auth Tests',
          scopeA: 'src/auth',
          scopeB: 'src/auth/login.spec.ts',
        },
        {
          taskAId: 'T-1',
          taskATitle: 'Auth API',
          taskBId: 'T-4',
          taskBTitle: 'Cross-repo Config',
          scopeA: 'src/auth',
          scopeB: 'src/auth',
        },
        {
          taskAId: 'T-2',
          taskATitle: 'Auth Tests',
          taskBId: 'T-4',
          taskBTitle: 'Cross-repo Config',
          scopeA: 'src/auth/login.spec.ts',
          scopeB: 'src/auth',
        },
        {
          taskAId: 'T-3',
          taskATitle: 'Web Auth',
          taskBId: 'T-4',
          taskBTitle: 'Cross-repo Config',
          scopeA: 'src/auth',
          scopeB: 'src/auth',
        },
      ])
    })
  })
})
