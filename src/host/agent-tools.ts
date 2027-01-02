import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {
  DshHostContextLike,
  DshToolsRegistryLike,
  HubRuntimeServices,
} from './contracts.ts'
import { createHubError, HubDomainError, isHubDomainError } from './errors.ts'
import {
  buildSessionTree,
  isVisibleSession,
  normalizeManagedSessionRole,
  type SessionTreeNode,
} from '../shared/session-tree.ts'
import { INITIAL_REQUIREMENT_STATUSES } from '../shared/workflow.ts'
import type {
  CreateWorkTaskInput,
  HubErrorCode,
  PriorityLevel,
  RequirementPlanRef,
  RequirementStatus,
  RequirementTaskSummary,
  UpsertWorkTaskItem,
  WorkTaskView,
} from '../shared/types.ts'

export interface ToolExecLike {
  readonly signal?: AbortSignal
  readonly callId?: string
  readonly agent?: {
    readonly id?: string
    readonly session?: {
      readonly id?: string
      readonly header?: { readonly cwd?: string }
    }
  }
}

interface InferredSessionContext {
  callerSessionId?: string
  panelId?: string
  requirementId?: string
  taskId?: string
}

const ZERO_TASK_SUMMARY: RequirementTaskSummary = {
  total: 0,
  pending: 0,
  ready: 0,
  inProgress: 0,
  done: 0,
  blocked: 0,
  canceled: 0,
}

const ERROR_ACTION_HINTS: Readonly<Partial<Record<HubErrorCode, string>>> = {
  'task-revision-conflict':
    'Task revision conflict: call `task_ready` first to read the latest `revision` before retrying.',
  'task-cycle-detected':
    'Task dependency cycle detected: remove the circular `blockedBy` reference and retry.',
  'task-not-ready':
    'Task is not ready to start: call `task_ready` to inspect unresolved blockers or blockedReason.',
  'task-already-claimed':
    'Task is already claimed by another session: pass `reassign: true` if you intentionally want to reassign it.',
  'requirement-invalid-transition':
    'Invalid requirement stage transition: move to one of the allowed target stages listed in the error.',
  'requirement-dir-unavailable':
    'Requirement directory or tasks file is currently unavailable; retry after directory access is restored.',
  'session-ownership-conflict':
    'Session is already bound to another requirement or panel discussion: unbind it first before rebinding.',
  'worktree-branch-conflict':
    'Branch is already checked out in the main repository or another worktree: choose a different `branchName`.',
  'worktree-service-unavailable':
    '`@laoyuehanni/dsh-git-worktree` (apiVersion: 1) is unavailable: omit `enableWorktree` or enable the worktree plugin.',
  'prompt-dispatch-unavailable':
    'Host does not expose `sessionController.prompt` for automated prompt dispatch.',
  'not-found':
    'Target entity was not found: call `panel_overview` to inspect current panel, requirement, project, and task IDs.',
}

function getCallingSessionId(exec: unknown): string | undefined {
  const e = exec as ToolExecLike | undefined
  return e?.agent?.session?.id ?? e?.agent?.id
}

function wrapToolError(error: unknown): never {
  if (isHubDomainError(error)) {
    const hint = ERROR_ACTION_HINTS[error.code]
    const formattedMessage = hint !== undefined && !error.message.includes(hint)
      ? `[${error.code}] ${error.message}. ${hint}`
      : `[${error.code}] ${error.message}`
    const mergedDetails: Record<string, unknown> = {
      ...(error.details ?? {}),
      ...(hint !== undefined ? { hint } : {}),
    }
    throw new HubDomainError(
      error.code,
      error.httpStatus,
      formattedMessage,
      Object.keys(mergedDetails).length > 0 ? mergedDetails : undefined,
    )
  }
  throw error
}

async function runToolAction<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error: unknown) {
    wrapToolError(error)
  }
}

function serializeSessionTree(nodes: readonly SessionTreeNode[]): Array<Record<string, unknown>> {
  return nodes.map(node => ({
    sessionId: node.record.sessionId,
    role: normalizeManagedSessionRole(node.record),
    source: node.record.source,
    ...(node.record.projectId !== undefined ? { projectId: node.record.projectId } : {}),
    ...(node.record.taskId !== undefined ? { taskId: node.record.taskId } : {}),
    ...(node.record.parentSessionId !== undefined ? { parentSessionId: node.record.parentSessionId } : {}),
    ...(node.record.workspaceId !== undefined ? { workspaceId: node.record.workspaceId } : {}),
    ...(node.runtime !== undefined
      ? {
          title: node.runtime.title,
          archived: node.runtime.archived,
          active: node.runtime.active,
        }
      : {}),
    children: serializeSessionTree(node.children),
  }))
}

function formatCompactTaskForOverview(task: WorkTaskView): Record<string, unknown> {
  return {
    id: task.id,
    revision: task.revision,
    title: task.title,
    status: task.status,
    ...(task.priority !== undefined ? { priority: task.priority } : {}),
    ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
    ready: task.ready,
    ...(task.ownerSessionId !== undefined ? { ownerSessionId: task.ownerSessionId } : {}),
    ...(task.blockedReason !== undefined ? { blockedReason: task.blockedReason } : {}),
    ...(task.writeScopeWarnings.length > 0 ? { writeScopeWarnings: task.writeScopeWarnings } : {}),
  }
}

function collectTaskWriteScopeWarnings(
  tasks: readonly WorkTaskView[],
): Array<{ taskId: string; title: string; conflictsWith: Array<{ taskId: string; title: string; scope: string }> }> {
  const out: Array<{
    taskId: string
    title: string
    conflictsWith: Array<{ taskId: string; title: string; scope: string }>
  }> = []
  const seen = new Set<string>()
  for (const task of tasks) {
    if (seen.has(task.id) || task.writeScopeWarnings.length === 0) continue
    seen.add(task.id)
    out.push({
      taskId: task.id,
      title: task.title,
      conflictsWith: task.writeScopeWarnings,
    })
  }
  return out
}

const REQUIREMENT_STATUS_ENUM = [
  'triage',
  'shaping',
  'in_progress',
  'in_review',
  'completed',
  'canceled',
] as const

const PRIORITY_LEVEL_ENUM = ['urgent', 'high', 'medium', 'low'] as const

const WORK_TASK_STATUS_ENUM = [
  'pending',
  'in_progress',
  'done',
  'canceled',
] as const

/**
 * Create the 9 host-independent Workspace Hub V2 Agent tools backed by `HubRuntimeServices`.
 * All tools infer default `panelId` / `requirementId` / `taskId` from `exec.agent?.session?.id`.
 */
export function createAgentTools(services: HubRuntimeServices): ToolDefinition[] {
  const inferContext = (exec: unknown): InferredSessionContext => {
    const callerSessionId = getCallingSessionId(exec)
    if (callerSessionId === undefined) return {}
    const record = services.registry.getSnapshot().sessions[callerSessionId]
    if (record === undefined) {
      return { callerSessionId }
    }
    return {
      callerSessionId,
      panelId: record.panelId,
      ...(record.scope === 'requirement' && record.requirementId !== undefined
        ? { requirementId: record.requirementId }
        : {}),
      ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
    }
  }

  // 1. panel_overview (read-only)
  const panelOverviewTool: ToolDefinition = {
    name: 'panel_overview',
    host: 'independent',
    description:
      'Inspect Workspace Hub panels, projects, active requirements, task counts, repo collisions, and a compact view of the selected requirement (session tree, task counts, ready/in-progress tasks, plan artifacts). For the full task list, call `task_ready({ includeAll: true })`. Automatically infers panelId/requirementId from the calling session when omitted.',
    parameters: {
      type: 'object',
      properties: {
        panelId: {
          type: 'string',
          description: 'Optional product panel ID. Defaults to the calling session\'s panel when bound.',
        },
        requirementId: {
          type: 'string',
          description: 'Optional requirement ID for detailed inspection. Defaults to the calling session\'s requirement when bound.',
        },
        includeCompleted: {
          type: 'boolean',
          description: 'Include `completed` and `canceled` requirements in the listing. Defaults to false.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(rawArgs, exec) {
      return runToolAction(async () => {
        const args = (rawArgs ?? {}) as {
          panelId?: string
          requirementId?: string
          includeCompleted?: boolean
        }
        const inferred = inferContext(exec)
        const snap = await services.getState()

        if (args.requirementId !== undefined && !snap.requirements.some(r => r.id === args.requirementId)) {
          throw createHubError('not-found', `Requirement "${args.requirementId}" not found`, {
            requirementId: args.requirementId,
          })
        }
        if (args.panelId !== undefined && !snap.panels.some(p => p.id === args.panelId)) {
          throw createHubError('not-found', `Panel "${args.panelId}" not found`, {
            panelId: args.panelId,
          })
        }

        const effectiveReqId = args.requirementId ?? inferred.requirementId
        const selectedReq = effectiveReqId !== undefined
          ? snap.requirements.find(r => r.id === effectiveReqId)
          : undefined
        const effectivePanelId = args.panelId ?? selectedReq?.panelId ?? inferred.panelId

        const panels = snap.panels.map(p => ({
          id: p.id,
          name: p.name,
          panelRoot: p.panelRoot,
          projectCount: p.projects.length,
          wipLimit: p.wipLimit,
          hasNamingRule: p.namingRule.trim() !== '',
          ...(p.discussionWorkspaceId !== undefined ? { discussionWorkspaceId: p.discussionWorkspaceId } : {}),
        }))

        const focusedPanel = effectivePanelId !== undefined
          ? snap.panels.find(p => p.id === effectivePanelId)
          : undefined

        const panelRequirementIds = new Set(
          snap.requirements
            .filter(r => effectivePanelId === undefined || r.panelId === effectivePanelId)
            .map(r => r.id),
        )

        const relevantRepoCollisions = effectivePanelId === undefined
          ? snap.repoCollisions
          : snap.repoCollisions.filter(col => col.requirementIds.some(id => panelRequirementIds.has(id)))

        const filteredRequirements = snap.requirements
          .filter(r => effectivePanelId === undefined || r.panelId === effectivePanelId)
          .filter(r => (args.includeCompleted === true ? true : r.status !== 'completed' && r.status !== 'canceled'))
          .map((r) => {
            const visibleSessionCount = Object.values(snap.sessions).filter(
              s => s.scope === 'requirement'
                && s.requirementId === r.id
                && isVisibleSession(s.sessionId, snap.sessionRuntime),
            ).length
            return {
              id: r.id,
              panelId: r.panelId,
              title: r.title,
              status: r.status,
              ...(r.priority !== undefined ? { priority: r.priority } : {}),
              ...(r.tags !== undefined && r.tags.length > 0 ? { tags: r.tags } : {}),
              dirPath: r.dirPath,
              workspaceId: r.workspaceId,
              projectCount: r.projects.length,
              worktreeEnabled: r.worktreeMode.enabled,
              ...(r.worktreeMode.defaultBranch !== undefined ? { worktreeBranch: r.worktreeMode.defaultBranch } : {}),
              taskSummary: snap.taskSummaries[r.id] ?? ZERO_TASK_SUMMARY,
              visibleSessionCount,
            }
          })

        let selectedRequirement: Record<string, unknown> | undefined
        if (selectedReq !== undefined) {
          const reqSessions = Object.values(snap.sessions).filter(
            s => s.scope === 'requirement' && s.requirementId === selectedReq.id,
          )
          const sessionTree = buildSessionTree(reqSessions, {
            runtimeMap: snap.sessionRuntime,
            includeBlank: false,
          })
          const [readySummary, artifactListing] = await Promise.all([
            services.tasks.getReadySummary(selectedReq.id),
            services.artifacts.listArtifactsAndDiagrams(selectedReq),
          ])
          const reqCollisions = snap.repoCollisions.filter(col => col.requirementIds.includes(selectedReq.id))

          // S-6: keep selectedRequirement compact — return counts + ready & in-progress tasks only.
          selectedRequirement = {
            id: selectedReq.id,
            panelId: selectedReq.panelId,
            title: selectedReq.title,
            ...(selectedReq.description !== undefined ? { description: selectedReq.description } : {}),
            status: selectedReq.status,
            ...(selectedReq.priority !== undefined ? { priority: selectedReq.priority } : {}),
            ...(selectedReq.tags !== undefined ? { tags: selectedReq.tags } : {}),
            dirPath: selectedReq.dirPath,
            workspaceId: selectedReq.workspaceId,
            worktreeMode: selectedReq.worktreeMode,
            projects: selectedReq.projects,
            repoCollisions: reqCollisions,
            sessionTree: serializeSessionTree(sessionTree),
            taskSummary: readySummary.summary,
            readyTasks: readySummary.readyTasks.map(formatCompactTaskForOverview),
            inProgressTasks: readySummary.inProgressTasks.map(formatCompactTaskForOverview),
            artifactCount: artifactListing.artifacts.length,
            planArtifacts: selectedReq.planArtifacts,
            discoveredDiagrams: artifactListing.diagrams.map(d => ({
              relativePath: d.relativePath,
              title: d.title,
              kind: d.kind,
              registered: d.registered,
            })),
          }
        }

        return {
          panels,
          ...(focusedPanel !== undefined
            ? {
                selectedPanel: {
                  id: focusedPanel.id,
                  name: focusedPanel.name,
                  panelRoot: focusedPanel.panelRoot,
                  wipLimit: focusedPanel.wipLimit,
                  projects: focusedPanel.projects,
                },
              }
            : {}),
          requirements: filteredRequirements,
          repoCollisions: relevantRepoCollisions,
          capabilities: snap.capabilities,
          ...(selectedRequirement !== undefined ? { selectedRequirement } : {}),
        }
      })
    },
  }

  // 2. requirement_create (write)
  const requirementCreateTool: ToolDefinition = {
    name: 'requirement_create',
    host: 'independent',
    description:
      'Create a new requirement under a Workspace Hub panel, provisioning a DSH multi-directory workspace, syncing AGENTS.md, and optionally creating initial tasks. Infers panelId from the calling session when omitted; status defaults to `shaping` and must be `triage`, `shaping`, or `in_progress`; projectIds is optional.',
    parameters: {
      type: 'object',
      properties: {
        panelId: {
          type: 'string',
          description: 'Target product panel ID. Inferred from calling session when omitted.',
        },
        title: {
          type: 'string',
          description: 'Human-readable requirement title.',
        },
        description: {
          type: 'string',
          description: 'Requirement scope, goals, constraints, and acceptance conclusions.',
        },
        status: {
          type: 'string',
          enum: [...INITIAL_REQUIREMENT_STATUSES],
          description: 'Initial requirement stage (`triage`, `shaping`, or `in_progress`). Defaults to `shaping`.',
        },
        priority: {
          type: 'string',
          enum: [...PRIORITY_LEVEL_ENUM],
          description: 'Optional requirement priority.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional requirement tags.',
        },
        dirMode: {
          type: 'string',
          enum: ['auto', 'custom', 'existing'],
          description: 'Requirement directory mode (`auto`, `custom`, or `existing`).',
        },
        dirName: {
          type: 'string',
          description: 'Custom directory name created under panelRoot (used with `dirMode: "custom"`).',
        },
        existingDirPath: {
          type: 'string',
          description: 'Existing absolute directory path to reuse as requirement dirPath (used with `dirMode: "existing"`).',
        },
        projectIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional registered project IDs from the panel to attach to this requirement.',
        },
        enableWorktree: {
          type: 'boolean',
          description: 'When true and dsh-git-worktree is available, create isolated Git worktrees for Git projects.',
        },
        branchName: {
          type: 'string',
          description: 'Unified Git branch name when `enableWorktree` is true.',
        },
        baseBranches: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional map of projectId -> baseBranch overrides when `enableWorktree` is true.',
        },
        initialTasks: {
          type: 'array',
          description: 'Optional initial tasks to create alongside the requirement.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional explicit short task ID (e.g. "T-1").' },
              title: { type: 'string', description: 'Task title.' },
              description: { type: 'string', description: 'Task goal and details.' },
              status: { type: 'string', enum: [...WORK_TASK_STATUS_ENUM] },
              priority: { type: 'string', enum: [...PRIORITY_LEVEL_ENUM] },
              projectId: { type: 'string', description: 'Optional bound project ID.' },
              blockedBy: { type: 'array', items: { type: 'string' } },
              writeScopes: { type: 'array', items: { type: 'string' } },
              blockedReason: { type: 'string' },
              acceptanceCriteria: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    text: { type: 'string' },
                    done: { type: 'boolean' },
                  },
                  required: ['text'],
                  additionalProperties: false,
                },
              },
            },
            required: ['title'],
            additionalProperties: false,
          },
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(rawArgs, exec) {
      return runToolAction(async () => {
        const args = (rawArgs ?? {}) as {
          panelId?: string
          title: string
          description?: string
          status?: RequirementStatus
          priority?: PriorityLevel
          tags?: string[]
          dirMode?: 'auto' | 'custom' | 'existing'
          dirName?: string
          existingDirPath?: string
          projectIds?: string[]
          enableWorktree?: boolean
          branchName?: string
          baseBranches?: Record<string, string>
          initialTasks?: Array<Omit<CreateWorkTaskInput, 'acceptanceCriteria'> & {
            acceptanceCriteria?: Array<{ text: string; done?: boolean }>
          }>
        }
        const inferred = inferContext(exec)
        const panelId = args.panelId ?? inferred.panelId
        if (panelId === undefined) {
          throw createHubError(
            'bad-request',
            'panelId is required when the calling session is not bound to a panel or requirement',
          )
        }

        const resolvedDirMode = args.dirMode
          ?? (args.existingDirPath !== undefined
            ? 'existing'
            : args.dirName !== undefined
              ? 'custom'
              : undefined)

        const normalizedInitialTasks: CreateWorkTaskInput[] | undefined = args.initialTasks?.map(task => ({
          ...(task.id !== undefined ? { id: task.id } : {}),
          title: task.title,
          ...(task.description !== undefined ? { description: task.description } : {}),
          ...(task.status !== undefined ? { status: task.status } : {}),
          ...(task.priority !== undefined ? { priority: task.priority } : {}),
          ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
          ...(task.blockedBy !== undefined ? { blockedBy: task.blockedBy } : {}),
          ...(task.writeScopes !== undefined ? { writeScopes: task.writeScopes } : {}),
          ...(task.blockedReason !== undefined ? { blockedReason: task.blockedReason } : {}),
          ...(task.acceptanceCriteria !== undefined
            ? {
                acceptanceCriteria: task.acceptanceCriteria.map(c => ({
                  text: c.text,
                  done: c.done ?? false,
                })),
              }
            : {}),
        }))

        const { requirement, tasks, warnings } = await services.requirements.createRequirement({
          panelId,
          title: args.title,
          status: args.status ?? 'shaping',
          projectIds: args.projectIds ?? [],
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.priority !== undefined ? { priority: args.priority } : {}),
          ...(args.tags !== undefined ? { tags: args.tags } : {}),
          ...(resolvedDirMode !== undefined ? { dirMode: resolvedDirMode } : {}),
          ...(args.dirName !== undefined ? { dirName: args.dirName } : {}),
          ...(args.existingDirPath !== undefined ? { existingDirPath: args.existingDirPath } : {}),
          ...(args.enableWorktree !== undefined ? { enableWorktree: args.enableWorktree } : {}),
          ...(args.branchName !== undefined ? { branchName: args.branchName } : {}),
          ...(args.baseBranches !== undefined ? { baseBranches: args.baseBranches } : {}),
          ...(normalizedInitialTasks !== undefined ? { initialTasks: normalizedInitialTasks } : {}),
        })

        return {
          requirementId: requirement.id,
          status: requirement.status,
          ...(requirement.priority !== undefined ? { priority: requirement.priority } : {}),
          ...(requirement.tags !== undefined ? { tags: requirement.tags } : {}),
          workspaceId: requirement.workspaceId,
          dirPath: requirement.dirPath,
          mountedProjects: requirement.projects.map(p => ({
            projectId: p.projectId,
            name: p.nameSnapshot,
            mountedPath: p.mountedPath,
            ...(p.worktree !== undefined ? { worktreeBranch: p.worktree.branch } : {}),
          })),
          tasks: tasks.map(t => ({
            id: t.id,
            revision: t.revision,
            title: t.title,
            status: t.status,
            ready: t.ready,
            blockedBy: t.blockedBy,
          })),
          warnings: warnings.map(w => w.message),
        }
      })
    },
  }

  // 3. requirement_update (write)
  const requirementUpdateTool: ToolDefinition = {
    name: 'requirement_update',
    host: 'independent',
    description:
      'Update a requirement title, description (pass null to clear), lifecycle stage (enforcing allowed transitions), priority (pass null to clear), tags, attached projects, or static Mermaid planArtifacts. Infers requirementId from the calling session when omitted.',
    parameters: {
      type: 'object',
      properties: {
        requirementId: {
          type: 'string',
          description: 'Target requirement ID. Inferred from calling session when omitted.',
        },
        title: { type: 'string' },
        description: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Updated description text, or null to clear.',
        },
        status: {
          type: 'string',
          enum: [...REQUIREMENT_STATUS_ENUM],
          description: 'Target lifecycle stage (`triage`, `shaping`, `in_progress`, `in_review`, `completed`, `canceled`).',
        },
        priority: {
          oneOf: [{ type: 'string', enum: [...PRIORITY_LEVEL_ENUM] }, { type: 'null' }],
          description: 'Updated priority level, or null to clear.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
        },
        addProjectIds: {
          type: 'array',
          items: { type: 'string' },
        },
        removeProjectIds: {
          type: 'array',
          items: { type: 'string' },
        },
        planArtifacts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              relativePath: { type: 'string' },
              kind: { type: 'string', enum: ['flowchart', 'gantt', 'mixed'] },
              title: { type: 'string' },
            },
            required: ['relativePath', 'kind'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(rawArgs, exec) {
      return runToolAction(async () => {
        const args = (rawArgs ?? {}) as {
          requirementId?: string
          title?: string
          description?: string | null
          status?: RequirementStatus
          priority?: PriorityLevel | null
          tags?: string[]
          addProjectIds?: string[]
          removeProjectIds?: string[]
          planArtifacts?: RequirementPlanRef[]
        }
        const inferred = inferContext(exec)
        const requirementId = args.requirementId ?? inferred.requirementId
        if (requirementId === undefined) {
          throw createHubError(
            'bad-request',
            'requirementId is required when the calling session is not bound to a requirement',
          )
        }

        const { requirement, warnings } = await services.requirements.updateRequirement({
          requirementId,
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.priority !== undefined ? { priority: args.priority } : {}),
          ...(args.tags !== undefined ? { tags: args.tags } : {}),
          ...(args.addProjectIds !== undefined ? { addProjectIds: args.addProjectIds } : {}),
          ...(args.removeProjectIds !== undefined ? { removeProjectIds: args.removeProjectIds } : {}),
          ...(args.planArtifacts !== undefined ? { planArtifacts: args.planArtifacts } : {}),
        })

        return {
          requirement: {
            id: requirement.id,
            title: requirement.title,
            ...(requirement.description !== undefined ? { description: requirement.description } : {}),
            status: requirement.status,
            ...(requirement.priority !== undefined ? { priority: requirement.priority } : {}),
            ...(requirement.tags !== undefined ? { tags: requirement.tags } : {}),
            dirPath: requirement.dirPath,
            workspaceId: requirement.workspaceId,
            projects: requirement.projects,
            planArtifacts: requirement.planArtifacts,
          },
          warnings: warnings.map(w => w.message),
        }
      })
    },
  }

  // 4. requirement_session_bind (write)
  const requirementSessionBindTool: ToolDefinition = {
    name: 'requirement_session_bind',
    host: 'independent',
    description:
      'Bind or unbind a DSH session to a requirement, strictly enforcing single-requirement ownership. Pass `projectId: null` or `taskId: null` to explicitly clear those tags on an existing binding.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Target session ID to bind or unbind.',
        },
        action: {
          type: 'string',
          enum: ['bind', 'unbind'],
          description: 'Whether to bind/update or unbind the session.',
        },
        requirementId: {
          type: 'string',
          description: 'Target requirement ID (required for bind; inferred from calling session when omitted).',
        },
        projectId: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Optional attached project ID to tag this session, or null to clear the project tag.',
        },
        taskId: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Optional task ID to bind to this session, or null to clear the task tag.',
        },
      },
      required: ['sessionId', 'action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(rawArgs, exec) {
      return runToolAction(async () => {
        const args = (rawArgs ?? {}) as {
          sessionId: string
          action: 'bind' | 'unbind'
          requirementId?: string
          projectId?: string | null
          taskId?: string | null
        }
        const inferred = inferContext(exec)
        const requirementId = args.requirementId ?? inferred.requirementId
        if (args.action === 'bind' && requirementId === undefined) {
          throw createHubError(
            'bad-request',
            'requirementId is required when action is "bind" and calling session is not bound to a requirement',
          )
        }

        return services.requirements.bindOrUnbindSession({
          sessionId: args.sessionId,
          action: args.action,
          ...(requirementId !== undefined ? { requirementId } : {}),
          ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
          ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
        })
      })
    },
  }

  // 5. task_upsert (write)
  const taskUpsertTool: ToolDefinition = {
    name: 'task_upsert',
    host: 'independent',
    description:
      'Batch create or update requirement tasks with mandatory CAS optimistic locking (`expectedRevision` required when updating an existing task) and cycle validation. Returns only the modified tasks plus any newly ready downstream tasks. Infers requirementId from the calling session when omitted.',
    parameters: {
      type: 'object',
      properties: {
        requirementId: {
          type: 'string',
          description: 'Target requirement ID. Inferred from calling session when omitted.',
        },
        items: {
          type: 'array',
          description: 'Non-empty batch of tasks to create (omit `id`) or update (provide `id` and required `expectedRevision`).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Existing task ID for update, or explicit short ID for creation.' },
              expectedRevision: {
                type: 'integer',
                description: 'Required when updating an existing task; fails with `task-revision-conflict` if stale.',
              },
              title: { type: 'string', description: 'Task title (required when creating a new task).' },
              description: {
                oneOf: [{ type: 'string' }, { type: 'null' }],
                description: 'Task description, or null to clear.',
              },
              status: { type: 'string', enum: [...WORK_TASK_STATUS_ENUM] },
              priority: {
                oneOf: [{ type: 'string', enum: [...PRIORITY_LEVEL_ENUM] }, { type: 'null' }],
                description: 'Priority level, or null to clear.',
              },
              projectId: {
                oneOf: [{ type: 'string' }, { type: 'null' }],
                description: 'Bound project ID, or null to clear.',
              },
              blockedBy: {
                type: 'array',
                items: { type: 'string' },
                description: 'Prerequisite task IDs (validated to be acyclic).',
              },
              writeScopes: {
                type: 'array',
                items: { type: 'string' },
                description: 'Relative path prefixes for multi-session write-scope overlap warnings.',
              },
              blockedReason: {
                oneOf: [{ type: 'string' }, { type: 'null' }],
                description: 'Optional reason explaining why the task is stuck, or null to clear and unblock.',
              },
              acceptanceCriteria: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    text: { type: 'string' },
                    done: { type: 'boolean' },
                  },
                  required: ['text'],
                  additionalProperties: false,
                },
              },
            },
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(rawArgs, exec) {
      return runToolAction(async () => {
        const args = (rawArgs ?? {}) as {
          requirementId?: string
          items: Array<Omit<UpsertWorkTaskItem, 'acceptanceCriteria'> & {
            acceptanceCriteria?: Array<{ text: string; done?: boolean }>
          }>
        }
        const inferred = inferContext(exec)
        const requirementId = args.requirementId ?? inferred.requirementId
        if (requirementId === undefined) {
          throw createHubError(
            'bad-request',
            'requirementId is required when the calling session is not bound to a requirement',
          )
        }
        if (!Array.isArray(args.items) || args.items.length === 0) {
          throw createHubError('bad-request', 'items must be a non-empty array')
        }

        const normalizedItems: UpsertWorkTaskItem[] = args.items.map(item => ({
          ...(item.id !== undefined ? { id: item.id } : {}),
          ...(item.expectedRevision !== undefined ? { expectedRevision: item.expectedRevision } : {}),
          ...(item.title !== undefined ? { title: item.title } : {}),
          ...(item.description !== undefined ? { description: item.description } : {}),
          ...(item.status !== undefined ? { status: item.status } : {}),
          ...(item.priority !== undefined ? { priority: item.priority } : {}),
          ...(item.projectId !== undefined ? { projectId: item.projectId } : {}),
          ...(item.blockedBy !== undefined ? { blockedBy: item.blockedBy } : {}),
          ...(item.writeScopes !== undefined ? { writeScopes: item.writeScopes } : {}),
          ...(item.blockedReason !== undefined ? { blockedReason: item.blockedReason } : {}),
          ...(item.acceptanceCriteria !== undefined
            ? {
                acceptanceCriteria: item.acceptanceCriteria.map(c => ({
                  text: c.text,
                  done: c.done ?? false,
                })),
              }
            : {}),
        }))

        const result = await services.tasks.upsertTasks(
          { requirementId, items: normalizedItems },
          { requireExpectedRevision: true },
        )

        const changedTasks = result.changedTasks ?? result.tasks
        const newlyReadyTasks = result.newlyReadyTasks ?? []

        return {
          requirementId,
          tasks: changedTasks,
          newlyReadyTasks,
          summary: result.summary,
          writeScopeWarnings: collectTaskWriteScopeWarnings(changedTasks),
          warnings: result.warnings.map(w => w.message),
        }
      })
    },
  }

  // 6. task_ready (read-only)
  const taskReadyTool: ToolDefinition = {
    name: 'task_ready',
    host: 'independent',
    description:
      'List ready tasks, in-progress tasks, blocked tasks, and write-scope overlap warnings for a requirement. Pass `includeAll: true` to also return all tasks (including done and canceled). Infers requirementId from the calling session when omitted.',
    parameters: {
      type: 'object',
      properties: {
        requirementId: {
          type: 'string',
          description: 'Target requirement ID. Inferred from calling session when omitted.',
        },
        projectId: {
          type: 'string',
          description: 'Optional project ID filter.',
        },
        includeAll: {
          type: 'boolean',
          description: 'Include all tasks (including done and canceled) under `allTasks`. Defaults to false.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(rawArgs, exec) {
      return runToolAction(async () => {
        const args = (rawArgs ?? {}) as {
          requirementId?: string
          projectId?: string
          includeAll?: boolean
        }
        const inferred = inferContext(exec)
        const requirementId = args.requirementId ?? inferred.requirementId
        if (requirementId === undefined) {
          throw createHubError(
            'bad-request',
            'requirementId is required when the calling session is not bound to a requirement',
          )
        }

        const readySummary = await services.tasks.getReadySummary(
          requirementId,
          args.projectId,
          args.includeAll === true ? { includeAll: true } : undefined,
        )
        const writeScopeWarnings = collectTaskWriteScopeWarnings([
          ...readySummary.readyTasks,
          ...readySummary.inProgressTasks,
          ...readySummary.blockedTasks,
        ])

        return {
          requirementId,
          ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
          summary: readySummary.summary,
          readyTasks: readySummary.readyTasks,
          inProgressTasks: readySummary.inProgressTasks,
          blockedTasks: readySummary.blockedTasks,
          ...(readySummary.allTasks !== undefined ? { allTasks: readySummary.allTasks } : {}),
          writeScopeWarnings,
        }
      })
    },
  }

  // 7. task_dispatch (write, S-4)
  const taskDispatchTool: ToolDefinition = {
    name: 'task_dispatch',
    host: 'independent',
    description:
      'Dispatch one or more ready tasks by opening dedicated sessions, claiming each task (`in_progress` + `ownerSessionId`), and sending task instructions. Tasks dispatched with `autoPrompt` automatically report progress back to the calling session when the batch finishes, unlocks downstream tasks, or becomes blocked. Use this in coordinator sessions instead of `session_create` so task progress and ownership stay synchronized.',
    parameters: {
      type: 'object',
      properties: {
        requirementId: {
          type: 'string',
          description: 'Target requirement ID. Inferred from calling session when omitted.',
        },
        taskIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Non-empty list of task IDs to dispatch.',
        },
        autoPrompt: {
          type: 'boolean',
          description: 'Send task instructions automatically to each created session. Defaults to true.',
        },
        customPromptPrefix: {
          type: 'string',
          description: 'Optional extra instructions prepended to each dispatched task prompt.',
        },
        reassign: {
          type: 'boolean',
          description: 'Allow reassigning tasks already claimed by another session. Defaults to false.',
        },
      },
      required: ['taskIds'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(rawArgs, exec) {
      return runToolAction(async () => {
        const args = (rawArgs ?? {}) as {
          requirementId?: string
          taskIds: string[]
          autoPrompt?: boolean
          customPromptPrefix?: string
          reassign?: boolean
        }
        const inferred = inferContext(exec)
        const requirementId = args.requirementId ?? inferred.requirementId
        if (requirementId === undefined) {
          throw createHubError(
            'bad-request',
            'requirementId is required when the calling session is not bound to a requirement',
          )
        }
        if (!Array.isArray(args.taskIds) || args.taskIds.length === 0) {
          throw createHubError('bad-request', 'taskIds must be a non-empty array')
        }

        const result = await services.tasks.dispatchTasks(
          {
            requirementId,
            taskIds: args.taskIds,
            autoPrompt: args.autoPrompt ?? true,
            ...(args.customPromptPrefix !== undefined ? { customPromptPrefix: args.customPromptPrefix } : {}),
            ...(args.reassign !== undefined ? { reassign: args.reassign } : {}),
          },
          inferred.callerSessionId !== undefined ? { callerSessionId: inferred.callerSessionId } : undefined,
        )

        return {
          requirementId,
          dispatched: result.dispatched.map(item => ({
            taskId: item.taskId,
            sessionId: item.sessionId,
            workspaceId: item.workspaceId,
            role: normalizeManagedSessionRole(item.record),
            prompted: item.prompted,
          })),
          failed: result.failed.map(item => ({
            taskId: item.taskId,
            code: item.code,
            message: item.message,
          })),
          warnings: result.warnings.map(w => w.message),
        }
      })
    },
  }

  // 8. task_claim (write, S-4)
  const taskClaimTool: ToolDefinition = {
    name: 'task_claim',
    host: 'independent',
    description:
      'Claim a ready task for the calling session, setting its status to `in_progress` and recording this session as `ownerSessionId`. Call this before starting work in a task, project-focus, or derived session. Infers requirementId and taskId from the calling session when omitted.',
    parameters: {
      type: 'object',
      properties: {
        requirementId: {
          type: 'string',
          description: 'Target requirement ID. Inferred from calling session when omitted.',
        },
        taskId: {
          type: 'string',
          description: 'Target task ID. Inferred from the calling session\'s bound taskId when omitted.',
        },
        expectedRevision: {
          type: 'integer',
          description: 'Optional CAS revision check.',
        },
        reassign: {
          type: 'boolean',
          description: 'Allow claiming a task already owned by another session. Defaults to false.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(rawArgs, exec) {
      return runToolAction(async () => {
        const args = (rawArgs ?? {}) as {
          requirementId?: string
          taskId?: string
          expectedRevision?: number
          reassign?: boolean
        }
        const inferred = inferContext(exec)
        if (inferred.callerSessionId === undefined) {
          throw createHubError('bad-request', 'task_claim requires an active calling session')
        }
        const requirementId = args.requirementId ?? inferred.requirementId
        if (requirementId === undefined) {
          throw createHubError(
            'bad-request',
            'requirementId is required when the calling session is not bound to a requirement',
          )
        }
        const taskId = args.taskId ?? inferred.taskId
        if (taskId === undefined) {
          throw createHubError(
            'bad-request',
            'taskId is required when the calling session is not bound to a task',
          )
        }

        const result = await services.tasks.claimTask({
          requirementId,
          taskId,
          sessionId: inferred.callerSessionId,
          ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
          ...(args.reassign !== undefined ? { reassign: args.reassign } : {}),
        })

        return {
          requirementId,
          task: result.task,
          summary: result.summary,
        }
      })
    },
  }

  // 9. task_handoff (write)
  const taskHandoffTool: ToolDefinition = {
    name: 'task_handoff',
    host: 'independent',
    description:
      'Record task completion (`done`) or report that the task is stuck (`blocked`, keeping it `in_progress` with `blockedReason`), update completed acceptance criteria indices, and return newly ready downstream tasks. `expectedRevision` is required when called by a session that is not the task owner. Infers requirementId and taskId from the calling session when omitted.',
    parameters: {
      type: 'object',
      properties: {
        requirementId: {
          type: 'string',
          description: 'Target requirement ID. Inferred from calling session when omitted.',
        },
        taskId: {
          type: 'string',
          description: 'Target task ID. Inferred from the calling session\'s bound taskId when omitted.',
        },
        expectedRevision: {
          type: 'integer',
          description: 'CAS revision (required when caller is not the task owner; fails with `task-revision-conflict` if stale).',
        },
        status: {
          type: 'string',
          enum: ['done', 'blocked'],
          description: 'Target outcome (`done` to complete, or `blocked` to record `blockedReason` while staying `in_progress`).',
        },
        summary: {
          type: 'string',
          description: 'Concise summary of completed work or why the task is stuck.',
        },
        verification: {
          type: 'string',
          description: 'Optional verification commands and observed test/build outcomes.',
        },
        artifacts: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative paths to produced specs, logs, or modified files.',
        },
        completedCriteriaIndices: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Zero-based indices of `acceptanceCriteria` items to mark as done.',
        },
      },
      required: ['status', 'summary'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(rawArgs, exec) {
      return runToolAction(async () => {
        const args = (rawArgs ?? {}) as {
          requirementId?: string
          taskId?: string
          expectedRevision?: number
          status: 'done' | 'blocked'
          summary: string
          verification?: string
          artifacts?: string[]
          completedCriteriaIndices?: number[]
        }
        const inferred = inferContext(exec)
        const requirementId = args.requirementId ?? inferred.requirementId
        if (requirementId === undefined) {
          throw createHubError(
            'bad-request',
            'requirementId is required when the calling session is not bound to a requirement',
          )
        }
        const taskId = args.taskId ?? inferred.taskId
        if (taskId === undefined) {
          throw createHubError(
            'bad-request',
            'taskId is required when the calling session is not bound to a task',
          )
        }

        return services.tasks.handoffTask(
          {
            requirementId,
            taskId,
            status: args.status,
            summary: args.summary,
            ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
            ...(args.verification !== undefined ? { verification: args.verification } : {}),
            ...(args.artifacts !== undefined ? { artifacts: args.artifacts } : {}),
            ...(args.completedCriteriaIndices !== undefined
              ? { completedCriteriaIndices: args.completedCriteriaIndices }
              : {}),
          },
          {
            ...(inferred.callerSessionId !== undefined ? { callerSessionId: inferred.callerSessionId } : {}),
            requireRevisionForNonOwner: true,
          },
        )
      })
    },
  }

  return [
    panelOverviewTool,
    requirementCreateTool,
    requirementUpdateTool,
    requirementSessionBindTool,
    taskUpsertTool,
    taskReadyTool,
    taskDispatchTool,
    taskClaimTool,
    taskHandoffTool,
  ]
}

function disposeHandle(handle: unknown): void {
  if (typeof handle === 'function') {
    ;(handle as () => void)()
    return
  }
  if (
    typeof handle === 'object'
    && handle !== null
    && 'dispose' in handle
    && typeof (handle as { dispose?: unknown }).dispose === 'function'
  ) {
    ;(handle as { dispose: () => void }).dispose()
  }
}

/**
 * Register all 9 Workspace Hub V2 Agent tools via optional `ctx.inject(['tools'], ...)`.
 */
export function registerAgentTools(
  ctx: DshHostContextLike,
  services: HubRuntimeServices,
): () => void {
  let disposed = false
  const activeDisposers = new Set<() => void>()

  const injectHandle = ctx.inject(['tools'], (toolCtx) => {
    if (disposed) return
    const tools = toolCtx.get('tools') as DshToolsRegistryLike | undefined
    if (tools === undefined) return

    const definitions = createAgentTools(services)
    const toolDisposers = definitions.map(def => tools.register(def))
    let localDisposed = false
    const cleanup = (): void => {
      if (localDisposed) return
      localDisposed = true
      activeDisposers.delete(cleanup)
      for (const dispose of toolDisposers.reverse()) {
        try {
          dispose()
        } catch {
          // Ignore teardown errors during tool disposal.
        }
      }
    }

    activeDisposers.add(cleanup)
    toolCtx.effect(() => cleanup, 'workspace-hub: agent-tools')
  })

  return () => {
    if (disposed) return
    disposed = true
    for (const cleanup of [...activeDisposers]) {
      try {
        cleanup()
      } catch {
        // Ignore teardown errors during scope disposal.
      }
    }
    activeDisposers.clear()
    try {
      disposeHandle(injectHandle)
    } catch {
      // Ignore teardown errors from inject handle disposal.
    }
  }
}
