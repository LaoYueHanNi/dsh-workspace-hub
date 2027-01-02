import { normalizeManagedSessionRole } from '../shared/session-tree.ts'
import type {
  ManagedSessionRecord,
  ManagedSessionRole,
  RequirementProjectRef,
  SessionRuntimeInfo,
  WorkTaskView,
} from '../shared/types.ts'
import type { LocaleKey, TranslateFn } from './locales.ts'

const RAW_SESSION_ID_RE = /^session-[0-9a-f-]{8,}$/i

function isRawSessionIdTitle(title: string | undefined, sessionId: string): boolean {
  if (title === undefined) return true
  const trimmed = title.trim()
  if (trimmed === '' || trimmed === sessionId) return true
  return RAW_SESSION_ID_RE.test(trimmed)
}

function shortSessionId(sessionId: string): string {
  const cleaned = sessionId.replace(/^session-/i, '')
  return cleaned.length > 8 ? cleaned.slice(0, 8) : cleaned
}

export interface ResolveSessionTitleOptions {
  record?: ManagedSessionRecord | undefined
  runtime?: SessionRuntimeInfo | undefined
  tasks?: readonly WorkTaskView[] | undefined
  projects?: readonly RequirementProjectRef[] | undefined
  t?: TranslateFn | undefined
}

/**
 * Resolve a human-readable session title without leaking raw `session-<uuid>` strings:
 * 1. Real host title (non-empty, non-UUID)
 * 2. Linked task (`T-2 结算接口支持优惠券预览`, or `T-2 · 任务` when task details are not loaded yet)
 * 3. Linked project + role (`acme-api · 项目`)
 * 4. Role + short ID (`统筹 (2bff3f9a)`)
 */
export function resolveSessionDisplayTitle(
  sessionId: string,
  options: ResolveSessionTitleOptions = {},
): string {
  const { record, runtime, tasks, projects, t } = options
  if (!isRawSessionIdTitle(runtime?.title, sessionId)) {
    return runtime!.title.trim()
  }

  const role: ManagedSessionRole | undefined = record !== undefined
    ? normalizeManagedSessionRole(record)
    : undefined
  const roleLabel = role !== undefined && t !== undefined
    ? t(`session.role.${role}` as LocaleKey)
    : role

  if (record?.taskId !== undefined) {
    const matchedTask = tasks?.find(item => item.id === record.taskId)
    if (matchedTask !== undefined) {
      return `${matchedTask.id} ${matchedTask.title}`
    }
    return roleLabel !== undefined ? `${record.taskId} · ${roleLabel}` : record.taskId
  }

  if (record?.projectId !== undefined) {
    const matchedProject = projects?.find(item => item.projectId === record.projectId)
    if (matchedProject !== undefined) {
      return roleLabel !== undefined
        ? `${matchedProject.nameSnapshot} · ${roleLabel}`
        : matchedProject.nameSnapshot
    }
  }

  const shortId = shortSessionId(sessionId)
  if (roleLabel !== undefined) {
    return `${roleLabel} (${shortId})`
  }
  return shortId
}
