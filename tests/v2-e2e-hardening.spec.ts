import { mkdtemp, mkdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveSessionDisplayTitle } from '../src/client/session-display.ts'
import { ArtifactsService } from '../src/host/artifacts.ts'
import { computeGitRepoCollisions } from '../src/host/path-utils.ts'
import { TaskStore } from '../src/host/storage/task-store.ts'
import { formatPathCompact, slugifyBranchName } from '../src/shared/naming.ts'
import type { ManagedSessionRecord, Requirement, WorkTaskView } from '../src/shared/types.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wh-hardening-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('E2E hardening fixes', () => {
  it('detects fix/ prefix for Chinese and English bugfix titles and compacts paths from the middle', () => {
    expect(slugifyBranchName('埋点上报修复')).toBe('fix/埋点上报修复')
    expect(slugifyBranchName('Fix checkout crash')).toBe('fix/fix-checkout-crash')
    expect(slugifyBranchName('支持优惠券满减')).toBe('feat/支持优惠券满减')

    const longPath = '/Users/laoyuehanni/Documents/deepseek-harness/workspace-hub-e2e-sandbox/repos/acme-shared'
    expect(formatPathCompact(longPath, 30)).toBe('…/repos/acme-shared')
  })

  it('resolves semantic session titles without leaking raw session-<uuid>', () => {
    const rec: ManagedSessionRecord = {
      sessionId: 'session-9976c0fd-7b88-46b3-b7ef-20e36495fa01',
      scope: 'requirement',
      panelId: 'p1',
      requirementId: 'r1',
      role: 'project-focus',
      projectId: 'proj_api',
      taskId: 'T-2',
      source: 'task-dispatch',
      boundAt: 1,
    }
    const tasks: WorkTaskView[] = [
      {
        id: 'T-2',
        requirementId: 'r1',
        revision: 1,
        title: '结算接口支持优惠券预览',
        status: 'in_progress',
        projectId: 'proj_api',
        blockedBy: [],
        writeScopes: [],
        acceptanceCriteria: [],
        sessionIds: [rec.sessionId],
        ready: false,
        unresolvedBlockers: [],
        canceledBlockers: [],
        writeScopeWarnings: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ]

    expect(
      resolveSessionDisplayTitle(rec.sessionId, {
        record: rec,
        runtime: {
          sessionId: rec.sessionId,
          title: rec.sessionId,
          archived: false,
          pinned: false,
          active: true,
          existsInHost: true,
        },
        tasks,
      }),
    ).toBe('T-2 结算接口支持优惠券预览')

    expect(
      resolveSessionDisplayTitle(rec.sessionId, {
        record: rec,
        runtime: {
          sessionId: rec.sessionId,
          title: '真实生成标题',
          archived: false,
          pinned: false,
          active: true,
          existsInHost: true,
        },
        tasks,
      }),
    ).toBe('真实生成标题')
  })

  it('excludes existing on-disk non-Git directories from repo collisions while keeping real Git repos', async () => {
    const root = await makeTempDir()
    const gitRepo = join(root, 'acme-api')
    const plainDocs = join(root, 'acme-docs')
    await mkdir(join(gitRepo, '.git'), { recursive: true })
    await mkdir(plainDocs, { recursive: true })

    const makeReq = (id: string): Requirement => ({
      id,
      panelId: 'p1',
      title: id,
      status: 'in_progress',
      dirPath: join(root, id),
      workspaceId: `ws_${id}`,
      projects: [
        { projectId: 'p_api', nameSnapshot: 'acme-api', repoPath: gitRepo, mountedPath: gitRepo },
        { projectId: 'p_docs', nameSnapshot: 'acme-docs', repoPath: plainDocs, mountedPath: plainDocs },
      ],
      worktreeMode: { enabled: false },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    })

    const collisions = await computeGitRepoCollisions([makeReq('req_1'), makeReq('req_2')])
    expect(collisions).toHaveLength(1)
    expect(collisions[0]?.projectName).toBe('acme-api')
  })

  it('refreshes directory availability when a requirement folder disappears and recovers cleanly', async () => {
    const root = await makeTempDir()
    const reqDir = join(root, 'req-a')
    const movedDir = join(root, 'req-a-moved')
    await mkdir(reqDir, { recursive: true })

    const req: Requirement = {
      id: 'req_a',
      panelId: 'p1',
      title: 'Req A',
      status: 'in_progress',
      dirPath: reqDir,
      workspaceId: 'ws_a',
      projects: [],
      worktreeMode: { enabled: false },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    }

    const store = new TaskStore()
    await store.preloadSummaries([req])
    expect(store.getCachedSummary(req.id).unavailable).toBeUndefined()

    await rename(reqDir, movedDir)
    const missingMap = await store.refreshDirectoryAvailability([req])
    expect(missingMap[req.id]?.unavailable).toBe(true)

    await rename(movedDir, reqDir)
    const recoveredMap = await store.refreshDirectoryAvailability([req])
    expect(recoveredMap[req.id]?.unavailable).toBeUndefined()
  })

  it('allows overwriting non-managed artifacts when overwrite=true while protecting AGENTS.md', async () => {
    const root = await makeTempDir()
    const reqDir = join(root, 'req-art')
    await mkdir(reqDir, { recursive: true })
    const req: Requirement = {
      id: 'req_art',
      panelId: 'p1',
      title: 'Art',
      status: 'shaping',
      dirPath: reqDir,
      workspaceId: 'ws_art',
      projects: [],
      worktreeMode: { enabled: false },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    }

    const svc = new ArtifactsService()
    await svc.createArtifact(req, 'plan.md', '# v1')
    await svc.createArtifact(req, 'plan.md', '# v2 updated', { overwrite: true })
    const read = await svc.readArtifact(req, 'plan.md')
    expect(read.content).toBe('# v2 updated')

    await expect(
      svc.createArtifact(req, 'AGENTS.md', 'hack', { overwrite: true }),
    ).rejects.toMatchObject({ code: 'bad-request' })
  })
})
