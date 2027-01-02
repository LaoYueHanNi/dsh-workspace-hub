import { useEffect, useRef, useState } from 'react'
import type {
  Requirement,
  WorkTaskView,
} from '../../../shared/types.ts'
import { hubApi } from '../../api.ts'
import { Checkbox } from '../../components/Checkbox.tsx'
import { SessionStatusDot } from '../../components/SessionStatusDot.tsx'
import { formatHubError, formatHubWarnings } from '../../format-feedback.ts'
import type { LocaleKey, TranslateFn } from '../../locales.ts'
import type { SessionLiveStatusKind } from '../../store/hub-store.ts'
import css from '../../styles/cockpit.module.css'
import base from '../../styles/tokens-base.module.css'
import type { HubNotifyFn } from '../../view-contracts.ts'

export interface TaskCardProps {
  requirement: Requirement
  task: WorkTaskView
  projectName?: string | undefined
  ownerSessionStatus?: SessionLiveStatusKind | undefined
  ownerSessionTitle?: string | undefined
  selectedForBatch: boolean
  batchOverlapScopes: readonly string[]
  promptDispatchAvailable: boolean
  t: TranslateFn
  onToggleBatchSelect: (checked: boolean) => void
  onOpenSession: (sessionId: string) => void
  onOpenTaskEdit: (task: WorkTaskView) => void
  onNotify: HubNotifyFn
}

/**
 * Status-aware Task card (U-3, M-1, M-2):
 * - Ready: primary CTA "Start with Agent" (or "Open session" when prompt dispatch unavailable)
 * - Waiting/Stuck: shows unmet blockers or blockedReason, no start button
 * - In progress: primary CTA "Open owner session" with live status dot; overflow has Reassign / Handoff / Edit / Delete
 * - Done: 1-line handoff summary with expand toggle; overflow has Reopen / Edit / Delete
 * - Shows writeScopes chips and highlights overlaps with currently selected batch tasks.
 */
export function TaskCard({
  requirement,
  task,
  projectName,
  ownerSessionStatus,
  ownerSessionTitle,
  selectedForBatch,
  batchOverlapScopes,
  promptDispatchAvailable,
  t,
  onToggleBatchSelect,
  onOpenSession,
  onOpenTaskEdit,
  onNotify,
}: TaskCardProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [handoffExpanded, setHandoffExpanded] = useState(false)
  const [showHandoffForm, setShowHandoffForm] = useState(false)
  const [handoffStatus, setHandoffStatus] = useState<'done' | 'blocked'>('done')
  const [handoffSummary, setHandoffSummary] = useState(task.handoff?.summary ?? '')
  const [handoffVerification, setHandoffVerification] = useState(task.handoff?.verification ?? '')
  const [confirmDelete, setConfirmDelete] = useState(false)

  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!menuOpen) return
    const onOutside = (e: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', onOutside)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onOutside)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  const isStuck = task.status !== 'done'
    && task.status !== 'canceled'
    && task.blockedReason !== undefined
    && task.blockedReason.trim() !== ''

  const handleOpenOrCreateSession = async (): Promise<void> => {
    // U-3: jump to existing owner session when present; create a new session only if none exists.
    if (task.ownerSessionId !== undefined) {
      onOpenSession(task.ownerSessionId)
      return
    }
    setBusy(true)
    try {
      const created = await hubApi.createRequirementSession({
        requirementId: requirement.id,
        ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
        taskId: task.id,
      })
      onOpenSession(created.sessionId)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleDispatchSingle = async (reassign = false): Promise<void> => {
    setBusy(true)
    try {
      const res = await hubApi.dispatchTasks({
        requirementId: requirement.id,
        taskIds: [task.id],
        autoPrompt: promptDispatchAvailable,
        ...(reassign ? { reassign: true } : {}),
      })
      if (res.failed.length > 0) {
        const fail = res.failed[0]!
        onNotify('error', t(`errors.${fail.code}` as LocaleKey), { detail: fail.message })
        return
      }
      if (res.warnings.length > 0) {
        onNotify('warn', formatHubWarnings(res.warnings, t))
      }
      const first = res.dispatched[0]
      if (first !== undefined) {
        onOpenSession(first.sessionId)
      }
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleReopen = async (): Promise<void> => {
    setBusy(true)
    try {
      const res = await hubApi.upsertTasks({
        requirementId: requirement.id,
        items: [{ id: task.id, expectedRevision: task.revision, status: 'pending', blockedReason: null }],
      })
      if (res.warnings.length > 0) {
        onNotify('warn', formatHubWarnings(res.warnings, t))
      }
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (): Promise<void> => {
    setBusy(true)
    try {
      await hubApi.deleteTask(requirement.id, task.id)
      setConfirmDelete(false)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleSubmitHandoff = async (): Promise<void> => {
    const summary = handoffSummary.trim()
    if (summary === '') return
    setBusy(true)
    try {
      const trimmedVer = handoffVerification.trim()
      await hubApi.handoffTask({
        requirementId: requirement.id,
        taskId: task.id,
        expectedRevision: task.revision,
        status: handoffStatus,
        summary,
        ...(trimmedVer !== '' ? { verification: trimmedVer } : {}),
      })
      setShowHandoffForm(false)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleToggleCriterion = async (index: number, done: boolean): Promise<void> => {
    setBusy(true)
    try {
      const nextCriteria = task.acceptanceCriteria.map((c, idx) =>
        idx === index ? { ...c, done } : c,
      )
      await hubApi.upsertTasks({
        requirementId: requirement.id,
        items: [{ id: task.id, expectedRevision: task.revision, acceptanceCriteria: nextCriteria }],
      })
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const overlapSet = new Set(batchOverlapScopes)
  const doneCriteria = task.acceptanceCriteria.filter(c => c.done).length

  return (
    <article
      className={[
        css.taskCard,
        task.ready ? css.taskCardReady : '',
        isStuck ? css.taskCardBlocked : '',
      ].filter(Boolean).join(' ')}
    >
      <div className={css.taskCardTop}>
        <div className={css.taskCardLeft}>
          {task.ready && (
            <Checkbox
              checked={selectedForBatch}
              ariaLabel={t('task.selectForFanOut')}
              onChange={onToggleBatchSelect}
            />
          )}
          <span className={css.taskId}>{task.id}</span>
          <span className={css.taskTitle}>{task.title}</span>

          {task.ready && (
            <span className={`${base.badge} ${base.badgeSuccess}`}>{t('task.readyBadge')}</span>
          )}
          {!task.ready && (
            <span className={base.badge}>{t(`task.status.${task.status}` as LocaleKey)}</span>
          )}
          {isStuck && (
            <span className={`${base.badge} ${base.badgeError}`} title={task.blockedReason}>
              {t('task.stuckBadge')}
            </span>
          )}
          {projectName !== undefined && (
            <span className={base.badge}>{projectName}</span>
          )}
          {task.acceptanceCriteria.length > 0 && (
            <span className={css.hintText}>
              {t('chatPanel.acceptanceProgress', { done: doneCriteria, total: task.acceptanceCriteria.length })}
            </span>
          )}
        </div>

        {/* Status-specific primary action + overflow menu (U-3) */}
        <div className={css.inlineGroup}>
          {task.ready && (
            <button
              type="button"
              className={`${base.btn} ${base.btnPrimary} ${base.btnSm}`}
              disabled={busy}
              onClick={() =>
                promptDispatchAvailable
                  ? void handleDispatchSingle(false)
                  : void handleOpenOrCreateSession()
              }
            >
              {promptDispatchAvailable ? t('task.dispatchWithPrompt') : t('task.openFocusSession')}
            </button>
          )}

          {task.status === 'in_progress' && (
            <button
              type="button"
              className={`${base.btn} ${base.btnSm}`}
              disabled={busy}
              title={ownerSessionTitle}
              onClick={() => void handleOpenOrCreateSession()}
            >
              {ownerSessionStatus !== undefined && (
                <SessionStatusDot status={ownerSessionStatus} size="sm" />
              )}
              <span>
                {task.ownerSessionId !== undefined
                  ? t('task.openOwnerSession')
                  : t('task.openFocusSession')}
              </span>
            </button>
          )}

          {task.status === 'done' && task.handoff !== undefined && (
            <button
              type="button"
              className={`${base.btn} ${base.btnSm}`}
              onClick={() => setHandoffExpanded(prev => !prev)}
            >
              {handoffExpanded ? t('common.collapse') : t('task.expandHandoff')}
            </button>
          )}

          <div ref={menuRef} className={css.menuWrap}>
            <button
              type="button"
              className={`${base.btn} ${base.btnSm} ${base.btnGhost} ${base.btnIconSm}`}
              aria-label={t('common.more')}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(prev => !prev)}
            >
              ⋯
            </button>
            {menuOpen && (
              <div className={css.menuDropdown} role="menu">
                {task.ready && (
                  <button
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    onClick={() => {
                      setMenuOpen(false)
                      void handleOpenOrCreateSession()
                    }}
                  >
                    <span>{t('task.openFocusSession')}</span>
                  </button>
                )}

                {task.status === 'in_progress' && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className={css.menuItem}
                      onClick={() => {
                        setMenuOpen(false)
                        void handleDispatchSingle(true)
                      }}
                    >
                      <span>{t('task.reassign')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={css.menuItem}
                      onClick={() => {
                        setMenuOpen(false)
                        setShowHandoffForm(true)
                      }}
                    >
                      <span>{t('task.handoffSubmit')}</span>
                    </button>
                  </>
                )}

                {(task.status === 'done' || task.status === 'canceled') && (
                  <button
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    onClick={() => {
                      setMenuOpen(false)
                      void handleReopen()
                    }}
                  >
                    <span>{t('task.reopen')}</span>
                  </button>
                )}

                <button
                  type="button"
                  role="menuitem"
                  className={css.menuItem}
                  onClick={() => {
                    setMenuOpen(false)
                    onOpenTaskEdit(task)
                  }}
                >
                  <span>{t('common.edit')}</span>
                </button>

                <div className={css.menuDivider} />

                <button
                  type="button"
                  role="menuitem"
                  className={`${css.menuItem} ${css.menuItemDanger}`}
                  onClick={() => {
                    setMenuOpen(false)
                    setConfirmDelete(true)
                  }}
                >
                  <span>{t('common.delete')}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Waiting blockers / canceled blockers / stuck reason */}
      {(task.unresolvedBlockers.length > 0 || task.canceledBlockers.length > 0 || isStuck) && (
        <div className={css.inlineGroup}>
          {task.unresolvedBlockers.length > 0 && (
            <span className={css.hintText}>
              {t('task.unresolvedBlockers', { ids: task.unresolvedBlockers.join('、') })}
            </span>
          )}
          {task.canceledBlockers.length > 0 && (
            <span className={`${base.badge} ${base.badgeMuted}`}>
              {t('task.canceledBlockerHint', { ids: task.canceledBlockers.join('、') })}
            </span>
          )}
          {isStuck && (
            <span className={css.hintText}>
              {t('task.stuckBadge')}：{task.blockedReason}
            </span>
          )}
        </div>
      )}

      {/* Write scopes & overlap chips (U-3) */}
      {(task.writeScopes.length > 0 || task.writeScopeWarnings.length > 0 || batchOverlapScopes.length > 0) && (
        <div className={css.scopeChipRow}>
          {task.writeScopes.map((scope) => {
            const overlaps = overlapSet.has(scope)
              || task.writeScopeWarnings.some(w => w.scope === scope)
            return (
              <span
                key={scope}
                className={`${css.scopeChip} ${overlaps ? css.scopeChipOverlap : ''}`}
              >
                {scope}
              </span>
            )
          })}
          {batchOverlapScopes.map(scope => (
            <span key={`batch:${scope}`} className={`${base.badge} ${base.badgeWarn}`}>
              {t('task.batchOverlapHint', { scope })}
            </span>
          ))}
          {task.writeScopeWarnings.map(w => (
            <span key={`active:${w.taskId}:${w.scope}`} className={`${base.badge} ${base.badgeWarn}`}>
              {t('task.writeScopeWarn', { taskId: w.taskId, scope: w.scope })}
            </span>
          ))}
        </div>
      )}

      {task.description && (
        <p className={css.taskDesc}>{task.description}</p>
      )}

      {/* Acceptance criteria checklist for active tasks */}
      {task.status !== 'done' && task.status !== 'canceled' && task.acceptanceCriteria.length > 0 && (
        <div className={css.criteriaList}>
          {task.acceptanceCriteria.map((criterion, idx) => (
            <label key={`${idx}-${criterion.text}`} className={css.criterionRow}>
              <Checkbox
                checked={criterion.done}
                disabled={busy}
                onChange={(checked) => void handleToggleCriterion(idx, checked)}
              />
              <span className={criterion.done ? css.criterionDone : undefined}>
                {criterion.text}
              </span>
            </label>
          ))}
        </div>
      )}

      {/* Done task 1-line summary + expandable handoff detail (U-3) */}
      {task.status === 'done' && task.handoff !== undefined && !handoffExpanded && (
        <div className={css.handoffPreviewLine} title={task.handoff.summary}>
          <span className={css.handoffPreviewTag}>{t('task.handoffTitle')}:</span> {task.handoff.summary}
        </div>
      )}

      {task.handoff !== undefined && (handoffExpanded || task.status !== 'done') && (
        <div className={css.handoffBox}>
          <div className={css.handoffField}>
            <span className={css.handoffLabel}>{t('task.handoffSummary')}</span>
            <span className={css.handoffValue}>{task.handoff.summary}</span>
          </div>
          {task.handoff.verification && (
            <div className={css.handoffField}>
              <span className={css.handoffLabel}>{t('task.handoffVerification')}</span>
              <span className={css.handoffValue}>{task.handoff.verification}</span>
            </div>
          )}
          {task.handoff.artifacts && task.handoff.artifacts.length > 0 && (
            <div className={css.handoffField}>
              <span className={css.handoffLabel}>{t('task.handoffArtifacts')}</span>
              <span className={css.handoffValue}>{task.handoff.artifacts.join(', ')}</span>
            </div>
          )}
        </div>
      )}

      {/* Inline handoff form (M-1: done | blocked) */}
      {showHandoffForm && (
        <div className={css.handoffForm}>
          <div className={css.inlineGroup}>
            <span className={css.handoffLabel}>{t('task.handoffTitle')}</span>
            <select
              className={css.miniSelect}
              value={handoffStatus}
              onChange={e => setHandoffStatus(e.target.value as 'done' | 'blocked')}
            >
              <option value="done">{t('task.status.done')}</option>
              <option value="blocked">{t('task.stuckBadge')}</option>
            </select>
          </div>
          <textarea
            className={base.textarea}
            rows={2}
            value={handoffSummary}
            onChange={e => setHandoffSummary(e.target.value)}
            placeholder={t('task.handoffSummary')}
          />
          <input
            className={base.input}
            value={handoffVerification}
            onChange={e => setHandoffVerification(e.target.value)}
            placeholder={t('task.handoffVerification')}
          />
          <div className={css.inlineGroup}>
            <button
              type="button"
              className={`${base.btn} ${base.btnPrimary} ${base.btnSm}`}
              disabled={busy || handoffSummary.trim() === ''}
              onClick={() => void handleSubmitHandoff()}
            >
              {t('common.save')}
            </button>
            <button
              type="button"
              className={`${base.btn} ${base.btnSm}`}
              onClick={() => setShowHandoffForm(false)}
            >
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div className={css.confirmBox}>
          <span>{t('task.deleteConfirm', { id: task.id, title: task.title })}</span>
          <div className={css.inlineGroup}>
            <button
              type="button"
              className={`${base.btn} ${base.btnDanger} ${base.btnSm}`}
              disabled={busy}
              onClick={() => void handleDelete()}
            >
              {t('common.confirm')}
            </button>
            <button
              type="button"
              className={`${base.btn} ${base.btnSm}`}
              onClick={() => setConfirmDelete(false)}
            >
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}
    </article>
  )
}
