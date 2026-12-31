import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  grantRequirementWorktreeSandboxRoots,
  resolveLinkedWorktreeCommonGitDir,
  WorktreeBridge,
  WorktreeServiceUnavailableError,
} from '../src/host/worktree-bridge.ts'
import type { GitWorktreeBridgeService, ProductPanel, Requirement } from '../src/types.ts'
import { normalizePath } from '../src/utils/path.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-wt-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('WorktreeBridge (available service, conflict guards, sandbox grants, and degradation)', () => {
  it('degrades smoothly with WorktreeServiceUnavailableError when dsh-git-worktree is absent', async () => {
    const bridge = new WorktreeBridge({ getService: () => undefined })
    expect(bridge.isAvailable()).toBe(false)
    await expect(
      bridge.enableForProjects({ projects: [], branchName: 'feat/test' }),
    ).rejects.toBeInstanceOf(WorktreeServiceUnavailableError)
  })

  it('enables worktrees for Git repos, skips non-Git dirs, blocks main-repo branch collisions, and cleans safely', async () => {
    const root = await makeTempDir()
    const repoWeb = join(root, 'weather-web')
    const repoDocs = join(root, 'weather-docs')
    const wtWeb = join(repoWeb, '.dsh', 'gitworktree', 'feat-alert')
    const removed: string[] = []

    const mockService: GitWorktreeBridgeService = {
      apiVersion: 1,
      async inspectRepo(repoPath) {
        if (normalizePath(repoPath) === normalizePath(repoWeb)) {
          return { isGitRepo: true, currentBranch: 'main', branches: ['main', 'develop'] }
        }
        return { isGitRepo: false }
      },
      async ensureWorktree(input) {
        expect(input.registerWorkspace).toBe(false)
        if (input.branch === 'occupied-main-bug') {
          return { worktreePath: input.repoPath, branch: input.branch, reused: true }
        }
        return { worktreePath: wtWeb, branch: input.branch, reused: false }
      },
      async inspectWorktree() {
        return {
          exists: true,
          dirty: 2,
          ahead: 1,
          branch: 'feat/alert',
          inProgressOp: 'rebase',
          conflicted: true,
        }
      },
      async removeWorktree(input) {
        removed.push(input.worktreePath)
        return { removed: true }
      },
    }

    const bridge = new WorktreeBridge({ getService: () => mockService })
    expect(bridge.isAvailable()).toBe(true)

    const panel: ProductPanel = {
      id: 'p1',
      name: 'Weather',
      panelRoot: join(root, 'panel'),
      projects: [
        { id: 'proj_web', name: 'weather-web', path: repoWeb },
        { id: 'proj_docs', name: 'weather-docs', path: repoDocs },
      ],
      namingRule: '',
      createdAt: 1,
      updatedAt: 1,
    }

    const inspectEnable = await bridge.inspectForEnable({
      panel,
      projectIds: ['proj_web', 'proj_docs'],
      branchName: 'feat/alert',
      allRequirements: [],
    })
    expect(inspectEnable[0]?.isGitRepo).toBe(true)
    expect(inspectEnable[0]?.currentBranch).toBe('main')
    expect(inspectEnable[1]?.isGitRepo).toBe(false)

    // Reject if target branch matches main repo's checked-out branch.
    await expect(
      bridge.enableForProjects({
        projects: [{ projectId: 'proj_web', nameSnapshot: 'weather-web', repoPath: repoWeb, mountedPath: repoWeb }],
        branchName: 'main',
      }),
    ).rejects.toThrow(/主仓库当前已检出分支/)

    // Reject if ensureWorktree erroneously returns main repo path.
    await expect(
      bridge.enableForProjects({
        projects: [{ projectId: 'proj_web', nameSnapshot: 'weather-web', repoPath: repoWeb, mountedPath: repoWeb }],
        branchName: 'occupied-main-bug',
      }),
    ).rejects.toThrow(/拒绝将主仓路径作为隔离工作树挂载/)

    // Happy path: enables Git repo worktree while leaving non-Git repo mounted at original path.
    const enabled = await bridge.enableForProjects({
      projects: [
        { projectId: 'proj_web', nameSnapshot: 'weather-web', repoPath: repoWeb, mountedPath: repoWeb },
        { projectId: 'proj_docs', nameSnapshot: 'weather-docs', repoPath: repoDocs, mountedPath: repoDocs },
      ],
      branchName: 'feat/alert',
      baseBranches: { proj_web: 'develop' },
    })

    expect(enabled.projects[0]?.mountedPath).toBe(normalizePath(wtWeb))
    expect(enabled.projects[0]?.worktree?.baseBranch).toBe('develop')
    expect(enabled.projects[0]?.worktree?.createdByHub).toBe(true)
    expect(enabled.projects[1]?.worktree).toBeUndefined()
    expect(enabled.projects[1]?.mountedPath).toBe(repoDocs)

    const req: Requirement = {
      id: 'req_1',
      panelId: 'p1',
      title: 'Alert',
      status: 'active',
      dirPath: join(root, 'panel', 'req-1'),
      workspaceId: 'ws_1',
      projects: enabled.projects,
      worktreeMode: { enabled: true, defaultBranch: 'feat/alert' },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    }

    // Clean preflight surfaces dirty, ahead, inProgressOp, and conflicted.
    const cleanInspect = await bridge.inspectForClean(req)
    expect(cleanInspect[0]?.uncommittedCount).toBe(2)
    expect(cleanInspect[0]?.aheadCount).toBe(1)
    expect(cleanInspect[0]?.inProgressOp).toBe('rebase')
    expect(cleanInspect[0]?.conflicted).toBe(true)

    // Clean removes worktree and reverts mountedPath back to repoPath.
    const cleaned = await bridge.cleanForRequirement(req)
    expect(removed).toEqual([normalizePath(wtWeb)])
    expect(cleaned.projects[0]?.mountedPath).toBe(repoWeb)
    expect(cleaned.projects[0]?.worktree).toBeUndefined()
  })

  it('resolves linked worktree common .git directory and grants deduplicated sandbox writable roots', async () => {
    const root = await makeTempDir()
    const repoRoot = join(root, 'repo-a')
    const gitCommonDir = join(repoRoot, '.git')
    const gitWorktreeMeta = join(gitCommonDir, 'worktrees', 'feat-alert')
    const wtDir = join(repoRoot, '.dsh', 'gitworktree', 'feat-alert')

    await mkdir(gitWorktreeMeta, { recursive: true })
    await mkdir(wtDir, { recursive: true })
    await writeFile(join(wtDir, '.git'), `gitdir: ${gitWorktreeMeta}\n`, 'utf8')
    await writeFile(join(gitWorktreeMeta, 'commondir'), '../..\n', 'utf8')

    const resolved = await resolveLinkedWorktreeCommonGitDir(wtDir)
    expect(normalizePath(resolved ?? '')).toBe(normalizePath(gitCommonDir))

    const granted: string[] = []
    const req: Requirement = {
      id: 'req_1',
      panelId: 'p1',
      title: 'Alert',
      status: 'active',
      dirPath: join(root, 'req'),
      workspaceId: 'ws_1',
      projects: [
        {
          projectId: 'proj_a',
          nameSnapshot: 'repo-a',
          repoPath: repoRoot,
          mountedPath: wtDir,
          worktree: { path: wtDir, branch: 'feat/alert', baseBranch: 'main', createdByHub: true },
        },
      ],
      worktreeMode: { enabled: true, defaultBranch: 'feat/alert' },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    }

    const disposers = await grantRequirementWorktreeSandboxRoots(
      {
        resolve: () => ({ additionalWritableRoots: [] }),
        registerWritableRoot(_session, directory) {
          granted.push(normalizePath(directory))
          return () => {}
        },
      },
      {},
      req,
    )

    expect(disposers).toHaveLength(1)
    expect(granted).toEqual([normalizePath(gitCommonDir)])
  })
})
