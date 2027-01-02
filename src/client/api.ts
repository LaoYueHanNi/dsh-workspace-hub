import {
  EVENTS_ROUTE,
  RPC_ROUTE,
  STATE_ROUTE,
  type ArchiveSessionsResult,
  type ArtifactEntry,
  type CreatePanelInput,
  type CreateRequirementInput,
  type HostDirectoryItem,
  type HubDomainEvent,
  type HubErrorCode,
  type HubRpcAction,
  type HubRpcPayloadMap,
  type HubRpcResponse,
  type HubRpcResultMap,
  type HubStateSnapshot,
  type HubWarning,
  type ManagedSessionRecord,
  type PlanDiagramEntry,
  type ProductPanel,
  type Requirement,
  type RequirementDeliverySummary,
  type RequirementHealthReport,
  type RequirementTaskSummary,
  type TaskDispatchFailure,
  type TaskDispatchInput,
  type TaskDispatchItemResult,
  type TaskHandoffInput,
  type UnarchiveSessionsResult,
  type UpdatePanelInput,
  type UpdateRequirementInput,
  type UpsertWorkTaskItem,
  type WorkTaskView,
  type WorktreeInspectItem,
} from '../shared/types.ts'

export { EVENTS_ROUTE, RPC_ROUTE, STATE_ROUTE }

interface DshTransportGlobal {
  __DSH_TRANSPORT__?: {
    fetch?: typeof fetch
  }
}

export type HubConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed'

export interface CallHubRpcOptions {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

export interface SubscribeHubEventsOptions {
  sinceRev?: number
  onEvent: (event: HubDomainEvent) => void
  onConnectionChange?: (state: HubConnectionState) => void
  fetchImpl?: typeof fetch
  /** Reconnect backoff schedule in milliseconds (defaults to [500, 1000, 2000, 5000]). */
  backoffMs?: readonly number[]
}

const DEFAULT_SSE_BACKOFF_MS: readonly number[] = [500, 1000, 2000, 5000]

/**
 * Resolve the transport-compatible `fetch` implementation.
 * Prefers Electron Desktop's `globalThis.__DSH_TRANSPORT__.fetch` bridge when present.
 */
export function getTransportFetch(fetchImpl?: typeof fetch): typeof fetch {
  if (fetchImpl !== undefined) return fetchImpl
  const transportFetch = (globalThis as DshTransportGlobal).__DSH_TRANSPORT__?.fetch
  if (typeof transportFetch === 'function') return transportFetch
  return globalThis.fetch.bind(globalThis)
}

/** Structured RPC error raised by `callHubRpc` on non-ok HTTP or domain failure responses. */
export class HubRpcError extends Error {
  readonly code: HubErrorCode
  readonly status: number
  readonly details?: Record<string, unknown>

  constructor(
    code: HubErrorCode,
    status: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'HubRpcError'
    this.code = code
    this.status = status
    if (details !== undefined) {
      this.details = details
    }
  }
}

/**
 * Invoke a strongly-typed Workspace Hub V2 RPC action via `POST api/workspace-hub/rpc`.
 */
export async function callHubRpc<A extends HubRpcAction>(
  action: A,
  payload?: HubRpcPayloadMap[A],
  options?: CallHubRpcOptions,
): Promise<HubRpcResultMap[A]> {
  const doFetch = getTransportFetch(options?.fetchImpl)
  const body = payload !== undefined ? { action, payload } : { action }
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  }

  const response = await doFetch(RPC_ROUTE, init)
  let parsed: HubRpcResponse<HubRpcResultMap[A]>
  try {
    parsed = (await response.json()) as HubRpcResponse<HubRpcResultMap[A]>
  } catch {
    throw new HubRpcError(
      'internal-error',
      response.status,
      `HTTP ${response.status}: invalid JSON response`,
    )
  }

  if (!parsed.ok) {
    throw new HubRpcError(
      parsed.error.code,
      response.status,
      parsed.error.message,
      parsed.error.details,
    )
  }

  return parsed.data
}

interface ParsedSseFrame {
  id?: number
  data?: string
}

function parseSseFrame(rawFrame: string): ParsedSseFrame {
  let id: number | undefined
  const dataLines: string[] = []

  const lines = rawFrame.split('\n')
  for (const line of lines) {
    if (line === '' || line.startsWith(':')) continue
    const colonIdx = line.indexOf(':')
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    if (field === 'id') {
      const parsedId = Number.parseInt(value, 10)
      if (Number.isFinite(parsedId) && parsedId >= 0) {
        id = parsedId
      }
    } else if (field === 'data') {
      dataLines.push(value)
    }
  }

  return {
    ...(id !== undefined ? { id } : {}),
    ...(dataLines.length > 0 ? { data: dataLines.join('\n') } : {}),
  }
}

/**
 * Subscribe to the Workspace Hub V2 SSE incremental event stream using streaming `fetch`
 * (compatible with Electron Desktop's `__DSH_TRANSPORT__.fetch` IPC bridge).
 *
 * Handles multi-byte UTF-8 chunks, `\r\n\r\n` / `\n\n` frame boundaries, `: ping` comments,
 * `Last-Event-ID` + `?since=` resume, exponential backoff reconnection, and clean AbortController teardown.
 */
export function subscribeHubEvents(options: SubscribeHubEventsOptions): () => void {
  const backoff = options.backoffMs && options.backoffMs.length > 0
    ? options.backoffMs
    : DEFAULT_SSE_BACKOFF_MS
  const doFetch = getTransportFetch(options.fetchImpl)

  let disposed = false
  let lastEventId: number | undefined = options.sinceRev
  let attempt = 0
  let controller: AbortController | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let lastConnectionState: HubConnectionState | undefined

  const notifyConnection = (state: HubConnectionState): void => {
    if (lastConnectionState === state) return
    lastConnectionState = state
    options.onConnectionChange?.(state)
  }

  const dispatchFrame = (rawFrame: string): void => {
    const parsed = parseSseFrame(rawFrame)
    if (parsed.id !== undefined) {
      lastEventId = parsed.id
    }
    if (parsed.data === undefined || parsed.data === '') return

    let event: HubDomainEvent
    try {
      event = JSON.parse(parsed.data) as HubDomainEvent
    } catch {
      return
    }
    if (typeof event.rev === 'number' && Number.isFinite(event.rev)) {
      lastEventId = lastEventId !== undefined ? Math.max(lastEventId, event.rev) : event.rev
    }
    if (!disposed) {
      options.onEvent(event)
    }
  }

  const scheduleReconnect = (): void => {
    if (disposed) return
    const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 5000
    attempt += 1
    notifyConnection('reconnecting')
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (!disposed) {
        void connect()
      }
    }, delay)
  }

  const connect = async (): Promise<void> => {
    if (disposed) return

    controller = new AbortController()
    notifyConnection(attempt === 0 ? 'connecting' : 'reconnecting')

    const headers: Record<string, string> = {
      accept: 'text/event-stream',
    }
    let url: string = EVENTS_ROUTE
    if (lastEventId !== undefined) {
      const idStr = String(lastEventId)
      headers['last-event-id'] = idStr
      url = `${EVENTS_ROUTE}?since=${encodeURIComponent(idStr)}`
    }

    try {
      const response = await doFetch(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      })

      if (!response.ok || response.body === null) {
        throw new Error(`SSE stream rejected with HTTP ${response.status}`)
      }

      attempt = 0
      notifyConnection('open')

      const reader = response.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      let trailingCR = false

      const consumeText = (chunkText: string, flush: boolean): void => {
        if (chunkText.length > 0) {
          let combined = trailingCR ? `\r${chunkText}` : chunkText
          trailingCR = false
          if (!flush && combined.endsWith('\r')) {
            trailingCR = true
            combined = combined.slice(0, -1)
          }
          buffer += combined.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
        } else if (flush && trailingCR) {
          trailingCR = false
          buffer += '\n'
        }

        let boundaryIdx = buffer.indexOf('\n\n')
        while (boundaryIdx !== -1) {
          const rawFrame = buffer.slice(0, boundaryIdx)
          buffer = buffer.slice(boundaryIdx + 2)
          if (rawFrame.trim() !== '') {
            dispatchFrame(rawFrame)
          }
          if (disposed) return
          boundaryIdx = buffer.indexOf('\n\n')
        }

        if (flush && buffer.trim() !== '') {
          const remaining = buffer
          buffer = ''
          dispatchFrame(remaining)
        }
      }

      while (!disposed) {
        const { done, value } = await reader.read()
        if (done) {
          const tail = decoder.decode()
          consumeText(tail, true)
          break
        }
        if (value !== undefined) {
          const text = decoder.decode(value, { stream: true })
          consumeText(text, false)
        }
      }

      try {
        await reader.cancel()
      } catch {
        // Reader may already be closed or released after stream end or abort.
      }
    } catch {
      if (disposed) return
    } finally {
      controller = undefined
    }

    if (!disposed) {
      scheduleReconnect()
    }
  }

  void connect()

  return () => {
    if (disposed) return
    disposed = true
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    controller?.abort()
    controller = undefined
    notifyConnection('closed')
  }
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

/** Convenience wrapper exposing all 27 V2 RPC actions with full static typing. */
export const hubApi = {
  getState: (): Promise<HubStateSnapshot> => callHubRpc('state.get'),

  createPanel: (payload: CreatePanelInput): Promise<{ panel: ProductPanel; warnings: HubWarning[] }> =>
    callHubRpc('panel.create', payload),

  updatePanel: (payload: UpdatePanelInput): Promise<{ panel: ProductPanel; warnings: HubWarning[] }> =>
    callHubRpc('panel.update', payload),

  deletePanel: (panelId: string): Promise<{ deletedRequirementIds: string[]; unboundSessionIds: string[] }> =>
    callHubRpc('panel.delete', { panelId }),

  createPanelDiscussionSession: (
    panelId: string,
    title?: string,
  ): Promise<{ sessionId: string; workspaceId: string; record: ManagedSessionRecord }> =>
    callHubRpc('panel.discussionSession', { panelId, ...(title !== undefined ? { title } : {}) }),

  createRequirement: (
    payload: CreateRequirementInput,
  ): Promise<{ requirement: Requirement; tasks: WorkTaskView[]; warnings: HubWarning[] }> =>
    callHubRpc('requirement.create', payload),

  updateRequirement: (
    payload: UpdateRequirementInput,
  ): Promise<{ requirement: Requirement; warnings: HubWarning[] }> =>
    callHubRpc('requirement.update', payload),

  deleteRequirement: (
    requirementId: string,
  ): Promise<{ deleted: boolean; unboundSessionIds: string[] }> =>
    callHubRpc('requirement.delete', { requirementId }),

  rebuildRequirementWorkspace: (
    requirementId: string,
  ): Promise<{ requirement: Requirement; warnings: HubWarning[] }> =>
    callHubRpc('requirement.rebuildWorkspace', { requirementId }),

  inspectRequirementHealth: (requirementId: string): Promise<RequirementHealthReport> =>
    callHubRpc('requirement.inspectHealth', { requirementId }),

  inspectRequirementChanges: (requirementId: string): Promise<RequirementDeliverySummary> =>
    callHubRpc('requirement.inspectChanges', { requirementId }),

  listTasks: (payload: {
    requirementId: string
    projectId?: string
    onlyReady?: boolean
  }): Promise<{ requirementId: string; tasks: WorkTaskView[]; summary: RequirementTaskSummary }> =>
    callHubRpc('task.list', payload),

  upsertTasks: (payload: {
    requirementId: string
    items: UpsertWorkTaskItem[]
  }): Promise<{ tasks: WorkTaskView[]; summary: RequirementTaskSummary; warnings: HubWarning[] }> =>
    callHubRpc('task.upsert', payload),

  deleteTask: (
    requirementId: string,
    taskId: string,
  ): Promise<{ deleted: boolean; tasks: WorkTaskView[]; summary: RequirementTaskSummary }> =>
    callHubRpc('task.delete', { requirementId, taskId }),

  handoffTask: (
    payload: TaskHandoffInput,
  ): Promise<{ task: WorkTaskView; newlyReadyTasks: WorkTaskView[]; summary: RequirementTaskSummary }> =>
    callHubRpc('task.handoff', payload),

  dispatchTasks: (
    payload: TaskDispatchInput,
  ): Promise<{
    dispatched: TaskDispatchItemResult[]
    failed: TaskDispatchFailure[]
    warnings: HubWarning[]
  }> => callHubRpc('task.dispatch', payload),

  createRequirementSession: (payload: {
    requirementId: string
    projectId?: string
    taskId?: string
    title?: string
  }): Promise<{ sessionId: string; workspaceId: string; record: ManagedSessionRecord }> =>
    callHubRpc('session.create', payload),

  bindSession: (payload: {
    requirementId?: string
    sessionId: string
    action: 'bind' | 'unbind'
    projectId?: string | null
    taskId?: string | null
  }): Promise<{ action: 'bind' | 'unbind'; record?: ManagedSessionRecord; unbound?: boolean }> =>
    callHubRpc('session.bind', payload),

  archiveRequirementSessions: (
    requirementId: string,
    stopActivity = false,
  ): Promise<ArchiveSessionsResult> =>
    callHubRpc('session.archive', { requirementId, stopActivity }),

  unarchiveRequirementSessions: (
    requirementId: string,
    batchId?: string,
  ): Promise<UnarchiveSessionsResult> =>
    callHubRpc('session.unarchive', {
      requirementId,
      ...(batchId !== undefined ? { batchId } : {}),
    }),

  inspectWorktrees: (payload: {
    mode: 'enable' | 'clean' | 'status'
    requirementId?: string
    panelId?: string
    projectIds?: string[]
    branchName?: string
  }): Promise<WorktreeInspectItem[]> => callHubRpc('worktree.inspect', payload),

  enableWorktreeMode: (payload: {
    requirementId: string
    branchName: string
    baseBranches?: Record<string, string>
  }): Promise<{ requirement: Requirement; warnings: HubWarning[] }> =>
    callHubRpc('worktree.enable', payload),

  cleanWorktrees: (payload: {
    requirementId: string
    force?: boolean
    deleteManagedFocusWorkspaces?: boolean
  }): Promise<{
    requirement: Requirement
    removedPaths: string[]
    deletedFocusWorkspaceIds: string[]
    warnings: HubWarning[]
  }> => callHubRpc('worktree.clean', payload),

  listArtifacts: (
    requirementId: string,
  ): Promise<{ artifacts: ArtifactEntry[]; diagrams: PlanDiagramEntry[] }> =>
    callHubRpc('artifacts.list', { requirementId }),

  readArtifact: (
    requirementId: string,
    relativePath: string,
  ): Promise<{ relativePath: string; absolutePath: string; content: string; truncated: boolean }> =>
    callHubRpc('artifacts.read', { requirementId, relativePath }),

  createArtifact: (
    requirementId: string,
    relativePath: string,
    content?: string,
    options?: { overwrite?: boolean },
  ): Promise<ArtifactEntry> =>
    callHubRpc('artifacts.create', {
      requirementId,
      relativePath,
      ...(content !== undefined ? { content } : {}),
      ...(options?.overwrite === true ? { overwrite: true } : {}),
    }),

  listHostDirectories: (): Promise<HostDirectoryItem[]> => callHubRpc('host.directories'),
}
