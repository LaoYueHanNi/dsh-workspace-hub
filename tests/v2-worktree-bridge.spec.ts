import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GitWorktreeBridgeService, Requirement, RequirementProjectRef } from '../src/shared/types.ts'
import { normalizePath } from '../src/shared/naming.ts'
import { HubDomainError } from '../src/host/errors.ts'
import {
  installWorktreeSandboxAccess,
  isWindowsSandboxRestricted,
  resolveLinkedWorktreeCommonGitDir,
  WorktreeBridge,
} from '../src/host/worktree-bridge.ts'
import { createFakeDshV2 } from './helpers/fake-dsh-v2.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-v2-wt-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('WorktreeBridge V2 (Saga rollback, branch conflicts, read-only status, sandbox grants)', () => {
  it('throws 503 worktree-service-unavailable on write ops when service is missing or apiVersion mismatches, while inspectStatus degrades', async () => {
    const root = await makeTempDir()
    const repoA = join(root, 'repo-a')
    await mkdir(repoA, { recursive: true })

    const fake = createFakeDshV2()
    const bridge = new WorktreeBridge(fake.ctx)
    expect(bridge.isAvailable()).toBe(false)

    await expect(
      bridge.enableForProjects({ projects: [], branchName: 'feat/test' }),
    ).rejects.toMatchObject({
      code: 'worktree-service-unavailable',
      httpStatus: 503,
    })

    // Wrong apiVersion must also be rejected.
    fake.setGitWorktreeService({
      apiVersion: 2 as unknown as 1,
      async inspectRepo() {
        return { isGitRepo: true }
      },
      async ensureWorktree() {
        return { worktreePath: repoA, branch: 'feat/test', reused: false }
      },
      async inspectWorktree() {
        return { exists: true }
      },
      async removeWorktree() {
        return { removed: true }
      },
    })
    expect(bridge.isAvailable()).toBe(false)

    const req: Requirement = {
      id: 'req_1',
      panelId: 'panel_1',
      title: 'Degraded status',
      status: 'in_progress',
      dirPath: join(root, 'req'),
      workspaceId: 'ws_1',
      projects: [
        { projectId: 'p1', nameSnapshot: 'repo-a', repoPath: repoA, mountedPath: repoA },
      ],
      worktreeMode: { enabled: false },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    }

    const status = await bridge.inspectStatus(req)
    expect(status).toHaveLength(1)
    expect(status[0]?.isGitRepo).toBe(false)
    expect(status[0]?.exists).toBe(true)
  })

  it('executes Saga reverse rollback on mid-flight failure: deletes newly created worktrees (reused=false) with force:true and preserves reused worktrees (reused=true)', async () => {
    const root = await makeTempDir()
    const repo0 = join(root, 'repo-reused')
    const repo1 = join(root, 'repo-new-1')
    const repo2 = join(root, 'repo-new-2')
    const repo3 = join(root, 'repo-fail')

    const wt0 = join(repo0, '.dsh', 'gitworktree', 'feat-saga')
    const wt1 = join(repo1, '.dsh', 'gitworktree', 'feat-saga')
    const wt2 = join(repo2, '.dsh', 'gitworktree', 'feat-saga')

    const removeCalls: Array<{ worktreePath: string; force?: boolean }> = []

    const mockService: GitWorktreeBridgeService = {
      apiVersion: 1,
      async inspectRepo() {
        return { isGitRepo: true, currentBranch: 'main', branches: ['main'] }
      },
      async ensureWorktree(input) {
        if (normalizePath(input.repoPath) === normalizePath(repo0)) {
          return { worktreePath: wt0, branch: input.branch, reused: true }
        }
        if (normalizePath(input.repoPath) === normalizePath(repo1)) {
          return { worktreePath: wt1, branch: input.branch, reused: false }
        }
        if (normalizePath(input.repoPath) === normalizePath(repo2)) {
          return { worktreePath: wt2, branch: input.branch, reused: false }
        }
        throw new Error('fatal: branch "feat/saga" is already checked out at /other/wt')
      },
      async inspectWorktree() {
        return { exists: true }
      },
      async removeWorktree(input) {
        removeCalls.push(input)
        return { removed: true }
      },
    }

    const fake = createFakeDshV2()
    fake.setGitWorktreeService(mockService)
    const bridge = new WorktreeBridge(fake.ctx)

    const projects: RequirementProjectRef[] = [
      { projectId: 'p0', nameSnapshot: 'repo-reused', repoPath: repo0, mountedPath: repo0 },
      { projectId: 'p1', nameSnapshot: 'repo-new-1', repoPath: repo1, mountedPath: repo1 },
      { projectId: 'p2', nameSnapshot: 'repo-new-2', repoPath: repo2, mountedPath: repo2 },
      { projectId: 'p3', nameSnapshot: 'repo-fail', repoPath: repo3, mountedPath: repo3 },
    ]

    let caught: unknown
    try {
      await bridge.enableForProjects({ projects, branchName: 'feat/saga' })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(HubDomainError)
    const domainErr = caught as HubDomainError
    expect(domainErr.code).toBe('worktree-branch-conflict')
    expect(domainErr.httpStatus).toBe(409)
    // Must roll back wt2 then wt1 in reverse order with force:true, NEVER touching reused wt0!
    expect(removeCalls).toEqual([
      { worktreePath: normalizePath(wt2), force: true },
      { worktreePath: normalizePath(wt1), force: true },
    ])
    expect(domainErr.details?.rolledBackPaths).toEqual([normalizePath(wt2), normalizePath(wt1)])
    expect(domainErr.details?.rollbackFailures).toBeUndefined()
  })

  it('continues Saga rollback when one rollback removal fails and reports rollbackFailures in HubDomainError.details', async () => {
    const root = await makeTempDir()
    const repo1 = join(root, 'repo-1')
    const repo2 = join(root, 'repo-2')
    const repo3 = join(root, 'repo-3')
    const wt1 = join(repo1, '.dsh', 'gitworktree', 'feat-rb')
    const wt2 = join(repo2, '.dsh', 'gitworktree', 'feat-rb')

    const mockService: GitWorktreeBridgeService = {
      apiVersion: 1,
      async inspectRepo(repoPath) {
        if (normalizePath(repoPath) === normalizePath(repo3)) {
          return { isGitRepo: true, currentBranch: 'feat/rb', branches: ['main', 'feat/rb'] }
        }
        return { isGitRepo: true, currentBranch: 'main', branches: ['main'] }
      },
      async ensureWorktree(input) {
        if (normalizePath(input.repoPath) === normalizePath(repo1)) {
          return { worktreePath: wt1, branch: input.branch, reused: false }
        }
        return { worktreePath: wt2, branch: input.branch, reused: false }
      },
      async inspectWorktree() {
        return { exists: true }
      },
      async removeWorktree(input) {
        if (input.worktreePath === normalizePath(wt2)) {
          throw new Error('EBUSY locked worktree')
        }
        return { removed: true }
      },
    }

    const fake = createFakeDshV2()
    fake.setGitWorktreeService(mockService)
    const bridge = new WorktreeBridge(fake.ctx)

    let caught: unknown
    try {
      await bridge.enableForProjects({
        projects: [
          { projectId: 'p1', nameSnapshot: 'repo-1', repoPath: repo1, mountedPath: repo1 },
          { projectId: 'p2', nameSnapshot: 'repo-2', repoPath: repo2, mountedPath: repo2 },
          { projectId: 'p3', nameSnapshot: 'repo-3', repoPath: repo3, mountedPath: repo3 },
        ],
        branchName: 'feat/rb',
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(HubDomainError)
    const domainErr = caught as HubDomainError
    expect(domainErr.code).toBe('worktree-branch-conflict')
    expect(domainErr.httpStatus).toBe(409)
    expect(domainErr.details?.rolledBackPaths).toEqual([normalizePath(wt1)])
    expect(domainErr.details?.rollbackFailures).toEqual([
      { worktreePath: normalizePath(wt2), error: 'EBUSY locked worktree' },
    ])
  })

  it('inspects read-only Git status across both non-worktree main repos and linked worktrees', async () => {
    const root = await makeTempDir()
    const repoMain = join(root, 'repo-main')
    const repoWt = join(root, 'repo-wt')
    const wtPath = join(repoWt, '.dsh', 'gitworktree', 'feat-live')
    const nonGit = join(root, 'notes-dir')
    await mkdir(repoMain, { recursive: true })
    await mkdir(wtPath, { recursive: true })
    await mkdir(nonGit, { recursive: true })

    const fake = createFakeDshV2()
    fake.setGitWorktreeService({
      apiVersion: 1,
      async inspectRepo(repoPath) {
        if (normalizePath(repoPath) === normalizePath(nonGit)) {
          return { isGitRepo: false }
        }
        return { isGitRepo: true, currentBranch: 'main', branches: ['main', 'feat/live'] }
      },
      async ensureWorktree() {
        return { worktreePath: wtPath, branch: 'feat/live', reused: false }
      },
      async inspectWorktree(targetPath) {
        if (normalizePath(targetPath) === normalizePath(repoMain)) {
          return { exists: true, dirty: 3, ahead: 2, branch: 'main' }
        }
        return {
          exists: true,
          uncommittedCount: 1,
          aheadCount: 0,
          branch: 'feat/live',
          inProgressOp: 'merge',
          conflicted: true,
        }
      },
      async removeWorktree() {
        return { removed: true }
      },
    })

    const bridge = new WorktreeBridge(fake.ctx)
    const req: Requirement = {
      id: 'req_status',
      panelId: 'panel_1',
      title: 'Inspect status',
      status: 'in_review',
      dirPath: join(root, 'req'),
      workspaceId: 'ws_1',
      projects: [
        { projectId: 'p_main', nameSnapshot: 'repo-main', repoPath: repoMain, mountedPath: repoMain },
        {
          projectId: 'p_wt',
          nameSnapshot: 'repo-wt',
          repoPath: repoWt,
          mountedPath: wtPath,
          worktree: { path: wtPath, branch: 'feat/live', baseBranch: 'main', createdByHub: true },
        },
        { projectId: 'p_docs', nameSnapshot: 'notes-dir', repoPath: nonGit, mountedPath: nonGit },
      ],
      worktreeMode: { enabled: true, defaultBranch: 'feat/live' },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    }

    const items = await bridge.inspectStatus(req)
    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({
      projectId: 'p_main',
      isGitRepo: true,
      currentBranch: 'main',
      uncommittedCount: 3,
      aheadCount: 2,
      exists: true,
    })
    expect(items[1]).toMatchObject({
      projectId: 'p_wt',
      isGitRepo: true,
      worktreeBranch: 'feat/live',
      uncommittedCount: 1,
      aheadCount: 0,
      inProgressOp: 'merge',
      conflicted: true,
    })
    expect(items[2]).toMatchObject({
      projectId: 'p_docs',
      isGitRepo: false,
      exists: true,
    })
  })

  it('grants deduplicated .git common-dir sandbox roots via installWorktreeSandboxAccess and detects Windows restricted sandbox', async () => {
    const root = await makeTempDir()
    const reqDir = join(root, 'req')
    const repoRoot = join(root, 'repo-a')
    const gitCommonDir = join(repoRoot, '.git')
    const gitWorktreeMeta = join(gitCommonDir, 'worktrees', 'feat-sandbox')
    const wtDir = join(repoRoot, '.dsh', 'gitworktree', 'feat-sandbox')

    await mkdir(reqDir, { recursive: true })
    await mkdir(gitWorktreeMeta, { recursive: true })
    await mkdir(wtDir, { recursive: true })
    await writeFile(join(wtDir, '.git'), `gitdir: ${gitWorktreeMeta}\n`, 'utf8')
    await writeFile(join(gitWorktreeMeta, 'commondir'), '../..\n', 'utf8')

    expect(normalizePath((await resolveLinkedWorktreeCommonGitDir(wtDir)) ?? '')).toBe(normalizePath(gitCommonDir))

    const fake = createFakeDshV2({ sandboxResolvedPolicy: { mode: 'workspace-write' } })
    const ws = await fake.registry.create(reqDir)
    await fake.registry.environments.setResources(ws.defaultEnvironmentId, [
      { kind: 'dir', path: reqDir },
      { kind: 'dir', path: wtDir },
    ])

    const controller = fake.ctx.get('sessionController') as {
      create(r: { workspaceId: string }): Promise<{ sessionId: string }>
    }
    const { sessionId } = await controller.create({ workspaceId: ws.id })
    const liveSession = fake.sessions.get(sessionId)!

    const dispose = installWorktreeSandboxAccess(fake.ctx)
    await fake.emit('agent/created', { agent: { id: sessionId, session: liveSession } })

    expect(fake.writableRootsBySession.get(liveSession)).toEqual([normalizePath(gitCommonDir)])

    // Windows restricted sandbox detection.
    expect(isWindowsSandboxRestricted(fake.ctx, 'win32')).toBe(true)
    expect(isWindowsSandboxRestricted(fake.ctx, 'darwin')).toBe(false)

    // Disposing the agent cleans up the granted writable root.
    await fake.emit('agent/disposed', { agent: { id: sessionId } })
    expect(fake.writableRootsBySession.get(liveSession)).toEqual([])
    dispose()
  })

  it('guards against main-repo path masquerading, inspects enable/clean preflight, and cleans back to repoPath', async () => {
    const root = await makeTempDir()
    const repoWeb = join(root, 'weather-web')
    const repoDocs = join(root, 'weather-docs')
    const wtWeb = join(repoWeb, '.dsh', 'gitworktree', 'feat-guard')
    const removed: string[] = []

    const fake = createFakeDshV2()
    fake.setGitWorktreeService({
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
          branch: 'feat/guard',
          inProgressOp: 'rebase',
          conflicted: true,
        }
      },
      async removeWorktree(input) {
        removed.push(input.worktreePath)
        return { removed: true }
      },
    })

    const bridge = new WorktreeBridge(fake.ctx)
    const panel = {
      id: 'p1',
      name: 'Weather',
      panelRoot: join(root, 'panel'),
      projects: [
        { id: 'proj_web', name: 'weather-web', path: repoWeb },
        { id: 'proj_docs', name: 'weather-docs', path: repoDocs },
      ],
      namingRule: '',
      wipLimit: 3,
      createdAt: 1,
      updatedAt: 1,
    }
    const existingOtherReq: Requirement = {
      id: 'req_other',
      panelId: 'p1',
      title: 'Other Req Using Branch',
      status: 'in_progress',
      dirPath: join(root, 'panel', 'req-other'),
      workspaceId: 'ws_other',
      projects: [
        {
          projectId: 'proj_web',
          nameSnapshot: 'weather-web',
          repoPath: repoWeb,
          mountedPath: wtWeb,
          worktree: { path: wtWeb, branch: 'feat/guard', baseBranch: 'main', createdByHub: true },
        },
      ],
      worktreeMode: { enabled: true, defaultBranch: 'feat/guard' },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    }

    const inspectEnable = await bridge.inspectForEnable({
      panel,
      projectIds: ['proj_web', 'proj_docs'],
      branchName: 'feat/guard',
      allRequirements: [existingOtherReq],
    })
    expect(inspectEnable[0]?.isGitRepo).toBe(true)
    expect(inspectEnable[0]?.occupiedByRequirement).toEqual({
      requirementId: 'req_other',
      title: 'Other Req Using Branch',
    })
    expect(inspectEnable[1]?.isGitRepo).toBe(false)

    // Reject if ensureWorktree erroneously returns the main repo path.
    await expect(
      bridge.enableForProjects({
        projects: [{ projectId: 'proj_web', nameSnapshot: 'weather-web', repoPath: repoWeb, mountedPath: repoWeb }],
        branchName: 'occupied-main-bug',
      }),
    ).rejects.toMatchObject({
      code: 'worktree-branch-conflict',
      httpStatus: 409,
    })

    // Enable Git repo while leaving non-Git repo mounted at original path.
    const enabled = await bridge.enableForProjects({
      projects: [
        { projectId: 'proj_web', nameSnapshot: 'weather-web', repoPath: repoWeb, mountedPath: repoWeb },
        { projectId: 'proj_docs', nameSnapshot: 'weather-docs', repoPath: repoDocs, mountedPath: repoDocs },
      ],
      branchName: 'feat/guard',
      baseBranches: { proj_web: 'develop' },
    })
    expect(enabled.projects[0]?.mountedPath).toBe(normalizePath(wtWeb))
    expect(enabled.projects[0]?.worktree?.baseBranch).toBe('develop')
    expect(enabled.projects[1]?.worktree).toBeUndefined()

    const req: Requirement = {
      id: 'req_1',
      panelId: 'p1',
      title: 'Guard',
      status: 'in_progress',
      dirPath: join(root, 'panel', 'req-1'),
      workspaceId: 'ws_1',
      projects: enabled.projects,
      worktreeMode: { enabled: true, defaultBranch: 'feat/guard' },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    }

    const cleanInspect = await bridge.inspectForClean(req)
    expect(cleanInspect[0]).toMatchObject({
      uncommittedCount: 2,
      aheadCount: 1,
      inProgressOp: 'rebase',
      conflicted: true,
    })

    // Atomic pre-check refuses dirty/conflicted worktree before deleting anything when force is false.
    await expect(bridge.cleanForRequirement(req)).rejects.toMatchObject({
      code: 'worktree-dirty',
      httpStatus: 409,
    })
    expect(removed).toEqual([])

    const cleaned = await bridge.cleanForRequirement(req, { force: true })
    expect(removed).toEqual([normalizePath(wtWeb)])
    expect(cleaned.projects[0]?.mountedPath).toBe(repoWeb)
    expect(cleaned.projects[0]?.worktree).toBeUndefined()
  })
})
