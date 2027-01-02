import type {
  ManagedSessionRecord,
  SessionToolsCreatedEvent,
  SessionToolsMessageSentEvent,
} from '../shared/types.ts'
import { matchProjectByCwd } from '../shared/naming.ts'
import { normalizeManagedSessionRole, resolveRequirementSessionRole } from '../shared/session-tree.ts'
import type {
  DshAdapterLike,
  DshHostContextLike,
  HubEventBusLike,
  RegistryStoreLike,
  SessionBridgeLike,
} from './contracts.ts'

/**
 * Robust matcher for `@laoyuehanni/dsh-session-tools` handoff envelopes:
 * `[来自会话「<title>」(<sessionId>)]\n\n...`
 * Uses `[^\r\n]+` for title so titles containing `」` do not prematurely truncate.
 */
export const SESSION_TOOLS_ENVELOPE_RE = /^\[来自会话「([^\r\n]+)」\(([^\r\n()]+)\)\](?:\r?\n\r?\n|\r?\n|$)/u

export function extractSenderSessionIdFromEnvelope(text: string): string | undefined {
  const match = SESSION_TOOLS_ENVELOPE_RE.exec(text)
  if (match === null) return undefined
  const senderId = match[2]?.trim()
  return senderId !== undefined && senderId !== '' ? senderId : undefined
}

function extractTextFromUserMessage(message: unknown): string {
  if (typeof message === 'string') return message
  if (typeof message !== 'object' || message === null) return ''
  const record = message as Record<string, unknown>
  if (typeof record.text === 'string') return record.text
  if (typeof record.content === 'string') return record.content
  if (Array.isArray(record.content)) {
    const parts: string[] = []
    for (const block of record.content) {
      if (typeof block === 'string') {
        parts.push(block)
      } else if (typeof block === 'object' && block !== null) {
        const text = (block as { text?: unknown }).text
        if (typeof text === 'string') parts.push(text)
      }
    }
    return parts.join('\n')
  }
  return ''
}

function extractDeletedSessionIds(payload: unknown): string[] {
  if (typeof payload === 'string') return [payload]
  if (Array.isArray(payload)) return payload.filter((item): item is string => typeof item === 'string')
  if (typeof payload !== 'object' || payload === null) return []
  const rec = payload as Record<string, unknown>
  if (Array.isArray(rec.sessionIds)) {
    return rec.sessionIds.filter((item): item is string => typeof item === 'string')
  }
  if (typeof rec.sessionId === 'string') return [rec.sessionId]
  return []
}

export interface SessionBridgeDeps {
  registry: RegistryStoreLike
  dsh: DshAdapterLike
  eventBus: HubEventBusLike
}

export class SessionBridge implements SessionBridgeLike {
  private readonly nonBlankNotified = new Set<string>()

  constructor(
    private readonly ctx: DshHostContextLike,
    private readonly deps: SessionBridgeDeps,
  ) {}

  private warn(message: string): void {
    this.ctx.logger?.warn?.(`[workspace-hub] ${message}`)
  }

  private publishSessionChanged(record: ManagedSessionRecord): void {
    this.deps.eventBus.publish({
      kind: 'session.changed',
      record,
    })
  }

  install(): () => void {
    const disposers: Array<() => void> = []

    // Channel 1: Real-time Cordis events from @laoyuehanni/dsh-session-tools
    disposers.push(this.ctx.on('session-tools/session-created', (event: unknown) => {
      void this.handleSessionToolsCreated(event as SessionToolsCreatedEvent).catch((error: unknown) => {
        this.warn(`session-bridge event handling failed: ${String(error)}`)
      })
    }))

    disposers.push(this.ctx.on('session-tools/message-sent', (event: unknown) => {
      void this.handleSessionToolsMessageSent(event as SessionToolsMessageSentEvent).catch((error: unknown) => {
        this.warn(`session-bridge message-sent handling failed: ${String(error)}`)
      })
    }))

    // Channel 2a: Auto-adopt new sessions created directly inside a requirement workspace
    disposers.push(this.ctx.on('session/created', (session: unknown) => {
      const s = session as { id?: string; header?: { cwd?: string } } | undefined
      if (s?.id === undefined) return
      void this.handleHostSessionCreated(s.id, s.header?.cwd).catch((error: unknown) => {
        this.warn(`session-bridge session/created failed: ${String(error)}`)
      })
    }))

    // Channel 2b: Envelope fallback on live inbox insertion
    disposers.push(this.ctx.on('agent/inbox/inserted', (payload: unknown) => {
      const p = payload as {
        agent?: { id?: string; session?: { id?: string; header?: { cwd?: string } } }
        message?: unknown
      } | undefined
      const sessionId = p?.agent?.session?.id ?? p?.agent?.id
      if (sessionId === undefined || p?.message === undefined) return
      void this.handleEnvelopeCandidate(sessionId, p.message, p.agent?.session?.header?.cwd).catch((error: unknown) => {
        this.warn(`session-bridge inbox fallback failed: ${String(error)}`)
      })
    }))

    // Channel 2c & WorkspaceChanges / Title tracker on durable `session/event`
    disposers.push(this.ctx.on('session/event', (session: unknown, event: unknown) => {
      const s = session as { id?: string; header?: { cwd?: string } } | undefined
      const ev = event as {
        type?: string
        seq?: unknown
        data?: { source?: { kind?: string }; turn?: unknown; title?: unknown }
      } | undefined
      if (s?.id === undefined || ev === undefined) return

      if (ev.type === 'workspace/changes') {
        if (typeof ev.seq === 'number' && Number.isFinite(ev.seq)) {
          const turn = typeof ev.data?.turn === 'number' && Number.isFinite(ev.data.turn) ? ev.data.turn : 0
          this.deps.dsh.trackWorkspaceChangesEvent(s.id, ev.seq, turn)
        }
        return
      }

      if (ev.type === 'session/title') {
        const nextTitle = typeof ev.data?.title === 'string' ? ev.data.title.trim() : ''
        if (nextTitle === '') return
        const rec = this.deps.registry.getSnapshot().sessions[s.id]
        if (rec === undefined) return
        const headerCwd = s.header?.cwd
        this.nonBlankNotified.add(s.id)
        this.deps.eventBus.publish({
          kind: 'session.changed',
          record: rec,
          runtime: {
            sessionId: s.id,
            title: nextTitle,
            ...(headerCwd !== undefined ? { cwd: headerCwd } : {}),
            ...(rec.workspaceId !== undefined ? { workspaceId: rec.workspaceId } : {}),
            archived: false,
            pinned: false,
            active: false,
            blank: false,
            existsInHost: true,
          },
        })
        return
      }

      if (ev.type !== 'user/message') return
      const sourceKind = ev.data?.source?.kind
      if (sourceKind !== undefined && sourceKind !== 'user') return
      const sid = s.id
      const headerCwd = s.header?.cwd
      void this.handleEnvelopeCandidate(sid, ev.data, headerCwd)
        .then((handled) => {
          if (handled) {
            this.nonBlankNotified.add(sid)
            return
          }
          if (this.nonBlankNotified.has(sid)) return
          const rec = this.deps.registry.getSnapshot().sessions[sid]
          if (rec === undefined) return
          this.nonBlankNotified.add(sid)
          this.deps.eventBus.publish({
            kind: 'session.changed',
            record: rec,
            runtime: {
              sessionId: sid,
              title: sid,
              ...(headerCwd !== undefined ? { cwd: headerCwd } : {}),
              ...(rec.workspaceId !== undefined ? { workspaceId: rec.workspaceId } : {}),
              archived: false,
              pinned: false,
              active: false,
              blank: false,
              existsInHost: true,
            },
          })
        })
        .catch((error: unknown) => {
          this.warn(`session-bridge session/event fallback failed: ${String(error)}`)
        })
    }))

    // Keep ledger clean when a session is permanently deleted from the host
    disposers.push(this.ctx.on('workspace/session-deleted', (payload: unknown) => {
      const ids = extractDeletedSessionIds(payload)
      if (ids.length === 0) return
      for (const id of ids) {
        this.nonBlankNotified.delete(id)
      }
      void this.deps.registry
        .removeSessions(ids)
        .then((removed) => {
          if (removed.length > 0) {
            this.deps.eventBus.publish({
              kind: 'session.removed',
              sessionIds: removed,
            })
          }
        })
        .catch((error: unknown) => {
          this.warn(`session-bridge cleanup on session-deleted failed: ${String(error)}`)
        })
    }))

    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // Best-effort listener disposal.
        }
      }
    }
  }

  /**
   * Channel 1: adopt a derived session emitted by `@laoyuehanni/dsh-session-tools`
   * (including optional `event.taskId` pass-through).
   */
  async handleSessionToolsCreated(event: SessionToolsCreatedEvent): Promise<boolean> {
    if (!event?.fromSessionId || !event?.toSessionId) return false
    const snapshot = this.deps.registry.getSnapshot()
    const parent = snapshot.sessions[event.fromSessionId]
    if (parent === undefined) return false

    let targetReq = parent.scope === 'requirement' && parent.requirementId !== undefined
      ? snapshot.requirements.find(r => r.id === parent.requirementId)
      : undefined

    if (targetReq === undefined && parent.scope === 'panel-discussion' && event.workspaceId) {
      targetReq = snapshot.requirements.find(r => r.workspaceId === event.workspaceId)
    }
    if (targetReq === undefined) return false

    const matchedProjectId = matchProjectByCwd(event.cwd, targetReq.projects)
    const eventTaskId = event.taskId !== undefined && event.taskId.trim() !== ''
      ? event.taskId.trim()
      : undefined
    const existing = snapshot.sessions[event.toSessionId]

    if (existing !== undefined) {
      // Single-ownership invariant: never overwrite a different owner; only fill missing lineage on same owner.
      if (existing.scope === 'requirement' && existing.requirementId === targetReq.id) {
        const needsParent = existing.parentSessionId === undefined
        const needsProject = existing.projectId === undefined && matchedProjectId !== undefined
        const needsTask = existing.taskId === undefined && eventTaskId !== undefined
        const needsWorkspace = existing.workspaceId === undefined && Boolean(event.workspaceId)
        const upgradeAuto = existing.source === 'workspace-auto'
        const reclassifyCoordinator = !upgradeAuto
          && needsTask
          && normalizeManagedSessionRole(existing) === 'coordinator'
        if (needsParent || needsProject || needsTask || needsWorkspace || upgradeAuto) {
          const nextRole = upgradeAuto
            ? ('derived' as const)
            : reclassifyCoordinator
              ? resolveRequirementSessionRole({
                  projectId: needsProject ? matchedProjectId : existing.projectId,
                  taskId: eventTaskId,
                  currentRole: existing.role,
                })
              : undefined
          const updated = await this.deps.registry.updateSession(event.toSessionId, {
            ...(needsParent ? { parentSessionId: event.fromSessionId } : {}),
            ...(upgradeAuto ? { role: 'derived' as const, source: 'session-tools-event' as const } : {}),
            ...(!upgradeAuto && nextRole !== undefined ? { role: nextRole } : {}),
            ...(needsProject ? { projectId: matchedProjectId } : {}),
            ...(needsTask ? { taskId: eventTaskId } : {}),
            ...(needsWorkspace ? { workspaceId: event.workspaceId } : {}),
          })
          if (updated !== undefined) {
            this.publishSessionChanged(updated)
            return true
          }
        }
      }
      return false
    }

    const record = await this.deps.registry.bindSession({
      sessionId: event.toSessionId,
      scope: 'requirement',
      panelId: targetReq.panelId,
      requirementId: targetReq.id,
      role: 'derived',
      ...(matchedProjectId !== undefined ? { projectId: matchedProjectId } : {}),
      ...(eventTaskId !== undefined ? { taskId: eventTaskId } : {}),
      parentSessionId: event.fromSessionId,
      source: 'session-tools-event',
      ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
    })
    this.publishSessionChanged(record)
    return true
  }

  /**
   * If a message is sent from a requirement session to an unbound session residing inside
   * the same requirement workspace, gently record lineage.
   */
  async handleSessionToolsMessageSent(event: SessionToolsMessageSentEvent): Promise<boolean> {
    if (!event?.fromSessionId || !event?.toSessionId) return false
    const snapshot = this.deps.registry.getSnapshot()
    if (snapshot.sessions[event.toSessionId] !== undefined) return false
    const parent = snapshot.sessions[event.fromSessionId]
    if (parent === undefined || parent.scope !== 'requirement' || parent.requirementId === undefined) return false
    const req = snapshot.requirements.find(r => r.id === parent.requirementId)
    if (req === undefined) return false

    const targetWsId = this.deps.dsh.resolveWorkspaceIdForSession(event.toSessionId)
    if (targetWsId !== req.workspaceId) return false
    const cwd = this.deps.dsh.getSessionCwd(event.toSessionId)
    const matchedProjectId = matchProjectByCwd(cwd, req.projects)

    const record = await this.deps.registry.bindSession({
      sessionId: event.toSessionId,
      scope: 'requirement',
      panelId: req.panelId,
      requirementId: req.id,
      role: 'derived',
      ...(matchedProjectId !== undefined ? { projectId: matchedProjectId } : {}),
      parentSessionId: event.fromSessionId,
      source: 'session-tools-event',
      workspaceId: targetWsId,
    })
    this.publishSessionChanged(record)
    return true
  }

  /**
   * Channel 2a: auto-register sessions spawned directly inside a requirement's DSH workspace.
   */
  async handleHostSessionCreated(sessionId: string, cwd?: string): Promise<boolean> {
    const snapshot = this.deps.registry.getSnapshot()
    if (snapshot.sessions[sessionId] !== undefined) return false
    const workspaceId = this.deps.dsh.resolveWorkspaceIdForSession(sessionId)
    if (workspaceId === undefined) return false
    const req = snapshot.requirements.find(r => r.workspaceId === workspaceId)
    if (req === undefined) return false

    const effectiveCwd = cwd ?? this.deps.dsh.getSessionCwd(sessionId)
    const matchedProjectId = matchProjectByCwd(effectiveCwd, req.projects)
    const record = await this.deps.registry.bindSession({
      sessionId,
      scope: 'requirement',
      panelId: req.panelId,
      requirementId: req.id,
      role: 'coordinator',
      ...(matchedProjectId !== undefined ? { projectId: matchedProjectId } : {}),
      source: 'workspace-auto',
      workspaceId,
    })
    this.publishSessionChanged(record)
    return true
  }

  /**
   * Channel 2b/c: envelope fallback when `dsh-session-tools` has not been upgraded to emit Cordis events yet.
   */
  async handleEnvelopeCandidate(sessionId: string, message: unknown, fallbackCwd?: string): Promise<boolean> {
    const text = extractTextFromUserMessage(message)
    if (text === '') return false
    const fromSessionId = extractSenderSessionIdFromEnvelope(text)
    if (fromSessionId === undefined || fromSessionId === sessionId) return false

    const snapshot = this.deps.registry.getSnapshot()
    const parent = snapshot.sessions[fromSessionId]
    if (parent === undefined || parent.scope !== 'requirement' || parent.requirementId === undefined) {
      return false
    }
    const req = snapshot.requirements.find(r => r.id === parent.requirementId)
    if (req === undefined) return false

    const cwd = fallbackCwd ?? this.deps.dsh.getSessionCwd(sessionId)
    const matchedProjectId = matchProjectByCwd(cwd, req.projects)
    const workspaceId = this.deps.dsh.resolveWorkspaceIdForSession(sessionId)
    const existing = snapshot.sessions[sessionId]

    if (existing !== undefined) {
      // Upgrade an auto-adopted session in the same requirement to derived lineage when envelope arrives.
      if (existing.scope === 'requirement' && existing.requirementId === req.id && existing.parentSessionId === undefined) {
        const updated = await this.deps.registry.updateSession(sessionId, {
          parentSessionId: fromSessionId,
          ...(existing.source === 'workspace-auto'
            ? { role: 'derived' as const, source: 'envelope-fallback' as const }
            : {}),
          ...(existing.projectId === undefined && matchedProjectId !== undefined ? { projectId: matchedProjectId } : {}),
          ...(existing.workspaceId === undefined && workspaceId !== undefined ? { workspaceId } : {}),
        })
        if (updated !== undefined) {
          this.publishSessionChanged(updated)
          return true
        }
      }
      return false
    }

    const record = await this.deps.registry.bindSession({
      sessionId,
      scope: 'requirement',
      panelId: req.panelId,
      requirementId: req.id,
      role: 'derived',
      ...(matchedProjectId !== undefined ? { projectId: matchedProjectId } : {}),
      parentSessionId: fromSessionId,
      source: 'envelope-fallback',
      ...(workspaceId !== undefined ? { workspaceId } : {}),
    })
    this.publishSessionChanged(record)
    return true
  }
}
