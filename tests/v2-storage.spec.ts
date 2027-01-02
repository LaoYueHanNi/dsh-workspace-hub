import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ArtifactsService } from '../src/host/artifacts.ts'
import { HubDomainError } from '../src/host/errors.ts'
import { RegistryStore } from '../src/host/storage/registry-store.ts'
import { FileShardStore } from '../src/host/storage/shard-store.ts'
import { TaskStore, compareTaskIds } from '../src/host/storage/task-store.ts'
import type { Requirement, WorkTask } from '../src/shared/types.ts'

describe('V2 Storage Engine & ArtifactsService', () => {
  let tempRoot: string

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'dsh-wh-v2-storage-'))
  })

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  describe('FileShardStore', () => {
    it('serializes concurrent mutations without losing updates', async () => {
      const filePath = join(tempRoot, 'counter.json')
      const shard = new FileShardStore<{ count: number; items: number[] }>({
        filePath,
        createInitial: () => ({ count: 0, items: [] }),
        validate: (raw) => {
          const obj = raw as { count: number; items: number[] }
          if (typeof obj?.count !== 'number' || !Array.isArray(obj?.items)) {
            throw new Error('invalid shard')
          }
          return obj
        },
      })

      await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          shard.mutate(async (draft) => {
            await new Promise(resolve => setTimeout(resolve, idx % 3))
            draft.count += 1
            draft.items.push(idx)
          }),
        ),
      )

      const snap = shard.getSnapshot()
      expect(snap.count).toBe(12)
      expect(snap.items).toHaveLength(12)

      const persisted = JSON.parse(await readFile(filePath, 'utf8')) as { count: number }
      expect(persisted.count).toBe(12)
    })

    it('recovers automatically from .bak when primary shard is corrupted and emits warning', async () => {
      const filePath = join(tempRoot, 'shard.json')
      const warnings: string[] = []

      const shard1 = new FileShardStore<{ v: number }>({
        filePath,
        createInitial: () => ({ v: 0 }),
        validate: (raw) => {
          const obj = raw as { v: number }
          if (typeof obj?.v !== 'number') throw new Error('bad v')
          return obj
        },
      })

      await shard1.mutate((d) => { d.v = 1 })
      await shard1.mutate((d) => { d.v = 2 }) // .bak now holds { v: 1 }

      // Corrupt primary file
      await writeFile(filePath, '{corrupted json!!!', 'utf8')

      const shard2 = new FileShardStore<{ v: number }>({
        filePath,
        createInitial: () => ({ v: 0 }),
        validate: (raw) => {
          const obj = raw as { v: number }
          if (typeof obj?.v !== 'number') throw new Error('bad v')
          return obj
        },
        onWarning: msg => warnings.push(msg),
      })

      const loaded = await shard2.load()
      expect(loaded.v).toBe(1)
      expect(warnings.length).toBeGreaterThan(0)
      expect(warnings[0]).toContain('.bak')
    })

    it('does not persist or mutate in-memory state when mutate callback throws', async () => {
      const filePath = join(tempRoot, 'rollback.json')
      const shard = new FileShardStore<{ v: number }>({
        filePath,
        createInitial: () => ({ v: 10 }),
        validate: raw => raw as { v: number },
      })

      await shard.mutate((d) => { d.v = 20 })
      await expect(shard.mutate((d) => {
        d.v = 999
        throw new Error('boom')
      })).rejects.toThrow('boom')

      expect(shard.getSnapshot().v).toBe(20)
      const persisted = JSON.parse(await readFile(filePath, 'utf8')) as { v: number }
      expect(persisted.v).toBe(20)
    })
  })

  describe('RegistryStore (three-shard global store)', () => {
    it('persists registry.json, sessions.json, and archives.json independently without store.json', async () => {
      const storeDir = join(tempRoot, 'hub-store')
      const store = new RegistryStore(storeDir)
      await store.load()

      const panel = await store.createPanel({
        name: 'Core Product',
        panelRoot: join(tempRoot, 'panels', 'core'),
        projects: [{ name: 'api', path: join(tempRoot, 'repos', 'api') }],
      })
      expect(panel.wipLimit).toBe(3)

      const updatedPanel = await store.updatePanel({ panelId: panel.id, wipLimit: 0 })
      expect(updatedPanel.wipLimit).toBe(0)

      const req = await store.createRequirement({
        panelId: panel.id,
        title: 'Auth V2',
        description: 'Initial desc',
        priority: 'high',
        tags: ['auth', 'v2'],
        dirPath: join(tempRoot, 'panels', 'core', 'req-auth'),
        workspaceId: 'ws-1',
        projects: [],
      })
      expect(req.status).toBe('shaping')
      expect(req.description).toBe('Initial desc')
      expect(req.priority).toBe('high')

      // Clear optional fields with null and toggle completedAt on status change
      const completed = await store.updateRequirement(req.id, {
        description: null,
        priority: null,
        status: 'completed',
      })
      expect('description' in completed).toBe(false)
      expect('priority' in completed).toBe(false)
      expect(typeof completed.completedAt).toBe('number')

      const reopened = await store.updateRequirement(req.id, { status: 'in_progress' })
      expect('completedAt' in reopened).toBe(false)

      // Bind session & archive batch
      await store.bindSession({
        sessionId: 'sess-1',
        scope: 'requirement',
        panelId: panel.id,
        requirementId: req.id,
        role: 'coordinator',
        source: 'hub-ui',
      })
      const batch = await store.recordArchiveBatch({
        requirementId: req.id,
        sessionIds: ['sess-1'],
        pinnedSessionIds: ['sess-1'],
      })
      const reverted = await store.markArchiveBatchReverted(batch.id)
      expect(typeof reverted.revertedAt).toBe('number')

      // Verify three shards exist and no legacy store.json
      await expect(stat(join(storeDir, 'registry.json'))).resolves.toBeDefined()
      await expect(stat(join(storeDir, 'sessions.json'))).resolves.toBeDefined()
      await expect(stat(join(storeDir, 'archives.json'))).resolves.toBeDefined()
      await expect(stat(join(storeDir, 'store.json'))).rejects.toMatchObject({ code: 'ENOENT' })

      // Reload from disk in a fresh RegistryStore instance
      const reloaded = new RegistryStore(storeDir)
      const snap = await reloaded.load()
      expect(snap.version).toBe(2)
      expect(snap.panels).toHaveLength(1)
      expect(snap.requirements).toHaveLength(1)
      expect(snap.sessions['sess-1']?.requirementId).toBe(req.id)
      expect(snap.archiveBatches).toHaveLength(1)
    })

    it('enforces single-owner 409 conflict and deletes projectId/taskId keys on null in bindSession & updateSession', async () => {
      const storeDir = join(tempRoot, 'hub-sessions')
      const store = new RegistryStore(storeDir)
      await store.load()

      const panel = await store.createPanel({
        name: 'Panel A',
        panelRoot: join(tempRoot, 'panel-a'),
      })
      const req1 = await store.createRequirement({
        panelId: panel.id,
        title: 'Req 1',
        dirPath: join(tempRoot, 'panel-a', 'req-1'),
        workspaceId: 'ws-r1',
        projects: [],
      })
      const req2 = await store.createRequirement({
        panelId: panel.id,
        title: 'Req 2',
        dirPath: join(tempRoot, 'panel-a', 'req-2'),
        workspaceId: 'ws-r2',
        projects: [],
      })

      const bound = await store.bindSession({
        sessionId: 'sess-x',
        scope: 'requirement',
        panelId: panel.id,
        requirementId: req1.id,
        role: 'project-focus',
        projectId: 'proj-1',
        taskId: 'T-1',
        parentSessionId: 'sess-parent',
        workspaceId: 'ws-focus',
        source: 'hub-ui',
      })
      expect(bound.projectId).toBe('proj-1')
      expect(bound.taskId).toBe('T-1')

      // Cross-owner binding must throw HubDomainError('session-ownership-conflict', 409)
      let caught: unknown
      try {
        await store.bindSession({
          sessionId: 'sess-x',
          scope: 'requirement',
          panelId: panel.id,
          requirementId: req2.id,
          role: 'coordinator',
          source: 'manual-bind',
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(HubDomainError)
      expect((caught as HubDomainError).code).toBe('session-ownership-conflict')
      expect((caught as HubDomainError).httpStatus).toBe(409)

      // V1 Bug regression: bindSession with allowSameOwnerUpdate=true and projectId: null / taskId: null deletes keys
      const clearedViaBind = await store.bindSession(
        {
          sessionId: 'sess-x',
          scope: 'requirement',
          panelId: panel.id,
          requirementId: req1.id,
          role: 'project-focus',
          projectId: null,
          taskId: null,
          source: 'manual-bind',
        },
        { allowSameOwnerUpdate: true },
      )
      expect('projectId' in clearedViaBind).toBe(false)
      expect('taskId' in clearedViaBind).toBe(false)
      expect(clearedViaBind.projectId).toBeUndefined()
      expect(clearedViaBind.taskId).toBeUndefined()

      // Verify persisted JSON also removed the keys
      const persistedAfterBind = JSON.parse(await readFile(join(storeDir, 'sessions.json'), 'utf8')) as {
        sessions: Record<string, Record<string, unknown>>
      }
      expect('projectId' in persistedAfterBind.sessions['sess-x']!).toBe(false)
      expect('taskId' in persistedAfterBind.sessions['sess-x']!).toBe(false)

      // Re-attach then clear all nullable fields via updateSession
      await store.updateSession('sess-x', { projectId: 'proj-2', taskId: 'T-2' })
      const clearedViaUpdate = await store.updateSession('sess-x', {
        projectId: null,
        taskId: null,
        parentSessionId: null,
        workspaceId: null,
      })
      expect(clearedViaUpdate).toBeDefined()
      expect('projectId' in clearedViaUpdate!).toBe(false)
      expect('taskId' in clearedViaUpdate!).toBe(false)
      expect('parentSessionId' in clearedViaUpdate!).toBe(false)
      expect('workspaceId' in clearedViaUpdate!).toBe(false)
    })

    it('cascades deleteRequirement and deletePanel cleanly and throws structured 404/400 errors', async () => {
      const store = new RegistryStore(join(tempRoot, 'hub-cascade'))
      await store.load()

      await expect(store.createPanel({ name: '   ', panelRoot: '/tmp/a' })).rejects.toMatchObject({
        code: 'bad-request',
        httpStatus: 400,
      })
      await expect(store.markArchiveBatchReverted('missing-batch')).rejects.toMatchObject({
        code: 'not-found',
        httpStatus: 404,
      })

      const panel = await store.createPanel({ name: 'P', panelRoot: join(tempRoot, 'p') })
      const req = await store.createRequirement({
        panelId: panel.id,
        title: 'R1',
        dirPath: join(tempRoot, 'p', 'r1'),
        workspaceId: 'ws-1',
        projects: [],
      })
      await store.bindSession({
        sessionId: 's-req',
        scope: 'requirement',
        panelId: panel.id,
        requirementId: req.id,
        role: 'coordinator',
        source: 'hub-ui',
      })
      await store.bindSession({
        sessionId: 's-disc',
        scope: 'panel-discussion',
        panelId: panel.id,
        role: 'discussion',
        source: 'hub-ui',
      })

      const delPanelRes = await store.deletePanel(panel.id)
      expect(delPanelRes.deletedRequirementIds).toEqual([req.id])
      expect(delPanelRes.unboundSessionIds.sort()).toEqual(['s-disc', 's-req'])
      expect(store.getSnapshot().panels).toHaveLength(0)
      expect(store.getSnapshot().requirements).toHaveLength(0)
      expect(Object.keys(store.getSnapshot().sessions)).toHaveLength(0)
    })

    it('auto-migrates legacy coordinator+taskId session records on load and persists the cleaned shard atomically', async () => {
      const storeDir = join(tempRoot, 'hub-legacy-session-roles')
      await mkdir(storeDir, { recursive: true })
      await writeFile(
        join(storeDir, 'sessions.json'),
        JSON.stringify(
          {
            version: 2,
            sessions: {
              s_coord_plain: {
                sessionId: 's_coord_plain',
                scope: 'requirement',
                panelId: 'p1',
                requirementId: 'req_1',
                role: 'coordinator',
                source: 'hub-ui',
                boundAt: 100,
              },
              s_legacy_task: {
                sessionId: 's_legacy_task',
                scope: 'requirement',
                panelId: 'p1',
                requirementId: 'req_1',
                role: 'coordinator',
                taskId: 'T-1',
                source: 'task-dispatch',
                boundAt: 200,
              },
              s_legacy_proj_task: {
                sessionId: 's_legacy_proj_task',
                scope: 'requirement',
                panelId: 'p1',
                requirementId: 'req_1',
                role: 'coordinator',
                projectId: 'proj_1',
                taskId: 'T-2',
                source: 'task-dispatch',
                boundAt: 300,
              },
              s_derived_task: {
                sessionId: 's_derived_task',
                scope: 'requirement',
                panelId: 'p1',
                requirementId: 'req_1',
                role: 'derived',
                taskId: 'T-3',
                parentSessionId: 's_coord_plain',
                source: 'session-tools-event',
                boundAt: 400,
              },
            },
          },
          null,
          2,
        ),
        'utf8',
      )

      const store = new RegistryStore(storeDir)
      const snap = await store.load()
      expect(snap.sessions.s_coord_plain?.role).toBe('coordinator')
      expect(snap.sessions.s_legacy_task?.role).toBe('task')
      expect(snap.sessions.s_legacy_proj_task?.role).toBe('project-focus')
      expect(snap.sessions.s_derived_task?.role).toBe('derived')

      // Persisted sessions.json is updated on disk with backup created.
      const persisted = JSON.parse(await readFile(join(storeDir, 'sessions.json'), 'utf8')) as {
        sessions: Record<string, { role: string }>
      }
      expect(persisted.sessions.s_coord_plain?.role).toBe('coordinator')
      expect(persisted.sessions.s_legacy_task?.role).toBe('task')
      expect(persisted.sessions.s_legacy_proj_task?.role).toBe('project-focus')
      expect(persisted.sessions.s_derived_task?.role).toBe('derived')
      await expect(stat(join(storeDir, 'sessions.json.bak'))).resolves.toBeDefined()

      // bindSession and updateSession guard against re-introducing coordinator+taskId.
      const guarded = await store.bindSession({
        sessionId: 's_guarded',
        scope: 'requirement',
        panelId: 'p1',
        requirementId: 'req_1',
        role: 'coordinator',
        taskId: 'T-9',
        source: 'manual-bind',
      })
      expect(guarded.role).toBe('task')

      // dispatchedBySessionId persists independently without setting parentSessionId.
      const dispatchedSess = await store.bindSession({
        sessionId: 's_dispatched_task',
        scope: 'requirement',
        panelId: 'p1',
        requirementId: 'req_1',
        role: 'task',
        taskId: 'T-10',
        dispatchedBySessionId: 's_coord_plain',
        source: 'task-dispatch',
      })
      expect(dispatchedSess.dispatchedBySessionId).toBe('s_coord_plain')
      expect(dispatchedSess.parentSessionId).toBeUndefined()

      const reloadedStore = new RegistryStore(storeDir)
      const reloadedSnap = await reloadedStore.load()
      expect(reloadedSnap.sessions.s_dispatched_task?.dispatchedBySessionId).toBe('s_coord_plain')
      expect(reloadedSnap.sessions.s_dispatched_task?.parentSessionId).toBeUndefined()
    })
  })

  describe('TaskStore (manifest.json + tasks.jsonl)', () => {
    function makeReq(id: string, dirPath: string): Requirement {
      return {
        id,
        panelId: 'panel-1',
        title: `Req ${id}`,
        status: 'in_progress',
        dirPath,
        workspaceId: 'ws-1',
        projects: [],
        worktreeMode: { enabled: false },
        planArtifacts: [],
        createdAt: 1000,
        updatedAt: 1000,
      }
    }

    function makeTask(reqId: string, id: string, status: WorkTask['status'] = 'pending'): WorkTask {
      return {
        id,
        requirementId: reqId,
        revision: 1,
        title: `Task ${id}`,
        status,
        blockedBy: [],
        writeScopes: [],
        acceptanceCriteria: [],
        sessionIds: [],
        createdAt: 1000,
        updatedAt: 1000,
      }
    }

    it('persists manifest.json and tasks.jsonl with natural ID sorting under concurrent mutateTasks', async () => {
      const reqDir = join(tempRoot, 'req-tasks')
      await mkdir(reqDir, { recursive: true })
      const req = makeReq('req-1', reqDir)
      const taskStore = new TaskStore()

      await taskStore.syncManifest(req)
      const manifestRaw = JSON.parse(await readFile(join(reqDir, '.workspace-hub', 'manifest.json'), 'utf8')) as {
        id: string
        version: number
      }
      expect(manifestRaw.id).toBe('req-1')
      expect(manifestRaw.version).toBe(2)

      // Concurrent writes out of order
      const ids = ['T-10', 'T-2', 'T-1', 'T-11', 'T-3']
      await Promise.all(
        ids.map((taskId) =>
          taskStore.mutateTasks(req, (draft) => {
            draft.push(makeTask(req.id, taskId, taskId === 'T-1' ? 'done' : 'pending'))
          }),
        ),
      )

      const cached = taskStore.getCachedTasks(req.id)
      expect(cached?.map(t => t.id)).toEqual(['T-1', 'T-2', 'T-3', 'T-10', 'T-11'])
      expect(compareTaskIds('T-2', 'T-10')).toBeLessThan(0)

      const summary = taskStore.getCachedSummary(req.id)
      expect(summary.total).toBe(5)
      expect(summary.done).toBe(1)
      expect(summary.ready).toBe(4)

      // Verify JSONL file lines
      const jsonl = await readFile(join(reqDir, '.workspace-hub', 'tasks.jsonl'), 'utf8')
      const lines = jsonl.trim().split('\n')
      expect(lines).toHaveLength(5)
      expect((JSON.parse(lines[0]!) as WorkTask).id).toBe('T-1')
      expect((JSON.parse(lines[4]!) as WorkTask).id).toBe('T-11')

      // Evict cache and reload via preloadSummaries
      taskStore.evictCache(req.id)
      expect(taskStore.getCachedTasks(req.id)).toBeUndefined()
      const summaries = await taskStore.preloadSummaries([req])
      expect(summaries[req.id]?.total).toBe(5)
    })

    it('rejects offline requirement directories loudly without corrupting cache, detects external writes, backs up corrupt JSONL before overwrite, and auto-migrates legacy statuses (S-1 + M-1)', async () => {
      const warnings: string[] = []
      const taskStore = new TaskStore({ onWarning: msg => warnings.push(msg) })

      // 1. Offline requirement dir throws requirement-dir-unavailable (409) and never poisons cache.
      const offlineReq = makeReq('req-offline', join(tempRoot, 'does-not-exist'))
      await expect(taskStore.listTasks(offlineReq)).rejects.toMatchObject({
        code: 'requirement-dir-unavailable',
        httpStatus: 409,
      })
      await expect(taskStore.mutateTasks(offlineReq, () => {})).rejects.toMatchObject({
        code: 'requirement-dir-unavailable',
        httpStatus: 409,
      })
      expect(taskStore.getCachedTasks(offlineReq.id)).toBeUndefined()

      const preloaded = await taskStore.preloadSummaries([offlineReq])
      expect(preloaded[offlineReq.id]?.unavailable).toBe(true)
      expect(taskStore.getCachedTasks(offlineReq.id)).toBeUndefined()

      // 2. External modification on disk is detected via mtime/size before mutateTasks writes.
      const extDir = join(tempRoot, 'req-external')
      await mkdir(join(extDir, '.workspace-hub'), { recursive: true })
      const extReq = makeReq('req-ext', extDir)
      const extJsonlPath = join(extDir, '.workspace-hub', 'tasks.jsonl')
      await writeFile(
        extJsonlPath,
        `${JSON.stringify(makeTask(extReq.id, 'T-1'))}\n${JSON.stringify(makeTask(extReq.id, 'T-2'))}\n`,
        'utf8',
      )
      expect((await taskStore.listTasks(extReq)).map(t => t.id)).toEqual(['T-1', 'T-2'])

      // External process appends T-3 directly to tasks.jsonl.
      await writeFile(
        extJsonlPath,
        `${JSON.stringify(makeTask(extReq.id, 'T-1'))}\n${JSON.stringify(makeTask(extReq.id, 'T-2'))}\n${JSON.stringify(makeTask(extReq.id, 'T-3'))}\n`,
        'utf8',
      )
      await taskStore.mutateTasks(extReq, (draft) => {
        draft.push(makeTask(extReq.id, 'T-4'))
      })
      expect((await taskStore.listTasks(extReq)).map(t => t.id)).toEqual(['T-1', 'T-2', 'T-3', 'T-4'])

      // 3. Corrupted JSONL lines are skipped on read and backed up to tasks.jsonl.corrupt-* before rewrite.
      const badDir = join(tempRoot, 'req-bad-jsonl')
      const badHubDir = join(badDir, '.workspace-hub')
      await mkdir(badHubDir, { recursive: true })
      const validTask = makeTask('req-bad', 'T-1', 'pending')
      const rawCorruptContent = `${JSON.stringify(validTask)}\n{broken json\n{"id":"bad-shape"}\n`
      await writeFile(join(badHubDir, 'tasks.jsonl'), rawCorruptContent, 'utf8')

      const badReq = makeReq('req-bad', badDir)
      const loaded = await taskStore.listTasks(badReq)
      expect(loaded).toHaveLength(1)
      expect(loaded[0]?.id).toBe('T-1')
      expect(warnings.filter(w => w.includes('Skipped')).length).toBe(2)

      await taskStore.mutateTasks(badReq, (draft) => {
        draft.push(makeTask('req-bad', 'T-2', 'pending'))
      })
      const entries = await readdir(badHubDir)
      const backups = entries.filter(name => name.startsWith('tasks.jsonl.corrupt-'))
      expect(backups).toHaveLength(1)
      const backupContent = await readFile(join(badHubDir, backups[0]!), 'utf8')
      expect(backupContent).toBe(rawCorruptContent)

      // 4. Legacy 6-state statuses auto-migrate on read: in_review -> done; blocked -> pending + blockedReason.
      const legacyDir = join(tempRoot, 'req-legacy')
      await mkdir(join(legacyDir, '.workspace-hub'), { recursive: true })
      const legacyLines = [
        JSON.stringify({ ...makeTask('req-legacy', 'T-1'), status: 'in_review' }),
        JSON.stringify({
          ...makeTask('req-legacy', 'T-2'),
          status: 'blocked',
          handoff: { summary: 'Waiting for QA token', updatedAt: 1200 },
        }),
        JSON.stringify({ ...makeTask('req-legacy', 'T-3'), status: 'blocked' }),
      ].join('\n') + '\n'
      await writeFile(join(legacyDir, '.workspace-hub', 'tasks.jsonl'), legacyLines, 'utf8')

      const legacyReq = makeReq('req-legacy', legacyDir)
      const migrated = await taskStore.listTasks(legacyReq)
      expect(migrated.find(t => t.id === 'T-1')?.status).toBe('done')
      expect(migrated.find(t => t.id === 'T-2')).toMatchObject({
        status: 'pending',
        blockedReason: 'Waiting for QA token',
      })
      expect(migrated.find(t => t.id === 'T-3')).toMatchObject({
        status: 'pending',
        blockedReason: '(migrated)',
      })
    })

    it('persists and reloads WorkTask.dispatch metadata cleanly in tasks.jsonl while stripping malformed dispatch objects', async () => {
      const reqDir = join(tempRoot, 'req-dispatch-meta')
      await mkdir(reqDir, { recursive: true })
      const req = makeReq('req-dispatch', reqDir)
      const taskStore = new TaskStore()

      await taskStore.mutateTasks(req, (draft) => {
        draft.push({
          ...makeTask(req.id, 'T-1', 'in_progress'),
          revision: 3,
          ownerSessionId: 's_worker_1',
          dispatch: {
            batchId: 'batch_abcd1234',
            bySessionId: 's_coord_1',
            dispatchedAt: 1700001000,
            reportedRevision: 3,
          },
        })
      })

      // Evict in-memory cache and reload from tasks.jsonl on disk.
      taskStore.evictCache(req.id)
      const reloaded = await taskStore.listTasks(req)
      expect(reloaded).toHaveLength(1)
      expect(reloaded[0]?.dispatch).toEqual({
        batchId: 'batch_abcd1234',
        bySessionId: 's_coord_1',
        dispatchedAt: 1700001000,
        reportedRevision: 3,
      })

      // Malformed dispatch payloads on disk are sanitized away instead of corrupting the task record.
      const tasksPath = join(reqDir, '.workspace-hub', 'tasks.jsonl')
      const corruptDispatchTask = {
        ...makeTask(req.id, 'T-2', 'pending'),
        dispatch: { batchId: '', bySessionId: 123 },
      }
      await writeFile(tasksPath, `${JSON.stringify(corruptDispatchTask)}\n`, 'utf8')
      const sanitized = await taskStore.listTasks(req)
      expect(sanitized).toHaveLength(1)
      expect(sanitized[0]?.dispatch).toBeUndefined()
    })
  })

  describe('ArtifactsService', () => {
    it('blocks path traversal, skips .workspace-hub, truncates large reads, and discovers Mermaid diagrams', async () => {
      const reqDir = join(tempRoot, 'req-artifacts')
      await mkdir(join(reqDir, '.workspace-hub'), { recursive: true })
      await mkdir(join(reqDir, '.git'), { recursive: true })
      await writeFile(join(reqDir, '.workspace-hub', 'tasks.jsonl'), '{"id":"T-1"}\n', 'utf8')
      await writeFile(join(reqDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
      await writeFile(join(reqDir, 'AGENTS.md'), '<!-- managed -->\n', 'utf8')
      await writeFile(
        join(reqDir, 'design.md'),
        '# Architecture\n\n```mermaid\nflowchart LR\n  A[Client] --> B[Host]\n```\n',
        'utf8',
      )
      await writeFile(
        join(reqDir, 'schedule.mmd'),
        'gantt\n  title Release Plan\n  dateFormat YYYY-MM-DD\n  section Phase 1\n  Build :a1, 2026-01-01, 3d\n',
        'utf8',
      )

      const req: Requirement = {
        id: 'req-art',
        panelId: 'p1',
        title: 'Artifacts Test',
        status: 'shaping',
        dirPath: reqDir,
        workspaceId: 'ws-1',
        projects: [],
        worktreeMode: { enabled: false },
        planArtifacts: [{ relativePath: 'design.md', kind: 'flowchart', title: 'Core Flow' }],
        createdAt: 1000,
        updatedAt: 1000,
      }

      const svc = new ArtifactsService()
      const { artifacts, diagrams } = await svc.listArtifactsAndDiagrams(req)

      // .workspace-hub and .git are hidden
      expect(artifacts.some(a => a.name === '.workspace-hub')).toBe(false)
      expect(artifacts.some(a => a.name === '.git')).toBe(false)
      expect(artifacts[0]?.name).toBe('AGENTS.md')
      expect(artifacts[0]?.managed).toBe(true)

      // Mermaid discovery: registered design.md + auto-discovered schedule.mmd
      expect(diagrams).toHaveLength(2)
      const registeredFlow = diagrams.find(d => d.relativePath === 'design.md')
      expect(registeredFlow?.registered).toBe(true)
      expect(registeredFlow?.title).toBe('Core Flow')
      expect(registeredFlow?.kind).toBe('flowchart')

      const gantt = diagrams.find(d => d.relativePath === 'schedule.mmd')
      expect(gantt?.registered).toBe(false)
      expect(gantt?.kind).toBe('gantt')

      // Path traversal must fail with 400 HubDomainError
      await expect(svc.readArtifact(req, '../outside.txt')).rejects.toMatchObject({
        code: 'bad-request',
        httpStatus: 400,
      })
      await expect(svc.createArtifact(req, '../escape.md', 'nope')).rejects.toMatchObject({
        code: 'bad-request',
        httpStatus: 400,
      })
      await expect(svc.createArtifact(req, '.workspace-hub/hack.md', 'nope')).rejects.toMatchObject({
        code: 'bad-request',
        httpStatus: 400,
      })

      // Missing artifact returns 404
      await expect(svc.readArtifact(req, 'missing.md')).rejects.toMatchObject({
        code: 'not-found',
        httpStatus: 404,
      })

      // Large file truncation (> 512 KiB)
      const largeContent = 'x'.repeat(520 * 1024)
      await writeFile(join(reqDir, 'large.txt'), largeContent, 'utf8')
      const preview = await svc.readArtifact(req, 'large.txt')
      expect(preview.truncated).toBe(true)
      expect(preview.content.length).toBe(512 * 1024)

      // Create new artifact
      const created = await svc.createArtifact(req, 'notes/spec')
      expect(created.relativePath).toBe('notes/spec.md')
      const readBack = await svc.readArtifact(req, 'notes/spec.md')
      expect(readBack.content).toContain('# notes/spec')
    })
  })
})
