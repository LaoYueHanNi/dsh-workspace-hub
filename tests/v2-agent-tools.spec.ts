import { assertObjectJsonSchema, assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { createAgentTools, registerAgentTools } from '../src/host/agent-tools.ts'
import type {
  DshHostContextLike,
  DshToolsRegistryLike,
  HubRuntimeServices,
  RegistrySnapshot,
} from '../src/host/contracts.ts'
import { createHubError, HubDomainError } from '../src/host/errors.ts'
import {
  computeTaskSummary,
  computeTaskViews,
  validateTaskDag,
} from '../src/shared/dag.ts'
import { computeRepoCollisions } from '../src/shared/naming.ts'
import {
  allowedTargets,
  canTransition,
  isValidInitialRequirementStatus,
} from '../src/shared/workflow.ts'
import {
  HUB_SCHEMA_VERSION,
  type HubStateSnapshot,
  type ManagedSessionRecord,
  type ProductPanel,
  type Requirement,
  type SessionRuntimeInfo,
  type WorkTask,
} from '../src/shared/types.ts'

function createInMemoryRuntime(): {
  services: HubRuntimeServices
  state: {
    panels: ProductPanel[]
    requirements: Requirement[]
    sessions: Record<string, ManagedSessionRecord>
    runtime: Record<string, SessionRuntimeInfo>
    tasksByReq: Map<string, WorkTask[]>
  }
} {
  const panels: ProductPanel[] = [
    {
      id: 'panel_1',
      name: 'Core Suite',
      panelRoot: '/panels/core',
      projects: [
        { id: 'proj_web', name: 'web-app', path: '/repos/web-app' },
        { id: 'proj_api', name: 'api-svc', path: '/repos/api-svc' },
      ],
      namingRule: 'prefix-with-date',
      wipLimit: 2,
      createdAt: 1,
      updatedAt: 1,
    },
  ]

  const requirements: Requirement[] = [
    {
      id: 'req_1',
      panelId: 'panel_1',
      title: 'Auth Overhaul',
      description: 'Initial auth refactor scope',
      status: 'in_progress',
      priority: 'high',
      tags: ['security'],
      dirPath: '/panels/core/2026-12-31-auth',
      workspaceId: 'ws_req_1',
      projects: [
        {
          projectId: 'proj_web',
          nameSnapshot: 'web-app',
          repoPath: '/repos/web-app',
          mountedPath: '/repos/web-app',
        },
      ],
      worktreeMode: { enabled: false },
      planArtifacts: [],
      createdAt: 10,
      updatedAt: 10,
    },
    {
      id: 'req_2',
      panelId: 'panel_1',
      title: 'Parallel Checkout',
      status: 'in_progress',
      dirPath: '/panels/core/2026-12-31-checkout',
      workspaceId: 'ws_req_2',
      projects: [
        {
          projectId: 'proj_web',
          nameSnapshot: 'web-app',
          repoPath: '/repos/web-app',
          mountedPath: '/repos/web-app',
        },
      ],
      worktreeMode: { enabled: false },
      planArtifacts: [],
      createdAt: 11,
      updatedAt: 11,
    },
    {
      id: 'req_done',
      panelId: 'panel_1',
      title: 'Legacy Done Req',
      status: 'completed',
      dirPath: '/panels/core/2026-12-01-done',
      workspaceId: 'ws_req_done',
      projects: [],
      worktreeMode: { enabled: false },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 2,
      completedAt: 2,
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
    s_coord: {
      sessionId: 's_coord',
      scope: 'requirement',
      panelId: 'panel_1',
      requirementId: 'req_1',
      role: 'coordinator',
      source: 'hub-ui',
      boundAt: 2,
    },
    s_blank: {
      sessionId: 's_blank',
      scope: 'requirement',
      panelId: 'panel_1',
      requirementId: 'req_1',
      role: 'project-focus',
      projectId: 'proj_web',
      source: 'hub-ui',
      boundAt: 3,
    },
    s_worker: {
      sessionId: 's_worker',
      scope: 'requirement',
      panelId: 'panel_1',
      requirementId: 'req_1',
      role: 'project-focus',
      projectId: 'proj_web',
      taskId: 'T-1',
      parentSessionId: 's_coord',
      source: 'task-dispatch',
      boundAt: 4,
    },
  }

  const runtime: Record<string, SessionRuntimeInfo> = {
    s_coord: {
      sessionId: 's_coord',
      title: 'Auth Coordinator',
      archived: false,
      pinned: false,
      active: true,
      blank: false,
      existsInHost: true,
    },
    s_blank: {
      sessionId: 's_blank',
      title: 'Empty Draft',
      archived: false,
      pinned: false,
      active: false,
      blank: true,
      existsInHost: true,
    },
    s_worker: {
      sessionId: 's_worker',
      title: 'Task T-1 Session',
      archived: false,
      pinned: false,
      active: false,
      blank: false,
      existsInHost: true,
    },
  }

  const tasksByReq = new Map<string, WorkTask[]>([
    [
      'req_1',
      [
        {
          id: 'T-1',
          requirementId: 'req_1',
          revision: 1,
          title: 'Build token issuer',
          status: 'in_progress',
          projectId: 'proj_web',
          blockedBy: [],
          writeScopes: ['src/auth'],
          acceptanceCriteria: [
            { text: 'Issue signed JWT', done: false },
            { text: 'Rotate signing keys', done: false },
          ],
          ownerSessionId: 's_worker',
          sessionIds: ['s_worker'],
          createdAt: 10,
          updatedAt: 10,
        },
        {
          id: 'T-2',
          requirementId: 'req_1',
          revision: 1,
          title: 'Wire middleware guard',
          status: 'pending',
          projectId: 'proj_web',
          blockedBy: ['T-1'],
          writeScopes: ['src/auth/middleware.ts'],
          acceptanceCriteria: [{ text: 'Reject missing bearer token', done: false }],
          sessionIds: [],
          createdAt: 11,
          updatedAt: 11,
        },
      ],
    ],
  ])

  let reqSeq = 3
  let taskSeq = 3

  const getRegistrySnapshot = (): RegistrySnapshot => ({
    version: HUB_SCHEMA_VERSION,
    panels,
    requirements,
    sessions,
    archiveBatches: [],
  })

  const services = {
    registry: {
      storeDir: '/tmp/store',
      getSnapshot: getRegistrySnapshot,
    },
    artifacts: {
      listArtifactsAndDiagrams: async (req: Requirement) => ({
        artifacts: [
          {
            name: 'spec.md',
            relativePath: 'spec.md',
            absolutePath: `${req.dirPath}/spec.md`,
            isDirectory: false,
          },
        ],
        diagrams: [
          {
            id: 'd1',
            relativePath: 'flow.mmd',
            absolutePath: `${req.dirPath}/flow.mmd`,
            title: 'Rollout Flow',
            kind: 'flowchart' as const,
            source: 'flowchart LR\nA-->B',
            registered: true,
          },
        ],
      }),
    },
    requirements: {
      createRequirement: async (input: {
        panelId: string
        title: string
        description?: string
        status?: Requirement['status']
        priority?: Requirement['priority']
        tags?: string[]
        projectIds?: string[]
        initialTasks?: Array<{ title: string; blockedBy?: string[] }>
      }) => {
        const panel = panels.find(p => p.id === input.panelId)
        if (panel === undefined) throw createHubError('not-found', `Panel "${input.panelId}" not found`)
        const status = input.status ?? 'shaping'
        if (!isValidInitialRequirementStatus(status)) {
          throw createHubError('bad-request', `Invalid initial requirement status "${status}"`)
        }
        const id = `req_${reqSeq++}`
        const req: Requirement = {
          id,
          panelId: panel.id,
          title: input.title,
          ...(input.description !== undefined ? { description: input.description } : {}),
          status,
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          dirPath: `${panel.panelRoot}/${id}`,
          workspaceId: `ws_${id}`,
          projects: (input.projectIds ?? []).map((pid) => {
            const p = panel.projects.find(item => item.id === pid)
            if (p === undefined) throw createHubError('not-found', `Project "${pid}" not found`)
            return {
              projectId: p.id,
              nameSnapshot: p.name,
              repoPath: p.path,
              mountedPath: p.path,
            }
          }),
          worktreeMode: { enabled: false },
          planArtifacts: [],
          createdAt: 100,
          updatedAt: 100,
        }
        requirements.push(req)
        const createdTasks: WorkTask[] = (input.initialTasks ?? []).map((t, idx) => ({
          id: `T-${idx + 1}`,
          requirementId: id,
          revision: 1,
          title: t.title,
          status: 'pending',
          blockedBy: t.blockedBy ?? [],
          writeScopes: [],
          acceptanceCriteria: [],
          sessionIds: [],
          createdAt: 100,
          updatedAt: 100,
        }))
        tasksByReq.set(id, createdTasks)
        return { requirement: req, tasks: computeTaskViews(createdTasks), warnings: [] }
      },
      updateRequirement: async (input: {
        requirementId: string
        title?: string
        description?: string | null
        status?: Requirement['status']
        priority?: Requirement['priority'] | null
        tags?: string[]
        addProjectIds?: string[]
        removeProjectIds?: string[]
        planArtifacts?: Requirement['planArtifacts']
      }) => {
        const req = requirements.find(r => r.id === input.requirementId)
        if (req === undefined) throw createHubError('not-found', `Requirement "${input.requirementId}" not found`)
        if (input.status !== undefined && input.status !== req.status && !canTransition(req.status, input.status)) {
          throw createHubError(
            'requirement-invalid-transition',
            `Cannot transition requirement "${req.id}" from "${req.status}" to "${input.status}"`,
            { from: req.status, to: input.status, allowed: [...allowedTargets(req.status)] },
          )
        }
        if (input.title !== undefined) req.title = input.title
        if (input.description === null) delete req.description
        else if (input.description !== undefined) req.description = input.description
        if (input.status !== undefined) req.status = input.status
        if (input.priority === null) delete req.priority
        else if (input.priority !== undefined) req.priority = input.priority
        if (input.tags !== undefined) req.tags = input.tags
        if (input.planArtifacts !== undefined) req.planArtifacts = input.planArtifacts
        if (input.addProjectIds !== undefined) {
          const panel = panels.find(p => p.id === req.panelId)!
          for (const pid of input.addProjectIds) {
            const p = panel.projects.find(item => item.id === pid)
            if (p !== undefined && !req.projects.some(rp => rp.projectId === pid)) {
              req.projects.push({ projectId: p.id, nameSnapshot: p.name, repoPath: p.path, mountedPath: p.path })
            }
          }
        }
        if (input.removeProjectIds !== undefined) {
          const removeSet = new Set(input.removeProjectIds)
          req.projects = req.projects.filter(rp => !removeSet.has(rp.projectId))
        }
        return { requirement: req, warnings: [] }
      },
      bindOrUnbindSession: async (input: {
        requirementId?: string
        sessionId: string
        action: 'bind' | 'unbind'
        projectId?: string | null
        taskId?: string | null
      }) => {
        if (input.action === 'unbind') {
          const existed = sessions[input.sessionId] !== undefined
          delete sessions[input.sessionId]
          return { action: 'unbind' as const, unbound: existed }
        }
        const existing = sessions[input.sessionId]
        if (existing !== undefined && existing.requirementId !== input.requirementId) {
          throw createHubError(
            'session-ownership-conflict',
            `Session "${input.sessionId}" already belongs to "${existing.requirementId}"`,
          )
        }
        const req = requirements.find(r => r.id === input.requirementId)
        if (req === undefined) throw createHubError('not-found', `Requirement "${input.requirementId}" not found`)
        const next: ManagedSessionRecord = existing !== undefined
          ? { ...existing }
          : {
              sessionId: input.sessionId,
              scope: 'requirement',
              panelId: req.panelId,
              requirementId: req.id,
              role: 'derived',
              source: 'manual-bind',
              boundAt: 200,
            }
        if (input.projectId === null) delete next.projectId
        else if (input.projectId !== undefined) next.projectId = input.projectId
        if (input.taskId === null) delete next.taskId
        else if (input.taskId !== undefined) next.taskId = input.taskId
        sessions[input.sessionId] = next
        return { action: 'bind' as const, record: next }
      },
    },
    tasks: {
      listTasks: async (input: { requirementId: string; projectId?: string; onlyReady?: boolean }) => {
        const raw = tasksByReq.get(input.requirementId) ?? []
        let views = computeTaskViews(raw)
        if (input.projectId !== undefined) views = views.filter(v => v.projectId === input.projectId)
        if (input.onlyReady === true) views = views.filter(v => v.ready)
        return {
          requirementId: input.requirementId,
          tasks: views,
          summary: computeTaskSummary(computeTaskViews(raw)),
        }
      },
      upsertTasks: async (
        input: {
          requirementId: string
          items: Array<{
            id?: string
            expectedRevision?: number
            title?: string
            status?: WorkTask['status']
            projectId?: string | null
            blockedBy?: string[]
            writeScopes?: string[]
            blockedReason?: string | null
          }>
        },
        options?: { requireExpectedRevision?: boolean },
      ) => {
        const previous = [...(tasksByReq.get(input.requirementId) ?? [])]
        const beforeReadyIds = new Set(computeTaskViews(previous).filter(v => v.ready).map(v => v.id))
        const current = [...previous]
        const changedIds: string[] = []
        for (const item of input.items) {
          const idx = item.id !== undefined ? current.findIndex(t => t.id === item.id) : -1
          if (idx >= 0) {
            const existing = current[idx]!
            if (options?.requireExpectedRevision === true && item.expectedRevision === undefined) {
              throw createHubError(
                'bad-request',
                `Task "${existing.id}" update requires expectedRevision; re-read with task_ready first`,
              )
            }
            if (item.expectedRevision !== undefined && item.expectedRevision !== existing.revision) {
              throw createHubError(
                'task-revision-conflict',
                `Task "${existing.id}" expected revision ${item.expectedRevision}, actual ${existing.revision}`,
              )
            }
            const updated: WorkTask = {
              ...existing,
              revision: existing.revision + 1,
              ...(item.title !== undefined ? { title: item.title } : {}),
              ...(item.status !== undefined ? { status: item.status } : {}),
              ...(item.blockedBy !== undefined ? { blockedBy: item.blockedBy } : {}),
              ...(item.writeScopes !== undefined ? { writeScopes: item.writeScopes } : {}),
              updatedAt: 300,
            }
            if (item.projectId === null) delete updated.projectId
            else if (item.projectId !== undefined) updated.projectId = item.projectId
            if (item.blockedReason === null) delete updated.blockedReason
            else if (item.blockedReason !== undefined) updated.blockedReason = item.blockedReason
            current[idx] = updated
            changedIds.push(updated.id)
          } else {
            const newId = item.id ?? `T-${taskSeq++}`
            current.push({
              id: newId,
              requirementId: input.requirementId,
              revision: 1,
              title: item.title ?? newId,
              status: item.status ?? 'pending',
              ...(typeof item.projectId === 'string' ? { projectId: item.projectId } : {}),
              blockedBy: item.blockedBy ?? [],
              writeScopes: item.writeScopes ?? [],
              ...(typeof item.blockedReason === 'string' ? { blockedReason: item.blockedReason } : {}),
              acceptanceCriteria: [],
              sessionIds: [],
              createdAt: 300,
              updatedAt: 300,
            })
            changedIds.push(newId)
          }
        }
        const dagCheck = validateTaskDag(current, { previous })
        if (!dagCheck.ok) {
          if (dagCheck.reason === 'cycle' || dagCheck.reason === 'self-loop') {
            throw createHubError('task-cycle-detected', dagCheck.message)
          }
          throw createHubError('bad-request', dagCheck.message)
        }
        tasksByReq.set(input.requirementId, current)
        const views = computeTaskViews(current)
        const changedSet = new Set(changedIds)
        return {
          tasks: views,
          changedTasks: views.filter(v => changedSet.has(v.id)),
          newlyReadyTasks: views.filter(v => v.ready && !beforeReadyIds.has(v.id)),
          summary: computeTaskSummary(views),
          warnings: [],
        }
      },
      getReadySummary: async (
        requirementId: string,
        projectId?: string,
        options?: { includeAll?: boolean },
      ) => {
        const raw = tasksByReq.get(requirementId) ?? []
        const allViews = computeTaskViews(raw)
        const filtered = projectId === undefined ? allViews : allViews.filter(v => v.projectId === projectId)
        return {
          readyTasks: filtered.filter(v => v.ready),
          inProgressTasks: filtered.filter(v => v.status === 'in_progress'),
          blockedTasks: filtered.filter(
            v =>
              (v.blockedReason !== undefined && v.blockedReason.trim() !== '')
              || (v.status === 'pending' && !v.ready),
          ),
          ...(options?.includeAll === true ? { allTasks: filtered } : {}),
          summary: computeTaskSummary(filtered),
        }
      },
      claimTask: async (input: {
        requirementId: string
        taskId: string
        sessionId: string
        expectedRevision?: number
        reassign?: boolean
      }) => {
        const current = [...(tasksByReq.get(input.requirementId) ?? [])]
        const idx = current.findIndex(t => t.id === input.taskId)
        if (idx < 0) throw createHubError('not-found', `Task "${input.taskId}" not found`)
        const target = current[idx]!
        if (input.expectedRevision !== undefined && input.expectedRevision !== target.revision) {
          throw createHubError('task-revision-conflict', `Task "${target.id}" revision mismatch`)
        }
        if (
          target.ownerSessionId !== undefined
          && target.ownerSessionId !== input.sessionId
          && input.reassign !== true
        ) {
          throw createHubError(
            'task-already-claimed',
            `Task "${target.id}" is already claimed by session "${target.ownerSessionId}"`,
          )
        }
        const viewsBefore = computeTaskViews(current)
        const viewBefore = viewsBefore[idx]!
        if (target.status === 'pending' && !viewBefore.ready) {
          throw createHubError('task-not-ready', `Task "${target.id}" is not ready`)
        }
        const nextSessions = target.sessionIds.includes(input.sessionId)
          ? target.sessionIds
          : [...target.sessionIds, input.sessionId]
        current[idx] = {
          ...target,
          revision: target.revision + 1,
          status: 'in_progress',
          ownerSessionId: input.sessionId,
          sessionIds: nextSessions,
          updatedAt: 350,
        }
        tasksByReq.set(input.requirementId, current)
        const viewsAfter = computeTaskViews(current)
        return {
          task: viewsAfter[idx]!,
          summary: computeTaskSummary(viewsAfter),
        }
      },
      dispatchTasks: async (
        input: {
          requirementId: string
          taskIds: string[]
          autoPrompt: boolean
          reassign?: boolean
        },
        options?: { callerSessionId?: string },
      ) => {
        const current = [...(tasksByReq.get(input.requirementId) ?? [])]
        const views = computeTaskViews(current)
        const dispatched: Array<{
          taskId: string
          sessionId: string
          workspaceId: string
          prompted: boolean
          record: ManagedSessionRecord
        }> = []
        const failed: Array<{ taskId: string; code: string; message: string }> = []
        for (const taskId of input.taskIds) {
          const idx = current.findIndex(t => t.id === taskId)
          if (idx < 0) {
            failed.push({ taskId, code: 'not-found', message: `Task "${taskId}" not found` })
            continue
          }
          const view = views[idx]!
          if (!view.ready) {
            failed.push({ taskId, code: 'task-not-ready', message: `Task "${taskId}" is not ready` })
            continue
          }
          const sid = `sess_disp_${taskId}`
          current[idx] = {
            ...current[idx]!,
            revision: current[idx]!.revision + 1,
            status: 'in_progress',
            ownerSessionId: sid,
            sessionIds: [...current[idx]!.sessionIds, sid],
            ...(options?.callerSessionId !== undefined && input.autoPrompt
              ? {
                  dispatch: {
                    batchId: 'batch_test',
                    bySessionId: options.callerSessionId,
                    dispatchedAt: 360,
                  },
                }
              : {}),
            updatedAt: 360,
          }
          dispatched.push({
            taskId,
            sessionId: sid,
            workspaceId: 'ws_req_1',
            prompted: input.autoPrompt,
            record: {
              sessionId: sid,
              scope: 'requirement',
              panelId: 'panel_1',
              requirementId: input.requirementId,
              role: 'project-focus',
              taskId,
              ...(options?.callerSessionId !== undefined && input.autoPrompt
                ? { dispatchedBySessionId: options.callerSessionId }
                : {}),
              source: 'task-dispatch',
              boundAt: 360,
            },
          })
        }
        tasksByReq.set(input.requirementId, current)
        return { dispatched, failed, warnings: [] }
      },
      handoffTask: async (
        input: {
          requirementId: string
          taskId: string
          expectedRevision?: number
          status: 'done' | 'blocked'
          summary: string
          verification?: string
          artifacts?: string[]
          completedCriteriaIndices?: number[]
        },
        options?: { callerSessionId?: string; requireRevisionForNonOwner?: boolean },
      ) => {
        const current = [...(tasksByReq.get(input.requirementId) ?? [])]
        const beforeReadyIds = new Set(computeTaskViews(current).filter(v => v.ready).map(v => v.id))
        const idx = current.findIndex(t => t.id === input.taskId)
        if (idx < 0) throw createHubError('not-found', `Task "${input.taskId}" not found`)
        const target = current[idx]!
        const isOwner = options?.callerSessionId !== undefined && target.ownerSessionId === options.callerSessionId
        if (options?.requireRevisionForNonOwner === true && !isOwner && input.expectedRevision === undefined) {
          throw createHubError(
            'bad-request',
            `Non-owner handoff for task "${target.id}" requires expectedRevision`,
          )
        }
        if (input.expectedRevision !== undefined && input.expectedRevision !== target.revision) {
          throw createHubError(
            'task-revision-conflict',
            `Task "${target.id}" revision mismatch`,
          )
        }
        const criteria = target.acceptanceCriteria.map((c, cIdx) =>
          input.completedCriteriaIndices?.includes(cIdx) ? { ...c, done: true } : c,
        )
        const nextSessionIds = options?.callerSessionId !== undefined
          && !target.sessionIds.includes(options.callerSessionId)
          ? [...target.sessionIds, options.callerSessionId]
          : target.sessionIds

        const nextTask: WorkTask = {
          ...target,
          revision: target.revision + 1,
          status: input.status === 'done' ? 'done' : 'in_progress',
          acceptanceCriteria: criteria,
          sessionIds: nextSessionIds,
          handoff: {
            summary: input.summary,
            ...(input.verification !== undefined ? { verification: input.verification } : {}),
            ...(input.artifacts !== undefined ? { artifacts: input.artifacts } : {}),
            updatedAt: 400,
          },
          updatedAt: 400,
        }
        if (input.status === 'done') {
          delete nextTask.blockedReason
        } else {
          nextTask.blockedReason = input.summary
        }
        current[idx] = nextTask
        tasksByReq.set(input.requirementId, current)
        const afterViews = computeTaskViews(current)
        const updatedView = afterViews.find(v => v.id === input.taskId)!
        const newlyReadyTasks = afterViews.filter(v => v.ready && !beforeReadyIds.has(v.id))
        return {
          task: updatedView,
          newlyReadyTasks,
          summary: computeTaskSummary(afterViews),
        }
      },
    },
    getState: async (): Promise<HubStateSnapshot> => {
      const taskSummaries: HubStateSnapshot['taskSummaries'] = {}
      for (const req of requirements) {
        taskSummaries[req.id] = computeTaskSummary(computeTaskViews(tasksByReq.get(req.id) ?? []))
      }
      return {
        version: HUB_SCHEMA_VERSION,
        rev: 1,
        panels,
        requirements,
        taskSummaries,
        sessions,
        archiveBatches: [],
        sessionRuntime: runtime,
        unboundSessions: [],
        repoCollisions: computeRepoCollisions(requirements),
        capabilities: {
          gitWorktreeAvailable: true,
          windowsSandboxRestricted: false,
          promptDispatchAvailable: true,
          workspaceChangesAvailable: true,
          commandsAvailable: true,
        },
      }
    },
  } as unknown as HubRuntimeServices

  return {
    services,
    state: { panels, requirements, sessions, runtime, tasksByReq },
  }
}

describe('V2 agent-tools: 9 host-independent tools', () => {
  it('registers all 9 independent tools with valid DSH JSON Schema nodes and disposes cleanly', () => {
    const { services } = createInMemoryRuntime()
    const registeredNames: string[] = []
    const disposedNames: string[] = []

    const toolsRegistry: DshToolsRegistryLike = {
      register(tool) {
        expect(tool.host).toBe('independent')
        expect(() => assertObjectJsonSchema(tool.parameters)).not.toThrow()
        expect(() => assertSupportedJsonSchema(tool.output.schema)).not.toThrow()
        registeredNames.push(tool.name)
        return () => {
          disposedNames.push(tool.name)
        }
      },
    }

    const fakeCtx = {
      get: (key: string) => (key === 'tools' ? toolsRegistry : undefined),
      effect: (fn: () => (() => void) | void) => {
        const clean = fn()
        return () => {
          clean?.()
        }
      },
      inject: (deps: readonly string[], cb: (scope: DshHostContextLike) => void) => {
        if (deps.includes('tools')) cb(fakeCtx)
      },
    } as unknown as DshHostContextLike

    const dispose = registerAgentTools(fakeCtx, services)
    expect(registeredNames).toEqual([
      'panel_overview',
      'requirement_create',
      'requirement_update',
      'requirement_session_bind',
      'task_upsert',
      'task_ready',
      'task_dispatch',
      'task_claim',
      'task_handoff',
    ])

    dispose()
    expect(disposedNames).toHaveLength(9)
  })

  it('panel_overview returns compact selectedRequirement (counts + ready/inProgress + artifactCount), repoCollisions, and filters blank sessions (S-6)', async () => {
    const { services } = createInMemoryRuntime()
    const tools = new Map(createAgentTools(services).map(t => [t.name, t]))

    const overview = await tools.get('panel_overview')!.execute(
      {},
      { agent: { session: { id: 's_coord' } } } as never,
    ) as {
      requirements: Array<{ id: string; visibleSessionCount: number }>
      repoCollisions: Array<{ repoPath: string; requirementIds: string[] }>
      selectedRequirement: {
        id: string
        sessionTree: Array<{ sessionId: string; children: Array<{ sessionId: string }> }>
        taskSummary: { total: number; inProgress: number }
        readyTasks: Array<{ id: string }>
        inProgressTasks: Array<{ id: string }>
        artifactCount: number
        tasks?: unknown
        artifacts?: unknown
      }
    }

    // Excludes completed req_done by default.
    expect(overview.requirements.map(r => r.id)).toEqual(['req_1', 'req_2'])
    expect(overview.requirements[0]?.visibleSessionCount).toBe(2) // s_coord + s_worker (s_blank filtered)
    expect(overview.repoCollisions).toHaveLength(1)
    expect(overview.repoCollisions[0]?.requirementIds).toEqual(['req_1', 'req_2'])

    // Session tree excludes s_blank and nests s_worker under s_coord.
    expect(overview.selectedRequirement.sessionTree).toHaveLength(1)
    expect(overview.selectedRequirement.sessionTree[0]?.sessionId).toBe('s_coord')
    expect(overview.selectedRequirement.sessionTree[0]?.children.map(c => c.sessionId)).toEqual(['s_worker'])
    expect(overview.selectedRequirement.taskSummary.total).toBe(2)
    expect(overview.selectedRequirement.inProgressTasks.map(t => t.id)).toEqual(['T-1'])
    expect(overview.selectedRequirement.readyTasks).toEqual([])
    expect(overview.selectedRequirement.artifactCount).toBe(1)
    expect(overview.selectedRequirement.tasks).toBeUndefined()
    expect(overview.selectedRequirement.artifacts).toBeUndefined()

    // includeCompleted: true includes req_done.
    const withDone = await tools.get('panel_overview')!.execute(
      { includeCompleted: true },
      { agent: { session: { id: 's_disc' } } } as never,
    ) as { requirements: Array<{ id: string }> }
    expect(withDone.requirements.map(r => r.id)).toContain('req_done')
  })

  it('requirement_create allows omitting projectIds, defaults status to shaping, and requirement_update enforces stage transitions & nullable clears (S-3)', async () => {
    const { services, state } = createInMemoryRuntime()
    const tools = new Map(createAgentTools(services).map(t => [t.name, t]))

    // Omitting projectIds succeeds cleanly.
    const noProjects = await tools.get('requirement_create')!.execute(
      { title: 'Quick Exploration' },
      { agent: { session: { id: 's_disc' } } } as never,
    ) as { requirementId: string; status: string; mountedProjects: unknown[] }
    expect(noProjects.status).toBe('shaping')
    expect(noProjects.mountedProjects).toEqual([])

    const created = await tools.get('requirement_create')!.execute(
      {
        title: 'Notification Digest',
        priority: 'medium',
        tags: ['email', 'v2'],
        projectIds: ['proj_api'],
        initialTasks: [{ title: 'Design digest template' }],
      },
      { agent: { session: { id: 's_disc' } } } as never,
    ) as { requirementId: string; status: string; tasks: Array<{ id: string; ready: boolean }> }

    expect(created.status).toBe('shaping')
    expect(created.tasks).toHaveLength(1)
    expect(created.tasks[0]?.ready).toBe(true)

    // Illegal jump shaping -> completed throws requirement-invalid-transition with allowed list.
    await expect(
      tools.get('requirement_update')!.execute(
        { requirementId: created.requirementId, status: 'completed' },
        { agent: { session: { id: 's_disc' } } } as never,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof HubDomainError
      && err.code === 'requirement-invalid-transition'
      && Array.isArray(err.details?.allowed),
    )

    // requirement_update clears description & priority via explicit null and adds proj_api.
    const updated = await tools.get('requirement_update')!.execute(
      {
        status: 'in_review',
        description: null,
        priority: null,
        addProjectIds: ['proj_api'],
        planArtifacts: [{ relativePath: 'plan.mmd', kind: 'flowchart', title: 'Plan' }],
      },
      { agent: { session: { id: 's_coord' } } } as never,
    ) as { requirement: { status: string; description?: string; priority?: string; projects: unknown[] } }

    expect(updated.requirement.status).toBe('in_review')
    expect(updated.requirement.description).toBeUndefined()
    expect(updated.requirement.priority).toBeUndefined()
    expect(updated.requirement.projects).toHaveLength(2)
    expect('description' in state.requirements[0]!).toBe(false)
    expect('priority' in state.requirements[0]!).toBe(false)
  })

  it('requirement_session_bind clears projectId and taskId via null and surfaces ownership conflicts', async () => {
    const { services, state } = createInMemoryRuntime()
    const tools = new Map(createAgentTools(services).map(t => [t.name, t]))

    // Clear both projectId and taskId on s_worker via explicit null.
    const cleared = await tools.get('requirement_session_bind')!.execute(
      {
        sessionId: 's_worker',
        action: 'bind',
        projectId: null,
        taskId: null,
      },
      { agent: { session: { id: 's_coord' } } } as never,
    ) as { record?: ManagedSessionRecord }

    expect(cleared.record).toBeDefined()
    expect('projectId' in state.sessions['s_worker']!).toBe(false)
    expect('taskId' in state.sessions['s_worker']!).toBe(false)

    // Conflicting bind to req_2 fails with structured session-ownership-conflict error.
    await expect(
      tools.get('requirement_session_bind')!.execute(
        {
          sessionId: 's_worker',
          action: 'bind',
          requirementId: 'req_2',
        },
        {} as never,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof HubDomainError
      && err.code === 'session-ownership-conflict'
      && err.message.includes('session-ownership-conflict'),
    )
  })

  it('task_upsert, task_ready, task_claim, task_dispatch, and task_handoff enforce CAS/DAG/ownership rules (S-4 + S-6)', async () => {
    const { services } = createInMemoryRuntime()
    const tools = new Map(createAgentTools(services).map(t => [t.name, t]))

    // 1. Upsert returns only changed tasks + newlyReadyTasks and surfaces writeScopeWarnings.
    const upserted = await tools.get('task_upsert')!.execute(
      {
        items: [
          {
            title: 'Add audit logging in auth',
            projectId: 'proj_web',
            writeScopes: ['src/auth/audit.ts'],
          },
        ],
      },
      { agent: { session: { id: 's_coord' } } } as never,
    ) as {
      tasks: Array<{ id: string; ready: boolean }>
      newlyReadyTasks: Array<{ id: string }>
      writeScopeWarnings: Array<{ taskId: string }>
    }

    expect(upserted.tasks.map(t => t.id)).toEqual(['T-3'])
    expect(upserted.tasks[0]?.ready).toBe(true)
    expect(upserted.newlyReadyTasks.map(t => t.id)).toEqual(['T-3'])
    expect(upserted.writeScopeWarnings.some(w => w.taskId === 'T-3')).toBe(true)

    // 2. Updating existing task without expectedRevision fails with 400 bad-request.
    await expect(
      tools.get('task_upsert')!.execute(
        {
          items: [{ id: 'T-1', title: 'Missing revision' }],
        },
        { agent: { session: { id: 's_coord' } } } as never,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof HubDomainError
      && err.code === 'bad-request'
      && err.message.includes('task_ready'),
    )

    // 3. CAS revision conflict gives actionable guidance pointing to task_ready.
    await expect(
      tools.get('task_upsert')!.execute(
        {
          items: [{ id: 'T-1', expectedRevision: 99, title: 'Stale write' }],
        },
        { agent: { session: { id: 's_coord' } } } as never,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof HubDomainError
      && err.code === 'task-revision-conflict'
      && err.message.includes('task_ready'),
    )

    // 4. Cycle dependency fails with task-cycle-detected.
    await expect(
      tools.get('task_upsert')!.execute(
        {
          items: [{ id: 'T-1', expectedRevision: 1, blockedBy: ['T-2'] }],
        },
        { agent: { session: { id: 's_coord' } } } as never,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof HubDomainError && err.code === 'task-cycle-detected',
    )

    // 5. task_ready reports T-3 as ready, T-1 as in_progress, T-2 as blocked; includeAll returns allTasks.
    const readyBefore = await tools.get('task_ready')!.execute(
      { includeAll: true },
      { agent: { session: { id: 's_coord' } } } as never,
    ) as {
      readyTasks: Array<{ id: string }>
      inProgressTasks: Array<{ id: string }>
      blockedTasks: Array<{ id: string }>
      allTasks: Array<{ id: string }>
      writeScopeWarnings: unknown[]
    }
    expect(readyBefore.readyTasks.map(t => t.id)).toEqual(['T-3'])
    expect(readyBefore.inProgressTasks.map(t => t.id)).toEqual(['T-1'])
    expect(readyBefore.blockedTasks.map(t => t.id)).toEqual(['T-2'])
    expect(readyBefore.allTasks.map(t => t.id)).toEqual(['T-1', 'T-2', 'T-3'])
    expect(readyBefore.writeScopeWarnings.length).toBeGreaterThan(0)

    // 6. task_claim claims T-3 for s_blank; another session trying to claim T-3 without reassign fails with task-already-claimed.
    const claimed = await tools.get('task_claim')!.execute(
      { taskId: 'T-3' },
      { agent: { session: { id: 's_blank' } } } as never,
    ) as { task: { id: string; status: string; ownerSessionId?: string } }
    expect(claimed.task.status).toBe('in_progress')
    expect(claimed.task.ownerSessionId).toBe('s_blank')

    await expect(
      tools.get('task_claim')!.execute(
        { taskId: 'T-3' },
        { agent: { session: { id: 's_worker' } } } as never,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof HubDomainError && err.code === 'task-already-claimed',
    )

    // 7. Non-owner handoff without expectedRevision fails with bad-request.
    await expect(
      tools.get('task_handoff')!.execute(
        { taskId: 'T-1', status: 'blocked', summary: 'Blocked by API quota' },
        { agent: { session: { id: 's_coord' } } } as never,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof HubDomainError && err.code === 'bad-request',
    )

    // 8. Owner handoff with status='blocked' keeps task in_progress and sets blockedReason.
    const blockedHandoff = await tools.get('task_handoff')!.execute(
      { status: 'blocked', summary: 'Need KMS key' },
      { agent: { session: { id: 's_worker' } } } as never,
    ) as { task: { id: string; status: string; blockedReason?: string } }
    expect(blockedHandoff.task.status).toBe('in_progress')
    expect(blockedHandoff.task.blockedReason).toBe('Need KMS key')

    // 9. task_handoff called from s_worker WITHOUT explicit requirementId or taskId -> marks done, clears blockedReason, & unlocks T-2!
    const handoff = await tools.get('task_handoff')!.execute(
      {
        status: 'done',
        summary: 'Implemented JWT issuer and key rotation',
        verification: 'vitest passed (12/12)',
        artifacts: ['src/auth/issuer.ts'],
        completedCriteriaIndices: [0, 1],
      },
      { agent: { session: { id: 's_worker' } } } as never,
    ) as {
      task: { id: string; status: string; blockedReason?: string; acceptanceCriteria: Array<{ done: boolean }> }
      newlyReadyTasks: Array<{ id: string }>
    }

    expect(handoff.task.id).toBe('T-1')
    expect(handoff.task.status).toBe('done')
    expect(handoff.task.blockedReason).toBeUndefined()
    expect(handoff.task.acceptanceCriteria.every(c => c.done)).toBe(true)
    expect(handoff.newlyReadyTasks.map(t => t.id)).toEqual(['T-2'])

    // 10. task_dispatch dispatches ready T-2 and reports non-ready T-1 in failed.
    const dispatched = await tools.get('task_dispatch')!.execute(
      { taskIds: ['T-2', 'T-1'] },
      { agent: { session: { id: 's_coord' } } } as never,
    ) as {
      dispatched: Array<{ taskId: string; prompted: boolean }>
      failed: Array<{ taskId: string; code: string }>
    }
    expect(dispatched.dispatched.map(d => d.taskId)).toEqual(['T-2'])
    expect(dispatched.dispatched[0]?.prompted).toBe(true)
    expect(dispatched.failed).toEqual([
      expect.objectContaining({ taskId: 'T-1', code: 'task-not-ready' }),
    ])
  })

  it('passes callerSessionId from task_dispatch to TaskService.dispatchTasks and surfaces parentNotification from task_handoff', async () => {
    const { services, state } = createInMemoryRuntime()
    const capturedOptions: Array<{ callerSessionId?: string } | undefined> = []
    const origDispatch = services.tasks.dispatchTasks
    services.tasks.dispatchTasks = async (input, options) => {
      capturedOptions.push(options)
      return origDispatch(input, options)
    }
    const origHandoff = services.tasks.handoffTask
    services.tasks.handoffTask = async (input, options) => {
      const res = await origHandoff(input, options)
      return {
        ...res,
        parentNotification: { sessionId: 's_coord', status: 'sent' as const },
      }
    }

    const tools = new Map(createAgentTools(services).map(t => [t.name, t]))

    // Mark T-1 done first so T-2 becomes ready.
    const handoffRes = await tools.get('task_handoff')!.execute(
      { status: 'done', summary: 'Finished T-1' },
      { agent: { session: { id: 's_worker' } } } as never,
    ) as { parentNotification?: { sessionId: string; status: string } }
    expect(handoffRes.parentNotification).toEqual({ sessionId: 's_coord', status: 'sent' })

    // Dispatch from s_coord forwards callerSessionId.
    await tools.get('task_dispatch')!.execute(
      { taskIds: ['T-2'] },
      { agent: { session: { id: 's_coord' } } } as never,
    )
    expect(capturedOptions).toEqual([{ callerSessionId: 's_coord' }])
    expect(state.tasksByReq.get('req_1')?.find(t => t.id === 'T-2')?.dispatch).toEqual({
      batchId: 'batch_test',
      bySessionId: 's_coord',
      dispatchedAt: 360,
    })

    // Dispatch without calling session omits callerSessionId.
    await tools.get('task_dispatch')!.execute(
      { requirementId: 'req_1', taskIds: ['T-2'] },
      {} as never,
    )
    expect(capturedOptions[1]).toBeUndefined()
  })
})
