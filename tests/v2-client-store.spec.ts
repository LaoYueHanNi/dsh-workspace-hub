import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EVENTS_ROUTE,
  HubRpcError,
  RPC_ROUTE,
  buildSessionFileAddress,
  callHubRpc,
  getTransportFetch,
  subscribeHubEvents,
  type HubConnectionState,
} from '../src/client/api.ts'
import { createTranslator, en, zh } from '../src/client/locales.ts'
import {
  HubClientStore,
  computeSessionLiveStatus,
  type DshSessionStatusLike,
  type DshSessionStatusServiceLike,
  type HubRpcInvoker,
} from '../src/client/store/hub-store.ts'
import {
  HUB_SCHEMA_VERSION,
  type HubDomainEvent,
  type HubStateSnapshot,
  type ManagedSessionRecord,
  type ProductPanel,
  type Requirement,
  type RequirementTaskSummary,
  type SessionArchiveBatch,
  type SessionRuntimeInfo,
  type WorkTaskView,
} from '../src/shared/types.ts'

function makeSummary(overrides: Partial<RequirementTaskSummary> = {}): RequirementTaskSummary {
  return {
    total: 0,
    pending: 0,
    ready: 0,
    inProgress: 0,
    done: 0,
    blocked: 0,
    canceled: 0,
    ...overrides,
  }
}

function makePanel(id: string, name: string): ProductPanel {
  return {
    id,
    name,
    panelRoot: `/panels/${id}`,
    projects: [],
    namingRule: '',
    wipLimit: 3,
    createdAt: 1000,
    updatedAt: 1000,
  }
}

function makeRequirement(
  id: string,
  panelId: string,
  status: Requirement['status'] = 'in_progress',
): Requirement {
  return {
    id,
    panelId,
    title: `Requirement ${id}`,
    status,
    dirPath: `/panels/${panelId}/${id}`,
    workspaceId: `ws-${id}`,
    projects: [],
    worktreeMode: { enabled: false },
    planArtifacts: [],
    createdAt: 1000,
    updatedAt: 1000,
  }
}

function makeSessionRecord(
  sessionId: string,
  panelId: string,
  requirementId?: string,
  role: ManagedSessionRecord['role'] = 'coordinator',
): ManagedSessionRecord {
  return {
    sessionId,
    scope: requirementId !== undefined ? 'requirement' : 'panel-discussion',
    panelId,
    ...(requirementId !== undefined ? { requirementId } : {}),
    role,
    source: 'hub-ui',
    boundAt: 1000,
  }
}

function makeRuntime(
  sessionId: string,
  overrides: Partial<SessionRuntimeInfo> = {},
): SessionRuntimeInfo {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    archived: false,
    pinned: false,
    active: false,
    existsInHost: true,
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<HubStateSnapshot> = {}): HubStateSnapshot {
  return {
    version: HUB_SCHEMA_VERSION,
    rev: 1,
    panels: [makePanel('panel-1', 'Panel One')],
    requirements: [makeRequirement('req-1', 'panel-1', 'in_progress')],
    taskSummaries: { 'req-1': makeSummary() },
    sessions: {},
    archiveBatches: [],
    sessionRuntime: {},
    unboundSessions: [],
    repoCollisions: [],
    capabilities: {
      gitWorktreeAvailable: true,
      windowsSandboxRestricted: false,
      promptDispatchAvailable: true,
      workspaceChangesAvailable: true,
      commandsAvailable: true,
    },
    ...overrides,
  }
}

function makeTaskView(id: string, requirementId: string, status: WorkTaskView['status'] = 'pending'): WorkTaskView {
  return {
    id,
    requirementId,
    revision: 1,
    title: `Task ${id}`,
    status,
    blockedBy: [],
    writeScopes: [],
    acceptanceCriteria: [],
    sessionIds: [],
    createdAt: 1000,
    updatedAt: 1000,
    ready: status === 'pending',
    unresolvedBlockers: [],
    canceledBlockers: [],
    writeScopeWarnings: [],
  }
}

function makeChunkedSseResponse(chunks: Uint8Array[]): Response {
  let idx = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx]!)
        idx += 1
      } else {
        controller.close()
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

afterEach(() => {
  vi.useRealTimers()
  delete (globalThis as { __DSH_TRANSPORT__?: unknown }).__DSH_TRANSPORT__
})

describe('api.ts: RPC client & Electron transport bridge', () => {
  it('prefers globalThis.__DSH_TRANSPORT__.fetch when present', async () => {
    const transportFetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch

    ;(globalThis as { __DSH_TRANSPORT__?: { fetch: typeof fetch } }).__DSH_TRANSPORT__ = {
      fetch: transportFetch,
    }

    expect(getTransportFetch()).toBe(transportFetch)
    const dirs = await callHubRpc('host.directories')
    expect(dirs).toEqual([])
    expect(transportFetch).toHaveBeenCalledWith(
      RPC_ROUTE,
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('throws structured HubRpcError with code, status, and details', async () => {
    const fakeFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'task-cycle-detected',
            message: 'Cycle detected',
            details: { cyclePath: ['T-1', 'T-2', 'T-1'] },
          },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch

    await expect(
      callHubRpc('task.upsert', { requirementId: 'req-1', items: [] }, { fetchImpl: fakeFetch }),
    ).rejects.toMatchObject({
      name: 'HubRpcError',
      code: 'task-cycle-detected',
      status: 409,
      message: 'Cycle detected',
      details: { cyclePath: ['T-1', 'T-2', 'T-1'] },
    })

    try {
      await callHubRpc('task.upsert', { requirementId: 'req-1', items: [] }, { fetchImpl: fakeFetch })
    } catch (err) {
      expect(err).toBeInstanceOf(HubRpcError)
    }
  })

  it('builds session file resource addresses consistently', () => {
    expect(buildSessionFileAddress('sess 1', 'E:\\repo\\docs\\prd.md')).toBe(
      'dsh-resource://file/session/sess%201/E:/repo/docs/prd.md',
    )
  })
})

describe('api.ts: subscribeHubEvents streaming SSE parser & reconnect', () => {
  it('parses UTF-8 split across chunks, multi-frame chunks, CRLF boundaries, and ignores : ping comments', async () => {
    const encoder = new TextEncoder()
    const event1: HubDomainEvent = {
      rev: 10,
      timestamp: 100,
      kind: 'panel.changed',
      panel: makePanel('panel-zh', '中文产品面板🚀'),
    }
    const event2: HubDomainEvent = {
      rev: 11,
      timestamp: 101,
      kind: 'capabilities.changed',
      capabilities: {
        gitWorktreeAvailable: false,
        windowsSandboxRestricted: true,
        promptDispatchAvailable: false,
        workspaceChangesAvailable: false,
        commandsAvailable: false,
      },
    }

    const fullPayload = encoder.encode(
      `: ping\r\n\r\n`
      + `id: 10\r\nevent: hub\r\ndata: ${JSON.stringify(event1)}\r\n\r\n`
      + `: keepalive comment\n\n`
      + `id: 11\nevent: hub\ndata: ${JSON.stringify(event2)}\n\n`,
    )

    // Intentionally slice inside multi-byte UTF-8 sequence ("中文产品面板🚀") and across \r\n boundaries.
    const splitPoints = [12, 56, 58, 60, 62, 110, fullPayload.length]
    const chunks: Uint8Array[] = []
    let prev = 0
    for (const pt of splitPoints) {
      if (pt > prev && pt <= fullPayload.length) {
        chunks.push(fullPayload.slice(prev, pt))
        prev = pt
      }
    }

    let callCount = 0
    const fakeFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1
      if (callCount === 1) {
        return makeChunkedSseResponse(chunks)
      }
      // Keep second connection open until aborted by disposer.
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              controller.close()
            })
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }) as unknown as typeof fetch

    const received: HubDomainEvent[] = []
    const states: HubConnectionState[] = []

    const dispose = subscribeHubEvents({
      fetchImpl: fakeFetch,
      backoffMs: [10, 20],
      onEvent: ev => received.push(ev),
      onConnectionChange: st => states.push(st),
    })

    await vi.waitFor(() => {
      expect(received).toHaveLength(2)
    })

    expect(received[0]).toEqual(event1)
    expect(received[1]).toEqual(event2)
    expect(states).toContain('connecting')
    expect(states).toContain('open')

    dispose()
    expect(states[states.length - 1]).toBe('closed')
  })

  it('reconnects with Last-Event-ID and ?since= using exponential backoff and stops cleanly on dispose', async () => {
    vi.useFakeTimers()

    const encoder = new TextEncoder()
    const requests: Array<{ url: string; lastEventId: string | null; signal?: AbortSignal | null }> = []
    let attempt = 0

    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      requests.push({
        url: String(input),
        lastEventId: headers.get('last-event-id'),
        signal: init?.signal ?? null,
      })
      attempt += 1

      if (attempt === 1) {
        const frame = encoder.encode(
          `id: 42\nevent: hub\ndata: ${JSON.stringify({ rev: 42, timestamp: 1, kind: 'connected' })}\n\n`,
        )
        return makeChunkedSseResponse([frame])
      }
      if (attempt === 2) {
        // Simulate server failure to trigger second backoff step.
        return new Response('unavailable', { status: 503 })
      }
      // Third attempt stays open until disposed.
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.close()
              } catch {
                // Ignore already closed controller.
              }
            })
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }) as unknown as typeof fetch

    const states: HubConnectionState[] = []
    const dispose = subscribeHubEvents({
      sinceRev: 5,
      fetchImpl: fakeFetch,
      backoffMs: [500, 1000, 2000],
      onEvent: () => {},
      onConnectionChange: st => states.push(st),
    })

    await flushMicrotasks()
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe(`${EVENTS_ROUTE}?since=5`)
    expect(requests[0]?.lastEventId).toBe('5')

    // Stream 1 ended after receiving rev 42 -> should reconnect after 500ms with since=42.
    await vi.advanceTimersByTimeAsync(499)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()

    expect(requests).toHaveLength(2)
    expect(requests[1]?.url).toBe(`${EVENTS_ROUTE}?since=42`)
    expect(requests[1]?.lastEventId).toBe('42')

    // Attempt 2 returned 503 -> should back off 1000ms.
    await vi.advanceTimersByTimeAsync(999)
    expect(requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()

    expect(requests).toHaveLength(3)
    expect(requests[2]?.lastEventId).toBe('42')
    expect(requests[2]?.signal?.aborted).toBe(false)

    // Dispose must abort active request and prevent any further reconnects.
    dispose()
    expect(requests[2]?.signal?.aborted).toBe(true)
    expect(states[states.length - 1]).toBe('closed')

    await vi.advanceTimersByTimeAsync(10_000)
    expect(requests).toHaveLength(3)
  })
})

describe('HubClientStore: incremental events, snapshot.reset, status bridge & blank filtering', () => {
  it('maintains strict getSnapshot() referential stability when state does not change', async () => {
    const initial = makeSnapshot()
    const rpc = vi.fn(async () => initial) as unknown as HubRpcInvoker
    const store = new HubClientStore({ rpc })

    const before = store.getSnapshot()
    expect(store.getSnapshot()).toBe(before)

    await store.refresh()
    const afterRefresh = store.getSnapshot()
    expect(afterRefresh).not.toBe(before)
    expect(store.getSnapshot()).toBe(afterRefresh)

    // Selecting already-selected panel / active view must not allocate a new snapshot.
    const listener = vi.fn()
    store.subscribe(listener)
    store.selectPanel('panel-1')
    store.setActiveView('kanban')
    store.applyDomainEvent({ rev: 1, timestamp: 2000, kind: 'connected' })

    expect(store.getSnapshot()).toBe(afterRefresh)
    expect(listener).not.toHaveBeenCalled()
  })

  it('merges all incremental domain events cleanly', async () => {
    const initial = makeSnapshot({
      unboundSessions: [makeRuntime('s-1')],
    })
    const rpc = vi.fn(async () => initial) as unknown as HubRpcInvoker
    const store = new HubClientStore({ rpc })
    await store.refresh()

    // panel.changed
    const panel2 = makePanel('panel-2', 'Panel Two')
    store.applyDomainEvent({ rev: 2, timestamp: 2000, kind: 'panel.changed', panel: panel2 })
    expect(store.getSnapshot().snapshot?.panels.map(p => p.id)).toEqual(['panel-1', 'panel-2'])

    // requirement.changed
    const req2 = makeRequirement('req-2', 'panel-2', 'shaping')
    const req2Summary = makeSummary({ total: 2, pending: 2, ready: 1 })
    const collisions = [{ repoPath: '/repos/api', projectName: 'api', requirementIds: ['req-1', 'req-2'] }]
    store.applyDomainEvent({
      rev: 3,
      timestamp: 2001,
      kind: 'requirement.changed',
      requirement: req2,
      taskSummary: req2Summary,
      repoCollisions: collisions,
    })
    expect(store.getSnapshot().snapshot?.requirements.map(r => r.id)).toEqual(['req-1', 'req-2'])
    expect(store.getSnapshot().snapshot?.taskSummaries['req-2']).toEqual(req2Summary)
    expect(store.getSnapshot().snapshot?.repoCollisions).toEqual(collisions)

    // tasks.changed
    const tasks = [makeTaskView('T-1', 'req-2', 'in_progress')]
    const nextSummary = makeSummary({ total: 1, inProgress: 1 })
    store.applyDomainEvent({
      rev: 4,
      timestamp: 2002,
      kind: 'tasks.changed',
      requirementId: 'req-2',
      tasks,
      summary: nextSummary,
    })
    expect(store.getSnapshot().tasksByRequirement['req-2']).toEqual(tasks)
    expect(store.getSnapshot().snapshot?.taskSummaries['req-2']).toEqual(nextSummary)

    // session.changed (also removes from unboundSessions)
    const rec = makeSessionRecord('s-1', 'panel-2', 'req-2')
    const rt = makeRuntime('s-1', { active: true })
    store.applyDomainEvent({
      rev: 5,
      timestamp: 2003,
      kind: 'session.changed',
      record: rec,
      runtime: rt,
    })
    expect(store.getSnapshot().snapshot?.sessions['s-1']).toEqual(rec)
    expect(store.getSnapshot().snapshot?.sessionRuntime['s-1']).toEqual(rt)
    expect(store.getSnapshot().snapshot?.unboundSessions).toEqual([])

    // archive.changed syncs archived & pinned flags onto sessionRuntime immediately
    const batch: SessionArchiveBatch = {
      id: 'batch-1',
      requirementId: 'req-2',
      sessionIds: ['s-1'],
      pinnedSessionIds: ['s-1'],
      createdAt: 2004,
    }
    store.applyDomainEvent({ rev: 6, timestamp: 2004, kind: 'archive.changed', batch })
    expect(store.getSnapshot().snapshot?.archiveBatches).toEqual([batch])
    expect(store.getSnapshot().snapshot?.sessionRuntime['s-1']?.archived).toBe(true)
    expect(store.getSnapshot().snapshot?.sessionRuntime['s-1']?.pinned).toBe(false)

    // Reverted archive batch restores archived=false & pinned=true immediately
    const revertedBatch: SessionArchiveBatch = { ...batch, revertedAt: 20045 }
    store.applyDomainEvent({ rev: 6, timestamp: 20045, kind: 'archive.changed', batch: revertedBatch })
    expect(store.getSnapshot().snapshot?.sessionRuntime['s-1']?.archived).toBe(false)
    expect(store.getSnapshot().snapshot?.sessionRuntime['s-1']?.pinned).toBe(true)

    // Binding an unbound session without explicit runtime payload preserves its unbound runtime metadata
    store.applyDomainEvent({
      rev: 6,
      timestamp: 20046,
      kind: 'session.changed',
      record: makeSessionRecord('s-unbound-keep', 'panel-2', 'req-2'),
    })
    expect(store.getSnapshot().snapshot?.sessions['s-unbound-keep']).toBeDefined()

    // capabilities.changed
    store.applyDomainEvent({
      rev: 7,
      timestamp: 2005,
      kind: 'capabilities.changed',
      capabilities: {
        gitWorktreeAvailable: false,
        windowsSandboxRestricted: true,
        promptDispatchAvailable: true,
        workspaceChangesAvailable: false,
        commandsAvailable: true,
      },
    })
    expect(store.getSnapshot().snapshot?.capabilities.gitWorktreeAvailable).toBe(false)
    expect(store.getSnapshot().snapshot?.capabilities.windowsSandboxRestricted).toBe(true)

    // session.removed
    store.applyDomainEvent({ rev: 8, timestamp: 2006, kind: 'session.removed', sessionIds: ['s-1'] })
    expect(store.getSnapshot().snapshot?.sessions['s-1']).toBeUndefined()
    expect(store.getSnapshot().snapshot?.sessionRuntime['s-1']).toBeUndefined()

    // requirement.deleted (also resets selectedRequirementId & requirement view)
    store.selectRequirement('req-2')
    store.setActiveView('requirement')
    store.applyDomainEvent({
      rev: 9,
      timestamp: 2007,
      kind: 'requirement.deleted',
      requirementId: 'req-2',
      unboundSessionIds: [],
      repoCollisions: [],
    })
    expect(store.getSnapshot().selectedRequirementId).toBeNull()
    expect(store.getSnapshot().activeView).toBe('kanban')
    expect(store.getSnapshot().tasksByRequirement['req-2']).toBeUndefined()

    // panel.deleted
    store.applyDomainEvent({
      rev: 10,
      timestamp: 2008,
      kind: 'panel.deleted',
      panelId: 'panel-2',
      deletedRequirementIds: [],
      unboundSessionIds: [],
    })
    expect(store.getSnapshot().snapshot?.panels.map(p => p.id)).toEqual(['panel-1'])
    expect(store.getSnapshot().selectedPanelId).toBe('panel-1')
  })

  it('throttles snapshot.reset into a single full refresh()', async () => {
    vi.useFakeTimers()
    let rev = 1
    const rpc = vi.fn(async () => makeSnapshot({ rev: rev++ })) as unknown as HubRpcInvoker
    const store = new HubClientStore({ rpc, resetThrottleMs: 100 })
    await store.refresh()
    expect(rpc).toHaveBeenCalledTimes(1)

    store.applyDomainEvent({ rev: 50, timestamp: 1, kind: 'snapshot.reset' })
    store.applyDomainEvent({ rev: 51, timestamp: 2, kind: 'snapshot.reset' })
    store.applyDomainEvent({ rev: 52, timestamp: 3, kind: 'snapshot.reset' })

    await vi.advanceTimersByTimeAsync(99)
    expect(rpc).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('computes live status priorities accurately and clears dshStatuses on unbind', () => {
    const base: DshSessionStatusLike = {
      running: false,
      pendingInteraction: undefined,
      completionUnread: false,
      completionFailed: false,
    }

    expect(
      computeSessionLiveStatus(
        { ...base, pendingInteraction: { kind: 'approval' }, completionFailed: true, running: true, completionUnread: true },
        makeRuntime('s', { active: true }),
      ),
    ).toBe('attention')

    expect(
      computeSessionLiveStatus(
        { ...base, completionFailed: true, running: true, completionUnread: true },
        makeRuntime('s', { active: true }),
      ),
    ).toBe('failed')

    expect(
      computeSessionLiveStatus({ ...base, running: true, completionUnread: true }),
    ).toBe('running')

    expect(
      computeSessionLiveStatus(undefined, makeRuntime('s', { active: true }), false),
    ).toBe('running')

    // S-2: when bound to DSH sessionStatus, never fall back to host runtime.active.
    expect(
      computeSessionLiveStatus(
        { ...base, running: false, completionUnread: true },
        makeRuntime('s', { active: true }),
        true,
      ),
    ).toBe('unread')

    expect(
      computeSessionLiveStatus(undefined, makeRuntime('s', { active: true }), true),
    ).toBe('idle')

    expect(
      computeSessionLiveStatus({ ...base, completionUnread: true }),
    ).toBe('unread')

    expect(computeSessionLiveStatus(base, makeRuntime('s'))).toBe('idle')

    // Bridge lifecycle
    let currentMap = new Map<string, DshSessionStatusLike>([
      ['s-1', { ...base, pendingInteraction: { id: 'req' } }],
    ])
    const listeners = new Set<() => void>()
    const service: DshSessionStatusServiceLike = {
      getSnapshot: () => currentMap,
      subscribe: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    }

    const store = new HubClientStore()
    const dispose = store.bindDshSessionStatus(service)
    expect(store.getSessionLiveStatus('s-1')).toBe('attention')

    currentMap = new Map([['s-1', { ...base, completionUnread: true }]])
    for (const fn of listeners) fn()
    expect(store.getSessionLiveStatus('s-1')).toBe('unread')

    dispose()
    expect(store.getSnapshot().dshStatuses.size).toBe(0)
    expect(store.getSessionLiveStatus('s-1')).toBe('idle')
  })

  it('AttentionSummary consistently filters out blank === true sessions across all requirement states (regression #2)', async () => {
    const snapshot = makeSnapshot({
      panels: [makePanel('panel-1', 'P1'), makePanel('panel-2', 'P2')],
      requirements: [
        makeRequirement('req-active', 'panel-1', 'in_progress'),
        makeRequirement('req-done', 'panel-1', 'completed'),
        makeRequirement('req-canceled', 'panel-1', 'canceled'),
        makeRequirement('req-other', 'panel-2', 'in_progress'),
      ],
      sessions: {
        's-blank-active': makeSessionRecord('s-blank-active', 'panel-1', 'req-active'),
        's-blank-done': makeSessionRecord('s-blank-done', 'panel-1', 'req-done'),
        's-blank-canceled': makeSessionRecord('s-blank-canceled', 'panel-1', 'req-canceled'),
        's-real-attention': makeSessionRecord('s-real-attention', 'panel-1', 'req-active'),
        's-real-failed': makeSessionRecord('s-real-failed', 'panel-1', 'req-done'),
        's-real-running': makeSessionRecord('s-real-running', 'panel-1', 'req-active'),
        's-real-unread': makeSessionRecord('s-real-unread', 'panel-1', 'req-canceled'),
        's-other-panel': makeSessionRecord('s-other-panel', 'panel-2', 'req-other'),
      },
      sessionRuntime: {
        's-blank-active': makeRuntime('s-blank-active', { blank: true, active: true }),
        's-blank-done': makeRuntime('s-blank-done', { blank: true, active: true }),
        's-blank-canceled': makeRuntime('s-blank-canceled', { blank: true, active: true }),
        's-real-attention': makeRuntime('s-real-attention', { blank: false }),
        's-real-failed': makeRuntime('s-real-failed', { blank: false }),
        's-real-running': makeRuntime('s-real-running', { blank: false, active: true }),
        's-real-unread': makeRuntime('s-real-unread', { blank: false }),
        's-other-panel': makeRuntime('s-other-panel', { blank: false, active: true }),
      },
      repoCollisions: [
        { repoPath: '/repo/a', projectName: 'a', requirementIds: ['req-active', 'req-done'] },
        { repoPath: '/repo/b', projectName: 'b', requirementIds: ['req-other'] },
      ],
    })

    const rpc = vi.fn(async () => snapshot) as unknown as HubRpcInvoker
    const store = new HubClientStore({ rpc })
    await store.refresh()

    const statusMap = new Map<string, DshSessionStatusLike>([
      ['s-blank-active', { running: true, pendingInteraction: { id: 1 }, completionUnread: false, completionFailed: false }],
      ['s-blank-done', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: true }],
      ['s-blank-canceled', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
      ['s-real-attention', { running: false, pendingInteraction: { id: 2 }, completionUnread: false, completionFailed: false }],
      ['s-real-failed', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: true }],
      ['s-real-running', { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
      ['s-real-unread', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
      ['s-other-panel', { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
    ])
    store.bindDshSessionStatus({
      getSnapshot: () => statusMap,
      subscribe: () => () => {},
    })

    const panel1Summary = store.getAttentionSummary('panel-1')
    expect(panel1Summary.attentionSessions.map(s => s.sessionId)).toEqual(['s-real-attention'])
    expect(panel1Summary.failedSessions.map(s => s.sessionId)).toEqual(['s-real-failed'])
    expect(panel1Summary.runningSessions.map(s => s.sessionId)).toEqual(['s-real-running'])
    expect(panel1Summary.unreadSessions.map(s => s.sessionId)).toEqual(['s-real-unread'])
    expect(panel1Summary.repoCollisions.map(c => c.projectName)).toEqual(['a'])

    // Global summary includes panel-2 running session and collision, still excluding all blank drafts.
    const allSummary = store.getAttentionSummary()
    expect(allSummary.runningSessions.map(s => s.sessionId).sort()).toEqual(['s-other-panel', 's-real-running'])
    expect(allSummary.attentionSessions.map(s => s.sessionId)).toEqual(['s-real-attention'])
    expect(allSummary.failedSessions.map(s => s.sessionId)).toEqual(['s-real-failed'])
    expect(allSummary.unreadSessions.map(s => s.sessionId)).toEqual(['s-real-unread'])
    expect(allSummary.repoCollisions).toHaveLength(2)
  })

  it('start() completes initial state.get before opening SSE subscription with sinceRev (M-4)', async () => {
    const order: string[] = []
    let resolveState!: (snap: HubStateSnapshot) => void
    const statePromise = new Promise<HubStateSnapshot>((resolve) => {
      resolveState = resolve
    })

    const rpc = vi.fn(async () => {
      order.push('state.get:start')
      const snap = await statePromise
      order.push('state.get:done')
      return snap
    }) as unknown as HubRpcInvoker

    let receivedSinceRev: number | undefined
    const subscribe = vi.fn((opts: { sinceRev?: number }) => {
      order.push('subscribe')
      receivedSinceRev = opts.sinceRev
      return () => {}
    })

    const store = new HubClientStore({ rpc, subscribe })
    const stop = store.start()
    await flushMicrotasks()

    // Subscribe must NOT be called until initial state.get resolves.
    expect(order).toEqual(['state.get:start'])
    expect(subscribe).not.toHaveBeenCalled()

    resolveState(makeSnapshot({ rev: 17 }))
    await flushMicrotasks()

    expect(order).toEqual(['state.get:start', 'state.get:done', 'subscribe'])
    expect(receivedSinceRev).toBe(17)
    stop()
  })
})

describe('locales.ts & locale/*.json key parity', () => {
  it('keeps zh, en, locale/zh.json, and locale/en.json 100% key-aligned', () => {
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    expect(enKeys).toEqual(zhKeys)

    const zhJson = JSON.parse(readFileSync(resolve('locale/zh.json'), 'utf8')) as Record<string, unknown>
    const enJson = JSON.parse(readFileSync(resolve('locale/en.json'), 'utf8')) as Record<string, unknown>

    expect(zhJson.meta).toBeDefined()
    expect(enJson.meta).toBeDefined()

    const zhJsonKeys = Object.keys(zhJson).filter(k => k !== 'meta').sort()
    const enJsonKeys = Object.keys(enJson).filter(k => k !== 'meta').sort()
    expect(zhJsonKeys).toEqual(zhKeys)
    expect(enJsonKeys).toEqual(zhKeys)

    const tZh = createTranslator(undefined, 'zh')
    const tEn = createTranslator(undefined, 'en')
    expect(tZh('attention.attention', { count: 3 })).toBe('3 个等你处理')
    expect(tEn('attention.attention', { count: 3 })).toBe('3 waiting')
  })
})
