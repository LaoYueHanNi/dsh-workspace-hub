import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { StoreManager } from '../store.ts'
import type { ManagedSessionRecord, RequirementPlanRef } from '../types.ts'
import type { HubController } from './hub-controller.ts'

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

export interface ToolsRegistryLike {
  register(tool: ToolDefinition): () => void
}

function getCallingSessionId(exec: unknown): string | undefined {
  const e = exec as ToolExecLike | undefined
  return e?.agent?.session?.id ?? e?.agent?.id
}

function buildSessionTree(records: readonly ManagedSessionRecord[]): Array<Record<string, unknown>> {
  const byId = new Map(records.map(r => [r.sessionId, r]))
  const childrenMap = new Map<string, ManagedSessionRecord[]>()
  const roots: ManagedSessionRecord[] = []

  for (const rec of records) {
    if (rec.parentSessionId !== undefined && byId.has(rec.parentSessionId)) {
      const list = childrenMap.get(rec.parentSessionId) ?? []
      list.push(rec)
      childrenMap.set(rec.parentSessionId, list)
    } else {
      roots.push(rec)
    }
  }

  const visit = (rec: ManagedSessionRecord): Record<string, unknown> => ({
    sessionId: rec.sessionId,
    role: rec.role,
    source: rec.source,
    ...(rec.projectId !== undefined ? { projectId: rec.projectId } : {}),
    ...(rec.parentSessionId !== undefined ? { parentSessionId: rec.parentSessionId } : {}),
    ...(rec.workspaceId !== undefined ? { workspaceId: rec.workspaceId } : {}),
    children: (childrenMap.get(rec.sessionId) ?? []).map(visit),
  })

  return roots.map(visit)
}

export function createWorkspaceHubTools(
  store: StoreManager,
  controller: HubController,
): ToolDefinition[] {
  const inferContext = (exec: unknown): { panelId?: string; requirementId?: string } => {
    const callerId = getCallingSessionId(exec)
    if (callerId === undefined) return {}
    const record = store.getSnapshot().sessions[callerId]
    if (record === undefined) return {}
    return {
      panelId: record.panelId,
      ...(record.scope === 'requirement' && record.requirementId !== undefined
        ? { requirementId: record.requirementId }
        : {}),
    }
  }

  const panelOverviewTool: ToolDefinition = {
    name: 'panel_overview',
    host: 'independent',
    description:
      'Inspect Workspace Hub product panels, pre-registered project pools, requirements, attached projects (with worktree status), session lineage trees, and shared requirement artifacts. Automatically infers panelId/requirementId from the calling session when omitted.',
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
          description: 'Whether to include completed requirements in the listing. Defaults to false (active only).',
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
    async execute(rawArgs, exec) {
      const args = (rawArgs ?? {}) as {
        panelId?: string
        requirementId?: string
        includeCompleted?: boolean
      }
      const inferred = inferContext(exec)
      const snap = store.getSnapshot()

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
        hasNamingRule: p.namingRule.trim() !== '',
        ...(p.discussionWorkspaceId !== undefined ? { discussionWorkspaceId: p.discussionWorkspaceId } : {}),
      }))

      const focusedPanel = effectivePanelId !== undefined
        ? snap.panels.find(p => p.id === effectivePanelId)
        : undefined

      const filteredRequirements = snap.requirements
        .filter(r => (effectivePanelId === undefined || r.panelId === effectivePanelId))
        .filter(r => (args.includeCompleted === true ? true : r.status === 'active'))
        .map(r => ({
          id: r.id,
          panelId: r.panelId,
          title: r.title,
          status: r.status,
          dirPath: r.dirPath,
          workspaceId: r.workspaceId,
          projectCount: r.projects.length,
          worktreeEnabled: r.worktreeMode.enabled,
          ...(r.worktreeMode.defaultBranch !== undefined ? { worktreeBranch: r.worktreeMode.defaultBranch } : {}),
        }))

      let requirementDetail: Record<string, unknown> | undefined
      if (selectedReq !== undefined) {
        const reqSessions = Object.values(snap.sessions).filter(
          s => s.scope === 'requirement' && s.requirementId === selectedReq.id,
        )
        const { artifacts, diagrams } = await controller.listArtifactsAndDiagrams(selectedReq.id)
        requirementDetail = {
          id: selectedReq.id,
          panelId: selectedReq.panelId,
          title: selectedReq.title,
          ...(selectedReq.description !== undefined ? { description: selectedReq.description } : {}),
          status: selectedReq.status,
          dirPath: selectedReq.dirPath,
          workspaceId: selectedReq.workspaceId,
          worktreeMode: selectedReq.worktreeMode,
          projects: selectedReq.projects,
          sessionTree: buildSessionTree(reqSessions),
          artifacts: artifacts.map(a => a.relativePath),
          planArtifacts: selectedReq.planArtifacts,
          discoveredDiagrams: diagrams.map(d => ({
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
                projects: focusedPanel.projects,
              },
            }
          : {}),
        requirements: filteredRequirements,
        ...(requirementDetail !== undefined ? { selectedRequirement: requirementDetail } : {}),
      }
    },
  }

  const requirementCreateTool: ToolDefinition = {
    name: 'requirement_create',
    host: 'independent',
    description:
      'Create a new requirement under a Workspace Hub product panel, lazily provisioning a DSH 0.4 multi-directory workspace and syncing AGENTS.md controlled blocks. Automatically infers panelId from the calling session when omitted. In a panel discussion session this is the main deliverable: attach every affected project through projectIds and record the analyzed scope and conclusions in description.',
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
        dirName: {
          type: 'string',
          description: 'Optional custom directory name created under panelRoot.',
        },
        existingDirPath: {
          type: 'string',
          description: 'Optional absolute path to an existing local directory to use as requirement artifact dir.',
        },
        projectIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of registered project IDs from the panel pool to attach to this requirement workspace.',
        },
        description: {
          type: 'string',
          description: 'Optional requirement summary or scope description.',
        },
        enableWorktree: {
          type: 'boolean',
          description: 'When true and dsh-git-worktree service is available, create isolated Git worktrees for Git sub-projects.',
        },
        branchName: {
          type: 'string',
          description: 'Optional unified Git branch name when enableWorktree is true.',
        },
      },
      required: ['title', 'projectIds'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(rawArgs, exec) {
      const args = (rawArgs ?? {}) as {
        panelId?: string
        title: string
        dirName?: string
        existingDirPath?: string
        projectIds: string[]
        description?: string
        enableWorktree?: boolean
        branchName?: string
      }
      const inferred = inferContext(exec)
      const panelId = args.panelId ?? inferred.panelId
      if (panelId === undefined) {
        throw new Error('panelId is required when the calling session is not bound to a panel or requirement')
      }

      const { requirement, warnings } = await controller.createRequirement({
        panelId,
        title: args.title,
        projectIds: args.projectIds,
        ...(args.dirName !== undefined ? { dirName: args.dirName } : {}),
        ...(args.existingDirPath !== undefined ? { existingDirPath: args.existingDirPath } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.enableWorktree !== undefined ? { enableWorktree: args.enableWorktree } : {}),
        ...(args.branchName !== undefined ? { branchName: args.branchName } : {}),
      })

      return {
        requirementId: requirement.id,
        workspaceId: requirement.workspaceId,
        dirPath: requirement.dirPath,
        mountedProjects: requirement.projects.map(p => ({
          projectId: p.projectId,
          name: p.nameSnapshot,
          mountedPath: p.mountedPath,
          ...(p.worktree !== undefined ? { worktreeBranch: p.worktree.branch } : {}),
        })),
        warnings,
      }
    },
  }

  const requirementUpdateTool: ToolDefinition = {
    name: 'requirement_update',
    host: 'independent',
    description:
      'Update a requirement title, description, status (active/completed), incrementally add or remove attached sub-projects (syncing DSH 0.4 resources & AGENTS.md), or register planArtifacts (Mermaid flowchart/gantt files inside dirPath).',
    parameters: {
      type: 'object',
      properties: {
        requirementId: {
          type: 'string',
          description: 'Requirement ID. Inferred from calling session when omitted.',
        },
        title: { type: 'string' },
        description: { type: 'string' },
        status: { type: 'string', enum: ['active', 'completed'] },
        addProjectIds: { type: 'array', items: { type: 'string' } },
        removeProjectIds: { type: 'array', items: { type: 'string' } },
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
    async execute(rawArgs, exec) {
      const args = (rawArgs ?? {}) as {
        requirementId?: string
        title?: string
        description?: string
        status?: 'active' | 'completed'
        addProjectIds?: string[]
        removeProjectIds?: string[]
        planArtifacts?: RequirementPlanRef[]
      }
      const inferred = inferContext(exec)
      const requirementId = args.requirementId ?? inferred.requirementId
      if (requirementId === undefined) {
        throw new Error('requirementId is required when the calling session is not bound to a requirement')
      }

      const { requirement, warnings } = await controller.updateRequirement({
        requirementId,
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.addProjectIds !== undefined ? { addProjectIds: args.addProjectIds } : {}),
        ...(args.removeProjectIds !== undefined ? { removeProjectIds: args.removeProjectIds } : {}),
        ...(args.planArtifacts !== undefined ? { planArtifacts: args.planArtifacts } : {}),
      })

      return {
        requirement: {
          id: requirement.id,
          title: requirement.title,
          status: requirement.status,
          dirPath: requirement.dirPath,
          workspaceId: requirement.workspaceId,
          projects: requirement.projects,
          planArtifacts: requirement.planArtifacts,
        },
        warnings,
      }
    },
  }

  const requirementSessionBindTool: ToolDefinition = {
    name: 'requirement_session_bind',
    host: 'independent',
    description:
      'Bind or unbind an existing DSH session to a requirement, strictly enforcing single-requirement session ownership without silent overwrites.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target session ID to bind or unbind.' },
        action: { type: 'string', enum: ['bind', 'unbind'] },
        requirementId: {
          type: 'string',
          description: 'Target requirement ID (required for bind; inferred from calling session when omitted).',
        },
        projectId: {
          type: 'string',
          description: 'Optional attached sub-project ID to tag this session.',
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
    async execute(rawArgs, exec) {
      const args = (rawArgs ?? {}) as {
        sessionId: string
        action: 'bind' | 'unbind'
        requirementId?: string
        projectId?: string
      }
      const inferred = inferContext(exec)
      const requirementId = args.requirementId ?? inferred.requirementId
      return controller.bindOrUnbindSession({
        sessionId: args.sessionId,
        action: args.action,
        ...(requirementId !== undefined ? { requirementId } : {}),
        ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
      })
    },
  }

  return [
    panelOverviewTool,
    requirementCreateTool,
    requirementUpdateTool,
    requirementSessionBindTool,
  ]
}

export function registerWorkspaceHubTools(
  tools: ToolsRegistryLike,
  store: StoreManager,
  controller: HubController,
): () => void {
  const definitions = createWorkspaceHubTools(store, controller)
  const disposers = definitions.map(def => tools.register(def))
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Ignore teardown errors.
      }
    }
  }
}
