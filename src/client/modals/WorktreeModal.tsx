import { useEffect, useState } from 'react'
import { formatPathCompact, slugifyBranchName } from '../../shared/naming.ts'
import type { WorktreeInspectItem } from '../../shared/types.ts'
import { hubApi } from '../api.ts'
import { Checkbox } from '../components/Checkbox.tsx'
import { formatHubError, type FormattedHubError } from '../format-feedback.ts'
import modalCss from '../styles/modals.module.css'
import baseCss from '../styles/tokens-base.module.css'
import type { WorktreeModalProps } from '../view-contracts.ts'

/**
 * Enable or clean Git Worktree mode for a requirement.
 */
export function WorktreeModal({
  mode,
  requirement,
  windowsSandboxRestricted,
  t,
  onClose,
  onCompleted,
}: WorktreeModalProps) {
  const [branchName, setBranchName] = useState(
    () => requirement.worktreeMode.defaultBranch ?? slugifyBranchName(requirement.title),
  )
  const [items, setItems] = useState<WorktreeInspectItem[]>([])
  const [baseBranches, setBaseBranches] = useState<Record<string, string>>({})
  const [deleteManagedFocusWorkspaces, setDeleteManagedFocusWorkspaces] = useState(true)
  const [forceClean, setForceClean] = useState(false)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<FormattedHubError | null>(null)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !submitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, submitting])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    void hubApi
      .inspectWorktrees({
        mode,
        requirementId: requirement.id,
        ...(mode === 'enable' && branchName.trim() !== '' ? { branchName: branchName.trim() } : {}),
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
        if (!cancelled) {
          setError(formatHubError(err, t))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [mode, requirement.id, branchName, t])

  const handleConfirm = async (): Promise<void> => {
    setSubmitting(true)
    setError(null)
    try {
      if (mode === 'enable') {
        const res = await hubApi.enableWorktreeMode({
          requirementId: requirement.id,
          branchName: branchName.trim(),
          baseBranches,
        })
        onCompleted(res.warnings)
      } else {
        const res = await hubApi.cleanWorktrees({
          requirementId: requirement.id,
          force: forceClean,
          deleteManagedFocusWorkspaces,
        })
        onCompleted(res.warnings)
      }
      onClose()
    } catch (err: unknown) {
      setError(formatHubError(err, t))
    } finally {
      setSubmitting(false)
    }
  }

  const invalidField = error?.field

  const hasDirtyOrOp = items.some(
    i => (i.uncommittedCount ?? 0) > 0 || i.inProgressOp !== undefined || i.conflicted === true,
  )
  const cleanBlockedByDirty = mode === 'clean' && hasDirtyOrOp && !forceClean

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
        aria-label={mode === 'enable' ? t('worktree.enableTitle') : t('worktree.cleanTitle')}
        onClick={e => e.stopPropagation()}
      >
        <div className={modalCss.header}>
          <h3 className={modalCss.title}>
            {mode === 'enable' ? t('worktree.enableTitle') : t('worktree.cleanTitle')}
          </h3>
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
          {windowsSandboxRestricted && mode === 'enable' && (
            <div className={`${baseCss.banner} ${baseCss.bannerWarn}`}>
              <span>{t('worktree.windowsSandboxWarn')}</span>
            </div>
          )}

          {error !== null && (
            <div className={`${baseCss.banner} ${baseCss.bannerError}`} role="alert" title={error.detail}>
              <span>{error.message}</span>
            </div>
          )}

          {mode === 'enable' ? (
            <div className={modalCss.field}>
              <label className={modalCss.fieldLabel}>{t('worktree.branchLabel')}</label>
              <input
                className={`${baseCss.input} ${invalidField === 'branchName' ? modalCss.fieldErrorInput : ''}`}
                aria-invalid={invalidField === 'branchName'}
                value={branchName}
                onChange={e => setBranchName(e.target.value)}
                placeholder={slugifyBranchName(requirement.title)}
                autoFocus
              />
            </div>
          ) : (
            <p className={modalCss.fieldHint}>{t('worktree.cleanDesc')}</p>
          )}

          {loading ? (
            <span className={modalCss.fieldHint}>{t('common.loading')}</span>
          ) : (
            <div className={modalCss.listBox}>
              {items.map((item) => {
                if (mode === 'enable') {
                  return (
                    <div
                      key={item.projectId}
                      className={`${modalCss.itemCard} ${item.occupiedByRequirement !== undefined ? modalCss.itemCardWarn : ''}`}
                    >
                      <div className={modalCss.spaceBetween}>
                        <span className={modalCss.itemTitle}>{item.name}</span>
                        <div className={modalCss.inlineRow}>
                          {!item.isGitRepo && (
                            <span className={baseCss.badge}>{t('worktree.nonGitSkip')}</span>
                          )}
                          {item.occupiedByRequirement !== undefined && (
                            <span className={`${baseCss.badge} ${baseCss.badgeWarn}`}>
                              {t('worktree.occupiedWarn', { title: item.occupiedByRequirement.title })}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className={modalCss.itemSub} title={item.repoPath}>{formatPathCompact(item.repoPath, 54)}</div>
                      {item.isGitRepo && (
                        <div className={modalCss.inlineRow}>
                          <span className={`${modalCss.fieldHint} ${modalCss.nowrapLabel}`}>{t('worktree.baseBranch')}:</span>
                          <select
                            className={`${baseCss.select} ${modalCss.baseBranchSelect}`}
                            value={baseBranches[item.projectId] ?? item.currentBranch ?? 'main'}
                            onChange={e =>
                              setBaseBranches(prev => ({ ...prev, [item.projectId]: e.target.value }))
                            }
                          >
                            {(item.branches.length > 0 ? item.branches : [item.currentBranch ?? 'main']).map(b => (
                              <option key={b} value={b}>
                                {b}
                              </option>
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
                  <div
                    key={item.projectId}
                    className={`${modalCss.itemCard} ${dirty > 0 || item.conflicted === true ? modalCss.itemCardError : ''}`}
                  >
                    <div className={modalCss.spaceBetween}>
                      <span className={modalCss.itemTitle}>{item.name}</span>
                      <div className={modalCss.inlineRow}>
                        {item.worktreeBranch !== undefined && (
                          <span className={`${baseCss.badge} ${baseCss.badgeBrand}`}>
                            {item.worktreeBranch}
                          </span>
                        )}
                        {dirty > 0 ? (
                          <span className={`${baseCss.badge} ${baseCss.badgeError}`}>
                            {t('worktree.uncommitted', { count: dirty })}
                          </span>
                        ) : (
                          <span className={`${baseCss.badge} ${baseCss.badgeSuccess}`}>
                            {t('worktree.cleanOk')}
                          </span>
                        )}
                        {item.aheadCount !== undefined && item.aheadCount > 0 && (
                          <span className={`${baseCss.badge} ${baseCss.badgeWarn}`}>
                            {t('worktree.ahead', { count: item.aheadCount })}
                          </span>
                        )}
                        {item.inProgressOp !== undefined && (
                          <span className={`${baseCss.badge} ${baseCss.badgeError}`}>
                            {t('worktree.inProgress', { op: item.inProgressOp })}
                          </span>
                        )}
                        {item.conflicted === true && (
                          <span className={`${baseCss.badge} ${baseCss.badgeError}`}>
                            {t('worktree.conflicted')}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className={modalCss.itemSub} title={item.worktreePath}>{formatPathCompact(item.worktreePath, 54)}</div>
                  </div>
                )
              })}
            </div>
          )}

          {mode === 'clean' && (
            <div className={modalCss.listBox}>
              <label className={baseCss.checkRow}>
                <Checkbox
                  checked={deleteManagedFocusWorkspaces}
                  onChange={setDeleteManagedFocusWorkspaces}
                />
                <div className={modalCss.checkTextCol}>
                  <span className={modalCss.checkTitle}>
                    {t('worktree.deleteManagedFocusWorkspaces')}
                  </span>
                  <span className={modalCss.fieldHint}>
                    {t('worktree.deleteManagedFocusWorkspacesHint')}
                  </span>
                </div>
              </label>

              {hasDirtyOrOp && (
                <>
                  <label className={baseCss.checkRow}>
                    <Checkbox checked={forceClean} onChange={setForceClean} />
                    <span className={modalCss.checkTitle}>{t('worktree.cleanForce')}</span>
                  </label>
                  {!forceClean && (
                    <div className={`${baseCss.banner} ${baseCss.bannerWarn}`}>
                      <span>{t('worktree.cleanDirtyBlockHint')}</span>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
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
              className={`${baseCss.btn} ${mode === 'clean' ? baseCss.btnDanger : baseCss.btnPrimary}`}
              disabled={
                submitting
                || loading
                || (mode === 'enable' && branchName.trim() === '')
                || cleanBlockedByDirty
              }
              onClick={() => void handleConfirm()}
            >
              {t('common.confirm')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
