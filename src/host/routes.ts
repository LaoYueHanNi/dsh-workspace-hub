import type {
  DshConnectionFetchRegistryLike,
  DshHostContextLike,
  HubEventBusLike,
  HubRuntimeServices,
} from './contracts.ts'
import { createHubError, toHubErrorPayload } from './errors.ts'
import { formatSseEvent, SSE_HEARTBEAT_COMMENT } from './event-bus.ts'
import { validateRpcRequest } from '../shared/rpc-schema.ts'
import {
  EVENTS_PATH,
  RPC_PATH,
  STATE_PATH,
  type HubRpcRequest,
  type HubRpcResponse,
  type Requirement,
} from '../shared/types.ts'

export const SSE_HEARTBEAT_INTERVAL_MS = 20_000

export interface HubRouteOptions {
  /** Override SSE heartbeat interval in milliseconds (defaults to 20000). */
  heartbeatIntervalMs?: number
}

function jsonResponse(body: HubRpcResponse, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function requireRequirement(services: HubRuntimeServices, requirementId: string): Requirement {
  const requirement = services.registry.getSnapshot().requirements.find(r => r.id === requirementId)
  if (requirement === undefined) {
    throw createHubError('not-found', `Requirement "${requirementId}" not found`, { requirementId })
  }
  return requirement
}

/**
 * Exhaustively dispatch a validated V2 `HubRpcRequest` (all 27 actions) to `HubRuntimeServices`.
 */
export async function dispatchHubRpc(
  services: HubRuntimeServices,
  req: HubRpcRequest,
): Promise<unknown> {
  switch (req.action) {
    case 'state.get':
      return services.getState()
    case 'panel.create':
      return services.panels.createPanel(req.payload)
    case 'panel.update':
      return services.panels.updatePanel(req.payload)
    case 'panel.delete':
      return services.panels.deletePanel(req.payload.panelId)
    case 'panel.discussionSession':
      return services.panels.createDiscussionSession(req.payload.panelId, req.payload.title)
    case 'requirement.create':
      return services.requirements.createRequirement(req.payload)
    case 'requirement.update':
      return services.requirements.updateRequirement(req.payload)
    case 'requirement.delete':
      return services.requirements.deleteRequirement(req.payload.requirementId)
    case 'requirement.rebuildWorkspace':
      return services.requirements.rebuildWorkspace(req.payload.requirementId)
    case 'requirement.inspectHealth':
      return services.requirements.inspectHealth(req.payload.requirementId)
    case 'requirement.inspectChanges':
      return services.delivery.inspectChanges(req.payload.requirementId)
    case 'task.list':
      return services.tasks.listTasks(req.payload)
    case 'task.upsert':
      return services.tasks.upsertTasks(req.payload)
    case 'task.delete':
      return services.tasks.deleteTask(req.payload)
    case 'task.handoff':
      return services.tasks.handoffTask(req.payload)
    case 'task.dispatch':
      return services.tasks.dispatchTasks(req.payload)
    case 'session.create':
      return services.requirements.createSession(req.payload)
    case 'session.bind':
      return services.requirements.bindOrUnbindSession(req.payload)
    case 'session.archive':
      return services.requirements.archiveSessions(
        req.payload.requirementId,
        req.payload.stopActivity !== undefined ? { stopActivity: req.payload.stopActivity } : undefined,
      )
    case 'session.unarchive':
      return services.requirements.unarchiveSessions(req.payload.requirementId, req.payload.batchId)
    case 'worktree.inspect':
      return services.requirements.inspectWorktrees(req.payload)
    case 'worktree.enable':
      return services.requirements.enableWorktreeMode(req.payload)
    case 'worktree.clean':
      return services.requirements.cleanWorktrees(req.payload)
    case 'artifacts.list':
      return services.artifacts.listArtifactsAndDiagrams(requireRequirement(services, req.payload.requirementId))
    case 'artifacts.read':
      return services.artifacts.readArtifact(
        requireRequirement(services, req.payload.requirementId),
        req.payload.relativePath,
      )
    case 'artifacts.create':
      return services.artifacts.createArtifact(
        requireRequirement(services, req.payload.requirementId),
        req.payload.relativePath,
        req.payload.content,
        req.payload.overwrite !== undefined ? { overwrite: req.payload.overwrite } : undefined,
      )
    case 'host.directories':
      return services.listHostDirectories()
    default: {
      const exhaustive: never = req
      throw createHubError(
        'bad-request',
        `Unsupported RPC action: ${String((exhaustive as { action?: unknown }).action)}`,
      )
    }
  }
}

/**
 * Validate an untrusted parsed RPC body via Schemastery, dispatch to `HubRuntimeServices`,
 * and map all failures deterministically via `toHubErrorPayload` (never message-regex guessing).
 */
export async function handleRpcRequest(
  rawBody: unknown,
  services: HubRuntimeServices,
): Promise<{ status: number; body: HubRpcResponse }> {
  try {
    const validated = validateRpcRequest(rawBody)
    const data = await dispatchHubRpc(services, validated)
    return {
      status: 200,
      body: { ok: true, data },
    }
  } catch (error: unknown) {
    const { status, error: payload } = toHubErrorPayload(error)
    return {
      status,
      body: { ok: false, error: payload },
    }
  }
}

function parseSinceRevFromRequest(request: Request): number | undefined {
  const headerValue = request.headers.get('last-event-id')
  let candidate = headerValue?.trim()

  if (candidate === undefined || candidate === '') {
    try {
      const url = new URL(request.url, 'http://localhost')
      candidate = url.searchParams.get('since')?.trim() ?? undefined
    } catch {
      candidate = undefined
    }
  }

  if (candidate === undefined || candidate === '') return undefined
  if (!/^-?\d+$/.test(candidate)) return undefined
  const parsed = Number(candidate)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

/**
 * Create a streaming Server-Sent Events `Response` for `GET /api/workspace-hub/events`.
 * - Sends an initial `connected` handshake frame.
 * - Replays buffered events (or `snapshot.reset` when out of window) from `Last-Event-ID` or `?since=<rev>`.
 * - Pushes live `HubEventBus` events and periodic `: ping` heartbeats.
 * - Cleans up subscriptions and timers immediately on `request.signal` abort or stream `cancel()`.
 */
export function createEventsResponse(
  request: Request,
  eventBus: HubEventBusLike,
  options: HubRouteOptions = {},
): Response {
  const encoder = new TextEncoder()
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? SSE_HEARTBEAT_INTERVAL_MS
  const sinceRev = parseSinceRevFromRequest(request)

  let closed = false
  let unsubscribe: (() => void) | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let onAbort: (() => void) | undefined
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined

  const cleanup = (closeController: boolean): void => {
    if (closed) return
    closed = true

    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
    if (unsubscribe !== undefined) {
      const disposeSub = unsubscribe
      unsubscribe = undefined
      try {
        disposeSub()
      } catch {
        // Ignore teardown errors during SSE unsubscribe.
      }
    }
    if (onAbort !== undefined) {
      request.signal.removeEventListener('abort', onAbort)
      onAbort = undefined
    }
    if (closeController && streamController !== undefined) {
      try {
        streamController.close()
      } catch {
        // Ignore error if stream is already closed or errored.
      }
    }
    streamController = undefined
  }

  const enqueueText = (text: string): void => {
    if (closed || streamController === undefined) return
    try {
      streamController.enqueue(encoder.encode(text))
    } catch {
      cleanup(false)
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      if (request.signal.aborted) {
        cleanup(true)
        return
      }

      // Synchronous handshake + replay + live subscribe prevents missing frames between replay and subscribe.
      enqueueText(formatSseEvent(eventBus.createConnectedEvent()))

      if (sinceRev !== undefined) {
        for (const event of eventBus.replaySince(sinceRev)) {
          enqueueText(formatSseEvent(event))
        }
      }

      if (closed) return

      unsubscribe = eventBus.subscribe((event) => {
        enqueueText(formatSseEvent(event))
      })

      if (heartbeatIntervalMs > 0) {
        heartbeatTimer = setInterval(() => {
          enqueueText(SSE_HEARTBEAT_COMMENT)
        }, heartbeatIntervalMs)
        if (typeof heartbeatTimer === 'object' && heartbeatTimer !== null && 'unref' in heartbeatTimer) {
          ;(heartbeatTimer as { unref?: () => void }).unref?.()
        }
      }

      onAbort = () => {
        cleanup(true)
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
    },
    cancel() {
      cleanup(false)
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    },
  })
}

/**
 * Register the 3 Workspace Hub V2 routes directly on a `connection.fetch` registry.
 */
export function registerHubRoutesOnFetch(
  fetchRegistry: DshConnectionFetchRegistryLike,
  services: HubRuntimeServices,
  options: HubRouteOptions = {},
): () => void {
  const disposeState = fetchRegistry.register({
    path: STATE_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(): Promise<Response> {
      try {
        const data = await services.getState()
        return jsonResponse({ ok: true, data }, 200)
      } catch (error: unknown) {
        const { status, error: payload } = toHubErrorPayload(error)
        return jsonResponse({ ok: false, error: payload }, status)
      }
    },
  })

  const disposeRpc = fetchRegistry.register({
    path: RPC_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request: Request): Promise<Response> {
      let rawBody: unknown
      try {
        rawBody = await request.json()
      } catch {
        return jsonResponse(
          { ok: false, error: { code: 'bad-request', message: 'Invalid JSON request body' } },
          400,
        )
      }

      const { status, body } = await handleRpcRequest(rawBody, services)
      return jsonResponse(body, status)
    },
  })

  const disposeEvents = fetchRegistry.register({
    path: EVENTS_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request: Request): Promise<Response> {
      return createEventsResponse(request, services.eventBus, options)
    },
  })

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of [disposeEvents, disposeRpc, disposeState]) {
      void Promise.resolve()
        .then(() => dispose())
        .catch(() => {})
    }
  }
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
 * Mount DSH 0.4 owner-authenticated `/api/workspace-hub/{rpc,state,events}` routes
 * via `ctx.inject(['connection'], ...)` (compatible with both Web HTTP and Electron IPC).
 */
export function registerHubRoutes(
  ctx: DshHostContextLike,
  services: HubRuntimeServices,
  options: HubRouteOptions = {},
): () => void {
  let disposed = false
  const activeDisposers = new Set<() => void>()

  const injectHandle = ctx.inject(['connection'], (connCtx) => {
    if (disposed) return
    const connection = connCtx.get('connection') as { fetch?: DshConnectionFetchRegistryLike } | undefined
    if (connection?.fetch === undefined) return

    const disposeRoutes = registerHubRoutesOnFetch(connection.fetch, services, options)
    const cleanup = (): void => {
      activeDisposers.delete(cleanup)
      disposeRoutes()
    }

    activeDisposers.add(cleanup)
    connCtx.effect(() => cleanup, 'workspace-hub: connection fetch routes')
  })

  return () => {
    if (disposed) return
    disposed = true
    for (const cleanup of [...activeDisposers]) {
      try {
        cleanup()
      } catch {
        // Ignore teardown errors during route disposal.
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
