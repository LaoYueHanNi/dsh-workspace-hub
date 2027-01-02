import type {
  HubErrorCode,
  HubWarning,
  HubWarningCode,
  RequirementStatus,
} from '../shared/types.ts'
import { HubRpcError } from './api.ts'
import type { LocaleKey, TranslateFn } from './locales.ts'

const ERROR_CODE_KEY: Readonly<Record<HubErrorCode, LocaleKey>> = {
  'bad-request': 'errors.bad-request',
  'not-found': 'errors.not-found',
  'session-ownership-conflict': 'errors.session-ownership-conflict',
  'task-revision-conflict': 'errors.task-revision-conflict',
  'task-cycle-detected': 'errors.task-cycle-detected',
  'task-not-ready': 'errors.task-not-ready',
  'task-already-claimed': 'errors.task-already-claimed',
  'requirement-invalid-transition': 'errors.requirement-invalid-transition',
  'requirement-dir-unavailable': 'errors.requirement-dir-unavailable',
  'worktree-branch-conflict': 'errors.worktree-branch-conflict',
  'worktree-dirty': 'errors.worktree-dirty',
  'worktree-service-unavailable': 'errors.worktree-service-unavailable',
  'prompt-dispatch-unavailable': 'errors.prompt-dispatch-unavailable',
  'internal-error': 'errors.internal-error',
}

const WARNING_CODE_KEY: Readonly<Record<HubWarningCode, LocaleKey>> = {
  'write-scope-overlap': 'warnings.write-scope-overlap',
  'write-scope-batch-overlap': 'warnings.write-scope-batch-overlap',
  'agents-md-malformed-markers': 'warnings.agents-md-malformed-markers',
  'manifest-sync-failed': 'warnings.manifest-sync-failed',
  'worktree-service-unavailable': 'warnings.worktree-service-unavailable',
  'worktree-non-git-skipped': 'warnings.worktree-non-git-skipped',
  'worktree-already-absent': 'warnings.worktree-already-absent',
  'worktree-removed-project-leftover': 'warnings.worktree-removed-project-leftover',
  'workspace-reused-existing': 'warnings.workspace-reused-existing',
  'workspace-title-failed': 'warnings.workspace-title-failed',
  'workspace-missing': 'warnings.workspace-missing',
  'workspace-resource-missing': 'warnings.workspace-resource-missing',
  'focus-workspace-unregister-failed': 'warnings.focus-workspace-unregister-failed',
  'tasks-corrupt-backup': 'warnings.tasks-corrupt-backup',
}

const REQ_STATUS_KEY: Readonly<Record<RequirementStatus, LocaleKey>> = {
  triage: 'req.status.triage',
  shaping: 'req.status.shaping',
  in_progress: 'req.status.in_progress',
  in_review: 'req.status.in_review',
  completed: 'req.status.completed',
  canceled: 'req.status.canceled',
}

export interface FormattedHubError {
  /** Localized message intended for end-users (never appends raw English error text). */
  message: string
  /** Optional raw technical detail for tooltips or collapsible diagnostics. */
  detail?: string
  /** Optional form field name extracted from structured `bad-request` details. */
  field?: string
  /** Structured error code when available. */
  code?: HubErrorCode
}

function translateStatusValue(value: unknown, t: TranslateFn): string {
  if (typeof value === 'string' && value in REQ_STATUS_KEY) {
    return t(REQ_STATUS_KEY[value as RequirementStatus])
  }
  return String(value ?? '')
}

function extractFieldFromDetails(details: Record<string, unknown> | undefined): string | undefined {
  if (details === undefined) return undefined
  if (typeof details.field === 'string' && details.field.trim() !== '') {
    return details.field.trim()
  }
  if (Array.isArray(details.path)) {
    const segs = details.path.map(seg => String(seg))
    const cleaned = segs[0] === 'payload' ? segs.slice(1) : segs
    if (cleaned.length > 0) return cleaned.join('.')
  }
  return undefined
}

/**
 * Format a domain/RPC error code into a localized user-facing message.
 */
export function formatHubErrorCode(
  code: HubErrorCode,
  t: TranslateFn,
  details?: Record<string, unknown>,
): string {
  if (code === 'requirement-invalid-transition' && details !== undefined) {
    const from = translateStatusValue(details.from, t)
    const to = translateStatusValue(details.to, t)
    const allowedList = Array.isArray(details.allowed)
      ? details.allowed.map(item => translateStatusValue(item, t)).join('、')
      : ''
    return t('errors.requirement-invalid-transition', {
      from,
      to,
      allowed: allowedList,
    })
  }
  const key = ERROR_CODE_KEY[code] ?? 'errors.internal-error'
  return t(key)
}

/**
 * Single client-side formatter converting any thrown error into localized UI copy,
 * keeping raw host English text separated in `detail` for diagnostics.
 */
export function formatHubError(err: unknown, t: TranslateFn): FormattedHubError {
  if (err instanceof HubRpcError) {
    const message = formatHubErrorCode(err.code, t, err.details)
    const field = extractFieldFromDetails(err.details)
    const detail = err.message.trim() !== '' ? err.message : undefined
    return {
      message,
      code: err.code,
      ...(detail !== undefined ? { detail } : {}),
      ...(field !== undefined ? { field } : {}),
    }
  }
  if (err instanceof Error) {
    return {
      message: t('errors.internal-error'),
      ...(err.message.trim() !== '' ? { detail: err.message } : {}),
    }
  }
  return {
    message: t('errors.internal-error'),
    detail: String(err),
  }
}

/**
 * Translate a single structured `HubWarning` returned by the host.
 */
export function formatHubWarning(warning: HubWarning, t: TranslateFn): string {
  const key = WARNING_CODE_KEY[warning.code]
  if (key !== undefined) {
    return t(key, warning.params)
  }
  return warning.message
}

/**
 * Translate and join an array of structured `HubWarning`s for user-facing notices.
 */
export function formatHubWarnings(warnings: readonly HubWarning[], t: TranslateFn): string {
  return warnings.map(w => formatHubWarning(w, t)).join('；')
}
