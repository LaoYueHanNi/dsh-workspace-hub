import { useEffect, useMemo, useRef, useState } from 'react'
import { formatPathCompact } from '../../../shared/naming.ts'
import type {
  Requirement,
  RequirementDeliveryProjectItem,
  RequirementDeliverySummary,
  RequirementHealthReport,
} from '../../../shared/types.ts'
import { hubApi } from '../../api.ts'
import { formatHubError } from '../../format-feedback.ts'
import type { TranslateFn } from '../../locales.ts'
import css from '../../styles/cockpit.module.css'
import base from '../../styles/tokens-base.module.css'
import type { HubNotifyFn } from '../../view-contracts.ts'

export interface DeliverySectionProps {
  requirement: Requirement
  delivery?: RequirementDeliverySummary | undefined
  health?: RequirementHealthReport | undefined
  t: TranslateFn
  onRefreshDelivery: () => Promise<void>
  onOpenSession: (sessionId: string) => void
  onOpenFileInSessionSidebar: (sessionId: string, absolutePath: string) => void
  onNotify: HubNotifyFn
}

/**
 * Repositories & delivery status tab inside RequirementCockpit:
 * - Auto-checks once when opened without cached delivery data.
 * - Merges Git branch & dirty/ahead/conflict status directly into project cards (no duplicate overflowing table).
 * - Uses middle-truncated paths so repo and file names stay readable.
 */
export function DeliverySection({
  requirement,
  delivery,
  health,
  t,
  onRefreshDelivery,
  onOpenSession,
  onOpenFileInSessionSidebar,
  onNotify,
}: DeliverySectionProps) {
  const [refreshing, setRefreshing] = useState(false)
  const [openingProjectId, setOpeningProjectId] = useState<string | null>(null)
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null)
  const autoCheckedReqRef = useRef<Set<string>>(new Set())

  const unavailableSet = new Set(health?.unavailablePaths ?? [])

  const deliveryByProjectId = useMemo(() => {
    const map = new Map<string, RequirementDeliveryProjectItem>()
    for (const item of delivery?.projects ?? []) {
      map.set(item.projectId, item)
    }
    return map
  }, [delivery])

  useEffect(() => {
    if (delivery !== undefined) return
    if (autoCheckedReqRef.current.has(requirement.id)) return
    autoCheckedReqRef.current.add(requirement.id)
    setRefreshing(true)
    void onRefreshDelivery()
      .catch(() => {
        autoCheckedReqRef.current.delete(requirement.id)
      })
      .finally(() => {
        setRefreshing(false)
      })
  }, [delivery, requirement.id, onRefreshDelivery])

  const handleRefresh = async (): Promise<void> => {
    setRefreshing(true)
    try {
      await onRefreshDelivery()
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setRefreshing(false)
    }
  }

  const handleOpenProjectSession = async (projectId: string): Promise<void> => {
    setOpeningProjectId(projectId)
    try {
      const created = await hubApi.createRequirementSession({
        requirementId: requirement.id,
        projectId,
      })
      onOpenSession(created.sessionId)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setOpeningProjectId(null)
    }
  }

  return (
    <section className={css.section}>
      <div className={css.sectionHeader}>
        <h3 className={css.sectionTitle}>
          {t('delivery.title')}
          <span className={base.badge}>{requirement.projects.length}</span>
        </h3>
        <button
          type="button"
          className={`${base.btn} ${base.btnSm}`}
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          {refreshing ? t('common.loading') : t('delivery.refresh')}
        </button>
      </div>

      {delivery !== undefined && !delivery.gitWorktreeAvailable && (
        <div className={`${base.banner} ${base.bannerInfo}`}>
          <span>{t('delivery.worktreeDegraded')}</span>
        </div>
      )}

      {requirement.projects.length > 0 && (
        <div className={css.projectGrid}>
          {requirement.projects.map((proj) => {
            const inspected = deliveryByProjectId.get(proj.projectId)
            const pathBad = unavailableSet.has(proj.mountedPath) || inspected?.dirAvailable === false
            const dirtyCount = inspected?.uncommittedCount ?? 0
            const aheadCount = inspected?.aheadCount ?? 0
            const branchLabel = inspected?.branch ?? proj.worktree?.branch
            return (
              <div
                key={proj.projectId}
                className={`${css.projectCard} ${pathBad ? css.projectCardWarn : ''}`}
              >
                <div className={css.projectTop}>
                  <span className={css.projectName}>{proj.nameSnapshot}</span>
                  <div className={css.inlineGroup}>
                    {proj.worktree !== undefined ? (
                      <span className={`${base.badge} ${base.badgeBrand}`} title={proj.worktree.branch}>
                        {t('worktree.modeTag')}: {proj.worktree.branch}
                      </span>
                    ) : branchLabel !== undefined ? (
                      <span className={base.badge} title={branchLabel}>
                        {branchLabel}
                      </span>
                    ) : (
                      <span className={base.badge}>{t('req.mountedMainRepo')}</span>
                    )}
                  </div>
                </div>
                <span className={css.projectPath} title={proj.mountedPath}>
                  {formatPathCompact(proj.mountedPath, 46)}
                </span>
                <div className={css.projectFooter}>
                  <div className={css.inlineGroup}>
                    {pathBad ? (
                      <span className={`${base.badge} ${base.badgeError}`}>{t('req.pathMissing')}</span>
                    ) : inspected === undefined ? (
                      refreshing ? <span className={css.hintText}>{t('common.loading')}</span> : <span />
                    ) : inspected.isGitRepo === false ? (
                      <span className={base.badge}>{t('worktree.nonGitSkip')}</span>
                    ) : (
                      <>
                        {dirtyCount > 0 ? (
                          <span className={`${base.badge} ${base.badgeWarn}`}>
                            {t('worktree.uncommitted', { count: dirtyCount })}
                          </span>
                        ) : (
                          <span className={`${base.badge} ${base.badgeSuccess}`}>
                            {t('worktree.cleanOk')}
                          </span>
                        )}
                        {aheadCount > 0 && (
                          <span className={`${base.badge} ${base.badgeBrand}`}>
                            {t('worktree.ahead', { count: aheadCount })}
                          </span>
                        )}
                        {inspected.inProgressOp !== undefined && (
                          <span className={`${base.badge} ${base.badgeError}`}>
                            {t('worktree.inProgress', { op: inspected.inProgressOp })}
                          </span>
                        )}
                        {inspected.conflicted === true && (
                          <span className={`${base.badge} ${base.badgeError}`}>
                            {t('worktree.conflicted')}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    className={`${base.btn} ${base.btnSm}`}
                    disabled={openingProjectId === proj.projectId}
                    onClick={() => void handleOpenProjectSession(proj.projectId)}
                  >
                    {t('req.openProjectSession')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {delivery === undefined && !refreshing ? (
        <div className={base.emptyState}>
          <p className={base.emptyDesc}>{t('delivery.notChecked')}</p>
        </div>
      ) : delivery !== undefined ? (
        <div className={css.section}>
          <h4 className={css.sectionTitle}>{t('delivery.sessionChangesTitle')}</h4>
          {delivery.sessionChanges.length === 0 ? (
            <span className={css.hintText}>{t('delivery.noChanges')}</span>
          ) : (
            delivery.sessionChanges.map((sc) => {
              const expanded = expandedSessionId === sc.sessionId
              return (
                <div key={sc.sessionId} className={css.sessionChangeCard}>
                  <div className={css.sessionChangeHeader}>
                    <button
                      type="button"
                      className={css.sessionChangeTitleBtn}
                      onClick={() => onOpenSession(sc.sessionId)}
                    >
                      {sc.sessionTitle}
                    </button>
                    <div className={css.inlineGroup}>
                      <span className={base.badge}>{t('delivery.filesChanged', { count: sc.totalFiles })}</span>
                      <span className={css.deltaAdd}>+{sc.added}</span>
                      <span className={css.deltaDel}>-{sc.deleted}</span>
                      <button
                        type="button"
                        className={`${base.btn} ${base.btnSm} ${base.btnGhost}`}
                        onClick={() => setExpandedSessionId(prev => (prev === sc.sessionId ? null : sc.sessionId))}
                      >
                        {expanded ? t('common.collapse') : t('delivery.expandFiles')}
                      </button>
                    </div>
                  </div>

                  {expanded && sc.files.length > 0 && (
                    <div className={css.changeFileList}>
                      {sc.files.map(file => (
                        <div key={file.path} className={css.changeFileRow}>
                          <span className={css.changeFilePath} title={file.path}>
                            {formatPathCompact(file.display, 58)}
                          </span>
                          <div className={css.inlineGroup}>
                            <span className={css.deltaAdd}>+{file.added}</span>
                            <span className={css.deltaDel}>-{file.deleted}</span>
                            <button
                              type="button"
                              className={`${base.btn} ${base.btnSm} ${base.btnGhost}`}
                              onClick={() => onOpenFileInSessionSidebar(sc.sessionId, file.path)}
                            >
                              {t('delivery.openFile')}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      ) : null}
    </section>
  )
}
