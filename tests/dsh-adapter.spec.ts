import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DshAdapter } from '../src/host/dsh-adapter.ts'
import { normalizePath, pathCompareKey } from '../src/utils/path.ts'
import { createFakeDshHarness } from './helpers/fake-dsh.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-adapter-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('DshAdapter (DSH 0.4 Workspace & Environment)', () => {
  it('keeps resources[0] pinned to req.dirPath, deduplicates attached dirs, and skips missing newly added dirs', async () => {
    const root = await makeTempDir()
    const reqDir = join(root, 'req-alert')
    const projA = join(root, 'proj-a')
    const projB = join(root, 'proj-b')
    const missingDir = join(root, 'does-not-exist')
    await mkdir(projA, { recursive: true })
    await mkdir(projB, { recursive: true })

    const fake = createFakeDshHarness()
    const adapter = new DshAdapter({
      workspaceRegistry: fake.registry,
      getSessionController: () => fake.sessionController,
      getSessions: () => ({ get: id => fake.sessions.get(id) }),
      getSessionTitle: () => ({
        rename(session, title) {
          fake.titles.set(session.id, title)
        },
        get(session) {
          const title = fake.titles.get(session.id)
          return title !== undefined ? { title } : undefined
        },
      }),
    })

    const ensured = await adapter.ensureRequirementWorkspace({
      panelName: 'Weather',
      requirementTitle: 'Alert Push',
      dirPath: reqDir,
      mountedPaths: [projA, projA, projB, missingDir],
    })

    expect(ensured.reusedExistingWorkspace).toBe(false)
    expect(ensured.warnings.some(w => w.includes('does-not-exist'))).toBe(true)

    const ws = fake.registry.get(ensured.workspaceId)!
    expect(ws.title).toBe('[Weather] Alert Push')
    const env = fake.registry.environments.get(ws.defaultEnvironmentId)!
    const realReq = normalizePath(await realpath(reqDir))
    const realA = normalizePath(await realpath(projA))
    const realB = normalizePath(await realpath(projB))
    expect(env.resources.map(r => r.path)).toEqual([realReq, realA, realB])

    // Reusing an existing directory workspace warns and does not overwrite its title.
    const reused = await adapter.ensureRequirementWorkspace({
      panelName: 'OtherPanel',
      requirementTitle: 'OtherReq',
      dirPath: reqDir,
      mountedPaths: [projA],
    })
    expect(reused.reusedExistingWorkspace).toBe(true)
    expect(fake.registry.get(reused.workspaceId)?.title).toBe('[Weather] Alert Push')
  })

  it('archives idle sessions, skips active ones unless stopActivity is set, and restores pins on undo', async () => {
    const root = await makeTempDir()
    const reqDir = join(root, 'req-1')
    const fake = createFakeDshHarness()
    const adapter = new DshAdapter({
      workspaceRegistry: fake.registry,
      getSessionController: () => fake.sessionController,
      getSessions: () => ({ get: id => fake.sessions.get(id) }),
      getSessionTitle: () => ({
        rename(session, title) {
          fake.titles.set(session.id, title)
        },
      }),
    })

    const { workspaceId } = await adapter.ensureRequirementWorkspace({
      panelName: 'Weather',
      requirementTitle: 'Alert',
      dirPath: reqDir,
      mountedPaths: [],
    })

    const s1 = await adapter.createSessionInWorkspace(workspaceId, '[web] UI')
    const s2 = await adapter.createSessionInWorkspace(workspaceId, 'Coordinator')
    expect(fake.titles.get(s1.sessionId)).toBe('[web] UI')

    fake.pinSessionIds.add(s1.sessionId)
    fake.activeSessionIds.add(s2.sessionId)

    const archived = await adapter.archiveSessions([s1.sessionId, s2.sessionId])
    expect(archived.archivedIds).toEqual([s1.sessionId])
    expect(archived.pinnedSessionIds).toEqual([s1.sessionId])
    expect(archived.skippedActive).toHaveLength(1)
    expect(archived.skippedActive[0]?.sessionId).toBe(s2.sessionId)
    expect(fake.archivedSessionIds.has(s1.sessionId)).toBe(true)
    expect(fake.pinSessionIds.has(s1.sessionId)).toBe(false)

    // Undo restores both archive state and pin state.
    const restored = await adapter.unarchiveSessions('batch_1', archived.archivedIds, archived.pinnedSessionIds)
    expect(restored.restoredIds).toEqual([s1.sessionId])
    expect(restored.restoredPinnedIds).toEqual([s1.sessionId])
    expect(fake.archivedSessionIds.has(s1.sessionId)).toBe(false)
    expect(fake.pinSessionIds.has(s1.sessionId)).toBe(true)

    // With stopActivity: true, even active s2 is archived.
    const forceArchived = await adapter.archiveSessions([s2.sessionId], { stopActivity: true })
    expect(forceArchived.archivedIds).toEqual([s2.sessionId])
    expect(forceArchived.skippedActive).toHaveLength(0)
  })

  it('reports unavailable directories and missing workspace health cleanly', async () => {
    const root = await makeTempDir()
    const reqDir = join(root, 'req-health')
    const projA = join(root, 'proj-a')
    await mkdir(projA, { recursive: true })

    const fake = createFakeDshHarness()
    const adapter = new DshAdapter({ workspaceRegistry: fake.registry })

    const { workspaceId } = await adapter.ensureRequirementWorkspace({
      panelName: 'Weather',
      requirementTitle: 'Health',
      dirPath: reqDir,
      mountedPaths: [projA],
    })

    const realProjA = normalizePath(await realpath(projA))
    fake.unavailablePaths.add(pathCompareKey(realProjA))

    const health = await adapter.inspectWorkspaceHealth(workspaceId, [reqDir, realProjA])
    expect(health.workspaceExists).toBe(true)
    expect(health.unavailablePaths).toContain(realProjA)

    fake.deleteWorkspace(workspaceId)
    const missingHealth = await adapter.inspectWorkspaceHealth(workspaceId, [reqDir])
    expect(missingHealth.workspaceExists).toBe(false)
  })

  it('reads offline session titles from wrapped sessionQuery rows ({ header }) via getProjectionsFromCache', async () => {
    const fake = createFakeDshHarness()
    const adapter = new DshAdapter({
      workspaceRegistry: fake.registry,
      getSessionQuery: () => ({
        listSessions: async () => [
          { header: { id: 'sess_offline_1', cwd: '/repos/web', createdAt: 1000 } },
          { header: { id: 'sess_unbound_1', cwd: '/repos/api', createdAt: 2000 } },
        ],
      }),
      getSessionProjections: () => ({
        getProjectionsFromCache(header) {
          const h = header as { id: string }
          if (h.id === 'sess_offline_1') return { values: { title: '[weather-web] 离线历史标题' } }
          if (h.id === 'sess_unbound_1') return { values: { title: '外部未归属会话' } }
          return undefined
        },
      }),
    })

    const { sessionRuntime, unboundSessions } = await adapter.collectSessionRuntime(new Set(['sess_offline_1']))
    expect(sessionRuntime['sess_offline_1']?.title).toBe('[weather-web] 离线历史标题')
    expect(sessionRuntime['sess_offline_1']?.existsInHost).toBe(true)
    expect(unboundSessions).toHaveLength(1)
    expect(unboundSessions[0]?.sessionId).toBe('sess_unbound_1')
    expect(unboundSessions[0]?.title).toBe('外部未归属会话')
  })
})
