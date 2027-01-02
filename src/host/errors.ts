import type { HubErrorCode, HubErrorPayload } from '../shared/types.ts'

/** Canonical HTTP status mapping for every structured Workspace Hub domain error code. */
export const HUB_ERROR_HTTP_STATUS: Readonly<Record<HubErrorCode, number>> = {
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

/**
 * Structured domain error used across Host storage, services, RPC validation, and routes.
 * Replaces fragile message-regex classification with explicit codes and HTTP statuses.
 */
export class HubDomainError extends Error {
  readonly code: HubErrorCode
  readonly httpStatus: number
  readonly details?: Record<string, unknown>

  constructor(
    code: HubErrorCode,
    httpStatus: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'HubDomainError'
    this.code = code
    this.httpStatus = httpStatus
    if (details !== undefined) {
      this.details = details
    }
  }
}

/** Create a HubDomainError using the canonical HTTP status for the given error code. */
export function createHubError(
  code: HubErrorCode,
  message: string,
  details?: Record<string, unknown>,
): HubDomainError {
  return new HubDomainError(code, HUB_ERROR_HTTP_STATUS[code], message, details)
}

/** Type guard checking whether an unknown thrown value is a HubDomainError. */
export function isHubDomainError(error: unknown): error is HubDomainError {
  return error instanceof HubDomainError
}

/**
 * Convert any thrown value into a structured HTTP status and wire error payload.
 * Never inspects message text to guess error categories.
 */
export function toHubErrorPayload(err: unknown): { status: number; error: HubErrorPayload } {
  if (isHubDomainError(err)) {
    return {
      status: err.httpStatus,
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    }
  }

  const message = err instanceof Error ? err.message : String(err)
  return {
    status: HUB_ERROR_HTTP_STATUS['internal-error'],
    error: {
      code: 'internal-error',
      message,
    },
  }
}
