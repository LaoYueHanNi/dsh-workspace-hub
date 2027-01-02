import { describe, expect, it } from 'vitest'
import { createTranslator } from '../src/client/locales.ts'
import { resolveSessionDisplayTitle } from '../src/client/session-display.ts'
import { extractMermaidBlocks, parseMermaidFlowchart, parseMermaidGantt } from '../src/shared/mermaid.ts'
import {
  buildDefaultRequirementDirName,
  computeRepoCollisions,
  detectPlatform,
  formatLocalDate,
  isSubPathOrEqual,
  matchProjectByCwd,
  normalizePath,
  pathBasename,
  pathsEqual,
  sanitizeDirSegment,
  slugifyBranchName,
} from '../src/shared/naming.ts'
import {
  buildSessionTree,
  filterVisibleSessions,
  flattenSessionTree,
  isVisibleSession,
  normalizeManagedSessionRole,
  partitionRequirementSessionRoots,
  resolveRequirementSessionRole,
} from '../src/shared/session-tree.ts'
import type { ManagedSessionRecord, Requirement, SessionRuntimeInfo } from '../src/shared/types.ts'

function makeRequirement(overrides: Partial<Requirement> & { id: string }): Requirement {
  return {
    panelId: 'p-1',
    title: overrides.id,
    status: 'in_progress',
    dirPath: `/work/${overrides.id}`,
    workspaceId: `ws-${overrides.id}`,
    projects: [],
    worktreeMode: { enabled: false },
    planArtifacts: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

describe('v2 isomorphic naming, path & repo-collision utilities', () => {
  it('normalizes POSIX, Windows drive, and UNC paths without node:path', () => {
    expect(detectPlatform('D:\\Work\\app')).toBe('win32')
    expect(detectPlatform('\\\\server\\share\\dir')).toBe('win32')
    expect(normalizePath('/Users/dev/project///', 'posix')).toBe('/Users/dev/project')
    expect(normalizePath('/', 'posix')).toBe('/')
    expect(normalizePath('/a/b/../c/./d/', 'posix')).toBe('/a/c/d')
    expect(normalizePath('d:\\Panels\\weather-app\\sub\\', 'win32')).toBe('D:/Panels/weather-app/sub')
    expect(normalizePath('C:\\', 'win32')).toBe('C:/')
    expect(normalizePath('C:/a/b/../c/', 'win32')).toBe('C:/a/c')
    expect(normalizePath('\\\\server\\share\\dir\\sub\\', 'win32')).toBe('//server/share/dir/sub')
    expect(pathsEqual('D:\\Panels\\App', 'd:/panels/app/', 'win32')).toBe(true)
    expect(pathsEqual('/Repo/App', '/repo/app', 'posix')).toBe(false)
    expect(pathBasename('/Users/dev/weather-api/', 'posix')).toBe('weather-api')
    expect(pathBasename('C:\\', 'win32')).toBe('C:/')
  })

  it('matches sub-paths strictly on segment boundaries and selects longest mounted project', () => {
    expect(isSubPathOrEqual('/work/api/src', '/work/api', 'posix')).toBe(true)
    expect(isSubPathOrEqual('/work/api-v2', '/work/api', 'posix')).toBe(false)

    const projects = [
      { projectId: 'mono', nameSnapshot: 'mono', repoPath: '/repos/mono', mountedPath: '/repos/mono' },
      {
        projectId: 'web',
        nameSnapshot: 'web',
        repoPath: '/repos/mono/web',
        mountedPath: '/repos/mono/web/.dsh/gitworktree/feat-x',
      },
    ]
    expect(matchProjectByCwd('/repos/mono/web/.dsh/gitworktree/feat-x/src', projects, 'posix')).toBe('web')
    expect(matchProjectByCwd('/repos/mono/shared', projects, 'posix')).toBe('mono')
    expect(matchProjectByCwd('/other', projects, 'posix')).toBeUndefined()

    const winProjects = [
      {
        projectId: 'p-api',
        nameSnapshot: 'api',
        repoPath: 'D:\\Repos\\weather-api',
        mountedPath: 'D:\\Repos\\weather-api\\.dsh\\gitworktree\\feat-alert',
      },
    ]
    expect(matchProjectByCwd('d:/repos/weather-api/src/index.ts', winProjects, 'win32')).toBe('p-api')
  })

  it('sanitizes directory segments, formats local dates, and slugifies branch names', () => {
    expect(sanitizeDirSegment('  feat: weather / alert? *  ')).toBe('feat-weather-alert')
    expect(sanitizeDirSegment('..')).toBe('requirement')
    expect(sanitizeDirSegment('CON')).toBe('CON-dir')
    expect(formatLocalDate(new Date(2026, 11, 31))).toBe('2026-12-31')
    expect(buildDefaultRequirementDirName('Weather Alert', new Date(2026, 11, 31))).toBe('2026-12-31-Weather-Alert')
    expect(slugifyBranchName('Weather Alert')).toBe('feat/weather-alert')
    expect(slugifyBranchName('告警推送')).toBe('feat/告警推送')
  })

  it('detects concurrent non-worktree main-repo collisions across in_progress and in_review requirements', () => {
    const reqs: Requirement[] = [
      makeRequirement({
        id: 'req-1',
        status: 'in_progress',
        projects: [
          { projectId: 'p-api', nameSnapshot: 'weather-api', repoPath: '/repos/api', mountedPath: '/repos/api' },
          {
            projectId: 'p-web',
            nameSnapshot: 'weather-web',
            repoPath: '/repos/web',
            mountedPath: '/repos/web/.dsh/gitworktree/feat-1',
            worktree: {
              path: '/repos/web/.dsh/gitworktree/feat-1',
              branch: 'feat/1',
              baseBranch: 'main',
              createdByHub: true,
            },
          },
        ],
      }),
      makeRequirement({
        id: 'req-2',
        status: 'in_review',
        projects: [
          { projectId: 'p-api', nameSnapshot: 'weather-api', repoPath: '/repos/api/', mountedPath: '/repos/api/' },
          { projectId: 'p-web', nameSnapshot: 'weather-web', repoPath: '/repos/web', mountedPath: '/repos/web' },
        ],
      }),
      // Shaping and completed requirements must NOT trigger active collisions.
      makeRequirement({
        id: 'req-3',
        status: 'shaping',
        projects: [
          { projectId: 'p-web', nameSnapshot: 'weather-web', repoPath: '/repos/web', mountedPath: '/repos/web' },
        ],
      }),
      makeRequirement({
        id: 'req-4',
        status: 'completed',
        projects: [
          { projectId: 'p-web', nameSnapshot: 'weather-web', repoPath: '/repos/web', mountedPath: '/repos/web' },
        ],
      }),
    ]

    expect(computeRepoCollisions(reqs)).toEqual([
      {
        repoPath: '/repos/api',
        projectName: 'weather-api',
        requirementIds: ['req-1', 'req-2'],
      },
    ])
  })
})

describe('v2 session visibility & lineage tree', () => {
  const runtimeMap: Record<string, SessionRuntimeInfo> = {
    's-coord': { sessionId: 's-coord', title: 'Coordinator', archived: false, pinned: false, active: true, blank: false, existsInHost: true },
    's-blank': { sessionId: 's-blank', title: 'Draft', archived: false, pinned: false, active: false, blank: true, existsInHost: true },
    's-child-1': { sessionId: 's-child-1', title: 'Worker 1', archived: false, pinned: false, active: false, existsInHost: true },
    's-child-2': { sessionId: 's-child-2', title: 'Worker 2', archived: false, pinned: false, active: false, existsInHost: true },
    's-orphan': { sessionId: 's-orphan', title: 'Orphan', archived: false, pinned: false, active: false, existsInHost: true },
    's-focus': { sessionId: 's-focus', title: 'Focus', archived: false, pinned: false, active: false, existsInHost: true },
  }

  const records: ManagedSessionRecord[] = [
    { sessionId: 's-child-2', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'derived', parentSessionId: 's-coord', source: 'session-tools-event', boundAt: 300 },
    { sessionId: 's-blank', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'coordinator', source: 'hub-ui', boundAt: 50 },
    { sessionId: 's-orphan', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'derived', parentSessionId: 's-deleted-parent', source: 'envelope-fallback', boundAt: 400 },
    { sessionId: 's-focus', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'project-focus', projectId: 'proj-1', source: 'hub-ui', boundAt: 200 },
    { sessionId: 's-coord', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'coordinator', source: 'hub-ui', boundAt: 100 },
    { sessionId: 's-child-1', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'derived', parentSessionId: 's-coord', source: 'session-tools-event', boundAt: 250 },
  ]

  it('consistently hides blank === true sessions', () => {
    expect(isVisibleSession('s-blank', runtimeMap)).toBe(false)
    expect(isVisibleSession('s-coord', runtimeMap)).toBe(true)
    expect(isVisibleSession('s-unknown', runtimeMap)).toBe(true)
    expect(filterVisibleSessions(records, runtimeMap).map(r => r.sessionId)).not.toContain('s-blank')
  })

  it('builds deterministic role/time-ordered tree and promotes orphans cleanly', () => {
    const tree = buildSessionTree(records, { runtimeMap })
    const flat = flattenSessionTree(tree)

    expect(flat.map(item => ({
      id: item.record.sessionId,
      depth: item.depth,
      hasChildren: item.hasChildren,
      orphanParent: item.orphanParent,
    }))).toEqual([
      { id: 's-coord', depth: 0, hasChildren: true, orphanParent: false },
      { id: 's-child-1', depth: 1, hasChildren: false, orphanParent: false },
      { id: 's-child-2', depth: 1, hasChildren: false, orphanParent: false },
      { id: 's-focus', depth: 0, hasChildren: false, orphanParent: false },
      { id: 's-orphan', depth: 0, hasChildren: false, orphanParent: true },
    ])
  })

  it('partitions task sessions out of coordinator section and renders "T-1 · 任务" / "T-1 · Task" labels (including legacy coordinator+taskId)', () => {
    const tZh = createTranslator(undefined, 'zh')
    const tEn = createTranslator(undefined, 'en')

    expect(resolveRequirementSessionRole({ projectId: 'p1', taskId: 'T-1' })).toBe('project-focus')
    expect(resolveRequirementSessionRole({ taskId: 'T-1' })).toBe('task')
    expect(resolveRequirementSessionRole({})).toBe('coordinator')
    expect(resolveRequirementSessionRole({ taskId: 'T-1', currentRole: 'derived' })).toBe('derived')

    const mixedRecords: ManagedSessionRecord[] = [
      { sessionId: 'session-11111111-aaaa', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'coordinator', source: 'hub-ui', boundAt: 100 },
      { sessionId: 'session-22222222-bbbb', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'task', taskId: 'T-1', source: 'task-dispatch', boundAt: 200 },
      { sessionId: 'session-33333333-cccc', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'coordinator', taskId: 'T-2', source: 'task-dispatch', boundAt: 250 },
      { sessionId: 'session-44444444-dddd', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'project-focus', projectId: 'proj-1', taskId: 'T-3', source: 'task-dispatch', boundAt: 300 },
      { sessionId: 'session-55555555-eeee', scope: 'requirement', panelId: 'p-1', requirementId: 'r-1', role: 'derived', parentSessionId: 'session-22222222-bbbb', source: 'session-tools-event', boundAt: 350 },
    ]
    const mixedRuntime: Record<string, SessionRuntimeInfo> = {
      'session-11111111-aaaa': { sessionId: 'session-11111111-aaaa', title: 'session-11111111-aaaa', archived: false, pinned: false, active: false, blank: false, existsInHost: true },
      'session-22222222-bbbb': { sessionId: 'session-22222222-bbbb', title: 'session-22222222-bbbb', archived: false, pinned: false, active: false, blank: false, existsInHost: true },
      'session-33333333-cccc': { sessionId: 'session-33333333-cccc', title: 'session-33333333-cccc', archived: false, pinned: false, active: false, blank: false, existsInHost: true },
      'session-44444444-dddd': { sessionId: 'session-44444444-dddd', title: 'session-44444444-dddd', archived: false, pinned: false, active: false, blank: false, existsInHost: true },
      'session-55555555-eeee': { sessionId: 'session-55555555-eeee', title: 'session-55555555-eeee', archived: false, pinned: false, active: false, blank: false, existsInHost: true },
    }

    const roots = buildSessionTree(mixedRecords, { runtimeMap: mixedRuntime })
    const { coordinators, others } = partitionRequirementSessionRoots(roots)

    // Only the pure coordinator belongs to the coordinator section.
    expect(coordinators.map(n => n.record.sessionId)).toEqual(['session-11111111-aaaa'])
    // Project-focus, task, and legacy coordinator+taskId all move to others (sorted by role order).
    expect(others.map(n => n.record.sessionId)).toEqual([
      'session-44444444-dddd',
      'session-22222222-bbbb',
      'session-33333333-cccc',
    ])
    // Child derived session stays attached under its task parent.
    expect(others[1]?.children.map(c => c.record.sessionId)).toEqual(['session-55555555-eeee'])
    expect(normalizeManagedSessionRole(mixedRecords[2]!)).toBe('task')

    // Display titles fallback to "T-1 · 任务" / "T-1 · Task" (never "T-1 · 统筹") when tasks are unloaded.
    expect(resolveSessionDisplayTitle('session-22222222-bbbb', {
      record: mixedRecords[1],
      runtime: mixedRuntime['session-22222222-bbbb'],
      t: tZh,
    })).toBe('T-1 · 任务')
    expect(resolveSessionDisplayTitle('session-22222222-bbbb', {
      record: mixedRecords[1],
      runtime: mixedRuntime['session-22222222-bbbb'],
      t: tEn,
    })).toBe('T-1 · Task')
    // Legacy coordinator+taskId record also renders as "T-2 · 任务".
    expect(resolveSessionDisplayTitle('session-33333333-cccc', {
      record: mixedRecords[2],
      runtime: mixedRuntime['session-33333333-cccc'],
      t: tZh,
    })).toBe('T-2 · 任务')
  })

  it('migrates zero-dependency Mermaid parser intact under src/shared/mermaid.ts', () => {
    const md = '```mermaid\nflowchart LR\n  A[Spec] --> B[Build]\n```'
    const blocks = extractMermaidBlocks(md, 'plan.md')
    expect(blocks).toHaveLength(1)
    const parsedFlow = parseMermaidFlowchart(blocks[0]!.source)
    expect(parsedFlow.nodes.map(n => n.id)).toEqual(['A', 'B'])
    expect(parsedFlow.edges).toHaveLength(1)

    const parsedGantt = parseMermaidGantt('gantt\n  title Plan\n  section S1\n  T1 : a1, 2026-12-01, 2d')
    expect(parsedGantt.tasks).toHaveLength(1)
    expect(parsedGantt.title).toBe('Plan')
  })
})
