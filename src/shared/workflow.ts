import type { Requirement, RequirementStatus, RequirementTaskSummary } from './types.ts'

/**
 * Allowed requirement stage transitions (strong constraints with flexible rollbacks).
 */
export const REQUIREMENT_TRANSITIONS: Readonly<Record<RequirementStatus, readonly RequirementStatus[]>> = {
  triage: ['shaping', 'in_progress', 'canceled'],
  shaping: ['triage', 'in_progress', 'canceled'],
  in_progress: ['shaping', 'in_review', 'canceled'],
  in_review: ['in_progress', 'completed', 'canceled'],
  completed: ['in_progress'],
  canceled: ['triage'],
}

/** Stages allowed when creating a new requirement. */
export const INITIAL_REQUIREMENT_STATUSES: readonly RequirementStatus[] = [
  'triage',
  'shaping',
  'in_progress',
]

/** Returns whether a status is permitted as the initial stage of a new requirement. */
export function isValidInitialRequirementStatus(status: RequirementStatus): boolean {
  return INITIAL_REQUIREMENT_STATUSES.includes(status)
}

/** Returns the list of legal target stages reachable in one step from `from`. */
export function allowedTargets(from: RequirementStatus): readonly RequirementStatus[] {
  return REQUIREMENT_TRANSITIONS[from]
}

/** Returns true when transitioning from `from` to `to` is allowed by the workflow table. */
export function canTransition(from: RequirementStatus, to: RequirementStatus): boolean {
  if (from === to) return false
  return REQUIREMENT_TRANSITIONS[from].includes(to)
}

/**
 * Compute an advisory next-stage suggestion from the requirement's current stage and task summary.
 * Never mutates state automatically.
 */
export function suggestNextStatus(
  req: Pick<Requirement, 'status'>,
  summary?: RequirementTaskSummary,
): RequirementStatus | undefined {
  if (summary === undefined || summary.unavailable === true) return undefined

  if (req.status === 'shaping' && summary.ready > 0) {
    return 'in_progress'
  }

  if (req.status === 'in_progress') {
    const activeTotal = summary.total - summary.canceled
    if (activeTotal > 0 && summary.done === activeTotal) {
      return 'in_review'
    }
  }

  return undefined
}
