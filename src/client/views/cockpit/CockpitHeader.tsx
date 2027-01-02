import { useEffect, useRef, useState } from 'react'
import type {
  PriorityLevel,
  ProductPanel,
  RepoCollisionWarning,
  Requirement,
  RequirementHealthReport,
  RequirementStatus,
  RequirementTaskSummary,
  WorkTaskView,
} from '../../../shared/types.ts'
import { allowedTargets, suggestNextStatus } from '../../../shared/workflow.ts'
import { hubApi } from '../../api.ts'
import { Checkbox } from '../../components/Checkbox.tsx'
import { formatHubError, formatHubWarnings } from '../../format-feedback.ts'
import type { LocaleKey, TranslateFn } from '../../locales.ts'
import type { HubRequirementTab } from '../../store/hub-store.ts'
import css from '../../styles/cockpit.module.css'
import base from '../../styles/tokens-base.module.css'
import type { HubNotifyFn } from '../../view-contracts.ts'

const PRIORITIES: readonly PriorityLevel[] = ['urgent', 'high', 'medium', 'low']

const STATUS_LABEL_KEY: Readonly<Record<RequirementStatus, LocaleKey>> = {
  triage: 'req.status.triage',
  shaping: 'req.status.shaping',
  in_progress: 'req.status.in_progress',
  in_review: 'req.status.in_review',
  completed: 'req.status.completed',
  canceled: 'req.status.canceled',
}

const PRIORITY_LABEL_KEY: Readonly<Record<PriorityLevel, LocaleKey>> = {
  urgent: 'req.priority.urgent',
  high: 'req.priority.high',
  medium: 'req.priority.medium',
  low: 'req.priority.low',
}

export interface CockpitHeaderProps {
  panel: ProductPanel
  requirement: Requirement
  tasks: readonly WorkTaskView[]
  taskSummary?: RequirementTaskSummary | undefined
  health?: RequirementHealthReport | undefined
  collisions: readonly RepoCollisionWarning[]
  activeSessionCount: number
  runningSessionCount: number
  gitWorktreeAvailable: boolean
  activeTab: HubRequirementTab
  onSelectTab: (tab: HubRequirementTab) => void
  t: TranslateFn
  onBackToKanban: () => void
  onOpenTaskEdit: () => void
  onOpenFanOut: (tasks: WorkTaskView[]) => void
  onOpenWorktreeModal: (mode: 'enable' | 'clean') => void
  onInspectHealth: () => Promise<void>
  onArchiveAll: (stopActivity: boolean) => Promise<void>
  onNotify: HubNotifyFn
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/**
 * Compact 2-row Requirement detail header (U-2):
 * - Row 1: Breadcrumb (`← Panel / Title`), legal stage selector (with suggestion marker),
 *   contextual primary CTA button, and `…` overflow menu.
 * - Row 2: Inline-editable description + compact project chip strip + warning banners.
 * - Sub-tab bar: Tasks | Dependencies | Repositories | Sessions | Files.
 */
export function CockpitHeader({
  panel,
  requirement,
  tasks,
  taskSummary,
  health,
  collisions,
  activeSessionCount,
  runningSessionCount,
  gitWorktreeAvailable,
  activeTab,
  onSelectTab,
  t,
  onBackToKanban,
  onOpenTaskEdit,
  onOpenFanOut,
  onOpenWorktreeModal,
  onInspectHealth,
  onArchiveAll,
  onNotify,
}: CockpitHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [editingDesc, setEditingDesc] = useState(false)
  const [descDraft, setDescDraft] = useState(requirement.description ?? '')
  const [busy, setBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [stopActiveOnArchive, setStopActiveOnArchive] = useState(false)
  const [managingProjects, setManagingProjects] = useState(false)
  const [selectedProjectIds, setSelectedProjectIds] = useState<ReadonlySet<string>>(
    () => new Set(requirement.projects.map(p => p.projectId)),
  )

  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setDescDraft(requirement.description ?? '')
    setEditingDesc(false)
    setConfirmDelete(false)
    setConfirmArchive(false)
    setManagingProjects(false)
    setSelectedProjectIds(new Set(requirement.projects.map(p => p.projectId)))
  }, [requirement.id, requirement.description, requirement.projects])

  useEffect(() => {
    if (!menuOpen) return
    const handleOutside = (e: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    const handleKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleKey)
    }
  }, [menuOpen])

  const targets = allowedTargets(requirement.status)
  const suggested = suggestNextStatus(requirement, taskSummary)
  const readyTasks = tasks.filter(task => task.ready)
  const isDirUnavailable = taskSummary?.unavailable === true || health?.dirExists === false
  const isWorkspaceMissing = health?.workspaceExists === false

  // Contextual single primary CTA (U-2)
  const primaryCta = (() => {
    if (isDirUnavailable) return null
    if (requirement.status === 'shaping' && tasks.length === 0) {
      return {
        label: t('req.cta.splitTasks'),
        onClick: () => onOpenTaskEdit(),
      }
    }
    if (suggested === 'in_review') {
      return {
        label: t('req.cta.enterReview'),
        onClick: () => void handleStageChange('in_review'),
      }
    }
    if (requirement.status === 'in_progress' && readyTasks.length > 0) {
      return {
        label: t('req.cta.startTasks', { count: readyTasks.length }),
        onClick: () => onOpenFanOut(readyTasks),
      }
    }
    return null
  })()

  const handleStageChange = async (nextStatus: RequirementStatus): Promise<void> => {
    if (nextStatus === requirement.status) return
    setBusy(true)
    try {
      const res = await hubApi.updateRequirement({
        requirementId: requirement.id,
        status: nextStatus,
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

  const handlePriorityChange = async (value: string): Promise<void> => {
    setBusy(true)
    try {
      const res = await hubApi.updateRequirement({
        requirementId: requirement.id,
        priority: value === '' ? null : (value as PriorityLevel),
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

  const handleSaveDesc = async (): Promise<void> => {
    const trimmed = descDraft.trim()
    setBusy(true)
    try {
      const res = await hubApi.updateRequirement({
        requirementId: requirement.id,
        description: trimmed !== '' ? trimmed : null,
      })
      if (res.warnings.length > 0) {
        onNotify('warn', formatHubWarnings(res.warnings, t))
      }
      setEditingDesc(false)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleSaveProjects = async (): Promise<void> => {
    const existingIds = new Set(requirement.projects.map(p => p.projectId))
    const addProjectIds = [...selectedProjectIds].filter(id => !existingIds.has(id))
    const removeProjectIds = [...existingIds].filter(id => !selectedProjectIds.has(id))
    if (addProjectIds.length === 0 && removeProjectIds.length === 0) {
      setManagingProjects(false)
      return
    }
    setBusy(true)
    try {
      const res = await hubApi.updateRequirement({
        requirementId: requirement.id,
        ...(addProjectIds.length > 0 ? { addProjectIds } : {}),
        ...(removeProjectIds.length > 0 ? { removeProjectIds } : {}),
      })
      if (res.warnings.length > 0) {
        onNotify('warn', formatHubWarnings(res.warnings, t))
      }
      setManagingProjects(false)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleRebuildWorkspace = async (): Promise<void> => {
    setBusy(true)
    try {
      const res = await hubApi.rebuildRequirementWorkspace(requirement.id)
      if (res.warnings.length > 0) {
        onNotify('warn', formatHubWarnings(res.warnings, t))
      }
      await onInspectHealth()
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteRequirement = async (): Promise<void> => {
    setBusy(true)
    try {
      await hubApi.deleteRequirement(requirement.id)
      onBackToKanban()
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleTriggerArchive = async (): Promise<void> => {
    if (stopActiveOnArchive && runningSessionCount > 0) {
      // U-4: confirm explicitly when stopping running sessions.
      setConfirmArchive(true)
      return
    }
    setConfirmArchive(false)
    await onArchiveAll(stopActiveOnArchive)
  }

  const tabs: ReadonlyArray<{ id: HubRequirementTab; label: string; count?: number }> = [
    { id: 'tasks', label: t('req.tab.tasks'), count: tasks.length },
    { id: 'plan', label: t('req.tab.plan') },
    { id: 'delivery', label: t('req.tab.delivery'), count: requirement.projects.length },
    { id: 'sessions', label: t('req.tab.sessions'), count: activeSessionCount },
    { id: 'artifacts', label: t('req.tab.artifacts') },
  ]

  return (
    <>
      <header className={css.commandHeader}>
        {/* Row 1: Breadcrumb · Stage select · Contextual primary CTA · Overflow menu */}
        <div className={css.headerRow}>
          <div className={css.breadcrumb}>
            <button
              type="button"
              className={css.breadcrumbLink}
              onClick={onBackToKanban}
            >
              ← {panel.name}
            </button>
            <span className={css.breadcrumbSep} aria-hidden="true">/</span>
            <h2 className={css.reqTitle} title={requirement.title}>{requirement.title}</h2>
            {requirement.priority !== undefined && (
              <span className={base.badge}>{t(PRIORITY_LABEL_KEY[requirement.priority])}</span>
            )}
            {requirement.worktreeMode.enabled && (
              <span className={`${base.badge} ${base.badgeBrand}`} title={requirement.worktreeMode.defaultBranch}>
                {t('worktree.modeTag')}
              </span>
            )}
          </div>

          <div className={css.inlineGroup}>
            <select
              className={css.stageSelect}
              aria-label={t('req.status')}
              disabled={busy}
              value={requirement.status}
              onChange={(e) => void handleStageChange(e.target.value as RequirementStatus)}
            >
              <option value={requirement.status}>{t(STATUS_LABEL_KEY[requirement.status])}</option>
              {targets.map(target => (
                <option key={target} value={target}>
                  → {t(STATUS_LABEL_KEY[target])}{suggested === target ? ' ★' : ''}
                </option>
              ))}
            </select>

            {primaryCta !== null && (
              <button
                type="button"
                className={`${base.btn} ${base.btnPrimary} ${base.btnSm}`}
                disabled={busy}
                onClick={primaryCta.onClick}
              >
                {primaryCta.label}
              </button>
            )}

            <div ref={menuRef} className={css.menuWrap}>
              <button
                type="button"
                className={`${base.btn} ${base.btnSm} ${base.btnIconSm}`}
                aria-label={t('common.more')}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen(prev => !prev)}
              >
                ⋯
              </button>

              {menuOpen && (
                <div className={css.menuDropdown} role="menu">
                  <div className={css.menuFieldRow}>
                    <span>{t('req.priority')}</span>
                    <select
                      className={css.prioritySelect}
                      aria-label={t('req.priority')}
                      value={requirement.priority ?? ''}
                      onChange={e => void handlePriorityChange(e.target.value)}
                    >
                      <option value="">{t('common.none')}</option>
                      {PRIORITIES.map(p => (
                        <option key={p} value={p}>{t(PRIORITY_LABEL_KEY[p])}</option>
                      ))}
                    </select>
                  </div>

                  <button
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    onClick={() => {
                      setMenuOpen(false)
                      setEditingDesc(true)
                    }}
                  >
                    <span>{t('req.edit')}</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    onClick={() => {
                      setMenuOpen(false)
                      setManagingProjects(prev => !prev)
                    }}
                  >
                    <span>{t('req.manageProjects')}</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    onClick={() => {
                      setMenuOpen(false)
                      void copyToClipboard(requirement.dirPath).then((ok) => {
                        if (ok) onNotify('info', t('common.copied'))
                      })
                    }}
                  >
                    <span>{t('artifacts.copyPath')}</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    onClick={() => {
                      setMenuOpen(false)
                      void onInspectHealth()
                    }}
                  >
                    <span>{t('req.inspectHealth')}</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    disabled={!gitWorktreeAvailable}
                    title={gitWorktreeAvailable ? undefined : t('worktree.unavailableTip')}
                    onClick={() => {
                      setMenuOpen(false)
                      onOpenWorktreeModal(requirement.worktreeMode.enabled ? 'clean' : 'enable')
                    }}
                  >
                    <span>
                      {requirement.worktreeMode.enabled ? t('worktree.clean') : t('worktree.enable')}
                    </span>
                  </button>

                  {activeSessionCount > 0 && (
                    <>
                      <div className={css.menuDivider} />

                      <div className={css.menuFieldRow}>
                        <label className={css.checkInlineLabel}>
                          <Checkbox
                            checked={stopActiveOnArchive}
                            onChange={setStopActiveOnArchive}
                          />
                          <span>{t('session.archiveForce')}</span>
                        </label>
                      </div>

                      <button
                        type="button"
                        role="menuitem"
                        className={css.menuItem}
                        onClick={() => {
                          setMenuOpen(false)
                          void handleTriggerArchive()
                        }}
                      >
                        <span>{t('session.archiveAll')}</span>
                      </button>
                    </>
                  )}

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
                    <span>{t('req.delete')}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Row 2: Inline description + compact project chips */}
        {editingDesc ? (
          <div className={css.descEditor}>
            <textarea
              className={base.textarea}
              rows={2}
              value={descDraft}
              onChange={e => setDescDraft(e.target.value)}
              placeholder={t('req.descriptionPlaceholder')}
              autoFocus
            />
            <div className={css.inlineGroup}>
              <button
                type="button"
                className={`${base.btn} ${base.btnPrimary} ${base.btnSm}`}
                disabled={busy}
                onClick={() => void handleSaveDesc()}
              >
                {t('common.save')}
              </button>
              <button
                type="button"
                className={`${base.btn} ${base.btnSm}`}
                onClick={() => {
                  setDescDraft(requirement.description ?? '')
                  setEditingDesc(false)
                }}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        ) : (
          <div className={css.headerRow}>
            <div
              className={css.descDisplay}
              onClick={() => setEditingDesc(true)}
            >
              <span className={requirement.description ? css.descText : css.descPlaceholder}>
                {requirement.description ?? t('req.descriptionEmpty')}
              </span>
            </div>
            {requirement.projects.length > 0 && (
              <div className={css.projectChipStrip}>
                {requirement.projects.map(p => (
                  <span key={p.projectId} className={css.projectTag} title={p.mountedPath}>
                    {p.nameSnapshot}
                    {p.worktree !== undefined ? ` (${p.worktree.branch})` : ''}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Inline project manager */}
        {managingProjects && (
          <div className={css.confirmBox}>
            <div className={css.manageList}>
              {panel.projects.map(proj => (
                <label key={proj.id} className={base.checkRow}>
                  <Checkbox
                    checked={selectedProjectIds.has(proj.id)}
                    onChange={(checked) => {
                      setSelectedProjectIds((prev) => {
                        const next = new Set(prev)
                        if (checked) next.add(proj.id)
                        else next.delete(proj.id)
                        return next
                      })
                    }}
                  />
                  <span>{proj.name}</span>
                  <span className={css.hintText}>{proj.path}</span>
                </label>
              ))}
            </div>
            <div className={css.inlineGroup}>
              <button
                type="button"
                className={`${base.btn} ${base.btnPrimary} ${base.btnSm}`}
                disabled={busy}
                onClick={() => void handleSaveProjects()}
              >
                {t('common.save')}
              </button>
              <button
                type="button"
                className={`${base.btn} ${base.btnSm}`}
                onClick={() => setManagingProjects(false)}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        )}

        {/* Confirmation: force-stop running sessions before archive (U-4) */}
        {confirmArchive && (
          <div className={css.confirmBox} role="alertdialog">
            <span>{t('session.archiveForceConfirm', { count: runningSessionCount })}</span>
            <div className={css.inlineGroup}>
              <button
                type="button"
                className={`${base.btn} ${base.btnDanger} ${base.btnSm}`}
                disabled={busy}
                onClick={() => {
                  setConfirmArchive(false)
                  void onArchiveAll(true)
                }}
              >
                {t('common.confirm')}
              </button>
              <button
                type="button"
                className={`${base.btn} ${base.btnSm}`}
                onClick={() => setConfirmArchive(false)}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        )}

        {/* Confirmation: delete requirement */}
        {confirmDelete && (
          <div className={css.confirmBox} role="alertdialog">
            <span>{t('req.deleteConfirm', { title: requirement.title })}</span>
            <div className={css.inlineGroup}>
              <button
                type="button"
                className={`${base.btn} ${base.btnDanger} ${base.btnSm}`}
                disabled={busy}
                onClick={() => void handleDeleteRequirement()}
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

        {/* Health / directory unavailable / collision banners */}
        {isDirUnavailable && (
          <div className={`${base.banner} ${base.bannerError}`} role="alert">
            <span>{t('req.dirMissing')}（{requirement.dirPath}）</span>
          </div>
        )}

        {isWorkspaceMissing && (
          <div className={`${base.banner} ${base.bannerWarn}`}>
            <span>{t('req.workspaceMissing')}</span>
            <button
              type="button"
              className={`${base.btn} ${base.btnSm}`}
              disabled={busy}
              onClick={() => void handleRebuildWorkspace()}
            >
              {t('req.rebuildWorkspace')}
            </button>
          </div>
        )}

        {collisions.length > 0 && (
          <div className={`${base.banner} ${base.bannerWarn}`}>
            <span>
              {t('attention.repoCollisionDetail', {
                name: collisions.map(c => c.projectName).join('、'),
                count: collisions[0]?.requirementIds.length ?? 2,
              })}
            </span>
            <button
              type="button"
              className={`${base.btn} ${base.btnSm}`}
              disabled={!gitWorktreeAvailable}
              title={gitWorktreeAvailable ? undefined : t('worktree.unavailableTip')}
              onClick={() => onOpenWorktreeModal('enable')}
            >
              {t('attention.enableWorktreeQuick')}
            </button>
          </div>
        )}

        {suggested !== undefined && primaryCta === null && (
          <div className={`${base.banner} ${base.bannerInfo}`}>
            <span>
              {suggested === 'in_review' ? t('req.suggest.in_review') : t('req.suggest.in_progress')}
            </span>
            <button
              type="button"
              className={`${base.btn} ${base.btnSm}`}
              disabled={busy}
              onClick={() => void handleStageChange(suggested)}
            >
              {t('req.suggestMoveBtn', { stage: t(STATUS_LABEL_KEY[suggested]) })}
            </button>
          </div>
        )}
      </header>

      <nav className={css.subTabBar} aria-label={t('view.cockpit')}>
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              className={`${css.subTabBtn} ${isActive ? css.subTabBtnActive : ''}`}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => onSelectTab(tab.id)}
            >
              <span>{tab.label}</span>
              {tab.count !== undefined && tab.count > 0 && (
                <span className={base.badge}>{tab.count}</span>
              )}
            </button>
          )
        })}
      </nav>
    </>
  )
}
