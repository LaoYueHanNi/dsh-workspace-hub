import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GitWorktreeBridgeService, HubDomainEvent } from '../src/shared/types.ts'
import { normalizePath, pathCompareKey } from '../src/shared/naming.ts'
import { HubDomainError } from '../src/host/errors.ts'
import { HubEventBus } from '../src/host/event-bus.ts'
import { createHubRuntimeServices } from '../src/host/services/hub-runtime.ts'
import {
  createFakeAgentsMdSync,
  createFakeArtifactsService,
  createFakeDshV2,
  createInMemoryRegistryStore,
  createInMemoryTaskStore,
  type FakeDshV2Options,
} from './helpers/fake-dsh-v2.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-v2-svc-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function setupRuntime(options: FakeDshV2Options = {}) {
  const fakeDsh = createFakeDshV2(options)
  const registry = createInMemoryRegistryStore()
  const taskStore = createInMemoryTaskStore()
  const agentsMd = createFakeAgentsMdSync()
  const artifacts = createFakeArtifactsService()
  const eventBus = new HubEventBus()
  const events: HubDomainEvent[] = []
  eventBus.subscribe(ev => events.push(ev))

  const runtime = createHubRuntimeServices({
    ctx: fakeDsh.ctx,
    registry,
    taskStore,
    agentsMd,
    artifacts,
    eventBus,
    getCommandsAvailable: () => options.enableCommands ?? false,
  })

  return {
    ...runtime,
    fakeDsh,
    registry,
    taskStore,
    agentsMd,
    eventBus,
    events,
  }
}

describe('V2 Host Domain Services (Panel, Requirement, Task, Delivery, HubRuntime)', () => {
  it('PanelService: enforces zero workspace intrusion, slim AGENTS.md sync, blank draft reuse, and unpinned auto titles', async () => {
    const root = await makeTempDir()
    const env = setupRuntime()

    const { panel } = await env.services.panels.createPanel({
      name: 'Weather',
      panelRoot: join(root, 'panel-weather'),
      namingRule: 'Use feat/ prefix',
      wipLimit: 4,
    })

    // Zero-intrusion: creating a panel creates zero DSH workspaces.
    expect(env.fakeDsh.registry.list()).toHaveLength(0)
    expect(env.agentsMd.panelSyncCount).toBe(1)
    expect(env.events.some(e => e.kind === 'panel.changed' && e.panel.id === panel.id)).toBe(true)

    // Updating only namingRule or wipLimit does NOT rewrite panelRoot/AGENTS.md.
    await env.services.panels.updatePanel({
      panelId: panel.id,
      namingRule: 'Updated naming rule',
      wipLimit: 2,
    })
    expect(env.agentsMd.panelSyncCount).toBe(1)

    // Discussion session: default leaves title unpinned for DSH auto-generation and reuses blank draft.
    const disc1 = await env.services.panels.createDiscussionSession(panel.id)
    expect(env.fakeDsh.titles.has(disc1.sessionId)).toBe(false)
    expect(env.fakeDsh.pinnedTitleSessions.has(disc1.sessionId)).toBe(false)

    const disc2 = await env.services.panels.createDiscussionSession(panel.id)
    expect(disc2.sessionId).toBe(disc1.sessionId)
    expect(env.fakeDsh.sessions.size).toBe(1)

    // Explicit title pins title and creates a dedicated session.
    const discExplicit = await env.services.panels.createDiscussionSession(panel.id, ' 架构评审 ')
    expect(discExplicit.sessionId).not.toBe(disc1.sessionId)
    expect(env.fakeDsh.titles.get(discExplicit.sessionId)).toBe('架构评审')
    expect(env.fakeDsh.pinnedTitleSessions.has(discExplicit.sessionId)).toBe(true)
  })

  it('RequirementService: clears projectId/taskId with null, detects cross-req repo collisions, and unregisters managedFocusWorkspaceIds on worktree clean', async () => {
    const root = await makeTempDir()
    const repoWeb = join(root, 'weather-web')
    const repoApi = join(root, 'weather-api')
    const wtWeb = join(repoWeb, '.dsh', 'gitworktree', 'feat-alert')
    const wtApi = join(repoApi, '.dsh', 'gitworktree', 'feat-alert')
    await mkdir(repoWeb, { recursive: true })
    await mkdir(repoApi, { recursive: true })
    await mkdir(wtWeb, { recursive: true })
    await mkdir(wtApi, { recursive: true })

    const env = setupRuntime()
    const mockWt: GitWorktreeBridgeService = {
      apiVersion: 1,
      async inspectRepo() {
        return { isGitRepo: true, currentBranch: 'main', branches: ['main'] }
      },
      async ensureWorktree(input) {
        const target = normalizePath(input.repoPath) === normalizePath(repoWeb) ? wtWeb : wtApi
        return { worktreePath: target, branch: input.branch, reused: false }
      },
      async inspectWorktree() {
        return { exists: true, uncommittedCount: 0, aheadCount: 1, branch: 'feat/alert' }
      },
      async removeWorktree() {
        return { removed: true }
      },
    }
    env.fakeDsh.setGitWorktreeService(mockWt)

    const { panel } = await env.services.panels.createPanel({
      name: 'Weather',
      panelRoot: join(root, 'panel'),
      projects: [
        { id: 'proj_web', name: 'weather-web', path: repoWeb },
        { id: 'proj_api', name: 'weather-api', path: repoApi },
      ],
    })

    // Requirement 1 with initialTasks and default status 'shaping'.
    const created1 = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'Alert Push',
      description: 'Push weather alerts',
      priority: 'high',
      projectIds: ['proj_web', 'proj_api'],
      initialTasks: [
        { title: 'API Contract', projectId: 'proj_api' },
        { title: 'UI Card', projectId: 'proj_web', blockedBy: ['T-1'] },
      ],
    })
    expect(created1.requirement.status).toBe('shaping')
    expect(created1.tasks.map(t => [t.id, t.ready])).toEqual([
      ['T-1', true],
      ['T-2', false],
    ])
    expect(env.taskStore.syncedManifests.has(created1.requirement.id)).toBe(true)

    // Clear description & priority via null and move to in_progress (status-only edit does not rewrite AGENTS.md).
    const reqAgentsSyncBefore = env.agentsMd.requirementSyncCount
    const updated1 = await env.services.requirements.updateRequirement({
      requirementId: created1.requirement.id,
      description: null,
      priority: null,
      status: 'in_progress',
    })
    expect(updated1.requirement.description).toBeUndefined()
    expect(updated1.requirement.priority).toBeUndefined()
    expect(updated1.requirement.status).toBe('in_progress')
    expect(env.agentsMd.requirementSyncCount).toBe(reqAgentsSyncBefore)

    // Second in_progress requirement mounting the same main repo triggers repoCollision!
    const created2 = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'Radar Map',
      status: 'in_progress',
      projectIds: ['proj_web'],
    })
    const stateWithCollision = await env.services.getState()
    expect(stateWithCollision.repoCollisions).toHaveLength(1)
    expect(stateWithCollision.repoCollisions[0]?.requirementIds).toEqual([
      created1.requirement.id,
      created2.requirement.id,
    ])
    // state.get MUST NOT run full disk/unavailable probes!
    expect(env.fakeDsh.unavailableCallCount).toBe(0)

    // On-demand inspectHealth checks workspace & unavailable paths.
    const realWeb = normalizePath(await realpath(repoWeb))
    env.fakeDsh.unavailablePaths.add(pathCompareKey(realWeb))
    const health = await env.services.requirements.inspectHealth(created1.requirement.id)
    expect(health.workspaceExists).toBe(true)
    expect(health.dirExists).toBe(true)
    expect(health.unavailablePaths).toContain(realWeb)
    expect(env.fakeDsh.unavailableCallCount).toBe(1)

    // Regression #1: bind session with projectId & taskId, then clear both via null.
    const sess = await env.services.requirements.createSession({
      requirementId: created1.requirement.id,
      projectId: 'proj_web',
      taskId: 'T-2',
    })
    expect(sess.record.projectId).toBe('proj_web')
    expect(sess.record.taskId).toBe('T-2')
    expect((await env.taskStore.listTasks(created1.requirement)).find(t => t.id === 'T-2')?.sessionIds).toContain(
      sess.sessionId,
    )

    const cleared = await env.services.requirements.bindOrUnbindSession({
      requirementId: created1.requirement.id,
      sessionId: sess.sessionId,
      action: 'bind',
      projectId: null,
      taskId: null,
    })
    expect(cleared.record?.projectId).toBeUndefined()
    expect(cleared.record?.taskId).toBeUndefined()
    expect(cleared.record?.role).toBe('coordinator')

    // Single-ownership conflict returns 409 session-ownership-conflict.
    await expect(
      env.services.requirements.bindOrUnbindSession({
        requirementId: created2.requirement.id,
        sessionId: sess.sessionId,
        action: 'bind',
      }),
    ).rejects.toMatchObject({
      code: 'session-ownership-conflict',
      httpStatus: 409,
    })

    // Enable worktree mode on req1 -> resolves main-repo collision.
    const enabledWt = await env.services.requirements.enableWorktreeMode({
      requirementId: created1.requirement.id,
      branchName: 'feat/alert',
    })
    expect(enabledWt.requirement.worktreeMode.enabled).toBe(true)
    expect((await env.services.getState()).repoCollisions).toHaveLength(0)

    // Creating a project-focus session anchored on a worktree lazily creates a focus workspace
    // and tracks it inside managedFocusWorkspaceIds.
    const wtFocus = await env.services.requirements.createSession({
      requirementId: created1.requirement.id,
      projectId: 'proj_web',
    })
    const reqAfterFocus = env.registry.getSnapshot().requirements.find(r => r.id === created1.requirement.id)!
    expect(reqAfterFocus.managedFocusWorkspaceIds).toEqual([wtFocus.workspaceId])
    expect(env.fakeDsh.registry.get(wtFocus.workspaceId)).toBeDefined()

    // Cleaning worktrees with deleteManagedFocusWorkspaces=true unregisters the temporary focus workspace
    // while keeping the session intact.
    const cleaned = await env.services.requirements.cleanWorktrees({
      requirementId: created1.requirement.id,
      deleteManagedFocusWorkspaces: true,
    })
    expect(cleaned.deletedFocusWorkspaceIds).toEqual([wtFocus.workspaceId])
    expect(env.fakeDsh.registry.get(wtFocus.workspaceId)).toBeUndefined()
    expect(cleaned.requirement.managedFocusWorkspaceIds).toBeUndefined()
    expect(env.fakeDsh.sessions.has(wtFocus.sessionId)).toBe(true)

    // Archive skips active session and unarchive restores pin state.
    env.fakeDsh.pinSessionIds.add(sess.sessionId)
    env.fakeDsh.activeSessionIds.add(wtFocus.sessionId)
    const archived = await env.services.requirements.archiveSessions(created1.requirement.id)
    expect(archived.archivedIds).toEqual([sess.sessionId])
    expect(archived.skippedActive.map(s => s.sessionId)).toEqual([wtFocus.sessionId])
    expect(env.fakeDsh.pinSessionIds.has(sess.sessionId)).toBe(false)

    const undone = await env.services.requirements.unarchiveSessions(created1.requirement.id)
    expect(undone.restoredIds).toEqual([sess.sessionId])
    expect(undone.restoredPinnedIds).toEqual([sess.sessionId])
    expect(env.fakeDsh.pinSessionIds.has(sess.sessionId)).toBe(true)
  })

  it('TaskService: enforces CAS 409, DAG cycles 409, handoff newlyReadyTasks, and single/batch Fan-Out dispatch', async () => {
    const root = await makeTempDir()
    const repoWeb = join(root, 'web')
    const repoApi = join(root, 'api')
    await mkdir(repoWeb, { recursive: true })
    await mkdir(repoApi, { recursive: true })

    const env = setupRuntime({ enablePromptDispatch: true })
    const { panel } = await env.services.panels.createPanel({
      name: 'Hub',
      panelRoot: join(root, 'panel'),
      projects: [
        { id: 'proj_web', name: 'web', path: repoWeb },
        { id: 'proj_api', name: 'api', path: repoApi },
      ],
    })
    const { requirement } = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'DAG Workflow',
      projectIds: ['proj_web', 'proj_api'],
    })

    // Upsert auto-generates T-1, T-2, T-3.
    const upserted = await env.services.tasks.upsertTasks({
      requirementId: requirement.id,
      items: [
        {
          title: 'Build schema',
          projectId: 'proj_api',
          writeScopes: ['src/shared'],
          acceptanceCriteria: [
            { text: 'Define types', done: false },
            { text: 'Add tests', done: false },
          ],
        },
        {
          title: 'Implement backend handler',
          projectId: 'proj_api',
          blockedBy: ['T-1'],
          writeScopes: ['src/api/routes'],
        },
        {
          title: 'Implement backend middleware',
          projectId: 'proj_api',
          blockedBy: ['T-1'],
          writeScopes: ['src/api'],
        },
      ],
    })
    expect(upserted.tasks.map(t => t.id)).toEqual(['T-1', 'T-2', 'T-3'])
    expect(upserted.summary).toMatchObject({ total: 3, pending: 3, ready: 1 })

    // CAS revision conflict returns 409 task-revision-conflict and does not corrupt state.
    await expect(
      env.services.tasks.upsertTasks({
        requirementId: requirement.id,
        items: [{ id: 'T-1', expectedRevision: 99, title: 'Stale write' }],
      }),
    ).rejects.toMatchObject({
      code: 'task-revision-conflict',
      httpStatus: 409,
    })

    // Cycle detection returns 409 task-cycle-detected.
    await expect(
      env.services.tasks.upsertTasks({
        requirementId: requirement.id,
        items: [{ id: 'T-1', expectedRevision: 1, blockedBy: ['T-2'] }],
      }),
    ).rejects.toMatchObject({
      code: 'task-cycle-detected',
      httpStatus: 409,
    })

    // Missing blocker returns 400 bad-request.
    await expect(
      env.services.tasks.upsertTasks({
        requirementId: requirement.id,
        items: [{ id: 'T-2', blockedBy: ['T-999'] }],
      }),
    ).rejects.toMatchObject({
      code: 'bad-request',
      httpStatus: 400,
    })

    // Handoff T-1 as done: checks criteria, records callerSessionId, unlocks T-2 & T-3 as newlyReadyTasks!
    const handoff = await env.services.tasks.handoffTask(
      {
        requirementId: requirement.id,
        taskId: 'T-1',
        expectedRevision: 1,
        status: 'done',
        summary: 'Schema and tests landed',
        verification: 'pnpm test passed',
        artifacts: ['src/shared/types.ts'],
        completedCriteriaIndices: [0, 1],
      },
      { callerSessionId: 'sess_caller_1' },
    )
    expect(handoff.task.status).toBe('done')
    expect(handoff.task.acceptanceCriteria.every(c => c.done)).toBe(true)
    expect(handoff.task.sessionIds).toContain('sess_caller_1')
    expect(handoff.newlyReadyTasks.map(t => t.id)).toEqual(['T-2', 'T-3'])

    const readySummary = await env.services.tasks.getReadySummary(requirement.id, 'proj_api')
    expect(readySummary.readyTasks.map(t => t.id)).toEqual(['T-2', 'T-3'])

    // Batch Fan-Out dispatch on overlapping writeScopes ('src/api/routes' vs 'src/api'):
    // produces non-blocking warning, creates distinct sessions, marks in_progress, and sends structured prompts!
    const fanOut = await env.services.tasks.dispatchTasks({
      requirementId: requirement.id,
      taskIds: ['T-2', 'T-3'],
      autoPrompt: true,
      customPromptPrefix: 'Wave 1 execution:',
    })
    expect(fanOut.warnings.some(w => w.includes('T-2') && w.includes('T-3'))).toBe(true)
    expect(fanOut.dispatched).toHaveLength(2)
    expect(fanOut.dispatched[0]?.sessionId).not.toBe(fanOut.dispatched[1]?.sessionId)
    expect(fanOut.dispatched.every(d => d.prompted && d.record.source === 'task-dispatch')).toBe(true)

    expect(env.fakeDsh.promptRequests).toHaveLength(2)
    expect(env.fakeDsh.promptRequests[0]?.text).toContain('Wave 1 execution:')
    expect(env.fakeDsh.promptRequests[0]?.text).toContain('T-2')
    expect(env.fakeDsh.promptRequests[0]?.text).toContain('src/api/routes')

    const listedAfterDispatch = await env.services.tasks.listTasks({ requirementId: requirement.id })
    expect(listedAfterDispatch.summary.inProgress).toBe(2)
    expect(listedAfterDispatch.tasks.find(t => t.id === 'T-2')?.ownerSessionId).toBe(fanOut.dispatched[0]?.sessionId)

    // When host lacks sessionController.prompt, autoPrompt: true fails loudly with 503.
    env.fakeDsh.setPromptDispatchEnabled(false)
    let promptErr: unknown
    try {
      await env.services.tasks.dispatchTasks({
        requirementId: requirement.id,
        taskIds: ['T-2'],
        autoPrompt: true,
      })
    } catch (err) {
      promptErr = err
    }
    expect(promptErr).toBeInstanceOf(HubDomainError)
    expect((promptErr as HubDomainError).code).toBe('prompt-dispatch-unavailable')
    expect((promptErr as HubDomainError).httpStatus).toBe(503)

    // Deleting a task removes downstream blockedBy references cleanly.
    const extra = await env.services.tasks.upsertTasks({
      requirementId: requirement.id,
      items: [{ title: 'Followup', blockedBy: ['T-3'] }],
    })
    expect(extra.tasks.find(t => t.id === 'T-4')?.blockedBy).toEqual(['T-3'])

    const deleted = await env.services.tasks.deleteTask({ requirementId: requirement.id, taskId: 'T-3' })
    expect(deleted.deleted).toBe(true)
    expect(deleted.tasks.find(t => t.id === 'T-4')?.blockedBy).toEqual([])
  })

  it('DeliveryService: aggregates read-only Git repo status and latest session workspaceChanges summaries', async () => {
    const root = await makeTempDir()
    const repoApi = join(root, 'api')
    await mkdir(repoApi, { recursive: true })

    const env = setupRuntime({ enableWorkspaceChanges: true })
    env.fakeDsh.setGitWorktreeService({
      apiVersion: 1,
      async inspectRepo() {
        return { isGitRepo: true, currentBranch: 'main', branches: ['main'] }
      },
      async ensureWorktree() {
        return { worktreePath: repoApi, branch: 'main', reused: true }
      },
      async inspectWorktree() {
        return { exists: true, dirty: 4, ahead: 2, branch: 'main' }
      },
      async removeWorktree() {
        return { removed: true }
      },
    })

    const { panel } = await env.services.panels.createPanel({
      name: 'Hub',
      panelRoot: join(root, 'panel'),
      projects: [{ id: 'proj_api', name: 'api', path: repoApi }],
    })
    const { requirement } = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'Delivery Matrix',
      projectIds: ['proj_api'],
    })

    const sess = await env.services.requirements.createSession({
      requirementId: requirement.id,
      title: 'API Worker',
    })

    env.dsh.trackWorkspaceChangesEvent(sess.sessionId, 12, 3)
    env.fakeDsh.setWorkspaceChangesSummary(sess.sessionId, 12, {
      turn: 3,
      cwd: repoApi,
      total: 2,
      added: 45,
      deleted: 10,
      files: [
        { path: 'src/routes.ts', display: 'src/routes.ts', added: 40, deleted: 8 },
        { path: 'assets/logo.png', display: 'assets/logo.png', added: 5, deleted: 2, binary: true },
      ],
    })

    const delivery = await env.services.delivery.inspectChanges(requirement.id)
    expect(delivery.gitWorktreeAvailable).toBe(true)
    expect(delivery.projects).toHaveLength(1)
    expect(delivery.projects[0]).toMatchObject({
      projectId: 'proj_api',
      isWorktree: false,
      isGitRepo: true,
      branch: 'main',
      uncommittedCount: 4,
      aheadCount: 2,
      dirAvailable: true,
    })

    expect(delivery.sessionChanges).toHaveLength(1)
    expect(delivery.sessionChanges[0]).toMatchObject({
      sessionId: sess.sessionId,
      sessionTitle: 'API Worker',
      turn: 3,
      seq: 12,
      totalFiles: 2,
      added: 45,
      deleted: 10,
    })
    expect(delivery.sessionChanges[0]?.files[1]?.binary).toBe(true)

    // Degrades cleanly when gitWorktreeService is absent.
    env.fakeDsh.setGitWorktreeService(undefined)
    const degraded = await env.services.delivery.inspectChanges(requirement.id)
    expect(degraded.gitWorktreeAvailable).toBe(false)
    expect(degraded.projects[0]?.dirAvailable).toBe(true)
    expect(degraded.projects[0]?.isGitRepo).toBeUndefined()
  })

  it('preserves V1 defensive invariants: workspace main-dir collision guard, focus cwd=req.dirPath, pinned-blank skip, null task clears, autoPrompt=false dispatch, and conservative delete/rebuild', async () => {
    const root = await makeTempDir()
    const repoWeb = join(root, 'web')
    const sharedReqDir = join(root, 'existing-req-dir')
    await mkdir(repoWeb, { recursive: true })
    await mkdir(sharedReqDir, { recursive: true })

    const env = setupRuntime({ enablePromptDispatch: true })

    // Pre-existing workspace on sharedReqDir must be reused without overwriting its title.
    const preexistingWs = await env.fakeDsh.registry.create(sharedReqDir, 'My Existing Workspace')

    const { panel } = await env.services.panels.createPanel({
      name: 'Hub',
      panelRoot: join(root, 'panel'),
      projects: [{ id: 'proj_web', name: 'web', path: repoWeb }],
    })

    const created = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'Shared Dir Req',
      dirMode: 'existing',
      existingDirPath: sharedReqDir,
      projectIds: ['proj_web'],
    })
    expect(created.requirement.workspaceId).toBe(preexistingWs.id)
    expect(env.fakeDsh.registry.get(preexistingWs.id)?.title).toBe('My Existing Workspace')
    expect(created.warnings.some(w => w.includes('already had an existing DSH workspace'))).toBe(true)

    // Focus session starts in req.dirPath, attaches to project workspace, and never adopts stray unbound drafts.
    const focus1 = await env.services.requirements.createSession({
      requirementId: created.requirement.id,
      projectId: 'proj_web',
    })
    expect(normalizePath(env.fakeDsh.sessions.get(focus1.sessionId)!.header!.cwd!)).toBe(created.requirement.dirPath)
    expect(focus1.workspaceId).not.toBe(created.requirement.workspaceId)

    // Pinning a blank draft prevents reusing it as a stale fixed title.
    env.fakeDsh.titles.set(focus1.sessionId, 'Pinned Legacy Title')
    env.fakeDsh.pinnedTitleSessions.add(focus1.sessionId)
    const focus2 = await env.services.requirements.createSession({
      requirementId: created.requirement.id,
      projectId: 'proj_web',
    })
    expect(focus2.sessionId).not.toBe(focus1.sessionId)

    // Upsert tasks with null field clearing and diamond dependency newlyReadyTasks check.
    await env.services.tasks.upsertTasks({
      requirementId: created.requirement.id,
      items: [
        { title: 'Left', description: 'temp', priority: 'high', projectId: 'proj_web' },
        { title: 'Right', projectId: 'proj_web' },
        { title: 'Join', blockedBy: ['T-1', 'T-2'] },
        { title: 'Already Ready' },
      ],
    })

    const clearedFields = await env.services.tasks.upsertTasks({
      requirementId: created.requirement.id,
      items: [{ id: 'T-1', expectedRevision: 1, description: null, priority: null, projectId: null }],
    })
    const t1 = clearedFields.tasks.find(t => t.id === 'T-1')!
    expect(t1.description).toBeUndefined()
    expect(t1.priority).toBeUndefined()
    expect(t1.projectId).toBeUndefined()

    // Canceling a task that still has dependents fails DAG validation with 400.
    await expect(
      env.services.tasks.upsertTasks({
        requirementId: created.requirement.id,
        items: [{ id: 'T-1', status: 'canceled' }],
      }),
    ).rejects.toMatchObject({ code: 'bad-request', httpStatus: 400 })

    // Diamond handoff: T-3 only becomes newlyReady when BOTH T-1 and T-2 are done, and T-4 is excluded.
    const h1 = await env.services.tasks.handoffTask({
      requirementId: created.requirement.id,
      taskId: 'T-1',
      status: 'done',
      summary: 'Left complete',
    })
    expect(h1.newlyReadyTasks).toEqual([])

    const h2 = await env.services.tasks.handoffTask({
      requirementId: created.requirement.id,
      taskId: 'T-2',
      status: 'done',
      summary: 'Right complete',
    })
    expect(h2.newlyReadyTasks.map(t => t.id)).toEqual(['T-3'])

    // Single dispatch with autoPrompt: false opens/binds session without sending prompt or marking in_progress.
    const manualDispatch = await env.services.tasks.dispatchTasks({
      requirementId: created.requirement.id,
      taskIds: ['T-3'],
      autoPrompt: false,
    })
    expect(manualDispatch.dispatched).toHaveLength(1)
    expect(manualDispatch.dispatched[0]?.prompted).toBe(false)
    expect(env.fakeDsh.promptRequests).toHaveLength(0)
    const t3AfterManual = (await env.services.tasks.listTasks({ requirementId: created.requirement.id })).tasks.find(
      t => t.id === 'T-3',
    )
    expect(t3AfterManual?.status).toBe('pending')

    // Rebuild missing workspace persists a new workspaceId.
    env.fakeDsh.deleteWorkspaceDirectly(created.requirement.workspaceId)
    const rebuilt = await env.services.requirements.rebuildWorkspace(created.requirement.id)
    expect(rebuilt.requirement.workspaceId).not.toBe(created.requirement.workspaceId)
    expect(env.fakeDsh.registry.get(rebuilt.requirement.workspaceId)).toBeDefined()

    // Conservative deleteRequirement evicts task cache without deleting host workspace.
    const deleted = await env.services.requirements.deleteRequirement(created.requirement.id)
    expect(deleted.deleted).toBe(true)
    expect(env.taskStore.evictedRequirementIds).toContain(created.requirement.id)
    expect(env.fakeDsh.registry.get(rebuilt.requirement.workspaceId)).toBeDefined()
  })
})
