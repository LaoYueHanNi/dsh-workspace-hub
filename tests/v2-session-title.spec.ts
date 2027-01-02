import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HubEventBus } from '../src/host/event-bus.ts'
import { createHubRuntimeServices } from '../src/host/services/hub-runtime.ts'
import { normalizePath } from '../src/shared/naming.ts'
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
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-v2-title-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function createTestRuntime(options: FakeDshV2Options = {}) {
  const fakeDsh = createFakeDshV2(options)
  const registry = createInMemoryRegistryStore()
  const taskStore = createInMemoryTaskStore()
  const agentsMd = createFakeAgentsMdSync()
  const artifacts = createFakeArtifactsService()
  const eventBus = new HubEventBus()
  const runtime = createHubRuntimeServices({
    ctx: fakeDsh.ctx,
    registry,
    taskStore,
    agentsMd,
    artifacts,
    eventBus,
    getCommandsAvailable: () => false,
  })
  return { ...runtime, fakeDsh, registry, taskStore, eventBus }
}

describe('V2 session title ownership, blank draft reuse & autoPrompt isolation', () => {
  it('leaves panel discussion and requirement session titles unpinned for DSH auto-generation unless explicitly provided', async () => {
    const root = await makeTempDir()
    const env = createTestRuntime()
    const { panel } = await env.services.panels.createPanel({
      name: 'Weather',
      panelRoot: join(root, 'panel'),
    })

    const autoDisc = await env.services.panels.createDiscussionSession(panel.id)
    expect(env.fakeDsh.titles.has(autoDisc.sessionId)).toBe(false)
    expect(env.fakeDsh.pinnedTitleSessions.has(autoDisc.sessionId)).toBe(false)

    const explicitDisc = await env.services.panels.createDiscussionSession(panel.id, ' 排查上线阻塞 ')
    expect(env.fakeDsh.titles.get(explicitDisc.sessionId)).toBe('排查上线阻塞')
    expect(env.fakeDsh.pinnedTitleSessions.has(explicitDisc.sessionId)).toBe(true)

    const { requirement } = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'Alert Push',
      projectIds: [],
    })

    const autoReq = await env.services.requirements.createSession({ requirementId: requirement.id })
    expect(env.fakeDsh.titles.has(autoReq.sessionId)).toBe(false)
    expect(env.fakeDsh.pinnedTitleSessions.has(autoReq.sessionId)).toBe(false)

    const explicitReq = await env.services.requirements.createSession({
      requirementId: requirement.id,
      title: ' 自定义统筹标题 ',
    })
    expect(env.fakeDsh.titles.get(explicitReq.sessionId)).toBe('自定义统筹标题')
    expect(env.fakeDsh.pinnedTitleSessions.has(explicitReq.sessionId)).toBe(true)
  })

  it('reuses blank panel discussion drafts and adopts unbound drafts in the discussion workspace', async () => {
    const root = await makeTempDir()
    const env = createTestRuntime()
    const { panel } = await env.services.panels.createPanel({
      name: 'Weather',
      panelRoot: join(root, 'panel'),
    })

    const first = await env.services.panels.createDiscussionSession(panel.id)
    const second = await env.services.panels.createDiscussionSession(panel.id)
    expect(second.sessionId).toBe(first.sessionId)
    expect(env.fakeDsh.sessions.size).toBe(1)

    // Unbinding keeps the blank draft in the discussion workspace; next open adopts it.
    await env.services.requirements.bindOrUnbindSession({ sessionId: first.sessionId, action: 'unbind' })
    const adopted = await env.services.panels.createDiscussionSession(panel.id)
    expect(adopted.sessionId).toBe(first.sessionId)
    expect(env.fakeDsh.sessions.size).toBe(1)

    // Once the draft leaves blank state (first turn started), it cannot be reused.
    env.fakeDsh.blankSessions.delete(first.sessionId)
    const third = await env.services.panels.createDiscussionSession(panel.id)
    expect(third.sessionId).not.toBe(first.sessionId)
    expect(env.fakeDsh.sessions.size).toBe(2)
  })

  it('isolates blank requirement drafts by role/project/task and skips pinned-title or stray unbound drafts', async () => {
    const root = await makeTempDir()
    const projectPath = join(root, 'weather-web')
    await mkdir(projectPath, { recursive: true })

    const env = createTestRuntime()
    const { panel } = await env.services.panels.createPanel({
      name: 'Weather',
      panelRoot: join(root, 'panel'),
      projects: [{ id: 'proj_web', name: 'weather-web', path: projectPath }],
    })
    const { requirement } = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'Alert Push',
      projectIds: ['proj_web'],
      initialTasks: [
        { title: 'Cross-repo spec' },
        { title: 'Web UI card', projectId: 'proj_web' },
      ],
    })

    // Coordinator blank draft reuses itself.
    const coord = await env.services.requirements.createSession({ requirementId: requirement.id })
    const coordAgain = await env.services.requirements.createSession({ requirementId: requirement.id })
    expect(coordAgain.sessionId).toBe(coord.sessionId)
    expect(coord.workspaceId).toBe(requirement.workspaceId)

    // Project-focus draft is a separate role; must keep req.dirPath as cwd and mount only proj_web.
    const focus = await env.services.requirements.createSession({
      requirementId: requirement.id,
      projectId: 'proj_web',
    })
    expect(focus.sessionId).not.toBe(coord.sessionId)
    expect(focus.workspaceId).not.toBe(requirement.workspaceId)
    expect(normalizePath(env.fakeDsh.sessions.get(focus.sessionId)!.header!.cwd!)).toBe(requirement.dirPath)
    const focusWs = env.fakeDsh.registry.get(focus.workspaceId)!
    const focusEnv = env.fakeDsh.registry.environments.get(focusWs.defaultEnvironmentId)!
    expect(focusEnv.resources.map(r => r.path)).toEqual([normalizePath(await realpath(projectPath))])

    // Reuses bound focus blank draft, but never adopts a stray unbound blank draft in the shared project workspace.
    const focusAgain = await env.services.requirements.createSession({
      requirementId: requirement.id,
      projectId: 'proj_web',
    })
    expect(focusAgain.sessionId).toBe(focus.sessionId)

    env.fakeDsh.blankSessions.delete(focus.sessionId)
    const controller = env.fakeDsh.ctx.get('sessionController') as {
      create(r: { workspaceId: string }): Promise<{ sessionId: string }>
    }
    const strayProjectDraft = await controller.create({ workspaceId: focus.workspaceId })
    const focusFresh = await env.services.requirements.createSession({
      requirementId: requirement.id,
      projectId: 'proj_web',
    })
    expect(focusFresh.sessionId).not.toBe(strayProjectDraft.sessionId)

    // A task-scoped session with no projectId must NOT hijack a stray unbound draft in req.workspaceId.
    const strayReqDraft = await controller.create({ workspaceId: requirement.workspaceId })
    const taskSession = await env.services.requirements.createSession({
      requirementId: requirement.id,
      taskId: 'T-1',
    })
    expect(taskSession.sessionId).not.toBe(strayReqDraft.sessionId)
    expect(taskSession.sessionId).not.toBe(coord.sessionId)
    expect(taskSession.record.role).toBe('task')
    expect(taskSession.record.taskId).toBe('T-1')

    // Re-opening the same task without autoPrompt reuses the exact task-bound blank draft.
    const taskSessionAgain = await env.services.requirements.createSession({
      requirementId: requirement.id,
      taskId: 'T-1',
    })
    expect(taskSessionAgain.sessionId).toBe(taskSession.sessionId)

    // A blank draft with a pinned user title must never be reused.
    env.fakeDsh.titles.set(coord.sessionId, '[Weather] 历史固定标题')
    env.fakeDsh.pinnedTitleSessions.add(coord.sessionId)
    const freshCoord = await env.services.requirements.createSession({ requirementId: requirement.id })
    expect(freshCoord.sessionId).not.toBe(coord.sessionId)
  })

  it('autoPrompt task dispatch never reuses stray, coordinator, other-task, or existing blank drafts', async () => {
    const root = await makeTempDir()
    const repoApi = join(root, 'weather-api')
    await mkdir(repoApi, { recursive: true })

    const env = createTestRuntime({ enablePromptDispatch: true })
    const { panel } = await env.services.panels.createPanel({
      name: 'Weather',
      panelRoot: join(root, 'panel'),
      projects: [{ id: 'proj_api', name: 'weather-api', path: repoApi }],
    })
    const { requirement } = await env.services.requirements.createRequirement({
      panelId: panel.id,
      title: 'Alert Push',
      projectIds: ['proj_api'],
      initialTasks: [
        { title: 'Shared architecture doc' },
        { title: 'Shared release checklist' },
        { title: 'Implement API endpoint', projectId: 'proj_api' },
      ],
    })

    // Seed an unbound stray draft, a coordinator blank draft, and an existing blank draft for T-1 & T-3.
    const controller = env.fakeDsh.ctx.get('sessionController') as {
      create(r: { workspaceId: string }): Promise<{ sessionId: string }>
    }
    const strayDraft = await controller.create({ workspaceId: requirement.workspaceId })
    const coordDraft = await env.services.requirements.createSession({ requirementId: requirement.id })
    const t1Draft = await env.services.requirements.createSession({
      requirementId: requirement.id,
      taskId: 'T-1',
    })
    const t3Draft = await env.services.requirements.createSession({
      requirementId: requirement.id,
      projectId: 'proj_api',
      taskId: 'T-3',
    })

    // Fan-Out autoPrompt dispatch must isolate each task into a fresh session, never reusing any existing draft.
    const res = await env.services.tasks.dispatchTasks({
      requirementId: requirement.id,
      taskIds: ['T-1', 'T-2', 'T-3'],
      autoPrompt: true,
    })

    expect(res.dispatched).toHaveLength(3)
    expect(res.dispatched.find(d => d.taskId === 'T-1')?.record.role).toBe('task')
    expect(res.dispatched.find(d => d.taskId === 'T-2')?.record.role).toBe('task')
    expect(res.dispatched.find(d => d.taskId === 'T-3')?.record.role).toBe('project-focus')
    const forbiddenIds = new Set([
      strayDraft.sessionId,
      coordDraft.sessionId,
      t1Draft.sessionId,
      t3Draft.sessionId,
    ])
    const dispatchedIds = res.dispatched.map(item => item.sessionId)
    expect(new Set(dispatchedIds).size).toBe(3)
    for (const sid of dispatchedIds) {
      expect(forbiddenIds.has(sid)).toBe(false)
    }

    // Even if host blank state lags asynchronously after autoPrompt, opening T-1 focus session must not reuse the dispatched session.
    const dispatchedT1Id = res.dispatched.find(d => d.taskId === 'T-1')!.sessionId
    env.fakeDsh.blankSessions.add(dispatchedT1Id)
    env.fakeDsh.blankSessions.delete(t1Draft.sessionId)
    const reopenedT1 = await env.services.requirements.createSession({
      requirementId: requirement.id,
      taskId: 'T-1',
    })
    expect(reopenedT1.sessionId).not.toBe(dispatchedT1Id)
  })
})
