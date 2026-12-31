import { useEffect, useState } from 'react'
import type { Requirement, WorktreeInspectItem } from '../types.ts'
import { hubApi } from './api.ts'
import { Checkbox } from './Checkbox.tsx'
import type { TranslateFn } from './locales.ts'
import css from './styles.module.css'

export interface WorktreeModalProps {
  mode: 'enable' | 'clean'
  requirement: Requirement
  defaultBranchSuggestion: string
  windowsSandboxRestricted: boolean
  onClose: () => void
  onCompleted: (warnings: string[]) => Promise<void>
  t: TranslateFn
}

export function WorktreeModal({
  mode,
  requirement,
  defaultBranchSuggestion,
  windowsSandboxRestricted,
  onClose,
  onCompleted,
  t,
}: WorktreeModalProps) {
  const [branchName, setBranchName] = useState(requirement.worktreeMode.defaultBranch ?? defaultBranchSuggestion)
  const [items, setItems] = useState<WorktreeInspectItem[]>([])
  const [baseBranches, setBaseBranches] = useState<Record<string, string>>({})
  const [forceClean, setForceClean] = useState(false)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    void hubApi
      .inspectWorktrees({
        mode,
        requirementId: requirement.id,
        ...(mode === 'enable' ? { branchName } : {}),
      })
      .then((res) => {
        if (cancelled) return
        setItems(res)
        if (mode === 'enable') {
          setBaseBranches((prev) => {
            const next = { ...prev }
            for (const item of res) {
              if (item.isGitRepo && next[item.projectId] === undefined) {
                next[item.projectId] = item.currentBranch ?? item.branches[0] ?? 'main'
              }
            }
            return next
          })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [mode, requirement.id, branchName])

  const handleConfirm = async (): Promise<void> => {
    setSubmitting(true)
    setError(null)
    try {
      if (mode === 'enable') {
        const res = await hubApi.enableWorktreeMode({
          requirementId: requirement.id,
          branchName,
          baseBranches,
        })
        await onCompleted(res.warnings)
      } else {
        const res = await hubApi.cleanWorktrees({
          requirementId: requirement.id,
          force: forceClean,
        })
        await onCompleted(res.warnings)
      }
      onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const hasDirtyOrOp = items.some(
    i => (i.uncommittedCount ?? 0) > 0 || i.inProgressOp !== undefined || i.conflicted === true,
  )

  return (
    <div className={css.modalBackdrop} onClick={onClose}>
      <div className={css.modalDialog} onClick={e => e.stopPropagation()}>
        <div className={css.modalHeader}>
          <h3 className={css.modalTitle}>
            {mode === 'enable' ? t('worktree.enableTitle') : t('worktree.cleanTitle')}
          </h3>
          <button type="button" className={`${css.btn} ${css.btnSm} ${css.btnGhost}`} onClick={onClose}>
            ✕
          </button>
        </div>

        <div className={css.modalBody}>
          {windowsSandboxRestricted && mode === 'enable' && (
            <div className={`${css.banner} ${css.bannerWarn}`}>
              <span>{t('worktree.windowsSandboxWarn')}</span>
            </div>
          )}

          {error !== null && (
            <div className={`${css.banner} ${css.bannerError}`}>
              <span>{error}</span>
            </div>
          )}

          {mode === 'enable' ? (
            <div className={css.field}>
              <label className={css.fieldLabel}>{t('worktree.branchLabel')}</label>
              <input
                className={css.input}
                value={branchName}
                onChange={e => setBranchName(e.target.value)}
                placeholder="feat/weather-alert"
              />
            </div>
          ) : (
            <p className={css.fieldHint} style={{ margin: 0 }}>
              {t('worktree.cleanDesc')}
            </p>
          )}

          {loading ? (
            <div className={css.fieldHint}>{t('common.loading')}</div>
          ) : (
            <div className={css.sessionList}>
              {items.map((item) => {
                if (mode === 'enable') {
                  return (
                    <div key={item.projectId} className={css.projectCard}>
                      <div className={css.projectCardTop}>
                        <span className={css.projectName}>{item.name}</span>
                        {!item.isGitRepo && (
                          <span className={css.badge}>{t('worktree.nonGitSkip')}</span>
                        )}
                        {item.occupiedByRequirement !== undefined && (
                          <span className={`${css.badge} ${css.badgeWarn}`}>
                            {t('worktree.occupiedWarn', { title: item.occupiedByRequirement.title })}
                          </span>
                        )}
                      </div>
                      <div className={css.projectSub}>{item.repoPath}</div>
                      {item.isGitRepo && (
                        <div className={css.inlineRow} style={{ marginTop: 4 }}>
                          <span className={css.fieldHint}>{t('worktree.baseBranch')}:</span>
                          <select
                            className={css.select}
                            style={{ width: 'auto', minWidth: 160 }}
                            value={baseBranches[item.projectId] ?? item.currentBranch ?? 'main'}
                            onChange={e => setBaseBranches(prev => ({ ...prev, [item.projectId]: e.target.value }))}
                          >
                            {(item.branches.length > 0 ? item.branches : [item.currentBranch ?? 'main']).map(b => (
                              <option key={b} value={b}>{b}</option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  )
                }

                if (item.worktreePath === undefined) return null
                const dirty = item.uncommittedCount ?? 0
                return (
                  <div key={item.projectId} className={css.projectCard}>
                    <div className={css.projectCardTop}>
                      <span className={css.projectName}>{item.name}</span>
                      <div className={css.inlineRow}>
                        {item.worktreeBranch !== undefined && (
                          <span className={`${css.badge} ${css.badgeBrand}`}>{item.worktreeBranch}</span>
                        )}
                        {dirty > 0 ? (
                          <span className={`${css.badge} ${css.badgeError}`}>
                            {t('worktree.uncommitted', { count: dirty })}
                          </span>
                        ) : (
                          <span className={`${css.badge} ${css.badgeSuccess}`}>{t('worktree.cleanOk')}</span>
                        )}
                        {item.aheadCount !== undefined && item.aheadCount > 0 && (
                          <span className={`${css.badge} ${css.badgeWarn}`}>
                            {t('worktree.ahead', { count: item.aheadCount })}
                          </span>
                        )}
                        {item.inProgressOp !== undefined && (
                          <span className={`${css.badge} ${css.badgeError}`}>
                            {t('worktree.inProgress', { op: item.inProgressOp })}
                          </span>
                        )}
                        {item.conflicted === true && (
                          <span className={`${css.badge} ${css.badgeError}`}>{t('worktree.conflicted')}</span>
                        )}
                      </div>
                    </div>
                    <div className={css.projectSub}>{item.worktreePath}</div>
                  </div>
                )
              })}
            </div>
          )}

          {mode === 'clean' && hasDirtyOrOp && (
            <label className={css.checkRow}>
              <Checkbox checked={forceClean} onChange={setForceClean} />
              <span>{t('worktree.cleanForce')}</span>
            </label>
          )}
        </div>

        <div className={css.modalFooter}>
          <div className={css.modalFooterRight}>
            <button type="button" className={css.btn} onClick={onClose} disabled={submitting}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className={`${css.btn} ${mode === 'clean' ? css.btnDanger : css.btnPrimary}`}
              onClick={() => void handleConfirm()}
              disabled={submitting || loading || (mode === 'enable' && branchName.trim() === '')}
            >
              {t('common.confirm')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
