import { describe, expect, it, vi } from 'vitest'
import type {
  DshConnectionFetchRouteLike,
  DshHostContextLike,
  HubRuntimeServices,
} from '../src/host/contracts.ts'
import { createHubError, HubDomainError } from '../src/host/errors.ts'
import { HubEventBus, SSE_HEARTBEAT_COMMENT } from '../src/host/event-bus.ts'
import {
  createEventsResponse,
  handleRpcRequest,
  registerHubRoutes,
} from '../src/host/routes.ts'
import {
  EVENTS_PATH,
  HUB_SCHEMA_VERSION,
  RPC_PATH,
  STATE_PATH,
  type HubStateSnapshot,
  type Requirement,
} from '../src/shared/types.ts'

function createMockServices(overrides: Partial<HubRuntimeServices> = {}): {
  services: HubRuntimeServices
  eventBus: HubEventBus
  calls: Array<{ method: string; args: unknown[] }>
} {
  const eventBus = new HubEventBus({ bufferSize: 3, now: () => 1000 })
  const calls: Array<{ method: string; args: unknown[] }> = []

  const sampleReq: Requirement = {
    id: 'req_1',
    panelId: 'panel_1',
    title: 'Sample Req',
    status: 'in_progress',
    dirPath: '/panels/p1/req_1',
    workspaceId: 'ws_1',
    projects: [],
    worktreeMode: { enabled: false },
    planArtifacts: [],
    createdAt: 1,
    updatedAt: 1,
  }

  const sampleState: HubStateSnapshot = {
    version: HUB_SCHEMA_VERSION,
    rev: 0,
    panels: [],
    requirements: [sampleReq],
    taskSummaries: {},
    sessions: {},
    archiveBatches: [],
    sessionRuntime: {},
    unboundSessions: [],
    repoCollisions: [],
    capabilities: {
      gitWorktreeAvailable: false,
      windowsSandboxRestricted: false,
      promptDispatchAvailable: false,
      workspaceChangesAvailable: false,
      commandsAvailable: false,
    },
  }

  const record = <T>(method: string, result: T) => async (...args: unknown[]): Promise<T> => {
    calls.push({ method, args })
    return result
  }

  const base = {
    registry: {
      storeDir: '/tmp/store',
      getSnapshot: () => ({
        version: HUB_SCHEMA_VERSION,
        panels: [],
        requirements: [sampleReq],
        sessions: {},
        archiveBatches: [],
      }),
    },
    eventBus,
    getState: record('getState', sampleState),
    listHostDirectories: () => {
      calls.push({ method: 'listHostDirectories', args: [] })
      return []
    },
    panels: {
      createPanel: record('panels.createPanel', { panel: { id: 'p1' }, warnings: [] }),
      updatePanel: record('panels.updatePanel', { panel: { id: 'p1' }, warnings: [] }),
      deletePanel: record('panels.deletePanel', { deletedRequirementIds: [], unboundSessionIds: [] }),
      createDiscussionSession: record('panels.createDiscussionSession', { sessionId: 's1', workspaceId: 'ws1' }),
    },
    requirements: {
      createRequirement: record('requirements.createRequirement', { requirement: sampleReq, tasks: [], warnings: [] }),
      updateRequirement: record('requirements.updateRequirement', { requirement: sampleReq, warnings: [] }),
      deleteRequirement: record('requirements.deleteRequirement', { deleted: true, unboundSessionIds: [] }),
      rebuildWorkspace: record('requirements.rebuildWorkspace', { requirement: sampleReq, warnings: [] }),
      inspectHealth: record('requirements.inspectHealth', {
        requirementId: 'req_1',
        workspaceExists: true,
        dirExists: true,
        unavailablePaths: [],
        checkedAt: 1,
      }),
      createSession: record('requirements.createSession', { sessionId: 's1', workspaceId: 'ws1' }),
      bindOrUnbindSession: record('requirements.bindOrUnbindSession', { action: 'bind' }),
      archiveSessions: record('requirements.archiveSessions', { archivedIds: [], skippedActive: [], errors: [] }),
      unarchiveSessions: record('requirements.unarchiveSessions', {
        batchId: 'b1',
        restoredIds: [],
        restoredPinnedIds: [],
      }),
      inspectWorktrees: record('requirements.inspectWorktrees', []),
      enableWorktreeMode: record('requirements.enableWorktreeMode', { requirement: sampleReq, warnings: [] }),
      cleanWorktrees: record('requirements.cleanWorktrees', {
        requirement: sampleReq,
        removedPaths: [],
        deletedFocusWorkspaceIds: [],
        warnings: [],
      }),
    },
    tasks: {
      listTasks: record('tasks.listTasks', { requirementId: 'req_1', tasks: [], summary: { total: 0 } }),
      upsertTasks: record('tasks.upsertTasks', { tasks: [], summary: { total: 0 }, warnings: [] }),
      deleteTask: record('tasks.deleteTask', { deleted: true, tasks: [], summary: { total: 0 } }),
      handoffTask: record('tasks.handoffTask', { task: {}, newlyReadyTasks: [], summary: { total: 0 } }),
      dispatchTasks: record('tasks.dispatchTasks', { dispatched: [], warnings: [] }),
    },
    delivery: {
      inspectChanges: record('delivery.inspectChanges', {
        requirementId: 'req_1',
        gitWorktreeAvailable: false,
        projects: [],
        sessionChanges: [],
        checkedAt: 1,
      }),
    },
    artifacts: {
      listArtifactsAndDiagrams: record('artifacts.listArtifactsAndDiagrams', { artifacts: [], diagrams: [] }),
      readArtifact: record('artifacts.readArtifact', {
        relativePath: 'a.md',
        absolutePath: '/panels/p1/req_1/a.md',
        content: 'hello',
        truncated: false,
      }),
      createArtifact: record('artifacts.createArtifact', {
        name: 'a.md',
        relativePath: 'a.md',
        absolutePath: '/panels/p1/req_1/a.md',
        isDirectory: false,
      }),
    },
    ...overrides,
  } as unknown as HubRuntimeServices

  return { services: base, eventBus, calls }
}

async function readChunkText(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const { value, done } = await reader.read()
  if (done || value === undefined) return ''
  return new TextDecoder().decode(value)
}

describe('V2 routes: Regression #4 (Schemastery 400 validation) & #5 (structured error codes)', () => {
  it('rejects malformed payloads, missing fields, invalid enums, and wrong types with 400 bad-request', async () => {
    const { services } = createMockServices()

    const invalidCases: unknown[] = [
      null,
      'not-an-object',
      {},
      { action: 'unknown.action', payload: {} },
      { action: 'panel.create', payload: { panelRoot: '/root' } }, // missing required name
      { action: 'panel.create', payload: { name: 'P', panelRoot: '/root', wipLimit: -1 } }, // negative wipLimit
      { action: 'requirement.update', payload: { requirementId: 'req_1', status: 'active' } }, // V1 status invalid in V2
      { action: 'task.upsert', payload: { requirementId: 'req_1', items: [] } }, // empty items array
      { action: 'task.upsert', payload: { requirementId: 'req_1', items: [{ id: 'T-1', expectedRevision: 1.5 }] } }, // non-integer revision
      { action: 'task.handoff', payload: { requirementId: 'req_1', taskId: 'T-1', status: 'pending', summary: 'x' } }, // invalid handoff status
      { action: 'task.dispatch', payload: { requirementId: 'req_1', taskIds: ['T-1'], autoPrompt: 'yes' } }, // wrong boolean type
      { action: 'session.bind', payload: { sessionId: 's1', action: 'bind' } }, // missing requirementId on bind
    ]

    for (const rawBody of invalidCases) {
      const res = await handleRpcRequest(rawBody, services)
      expect(res.status).toBe(400)
      expect(res.body.ok).toBe(false)
      if (!res.body.ok) {
        expect(res.body.error.code).toBe('bad-request')
      }
    }

    // Valid nullable clearing passes Schemastery validation and forwards explicit null.
    const validClear = await handleRpcRequest(
      {
        action: 'session.bind',
        payload: { requirementId: 'req_1', sessionId: 's1', action: 'bind', projectId: null, taskId: null },
      },
      services,
    )
    expect(validClear.status).toBe(200)
    expect(validClear.body.ok).toBe(true)
  })

  it('classifies HTTP status strictly by HubDomainError.code/httpStatus without English message regex guessing', async () => {
    const cases: Array<{ err: unknown; expectedStatus: number; expectedCode: string }> = [
      // Even though message contains "not found", explicit bad-request stays 400.
      { err: createHubError('bad-request', 'Resource not found in request payload'), expectedStatus: 400, expectedCode: 'bad-request' },
      { err: createHubError('not-found', 'Missing target'), expectedStatus: 404, expectedCode: 'not-found' },
      { err: createHubError('session-ownership-conflict', 'Already bound'), expectedStatus: 409, expectedCode: 'session-ownership-conflict' },
      { err: createHubError('task-revision-conflict', 'Stale rev', { expected: 1, actual: 2 }), expectedStatus: 409, expectedCode: 'task-revision-conflict' },
      { err: createHubError('task-cycle-detected', 'Cycle A->B->A'), expectedStatus: 409, expectedCode: 'task-cycle-detected' },
      { err: createHubError('worktree-branch-conflict', 'Branch busy'), expectedStatus: 409, expectedCode: 'worktree-branch-conflict' },
      { err: createHubError('worktree-service-unavailable', 'Plugin missing'), expectedStatus: 503, expectedCode: 'worktree-service-unavailable' },
      { err: createHubError('prompt-dispatch-unavailable', 'Prompt unsupported'), expectedStatus: 503, expectedCode: 'prompt-dispatch-unavailable' },
      // Untyped Error whose message says "not found" MUST still map to 500 internal-error (zero regex fallback!).
      { err: new Error('Target not found in unknown layer'), expectedStatus: 500, expectedCode: 'internal-error' },
      { err: new HubDomainError('internal-error', 500, 'Unexpected boom'), expectedStatus: 500, expectedCode: 'internal-error' },
    ]

    for (const tc of cases) {
      const { services } = createMockServices({
        getState: async () => {
          throw tc.err
        },
      })
      const res = await handleRpcRequest({ action: 'state.get' }, services)
      expect(res.status).toBe(tc.expectedStatus)
      expect(res.body.ok).toBe(false)
      if (!res.body.ok) {
        expect(res.body.error.code).toBe(tc.expectedCode)
      }
    }
  })

  it('dispatches all 27 V2 RPC actions and handles invalid JSON + GET /state on registered routes', async () => {
    const { services, calls } = createMockServices()
    const routes = new Map<string, DshConnectionFetchRouteLike>()
    const disposedPaths: string[] = []

    const fakeCtx = {
      get: (key: string) =>
        key === 'connection'
          ? {
              fetch: {
                register(route: DshConnectionFetchRouteLike) {
                  routes.set(route.path, route)
                  return () => {
                    disposedPaths.push(route.path)
                  }
                },
              },
            }
          : undefined,
      effect: (fn: () => (() => void) | void) => {
        const clean = fn()
        return () => {
          clean?.()
        }
      },
      inject: (deps: readonly string[], cb: (scope: DshHostContextLike) => void) => {
        if (deps.includes('connection')) cb(fakeCtx)
      },
    } as unknown as DshHostContextLike

    const dispose = registerHubRoutes(fakeCtx, services)
    expect([...routes.keys()].sort()).toEqual([EVENTS_PATH, RPC_PATH, STATE_PATH].sort())

    // Invalid JSON body on POST /rpc -> 400 bad-request.
    const badJsonResp = await routes.get(RPC_PATH)!.fetch(
      new Request(`http://localhost${RPC_PATH}`, {
        method: 'POST',
        body: '{invalid-json',
      }),
    )
    expect(badJsonResp.status).toBe(400)
    const badJsonData = await badJsonResp.json() as { ok: boolean; error: { code: string } }
    expect(badJsonData.ok).toBe(false)
    expect(badJsonData.error.code).toBe('bad-request')

    // GET /state shortcut returns ok: true snapshot.
    const stateResp = await routes.get(STATE_PATH)!.fetch(new Request(`http://localhost${STATE_PATH}`))
    expect(stateResp.status).toBe(200)
    const stateJson = await stateResp.json() as { ok: boolean; data: HubStateSnapshot }
    expect(stateJson.ok).toBe(true)
    expect(stateJson.data.version).toBe(HUB_SCHEMA_VERSION)

    // Verify all 27 actions route cleanly.
    const all27Requests: unknown[] = [
      { action: 'state.get' },
      { action: 'panel.create', payload: { name: 'P', panelRoot: '/r' } },
      { action: 'panel.update', payload: { panelId: 'p1', wipLimit: 4 } },
      { action: 'panel.delete', payload: { panelId: 'p1' } },
      { action: 'panel.discussionSession', payload: { panelId: 'p1' } },
      { action: 'requirement.create', payload: { panelId: 'p1', title: 'R', projectIds: [] } },
      { action: 'requirement.update', payload: { requirementId: 'req_1', status: 'in_review' } },
      { action: 'requirement.delete', payload: { requirementId: 'req_1' } },
      { action: 'requirement.rebuildWorkspace', payload: { requirementId: 'req_1' } },
      { action: 'requirement.inspectHealth', payload: { requirementId: 'req_1' } },
      { action: 'requirement.inspectChanges', payload: { requirementId: 'req_1' } },
      { action: 'task.list', payload: { requirementId: 'req_1' } },
      { action: 'task.upsert', payload: { requirementId: 'req_1', items: [{ title: 'T' }] } },
      { action: 'task.delete', payload: { requirementId: 'req_1', taskId: 'T-1' } },
      { action: 'task.handoff', payload: { requirementId: 'req_1', taskId: 'T-1', status: 'done', summary: 'ok' } },
      { action: 'task.dispatch', payload: { requirementId: 'req_1', taskIds: ['T-1'], autoPrompt: false } },
      { action: 'session.create', payload: { requirementId: 'req_1' } },
      { action: 'session.bind', payload: { requirementId: 'req_1', sessionId: 's1', action: 'bind' } },
      { action: 'session.archive', payload: { requirementId: 'req_1' } },
      { action: 'session.unarchive', payload: { requirementId: 'req_1' } },
      { action: 'worktree.inspect', payload: { mode: 'status', requirementId: 'req_1' } },
      { action: 'worktree.enable', payload: { requirementId: 'req_1', branchName: 'feat/x' } },
      { action: 'worktree.clean', payload: { requirementId: 'req_1', deleteManagedFocusWorkspaces: true } },
      { action: 'artifacts.list', payload: { requirementId: 'req_1' } },
      { action: 'artifacts.read', payload: { requirementId: 'req_1', relativePath: 'a.md' } },
      { action: 'artifacts.create', payload: { requirementId: 'req_1', relativePath: 'b.md', content: 'hi' } },
      { action: 'host.directories' },
    ]
    expect(all27Requests).toHaveLength(27)

    for (const body of all27Requests) {
      const res = await handleRpcRequest(body, services)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
    }
    expect(calls.length).toBeGreaterThanOrEqual(27)

    // Missing requirement on artifacts.list returns 404 not-found.
    const missingArtifactReq = await handleRpcRequest(
      { action: 'artifacts.list', payload: { requirementId: 'req_missing' } },
      services,
    )
    expect(missingArtifactReq.status).toBe(404)
    expect(missingArtifactReq.body.ok).toBe(false)

    dispose()
    await Promise.resolve()
    expect(disposedPaths).toHaveLength(3)
  })
})

describe('V2 SSE /api/workspace-hub/events stream', () => {
  it('sends connected handshake, pushes live events, emits heartbeat, and cleans up on AbortSignal', async () => {
    vi.useFakeTimers()
    try {
      const eventBus = new HubEventBus({ bufferSize: 5, now: () => 2000 })
      const controller = new AbortController()
      const request = new Request(`http://localhost${EVENTS_PATH}`, { signal: controller.signal })

      const response = createEventsResponse(request, eventBus, { heartbeatIntervalMs: 50 })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
      expect(response.headers.get('cache-control')).toBe('no-cache, no-transform')
      expect(response.headers.get('connection')).toBe('keep-alive')
      expect(eventBus.listenerCount).toBe(1)

      const reader = response.body!.getReader()

      // 1. Initial connected frame.
      const firstFrame = await readChunkText(reader)
      expect(firstFrame).toContain('id: 0\n')
      expect(firstFrame).toContain('event: hub\n')
      expect(firstFrame).toContain('"kind":"connected"')

      // 2. Live incremental event.
      eventBus.publish({ kind: 'session.removed', sessionIds: ['s_old'] })
      const liveFrame = await readChunkText(reader)
      expect(liveFrame).toContain('id: 1\n')
      expect(liveFrame).toContain('"kind":"session.removed"')
      expect(liveFrame).toContain('s_old')

      // 3. Heartbeat comment frame.
      vi.advanceTimersByTime(55)
      const heartbeat = await readChunkText(reader)
      expect(heartbeat).toBe(SSE_HEARTBEAT_COMMENT)

      // 4. AbortSignal closes stream and unsubscribes immediately (zero listener leak).
      controller.abort()
      expect(eventBus.listenerCount).toBe(0)
      const end = await reader.read()
      expect(end.done).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('replays missed events via Last-Event-ID / ?since and emits snapshot.reset when out of ring buffer window', async () => {
    const eventBus = new HubEventBus({ bufferSize: 2, now: () => 3000 })
    eventBus.publish({ kind: 'session.removed', sessionIds: ['s1'] }) // rev 1
    eventBus.publish({ kind: 'session.removed', sessionIds: ['s2'] }) // rev 2
    eventBus.publish({ kind: 'session.removed', sessionIds: ['s3'] }) // rev 3 (buffer holds rev 2, 3)

    // In-window replay via Last-Event-ID: 1 -> replays rev 2 and rev 3.
    const ac1 = new AbortController()
    const res1 = createEventsResponse(
      new Request(`http://localhost${EVENTS_PATH}`, {
        headers: { 'Last-Event-ID': '1' },
        signal: ac1.signal,
      }),
      eventBus,
      { heartbeatIntervalMs: 0 },
    )
    const r1 = res1.body!.getReader()
    const frames1 = [
      await readChunkText(r1),
      await readChunkText(r1),
      await readChunkText(r1),
    ].join('')
    expect(frames1).toContain('"kind":"connected"')
    expect(frames1).toContain('s2')
    expect(frames1).toContain('s3')
    expect(frames1).not.toContain('s1')
    ac1.abort()
    expect(eventBus.listenerCount).toBe(0)

    // Out-of-window replay via ?since=0 -> replays snapshot.reset.
    const ac2 = new AbortController()
    const res2 = createEventsResponse(
      new Request(`http://localhost${EVENTS_PATH}?since=0`, { signal: ac2.signal }),
      eventBus,
      { heartbeatIntervalMs: 0 },
    )
    const r2 = res2.body!.getReader()
    const frames2 = [await readChunkText(r2), await readChunkText(r2)].join('')
    expect(frames2).toContain('"kind":"connected"')
    expect(frames2).toContain('"kind":"snapshot.reset"')
    await r2.cancel()
    expect(eventBus.listenerCount).toBe(0)
  })
})
