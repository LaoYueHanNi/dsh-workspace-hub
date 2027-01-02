import { useSyncExternalStore } from 'react'
import { isVisibleSession, normalizeManagedSessionRole } from '../../shared/session-tree.ts'
import type {
  HubDomainEvent,
  HubRpcAction,
  HubRpcPayloadMap,
  HubRpcResultMap,
  HubStateSnapshot,
  ManagedSessionRecord,
  RepoCollisionWarning,
  Requirement,
  RequirementDeliverySummary,
  RequirementHealthReport,
  SessionRuntimeInfo,
  WorkTaskView,
} from '../../shared/types.ts'
import { resolveSessionDisplayTitle } from '../session-display.ts'
import {
  callHubRpc,
  subscribeHubEvents,
  type HubConnectionState,
  type SubscribeHubEventsOptions,
} from '../api.ts'

export type SessionLiveStatusKind = 'attention' | 'failed' | 'running' | 'unread' | 'idle'
export type HubActiveView = 'kanban' | 'repo-map' | 'requirement'
export type HubRequirementTab = 'tasks' | 'plan' | 'delivery' | 'artifacts' | 'sessions'

/** Structural mirror of DSH 0.4 `uiSession:sessionStatus` entry. */
export interface DshSessionStatusLike {
  readonly running: boolean | undefined
  readonly pendingInteraction: unknown | undefined
  readonly completionUnread: boolean
  readonly completionFailed: boolean
}

/** Structural mirror of DSH 0.4 `uiSession:sessionStatus` observable service. */
export interface DshSessionStatusServiceLike {
  getSnapshot(): ReadonlyMap<string, DshSessionStatusLike>
  subscribe(listener: () => void): () => void
}

export interface HubAttentionSessionItem {
  sessionId: string
  title: string
  panelId: string
  requirementId?: string
  role: ManagedSessionRecord['role']
  status: SessionLiveStatusKind
  record: ManagedSessionRecord
  runtime?: SessionRuntimeInfo
}

export interface HubAttentionSummary {
  attentionSessions: HubAttentionSessionItem[]
  failedSessions: HubAttentionSessionItem[]
  runningSessions: HubAttentionSessionItem[]
  unreadSessions: HubAttentionSessionItem[]
  repoCollisions: RepoCollisionWarning[]
  unavailableRequirements: Requirement[]
}

export interface HubClientStoreState {
  loading: boolean
  initialized: boolean
  connectionState: HubConnectionState
  error: string | null
  snapshot: HubStateSnapshot | null
  tasksByRequirement: Record<string, WorkTaskView[]>
  healthByRequirement: Record<string, RequirementHealthReport>
  deliveryByRequirement: Record<string, RequirementDeliverySummary>
  dshStatuses: ReadonlyMap<string, DshSessionStatusLike>
  /** True while host `uiSession:sessionStatus` is actively bound; ignores sampled `runtime.active`. */
  dshStatusBound: boolean
  selectedPanelId: string | null
  selectedRequirementId: string | null
  recentRequirementIds: string[]
  activeView: HubActiveView
  requirementTab: HubRequirementTab
}

export type HubRpcInvoker = <A extends HubRpcAction>(
  action: A,
  payload?: HubRpcPayloadMap[A],
) => Promise<HubRpcResultMap[A]>

export interface HubClientStoreDeps {
  rpc?: HubRpcInvoker
  subscribe?: (options: SubscribeHubEventsOptions) => () => void
  resetThrottleMs?: number
}

const EMPTY_DSH_STATUSES: ReadonlyMap<string, DshSessionStatusLike> = new Map()
const DEFAULT_RESET_THROTTLE_MS = 250
const MAX_RECENT_REQUIREMENTS = 5

/**
 * Compute the unified live status indicator for a session.
 * When host `uiSession:sessionStatus` is bound (`dshBound === true`), it is the sole
 * authority for running state; `runtime.active` is used only as a fallback when unbound.
 */
export function computeSessionLiveStatus(
  dshStatus?: DshSessionStatusLike,
  runtime?: SessionRuntimeInfo,
  dshBound = false,
): SessionLiveStatusKind {
  if (dshStatus?.pendingInteraction !== undefined) return 'attention'
  if (dshStatus?.completionFailed === true) return 'failed'
  if (dshBound) {
    if (dshStatus?.running === true) return 'running'
  } else {
    if (dshStatus?.running === true || runtime?.active === true) return 'running'
  }
  if (dshStatus?.completionUnread === true) return 'unread'
  return 'idle'
}

function upsertById<T extends { id: string }>(list: readonly T[], item: T): T[] {
  const idx = list.findIndex(entry => entry.id === item.id)
  if (idx === -1) return [...list, item]
  const next = list.slice()
  next[idx] = item
  return next
}

function omitKeys<T>(record: Readonly<Record<string, T>>, keys: readonly string[]): Record<string, T> {
  if (keys.length === 0) return { ...record }
  const removeSet = new Set(keys)
  const out: Record<string, T> = {}
  for (const [k, v] of Object.entries(record)) {
    if (!removeSet.has(k)) {
      out[k] = v
    }
  }
  return out
}

function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

/**
 * React-free observable store for Workspace Hub V2.
 * Guarantees referential stability of `getSnapshot()` when no state changed,
 * making it directly compatible with React 19 `useSyncExternalStore`.
 */
export class HubClientStore {
  private readonly rpc: HubRpcInvoker
  private readonly subscribeEvents: (options: SubscribeHubEventsOptions) => () => void
  private readonly resetThrottleMs: number
  private readonly listeners = new Set<() => void>()

  private state: HubClientStoreState = {
    loading: false,
    initialized: false,
    connectionState: 'closed',
    error: null,
    snapshot: null,
    tasksByRequirement: {},
    healthByRequirement: {},
    deliveryByRequirement: {},
    dshStatuses: EMPTY_DSH_STATUSES,
    dshStatusBound: false,
    selectedPanelId: null,
    selectedRequirementId: null,
    recentRequirementIds: [],
    activeView: 'kanban',
    requirementTab: 'tasks',
  }

  private started = false
  private stopEvents: (() => void) | undefined
  private resetTimer: ReturnType<typeof setTimeout> | undefined
  private refreshInFlight: Promise<HubStateSnapshot | null> | undefined

  constructor(deps: HubClientStoreDeps = {}) {
    this.rpc = deps.rpc ?? ((action, payload) => callHubRpc(action, payload))
    this.subscribeEvents = deps.subscribe ?? subscribeHubEvents
    this.resetThrottleMs = deps.resetThrottleMs ?? DEFAULT_RESET_THROTTLE_MS
  }

  getSnapshot(): HubClientStoreState {
    return this.state
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setState(updater: (prev: HubClientStoreState) => HubClientStoreState): void {
    const next = updater(this.state)
    if (Object.is(next, this.state)) return
    this.state = next
    for (const listener of this.listeners) {
      listener()
    }
  }

  /**
   * Start the store lifecycle: fetch the initial `state.get` snapshot first so SSE connects
   * with `sinceRev` (eliminating the startup race window where events could be dropped).
   */
  start(): () => void {
    if (this.started) {
      return () => {
        this.stop()
      }
    }
    this.started = true

    void this.refresh().then((snapshot) => {
      if (!this.started) return
      const initialRev = snapshot?.rev ?? this.state.snapshot?.rev
      this.stopEvents = this.subscribeEvents({
        ...(initialRev !== undefined ? { sinceRev: initialRev } : {}),
        onEvent: (event) => {
          this.applyDomainEvent(event)
        },
        onConnectionChange: (connectionState) => {
          this.setState(prev =>
            prev.connectionState === connectionState ? prev : { ...prev, connectionState },
          )
        },
      })
    })

    return () => {
      this.stop()
    }
  }

  private stop(): void {
    this.started = false
    if (this.resetTimer !== undefined) {
      clearTimeout(this.resetTimer)
      this.resetTimer = undefined
    }
    this.stopEvents?.()
    this.stopEvents = undefined
  }

  /** Bridge DSH 0.4 `uiSession:sessionStatus` into the store; clears statuses on dispose. */
  bindDshSessionStatus(service: DshSessionStatusServiceLike): () => void {
    const sync = (): void => {
      const nextMap = new Map(service.getSnapshot())
      this.setState(prev => ({ ...prev, dshStatuses: nextMap, dshStatusBound: true }))
    }

    sync()
    const unsub = service.subscribe(sync)

    return () => {
      unsub()
      this.setState(prev =>
        prev.dshStatuses.size === 0 && !prev.dshStatusBound
          ? prev
          : { ...prev, dshStatuses: EMPTY_DSH_STATUSES, dshStatusBound: false },
      )
    }
  }

  async refresh(): Promise<HubStateSnapshot | null> {
    if (this.refreshInFlight !== undefined) {
      return this.refreshInFlight
    }

    this.setState(prev => (prev.loading && prev.error === null ? prev : { ...prev, loading: true, error: null }))

    const task = (async (): Promise<HubStateSnapshot | null> => {
      try {
        const snapshot = await this.rpc('state.get')
        this.setState((prev) => {
          const validPanel = prev.selectedPanelId !== null
            && snapshot.panels.some(panel => panel.id === prev.selectedPanelId)
          const selectedPanelId = validPanel
            ? prev.selectedPanelId
            : (snapshot.panels[0]?.id ?? null)

          const selectedReq = prev.selectedRequirementId !== null
            ? snapshot.requirements.find(req => req.id === prev.selectedRequirementId)
            : undefined
          const selectedRequirementId = selectedReq !== undefined
            && (selectedPanelId === null || selectedReq.panelId === selectedPanelId)
            ? selectedReq.id
            : null

          const activeReqIds = new Set(snapshot.requirements.map(req => req.id))
          const pruneByActiveReqs = <T,>(record: Readonly<Record<string, T>>): Record<string, T> => {
            const next: Record<string, T> = {}
            for (const [k, v] of Object.entries(record)) {
              if (activeReqIds.has(k)) next[k] = v
            }
            return next
          }

          return {
            ...prev,
            loading: false,
            initialized: true,
            error: null,
            snapshot,
            tasksByRequirement: pruneByActiveReqs(prev.tasksByRequirement),
            healthByRequirement: pruneByActiveReqs(prev.healthByRequirement),
            deliveryByRequirement: pruneByActiveReqs(prev.deliveryByRequirement),
            selectedPanelId,
            selectedRequirementId,
            recentRequirementIds: prev.recentRequirementIds.filter(id => activeReqIds.has(id)),
            activeView: selectedRequirementId === null && prev.activeView === 'requirement'
              ? 'kanban'
              : prev.activeView,
          }
        })
        return snapshot
      } catch (err) {
        this.setState(prev => ({
          ...prev,
          loading: false,
          error: toErrorMessage(err),
        }))
        return null
      } finally {
        this.refreshInFlight = undefined
      }
    })()

    this.refreshInFlight = task
    return task
  }

  private scheduleResetRefresh(): void {
    if (this.resetTimer !== undefined) return
    this.resetTimer = setTimeout(() => {
      this.resetTimer = undefined
      void this.refresh()
    }, this.resetThrottleMs)
  }

  /** Incrementally merge any SSE `HubDomainEvent` into local store state. */
  applyDomainEvent(event: HubDomainEvent): void {
    switch (event.kind) {
      case 'connected': {
        this.setState((prev) => {
          if (prev.snapshot === null || event.rev <= prev.snapshot.rev) return prev
          return {
            ...prev,
            snapshot: { ...prev.snapshot, rev: event.rev },
          }
        })
        return
      }

      case 'snapshot.reset': {
        this.scheduleResetRefresh()
        return
      }

      case 'panel.changed': {
        this.setState((prev) => {
          if (prev.snapshot === null) return prev
          const panels = upsertById(prev.snapshot.panels, event.panel)
          const selectedPanelId = prev.selectedPanelId ?? event.panel.id
          return {
            ...prev,
            selectedPanelId,
            snapshot: {
              ...prev.snapshot,
              rev: Math.max(prev.snapshot.rev, event.rev),
              panels,
            },
          }
        })
        return
      }

      case 'panel.deleted': {
        this.setState((prev) => {
          if (prev.snapshot === null) return prev
          const deletedReqSet = new Set(event.deletedRequirementIds)
          const panels = prev.snapshot.panels.filter(panel => panel.id !== event.panelId)
          const requirements = prev.snapshot.requirements.filter(
            req => req.panelId !== event.panelId && !deletedReqSet.has(req.id),
          )
          const taskSummaries = omitKeys(prev.snapshot.taskSummaries, event.deletedRequirementIds)
          const sessions = omitKeys(prev.snapshot.sessions, event.unboundSessionIds)
          const tasksByRequirement = omitKeys(prev.tasksByRequirement, event.deletedRequirementIds)
          const healthByRequirement = omitKeys(prev.healthByRequirement, event.deletedRequirementIds)
          const deliveryByRequirement = omitKeys(prev.deliveryByRequirement, event.deletedRequirementIds)

          const selectedPanelId = prev.selectedPanelId === event.panelId
            ? (panels[0]?.id ?? null)
            : prev.selectedPanelId
          const selectedRequirementId = prev.selectedRequirementId !== null
            && deletedReqSet.has(prev.selectedRequirementId)
            ? null
            : prev.selectedRequirementId
          const activeView = selectedRequirementId === null && prev.activeView === 'requirement'
            ? 'kanban'
            : prev.activeView

          return {
            ...prev,
            selectedPanelId,
            selectedRequirementId,
            recentRequirementIds: prev.recentRequirementIds.filter(id => !deletedReqSet.has(id)),
            activeView,
            tasksByRequirement,
            healthByRequirement,
            deliveryByRequirement,
            snapshot: {
              ...prev.snapshot,
              rev: Math.max(prev.snapshot.rev, event.rev),
              panels,
              requirements,
              taskSummaries,
              sessions,
            },
          }
        })
        return
      }

      case 'requirement.changed': {
        this.setState((prev) => {
          if (prev.snapshot === null) return prev
          const requirements = upsertById(prev.snapshot.requirements, event.requirement)
          const taskSummaries = {
            ...prev.snapshot.taskSummaries,
            [event.requirement.id]: event.taskSummary,
          }
          return {
            ...prev,
            snapshot: {
              ...prev.snapshot,
              rev: Math.max(prev.snapshot.rev, event.rev),
              requirements,
              taskSummaries,
              repoCollisions: event.repoCollisions,
            },
          }
        })
        return
      }

      case 'requirement.deleted': {
        this.setState((prev) => {
          if (prev.snapshot === null) return prev
          const requirements = prev.snapshot.requirements.filter(req => req.id !== event.requirementId)
          const taskSummaries = omitKeys(prev.snapshot.taskSummaries, [event.requirementId])
          const sessions = omitKeys(prev.snapshot.sessions, event.unboundSessionIds)
          const tasksByRequirement = omitKeys(prev.tasksByRequirement, [event.requirementId])
          const healthByRequirement = omitKeys(prev.healthByRequirement, [event.requirementId])
          const deliveryByRequirement = omitKeys(prev.deliveryByRequirement, [event.requirementId])

          const selectedRequirementId = prev.selectedRequirementId === event.requirementId
            ? null
            : prev.selectedRequirementId
          const activeView = selectedRequirementId === null && prev.activeView === 'requirement'
            ? 'kanban'
            : prev.activeView

          return {
            ...prev,
            selectedRequirementId,
            recentRequirementIds: prev.recentRequirementIds.filter(id => id !== event.requirementId),
            activeView,
            tasksByRequirement,
            healthByRequirement,
            deliveryByRequirement,
            snapshot: {
              ...prev.snapshot,
              rev: Math.max(prev.snapshot.rev, event.rev),
              requirements,
              taskSummaries,
              sessions,
              repoCollisions: event.repoCollisions,
            },
          }
        })
        return
      }

      case 'tasks.changed': {
        this.setState((prev) => {
          const tasksByRequirement = {
            ...prev.tasksByRequirement,
            [event.requirementId]: event.tasks,
          }
          if (prev.snapshot === null) {
            return { ...prev, tasksByRequirement }
          }
          return {
            ...prev,
            tasksByRequirement,
            snapshot: {
              ...prev.snapshot,
              rev: Math.max(prev.snapshot.rev, event.rev),
              taskSummaries: {
                ...prev.snapshot.taskSummaries,
                [event.requirementId]: event.summary,
              },
            },
          }
        })
        return
      }

      case 'session.changed': {
        this.setState((prev) => {
          if (prev.snapshot === null) return prev
          const sid = event.record.sessionId
          const sessions = {
            ...prev.snapshot.sessions,
            [sid]: event.record,
          }
          const prevRuntime = prev.snapshot.sessionRuntime[sid]
            ?? prev.snapshot.unboundSessions.find(item => item.sessionId === sid)
          let nextRuntime: SessionRuntimeInfo | undefined
          if (event.runtime !== undefined) {
            const preservedTitle = event.runtime.title === sid
              && prevRuntime !== undefined
              && prevRuntime.title !== sid
              ? prevRuntime.title
              : event.runtime.title
            nextRuntime = prevRuntime !== undefined
              ? { ...prevRuntime, ...event.runtime, title: preservedTitle }
              : event.runtime
          } else if (prevRuntime !== undefined) {
            nextRuntime = prevRuntime
          }
          const sessionRuntime = nextRuntime !== undefined
            ? { ...prev.snapshot.sessionRuntime, [sid]: nextRuntime }
            : prev.snapshot.sessionRuntime
          const unboundSessions = prev.snapshot.unboundSessions.filter(item => item.sessionId !== sid)
          return {
            ...prev,
            snapshot: {
              ...prev.snapshot,
              rev: Math.max(prev.snapshot.rev, event.rev),
              sessions,
              sessionRuntime,
              unboundSessions,
            },
          }
        })
        return
      }

      case 'session.removed': {
        this.setState((prev) => {
          if (prev.snapshot === null) return prev
          const removedSet = new Set(event.sessionIds)
          const sessions = omitKeys(prev.snapshot.sessions, event.sessionIds)
          const sessionRuntime = omitKeys(prev.snapshot.sessionRuntime, event.sessionIds)
          const unboundSessions = prev.snapshot.unboundSessions.filter(item => !removedSet.has(item.sessionId))
          return {
            ...prev,
            snapshot: {
              ...prev.snapshot,
              rev: Math.max(prev.snapshot.rev, event.rev),
              sessions,
              sessionRuntime,
              unboundSessions,
            },
          }
        })
        return
      }

      case 'archive.changed': {
        this.setState((prev) => {
          if (prev.snapshot === null) return prev
          const archiveBatches = upsertById(prev.snapshot.archiveBatches, event.batch)
          const isArchived = event.batch.revertedAt === undefined
          const pinnedRestoreSet = new Set(event.batch.pinnedSessionIds ?? [])
          let sessionRuntime = prev.snapshot.sessionRuntime
          let runtimeChanged = false
          for (const sid of event.batch.sessionIds) {
            const cur = sessionRuntime[sid]
            if (cur === undefined) continue
            const nextPinned = isArchived ? false : (pinnedRestoreSet.has(sid) ? true : cur.pinned)
            if (cur.archived !== isArchived || cur.pinned !== nextPinned) {
              if (!runtimeChanged) {
                sessionRuntime = { ...sessionRuntime }
                runtimeChanged = true
              }
              sessionRuntime[sid] = {
                ...cur,
                archived: isArchived,
                pinned: nextPinned,
              }
            }
          }
          return {
            ...prev,
            snapshot: {
              ...prev.snapshot,
              rev: Math.max(prev.snapshot.rev, event.rev),
              archiveBatches,
              sessionRuntime,
            },
          }
        })
        return
      }

      case 'capabilities.changed': {
        this.setState((prev) => {
          if (prev.snapshot === null) return prev
          return {
            ...prev,
            snapshot: {
              ...prev.snapshot,
              rev: Math.max(prev.snapshot.rev, event.rev),
              capabilities: event.capabilities,
            },
          }
        })
        return
      }
    }
  }

  async loadRequirementTasks(reqId: string): Promise<WorkTaskView[]> {
    const result = await this.rpc('task.list', { requirementId: reqId })
    this.setState((prev) => {
      const tasksByRequirement = {
        ...prev.tasksByRequirement,
        [reqId]: result.tasks,
      }
      if (prev.snapshot === null) {
        return { ...prev, tasksByRequirement }
      }
      return {
        ...prev,
        tasksByRequirement,
        snapshot: {
          ...prev.snapshot,
          taskSummaries: {
            ...prev.snapshot.taskSummaries,
            [reqId]: result.summary,
          },
        },
      }
    })
    return result.tasks
  }

  async inspectRequirementHealth(reqId: string): Promise<RequirementHealthReport> {
    const report = await this.rpc('requirement.inspectHealth', { requirementId: reqId })
    this.setState(prev => ({
      ...prev,
      healthByRequirement: {
        ...prev.healthByRequirement,
        [reqId]: report,
      },
    }))
    return report
  }

  async inspectRequirementDelivery(reqId: string): Promise<RequirementDeliverySummary> {
    const summary = await this.rpc('requirement.inspectChanges', { requirementId: reqId })
    this.setState(prev => ({
      ...prev,
      deliveryByRequirement: {
        ...prev.deliveryByRequirement,
        [reqId]: summary,
      },
    }))
    return summary
  }

  selectPanel(id: string | null): void {
    this.setState((prev) => {
      if (prev.selectedPanelId === id) return prev
      const currentReq = prev.selectedRequirementId !== null
        ? prev.snapshot?.requirements.find(req => req.id === prev.selectedRequirementId)
        : undefined
      const keepReq = currentReq !== undefined && (id === null || currentReq.panelId === id)
      return {
        ...prev,
        selectedPanelId: id,
        selectedRequirementId: keepReq ? prev.selectedRequirementId : null,
        activeView: !keepReq && prev.activeView === 'requirement' ? 'kanban' : prev.activeView,
      }
    })
  }

  selectRequirement(id: string | null): void {
    this.setState((prev) => {
      if (prev.selectedRequirementId === id && (id === null || prev.recentRequirementIds[0] === id)) {
        return prev
      }
      const targetReq = id !== null
        ? prev.snapshot?.requirements.find(req => req.id === id)
        : undefined
      const selectedPanelId = targetReq !== undefined ? targetReq.panelId : prev.selectedPanelId
      const recentRequirementIds = id !== null
        ? [id, ...prev.recentRequirementIds.filter(existing => existing !== id)].slice(0, MAX_RECENT_REQUIREMENTS)
        : prev.recentRequirementIds
      return {
        ...prev,
        selectedPanelId,
        selectedRequirementId: id,
        recentRequirementIds,
      }
    })
  }

  setActiveView(view: HubActiveView): void {
    this.setState(prev => (prev.activeView === view ? prev : { ...prev, activeView: view }))
  }

  setRequirementTab(tab: HubRequirementTab): void {
    this.setState(prev => (prev.requirementTab === tab ? prev : { ...prev, requirementTab: tab }))
  }

  getSessionLiveStatus(sessionId: string): SessionLiveStatusKind {
    const dshStatus = this.state.dshStatuses.get(sessionId)
    const runtime = this.state.snapshot?.sessionRuntime[sessionId]
    return computeSessionLiveStatus(dshStatus, runtime, this.state.dshStatusBound)
  }

  /**
   * Aggregate attention, failed, running, unread sessions and repo collisions.
   * Consistently filters out blank draft sessions (`blank === true`) via `isVisibleSession`.
   */
  getAttentionSummary(panelId?: string): HubAttentionSummary {
    const snapshot = this.state.snapshot
    const attentionSessions: HubAttentionSessionItem[] = []
    const failedSessions: HubAttentionSessionItem[] = []
    const runningSessions: HubAttentionSessionItem[] = []
    const unreadSessions: HubAttentionSessionItem[] = []

    if (snapshot === null) {
      return {
        attentionSessions,
        failedSessions,
        runningSessions,
        unreadSessions,
        repoCollisions: [],
        unavailableRequirements: [],
      }
    }

    const panelReqs = panelId !== undefined
      ? snapshot.requirements.filter(req => req.panelId === panelId)
      : snapshot.requirements
    const panelReqIds = panelId !== undefined
      ? new Set(panelReqs.map(req => req.id))
      : undefined
    const reqById = new Map(snapshot.requirements.map(req => [req.id, req]))

    for (const record of Object.values(snapshot.sessions)) {
      if (panelId !== undefined && record.panelId !== panelId) continue
      if (!isVisibleSession(record.sessionId, snapshot.sessionRuntime)) continue

      const runtime = snapshot.sessionRuntime[record.sessionId]
      if (runtime?.archived === true) continue

      const status = this.getSessionLiveStatus(record.sessionId)
      if (status === 'idle') continue

      const req = record.requirementId !== undefined ? reqById.get(record.requirementId) : undefined
      const item: HubAttentionSessionItem = {
        sessionId: record.sessionId,
        title: resolveSessionDisplayTitle(record.sessionId, {
          record,
          runtime,
          tasks: record.requirementId !== undefined ? this.state.tasksByRequirement[record.requirementId] : undefined,
          projects: req?.projects,
        }),
        panelId: record.panelId,
        ...(record.requirementId !== undefined ? { requirementId: record.requirementId } : {}),
        role: normalizeManagedSessionRole(record),
        status,
        record,
        ...(runtime !== undefined ? { runtime } : {}),
      }

      switch (status) {
        case 'attention':
          attentionSessions.push(item)
          break
        case 'failed':
          failedSessions.push(item)
          break
        case 'running':
          runningSessions.push(item)
          break
        case 'unread':
          unreadSessions.push(item)
          break
      }
    }

    const repoCollisions = panelReqIds === undefined
      ? snapshot.repoCollisions.slice()
      : snapshot.repoCollisions.filter(collision =>
          collision.requirementIds.some(reqId => panelReqIds.has(reqId)),
        )

    const unavailableRequirements = panelReqs.filter(
      req => snapshot.taskSummaries[req.id]?.unavailable === true,
    )

    return {
      attentionSessions,
      failedSessions,
      runningSessions,
      unreadSessions,
      repoCollisions,
      unavailableRequirements,
    }
  }
}

/** React 19 `useSyncExternalStore` hook for subscribing to a `HubClientStore`. */
export function useHubStore(store: HubClientStore): HubClientStoreState {
  return useSyncExternalStore(
    listener => store.subscribe(listener),
    () => store.getSnapshot(),
    () => store.getSnapshot(),
  )
}
