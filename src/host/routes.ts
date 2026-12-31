import { RPC_PATH, STATE_PATH, type HubRpcRequest, type HubRpcResponse } from '../types.ts'
import { SessionOwnershipConflictError } from '../store.ts'
import type { HubController } from './hub-controller.ts'
import { WorktreeServiceUnavailableError } from './worktree-bridge.ts'

export interface ConnectionFetchRouteLike {
  readonly path: string
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
  readonly requestBody: 'buffered' | 'streaming'
  readonly fetch: (request: Request) => Promise<Response>
}

export interface ConnectionFetchRegistryLike {
  register(route: ConnectionFetchRouteLike): () => Promise<void> | void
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

function classifyError(error: unknown): { code: string; message: string; status: number } {
  if (error instanceof SessionOwnershipConflictError) {
    return { code: 'session-ownership-conflict', message: error.message, status: 409 }
  }
  if (error instanceof WorktreeServiceUnavailableError) {
    return { code: 'worktree-service-unavailable', message: error.message, status: 503 }
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/not found/i.test(message)) {
    return { code: 'not-found', message, status: 404 }
  }
  if (/escapes root directory|already exists|must not be empty|required/i.test(message)) {
    return { code: 'bad-request', message, status: 400 }
  }
  return { code: 'internal-error', message, status: 500 }
}

export async function dispatchHubRpc(controller: HubController, req: HubRpcRequest): Promise<unknown> {
  switch (req.action) {
    case 'state.get':
      return controller.getState()
    case 'panel.create':
      return controller.createPanel(req.payload)
    case 'panel.update':
      return controller.updatePanel(req.payload)
    case 'panel.delete':
      return controller.deletePanel(req.payload.panelId)
    case 'panel.discussionSession':
      return controller.createPanelDiscussionSession(req.payload.panelId, req.payload.title)
    case 'requirement.create':
      return controller.createRequirement(req.payload)
    case 'requirement.update':
      return controller.updateRequirement(req.payload)
    case 'requirement.rebuildWorkspace':
      return controller.rebuildRequirementWorkspace(req.payload.requirementId)
    case 'session.create':
      return controller.createRequirementSession(req.payload)
    case 'session.bind':
      return controller.bindOrUnbindSession(req.payload)
    case 'session.archive':
      return controller.archiveRequirementSessions(req.payload.requirementId, {
        ...(req.payload.stopActivity !== undefined ? { stopActivity: req.payload.stopActivity } : {}),
      })
    case 'session.unarchive':
      return controller.unarchiveRequirementSessions(req.payload.requirementId, req.payload.batchId)
    case 'worktree.inspect':
      return controller.inspectWorktrees(req.payload)
    case 'worktree.enable':
      return controller.enableWorktreeMode(req.payload)
    case 'worktree.clean':
      return controller.cleanWorktrees(req.payload)
    case 'artifacts.list':
      return controller.listArtifactsAndDiagrams(req.payload.requirementId)
    case 'artifacts.read':
      return controller.readArtifact(req.payload.requirementId, req.payload.relativePath)
    case 'artifacts.create':
      return controller.createArtifact(req.payload.requirementId, req.payload.relativePath, req.payload.content)
    case 'host.directories':
      return controller.listHostDirectories()
    default: {
      const exhaustive: never = req
      throw new Error(`Unsupported RPC action: ${String((exhaustive as { action?: unknown }).action)}`)
    }
  }
}

/**
 * Mount DSH 0.4 shared `/api` Fetch routes via `ctx.connection.fetch.register`.
 * Automatically enforces owner-only access and works uniformly across Web HTTP and Electron IPC.
 */
export function registerWorkspaceHubRoutes(
  fetchRegistry: ConnectionFetchRegistryLike,
  controller: HubController,
): () => void {
  const disposeState = fetchRegistry.register({
    path: STATE_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(): Promise<Response> {
      try {
        const data = await controller.getState()
        return jsonResponse({ ok: true, data })
      } catch (error: unknown) {
        const { code, message, status } = classifyError(error)
        return jsonResponse({ ok: false, error: { code, message } }, status)
      }
    },
  })

  const disposeRpc = fetchRegistry.register({
    path: RPC_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request: Request): Promise<Response> {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return jsonResponse({ ok: false, error: { code: 'bad-request', message: 'Invalid JSON request body' } }, 400)
      }

      if (typeof body !== 'object' || body === null || typeof (body as { action?: unknown }).action !== 'string') {
        return jsonResponse({ ok: false, error: { code: 'bad-request', message: 'RPC request requires a string "action"' } }, 400)
      }

      try {
        const data = await dispatchHubRpc(controller, body as HubRpcRequest)
        return jsonResponse({ ok: true, data })
      } catch (error: unknown) {
        const { code, message, status } = classifyError(error)
        return jsonResponse({ ok: false, error: { code, message } }, status)
      }
    },
  })

  return () => {
    void Promise.resolve(disposeRpc()).catch(() => {})
    void Promise.resolve(disposeState()).catch(() => {})
  }
}
