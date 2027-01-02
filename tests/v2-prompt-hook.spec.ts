import { describe, expect, it } from 'vitest'
import type {
  DshHostContextLike,
  DshPromptAssembleContextLike,
  DshSystemPromptServiceLike,
  RegistrySnapshot,
  RegistryStoreLike,
  TaskStoreLike,
} from '../src/host/contracts.ts'
import {
  NAMING_RULE_CONTEXT_NAME,
  registerPromptHooks,
  resolveNamingRuleContext,
  resolveSessionMainlineContext,
  SESSION_MAINLINE_CONTEXT_NAME,
} from '../src/host/prompt-hook.ts'
import {
  HUB_SCHEMA_VERSION,
  type RequirementTaskSummary,
  type WorkTask,
} from '../src/shared/types.ts'

function createFakeStores(options: {
  namingRule?: string
  tasks?: WorkTask[]
  summary?: RequirementTaskSummary
} = {}): {
  registry: RegistryStoreLike
  taskStore: TaskStoreLike
  setNamingRule: (rule: string) => void
} {
  let namingRule = options.namingRule ?? 'Use format {{YYYY-MM-DD}}-<module>-<slug>.'
  const tasks: WorkTask[] = options.tasks ?? [
    {
      id: 'T-1',
      requirementId: 'req_1',
      revision: 3,
      title: 'Implement OAuth callback handler',
      description: 'Handle PKCE exchange and persist refresh token securely.',
      status: 'in_progress',
      priority: 'high',
      projectId: 'p1',
      blockedBy: [],
      writeScopes: ['src/auth/callback.ts', 'tests/auth/'],
      acceptanceCriteria: [
        { text: 'Exchange authorization code with PKCE verifier', done: true },
        { text: 'Reject mismatched state parameter with 400', done: false },
        { text: 'Add unit tests covering expired codes', done: false },
      ],
      sessionIds: ['s_focus', 's_derived_task'],
      createdAt: 1,
      updatedAt: 2,
    },
  ]
  const summary: RequirementTaskSummary = options.summary ?? {
    total: 5,
    pending: 2,
    ready: 1,
    inProgress: 1,
    done: 1,
    blocked: 1,
    canceled: 0,
  }

  const getSnapshot = (): RegistrySnapshot => ({
    version: HUB_SCHEMA_VERSION,
    panels: [
      {
        id: 'panel_1',
        name: 'Weather Platform',
        panelRoot: '/panels/weather',
        projects: [
          { id: 'p1', name: 'weather-web', path: '/repos/weather-web' },
          { id: 'p2', name: 'weather-api', path: '/repos/weather-api' },
        ],
        namingRule,
        wipLimit: 3,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    requirements: [
      {
        id: 'req_1',
        panelId: 'panel_1',
        title: 'Alert Subscription V2',
        status: 'in_progress',
        priority: 'high',
        dirPath: '/panels/weather/2026-12-31-alert-v2',
        workspaceId: 'ws_req_1',
        projects: [
          {
            projectId: 'p1',
            nameSnapshot: 'weather-web',
            repoPath: '/repos/weather-web',
            mountedPath: '/repos/weather-web/.wt/alert',
            worktree: {
              path: '/repos/weather-web/.wt/alert',
              branch: 'feat/alert-v2',
              baseBranch: 'main',
              createdByHub: true,
            },
          },
          {
            projectId: 'p2',
            nameSnapshot: 'weather-api',
            repoPath: '/repos/weather-api',
            mountedPath: '/repos/weather-api',
          },
        ],
        worktreeMode: { enabled: true, defaultBranch: 'feat/alert-v2' },
        planArtifacts: [],
        createdAt: 1,
        updatedAt: 2,
      },
    ],
    sessions: {
      s_disc: {
        sessionId: 's_disc',
        scope: 'panel-discussion',
        panelId: 'panel_1',
        role: 'discussion',
        source: 'hub-ui',
        boundAt: 1,
      },
      s_coord: {
        sessionId: 's_coord',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'coordinator',
        source: 'hub-ui',
        boundAt: 2,
      },
      s_focus: {
        sessionId: 's_focus',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'project-focus',
        projectId: 'p1',
        taskId: 'T-1',
        source: 'task-dispatch',
        boundAt: 3,
      },
      s_focus_no_task: {
        sessionId: 's_focus_no_task',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'project-focus',
        projectId: 'p2',
        source: 'hub-ui',
        boundAt: 4,
      },
      s_derived_task: {
        sessionId: 's_derived_task',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'derived',
        projectId: 'p1',
        taskId: 'T-1',
        parentSessionId: 's_coord',
        source: 'session-tools-event',
        boundAt: 5,
      },
      s_derived_plain: {
        sessionId: 's_derived_plain',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'derived',
        parentSessionId: 's_coord',
        source: 'session-tools-event',
        boundAt: 6,
      },
      s_task: {
        sessionId: 's_task',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'task',
        taskId: 'T-1',
        source: 'task-dispatch',
        boundAt: 7,
      },
      s_task_no_id: {
        sessionId: 's_task_no_id',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'task',
        source: 'task-dispatch',
        boundAt: 8,
      },
      s_legacy_coord_task: {
        sessionId: 's_legacy_coord_task',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'coordinator',
        taskId: 'T-1',
        source: 'task-dispatch',
        boundAt: 9,
      },
      s_legacy_coord_proj_task: {
        sessionId: 's_legacy_coord_proj_task',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'coordinator',
        projectId: 'p1',
        taskId: 'T-1',
        source: 'task-dispatch',
        boundAt: 10,
      },
    },
    archiveBatches: [],
  })

  const registry = {
    storeDir: '/tmp/store',
    getSnapshot,
  } as unknown as RegistryStoreLike

  const taskStore = {
    getCachedTasks: (reqId: string) => (reqId === 'req_1' ? tasks : undefined),
    getCachedSummary: (reqId: string): RequirementTaskSummary =>
      reqId === 'req_1'
        ? summary
        : {
            total: 0,
            pending: 0,
            ready: 0,
            inProgress: 0,
            done: 0,
            blocked: 0,
            canceled: 0,
          },
  } as unknown as TaskStoreLike

  return {
    registry,
    taskStore,
    setNamingRule: (rule: string) => {
      namingRule = rule
    },
  }
}

describe('V2 prompt-hook: 5-role dynamic context & namingRule injection', () => {
  it('renders panel-discussion shaping mainline and preserves literal {{placeholders}} in namingRule', () => {
    const deps = createFakeStores()

    const mainline = resolveSessionMainlineContext(deps, { session: { id: 's_disc' } })
    expect(mainline).toContain('面板讨论会话')
    expect(mainline).toContain('panel_overview')
    expect(mainline).toContain('requirement_create')
    expect(mainline).toContain('task_upsert')
    expect(mainline).toContain('不要在本会话修改业务代码')

    const naming = resolveNamingRuleContext(deps.registry, { session: { id: 's_disc' } })
    expect(naming).toContain('面板命名与立项约定')
    expect(naming).toContain('{{YYYY-MM-DD}}-<module>-<slug>')
  })

  it('renders requirement coordinator mainline with compact cached task DAG counters, task_dispatch guidance, and advisory stage suggestions (S-3 + S-4)', () => {
    const deps = createFakeStores()

    const mainline = resolveSessionMainlineContext(deps, { session: { id: 's_coord' } })
    expect(mainline).toContain('需求统筹会话')
    expect(mainline).toContain('Alert Subscription V2')
    expect(mainline).toContain('共 5 个')
    expect(mainline).toContain('可开始 1')
    expect(mainline).toContain('进行中 1')
    expect(mainline).toContain('卡住 1')
    expect(mainline).toContain('已完成 1')
    expect(mainline).toContain('feat/alert-v2')
    expect(mainline).toContain('task_dispatch')
    expect(mainline).toContain('自动向本会话回传进展')
    // Must stay compact and never dump individual task long descriptions into coordinator prompt.
    expect(mainline).not.toContain('Handle PKCE exchange and persist refresh token securely.')

    // Advisory stage suggestion when all non-canceled tasks are done.
    const allDoneDeps = createFakeStores({
      summary: {
        total: 3,
        pending: 0,
        ready: 0,
        inProgress: 0,
        done: 2,
        blocked: 0,
        canceled: 1,
      },
    })
    const allDoneMainline = resolveSessionMainlineContext(allDoneDeps, { session: { id: 's_coord' } })
    expect(allDoneMainline).toContain('in_review')

    const naming = resolveNamingRuleContext(deps.registry, { session: { id: 's_coord' } })
    expect(naming).toContain('面板命名与立项约定')
    expect(naming).toContain('{{YYYY-MM-DD}}-<module>-<slug>')
  })

  it('renders project-focus contract with bound WorkTask details, unfinished criteria, writeScopes, task_claim, and task_handoff rule', () => {
    const deps = createFakeStores()

    const withTask = resolveSessionMainlineContext(deps, { session: { id: 's_focus' } })
    expect(withTask).toContain('项目会话')
    expect(withTask).toContain('Alert Subscription V2')
    expect(withTask).toContain('/panels/weather/2026-12-31-alert-v2')
    expect(withTask).toContain('weather-web')
    expect(withTask).toContain('/repos/weather-web/.wt/alert')
    expect(withTask).toContain('T-1')
    expect(withTask).toContain('Implement OAuth callback handler')
    expect(withTask).toContain('Handle PKCE exchange and persist refresh token securely.')
    expect(withTask).toContain('[1] Reject mismatched state parameter with 400')
    expect(withTask).toContain('[2] Add unit tests covering expired codes')
    // Already completed criterion [0] should not appear under unfinished criteria.
    expect(withTask).not.toContain('[0] Exchange authorization code')
    expect(withTask).toContain('src/auth/callback.ts')
    expect(withTask).toContain('task_claim')
    expect(withTask).toContain('task_handoff')

    const withoutTask = resolveSessionMainlineContext(deps, { session: { id: 's_focus_no_task' } })
    expect(withoutTask).toContain('项目会话')
    expect(withoutTask).toContain('weather-api')
    expect(withoutTask).toContain('task_claim')
    expect(withoutTask).toContain('task_handoff')

    // Naming rule is never injected into project-focus sessions.
    expect(resolveNamingRuleContext(deps.registry, { session: { id: 's_focus' } })).toBe('')
  })

  it('renders V2 derived session contract header both with and without bound taskId', () => {
    const deps = createFakeStores()

    const derivedWithTask = resolveSessionMainlineContext(deps, { session: { id: 's_derived_task' } })
    expect(derivedWithTask).toContain('需求子会话')
    expect(derivedWithTask).toContain('req_1')
    expect(derivedWithTask).toContain('/panels/weather/2026-12-31-alert-v2')
    expect(derivedWithTask).toContain('weather-web')
    expect(derivedWithTask).toContain('T-1')
    expect(derivedWithTask).toContain('Implement OAuth callback handler')
    expect(derivedWithTask).toContain('[1] Reject mismatched state parameter with 400')
    expect(derivedWithTask).toContain('src/auth/callback.ts')
    expect(derivedWithTask).toContain('task_claim')
    expect(derivedWithTask).toContain('task_handoff')

    const derivedPlain = resolveSessionMainlineContext(deps, { session: { id: 's_derived_plain' } })
    expect(derivedPlain).toContain('需求子会话')
    expect(derivedPlain).toContain('Alert Subscription V2')
    expect(derivedPlain).toContain('/panels/weather/2026-12-31-alert-v2')
    expect(derivedPlain).toContain('task_claim')
    expect(derivedPlain).toContain('task_handoff')
    expect(derivedPlain).not.toContain('Implement OAuth callback handler')

    // Naming rule is never injected into derived or unbound sessions.
    expect(resolveNamingRuleContext(deps.registry, { session: { id: 's_derived_task' } })).toBe('')
    expect(resolveNamingRuleContext(deps.registry, { session: { id: 's_unbound' } })).toBe('')
    expect(resolveSessionMainlineContext(deps, { session: { id: 's_unbound' } })).toBe('')
  })

  it('renders dedicated task execution mainline with task contract and strict non-coordinator boundaries, and normalizes legacy coordinator+taskId records', () => {
    const deps = createFakeStores()

    const taskMainline = resolveSessionMainlineContext(deps, { session: { id: 's_task' } })
    expect(taskMainline).toContain('[Workspace Hub · 任务执行会话]')
    expect(taskMainline).not.toContain('[Workspace Hub · 需求统筹会话]')
    expect(taskMainline).toContain('Alert Subscription V2')
    expect(taskMainline).toContain('T-1')
    expect(taskMainline).toContain('Implement OAuth callback handler')
    expect(taskMainline).toContain('Handle PKCE exchange and persist refresh token securely.')
    expect(taskMainline).toContain('[1] Reject mismatched state parameter with 400')
    expect(taskMainline).not.toContain('[0] Exchange authorization code')
    expect(taskMainline).toContain('src/auth/callback.ts')
    expect(taskMainline).toContain('task_claim')
    expect(taskMainline).toContain('task_handoff')
    expect(taskMainline).toContain('不要调用 `task_dispatch`')
    expect(taskMainline).toContain('不要调用 `requirement_update`')
    expect(resolveNamingRuleContext(deps.registry, { session: { id: 's_task' } })).toBe('')

    // Task session whose task was deleted/unbound still stays in task-execution framing, never coordinator.
    const taskFallback = resolveSessionMainlineContext(deps, { session: { id: 's_task_no_id' } })
    expect(taskFallback).toContain('[Workspace Hub · 任务执行会话]')
    expect(taskFallback).not.toContain('[Workspace Hub · 需求统筹会话]')
    expect(taskFallback).toContain('task_ready')
    expect(taskFallback).toContain('task_handoff')
    expect(resolveNamingRuleContext(deps.registry, { session: { id: 's_task_no_id' } })).toBe('')

    // Legacy persisted record: role='coordinator' with taskId (no projectId) normalizes to task execution prompt.
    const legacyTaskMainline = resolveSessionMainlineContext(deps, { session: { id: 's_legacy_coord_task' } })
    expect(legacyTaskMainline).toContain('[Workspace Hub · 任务执行会话]')
    expect(legacyTaskMainline).not.toContain('[Workspace Hub · 需求统筹会话]')
    expect(legacyTaskMainline).toContain('Implement OAuth callback handler')
    expect(legacyTaskMainline).toContain('task_handoff')
    expect(resolveNamingRuleContext(deps.registry, { session: { id: 's_legacy_coord_task' } })).toBe('')

    // Legacy persisted record: role='coordinator' with both projectId and taskId normalizes to project-focus prompt.
    const legacyProjTaskMainline = resolveSessionMainlineContext(deps, { session: { id: 's_legacy_coord_proj_task' } })
    expect(legacyProjTaskMainline).toContain('[Workspace Hub · 项目会话]')
    expect(legacyProjTaskMainline).toContain('weather-web')
    expect(legacyProjTaskMainline).toContain('Implement OAuth callback handler')
    expect(resolveNamingRuleContext(deps.registry, { session: { id: 's_legacy_coord_proj_task' } })).toBe('')
  })

  it('registers both providers via ctx.inject with interpolate: false and disposes cleanly', () => {
    const deps = createFakeStores({ namingRule: 'Rule V1 {{raw}}' })
    const registered: Array<{
      name: string
      order: number
      interpolate?: boolean
      text: (ctx: DshPromptAssembleContextLike) => string
    }> = []
    const disposedNames: string[] = []

    const systemPrompt: DshSystemPromptServiceLike = {
      context(def) {
        registered.push(def)
        return () => {
          disposedNames.push(def.name)
        }
      },
    }

    const fakeCtx = {
      get: (key: string) => (key === 'systemPrompt' ? systemPrompt : undefined),
      effect: (fn: () => (() => void) | void) => {
        const clean = fn()
        return () => {
          clean?.()
        }
      },
      inject: (depNames: readonly string[], cb: (scope: DshHostContextLike) => void) => {
        if (depNames.includes('systemPrompt')) {
          cb(fakeCtx)
        }
      },
    } as unknown as DshHostContextLike

    const dispose = registerPromptHooks(fakeCtx, deps)

    expect(registered.map(r => r.name)).toEqual([
      SESSION_MAINLINE_CONTEXT_NAME,
      NAMING_RULE_CONTEXT_NAME,
    ])
    expect(registered.every(r => r.interpolate === false)).toBe(true)

    expect(registered[1]!.text({ agent: { id: 'a1', session: { id: 's_disc' } } })).toContain('Rule V1 {{raw}}')

    deps.setNamingRule('   ')
    expect(registered[1]!.text({ session: { id: 's_disc' } })).toBe('')
    expect(registered[0]!.text({ session: { id: 's_disc' } })).toContain('面板讨论会话')

    dispose()
    expect(disposedNames).toEqual([NAMING_RULE_CONTEXT_NAME, SESSION_MAINLINE_CONTEXT_NAME])
  })
})
