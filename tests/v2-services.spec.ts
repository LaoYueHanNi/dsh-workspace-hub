import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GitWorktreeBridgeService, HubDomainEvent } from '../src/shared/types.ts'
import { normalizePath, pathCompareKey } from '../src/shared/naming.ts'
import { HubDomainError } from '../src/host/errors.ts'
import { HubEventBus } from '../src/host/event-bus.ts'
import { SESSION_TOOLS_ENVELOPE_RE } from '../src/host/session-bridge.ts'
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
    await mkdir(join(repoWeb, '.git'), { recursive: true })
    await mkdir(join(repoApi, '.git'), { recursive: true })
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

    // Clear priority via null and move to in_progress (status/priority-only edit does not rewrite AGENTS.md).
    const reqAgentsSyncBefore = env.agentsMd.requirementSyncCount
    const updated1Status = await env.services.requirements.updateRequirement({
      requirementId: created1.requirement.id,
      priority: null,
      status: 'in_progress',
    })
    expect(updated1Status.requirement.priority).toBeUndefined()
    expect(updated1Status.requirement.status).toBe('in_progress')
    expect(env.agentsMd.requirementSyncCount).toBe(reqAgentsSyncBefore)

    // Updating description DOES sync <reqDir>/AGENTS.md because it renders description (M-3).
    const updated1 = await env.services.requirements.updateRequirement({
      requirementId: created1.requirement.id,
      description: null,
    })
    expect(updated1.requirement.description).toBeUndefined()
    expect(env.agentsMd.requirementSyncCount).toBe(reqAgentsSyncBefore + 1)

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
    await mkdir(join(repoWeb, '.git'), { recursive: true })
    await mkdir(join(repoApi, '.git'), { recursive: true })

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
    // produces non-blocking structured warning, creates distinct sessions, marks in_progress, and sends structured prompts!
    const eventsBeforeDispatch = env.events.length
    const fanOut = await env.services.tasks.dispatchTasks({
      requirementId: requirement.id,
      taskIds: ['T-2', 'T-3'],
      autoPrompt: true,
      customPromptPrefix: 'Wave 1 execution:',
    })
    expect(
      fanOut.warnings.some(
        w => w.code === 'write-scope-batch-overlap' && w.message.includes('T-2') && w.message.includes('T-3'),
      ),
    ).toBe(true)
    expect(fanOut.dispatched).toHaveLength(2)
    expect(fanOut.failed).toEqual([])
    expect(fanOut.dispatched[0]?.sessionId).not.toBe(fanOut.dispatched[1]?.sessionId)
    expect(fanOut.dispatched.every(d => d.prompted && d.record.source === 'task-dispatch')).toBe(true)

    // S-2: session.changed published by dispatchTasks must NOT fabricate runtime.active = true.
    const dispatchSessionEvents = env.events
      .slice(eventsBeforeDispatch)
      .filter((e): e is Extract<HubDomainEvent, { kind: 'session.changed' }> => e.kind === 'session.changed')
    expect(dispatchSessionEvents.length).toBeGreaterThanOrEqual(2)
    for (const ev of dispatchSessionEvents) {
      expect(ev.runtime?.active).not.toBe(true)
    }
    const taskDispatchEvents = dispatchSessionEvents.filter(e => e.record.source === 'task-dispatch')
    expect(taskDispatchEvents).toHaveLength(2)
    for (const ev of taskDispatchEvents) {
      expect(ev.runtime).toBeUndefined()
    }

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
    expect(
      created.warnings.some(
        w => w.code === 'workspace-reused-existing' && w.message.includes('already had an existing DSH workspace'),
      ),
    ).toBe(true)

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

    // M-2: Canceling a task that has existing dependents succeeds and downstream records it in canceledBlockers;
    // adding a NEW dependency pointing to a canceled task is still rejected with 400.
    const canceledRes = await env.services.tasks.upsertTasks({
      requirementId: created.requirement.id,
      items: [{ id: 'T-4', status: 'canceled' }],
    })
    expect(canceledRes.tasks.find(t => t.id === 'T-4')?.status).toBe('canceled')
    await expect(
      env.services.tasks.upsertTasks({
        requirementId: created.requirement.id,
        items: [{ id: 'T-1', blockedBy: ['T-4'] }],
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

  it('enforces S-3 workflow transitions, S-5 dispatch failure isolation & concurrency lock, and M-3 referential cleanup', async () => {
    const root = await makeTempDir()
    const repoApi = join(root, 'api')
    const wtApi = join(repoApi, '.dsh', 'gitworktree', 'feat-clean')
    await mkdir(repoApi, { recursive: true })
    await mkdir(wtApi, { recursive: true })

    const env = setupRuntime({ enablePromptDispatch: true })
    env.fakeDsh.setGitWorktreeService({
      apiVersion: 1,
      async inspectRepo() {
        return { isGitRepo: true, currentBranch: 'main', branches: ['main'] }
      },
      async ensureWorktree(input) {
        return { worktreePath: wtApi, branch: input.branch, reused: false }
      },
      async inspectWorktree() {
        return { exists: true, uncommittedCount: 0, aheadCount: 0, branch: 'feat/clean' }
      },
      async removeWorktree() {
        return { removed: true }
      },
    })

    const { panel } = await env.services.panels.createPanel({
      name: 'Safety Suite',
      panelRoot: join(root, 'panel-safety'),
      projects: [{ id: 'proj_api', name: 'api', path: repoApi }],
    })

    // S-3: invalid initial status rejected.
    await expect(
      env.services.requirements.createRequirement({
        panelId: panel.id,
        title: 'Bad Initial',
        status: 'completed',
        projectIds: [],
      }),
    ).rejects.toMatchObject({ code: 'bad-request', httpStatus: 400 })

    const { requirement } = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'Workflow & Dispatch',
      status: 'shaping',
      projectIds: ['proj_api'],
      enableWorktree: true,
      branchName: 'feat/clean',
    })

    // S-3: shaping -> completed is illegal; shaping -> in_progress -> shaping (rollback) is legal.
    await expect(
      env.services.requirements.updateRequirement({
        requirementId: requirement.id,
        status: 'completed',
      }),
    ).rejects.toMatchObject({
      code: 'requirement-invalid-transition',
      httpStatus: 409,
    })

    await env.services.requirements.updateRequirement({ requirementId: requirement.id, status: 'in_progress' })
    const rolledBack = await env.services.requirements.updateRequirement({
      requirementId: requirement.id,
      status: 'shaping',
    })
    expect(rolledBack.requirement.status).toBe('shaping')
    await env.services.requirements.updateRequirement({ requirementId: requirement.id, status: 'in_progress' })

    // Create 5 tasks: T-1, T-2, T-3 ready; T-4 blocked by T-1; T-5 ready for concurrency test.
    await env.services.tasks.upsertTasks({
      requirementId: requirement.id,
      items: [
        { title: 'Task 1', projectId: 'proj_api' },
        { title: 'Task 2', projectId: 'proj_api' },
        { title: 'Task 3', projectId: 'proj_api' },
        { title: 'Task 4 Blocked', projectId: 'proj_api', blockedBy: ['T-1'] },
        { title: 'Task 5 Race', projectId: 'proj_api' },
      ],
    })

    // S-5: pre-flight rejects non-ready T-4, and partial promptSession failure on T-2 rolls T-2 back to pending
    // while T-1 & T-3 succeed and tasks.changed fires only once.
    const origPrompt = env.dsh.promptSession.bind(env.dsh)
    let promptCall = 0
    env.dsh.promptSession = async (req) => {
      promptCall += 1
      if (promptCall === 2) {
        throw new Error('simulated transient prompt failure')
      }
      return origPrompt(req)
    }

    const eventsBefore = env.events.length
    const batch = await env.services.tasks.dispatchTasks({
      requirementId: requirement.id,
      taskIds: ['T-1', 'T-2', 'T-3', 'T-4'],
      autoPrompt: true,
    })
    env.dsh.promptSession = origPrompt

    expect(batch.dispatched.map(d => d.taskId)).toEqual(['T-1', 'T-3'])
    expect(batch.failed.map(f => [f.taskId, f.code])).toEqual([
      ['T-4', 'task-not-ready'],
      ['T-2', 'internal-error'],
    ])

    const tasksChangedCount = env.events
      .slice(eventsBefore)
      .filter(e => e.kind === 'tasks.changed').length
    expect(tasksChangedCount).toBe(1)

    const tasksAfter = (await env.services.tasks.listTasks({ requirementId: requirement.id })).tasks
    const t2After = tasksAfter.find(t => t.id === 'T-2')!
    expect(t2After.status).toBe('pending')
    expect(t2After.ownerSessionId).toBeUndefined()
    // Session created for T-2 remains recorded so user can inspect it, even though claim rolled back.
    expect(t2After.sessionIds.length).toBe(1)

    // S-5: dispatching already-claimed T-1 fails with task-already-claimed.
    const reDispatch = await env.services.tasks.dispatchTasks({
      requirementId: requirement.id,
      taskIds: ['T-1'],
      autoPrompt: true,
    })
    expect(reDispatch.dispatched).toEqual([])
    expect(reDispatch.failed).toEqual([
      expect.objectContaining({ taskId: 'T-1', code: 'task-already-claimed' }),
    ])

    // S-5: concurrent dispatch of the same task T-5 succeeds exactly once.
    const [raceA, raceB] = await Promise.all([
      env.services.tasks.dispatchTasks({ requirementId: requirement.id, taskIds: ['T-5'], autoPrompt: true }),
      env.services.tasks.dispatchTasks({ requirementId: requirement.id, taskIds: ['T-5'], autoPrompt: true }),
    ])
    expect(raceA.dispatched.length + raceB.dispatched.length).toBe(1)
    expect(raceA.failed.length + raceB.failed.length).toBe(1)

    // M-3: deleteTask clears dangling taskId from bound sessions and publishes session.changed.
    const t1SessionId = batch.dispatched.find(d => d.taskId === 'T-1')!.sessionId
    expect(env.registry.getSnapshot().sessions[t1SessionId]?.taskId).toBe('T-1')
    const eventsBeforeDel = env.events.length
    await env.services.tasks.deleteTask({ requirementId: requirement.id, taskId: 'T-1' })
    expect(env.registry.getSnapshot().sessions[t1SessionId]?.taskId).toBeUndefined()
    expect(
      env.events
        .slice(eventsBeforeDel)
        .some(e => e.kind === 'session.changed' && e.record.sessionId === t1SessionId),
    ).toBe(true)

    // M-3: removing a project with an active worktree emits worktree-removed-project-leftover warning
    // and clears dangling projectId from both remaining tasks and bound sessions.
    const removedProj = await env.services.requirements.updateRequirement({
      requirementId: requirement.id,
      removeProjectIds: ['proj_api'],
    })
    expect(removedProj.warnings.some(w => w.code === 'worktree-removed-project-leftover')).toBe(true)
    expect(env.registry.getSnapshot().sessions[t1SessionId]?.projectId).toBeUndefined()
    const tasksAfterProjRemove = (await env.services.tasks.listTasks({ requirementId: requirement.id })).tasks
    expect(tasksAfterProjRemove.every(t => t.projectId === undefined)).toBe(true)
  })

  it('assigns dedicated "task" role for project-less tasks across dispatch, createSession, bind/rebind, project removal, deleteTask, and claimTask', async () => {
    const root = await makeTempDir()
    const repoApi = join(root, 'api')
    await mkdir(repoApi, { recursive: true })

    const env = setupRuntime({ enablePromptDispatch: true })
    const { panel } = await env.services.panels.createPanel({
      name: 'Market Analytics',
      panelRoot: join(root, 'panel-analytics'),
      projects: [{ id: 'proj_api', name: 'api', path: repoApi }],
    })

    // 1. Requirement with NO attached projects (exact reproducer from issue report).
    const { requirement: reqNoProj } = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: '插件市场数据分析（长期）',
      status: 'in_progress',
      projectIds: [],
      initialTasks: [
        { title: 'npm 数据接口调研' },
        { title: '全市场插件清单与 npm 映射' },
      ],
    })

    const coord = await env.services.requirements.createSession({ requirementId: reqNoProj.id })
    expect(coord.record.role).toBe('coordinator')
    expect(coord.record.taskId).toBeUndefined()

    // Dispatch ready tasks without projectId -> role MUST be 'task', never 'coordinator'.
    const dispatched = await env.services.tasks.dispatchTasks({
      requirementId: reqNoProj.id,
      taskIds: ['T-1', 'T-2'],
      autoPrompt: true,
    })
    expect(dispatched.failed).toEqual([])
    expect(dispatched.dispatched).toHaveLength(2)
    for (const item of dispatched.dispatched) {
      expect(item.record.role).toBe('task')
      expect(item.record.source).toBe('task-dispatch')
      expect(item.record.projectId).toBeUndefined()
      expect(item.workspaceId).toBe(reqNoProj.workspaceId)
    }

    // Deleting a task clears dangling taskId while preserving 'task' role (never silently promotes to coordinator).
    const t2Sid = dispatched.dispatched.find(d => d.taskId === 'T-2')!.sessionId
    await env.services.tasks.deleteTask({ requirementId: reqNoProj.id, taskId: 'T-2' })
    expect(env.registry.getSnapshot().sessions[t2Sid]?.taskId).toBeUndefined()
    expect(env.registry.getSnapshot().sessions[t2Sid]?.role).toBe('task')

    // Rebinding via bindOrUnbindSession transitions roles cleanly:
    // - clearing taskId on a 'task' session -> 'coordinator'
    // - setting taskId on a 'coordinator' session -> 'task'
    // - manual-bind of an unbound session with only taskId -> 'task'
    const backToCoord = await env.services.requirements.bindOrUnbindSession({
      requirementId: reqNoProj.id,
      sessionId: t2Sid,
      action: 'bind',
      taskId: null,
    })
    expect(backToCoord.record?.role).toBe('coordinator')

    const promotedToTask = await env.services.requirements.bindOrUnbindSession({
      requirementId: reqNoProj.id,
      sessionId: t2Sid,
      action: 'bind',
      taskId: 'T-1',
    })
    expect(promotedToTask.record?.role).toBe('task')
    expect(promotedToTask.record?.taskId).toBe('T-1')

    const manualTaskBind = await env.services.requirements.bindOrUnbindSession({
      requirementId: reqNoProj.id,
      sessionId: 'sess_manual_task',
      action: 'bind',
      taskId: 'T-1',
    })
    expect(manualTaskBind.record?.role).toBe('task')
    expect(manualTaskBind.record?.taskId).toBe('T-1')

    // Coordinator calling claimTask directly does NOT pollute coordinator record with taskId.
    const addedTask = await env.services.tasks.upsertTasks({
      requirementId: reqNoProj.id,
      items: [{ title: 'Quick check task' }],
    })
    const addedTaskId = addedTask.changedTasks[0]!.id
    const claimedByCoord = await env.services.tasks.claimTask({
      requirementId: reqNoProj.id,
      taskId: addedTaskId,
      sessionId: coord.sessionId,
    })
    expect(claimedByCoord.task.ownerSessionId).toBe(coord.sessionId)
    expect(env.registry.getSnapshot().sessions[coord.sessionId]?.role).toBe('coordinator')
    expect(env.registry.getSnapshot().sessions[coord.sessionId]?.taskId).toBeUndefined()

    // 2. Requirement WITH attached project:
    // - task with projectId stays 'project-focus'
    // - removing the attached project downgrades project-focus+taskId -> 'task' and project-focus(no task) -> 'coordinator'
    const { requirement: reqWithProj } = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'With Project',
      status: 'in_progress',
      projectIds: ['proj_api'],
      initialTasks: [
        { title: 'API task', projectId: 'proj_api' },
        { title: 'Cross-cutting task' },
      ],
    })

    const dispMixed = await env.services.tasks.dispatchTasks({
      requirementId: reqWithProj.id,
      taskIds: ['T-1', 'T-2'],
      autoPrompt: true,
    })
    const apiTaskSess = dispMixed.dispatched.find(d => d.taskId === 'T-1')!
    const genericTaskSess = dispMixed.dispatched.find(d => d.taskId === 'T-2')!
    expect(apiTaskSess.record.role).toBe('project-focus')
    expect(apiTaskSess.record.projectId).toBe('proj_api')
    expect(genericTaskSess.record.role).toBe('task')
    expect(genericTaskSess.record.projectId).toBeUndefined()

    const plainProjectSess = await env.services.requirements.createSession({
      requirementId: reqWithProj.id,
      projectId: 'proj_api',
    })
    expect(plainProjectSess.record.role).toBe('project-focus')

    await env.services.requirements.updateRequirement({
      requirementId: reqWithProj.id,
      removeProjectIds: ['proj_api'],
    })
    expect(env.registry.getSnapshot().sessions[apiTaskSess.sessionId]).toMatchObject({
      role: 'task',
      taskId: 'T-1',
    })
    expect(env.registry.getSnapshot().sessions[apiTaskSess.sessionId]?.projectId).toBeUndefined()
    expect(env.registry.getSnapshot().sessions[plainProjectSess.sessionId]?.role).toBe('coordinator')
    expect(env.registry.getSnapshot().sessions[plainProjectSess.sessionId]?.projectId).toBeUndefined()
  })

  it('delivers dispatch wave callbacks to dispatching parent session across single, parallel batch, early unlock, blocked, concurrency, UI silence, and degradation guards', async () => {
    const root = await makeTempDir()
    const repoApi = join(root, 'repo-api')
    await mkdir(repoApi, { recursive: true })

    const env = setupRuntime({ enablePromptDispatch: true })
    const { panel } = await env.services.panels.createPanel({
      name: 'Callback Suite',
      panelRoot: join(root, 'panel-cb'),
      projects: [{ id: 'proj_api', name: 'api', path: repoApi }],
    })
    const { requirement: req } = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'Wave Callback Flow',
      status: 'in_progress',
      projectIds: ['proj_api'],
    })

    const coord = await env.services.requirements.createSession({ requirementId: req.id })
    const coord2 = await env.services.requirements.createSession({ requirementId: req.id, title: 'Coord Backup' })

    const promptsFor = (sid: string) => env.fakeDsh.promptRequests.filter(p => p.sessionId === sid)

    // 1. Single task dispatch by coordinator -> handoff(done) immediately reports back with formatted message.
    await env.services.tasks.upsertTasks({
      requirementId: req.id,
      items: [{ id: 'T-1', title: 'Single task', projectId: 'proj_api' }],
    })
    const d1 = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-1'], autoPrompt: true },
      { callerSessionId: coord.sessionId },
    )
    expect(d1.dispatched).toHaveLength(1)
    expect(d1.dispatched[0]!.record.dispatchedBySessionId).toBe(coord.sessionId)
    expect(d1.dispatched[0]!.record.parentSessionId).toBeUndefined()

    const h1 = await env.services.tasks.handoffTask(
      {
        requirementId: req.id,
        taskId: 'T-1',
        status: 'done',
        summary: 'Implemented auth middleware',
        verification: 'pnpm test passed',
        artifacts: ['src/auth.ts'],
      },
      { callerSessionId: d1.dispatched[0]!.sessionId },
    )
    expect(h1.parentNotification).toEqual({ sessionId: coord.sessionId, status: 'sent' })
    expect(h1.task.dispatch?.reportedRevision).toBe(h1.task.revision)

    const coordPrompts1 = promptsFor(coord.sessionId)
    expect(coordPrompts1).toHaveLength(1)
    expect(coordPrompts1[0]!.mode).toBe('queue')
    expect(coordPrompts1[0]!.text.startsWith('[Workspace Hub · 派发任务进度回报]')).toBe(true)
    expect(SESSION_TOOLS_ENVELOPE_RE.test(coordPrompts1[0]!.text)).toBe(false)
    expect(coordPrompts1[0]!.text).toContain('Wave Callback Flow')
    expect(coordPrompts1[0]!.text).toContain(req.id)
    expect(coordPrompts1[0]!.text).toContain('批次全部完成')
    expect(coordPrompts1[0]!.text).toContain('T-1')
    expect(coordPrompts1[0]!.text).toContain('Implemented auth middleware')
    expect(coordPrompts1[0]!.text).toContain('pnpm test passed')
    expect(coordPrompts1[0]!.text).toContain('src/auth.ts')
    expect(coordPrompts1[0]!.text).toContain('in_review')

    // 2. Batch dispatch of 3 parallel tasks -> first 2 defer, 3rd sends one combined summary of all 3.
    await env.services.tasks.upsertTasks({
      requirementId: req.id,
      items: [
        { id: 'T-2', title: 'Parallel A' },
        { id: 'T-3', title: 'Parallel B' },
        { id: 'T-4', title: 'Parallel C' },
      ],
    })
    const dBatch3 = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-2', 'T-3', 'T-4'], autoPrompt: true },
      { callerSessionId: coord.sessionId },
    )
    expect(dBatch3.dispatched).toHaveLength(3)
    const s2 = dBatch3.dispatched.find(d => d.taskId === 'T-2')!.sessionId
    const s3 = dBatch3.dispatched.find(d => d.taskId === 'T-3')!.sessionId
    const s4 = dBatch3.dispatched.find(d => d.taskId === 'T-4')!.sessionId

    const h2 = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-2', status: 'done', summary: 'Summary A' },
      { callerSessionId: s2 },
    )
    expect(h2.parentNotification).toEqual({ sessionId: coord.sessionId, status: 'deferred' })
    expect(promptsFor(coord.sessionId)).toHaveLength(1)

    const h3 = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-3', status: 'done', summary: 'Summary B' },
      { callerSessionId: s3 },
    )
    expect(h3.parentNotification).toEqual({ sessionId: coord.sessionId, status: 'deferred' })
    expect(promptsFor(coord.sessionId)).toHaveLength(1)

    const h4 = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-4', status: 'done', summary: 'Summary C' },
      { callerSessionId: s4 },
    )
    expect(h4.parentNotification).toEqual({ sessionId: coord.sessionId, status: 'sent' })
    expect(promptsFor(coord.sessionId)).toHaveLength(2)
    const msgBatch3 = promptsFor(coord.sessionId)[1]!.text
    expect(msgBatch3).toContain('Summary A')
    expect(msgBatch3).toContain('Summary B')
    expect(msgBatch3).toContain('Summary C')
    expect(msgBatch3).toContain('批次全部完成')

    // 3. Batch of 4 where T-5/T-6/T-7 unlock downstream T-9 while T-8 stays in flight ->
    //    unlock triggers early callback for T-5/T-6/T-7 (noting T-8 in flight and T-9 newly ready);
    //    when T-8 finishes later, only T-8 is reported (no duplicate T-5/T-6/T-7 summaries).
    await env.services.tasks.upsertTasks({
      requirementId: req.id,
      items: [
        { id: 'T-5', title: 'Wave Part 1' },
        { id: 'T-6', title: 'Wave Part 2' },
        { id: 'T-7', title: 'Wave Part 3' },
        { id: 'T-8', title: 'Wave Slow Part 4' },
        { id: 'T-9', title: 'Downstream Integration', blockedBy: ['T-5', 'T-6', 'T-7'] },
      ],
    })
    const dBatch4 = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-5', 'T-6', 'T-7', 'T-8'], autoPrompt: true },
      { callerSessionId: coord.sessionId },
    )
    const sidOf = (tid: string) => dBatch4.dispatched.find(d => d.taskId === tid)!.sessionId

    expect(
      (await env.services.tasks.handoffTask(
        { requirementId: req.id, taskId: 'T-5', status: 'done', summary: 'Done 5' },
        { callerSessionId: sidOf('T-5') },
      )).parentNotification,
    ).toEqual({ sessionId: coord.sessionId, status: 'deferred' })
    expect(
      (await env.services.tasks.handoffTask(
        { requirementId: req.id, taskId: 'T-6', status: 'done', summary: 'Done 6' },
        { callerSessionId: sidOf('T-6') },
      )).parentNotification,
    ).toEqual({ sessionId: coord.sessionId, status: 'deferred' })

    const h7Unlock = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-7', status: 'done', summary: 'Done 7' },
      { callerSessionId: sidOf('T-7') },
    )
    expect(h7Unlock.newlyReadyTasks.map(t => t.id)).toEqual(['T-9'])
    expect(h7Unlock.parentNotification).toEqual({ sessionId: coord.sessionId, status: 'sent' })
    expect(promptsFor(coord.sessionId)).toHaveLength(3)
    const unlockMsg = promptsFor(coord.sessionId)[2]!.text
    expect(unlockMsg).toContain('已解锁新下游任务')
    expect(unlockMsg).toContain('Done 5')
    expect(unlockMsg).toContain('Done 6')
    expect(unlockMsg).toContain('Done 7')
    expect(unlockMsg).toContain('T-8')
    expect(unlockMsg).toContain('同批仍在进行的任务')
    expect(unlockMsg).toContain('T-9')
    expect(unlockMsg).toContain('新解锁的可开始任务')

    const h8Finish = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-8', status: 'done', summary: 'Done 8' },
      { callerSessionId: sidOf('T-8') },
    )
    expect(h8Finish.parentNotification).toEqual({ sessionId: coord.sessionId, status: 'sent' })
    expect(promptsFor(coord.sessionId)).toHaveLength(4)
    const tailMsg = promptsFor(coord.sessionId)[3]!.text
    expect(tailMsg).toContain('Done 8')
    expect(tailMsg).not.toContain('Done 5')
    expect(tailMsg).not.toContain('Done 6')
    expect(tailMsg).not.toContain('Done 7')

    // 4. Blocked task reports immediately with blockedReason even while sibling stays in flight.
    await env.services.tasks.upsertTasks({
      requirementId: req.id,
      items: [
        { id: 'T-10', title: 'Blocked Candidate' },
        { id: 'T-11', title: 'Sibling Running' },
      ],
    })
    const dBlk = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-10', 'T-11'], autoPrompt: true },
      { callerSessionId: coord.sessionId },
    )
    const s10 = dBlk.dispatched.find(d => d.taskId === 'T-10')!.sessionId
    const s11 = dBlk.dispatched.find(d => d.taskId === 'T-11')!.sessionId
    const h10Blocked = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-10', status: 'blocked', summary: 'Missing Stripe webhook secret' },
      { callerSessionId: s10 },
    )
    expect(h10Blocked.parentNotification).toEqual({ sessionId: coord.sessionId, status: 'sent' })
    expect(promptsFor(coord.sessionId)).toHaveLength(5)
    const blockedMsg = promptsFor(coord.sessionId)[4]!.text
    expect(blockedMsg).toContain('有任务卡住')
    expect(blockedMsg).not.toContain('批次全部完成')
    expect(blockedMsg).toContain('Missing Stripe webhook secret')
    expect(blockedMsg).toContain('T-11')

    // Finishing T-11 drains the batch; since T-10 is still stuck, message notes remaining blocked task and does not duplicate T-10.
    const h11Done = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-11', status: 'done', summary: 'Sibling finished' },
      { callerSessionId: s11 },
    )
    expect(h11Done.parentNotification).toEqual({ sessionId: coord.sessionId, status: 'sent' })
    expect(promptsFor(coord.sessionId)).toHaveLength(6)
    expect(promptsFor(coord.sessionId)[5]!.text).toContain('Sibling finished')
    expect(promptsFor(coord.sessionId)[5]!.text).not.toContain('Missing Stripe webhook secret')

    // 5. Concurrent handoff calls in the same batch deliver exactly ONE aggregated callback.
    await env.services.tasks.upsertTasks({
      requirementId: req.id,
      items: [
        { id: 'T-12', title: 'Concurrent 1' },
        { id: 'T-13', title: 'Concurrent 2' },
        { id: 'T-14', title: 'Concurrent 3' },
      ],
    })
    const dConc = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-12', 'T-13', 'T-14'], autoPrompt: true },
      { callerSessionId: coord.sessionId },
    )
    const beforeConc = promptsFor(coord.sessionId).length
    const concResults = await Promise.all(
      dConc.dispatched.map(item =>
        env.services.tasks.handoffTask(
          { requirementId: req.id, taskId: item.taskId, status: 'done', summary: `Conc ${item.taskId}` },
          { callerSessionId: item.sessionId },
        ),
      ),
    )
    const statuses = concResults.map(r => r.parentNotification?.status).sort()
    expect(statuses).toEqual(['deferred', 'deferred', 'sent'])
    expect(promptsFor(coord.sessionId)).toHaveLength(beforeConc + 1)
    const concMsg = promptsFor(coord.sessionId)[beforeConc]!.text
    expect(concMsg).toContain('Conc T-12')
    expect(concMsg).toContain('Conc T-13')
    expect(concMsg).toContain('Conc T-14')

    // 6. UI dispatch (no callerSessionId) never records dispatch meta or sends parent notifications.
    await env.services.tasks.upsertTasks({
      requirementId: req.id,
      items: [{ id: 'T-15', title: 'UI Dispatched Task' }],
    })
    const dUi = await env.services.tasks.dispatchTasks({
      requirementId: req.id,
      taskIds: ['T-15'],
      autoPrompt: true,
    })
    expect(dUi.dispatched[0]!.record.dispatchedBySessionId).toBeUndefined()
    const beforeUi = promptsFor(coord.sessionId).length
    const hUi = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-15', status: 'done', summary: 'UI done' },
      { callerSessionId: dUi.dispatched[0]!.sessionId },
    )
    expect(hUi.parentNotification).toBeUndefined()
    expect(promptsFor(coord.sessionId)).toHaveLength(beforeUi)

    // 7. Guards: self-handoff, archived parent, unbound parent, prompt dispatch unavailable, promptSession throwing.
    await env.services.tasks.upsertTasks({
      requirementId: req.id,
      items: [
        { id: 'T-16', title: 'Self Handoff Guard' },
        { id: 'T-17', title: 'Archived Parent Guard' },
        { id: 'T-18', title: 'Unbound Parent Guard' },
        { id: 'T-19', title: 'Prompt Unavailable Guard' },
        { id: 'T-20', title: 'Prompt Throw Guard' },
      ],
    })

    // 7a. Self-handoff skips to prevent loop.
    const dSelf = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-16'], autoPrompt: true },
      { callerSessionId: coord.sessionId },
    )
    const rev16 = (await env.services.tasks.listTasks({ requirementId: req.id })).tasks.find(t => t.id === 'T-16')!.revision
    const hSelf = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-16', expectedRevision: rev16, status: 'done', summary: 'Parent finished directly' },
      { callerSessionId: coord.sessionId },
    )
    expect(hSelf.parentNotification).toEqual({
      sessionId: coord.sessionId,
      status: 'skipped',
      reason: 'self-handoff',
    })
    expect(dSelf.dispatched[0]!.sessionId).not.toBe(coord.sessionId)

    // 7b. Archived parent skips gracefully.
    const dArch = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-17'], autoPrompt: true },
      { callerSessionId: coord2.sessionId },
    )
    env.fakeDsh.archivedSessionIds.add(coord2.sessionId)
    const hArch = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-17', status: 'done', summary: 'Done while parent archived' },
      { callerSessionId: dArch.dispatched[0]!.sessionId },
    )
    expect(hArch.parentNotification).toEqual({
      sessionId: coord2.sessionId,
      status: 'skipped',
      reason: 'parent-session-archived',
    })
    env.fakeDsh.archivedSessionIds.delete(coord2.sessionId)

    // 7c. Unbound parent skips gracefully.
    const dUnbound = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-18'], autoPrompt: true },
      { callerSessionId: coord2.sessionId },
    )
    await env.registry.unbindSession(coord2.sessionId)
    const hUnbound = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-18', status: 'done', summary: 'Done while parent unbound' },
      { callerSessionId: dUnbound.dispatched[0]!.sessionId },
    )
    expect(hUnbound.parentNotification).toEqual({
      sessionId: coord2.sessionId,
      status: 'skipped',
      reason: 'parent-session-not-found',
    })

    // 7d. promptDispatch unavailable skips gracefully.
    const dUnavail = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-19'], autoPrompt: true },
      { callerSessionId: coord.sessionId },
    )
    env.fakeDsh.setPromptDispatchEnabled(false)
    const hUnavail = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-19', status: 'done', summary: 'Done without prompt service' },
      { callerSessionId: dUnavail.dispatched[0]!.sessionId },
    )
    expect(hUnavail.parentNotification).toEqual({
      sessionId: coord.sessionId,
      status: 'skipped',
      reason: 'prompt-dispatch-unavailable',
    })
    env.fakeDsh.setPromptDispatchEnabled(true)

    // 7e. promptSession throwing logs a warning and returns failed without rolling back handoff.
    const dFail = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-20'], autoPrompt: true },
      { callerSessionId: coord.sessionId },
    )
    const origPrompt = env.dsh.promptSession.bind(env.dsh)
    env.dsh.promptSession = async () => {
      throw new Error('parent session busy error')
    }
    const warnBefore = env.fakeDsh.warnings.length
    const hFail = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-20', status: 'done', summary: 'Done despite callback error' },
      { callerSessionId: dFail.dispatched[0]!.sessionId },
    )
    env.dsh.promptSession = origPrompt
    expect(hFail.task.status).toBe('done')
    expect(hFail.parentNotification).toEqual({
      sessionId: coord.sessionId,
      status: 'failed',
      reason: 'parent session busy error',
    })
    expect(env.fakeDsh.warnings.length).toBeGreaterThan(warnBefore)

    // 8. Dispatch metadata cleanup & rollback:
    // - UI reassign clears old task.dispatch
    // - Session reassign overwrites with new batchId/bySessionId
    // - upsertTasks reopening done task to pending clears old task.dispatch
    // - promptSession failure during reassign restores previous task.dispatch
    await env.services.tasks.upsertTasks({
      requirementId: req.id,
      items: [
        { id: 'T-21', title: 'Reassign & Rollback Target' },
        { id: 'T-22', title: 'Reopen Target' },
      ],
    })
    const d21 = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-21'], autoPrompt: true },
      { callerSessionId: coord.sessionId },
    )
    const t21InitialDispatch = (await env.services.tasks.listTasks({ requirementId: req.id }))
      .tasks.find(t => t.id === 'T-21')!.dispatch
    expect(t21InitialDispatch?.bySessionId).toBe(coord.sessionId)

    // Prompt failure on reassign restores previous dispatch metadata.
    env.dsh.promptSession = async () => {
      throw new Error('transient reassign prompt error')
    }
    const failedReassign = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-21'], autoPrompt: true, reassign: true },
    )
    env.dsh.promptSession = origPrompt
    expect(failedReassign.failed).toHaveLength(1)
    const t21AfterRollback = (await env.services.tasks.listTasks({ requirementId: req.id }))
      .tasks.find(t => t.id === 'T-21')!
    expect(t21AfterRollback.dispatch).toEqual(t21InitialDispatch)

    // UI reassign (no callerSessionId) succeeds and clears old dispatch metadata.
    const uiReassign = await env.services.tasks.dispatchTasks({
      requirementId: req.id,
      taskIds: ['T-21'],
      autoPrompt: true,
      reassign: true,
    })
    expect(uiReassign.dispatched).toHaveLength(1)
    const t21AfterUiReassign = (await env.services.tasks.listTasks({ requirementId: req.id }))
      .tasks.find(t => t.id === 'T-21')!
    expect(t21AfterUiReassign.dispatch).toBeUndefined()
    expect(d21.dispatched).toHaveLength(1)

    // Session reassign overwrites with new batchId.
    const sessReassign = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-21'], autoPrompt: true, reassign: true },
      { callerSessionId: coord.sessionId },
    )
    expect(sessReassign.dispatched).toHaveLength(1)
    const t21AfterSessReassign = (await env.services.tasks.listTasks({ requirementId: req.id }))
      .tasks.find(t => t.id === 'T-21')!
    expect(t21AfterSessReassign.dispatch?.bySessionId).toBe(coord.sessionId)
    expect(t21AfterSessReassign.dispatch?.batchId).not.toBe(t21InitialDispatch?.batchId)

    // Reopening a done task back to pending clears old dispatch metadata.
    const d22 = await env.services.tasks.dispatchTasks(
      { requirementId: req.id, taskIds: ['T-22'], autoPrompt: true },
      { callerSessionId: coord.sessionId },
    )
    const h22 = await env.services.tasks.handoffTask(
      { requirementId: req.id, taskId: 'T-22', status: 'done', summary: 'Done 22' },
      { callerSessionId: d22.dispatched[0]!.sessionId },
    )
    expect(h22.task.dispatch).toBeDefined()
    const reopened = await env.services.tasks.upsertTasks({
      requirementId: req.id,
      items: [{ id: 'T-22', expectedRevision: h22.task.revision, status: 'pending' }],
    })
    expect(reopened.changedTasks[0]?.dispatch).toBeUndefined()
  })
})
