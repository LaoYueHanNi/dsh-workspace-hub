import { describe, expect, it, vi } from 'vitest'
import {
  createHubError,
  HUB_ERROR_HTTP_STATUS,
  HubDomainError,
  isHubDomainError,
  toHubErrorPayload,
} from '../src/host/errors.ts'
import {
  formatSseEvent,
  HubEventBus,
  SSE_HEARTBEAT_COMMENT,
} from '../src/host/event-bus.ts'
import { resolvePathWithinRoot } from '../src/host/path-utils.ts'
import type { HubDomainEvent, HubErrorCode } from '../src/shared/types.ts'

describe('v2 structured domain errors & host path guard', () => {
  it('maps all 14 HubErrorCode values to their canonical HTTP status codes', () => {
    const expected: Record<HubErrorCode, number> = {
      'bad-request': 400,
      'not-found': 404,
      'session-ownership-conflict': 409,
      'task-revision-conflict': 409,
      'task-cycle-detected': 409,
      'task-not-ready': 409,
      'task-already-claimed': 409,
      'requirement-invalid-transition': 409,
      'requirement-dir-unavailable': 409,
      'worktree-branch-conflict': 409,
      'worktree-dirty': 409,
      'worktree-service-unavailable': 503,
      'prompt-dispatch-unavailable': 503,
      'internal-error': 500,
    }
    expect(HUB_ERROR_HTTP_STATUS).toEqual(expected)
  })

  it('classifies HubDomainError cleanly and never uses message regex for plain Errors', () => {
    const domainErr = createHubError('task-revision-conflict', 'Revision mismatch', {
      expected: 2,
      actual: 3,
    })
    expect(isHubDomainError(domainErr)).toBe(true)
    expect(toHubErrorPayload(domainErr)).toEqual({
      status: 409,
      error: {
        code: 'task-revision-conflict',
        message: 'Revision mismatch',
        details: { expected: 2, actual: 3 },
      },
    })

    // Plain Error mentioning "not found" must stay 500 internal-error (no regex guessing).
    const plain = new Error('Requirement not found')
    expect(isHubDomainError(plain)).toBe(false)
    expect(toHubErrorPayload(plain)).toEqual({
      status: 500,
      error: {
        code: 'internal-error',
        message: 'Requirement not found',
      },
    })
  })

  it('rejects path traversal, NUL bytes, and empty paths with 400 HubDomainError', () => {
    const ok = resolvePathWithinRoot('/tmp/req-dir', 'docs/plan.mmd')
    expect(ok.relativePath).toBe('docs/plan.mmd')

    const rootSelf = resolvePathWithinRoot('/tmp/req-dir', '.')
    expect(rootSelf.relativePath).toBe('')

    for (const bad of ['', '   ', 'a\0b', '../secret.txt', '/etc/passwd']) {
      let caught: unknown
      try {
        resolvePathWithinRoot('/tmp/req-dir', bad)
      } catch (err: unknown) {
        caught = err
      }
      expect(caught).toBeInstanceOf(HubDomainError)
      expect((caught as HubDomainError).code).toBe('bad-request')
      expect((caught as HubDomainError).httpStatus).toBe(400)
    }
  })
})

describe('v2 HubEventBus & SSE formatting', () => {
  it('assigns monotonic revisions, isolates subscriber errors, and formats SSE frames', () => {
    let clock = 10_000
    const onListenerError = vi.fn()
    const bus = new HubEventBus({ bufferSize: 3, now: () => (clock += 1), onListenerError })

    expect(bus.currentRev).toBe(0)
    const connected = bus.createConnectedEvent()
    expect(connected.kind).toBe('connected')
    expect(connected.rev).toBe(0)
    expect(bus.currentRev).toBe(0)

    const received: HubDomainEvent[] = []
    const unsubBad = bus.subscribe(() => {
      throw new Error('listener boom')
    })
    const unsubGood = bus.subscribe(ev => received.push(ev))
    expect(bus.listenerCount).toBe(2)

    const ev1 = bus.publish({ kind: 'session.removed', sessionIds: ['s-1'] })
    expect(ev1.rev).toBe(1)
    expect(onListenerError).toHaveBeenCalledTimes(1)
    expect(received).toEqual([ev1])

    const frame = formatSseEvent(ev1)
    expect(frame).toBe(`id: 1\nevent: hub\ndata: ${JSON.stringify(ev1)}\n\n`)
    expect(SSE_HEARTBEAT_COMMENT).toBe(': ping\n\n')

    // Disposers are idempotent.
    unsubBad()
    unsubBad()
    unsubGood()
    expect(bus.listenerCount).toBe(0)
  })

  it('replays buffered incremental events or falls back to snapshot.reset on ring overflow or invalid rev', () => {
    let clock = 20_000
    const bus = new HubEventBus({ bufferSize: 3, now: () => (clock += 1) })

    bus.publish({ kind: 'session.removed', sessionIds: ['s-1'] }) // rev 1
    bus.publish({ kind: 'session.removed', sessionIds: ['s-2'] }) // rev 2
    expect(bus.replaySince(0).map(e => e.rev)).toEqual([1, 2])
    expect(bus.replaySince(2)).toEqual([])

    bus.publish({ kind: 'session.removed', sessionIds: ['s-3'] }) // rev 3
    bus.publish({ kind: 'session.removed', sessionIds: ['s-4'] }) // rev 4 (evicts rev 1; buffer = [2,3,4])
    bus.publish({ kind: 'session.removed', sessionIds: ['s-5'] }) // rev 5 (evicts rev 2; buffer = [3,4,5])

    // Exact boundary: sinceRev = 2 needs [3, 4, 5], all still in buffer.
    expect(bus.replaySince(2).map(e => e.rev)).toEqual([3, 4, 5])
    expect(bus.replaySince(4).map(e => e.rev)).toEqual([5])
    expect(bus.replaySince(5)).toEqual([])

    // Overflow: sinceRev = 1 misses rev 2 -> snapshot.reset.
    expect(bus.replaySince(1).map(e => e.kind)).toEqual(['snapshot.reset'])
    // Server restart / ahead client rev -> snapshot.reset.
    expect(bus.replaySince(99).map(e => e.kind)).toEqual(['snapshot.reset'])
    // Invalid sinceRev -> snapshot.reset.
    expect(bus.replaySince(-1).map(e => e.kind)).toEqual(['snapshot.reset'])
    expect(bus.replaySince(1.5).map(e => e.kind)).toEqual(['snapshot.reset'])
  })
})
