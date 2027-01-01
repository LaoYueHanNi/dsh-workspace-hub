import { useState } from 'react'
import type {
  Requirement,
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
 * Repositories & delivery status tab inside RequirementCockpit (U-2).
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

  const unavailableSet = new Set(health?.unavailablePaths ?? [])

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

      {requirement.projects.length > 0 && (
        <div className={css.projectGrid}>
          {requirement.projects.map((proj) => {
            const pathBad = unavailableSet.has(proj.mountedPath)
            return (
              <div
                key={proj.projectId}
                className={`${css.projectCard} ${pathBad ? css.projectCardWarn : ''}`}
              >
                <div className={css.projectTop}>
                  <span className={css.projectName}>{proj.nameSnapshot}</span>
                  {proj.worktree !== undefined ? (
                    <span className={`${base.badge} ${base.badgeBrand}`}>{proj.worktree.branch}</span>
                  ) : (
                    <span className={base.badge}>{t('req.mountedMainRepo')}</span>
                  )}
                </div>
                <span className={css.projectPath} title={proj.mountedPath}>
                  {proj.mountedPath}
                </span>
                <div className={css.projectFooter}>
                  {pathBad ? (
                    <span className={`${base.badge} ${base.badgeError}`}>{t('req.pathMissing')}</span>
                  ) : (
                    <span />
                  )}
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

      {delivery === undefined ? (
        <div className={base.emptyState}>
          <p className={base.emptyDesc}>{t('delivery.notChecked')}</p>
        </div>
      ) : (
        <>
          {!delivery.gitWorktreeAvailable && (
            <div className={`${base.banner} ${base.bannerInfo}`}>
              <span>{t('delivery.worktreeDegraded')}</span>
            </div>
          )}

          {delivery.projects.length > 0 && (
            <div className={css.tableWrap}>
              <table className={css.matrixTable}>
                <thead>
                  <tr>
                    <th>{t('delivery.projectCol')}</th>
                    <th>{t('delivery.mountCol')}</th>
                    <th>{t('delivery.gitCol')}</th>
                  </tr>
                </thead>
                <tbody>
                  {delivery.projects.map(item => (
                    <tr key={item.projectId}>
                      <td><strong>{item.name}</strong></td>
                      <td>
                        <div className={css.mountCell}>
                          <span className={css.pathText} title={item.mountedPath}>{item.mountedPath}</span>
                          {item.branch !== undefined && (
                            <span className={css.hintText}>{item.branch}</span>
                          )}
                        </div>
                      </td>
                      <td>
                        {!item.dirAvailable ? (
                          <span className={`${base.badge} ${base.badgeError}`}>
                            {t('delivery.dirUnavailable')}
                          </span>
                        ) : item.isGitRepo === false ? (
                          <span className={base.badge}>{t('worktree.nonGitSkip')}</span>
                        ) : (
                          <div className={css.inlineGroup}>
                            {(item.uncommittedCount ?? 0) > 0 ? (
                              <span className={`${base.badge} ${base.badgeWarn}`}>
                                {t('worktree.uncommitted', { count: item.uncommittedCount ?? 0 })}
                              </span>
                            ) : (
                              <span className={`${base.badge} ${base.badgeSuccess}`}>
                                {t('worktree.cleanOk')}
                              </span>
                            )}
                            {(item.aheadCount ?? 0) > 0 && (
                              <span className={`${base.badge} ${base.badgeBrand}`}>
                                {t('worktree.ahead', { count: item.aheadCount ?? 0 })}
                              </span>
                            )}
                            {item.inProgressOp !== undefined && (
                              <span className={`${base.badge} ${base.badgeError}`}>
                                {t('worktree.inProgress', { op: item.inProgressOp })}
                              </span>
                            )}
                            {item.conflicted === true && (
                              <span className={`${base.badge} ${base.badgeError}`}>
                                {t('worktree.conflicted')}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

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
                          {expanded ? t('common.collapse') : t('delivery.openInSidebar')}
                        </button>
                      </div>
                    </div>

                    {expanded && sc.files.length > 0 && (
                      <div className={css.changeFileList}>
                        {sc.files.map(file => (
                          <div key={file.path} className={css.changeFileRow}>
                            <span className={css.changeFilePath} title={file.path}>{file.display}</span>
                            <div className={css.inlineGroup}>
                              <span className={css.deltaAdd}>+{file.added}</span>
                              <span className={css.deltaDel}>-{file.deleted}</span>
                              <button
                                type="button"
                                className={`${base.btn} ${base.btnSm} ${base.btnGhost}`}
                                onClick={() => onOpenFileInSessionSidebar(sc.sessionId, file.path)}
                              >
                                {t('delivery.openInSidebar')}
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
        </>
      )}
    </section>
  )
}
