import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DshHostContextLike } from '../src/host/contracts.ts'
import { DshAdapter } from '../src/host/dsh-adapter.ts'
import { HubDomainError } from '../src/host/errors.ts'
import { normalizePath, pathCompareKey } from '../src/shared/naming.ts'
import type { Requirement } from '../src/shared/types.ts'
import { createFakeDshV2 } from './helpers/fake-dsh-v2.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-v2-adapter-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('V2 DshAdapter (workspace collision guard, archive/pin undo, deleteWorkspace, promptSession, workspaceChanges)', () => {
  it('pins resources[0] to req.dirPath, deduplicates mounted dirs, skips missing dirs, and guards against main-dir collision', async () => {
    const root = await makeTempDir()
    const reqDir = join(root, 'req-alert')
    const projA = join(root, 'proj-a')
    const projB = join(root, 'proj-b')
    const missingDir = join(root, 'does-not-exist')
    await mkdir(projA, { recursive: true })
    await mkdir(projB, { recursive: true })

    const fake = createFakeDshV2()
    const adapter = new DshAdapter(fake.ctx)

    const ensured = await adapter.ensureRequirementWorkspace({
      panelName: 'Weather',
      requirementTitle: 'Alert Push',
      dirPath: reqDir,
      mountedPaths: [projA, projA, projB, missingDir],
    })

    expect(ensured.reusedExistingWorkspace).toBe(false)
    expect(
      ensured.warnings.some(w => w.code === 'workspace-resource-missing' && w.message.includes('does-not-exist')),
    ).toBe(true)

    const ws = fake.registry.get(ensured.workspaceId)!
    expect(ws.title).toBe('[Weather] Alert Push')
    const env = fake.registry.environments.get(ws.defaultEnvironmentId)!
    const realReq = normalizePath(await realpath(reqDir))
    const realA = normalizePath(await realpath(projA))
    const realB = normalizePath(await realpath(projB))
    expect(env.resources.map(r => r.path)).toEqual([realReq, realA, realB])

    // Main-dir collision guard: reusing an existing directory workspace warns and preserves original title.
    const reused = await adapter.ensureRequirementWorkspace({
      panelName: 'OtherPanel',
      requirementTitle: 'OtherReq',
      dirPath: reqDir,
      mountedPaths: [projA],
    })
    expect(reused.reusedExistingWorkspace).toBe(true)
    expect(reused.workspaceId).toBe(ensured.workspaceId)
    expect(fake.registry.get(reused.workspaceId)?.title).toBe('[Weather] Alert Push')
    expect(
      reused.warnings.some(w => w.code === 'workspace-reused-existing' && w.message.includes('reused it without overwriting its title')),
    ).toBe(true)
  })

  it('archives idle sessions, skips active sessions unless stopActivity is set, and restores pins on undo', async () => {
    const root = await makeTempDir()
    const reqDir = join(root, 'req-archive')
    const fake = createFakeDshV2()
    const adapter = new DshAdapter(fake.ctx)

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

    // Undo restores both archive state and original pin state.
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

  it('unregisters workspaces via deleteWorkspace while keeping sessions intact and degrades when delete is absent', async () => {
    const root = await makeTempDir()
    const focusDir = join(root, 'wt-focus')
    await mkdir(focusDir, { recursive: true })

    const fake = createFakeDshV2()
    const adapter = new DshAdapter(fake.ctx)

    const ensured = await adapter.ensureProjectFocusWorkspace({
      panelName: 'Weather',
      projectName: 'weather-web',
      path: focusDir,
    })
    const created = await adapter.createSessionInWorkspace(ensured.workspaceId)
    expect(fake.registry.get(ensured.workspaceId)).toBeDefined()

    expect(await adapter.deleteWorkspace(ensured.workspaceId)).toBe(true)
    expect(fake.registry.get(ensured.workspaceId)).toBeUndefined()
    // Session history remains untouched in host.
    expect(fake.sessions.has(created.sessionId)).toBe(true)
    // Deleting again returns false cleanly.
    expect(await adapter.deleteWorkspace(ensured.workspaceId)).toBe(false)

    // Host without workspaceRegistry.delete degrades to false without throwing.
    const registryWithoutDelete = { ...fake.registry }
    delete registryWithoutDelete.delete
    const degradedCtx: DshHostContextLike = {
      ...fake.ctx,
      workspaceRegistry: registryWithoutDelete,
    }
    const degradedAdapter = new DshAdapter(degradedCtx)
    expect(await degradedAdapter.deleteWorkspace('ws_any')).toBe(false)
  })

  it('delivers prompts via promptSession and throws 503 prompt-dispatch-unavailable when unsupported', async () => {
    const root = await makeTempDir()
    const fake = createFakeDshV2({ enablePromptDispatch: true })
    const adapter = new DshAdapter(fake.ctx)

    expect(adapter.isPromptDispatchAvailable()).toBe(true)
    const { workspaceId } = await adapter.ensureRequirementWorkspace({
      panelName: 'Weather',
      requirementTitle: 'Prompt',
      dirPath: join(root, 'req-prompt'),
      mountedPaths: [],
    })
    const sess = await adapter.createSessionInWorkspace(workspaceId)

    const delivered = await adapter.promptSession({
      sessionId: sess.sessionId,
      text: 'Implement T-1 with unit tests',
      mode: 'queue',
    })
    expect(delivered.accepted).toBe(true)
    expect(fake.promptRequests).toHaveLength(1)
    expect(fake.promptRequests[0]).toMatchObject({
      sessionId: sess.sessionId,
      mode: 'queue',
      text: 'Implement T-1 with unit tests',
    })
    expect(fake.promptRequests[0]?.requestId).toBeTruthy()

    // When host does not expose sessionController.prompt, throws structured 503 error.
    fake.setPromptDispatchEnabled(false)
    expect(adapter.isPromptDispatchAvailable()).toBe(false)
    await expect(
      adapter.promptSession({ sessionId: sess.sessionId, text: 'retry' }),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof HubDomainError
      && err.code === 'prompt-dispatch-unavailable'
      && err.httpStatus === 503,
    )
  })

  it('tracks latest workspaceChanges by highest seq, ignores stale seqs, and degrades when host service is absent', () => {
    const fake = createFakeDshV2({ enableWorkspaceChanges: true })
    const adapter = new DshAdapter(fake.ctx)

    expect(adapter.isWorkspaceChangesAvailable()).toBe(true)

    fake.setWorkspaceChangesSummary('sess_1', 12, {
      turn: 3,
      cwd: '/repos/api',
      total: 2,
      added: 30,
      deleted: 5,
      files: [
        { path: 'src/a.ts', display: 'src/a.ts', added: 20, deleted: 2 },
        { path: 'src/b.ts', display: 'src/b.ts', added: 10, deleted: 3 },
      ],
    })
    fake.setWorkspaceChangesSummary('sess_1', 8, {
      turn: 2,
      cwd: '/repos/api',
      total: 1,
      added: 5,
      deleted: 0,
      files: [{ path: 'src/old.ts', display: 'src/old.ts', added: 5, deleted: 0 }],
    })

    adapter.trackWorkspaceChangesEvent('sess_1', 12, 3)
    // Lower seq must be ignored.
    adapter.trackWorkspaceChangesEvent('sess_1', 8, 2)

    const latest = adapter.getLatestWorkspaceChanges('sess_1')
    expect(latest).toBeDefined()
    expect(latest?.seq).toBe(12)
    expect(latest?.turn).toBe(3)
    expect(latest?.summary.total).toBe(2)
    expect(latest?.summary.added).toBe(30)

    // Degrades cleanly when host workspaceChanges service is unavailable.
    fake.setWorkspaceChangesEnabled(false)
    expect(adapter.isWorkspaceChangesAvailable()).toBe(false)
    expect(adapter.getLatestWorkspaceChanges('sess_1')).toBeUndefined()
  })

  it('inspects requirement health and reads offline wrapped sessionQuery titles via getProjectionsFromCache', async () => {
    const root = await makeTempDir()
    const reqDir = join(root, 'req-health')
    const projA = join(root, 'proj-a')
    await mkdir(projA, { recursive: true })

    const fake = createFakeDshV2()
    const adapter = new DshAdapter(fake.ctx)

    const { workspaceId } = await adapter.ensureRequirementWorkspace({
      panelName: 'Weather',
      requirementTitle: 'Health',
      dirPath: reqDir,
      mountedPaths: [projA],
    })
    const realProjA = normalizePath(await realpath(projA))
    fake.unavailablePaths.add(pathCompareKey(realProjA))

    const req: Requirement = {
      id: 'req_1',
      panelId: 'p1',
      title: 'Health',
      status: 'in_progress',
      dirPath: reqDir,
      workspaceId,
      projects: [{ projectId: 'p_a', nameSnapshot: 'proj-a', repoPath: realProjA, mountedPath: realProjA }],
      worktreeMode: { enabled: false },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    }

    const health = await adapter.inspectRequirementHealth(req)
    expect(health.workspaceExists).toBe(true)
    expect(health.dirExists).toBe(true)
    expect(health.unavailablePaths).toContain(realProjA)

    fake.deleteWorkspaceDirectly(workspaceId)
    const missingHealth = await adapter.inspectRequirementHealth(req)
    expect(missingHealth.workspaceExists).toBe(false)

    // Offline wrapped sessionQuery rows ({ header }) + getProjectionsFromCache title resolution.
    const offlineCtx: DshHostContextLike = {
      ...fake.ctx,
      get(key) {
        if (key === 'sessionQuery') {
          return {
            listSessions: async () => [
              { header: { id: 'sess_offline_1', cwd: '/repos/web', createdAt: 1000 } },
              { header: { id: 'sess_unbound_1', cwd: '/repos/api', createdAt: 2000 } },
            ],
          }
        }
        if (key === 'sessionProjections') {
          return {
            getProjectionsFromCache(header: unknown) {
              const h = header as { id: string }
              if (h.id === 'sess_offline_1') return { values: { title: '[weather-web] 离线历史标题' } }
              if (h.id === 'sess_unbound_1') return { values: { title: '外部未归属会话' } }
              return undefined
            },
          }
        }
        if (key === 'sessions' || key === 'agents') {
          return { get: () => undefined }
        }
        return fake.ctx.get(key)
      },
    }

    const offlineAdapter = new DshAdapter(offlineCtx)
    const { sessionRuntime, unboundSessions } = await offlineAdapter.collectSessionRuntime(new Set(['sess_offline_1']))
    expect(sessionRuntime['sess_offline_1']?.title).toBe('[weather-web] 离线历史标题')
    expect(sessionRuntime['sess_offline_1']?.existsInHost).toBe(true)
    expect(unboundSessions).toHaveLength(1)
    expect(unboundSessions[0]?.sessionId).toBe('sess_unbound_1')
    expect(unboundSessions[0]?.title).toBe('外部未归属会话')
  })
})
