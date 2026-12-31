import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkspaceHubTools } from '../src/host/agent-tools.ts'
import { DshAdapter } from '../src/host/dsh-adapter.ts'
import { HubController } from '../src/host/hub-controller.ts'
import { dispatchHubRpc } from '../src/host/routes.ts'
import { WorktreeBridge } from '../src/host/worktree-bridge.ts'
import { SessionOwnershipConflictError, StoreManager } from '../src/store.ts'
import type { GitWorktreeBridgeService } from '../src/types.ts'
import { createFakeDshHarness } from './helpers/fake-dsh.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-tools-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Agent tools & HubController end-to-end flows', () => {
  it('infers panelId & requirementId from calling session and enforces invariants across all 4 tools', async () => {
    const root = await makeTempDir()
    const panelRoot = join(root, 'weather-panel')
    const repoWeb = join(root, 'repos', 'weather-web')
    const repoApi = join(root, 'repos', 'weather-api')
    await mkdir(repoWeb, { recursive: true })
    await mkdir(repoApi, { recursive: true })

    const fakeDsh = createFakeDshHarness()
    const store = new StoreManager({ storeDir: join(root, 'store') })
    await store.load()

    const mockWt: GitWorktreeBridgeService = {
      apiVersion: 1,
      async inspectRepo() {
        return { isGitRepo: true, currentBranch: 'main', branches: ['main'] }
      },
      async ensureWorktree(input) {
        const wtPath = join(input.repoPath, '.dsh', 'gitworktree', input.branch.replace(/\//g, '-'))
        await mkdir(wtPath, { recursive: true })
        return { worktreePath: wtPath, branch: input.branch, reused: false }
      },
      async inspectWorktree() {
        return { exists: true, dirty: 0, ahead: 0 }
      },
      async removeWorktree() {
        return { removed: true }
      },
    }

    const dsh = new DshAdapter({
      workspaceRegistry: fakeDsh.registry,
      getSessionController: () => fakeDsh.sessionController,
      getSessions: () => ({ get: id => fakeDsh.sessions.get(id) }),
      getSessionTitle: () => ({ rename: (s, t) => fakeDsh.titles.set(s.id, t) }),
    })

    const controller = new HubController({
      store,
      dsh,
      worktree: new WorktreeBridge({ getService: () => mockWt }),
      now: () => new Date(2026, 11, 30),
    })

    // 1. Zero-intrusion panel creation: 0 DSH workspaces created.
    const { panel } = await controller.createPanel({
      name: 'Weather App',
      panelRoot,
      projects: [
        { id: 'proj_web', name: 'weather-web', path: repoWeb },
        { id: 'proj_api', name: 'weather-api', path: repoApi },
      ],
      namingRule: 'Always name requirements with module prefix.',
    })
    expect(fakeDsh.registry.list()).toHaveLength(0)

    // 2. Open panel discussion session lazily creates 1 single-directory workspace.
    const disc = await controller.createPanelDiscussionSession(panel.id)
    expect(fakeDsh.registry.list()).toHaveLength(1)

    const tools = createWorkspaceHubTools(store, controller)
    const toolByName = new Map(tools.map(t => [t.name, t]))

    // 3. Call requirement_create WITHOUT panelId from discussion session -> infers panelId automatically!
    const createdRes = await toolByName.get('requirement_create')!.execute(
      {
        title: 'Alert Push',
        projectIds: ['proj_web'],
        enableWorktree: true,
        branchName: 'feat/alert',
      },
      { agent: { session: { id: disc.sessionId } } } as never,
    ) as { requirementId: string; workspaceId: string; dirPath: string; mountedProjects: Array<{ worktreeBranch?: string }> }

    expect(createdRes.requirementId).toBeDefined()
    expect(createdRes.dirPath).toContain('2026-12-30-Alert-Push')
    expect(createdRes.mountedProjects[0]?.worktreeBranch).toBe('feat/alert')

    // Verify requirement AGENTS.md was written and panel AGENTS.md never contains namingRule.
    const panelAgents = await readFile(join(panelRoot, 'AGENTS.md'), 'utf8')
    expect(panelAgents).not.toContain('Always name requirements with module prefix.')
    expect(panelAgents).toContain('Alert Push')

    // Create a coordinator session inside the requirement to test implicit requirementId inference.
    const coord = await controller.createRequirementSession({ requirementId: createdRes.requirementId })

    // Create a Mermaid plan file inside requirement dirPath and register it via requirement_update.
    await writeFile(join(createdRes.dirPath, 'plan.mmd'), 'flowchart LR\n  A[API] --> B[Web]\n', 'utf8')

    // 4. Call requirement_update WITHOUT requirementId -> infers requirementId, adds proj_api with auto worktree!
    const updatedRes = await toolByName.get('requirement_update')!.execute(
      {
        addProjectIds: ['proj_api'],
        planArtifacts: [{ relativePath: 'plan.mmd', kind: 'flowchart', title: 'Rollout Flow' }],
      },
      { agent: { session: { id: coord.sessionId } } } as never,
    ) as { requirement: { projects: Array<{ projectId: string; worktree?: { branch: string } }> } }

    expect(updatedRes.requirement.projects).toHaveLength(2)
    expect(updatedRes.requirement.projects.find(p => p.projectId === 'proj_api')?.worktree?.branch).toBe('feat/alert')

    // 5. Call panel_overview WITHOUT ids -> returns inferred selectedPanel + selectedRequirement + discovered diagrams.
    const overview = await toolByName.get('panel_overview')!.execute(
      {},
      { agent: { session: { id: coord.sessionId } } } as never,
    ) as {
      selectedPanel: { id: string }
      selectedRequirement: { id: string; discoveredDiagrams: Array<{ relativePath: string }> }
    }
    expect(overview.selectedPanel.id).toBe(panel.id)
    expect(overview.selectedRequirement.id).toBe(createdRes.requirementId)
    expect(overview.selectedRequirement.discoveredDiagrams[0]?.relativePath).toBe('plan.mmd')

    // 6. Call requirement_session_bind -> binds external session & blocks conflicting bind.
    await toolByName.get('requirement_session_bind')!.execute(
      { sessionId: 'sess_ext', action: 'bind', projectId: 'proj_web' },
      { agent: { session: { id: coord.sessionId } } } as never,
    )
    expect(store.getSnapshot().sessions['sess_ext']?.projectId).toBe('proj_web')

    // Create second requirement and ensure sess_ext cannot be silently stolen.
    const req2 = await controller.createRequirement({
      panelId: panel.id,
      title: 'Second Req',
      projectIds: ['proj_web'],
    })
    await expect(
      toolByName.get('requirement_session_bind')!.execute(
        { sessionId: 'sess_ext', action: 'bind', requirementId: req2.requirement.id },
        {} as never,
      ),
    ).rejects.toBeInstanceOf(SessionOwnershipConflictError)

    // 7. Completing a requirement never removes workspace or archives sessions (conservative lifecycle).
    await controller.updateRequirement({ requirementId: createdRes.requirementId, status: 'completed' })
    expect(fakeDsh.registry.get(createdRes.workspaceId)).toBeDefined()
    expect(fakeDsh.archivedSessionIds.size).toBe(0)

    // 8. RPC dispatcher returns complete state snapshot.
    const state = await dispatchHubRpc(controller, { action: 'state.get' }) as {
      panels: unknown[]
      requirements: unknown[]
      capabilities: { gitWorktreeAvailable: boolean }
    }
    expect(state.panels).toHaveLength(1)
    expect(state.requirements).toHaveLength(2)
    expect(state.capabilities.gitWorktreeAvailable).toBe(true)
  })
})
