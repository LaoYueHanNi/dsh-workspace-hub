import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DshAdapter } from '../src/host/dsh-adapter.ts'
import { HubController } from '../src/host/hub-controller.ts'
import { WorktreeBridge } from '../src/host/worktree-bridge.ts'
import { StoreManager } from '../src/store.ts'
import { normalizePath } from '../src/utils/path.ts'
import { createFakeDshHarness, type FakeDshHarness } from './helpers/fake-dsh.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-title-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function createController(root: string, fakeDsh: FakeDshHarness): Promise<HubController> {
  const store = new StoreManager({ storeDir: join(root, 'store') })
  const dsh = new DshAdapter({
    workspaceRegistry: fakeDsh.registry,
    getSessionController: () => fakeDsh.sessionController,
    getSessions: () => ({ get: id => fakeDsh.sessions.get(id) }),
    getSessionTitle: () => ({
      rename(session, title) {
        fakeDsh.titles.set(session.id, title)
      },
      get(session) {
        const title = fakeDsh.titles.get(session.id)
        return title === undefined ? undefined : { title }
      },
    }),
    getSessionProjections: () => ({
      getProjections(session) {
        const id = (session as { id?: string }).id
        return {
          values: {
            title: id === undefined ? undefined : fakeDsh.titles.get(id),
            sessionListMetadata: {
              blank: id !== undefined && fakeDsh.blankSessions.has(id),
              lastPromptAt: null,
            },
          },
        }
      },
    }),
    getSessionQuery: () => ({
      readTitleSnapshot: async (sessionId) => {
        const title = fakeDsh.titles.get(sessionId)
        return title === undefined ? {} : { title: { source: { kind: 'user' } } }
      },
    }),
  })
  await store.load()
  return new HubController({
    store,
    dsh,
    worktree: new WorktreeBridge({ getService: () => undefined }),
  })
}

describe('session title ownership', () => {
  it('leaves panel discussion titles to DSH unless the caller supplies one', async () => {
    const root = await makeTempDir()
    const fakeDsh = createFakeDshHarness()
    const controller = await createController(root, fakeDsh)
    const { panel } = await controller.createPanel({ name: 'Weather', panelRoot: join(root, 'panel') })

    const auto = await controller.createPanelDiscussionSession(panel.id)
    expect(fakeDsh.titles.has(auto.sessionId)).toBe(false)

    const explicit = await controller.createPanelDiscussionSession(panel.id, ' 排查上线阻塞 ')
    expect(fakeDsh.titles.get(explicit.sessionId)).toBe('排查上线阻塞')
  })

  it('leaves requirement session titles to DSH unless the caller supplies one', async () => {
    const root = await makeTempDir()
    const fakeDsh = createFakeDshHarness()
    const controller = await createController(root, fakeDsh)
    const { panel } = await controller.createPanel({ name: 'Weather', panelRoot: join(root, 'panel') })
    const { requirement } = await controller.createRequirement({
      panelId: panel.id,
      title: 'Alert Push',
      projectIds: [],
    })

    const auto = await controller.createRequirementSession({ requirementId: requirement.id })
    expect(fakeDsh.titles.has(auto.sessionId)).toBe(false)

    const explicit = await controller.createRequirementSession({
      requirementId: requirement.id,
      title: '自定义统筹标题',
    })
    expect(fakeDsh.titles.get(explicit.sessionId)).toBe('自定义统筹标题')
  })

  it('reuses an empty discussion draft instead of accumulating ghost sessions', async () => {
    const root = await makeTempDir()
    const fakeDsh = createFakeDshHarness()
    const controller = await createController(root, fakeDsh)
    const { panel } = await controller.createPanel({ name: 'Weather', panelRoot: join(root, 'panel') })

    const first = await controller.createPanelDiscussionSession(panel.id)
    const second = await controller.createPanelDiscussionSession(panel.id)
    expect(second.sessionId).toBe(first.sessionId)
    expect(fakeDsh.sessions.size).toBe(1)

    // Once the draft has started a turn it is no longer blank and cannot be reused.
    fakeDsh.blankSessions.delete(first.sessionId)
    const third = await controller.createPanelDiscussionSession(panel.id)
    expect(third.sessionId).not.toBe(first.sessionId)
    expect(fakeDsh.sessions.size).toBe(2)
  })

  it('adopts an unbound empty draft already attached to the discussion workspace', async () => {
    const root = await makeTempDir()
    const fakeDsh = createFakeDshHarness()
    const controller = await createController(root, fakeDsh)
    const { panel } = await controller.createPanel({ name: 'Weather', panelRoot: join(root, 'panel') })

    const first = await controller.createPanelDiscussionSession(panel.id)
    await controller.bindOrUnbindSession({ sessionId: first.sessionId, action: 'unbind' })
    const adopted = await controller.createPanelDiscussionSession(panel.id)
    expect(adopted.sessionId).toBe(first.sessionId)
    expect(fakeDsh.sessions.size).toBe(1)
  })

  it('reuses empty requirement drafts per role/project but never a pinned-title draft', async () => {
    const root = await makeTempDir()
    const fakeDsh = createFakeDshHarness()
    const controller = await createController(root, fakeDsh)
    const projectPath = join(root, 'weather-web')
    const { panel } = await controller.createPanel({
      name: 'Weather',
      panelRoot: join(root, 'panel'),
      projects: [{ id: 'proj_web', name: 'weather-web', path: projectPath }],
    })
    const { requirement } = await controller.createRequirement({
      panelId: panel.id,
      title: 'Alert Push',
      projectIds: ['proj_web'],
    })

    const coord = await controller.createRequirementSession({ requirementId: requirement.id })
    const coordAgain = await controller.createRequirementSession({ requirementId: requirement.id })
    expect(coordAgain.sessionId).toBe(coord.sessionId)
    expect(coord.workspaceId).toBe(requirement.workspaceId)

    // A project-focus draft is a different role and must not reuse the coordinator draft.
    const focus = await controller.createRequirementSession({
      requirementId: requirement.id,
      projectId: 'proj_web',
    })
    expect(focus.sessionId).not.toBe(coord.sessionId)
    // Focus sessions keep the requirement artifact directory as their main
    // folder and follow the project's own workspace, whose environment holds
    // only that project (so sibling projects are never attached).
    expect(focus.workspaceId).not.toBe(requirement.workspaceId)
    expect(normalizePath(fakeDsh.sessions.get(focus.sessionId)!.header!.cwd!)).toBe(requirement.dirPath)
    const focusWs = fakeDsh.registry.get(focus.workspaceId)!
    const focusEnv = fakeDsh.registry.environments.get(focusWs.defaultEnvironmentId)!
    expect(focusEnv.resources.map(r => r.path)).toEqual([
      normalizePath(await realpath(projectPath)),
    ])

    // A blank focus draft in that project workspace is reused, but an unrelated
    // unbound blank session already living in the shared project workspace is not adopted.
    const focusAgain = await controller.createRequirementSession({
      requirementId: requirement.id,
      projectId: 'proj_web',
    })
    expect(focusAgain.sessionId).toBe(focus.sessionId)
    fakeDsh.blankSessions.delete(focus.sessionId)
    const stray = await fakeDsh.sessionController.create({ workspaceId: focus.workspaceId })
    const focusFresh = await controller.createRequirementSession({
      requirementId: requirement.id,
      projectId: 'proj_web',
    })
    expect(focusFresh.sessionId).not.toBe(stray.sessionId)

    // A blank draft carrying a legacy fixed title must not be reused as a stale name.
    fakeDsh.titles.set(coord.sessionId, '[Weather] 立项讨论')
    const fresh = await controller.createRequirementSession({ requirementId: requirement.id })
    expect(fresh.sessionId).not.toBe(coord.sessionId)
  })
})
