import { describe, expect, it } from 'vitest'
import {
  handleHubCommand,
  handleTaskCommand,
  registerSlashCommands,
} from '../src/host/commands.ts'
import type {
  DshCommandDefinitionLike,
  DshCommandInvocationLike,
  DshCommandsLike,
  DshHostContextLike,
  HubRuntimeServices,
} from '../src/host/contracts.ts'
import { createHubError } from '../src/host/errors.ts'
import { computeTaskSummary, computeTaskViews } from '../src/shared/dag.ts'
import { computeRepoCollisions } from '../src/shared/naming.ts'
import {
  HUB_SCHEMA_VERSION,
  type HubStateSnapshot,
  type ManagedSessionRecord,
  type ProductPanel,
  type Requirement,
  type WorkTask,
} from '../src/shared/types.ts'

function createCommandInvocation(
  sessionId: string | undefined,
  rawInput = '',
): DshCommandInvocationLike {
  return {
    commandId: 'cmd_1',
    agent: {
      id: 'agent_1',
      ...(sessionId !== undefined ? { session: { id: sessionId } } : {}),
    },
    rawInput,
    signal: new AbortController().signal,
  }
}

function createCommandTestServices(): { services: HubRuntimeServices; tasks: WorkTask[] } {
  const panels: ProductPanel[] = [
    {
      id: 'panel_1',
      name: 'Alpha Suite',
      panelRoot: '/panels/alpha',
      projects: [
        { id: 'proj_web', name: 'alpha-web', path: '/repos/alpha-web' },
      ],
      namingRule: '',
      wipLimit: 2,
      createdAt: 1,
      updatedAt: 1,
    },
  ]

  const requirements: Requirement[] = [
    {
      id: 'req_1',
      panelId: 'panel_1',
      title: 'Realtime Dashboard',
      status: 'in_progress',
      priority: 'high',
      dirPath: '/panels/alpha/2026-12-31-dashboard',
      workspaceId: 'ws_1',
      projects: [
        {
          projectId: 'proj_web',
          nameSnapshot: 'alpha-web',
          repoPath: '/repos/alpha-web',
          mountedPath: '/repos/alpha-web',
        },
      ],
      worktreeMode: { enabled: false },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'req_2',
      panelId: 'panel_1',
      title: 'Billing Widget',
      status: 'in_progress',
      dirPath: '/panels/alpha/2026-12-31-billing',
      workspaceId: 'ws_2',
      projects: [
        {
          projectId: 'proj_web',
          nameSnapshot: 'alpha-web',
          repoPath: '/repos/alpha-web',
          mountedPath: '/repos/alpha-web',
        },
      ],
      worktreeMode: { enabled: false },
      planArtifacts: [],
      createdAt: 2,
      updatedAt: 2,
    },
  ]

  const sessions: Record<string, ManagedSessionRecord> = {
    s_disc: {
      sessionId: 's_disc',
      scope: 'panel-discussion',
      panelId: 'panel_1',
      role: 'discussion',
      source: 'hub-ui',
      boundAt: 1,
    },
    s_req: {
      sessionId: 's_req',
      scope: 'requirement',
      panelId: 'panel_1',
      requirementId: 'req_1',
      role: 'coordinator',
      projectId: 'proj_web',
      taskId: 'T-1',
      source: 'hub-ui',
      boundAt: 2,
    },
  }

  const tasks: WorkTask[] = [
    {
      id: 'T-1',
      requirementId: 'req_1',
      revision: 1,
      title: 'Build SSE stream client',
      status: 'pending',
      projectId: 'proj_web',
      blockedBy: [],
      writeScopes: ['src/client/api.ts'],
      acceptanceCriteria: [],
      sessionIds: [],
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'T-2',
      requirementId: 'req_1',
      revision: 1,
      title: 'Render live badges',
      status: 'pending',
      projectId: 'proj_web',
      blockedBy: ['T-1'],
      writeScopes: ['src/client/views/'],
      acceptanceCriteria: [],
      sessionIds: [],
      createdAt: 2,
      updatedAt: 2,
    },
  ]

  let nextTaskNum = 3

  const services = {
    registry: {
      storeDir: '/tmp/store',
      getSnapshot: () => ({
        version: HUB_SCHEMA_VERSION,
        panels,
        requirements,
        sessions,
        archiveBatches: [],
      }),
    },
    taskStore: {
      getCachedTasks: (reqId: string) => (reqId === 'req_1' ? tasks : undefined),
    },
    getState: async (): Promise<HubStateSnapshot> => ({
      version: HUB_SCHEMA_VERSION,
      rev: 1,
      panels,
      requirements,
      taskSummaries: {
        req_1: computeTaskSummary(computeTaskViews(tasks)),
      },
      sessions,
      archiveBatches: [],
      sessionRuntime: {},
      unboundSessions: [],
      repoCollisions: computeRepoCollisions(requirements),
      capabilities: {
        gitWorktreeAvailable: false,
        windowsSandboxRestricted: false,
        promptDispatchAvailable: false,
        workspaceChangesAvailable: false,
        commandsAvailable: true,
      },
    }),
    tasks: {
      getReadySummary: async (reqId: string, projectId?: string) => {
        if (reqId !== 'req_1') throw createHubError('not-found', `Requirement "${reqId}" not found`)
        const views = computeTaskViews(tasks)
        const filtered = projectId === undefined ? views : views.filter(v => v.projectId === projectId)
        return {
          readyTasks: filtered.filter(v => v.ready),
          inProgressTasks: filtered.filter(v => v.status === 'in_progress'),
          blockedTasks: filtered.filter(
            v =>
              (v.blockedReason !== undefined && v.blockedReason.trim() !== '')
              || (v.status === 'pending' && !v.ready),
          ),
          summary: computeTaskSummary(filtered),
        }
      },
      upsertTasks: async (input: { requirementId: string; items: Array<{ title?: string; projectId?: string | null }> }) => {
        for (const item of input.items) {
          const id = `T-${nextTaskNum++}`
          tasks.push({
            id,
            requirementId: input.requirementId,
            revision: 1,
            title: item.title ?? id,
            status: 'pending',
            ...(typeof item.projectId === 'string' ? { projectId: item.projectId } : {}),
            blockedBy: [],
            writeScopes: [],
            acceptanceCriteria: [],
            sessionIds: [],
            createdAt: 10,
            updatedAt: 10,
          })
        }
        const views = computeTaskViews(tasks)
        return { tasks: views, summary: computeTaskSummary(views), warnings: [] }
      },
      handoffTask: async (input: { taskId: string; status: 'done' | 'blocked'; summary: string }) => {
        const beforeReady = new Set(computeTaskViews(tasks).filter(v => v.ready).map(v => v.id))
        const target = tasks.find(t => t.id === input.taskId)
        if (target === undefined) throw createHubError('not-found', `Task "${input.taskId}" not found`)
        if (input.status === 'done') {
          target.status = 'done'
          delete target.blockedReason
        } else {
          target.status = 'in_progress'
          target.blockedReason = input.summary
        }
        target.revision += 1
        target.handoff = { summary: input.summary, updatedAt: 20 }
        const afterViews = computeTaskViews(tasks)
        return {
          task: afterViews.find(v => v.id === input.taskId)!,
          newlyReadyTasks: afterViews.filter(v => v.ready && !beforeReady.has(v.id)),
          summary: computeTaskSummary(afterViews),
        }
      },
    },
  } as unknown as HubRuntimeServices

  return { services, tasks }
}

describe('V2 slash commands: /hub & /task', () => {
  it('/hub reports requirement overview with repo collisions and ready tasks, and handles panel & unbound sessions', async () => {
    const { services } = createCommandTestServices()

    // Bound to requirement.
    const reqRes = await handleHubCommand(createCommandInvocation('s_req'), services)
    expect(reqRes.kind).toBe('success')
    expect(reqRes.text).toContain('项目面板 · 需求「Realtime Dashboard」')
    expect(reqRes.text).toContain('阶段：开发中')
    expect(reqRes.text).toContain('优先级：高')
    expect(reqRes.text).toContain('会话角色：项目')
    expect(reqRes.text).toContain('alpha-web')
    expect(reqRes.text).toContain('跨需求主仓碰撞告警')
    expect(reqRes.text).toContain('T-1')
    expect(reqRes.text).toContain('Build SSE stream client')

    // Bound to panel discussion.
    const discRes = await handleHubCommand(createCommandInvocation('s_disc'), services)
    expect(discRes.kind).toBe('success')
    expect(discRes.text).toContain('项目面板 · 面板「Alpha Suite」')
    expect(discRes.text).toContain('[开发中] Realtime Dashboard')
    expect(discRes.text).toContain('同时开发：2/2')
    expect(discRes.text).toContain('仓库冲突')

    // Unbound session gets friendly notice.
    const unboundRes = await handleHubCommand(createCommandInvocation('s_unknown'), services)
    expect(unboundRes.kind).toBe('success')
    expect(unboundRes.text).toContain('尚未绑定')
  })

  it('/task supports ready (and empty input), add, done with newlyReadyTasks, and rejects invalid subcommands', async () => {
    const { services, tasks } = createCommandTestServices()

    // Empty input defaults to ready.
    const readyRes = await handleTaskCommand(createCommandInvocation('s_req', ''), services)
    expect(readyRes.kind).toBe('success')
    expect(readyRes.text).toContain('T-1')
    expect(readyRes.text).toContain('T-2')

    // /task add <title>
    const addRes = await handleTaskCommand(createCommandInvocation('s_req', 'add Add keyboard shortcut'), services)
    expect(addRes.kind).toBe('success')
    expect(addRes.text).toContain('T-3')
    expect(addRes.text).toContain('Add keyboard shortcut')
    expect(tasks).toHaveLength(3)

    // /task done T-1 <summary> -> unlocks T-2!
    const doneRes = await handleTaskCommand(
      createCommandInvocation('s_req', 'done T-1 Shipped SSE reader with reconnect'),
      services,
    )
    expect(doneRes.kind).toBe('success')
    expect(doneRes.text).toContain('已完成任务 T-1')
    expect(doneRes.text).toContain('新解锁 1 个可开始的任务')
    expect(doneRes.text).toContain('T-2')

    // Invalid subcommand & missing arguments return kind: 'error'.
    const badSub = await handleTaskCommand(createCommandInvocation('s_req', 'explode'), services)
    expect(badSub.kind).toBe('error')
    expect(badSub.text).toContain('不支持')

    const missingAddTitle = await handleTaskCommand(createCommandInvocation('s_req', 'add   '), services)
    expect(missingAddTitle.kind).toBe('error')

    const missingDoneId = await handleTaskCommand(createCommandInvocation('s_req', 'done'), services)
    expect(missingDoneId.kind).toBe('error')

    const missingTask = await handleTaskCommand(createCommandInvocation('s_req', 'done T-999'), services)
    expect(missingTask.kind).toBe('error')
    expect(missingTask.text).toContain('找不到目标对象')

    // Unbound session cannot run /task.
    const unboundTask = await handleTaskCommand(createCommandInvocation('s_unbound', 'ready'), services)
    expect(unboundTask.kind).toBe('error')
  })

  it('degrades with zero errors when ctx.commands is absent and toggles availability on register/dispose', () => {
    const { services } = createCommandTestServices()
    const availabilityLog: boolean[] = []

    // 1. Host missing `commands` service: inject callback never runs, zero errors thrown.
    const ctxWithoutCommands = {
      get: () => undefined,
      effect: (fn: () => (() => void) | void) => {
        const clean = fn()
        return () => {
          clean?.()
        }
      },
      inject: () => undefined,
    } as unknown as DshHostContextLike

    const disposeAbsent = registerSlashCommands(ctxWithoutCommands, services, v => availabilityLog.push(v))
    expect(availabilityLog).toEqual([])
    expect(() => disposeAbsent()).not.toThrow()

    // 2. Host with `commands`: registers hub & task, notifies availability true -> false on dispose.
    const registered: DshCommandDefinitionLike[] = []
    const disposedNames: string[] = []
    const commandsService: DshCommandsLike = {
      register(def) {
        registered.push(def)
        return () => {
          disposedNames.push(def.name)
        }
      },
    }

    const ctxWithCommands = {
      get: (key: string) => (key === 'commands' ? commandsService : undefined),
      effect: (fn: () => (() => void) | void) => {
        const clean = fn()
        return () => {
          clean?.()
        }
      },
      inject: (deps: readonly string[], cb: (scope: DshHostContextLike) => void) => {
        if (deps.includes('commands')) cb(ctxWithCommands)
      },
    } as unknown as DshHostContextLike

    const disposePresent = registerSlashCommands(ctxWithCommands, services, v => availabilityLog.push(v))
    expect(registered.map(c => c.name)).toEqual(['hub', 'task'])
    expect(registered[0]?.description).toBe('查看当前工作台面板或需求概览、仓库冲突与可开始任务')
    expect(registered[1]?.description).toBe('管理当前需求的任务清单（查看、完成、新增）')
    expect(registered[1]?.input?.hint).toBe('ready [项目] | done <任务ID> [说明] | add <标题>')
    expect(availabilityLog).toEqual([true])

    disposePresent()
    expect(disposedNames).toEqual(['task', 'hub'])
    expect(availabilityLog).toEqual([true, false])
  })
})
