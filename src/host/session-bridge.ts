import type { StoreManager } from '../store.ts'
import type { SessionToolsCreatedEvent, SessionToolsMessageSentEvent } from '../types.ts'
import { matchProjectByCwd } from '../utils/path.ts'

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

export interface SessionBridgeHost {
  on(event: string, listener: (...args: unknown[]) => unknown): () => void
  resolveWorkspaceIdForSession(sessionId: string): string | undefined
  getSessionCwd(sessionId: string): string | undefined
  onWarning?: (message: string) => void
}

export class SessionBridge {
  constructor(
    private readonly store: StoreManager,
    private readonly host: SessionBridgeHost,
  ) {}

  install(): () => void {
    const disposers: Array<() => void> = []

    // Channel 1: Real-time Cordis events from @laoyuehanni/dsh-session-tools
    disposers.push(this.host.on('session-tools/session-created', (event: unknown) => {
      void this.handleSessionToolsCreated(event as SessionToolsCreatedEvent).catch((error: unknown) => {
        this.host.onWarning?.(`session-bridge event handling failed: ${String(error)}`)
      })
    }))

    disposers.push(this.host.on('session-tools/message-sent', (event: unknown) => {
      void this.handleSessionToolsMessageSent(event as SessionToolsMessageSentEvent).catch((error: unknown) => {
        this.host.onWarning?.(`session-bridge message-sent handling failed: ${String(error)}`)
      })
    }))

    // Channel 2a: Auto-adopt new sessions created directly inside a requirement workspace
    disposers.push(this.host.on('session/created', (session: unknown) => {
      const s = session as { id?: string; header?: { cwd?: string } } | undefined
      if (s?.id === undefined) return
      void this.handleHostSessionCreated(s.id, s.header?.cwd).catch((error: unknown) => {
        this.host.onWarning?.(`session-bridge session/created failed: ${String(error)}`)
      })
    }))

    // Channel 2b: Envelope fallback on live inbox insertion
    disposers.push(this.host.on('agent/inbox/inserted', (payload: unknown) => {
      const p = payload as {
        agent?: { id?: string; session?: { id?: string; header?: { cwd?: string } } }
        message?: unknown
      } | undefined
      const sessionId = p?.agent?.session?.id ?? p?.agent?.id
      if (sessionId === undefined || p?.message === undefined) return
      void this.handleEnvelopeCandidate(sessionId, p.message, p.agent?.session?.header?.cwd).catch((error: unknown) => {
        this.host.onWarning?.(`session-bridge inbox fallback failed: ${String(error)}`)
      })
    }))

    // Channel 2c: Envelope fallback on durable user/message event
    disposers.push(this.host.on('session/event', (session: unknown, event: unknown) => {
      const s = session as { id?: string; header?: { cwd?: string } } | undefined
      const ev = event as { type?: string; data?: { source?: { kind?: string } } } | undefined
      if (s?.id === undefined || ev?.type !== 'user/message') return
      const sourceKind = ev.data?.source?.kind
      if (sourceKind !== undefined && sourceKind !== 'user') return
      void this.handleEnvelopeCandidate(s.id, ev.data, s.header?.cwd).catch((error: unknown) => {
        this.host.onWarning?.(`session-bridge session/event fallback failed: ${String(error)}`)
      })
    }))

    // Keep ledger clean when a session is permanently deleted from the host
    disposers.push(this.host.on('workspace/session-deleted', (payload: unknown) => {
      const ids = extractDeletedSessionIds(payload)
      if (ids.length === 0) return
      void this.store.removeSessions(ids).catch((error: unknown) => {
        this.host.onWarning?.(`session-bridge cleanup on session-deleted failed: ${String(error)}`)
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
   * Channel 1: adopt a derived session emitted by `@laoyuehanni/dsh-session-tools`.
   */
  async handleSessionToolsCreated(event: SessionToolsCreatedEvent): Promise<boolean> {
    if (!event?.fromSessionId || !event?.toSessionId) return false
    const snapshot = this.store.getSnapshot()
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
    const existing = snapshot.sessions[event.toSessionId]
    if (existing !== undefined) {
      // Single-ownership invariant: never overwrite a different owner; only fill missing lineage on same owner.
      if (existing.scope === 'requirement' && existing.requirementId === targetReq.id) {
        if (existing.parentSessionId === undefined || (existing.projectId === undefined && matchedProjectId !== undefined)) {
          await this.store.bindSession({
            ...existing,
            ...(existing.parentSessionId === undefined ? { parentSessionId: event.fromSessionId } : {}),
            ...(existing.projectId === undefined && matchedProjectId !== undefined ? { projectId: matchedProjectId } : {}),
            ...(existing.workspaceId === undefined && event.workspaceId ? { workspaceId: event.workspaceId } : {}),
          })
          return true
        }
      }
      return false
    }

    await this.store.bindSession({
      sessionId: event.toSessionId,
      scope: 'requirement',
      panelId: targetReq.panelId,
      requirementId: targetReq.id,
      role: 'derived',
      ...(matchedProjectId !== undefined ? { projectId: matchedProjectId } : {}),
      parentSessionId: event.fromSessionId,
      source: 'session-tools-event',
      ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
    })
    return true
  }

  /**
   * If a message is sent from a requirement session to an unbound session residing inside
   * the same requirement workspace, gently record lineage.
   */
  async handleSessionToolsMessageSent(event: SessionToolsMessageSentEvent): Promise<boolean> {
    if (!event?.fromSessionId || !event?.toSessionId) return false
    const snapshot = this.store.getSnapshot()
    if (snapshot.sessions[event.toSessionId] !== undefined) return false
    const parent = snapshot.sessions[event.fromSessionId]
    if (parent === undefined || parent.scope !== 'requirement' || parent.requirementId === undefined) return false
    const req = snapshot.requirements.find(r => r.id === parent.requirementId)
    if (req === undefined) return false

    const targetWsId = this.host.resolveWorkspaceIdForSession(event.toSessionId)
    if (targetWsId !== req.workspaceId) return false
    const cwd = this.host.getSessionCwd(event.toSessionId)
    const matchedProjectId = matchProjectByCwd(cwd, req.projects)

    await this.store.bindSession({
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
    return true
  }

  /**
   * Channel 2a: auto-register sessions spawned directly inside a requirement's DSH workspace.
   */
  async handleHostSessionCreated(sessionId: string, cwd?: string): Promise<boolean> {
    const snapshot = this.store.getSnapshot()
    if (snapshot.sessions[sessionId] !== undefined) return false
    const workspaceId = this.host.resolveWorkspaceIdForSession(sessionId)
    if (workspaceId === undefined) return false
    const req = snapshot.requirements.find(r => r.workspaceId === workspaceId)
    if (req === undefined) return false

    const effectiveCwd = cwd ?? this.host.getSessionCwd(sessionId)
    const matchedProjectId = matchProjectByCwd(effectiveCwd, req.projects)
    await this.store.bindSession({
      sessionId,
      scope: 'requirement',
      panelId: req.panelId,
      requirementId: req.id,
      role: 'coordinator',
      ...(matchedProjectId !== undefined ? { projectId: matchedProjectId } : {}),
      source: 'workspace-auto',
      workspaceId,
    })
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

    const snapshot = this.store.getSnapshot()
    const parent = snapshot.sessions[fromSessionId]
    if (parent === undefined || parent.scope !== 'requirement' || parent.requirementId === undefined) {
      return false
    }
    const req = snapshot.requirements.find(r => r.id === parent.requirementId)
    if (req === undefined) return false

    const cwd = fallbackCwd ?? this.host.getSessionCwd(sessionId)
    const matchedProjectId = matchProjectByCwd(cwd, req.projects)
    const workspaceId = this.host.resolveWorkspaceIdForSession(sessionId)
    const existing = snapshot.sessions[sessionId]

    if (existing !== undefined) {
      // Upgrade an auto-adopted session in the same requirement to derived lineage when envelope arrives.
      if (existing.scope === 'requirement' && existing.requirementId === req.id && existing.parentSessionId === undefined) {
        await this.store.mutate((draft) => {
          const current = draft.sessions[sessionId]
          if (current === undefined) return
          current.parentSessionId = fromSessionId
          if (current.source === 'workspace-auto') {
            current.role = 'derived'
            current.source = 'envelope-fallback'
          }
          if (current.projectId === undefined && matchedProjectId !== undefined) {
            current.projectId = matchedProjectId
          }
          if (current.workspaceId === undefined && workspaceId !== undefined) {
            current.workspaceId = workspaceId
          }
        })
        return true
      }
      return false
    }

    await this.store.bindSession({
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
    return true
  }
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
