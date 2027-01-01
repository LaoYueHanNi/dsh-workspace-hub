import { useEffect, useMemo, useState } from 'react'
import { detectBatchWriteScopeCollisions } from '../../shared/dag.ts'
import type { HubWarning, TaskDispatchFailure } from '../../shared/types.ts'
import { hubApi } from '../api.ts'
import { Checkbox } from '../components/Checkbox.tsx'
import { formatHubError, formatHubErrorCode, type FormattedHubError } from '../format-feedback.ts'
import modalCss from '../styles/modals.module.css'
import baseCss from '../styles/tokens-base.module.css'
import type { FanOutModalProps } from '../view-contracts.ts'

/**
 * Batch task start modal with write-scope overlap detection and partial-failure reporting (S-5, U-6).
 */
export function FanOutModal({
  requirement,
  selectedTasks,
  promptDispatchAvailable,
  t,
  onClose,
  onDispatched,
}: FanOutModalProps) {
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(
    () => new Set(selectedTasks.map(task => task.id)),
  )
  const [autoPrompt, setAutoPrompt] = useState(promptDispatchAvailable)
  const [customPromptPrefix, setCustomPromptPrefix] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<FormattedHubError | null>(null)
  const [partialResult, setPartialResult] = useState<{
    dispatchedCount: number
    failed: TaskDispatchFailure[]
    warnings: HubWarning[]
  } | null>(null)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !submitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, submitting])

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of requirement.projects) {
      map.set(p.projectId, p.nameSnapshot)
    }
    return map
  }, [requirement.projects])

  const activeTasks = useMemo(
    () => selectedTasks.filter(task => checkedIds.has(task.id)),
    [selectedTasks, checkedIds],
  )

  const collisions = useMemo(
    () => detectBatchWriteScopeCollisions(activeTasks),
    [activeTasks],
  )

  const collidingTaskIds = useMemo(() => {
    const ids = new Set<string>()
    for (const col of collisions) {
      ids.add(col.taskAId)
      ids.add(col.taskBId)
    }
    return ids
  }, [collisions])

  const handleConfirm = async (): Promise<void> => {
    if (activeTasks.length === 0) return
    const trimmedPrefix = customPromptPrefix.trim()
    setSubmitting(true)
    setError(null)
    try {
      const res = await hubApi.dispatchTasks({
        requirementId: requirement.id,
        taskIds: activeTasks.map(task => task.id),
        autoPrompt: promptDispatchAvailable && autoPrompt,
        ...(trimmedPrefix !== '' ? { customPromptPrefix: trimmedPrefix } : {}),
      })
      if (res.failed.length > 0) {
        // S-5: keep modal open to display per-task successes and failures clearly.
        setPartialResult({
          dispatchedCount: res.dispatched.length,
          failed: res.failed,
          warnings: res.warnings,
        })
      } else {
        onDispatched({
          dispatchedCount: res.dispatched.length,
          failedCount: 0,
          warnings: res.warnings,
        })
        onClose()
      }
    } catch (err: unknown) {
      setError(formatHubError(err, t))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className={modalCss.backdrop}
      onClick={() => {
        if (!submitting) onClose()
      }}
    >
      <div
        className={modalCss.dialog}
        role="dialog"
        aria-modal="true"
        aria-label={t('task.fanOutTitle')}
        onClick={e => e.stopPropagation()}
      >
        <div className={modalCss.header}>
          <h3 className={modalCss.title}>{t('task.fanOutTitle')}</h3>
          <button
            type="button"
            className={`${baseCss.btn} ${baseCss.btnSm} ${baseCss.btnGhost}`}
            disabled={submitting}
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className={modalCss.body}>
          {error !== null && (
            <div className={`${baseCss.banner} ${baseCss.bannerError}`} role="alert" title={error.detail}>
              <span>{error.message}</span>
            </div>
          )}

          {partialResult !== null ? (
            <>
              {partialResult.dispatchedCount > 0 && (
                <div className={`${baseCss.banner} ${baseCss.bannerInfo}`}>
                  <span>{t('task.fanOutResult', { count: partialResult.dispatchedCount })}</span>
                </div>
              )}
              <div className={`${baseCss.banner} ${baseCss.bannerError}`} style={{ display: 'block' }} role="alert">
                <div>{t('task.fanOutFailedTitle', { count: partialResult.failed.length })}</div>
                <ul className={modalCss.collisionList}>
                  {partialResult.failed.map((f) => (
                    <li key={f.taskId} title={f.message}>
                      <strong>{f.taskId}</strong>：{formatHubErrorCode(f.code, t, f.details)}
                    </li>
                  ))}
                </ul>
              </div>
            </>
          ) : (
            <>
              <p className={modalCss.fieldHint}>
                {t('task.fanOutDesc', { count: activeTasks.length })}
              </p>

              {collisions.length > 0 && (
                <div className={`${baseCss.banner} ${baseCss.bannerWarn}`} style={{ display: 'block' }}>
                  <div>{t('task.fanOutCollisionWarn')}</div>
                  <ul className={modalCss.collisionList}>
                    {collisions.map((col, idx) => (
                      <li key={`${col.taskAId}-${col.taskBId}-${idx}`}>
                        {t('task.fanOutCollisionItem', {
                          taskA: col.taskAId,
                          taskB: col.taskBId,
                          scope: col.scopeA === col.scopeB ? col.scopeA : `${col.scopeA} ↔ ${col.scopeB}`,
                        })}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className={modalCss.listScroll}>
                {selectedTasks.map((task) => {
                  const checked = checkedIds.has(task.id)
                  const hasCollision = checked && collidingTaskIds.has(task.id)
                  const projectLabel = task.projectId !== undefined
                    ? (projectNameById.get(task.projectId) ?? task.projectId)
                    : t('task.noProject')

                  return (
                    <label
                      key={task.id}
                      className={`${baseCss.checkRow} ${hasCollision ? modalCss.itemCardWarn : ''}`}
                    >
                      <Checkbox
                        checked={checked}
                        onChange={(next) => {
                          setCheckedIds((prev) => {
                            const copy = new Set(prev)
                            if (next) copy.add(task.id)
                            else copy.delete(task.id)
                            return copy
                          })
                        }}
                      />
                      <div className={modalCss.checkTextCol}>
                        <div className={modalCss.spaceBetween}>
                          <span className={modalCss.itemTitle}>
                            <span className={modalCss.monoTag}>{task.id}</span> {task.title}
                          </span>
                          <span className={baseCss.badge}>{projectLabel}</span>
                        </div>
                        {task.writeScopes.length > 0 && (
                          <span className={modalCss.itemSub}>{task.writeScopes.join(', ')}</span>
                        )}
                      </div>
                    </label>
                  )
                })}
              </div>

              <label
                className={`${baseCss.checkRow} ${!promptDispatchAvailable ? modalCss.checkDisabled : ''}`}
                title={!promptDispatchAvailable ? t('errors.prompt-dispatch-unavailable') : undefined}
              >
                <Checkbox
                  checked={promptDispatchAvailable && autoPrompt}
                  disabled={!promptDispatchAvailable}
                  onChange={setAutoPrompt}
                />
                <div className={modalCss.checkTextCol}>
                  <span className={modalCss.checkTitle}>{t('task.fanOutAutoPrompt')}</span>
                  {!promptDispatchAvailable && (
                    <span className={modalCss.fieldHint}>
                      {t('errors.prompt-dispatch-unavailable')}
                    </span>
                  )}
                </div>
              </label>

              {promptDispatchAvailable && autoPrompt && (
                <div className={modalCss.field}>
                  <label className={modalCss.fieldLabel}>{t('task.fanOutPromptPrefix')}</label>
                  <textarea
                    className={baseCss.textarea}
                    rows={2}
                    value={customPromptPrefix}
                    onChange={e => setCustomPromptPrefix(e.target.value)}
                    placeholder={t('task.fanOutPromptPrefixPlaceholder')}
                  />
                </div>
              )}
            </>
          )}
        </div>

        <div className={modalCss.footer}>
          <div className={modalCss.footerRight}>
            {partialResult !== null ? (
              <button
                type="button"
                className={`${baseCss.btn} ${baseCss.btnPrimary}`}
                onClick={() => {
                  onDispatched({
                    dispatchedCount: partialResult.dispatchedCount,
                    failedCount: partialResult.failed.length,
                    warnings: partialResult.warnings,
                  })
                  onClose()
                }}
              >
                {t('common.close')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={baseCss.btn}
                  disabled={submitting}
                  onClick={onClose}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className={`${baseCss.btn} ${baseCss.btnPrimary}`}
                  disabled={submitting || activeTasks.length === 0}
                  onClick={() => void handleConfirm()}
                >
                  {t('task.fanOutConfirm', { count: activeTasks.length })}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
