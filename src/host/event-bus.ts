import type { HubDomainEvent, HubDomainEventInput } from '../shared/types.ts'

export const DEFAULT_EVENT_BUFFER_SIZE = 200
export const SSE_HEARTBEAT_COMMENT = ': ping\n\n' as const

export interface HubEventBusOptions {
  /** Ring buffer size for incremental replay on SSE reconnect (defaults to 200). */
  bufferSize?: number
  /** Clock provider for deterministic testing (defaults to Date.now). */
  now?: () => number
  /** Callback invoked when a subscriber throws during synchronous delivery. */
  onListenerError?: (error: unknown) => void
}

/** Format a domain event into a standard SSE frame for `/api/workspace-hub/events`. */
export function formatSseEvent(event: HubDomainEvent): string {
  return `id: ${event.rev}\nevent: hub\ndata: ${JSON.stringify(event)}\n\n`
}

/**
 * Monotonic revision event bus with bounded ring-buffer replay for SSE streaming.
 * Every `publish` increments `rev` by 1, appends to the ring buffer, and broadcasts
 * to live subscribers with per-listener error isolation.
 */
export class HubEventBus {
  private rev = 0
  private readonly bufferSize: number
  private readonly now: () => number
  private readonly onListenerError?: (error: unknown) => void
  private readonly buffer: HubDomainEvent[] = []
  private readonly listeners = new Set<(event: HubDomainEvent) => void>()

  constructor(options: HubEventBusOptions = {}) {
    const rawSize = options.bufferSize ?? DEFAULT_EVENT_BUFFER_SIZE
    this.bufferSize = Number.isInteger(rawSize) && rawSize > 0 ? rawSize : DEFAULT_EVENT_BUFFER_SIZE
    this.now = options.now ?? (() => Date.now())
    if (options.onListenerError !== undefined) {
      this.onListenerError = options.onListenerError
    }
  }

  get currentRev(): number {
    return this.rev
  }

  get listenerCount(): number {
    return this.listeners.size
  }

  /** Build the initial SSE handshake frame without advancing `rev`. */
  createConnectedEvent(): Extract<HubDomainEvent, { kind: 'connected' }> {
    return {
      rev: this.rev,
      timestamp: this.now(),
      kind: 'connected',
    }
  }

  /** Publish a domain event with the next monotonic `rev` and notify all subscribers. */
  publish(event: HubDomainEventInput): HubDomainEvent {
    this.rev += 1
    const fullEvent = {
      ...event,
      rev: this.rev,
      timestamp: this.now(),
    } as HubDomainEvent

    this.buffer.push(fullEvent)
    if (this.buffer.length > this.bufferSize) {
      this.buffer.shift()
    }

    for (const listener of [...this.listeners]) {
      try {
        listener(fullEvent)
      } catch (error: unknown) {
        this.onListenerError?.(error)
      }
    }

    return fullEvent
  }

  /** Subscribe to live published events and return an idempotent disposer. */
  subscribe(listener: (event: HubDomainEvent) => void): () => void {
    this.listeners.add(listener)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.listeners.delete(listener)
    }
  }

  /**
   * Compute incremental replay events after `sinceRev`.
   * - Returns `[]` when the client is already caught up (`sinceRev === currentRev`).
   * - Returns incremental buffered events when the gap fits within the ring buffer.
   * - Returns a single `snapshot.reset` event when `sinceRev` is invalid, ahead of the
   *   current server revision (e.g. after server restart), or older than the ring buffer.
   */
  replaySince(sinceRev: number): HubDomainEvent[] {
    if (!Number.isSafeInteger(sinceRev) || sinceRev < 0 || sinceRev > this.rev) {
      return [{ rev: this.rev, timestamp: this.now(), kind: 'snapshot.reset' }]
    }
    if (sinceRev === this.rev) {
      return []
    }
    const oldest = this.buffer[0]
    if (oldest === undefined || sinceRev + 1 < oldest.rev) {
      return [{ rev: this.rev, timestamp: this.now(), kind: 'snapshot.reset' }]
    }
    return this.buffer.filter(ev => ev.rev > sinceRev)
  }
}
