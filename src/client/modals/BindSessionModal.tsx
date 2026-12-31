import { useEffect, useMemo, useState } from 'react'
import { hubApi, HubRpcError } from '../api.ts'
import type { LocaleKey, TranslateFn } from '../locales.ts'
import modalCss from '../styles/modals.module.css'
import baseCss from '../styles/tokens-base.module.css'
import type { BindSessionModalProps } from '../view-contracts.ts'

function formatRpcError(err: unknown, t: TranslateFn): string {
  if (err instanceof HubRpcError) {
    const key = `errors.${err.code}` as LocaleKey
    return `${t(key)} (${err.message})`
  }
  return err instanceof Error ? err.message : String(err)
}

/**
 * Bind an existing unbound host session to a requirement, with optional sub-project
 * and WorkTask tagging (explicit `null` clears optional bindings).
 */
export function BindSessionModal({
  requirement,
  tasks,
  unboundSessions,
  t,
  onClose,
  onBound,
  onNotify,
}: BindSessionModalProps) {
  const [search, setSearch] = useState('')
  const [selectedSessionId, setSelectedSessionId] = useState<string>('')
  const [projectId, setProjectId] = useState<string>('')
  const [taskId, setTaskId] = useState<string>('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !submitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, submitting])

  const filteredSessions = useMemo(() => {
    const visible = unboundSessions.filter(s => s.blank !== true)
    const q = search.trim().toLowerCase()
    if (q === '') return visible
    return visible.filter((s) => {
      const hay = `${s.title} ${s.cwd ?? ''} ${s.sessionId}`.toLowerCase()
      return hay.includes(q)
    })
  }, [unboundSessions, search])

  const handleConfirm = async (): Promise<void> => {
    if (selectedSessionId === '') return
    setSubmitting(true)
    setError(null)
    try {
      await hubApi.bindSession({
        action: 'bind',
        requirementId: requirement.id,
        sessionId: selectedSessionId,
        projectId: projectId !== '' ? projectId : null,
        taskId: taskId !== '' ? taskId : null,
      })
      onBound()
      onClose()
    } catch (err: unknown) {
      const msg = formatRpcError(err, t)
      setError(msg)
      onNotify('error', msg)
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
        aria-label={t('session.bindTitle')}
        onClick={e => e.stopPropagation()}
      >
        <div className={modalCss.header}>
          <h3 className={modalCss.title}>{t('session.bindTitle')}</h3>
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
            <div className={`${baseCss.banner} ${baseCss.bannerError}`}>
              <span>{error}</span>
            </div>
          )}

          <input
            className={baseCss.input}
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={t('session.bindSearchPlaceholder')}
            autoFocus
          />

          {filteredSessions.length === 0 ? (
            <p className={modalCss.fieldHint}>{t('session.bindEmpty')}</p>
          ) : (
            <div className={modalCss.listScroll}>
              {filteredSessions.map((sess) => {
                const isSelected = sess.sessionId === selectedSessionId
                return (
                  <button
                    key={sess.sessionId}
                    type="button"
                    className={`${modalCss.itemCard} ${modalCss.itemCardInteractive} ${isSelected ? modalCss.itemCardSelected : ''}`}
                    style={{ textAlign: 'left', fontFamily: 'inherit' }}
                    onClick={() => setSelectedSessionId(sess.sessionId)}
                  >
                    <div className={modalCss.spaceBetween}>
                      <span className={modalCss.itemTitle}>{sess.title || sess.sessionId}</span>
                      <div className={modalCss.inlineRow}>
                        {sess.active && (
                          <span className={`${baseCss.badge} ${baseCss.badgeBrand}`}>
                            {t('session.stateActive')}
                          </span>
                        )}
                        {sess.archived && (
                          <span className={`${baseCss.badge} ${baseCss.badgeMuted}`}>
                            {t('session.stateArchived')}
                          </span>
                        )}
                      </div>
                    </div>
                    {sess.cwd !== undefined && (
                      <span className={modalCss.itemSub}>{sess.cwd}</span>
                    )}
                  </button>
                )
              })}
            </div>
          )}

          <div className={modalCss.gridTwo}>
            <div className={modalCss.field}>
              <label className={modalCss.fieldLabel}>{t('session.changeProject')}</label>
              <select
                className={baseCss.select}
                value={projectId}
                onChange={e => setProjectId(e.target.value)}
              >
                <option value="">{t('session.noProjectTag')}</option>
                {requirement.projects.map(p => (
                  <option key={p.projectId} value={p.projectId}>
                    {p.nameSnapshot}
                  </option>
                ))}
              </select>
            </div>

            <div className={modalCss.field}>
              <label className={modalCss.fieldLabel}>{t('session.changeTask')}</label>
              <select
                className={baseCss.select}
                value={taskId}
                onChange={e => setTaskId(e.target.value)}
              >
                <option value="">{t('session.noTaskTag')}</option>
                {tasks.map(task => (
                  <option key={task.id} value={task.id}>
                    {task.id} {task.title}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className={modalCss.footer}>
          <div className={modalCss.footerRight}>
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
              disabled={submitting || selectedSessionId === ''}
              onClick={() => void handleConfirm()}
            >
              {t('session.bindConfirm')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
