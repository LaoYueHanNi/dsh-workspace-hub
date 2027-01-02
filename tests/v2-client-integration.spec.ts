import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as clientEntry from '../src/client/index.ts'
import { HubRpcError } from '../src/client/api.ts'
import { formatHubError, formatHubWarnings } from '../src/client/format-feedback.ts'
import { createTranslator, en, zh } from '../src/client/locales.ts'
import {
  HubClientStore,
  type DshSessionStatusLike,
  type DshSessionStatusServiceLike,
} from '../src/client/store/hub-store.ts'
import { AgentsMdSync } from '../src/host/agents-md.ts'
import { createAgentTools } from '../src/host/agent-tools.ts'
import { ArtifactsService } from '../src/host/artifacts.ts'
import { HubEventBus } from '../src/host/event-bus.ts'
import { createEventsResponse, handleRpcRequest } from '../src/host/routes.ts'
import { createHubRuntimeServices } from '../src/host/services/hub-runtime.ts'
import { RegistryStore } from '../src/host/storage/registry-store.ts'
import { TaskStore } from '../src/host/storage/task-store.ts'
import { normalizePath } from '../src/shared/naming.ts'
import { buildSessionTree, partitionRequirementSessionRoots } from '../src/shared/session-tree.ts'
import {
  EVENTS_PATH,
  type GitWorktreeBridgeService,
  type HubDomainEvent,
  type HubRpcAction,
  type HubRpcPayloadMap,
  type HubRpcResultMap,
  type ManagedSessionRecord,
  type Requirement,
  type SessionRuntimeInfo,
  type WorkTaskView,
} from '../src/shared/types.ts'
import { createFakeDshV2 } from './helpers/fake-dsh-v2.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-v2-e2e-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

interface RegisteredSlot {
  options: Record<string, unknown>
  component: unknown
}

function createFakeClientContext(options: {
  includeSessionStatus?: boolean
  includeSessionPanelActivities?: boolean
  throwOnOptionalSlots?: boolean
  statusService?: DshSessionStatusServiceLike
} = {}) {
  const disposers: Array<() => void> = []
  const registeredSlots = new Map<string, RegisteredSlot[]>()
  const registeredActivities: Array<{
    id: string
    title: () => string
    order?: number
    showOnIsland?: boolean
    observe: (sessionId: string) => {
      getSnapshot(): readonly Array<{ id: string; status: string; text: string }>
      subscribe(listener: () => void): () => void
    }
  }> = []

  let activePanelId: string | null = 'workspace-hub'
  const panelListeners = new Set<() => void>()
  const selectPanelCalls: Array<string | null> = []
  const openSessionCalls: string[] = []

  const setActivePanel = (next: string | null): void => {
    activePanelId = next
    for (const fn of [...panelListeners]) fn()
  }

  const ctx = {
    locale: {
      register: () => () => {},
      bind: () => (key: string) => key,
    },
    slots: {
      inject(slotName: string, callback: () => () => void) {
        if (
          options.throwOnOptionalSlots === true
          && slotName.startsWith('conversation.session.panel.')
        ) {
          throw new Error(`Slot ${slotName} unavailable`)
        }
        const dispose = callback()
        disposers.push(dispose)
        return dispose
      },
      register(opts: Record<string, unknown>, component: unknown) {
        const name = String(opts.name ?? '')
        const list = registeredSlots.get(name) ?? []
        list.push({ options: opts, component })
        registeredSlots.set(name, list)
        return () => {}
      },
    },
    layout: {
      panelInfo: {
        getSnapshot: () => ({ activePanelId }),
        subscribe: (listener: () => void) => {
          panelListeners.add(listener)
          return () => panelListeners.delete(listener)
        },
      },
      selectPanel(panelId: string | null) {
        selectPanelCalls.push(panelId)
        activePanelId = panelId
      },
    },
    get(key: string) {
      if (key === 'uiWorkspace') {
        return {
          openSession: (sid: string) => openSessionCalls.push(sid),
          pickDirectory: async () => null,
        }
      }
      if (key === 'uiSession:sessionStatus' && options.includeSessionStatus === true) {
        return options.statusService
      }
      if (key === 'sessionPanelActivities' && options.includeSessionPanelActivities === true) {
        return {
          register: (activity: (typeof registeredActivities)[number]) => {
            registeredActivities.push(activity)
            return () => {}
          },
        }
      }
      return undefined
    },
    effect(fn: () => (() => void) | void) {
      const cleanup = fn()
      if (typeof cleanup === 'function') {
        disposers.push(cleanup)
      }
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    inject(deps: readonly string[], callback: (scope: typeof ctx) => void) {
      if (deps.includes('uiSession:sessionStatus') && options.includeSessionStatus !== true) {
        return undefined
      }
      if (deps.includes('sessionPanelActivities') && options.includeSessionPanelActivities !== true) {
        return undefined
      }
      callback(ctx)
      return () => {}
    },
  }

  return {
    ctx,
    registeredSlots,
    registeredActivities,
    selectPanelCalls,
    openSessionCalls,
    setActivePanel,
    disposeAll: () => {
      for (const fn of disposers.reverse()) fn()
    },
  }
}

describe('V2 client entry contract, hidden defenses & optional DSH 0.4 bridges', () => {
  it('never exports Config from src/client/index.ts and exports name, inject, apply', () => {
    const exportedKeys = Object.keys(clientEntry).sort()
    expect(exportedKeys).toEqual(['apply', 'inject', 'name'])
    expect('Config' in clientEntry).toBe(false)
    expect(clientEntry.name).toBe('workspace-hub-client')
    expect(clientEntry.inject).toEqual(['slots', 'layout', 'locale'])
    expect(typeof clientEntry.apply).toBe('function')
  })

  it('preserves V1 hidden defense #1: stayOnWorkbenchBriefly restores workspace-hub when archive clears activePanelId', () => {
    vi.useFakeTimers()
    const origFetch = globalThis.fetch
    // Prevent real network calls during HubClientStore.start().
    globalThis.fetch = vi.fn(async () => new Response('offline', { status: 503 })) as unknown as typeof fetch

    const fakeClient = createFakeClientContext()
    try {
      clientEntry.apply(fakeClient.ctx as never)
      const mainSlot = fakeClient.registeredSlots.get('main')?.[0]
      expect(mainSlot).toBeDefined()

      const injected = (mainSlot!.options.inject as () => {
        stayOnWorkbenchBriefly: (ms?: number) => void
        openSession: (sid: string) => void
      })()

      // Activate guard and simulate DSH ui-workspace resetting activePanelId to null during archive.
      injected.stayOnWorkbenchBriefly(1000)
      fakeClient.setActivePanel(null)
      expect(fakeClient.selectPanelCalls).toEqual(['workspace-hub'])

      // After duration expires, guard stops intercepting.
      vi.advanceTimersByTime(1000)
      fakeClient.setActivePanel(null)
      expect(fakeClient.selectPanelCalls).toEqual(['workspace-hub'])

      // Explicitly opening a session immediately cancels an active guard.
      injected.stayOnWorkbenchBriefly(1000)
      injected.openSession('sess_target')
      expect(fakeClient.openSessionCalls).toEqual(['sess_target'])
      fakeClient.setActivePanel(null)
      expect(fakeClient.selectPanelCalls).toEqual(['workspace-hub'])
    } finally {
      fakeClient.disposeAll()
      globalThis.fetch = origFetch
    }
  })

  it('degrades with zero errors when optional uiSession:sessionStatus & sessionPanelActivities are absent, and bridges cleanly when present', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => new Response('offline', { status: 503 })) as unknown as typeof fetch

    // Case 1: Optional services and optional chat-panel slots completely absent -> zero errors.
    const minimal = createFakeClientContext({
      includeSessionStatus: false,
      includeSessionPanelActivities: false,
      throwOnOptionalSlots: true,
    })
    try {
      expect(() => clientEntry.apply(minimal.ctx as never)).not.toThrow()
      expect(minimal.registeredSlots.get('sidebar.panellist')).toHaveLength(1)
      expect(minimal.registeredSlots.get('main')).toHaveLength(1)
      expect(minimal.registeredActivities).toHaveLength(0)
    } finally {
      minimal.disposeAll()
    }

    // Case 2: Optional services present -> bridges sessionStatus and Dynamic Island sibling observer.
    let statusMap = new Map<string, DshSessionStatusLike>([
      ['s_sib_run', { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
      ['s_sib_attn', { running: false, pendingInteraction: { id: 'p1' }, completionUnread: false, completionFailed: false }],
      ['s_sib_blank', { running: true, pendingInteraction: { id: 'p2' }, completionUnread: false, completionFailed: false }],
      ['s_sib_arch', { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
    ])
    const statusListeners = new Set<() => void>()
    const statusService: DshSessionStatusServiceLike = {
      getSnapshot: () => statusMap,
      subscribe: (fn) => {
        statusListeners.add(fn)
        return () => statusListeners.delete(fn)
      },
    }

    const rich = createFakeClientContext({
      includeSessionStatus: true,
      includeSessionPanelActivities: true,
      statusService,
    })
    try {
      clientEntry.apply(rich.ctx as never)
      const mainSlot = rich.registeredSlots.get('main')![0]!
      const { store } = (mainSlot.options.inject as () => { store: HubClientStore })()

      expect(store.getSessionLiveStatus('s_sib_attn')).toBe('attention')
      expect(store.getSessionLiveStatus('s_sib_run')).toBe('running')

      // Seed store snapshot via internal refresh-free state using applyDomainEvent after a minimal snapshot.
      const mockReq: Requirement = {
        id: 'req_1',
        panelId: 'p1',
        title: 'Alert Push',
        status: 'in_progress',
        dirPath: '/p/req_1',
        workspaceId: 'ws_1',
        projects: [],
        worktreeMode: { enabled: false },
        planArtifacts: [],
        createdAt: 1,
        updatedAt: 1,
      }
      const sessions: Record<string, ManagedSessionRecord> = {
        s_coord: { sessionId: 's_coord', scope: 'requirement', panelId: 'p1', requirementId: 'req_1', role: 'coordinator', source: 'hub-ui', boundAt: 1 },
        s_sib_run: { sessionId: 's_sib_run', scope: 'requirement', panelId: 'p1', requirementId: 'req_1', role: 'derived', source: 'session-tools-event', boundAt: 2 },
        s_sib_attn: { sessionId: 's_sib_attn', scope: 'requirement', panelId: 'p1', requirementId: 'req_1', role: 'project-focus', source: 'task-dispatch', boundAt: 3 },
        s_sib_blank: { sessionId: 's_sib_blank', scope: 'requirement', panelId: 'p1', requirementId: 'req_1', role: 'derived', source: 'hub-ui', boundAt: 4 },
        s_sib_arch: { sessionId: 's_sib_arch', scope: 'requirement', panelId: 'p1', requirementId: 'req_1', role: 'derived', source: 'hub-ui', boundAt: 5 },
      }
      const sessionRuntime: Record<string, SessionRuntimeInfo> = {
        s_coord: { sessionId: 's_coord', title: 'Coord', archived: false, pinned: false, active: false, blank: false, existsInHost: true },
        s_sib_run: { sessionId: 's_sib_run', title: 'API Worker', archived: false, pinned: false, active: true, blank: false, existsInHost: true },
        s_sib_attn: { sessionId: 's_sib_attn', title: 'Web Worker', archived: false, pinned: false, active: false, blank: false, existsInHost: true },
        s_sib_blank: { sessionId: 's_sib_blank', title: 'Blank Draft', archived: false, pinned: false, active: false, blank: true, existsInHost: true },
        s_sib_arch: { sessionId: 's_sib_arch', title: 'Archived Worker', archived: true, pinned: false, active: false, blank: false, existsInHost: true },
      }

      // Inject snapshot into store via private state bootstrap through a one-off refresh stub isn't needed;
      // verify sessionPanelActivities registered cleanly and observes updates once snapshot is populated.
      expect(rich.registeredActivities).toHaveLength(1)
      const activity = rich.registeredActivities[0]!
      expect(activity.id).toBe('workspace-hub-siblings')
      expect(activity.showOnIsland).toBe(true)

      // Populate store with a mock fetch response so store.refresh() loads the snapshot cleanly.
      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({
          ok: true,
          data: {
            version: 2,
            rev: 1,
            panels: [],
            requirements: [mockReq],
            taskSummaries: {},
            sessions,
            archiveBatches: [],
            sessionRuntime,
            unboundSessions: [],
            repoCollisions: [],
            capabilities: {
              gitWorktreeAvailable: false,
              windowsSandboxRestricted: false,
              promptDispatchAvailable: false,
              workspaceChangesAvailable: false,
              commandsAvailable: false,
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } }),
      ) as unknown as typeof fetch

      // Observe s_coord before snapshot -> empty list (drain initial 503 refresh first).
      const obs = activity.observe('s_coord')
      expect(obs.getSnapshot()).toEqual([])

      await store.refresh()
      await store.refresh()
      const items = obs.getSnapshot()
      // Attention sorts before running; blank and archived siblings are strictly excluded.
      expect(items.map(i => [i.id, i.status])).toEqual([
        ['s_sib_attn', 'attention'],
        ['s_sib_run', 'running'],
      ])

      // Non-requirement session returns empty list.
      expect(activity.observe('s_unknown').getSnapshot()).toEqual([])

      // Status update notifies activity observer; once bound to DSH sessionStatus (S-2),
      // an empty DSH map means no sibling is active (never falls back to stale runtime.active).
      const listener = vi.fn()
      const unsub = obs.subscribe(listener)
      statusMap = new Map()
      for (const fn of statusListeners) fn()
      expect(listener).toHaveBeenCalledTimes(1)
      expect(obs.getSnapshot()).toEqual([])
      unsub()
    } finally {
      rich.disposeAll()
      globalThis.fetch = origFetch
    }
  })

  it('keeps locale/en.json, locale/zh.json, and src/client/locales.ts 100% synchronized with matching placeholders', () => {
    const zhJson = JSON.parse(readFileSync(resolve('locale/zh.json'), 'utf8')) as Record<string, unknown>
    const enJson = JSON.parse(readFileSync(resolve('locale/en.json'), 'utf8')) as Record<string, unknown>

    const tsZhKeys = Object.keys(zh).sort()
    const tsEnKeys = Object.keys(en).sort()
    const jsonZhKeys = Object.keys(zhJson).filter(k => k !== 'meta').sort()
    const jsonEnKeys = Object.keys(enJson).filter(k => k !== 'meta').sort()

    expect(tsEnKeys).toEqual(tsZhKeys)
    expect(jsonZhKeys).toEqual(tsZhKeys)
    expect(jsonEnKeys).toEqual(tsZhKeys)

    const extractPlaceholders = (text: string): string[] =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]!).sort()

    for (const key of tsZhKeys) {
      const zhVal = zh[key as keyof typeof zh]
      const enVal = en[key as keyof typeof en]
      expect(zhJson[key], `locale/zh.json mismatch on ${key}`).toBe(zhVal)
      expect(enJson[key], `locale/en.json mismatch on ${key}`).toBe(enVal)
      expect(extractPlaceholders(enVal), `placeholder mismatch on ${key}`).toEqual(extractPlaceholders(zhVal))
    }
  })

  it('formatHubError & formatHubWarnings keep Chinese copy clean and separate raw English details (S-7)', () => {
    const tZh = createTranslator(undefined, 'zh')

    // Transition error translates stage labels and puts raw English in detail, not message.
    const transErr = new HubRpcError(
      'requirement-invalid-transition',
      409,
      'Cannot transition requirement from shaping to completed',
      { from: 'shaping', to: 'completed', allowed: ['triage', 'in_progress', 'canceled'] },
    )
    const formattedTrans = formatHubError(transErr, tZh)
    expect(formattedTrans.code).toBe('requirement-invalid-transition')
    expect(formattedTrans.message).toContain('方案中')
    expect(formattedTrans.message).toContain('已完成')
    expect(formattedTrans.message).toContain('开发中')
    expect(formattedTrans.message).not.toContain('Cannot transition')
    expect(formattedTrans.detail).toContain('Cannot transition')

    // bad-request extracts field name for inline form highlighting.
    const fieldErr = new HubRpcError('bad-request', 400, 'Invalid title', { field: 'title' })
    const formattedField = formatHubError(fieldErr, tZh)
    expect(formattedField.field).toBe('title')
    expect(formattedField.message).not.toContain('Invalid title')
    expect(formattedField.detail).toBe('Invalid title')

    // Structured HubWarning array translates cleanly via warning code.
    const warningText = formatHubWarnings(
      [
        {
          code: 'write-scope-batch-overlap',
          params: { taskA: 'T-1', taskB: 'T-2', scope: 'src/auth' },
          message: 'Raw English fallback',
        },
      ],
      tZh,
    )
    expect(warningText).toContain('T-1')
    expect(warningText).toContain('T-2')
    expect(warningText).toContain('src/auth')
    expect(warningText).not.toContain('Raw English fallback')
  })
})

describe('V2 end-to-end smoke flow (real persistence + RPC + SSE + Agent tools + HubClientStore)', () => {
  it('runs full lifecycle: panel -> req with initialTasks & worktree -> DAG + Fan-Out -> task_handoff -> inspectChanges -> archive/undo -> clean worktrees & delete focus workspace', async () => {
    const root = await makeTempDir()
    const storeDir = join(root, 'hub-store')
    const panelRoot = join(root, 'panel-weather')
    const repoApi = join(root, 'repos', 'weather-api')
    const repoWeb = join(root, 'repos', 'weather-web')
    await mkdir(repoApi, { recursive: true })
    await mkdir(repoWeb, { recursive: true })

    const removedWorktreePaths: string[] = []
    const mockWorktreeService: GitWorktreeBridgeService = {
      apiVersion: 1,
      async inspectRepo() {
        return { isGitRepo: true, currentBranch: 'main', branches: ['main', 'develop'] }
      },
      async ensureWorktree(input) {
        const wtPath = join(input.repoPath, '.dsh', 'gitworktree', input.branch.replace(/\//g, '-'))
        await mkdir(wtPath, { recursive: true })
        return { worktreePath: wtPath, branch: input.branch, reused: false }
      },
      async inspectWorktree() {
        return { exists: true, uncommittedCount: 1, aheadCount: 2, branch: 'feat/v2-e2e' }
      },
      async removeWorktree(input) {
        removedWorktreePaths.push(normalizePath(input.worktreePath))
        return { removed: true }
      },
    }

    const fakeDsh = createFakeDshV2({
      enablePromptDispatch: true,
      enableWorkspaceChanges: true,
      enableCommands: true,
    })
    fakeDsh.setGitWorktreeService(mockWorktreeService)

    const registry = new RegistryStore(storeDir)
    await registry.load()
    const taskStore = new TaskStore()
    const agentsMd = new AgentsMdSync()
    const artifacts = new ArtifactsService()
    const eventBus = new HubEventBus()

    const { services, dsh, sessionBridge } = createHubRuntimeServices({
      ctx: fakeDsh.ctx,
      registry,
      taskStore,
      agentsMd,
      artifacts,
      eventBus,
      getCommandsAvailable: () => true,
    })
    const disposeBridge = sessionBridge.install()

    // Wire a real HubClientStore backed directly by handleRpcRequest + live SSE events from eventBus.
    const rpcInvoker = async <A extends HubRpcAction>(
      action: A,
      payload?: HubRpcPayloadMap[A],
    ): Promise<HubRpcResultMap[A]> => {
      const res = await handleRpcRequest(payload !== undefined ? { action, payload } : { action }, services)
      if (!res.body.ok) {
        throw new Error(`${res.body.error.code}: ${res.body.error.message}`)
      }
      return res.body.data as HubRpcResultMap[A]
    }

    // Open a real SSE Response stream and verify frames arrive end-to-end as well.
    const sseAbort = new AbortController()
    const sseResponse = createEventsResponse(
      new Request(`http://localhost${EVENTS_PATH}`, { signal: sseAbort.signal }),
      eventBus,
      { heartbeatIntervalMs: 0 },
    )
    const sseReader = sseResponse.body!.getReader()
    const handshakeChunk = await sseReader.read()
    expect(new TextDecoder().decode(handshakeChunk.value)).toContain('"kind":"connected"')

    const receivedEvents: HubDomainEvent[] = []
    const clientStore = new HubClientStore({
      rpc: rpcInvoker,
      subscribe: (opts) => {
        opts.onConnectionChange?.('open')
        return eventBus.subscribe((ev) => {
          receivedEvents.push(ev)
          opts.onEvent(ev)
        })
      },
    })
    const stopClientStore = clientStore.start()
    await clientStore.refresh()

    try {
      // 1. Create panel via RPC (zero workspace intrusion).
      const { panel } = await rpcInvoker('panel.create', {
        name: 'Weather Suite',
        panelRoot,
        projects: [
          { id: 'proj_api', name: 'weather-api', path: repoApi },
          { id: 'proj_web', name: 'weather-web', path: repoWeb },
        ],
        namingRule: 'NEVER_ON_DISK_RULE',
        wipLimit: 2,
      })
      expect(fakeDsh.registry.list()).toHaveLength(0)
      expect(clientStore.getSnapshot().snapshot?.panels).toHaveLength(1)

      // 2. Create requirement with initial tasks and worktree mode enabled.
      const created = await rpcInvoker('requirement.create', {
        panelId: panel.id,
        title: 'Realtime Storm Radar',
        status: 'in_progress',
        priority: 'high',
        projectIds: ['proj_api', 'proj_web'],
        enableWorktree: true,
        branchName: 'feat/v2-e2e',
        initialTasks: [
          {
            title: 'Define API schema',
            projectId: 'proj_api',
            writeScopes: ['src/api/schema'],
            acceptanceCriteria: [{ text: 'Schema compiles cleanly', done: false }],
          },
          {
            title: 'Implement API stream',
            projectId: 'proj_api',
            writeScopes: ['src/api/schema/stream.ts'],
          },
          {
            title: 'Build Radar UI',
            projectId: 'proj_web',
            blockedBy: ['T-1', 'T-2'],
            writeScopes: ['src/web/radar'],
          },
        ],
      })
      const reqId = created.requirement.id
      expect(created.requirement.worktreeMode.enabled).toBe(true)
      expect(created.tasks.map(t => [t.id, t.ready])).toEqual([
        ['T-1', true],
        ['T-2', true],
        ['T-3', false],
      ])
      expect(clientStore.getSnapshot().snapshot?.requirements).toHaveLength(1)
      expect(clientStore.getSnapshot().tasksByRequirement[reqId]).toHaveLength(3)

      // Verify <reqDir>/.workspace-hub/tasks.jsonl and slim AGENTS.md landed on disk.
      const jsonlOnDisk = await readFile(join(created.requirement.dirPath, '.workspace-hub', 'tasks.jsonl'), 'utf8')
      expect(jsonlOnDisk.trim().split('\n')).toHaveLength(3)
      const panelAgents = await readFile(join(panelRoot, 'AGENTS.md'), 'utf8')
      expect(panelAgents).not.toContain('NEVER_ON_DISK_RULE')

      // 3. Batch Fan-Out dispatch T-1 & T-2 with autoPrompt: true (both in proj_api with overlapping writeScopes).
      const fanOut = await rpcInvoker('task.dispatch', {
        requirementId: reqId,
        taskIds: ['T-1', 'T-2'],
        autoPrompt: true,
        customPromptPrefix: 'Wave 1:',
      })
      expect(fanOut.dispatched).toHaveLength(2)
      expect(
        fanOut.warnings.some(
          w => w.code === 'write-scope-batch-overlap' && w.message.includes('T-1') && w.message.includes('T-2'),
        ),
      ).toBe(true)
      expect(fakeDsh.promptRequests).toHaveLength(2)

      // Because proj_api is a worktree, dispatching created a temporary managed focus workspace.
      const reqAfterFanOut = registry.getSnapshot().requirements.find(r => r.id === reqId)!
      expect(reqAfterFanOut.managedFocusWorkspaceIds?.length).toBe(1)
      const focusWsId = reqAfterFanOut.managedFocusWorkspaceIds![0]!
      expect(fakeDsh.registry.get(focusWsId)).toBeDefined()

      const t1SessionId = fanOut.dispatched[0]!.sessionId
      const t2SessionId = fanOut.dispatched[1]!.sessionId

      // Client store received live tasks.changed + session.changed updates (S-2: no fabricated active: true runtime).
      const clientTasksAfterFanOut: WorkTaskView[] = clientStore.getSnapshot().tasksByRequirement[reqId] ?? []
      expect(clientTasksAfterFanOut.filter(t => t.status === 'in_progress')).toHaveLength(2)
      expect(clientStore.getSnapshot().snapshot?.sessions[t1SessionId]?.source).toBe('task-dispatch')
      expect(clientStore.getSnapshot().snapshot?.sessionRuntime[t1SessionId]?.active).toBe(false)

      // 4. Complete T-1 & T-2 via Agent tool `task_handoff` -> unlocks downstream T-3!
      //    Because T-1 & T-2 were dispatched via UI RPC `task.dispatch` (no callerSessionId),
      //    no parent callback notification is emitted.
      const tools = new Map(createAgentTools(services).map(t => [t.name, t]))
      const handoff1 = await tools.get('task_handoff')!.execute(
        {
          status: 'done',
          summary: 'API schema complete',
          verification: 'pnpm run typecheck passed',
          completedCriteriaIndices: [0],
        },
        { agent: { session: { id: t1SessionId } } } as never,
      ) as { newlyReadyTasks: Array<{ id: string }>; parentNotification?: unknown }
      expect(handoff1.newlyReadyTasks).toEqual([])
      expect(handoff1.parentNotification).toBeUndefined()

      const handoff2 = await tools.get('task_handoff')!.execute(
        {
          status: 'done',
          summary: 'API stream complete',
        },
        { agent: { session: { id: t2SessionId } } } as never,
      ) as { newlyReadyTasks: Array<{ id: string }>; parentNotification?: unknown }
      expect(handoff2.newlyReadyTasks.map(t => t.id)).toEqual(['T-3'])
      expect(handoff2.parentNotification).toBeUndefined()
      expect(fakeDsh.promptRequests).toHaveLength(2)

      // 5. Track workspaceChanges on t1SessionId and verify requirement.inspectChanges aggregates Git + changes.
      dsh.trackWorkspaceChangesEvent(t1SessionId, 7, 1)
      fakeDsh.setWorkspaceChangesSummary(t1SessionId, 7, {
        turn: 1,
        cwd: reqAfterFanOut.projects[0]!.mountedPath,
        total: 1,
        added: 42,
        deleted: 3,
        files: [{ path: 'src/api/schema/index.ts', display: 'src/api/schema/index.ts', added: 42, deleted: 3 }],
      })

      const delivery = await clientStore.inspectRequirementDelivery(reqId)
      expect(delivery.gitWorktreeAvailable).toBe(true)
      expect(delivery.projects).toHaveLength(2)
      expect(delivery.projects[0]?.isWorktree).toBe(true)
      expect(delivery.projects[0]?.uncommittedCount).toBe(1)
      expect(delivery.sessionChanges).toHaveLength(1)
      expect(delivery.sessionChanges[0]?.added).toBe(42)

      // 6. Archive & Undo: t1 pinned + idle, t2 active -> archive skips t2, SSE syncs archived=true; undo restores pin & archived=false.
      fakeDsh.pinSessionIds.add(t1SessionId)
      fakeDsh.activeSessionIds.add(t2SessionId)

      const archived = await rpcInvoker('session.archive', { requirementId: reqId })
      expect(archived.archivedIds).toEqual([t1SessionId])
      expect(archived.skippedActive.map(s => s.sessionId)).toEqual([t2SessionId])
      expect(clientStore.getSnapshot().snapshot?.sessionRuntime[t1SessionId]?.archived).toBe(true)
      expect(clientStore.getSnapshot().snapshot?.sessionRuntime[t1SessionId]?.pinned).toBe(false)

      const undone = await rpcInvoker('session.unarchive', { requirementId: reqId })
      expect(undone.restoredIds).toEqual([t1SessionId])
      expect(undone.restoredPinnedIds).toEqual([t1SessionId])
      expect(clientStore.getSnapshot().snapshot?.sessionRuntime[t1SessionId]?.archived).toBe(false)
      expect(clientStore.getSnapshot().snapshot?.sessionRuntime[t1SessionId]?.pinned).toBe(true)

      // 7. Clean worktrees: dirty worktrees reject without force, then force=true + deleteManagedFocusWorkspaces=true cleans cleanly!
      await expect(
        rpcInvoker('worktree.clean', {
          requirementId: reqId,
          deleteManagedFocusWorkspaces: true,
        }),
      ).rejects.toThrow(/worktree-dirty/)
      expect(removedWorktreePaths).toHaveLength(0)

      const cleaned = await rpcInvoker('worktree.clean', {
        requirementId: reqId,
        force: true,
        deleteManagedFocusWorkspaces: true,
      })
      expect(cleaned.removedPaths).toHaveLength(2)
      expect(removedWorktreePaths).toHaveLength(2)
      expect(cleaned.deletedFocusWorkspaceIds).toEqual([focusWsId])
      expect(fakeDsh.registry.get(focusWsId)).toBeUndefined()
      expect(fakeDsh.sessions.has(t1SessionId)).toBe(true)
      expect(fakeDsh.sessions.has(t2SessionId)).toBe(true)
      expect(cleaned.requirement.worktreeMode.enabled).toBe(false)

      // Verify SSE stream actively pushed domain events throughout the entire flow.
      expect(receivedEvents.some(e => e.kind === 'panel.changed')).toBe(true)
      expect(receivedEvents.some(e => e.kind === 'requirement.changed')).toBe(true)
      expect(receivedEvents.some(e => e.kind === 'tasks.changed')).toBe(true)
      expect(receivedEvents.some(e => e.kind === 'session.changed')).toBe(true)
      expect(receivedEvents.some(e => e.kind === 'archive.changed')).toBe(true)
    } finally {
      sseAbort.abort()
      stopClientStore()
      disposeBridge()
    }
  })

  it('keeps session-dispatched task & project-focus sessions in SessionSection right column without parentSessionId and delivers wave callback end-to-end', async () => {
    const root = await makeTempDir()
    const storeDir = join(root, 'hub-store-cb')
    const panelRoot = join(root, 'panel-cb')
    const repoApi = join(root, 'repos', 'api')
    await mkdir(repoApi, { recursive: true })

    const fakeDsh = createFakeDshV2({ enablePromptDispatch: true })
    const registry = new RegistryStore(storeDir)
    await registry.load()
    const taskStore = new TaskStore()
    const agentsMd = new AgentsMdSync()
    const artifacts = new ArtifactsService()
    const eventBus = new HubEventBus()

    const { services, sessionBridge } = createHubRuntimeServices({
      ctx: fakeDsh.ctx,
      registry,
      taskStore,
      agentsMd,
      artifacts,
      eventBus,
      getCommandsAvailable: () => false,
    })
    const disposeBridge = sessionBridge.install()

    const rpcInvoker = async <A extends HubRpcAction>(
      action: A,
      payload?: HubRpcPayloadMap[A],
    ): Promise<HubRpcResultMap[A]> => {
      const res = await handleRpcRequest(payload !== undefined ? { action, payload } : { action }, services)
      if (!res.body.ok) {
        throw new Error(`${res.body.error.code}: ${res.body.error.message}`)
      }
      return res.body.data as HubRpcResultMap[A]
    }

    const clientStore = new HubClientStore({
      rpc: rpcInvoker,
      subscribe: (opts) => {
        opts.onConnectionChange?.('open')
        return eventBus.subscribe(ev => opts.onEvent(ev))
      },
    })
    const stopClientStore = clientStore.start()
    await clientStore.refresh()

    try {
      const { panel } = await rpcInvoker('panel.create', {
        name: 'Callback Panel',
        panelRoot,
        projects: [{ id: 'proj_api', name: 'api', path: repoApi }],
      })
      const created = await rpcInvoker('requirement.create', {
        panelId: panel.id,
        title: 'Wave E2E',
        status: 'in_progress',
        projectIds: ['proj_api'],
        initialTasks: [
          { title: 'Project API task', projectId: 'proj_api' },
          { title: 'Cross-cutting docs task' },
        ],
      })
      const reqId = created.requirement.id

      const coordCreated = await rpcInvoker('session.create', { requirementId: reqId })
      const coordSid = coordCreated.sessionId
      fakeDsh.blankSessions.delete(coordSid)

      const tools = new Map(createAgentTools(services).map(t => [t.name, t]))
      const toolDispatch = await tools.get('task_dispatch')!.execute(
        { taskIds: ['T-1', 'T-2'] },
        { agent: { session: { id: coordSid } } } as never,
      ) as { dispatched: Array<{ taskId: string; sessionId: string; role: string }> }
      expect(toolDispatch.dispatched).toHaveLength(2)

      const t1Sid = toolDispatch.dispatched.find(d => d.taskId === 'T-1')!.sessionId
      const t2Sid = toolDispatch.dispatched.find(d => d.taskId === 'T-2')!.sessionId

      // Neither dispatched session writes parentSessionId; both record dispatchedBySessionId.
      const snapReg = registry.getSnapshot()
      expect(snapReg.sessions[t1Sid]).toMatchObject({
        role: 'project-focus',
        dispatchedBySessionId: coordSid,
      })
      expect(snapReg.sessions[t1Sid]?.parentSessionId).toBeUndefined()
      expect(snapReg.sessions[t2Sid]).toMatchObject({
        role: 'task',
        dispatchedBySessionId: coordSid,
      })
      expect(snapReg.sessions[t2Sid]?.parentSessionId).toBeUndefined()

      // SessionSection left/right partition keeps coordinator pure on the left and both dispatched sessions on the right.
      await clientStore.refresh()
      const clientSnap = clientStore.getSnapshot().snapshot!
      const reqSessions = Object.values(clientSnap.sessions).filter(
        s => s.scope === 'requirement' && s.requirementId === reqId,
      )
      const roots = buildSessionTree(reqSessions, {
        runtimeMap: clientSnap.sessionRuntime,
        includeBlank: false,
      })
      const { coordinators, others } = partitionRequirementSessionRoots(roots)
      expect(coordinators.map(n => n.record.sessionId)).toEqual([coordSid])
      expect(coordinators[0]!.children).toEqual([])
      expect(others.map(n => n.record.sessionId).sort()).toEqual([t1Sid, t2Sid].sort())

      // Handoff T-1 defers; handoff T-2 delivers a single aggregated callback to coordinator.
      const h1 = await tools.get('task_handoff')!.execute(
        { status: 'done', summary: 'API ready', verification: 'pnpm test ok' },
        { agent: { session: { id: t1Sid } } } as never,
      ) as { parentNotification?: { sessionId: string; status: string } }
      expect(h1.parentNotification).toEqual({ sessionId: coordSid, status: 'deferred' })

      const h2 = await tools.get('task_handoff')!.execute(
        { status: 'done', summary: 'Docs ready', artifacts: ['README.md'] },
        { agent: { session: { id: t2Sid } } } as never,
      ) as { parentNotification?: { sessionId: string; status: string } }
      expect(h2.parentNotification).toEqual({ sessionId: coordSid, status: 'sent' })

      const coordCallbacks = fakeDsh.promptRequests.filter(p => p.sessionId === coordSid)
      expect(coordCallbacks).toHaveLength(1)
      expect(coordCallbacks[0]!.mode).toBe('queue')
      expect(coordCallbacks[0]!.text).toContain('[Workspace Hub · 派发任务进度回报]')
      expect(coordCallbacks[0]!.text).toContain('API ready')
      expect(coordCallbacks[0]!.text).toContain('Docs ready')
      expect(coordCallbacks[0]!.text).toContain('README.md')
    } finally {
      stopClientStore()
      disposeBridge()
    }
  })
})
