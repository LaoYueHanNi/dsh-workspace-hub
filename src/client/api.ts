import {
  RPC_ROUTE,
  type ArchiveSessionsResult,
  type ArtifactEntry,
  type CreatePanelInput,
  type CreateRequirementInput,
  type HostDirectoryItem,
  type HubRpcRequest,
  type HubRpcResponse,
  type HubStateSnapshot,
  type ManagedSessionRecord,
  type PlanDiagramEntry,
  type ProductPanel,
  type Requirement,
  type UnarchiveSessionsResult,
  type UpdatePanelInput,
  type UpdateRequirementInput,
  type WorktreeInspectItem,
} from '../types.ts'

interface DshTransportGlobal {
  __DSH_TRANSPORT__?: {
    fetch?: (input: string | URL, init?: RequestInit) => Promise<Response>
  }
}

function resolveFetch(): (input: string | URL, init?: RequestInit) => Promise<Response> {
  const transportFetch = (globalThis as unknown as DshTransportGlobal).__DSH_TRANSPORT__?.fetch
  if (typeof transportFetch === 'function') return transportFetch
  return (input, init) => globalThis.fetch(input, init)
}

export class HubApiError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'HubApiError'
  }
}

async function callRpc<T>(request: HubRpcRequest): Promise<T> {
  const doFetch = resolveFetch()
  const response = await doFetch(RPC_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  })
  let parsed: HubRpcResponse<T>
  try {
    parsed = (await response.json()) as HubRpcResponse<T>
  } catch {
    throw new HubApiError('transport-error', `HTTP ${response.status}: invalid response`)
  }
  if (!parsed.ok) {
    throw new HubApiError(parsed.error.code, parsed.error.message)
  }
  return parsed.data
}

/**
 * Browser-safe builder matching `@deepseek-ai/dsh-util-workspace-path`'s `sessionFileAddress`.
 */
export function buildSessionFileAddress(sessionId: string, absPath: string): string {
  const encodeSeg = (seg: string): string => encodeURIComponent(seg).replace(/%3A/gi, ':')
  const normalized = absPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const encodedPath = normalized.split('/').map(encodeSeg).join('/')
  return `dsh-resource://file/session/${encodeSeg(sessionId)}/${encodedPath}`
}

export const hubApi = {
  getState: () => callRpc<HubStateSnapshot>({ action: 'state.get' }),

  createPanel: (payload: CreatePanelInput) =>
    callRpc<{ panel: ProductPanel; warnings: string[] }>({ action: 'panel.create', payload }),

  updatePanel: (payload: UpdatePanelInput) =>
    callRpc<{ panel: ProductPanel; warnings: string[] }>({ action: 'panel.update', payload }),

  deletePanel: (panelId: string) =>
    callRpc<{ deletedRequirementIds: string[]; unboundSessionIds: string[] }>({
      action: 'panel.delete',
      payload: { panelId },
    }),

  createPanelDiscussionSession: (panelId: string, title?: string) =>
    callRpc<{ sessionId: string; workspaceId: string; record: ManagedSessionRecord }>({
      action: 'panel.discussionSession',
      payload: { panelId, ...(title !== undefined ? { title } : {}) },
    }),

  createRequirement: (payload: CreateRequirementInput) =>
    callRpc<{ requirement: Requirement; warnings: string[] }>({ action: 'requirement.create', payload }),

  updateRequirement: (payload: UpdateRequirementInput) =>
    callRpc<{ requirement: Requirement; warnings: string[] }>({ action: 'requirement.update', payload }),

  rebuildRequirementWorkspace: (requirementId: string) =>
    callRpc<{ requirement: Requirement; warnings: string[] }>({
      action: 'requirement.rebuildWorkspace',
      payload: { requirementId },
    }),

  createRequirementSession: (payload: { requirementId: string; projectId?: string; title?: string }) =>
    callRpc<{ sessionId: string; workspaceId: string; record: ManagedSessionRecord }>({
      action: 'session.create',
      payload,
    }),

  bindSession: (payload: {
    requirementId?: string
    sessionId: string
    action: 'bind' | 'unbind'
    projectId?: string
  }) =>
    callRpc<{ action: 'bind' | 'unbind'; record?: ManagedSessionRecord; unbound?: boolean }>({
      action: 'session.bind',
      payload,
    }),

  archiveRequirementSessions: (requirementId: string, stopActivity = false) =>
    callRpc<ArchiveSessionsResult>({
      action: 'session.archive',
      payload: { requirementId, stopActivity },
    }),

  unarchiveRequirementSessions: (requirementId: string, batchId?: string) =>
    callRpc<UnarchiveSessionsResult>({
      action: 'session.unarchive',
      payload: { requirementId, ...(batchId !== undefined ? { batchId } : {}) },
    }),

  inspectWorktrees: (payload: {
    mode: 'enable' | 'clean'
    requirementId?: string
    panelId?: string
    projectIds?: string[]
    branchName?: string
  }) => callRpc<WorktreeInspectItem[]>({ action: 'worktree.inspect', payload }),

  enableWorktreeMode: (payload: {
    requirementId: string
    branchName: string
    baseBranches?: Record<string, string>
  }) => callRpc<{ requirement: Requirement; warnings: string[] }>({ action: 'worktree.enable', payload }),

  cleanWorktrees: (payload: { requirementId: string; force?: boolean }) =>
    callRpc<{ requirement: Requirement; removedPaths: string[]; warnings: string[] }>({
      action: 'worktree.clean',
      payload,
    }),

  listArtifacts: (requirementId: string) =>
    callRpc<{ artifacts: ArtifactEntry[]; diagrams: PlanDiagramEntry[] }>({
      action: 'artifacts.list',
      payload: { requirementId },
    }),

  readArtifact: (requirementId: string, relativePath: string) =>
    callRpc<{ relativePath: string; absolutePath: string; content: string; truncated: boolean }>({
      action: 'artifacts.read',
      payload: { requirementId, relativePath },
    }),

  createArtifact: (requirementId: string, relativePath: string, content?: string) =>
    callRpc<ArtifactEntry>({
      action: 'artifacts.create',
      payload: { requirementId, relativePath, ...(content !== undefined ? { content } : {}) },
    }),

  listHostDirectories: () => callRpc<HostDirectoryItem[]>({ action: 'host.directories' }),
}
