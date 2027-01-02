import { useEffect, useMemo, useState, type DragEvent } from 'react'
import { filterVisibleSessions } from '../../shared/session-tree.ts'
import type {
  ManagedSessionRecord,
  PriorityLevel,
  RepoCollisionWarning,
  Requirement,
  RequirementStatus,
} from '../../shared/types.ts'
import { allowedTargets, canTransition, suggestNextStatus } from '../../shared/workflow.ts'
import { hubApi } from '../api.ts'
import { Checkbox } from '../components/Checkbox.tsx'
import { SessionStatusDot } from '../components/SessionStatusDot.tsx'
import { formatHubError, formatHubWarnings } from '../format-feedback.ts'
import type { LocaleKey } from '../locales.ts'
import type { SessionLiveStatusKind } from '../store/hub-store.ts'
import css from '../styles/kanban.module.css'
import base from '../styles/tokens-base.module.css'
import type { KanbanBoardViewProps } from '../view-contracts.ts'

type BoardColumnKey = 'shaping' | 'in_progress' | 'in_review' | 'completed'
type DropTargetKey = BoardColumnKey | 'canceled'

interface ColumnConfig {
  key: BoardColumnKey
  labelKey: LocaleKey
  targetStatus: RequirementStatus
  matches: (status: RequirementStatus) => boolean
}

const BOARD_COLUMNS: readonly ColumnConfig[] = [
  {
    key: 'shaping',
    labelKey: 'kanban.col.shaping',
    targetStatus: 'shaping',
    matches: status => status === 'triage' || status === 'shaping',
  },
  {
    key: 'in_progress',
    labelKey: 'kanban.col.inProgress',
    targetStatus: 'in_progress',
    matches: status => status === 'in_progress',
  },
  {
    key: 'in_review',
    labelKey: 'kanban.col.inReview',
    targetStatus: 'in_review',
    matches: status => status === 'in_review',
  },
  {
    key: 'completed',
    labelKey: 'kanban.col.completed',
    targetStatus: 'completed',
    matches: status => status === 'completed',
  },
]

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

const LIVE_STATUS_LABEL_KEY: Readonly<Record<SessionLiveStatusKind, LocaleKey>> = {
  attention: 'session.live.attention',
  failed: 'session.live.failed',
  running: 'session.live.running',
  unread: 'session.live.unread',
  idle: 'session.live.idle',
}

const LIVE_STATUS_RANK: Readonly<Record<SessionLiveStatusKind, number>> = {
  attention: 4,
  failed: 3,
  running: 2,
  unread: 1,
  idle: 0,
}

function cx(...classes: ReadonlyArray<string | false | null | undefined>): string {
  return classes.filter((c): c is string => typeof c === 'string' && c.length > 0).join(' ')
}

function priorityBadgeClass(priority: PriorityLevel): string | undefined {
  switch (priority) {
    case 'urgent':
      return base.badgeError
    case 'high':
      return base.badgeWarn
    case 'medium':
      return base.badgeBrand
    case 'low':
      return base.badgeMuted
  }
}

/**
 * Panel-level Kanban board with stage transition validation, accessible card menu (`…`),
 * directory-unavailable badges, advisory next-stage hints, soft WIP warnings, and repo collision alerts.
 */
export function KanbanBoardView({
  store,
  state,
  panel,
  t,
  onSelectRequirement,
  onCreateRequirement,
  onOpenSession,
  onOpenWorktreeModal,
  onNotify,
}: KanbanBoardViewProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const [projectFilter, setProjectFilter] = useState('')
  const [tagFilter, setTagFilter] = useState('')
  const [showCanceled, setShowCanceled] = useState(false)
  const [completedCollapsed, setCompletedCollapsed] = useState(true)
  const [draggingReqId, setDraggingReqId] = useState<string | null>(null)
  const [dragOverTarget, setDragOverTarget] = useState<DropTargetKey | null>(null)
  const [openMenuReqId, setOpenMenuReqId] = useState<string | null>(null)
  const [updatingReqIds, setUpdatingReqIds] = useState<ReadonlySet<string>>(() => new Set())

  const snapshot = state.snapshot
  const gitWorktreeAvailable = snapshot?.capabilities.gitWorktreeAvailable === true

  useEffect(() => {
    if (openMenuReqId === null) return
    const close = (): void => setOpenMenuReqId(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpenMenuReqId(null)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', onKey)
    }
  }, [openMenuReqId])

  const panelRequirements = useMemo(() => {
    if (snapshot === null) return []
    return snapshot.requirements
      .filter(req => req.panelId === panel.id)
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }, [snapshot, panel.id])

  const draggingReq = useMemo(
    () => (draggingReqId !== null ? panelRequirements.find(r => r.id === draggingReqId) : undefined),
    [draggingReqId, panelRequirements],
  )

  const allTags = useMemo(() => {
    const tagSet = new Set<string>()
    for (const req of panelRequirements) {
      for (const tag of req.tags ?? []) {
        const trimmed = tag.trim()
        if (trimmed !== '') tagSet.add(trimmed)
      }
    }
    return Array.from(tagSet).sort((a, b) => a.localeCompare(b))
  }, [panelRequirements])

  const totalInProgressCount = useMemo(
    () => panelRequirements.filter(req => req.status === 'in_progress').length,
    [panelRequirements],
  )

  const totalCanceledCount = useMemo(
    () => panelRequirements.filter(req => req.status === 'canceled').length,
    [panelRequirements],
  )

  const filteredRequirements = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return panelRequirements.filter((req) => {
      if (projectFilter !== '' && !req.projects.some(p => p.projectId === projectFilter)) {
        return false
      }
      if (tagFilter !== '' && !(req.tags ?? []).includes(tagFilter)) {
        return false
      }
      if (q !== '') {
        const haystack = [
          req.title,
          req.description ?? '',
          ...(req.tags ?? []),
          ...req.projects.map(p => p.nameSnapshot),
        ].join(' ').toLowerCase()
        if (!haystack.includes(q)) return false
      }
      return true
    })
  }, [panelRequirements, searchQuery, projectFilter, tagFilter])

  const sessionsByReq = useMemo(() => {
    const grouped = new Map<string, ManagedSessionRecord[]>()
    if (snapshot === null) return grouped
    const allReqSessions = Object.values(snapshot.sessions).filter(
      record => record.scope === 'requirement' && record.requirementId !== undefined,
    )
    const visible = filterVisibleSessions(allReqSessions, snapshot.sessionRuntime)
    for (const record of visible) {
      const reqId = record.requirementId!
      let list = grouped.get(reqId)
      if (list === undefined) {
        list = []
        grouped.set(reqId, list)
      }
      list.push(record)
    }
    return grouped
  }, [snapshot])

  const collisionsByReq = useMemo(() => {
    const map = new Map<string, RepoCollisionWarning[]>()
    for (const col of snapshot?.repoCollisions ?? []) {
      for (const reqId of col.requirementIds) {
        let list = map.get(reqId)
        if (list === undefined) {
          list = []
          map.set(reqId, list)
        }
        list.push(col)
      }
    }
    return map
  }, [snapshot])

  const wipExceeded = panel.wipLimit > 0 && totalInProgressCount > panel.wipLimit

  const resolveColumnDropTarget = (req: Requirement, targetKey: DropTargetKey): RequirementStatus | null => {
    if (targetKey === 'canceled') {
      return canTransition(req.status, 'canceled') ? 'canceled' : null
    }
    if (targetKey === 'shaping') {
      if (req.status === 'canceled') return canTransition(req.status, 'triage') ? 'triage' : null
      if (req.status === 'triage' || req.status === 'shaping') return null
      return canTransition(req.status, 'shaping') ? 'shaping' : null
    }
    return canTransition(req.status, targetKey) ? targetKey : null
  }

  const moveRequirementToStatus = async (req: Requirement, targetStatus: RequirementStatus): Promise<void> => {
    if (req.status === targetStatus) return
    setOpenMenuReqId(null)
    setUpdatingReqIds((prev) => {
      const next = new Set(prev)
      next.add(req.id)
      return next
    })
    try {
      const res = await hubApi.updateRequirement({
        requirementId: req.id,
        status: targetStatus,
      })
      if (res.warnings.length > 0) {
        onNotify('warn', formatHubWarnings(res.warnings, t))
      }
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setUpdatingReqIds((prev) => {
        if (!prev.has(req.id)) return prev
        const next = new Set(prev)
        next.delete(req.id)
        return next
      })
    }
  }

  const handleDragStart = (event: DragEvent<HTMLElement>, reqId: string): void => {
    event.dataTransfer.setData('text/plain', reqId)
    event.dataTransfer.effectAllowed = 'move'
    setDraggingReqId(reqId)
  }

  const handleDragEnd = (): void => {
    setDraggingReqId(null)
    setDragOverTarget(null)
  }

  const handleDragOver = (event: DragEvent<HTMLElement>, targetKey: DropTargetKey): void => {
    if (draggingReq !== undefined && resolveColumnDropTarget(draggingReq, targetKey) === null) {
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    if (dragOverTarget !== targetKey) {
      setDragOverTarget(targetKey)
    }
  }

  const handleDragLeave = (event: DragEvent<HTMLElement>, targetKey: DropTargetKey): void => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragOverTarget(prev => (prev === targetKey ? null : prev))
  }

  const handleDrop = (event: DragEvent<HTMLElement>, targetKey: DropTargetKey): void => {
    event.preventDefault()
    const droppedId = event.dataTransfer.getData('text/plain') || draggingReqId
    setDragOverTarget(null)
    setDraggingReqId(null)
    if (droppedId === null || droppedId === '') return
    const req = panelRequirements.find(item => item.id === droppedId)
    if (req === undefined) return
    const targetStatus = resolveColumnDropTarget(req, targetKey)
    if (targetStatus === null) return
    void moveRequirementToStatus(req, targetStatus)
  }

  const renderRequirementCard = (req: Requirement, openMenuUp = false) => {
    const taskSummary = snapshot?.taskSummaries[req.id]
    const visibleSessions = sessionsByReq.get(req.id) ?? []
    const activeVisibleSessions = visibleSessions.filter(
      s => snapshot?.sessionRuntime[s.sessionId]?.archived !== true,
    )

    let topStatus: SessionLiveStatusKind = 'idle'
    let topSessionId: string | undefined
    for (const sess of activeVisibleSessions) {
      const live = store.getSessionLiveStatus(sess.sessionId)
      if (LIVE_STATUS_RANK[live] > LIVE_STATUS_RANK[topStatus]) {
        topStatus = live
        topSessionId = sess.sessionId
      }
    }

    const collisions = collisionsByReq.get(req.id) ?? []
    const hasCollision = collisions.length > 0
    const isDirUnavailable = taskSummary?.unavailable === true
    const suggested = suggestNextStatus(req, taskSummary)
    const targets = allowedTargets(req.status)
    const isDragging = draggingReqId === req.id
    const isBusy = updatingReqIds.has(req.id)
    const menuOpen = openMenuReqId === req.id
    const maxProjectsShown = 3
    const shownProjects = req.projects.slice(0, maxProjectsShown)
    const hiddenProjectCount = Math.max(0, req.projects.length - maxProjectsShown)
    const progressPct = taskSummary !== undefined && taskSummary.total > 0
      ? Math.round((taskSummary.done / taskSummary.total) * 100)
      : 0

    return (
      <article
        key={req.id}
        draggable={!isBusy}
        className={cx(
          css.reqCard,
          isDragging && css.reqCardDragging,
          isBusy && css.reqCardBusy,
          (hasCollision || isDirUnavailable) && css.reqCardCollision,
        )}
        onDragStart={e => handleDragStart(e, req.id)}
        onDragEnd={handleDragEnd}
      >
        <div className={css.reqCardTop}>
          <button
            type="button"
            className={css.reqCardTitleBtn}
            title={req.title}
            onClick={() => onSelectRequirement(req.id)}
          >
            {req.title}
          </button>

          <div className={css.reqCardBadges}>
            {(req.status === 'triage' || req.status === 'shaping' || req.status === 'canceled') && (
              <span className={cx(base.badge, req.status === 'canceled' && base.badgeMuted)}>
                {t(STATUS_LABEL_KEY[req.status])}
              </span>
            )}
            {req.priority !== undefined && (
              <span className={cx(base.badge, priorityBadgeClass(req.priority))}>
                {t(PRIORITY_LABEL_KEY[req.priority])}
              </span>
            )}
            {targets.length > 0 && (
              <div
                className={css.cardMenuWrap}
                onMouseDown={e => e.stopPropagation()}
                onClick={e => e.stopPropagation()}
              >
                <button
                  type="button"
                  className={cx(base.btn, base.btnSm, base.btnGhost, base.btnIconSm)}
                  aria-label={t('common.more')}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => setOpenMenuReqId(prev => (prev === req.id ? null : req.id))}
                >
                  ⋯
                </button>
                {menuOpen && (
                  <div className={cx(css.cardMenu, openMenuUp && css.cardMenuUp)} role="menu">
                    <div className={css.cardMenuTitle}>{t('req.moveTo')}</div>
                    {targets.map(target => (
                      <button
                        key={target}
                        type="button"
                        role="menuitem"
                        className={css.cardMenuItem}
                        onClick={() => void moveRequirementToStatus(req, target)}
                      >
                        <span>{t(STATUS_LABEL_KEY[target])}</span>
                        {suggested === target && (
                          <span className={cx(base.badge, base.badgeBrand)}>★</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {isDirUnavailable && (
          <div>
            <span className={cx(base.badge, base.badgeError)} title={req.dirPath}>
              {t('req.dirUnavailableBadge')}
            </span>
          </div>
        )}

        {(shownProjects.length > 0 || (req.tags !== undefined && req.tags.length > 0)) && (
          <div className={css.chipRow}>
            {shownProjects.map(proj => (
              <span key={proj.projectId} className={css.projectChip} title={proj.mountedPath}>
                {proj.nameSnapshot}
              </span>
            ))}
            {hiddenProjectCount > 0 && (
              <span className={css.projectChip}>+{hiddenProjectCount}</span>
            )}
            {(req.tags ?? []).slice(0, 3).map(tag => (
              <span key={tag} className={css.tagChip}>#{tag}</span>
            ))}
          </div>
        )}

        {taskSummary !== undefined && !isDirUnavailable && taskSummary.total > 0 && (
          <div className={css.progressBlock}>
            <div className={css.progressMeta}>
              <span>{t('req.tasksProgress', { done: taskSummary.done, total: taskSummary.total })}</span>
              {taskSummary.ready > 0 && (
                <span className={cx(base.badge, base.badgeSuccess)}>
                  {t('task.readyBadge')} {taskSummary.ready}
                </span>
              )}
            </div>
            <div className={css.progressTrack}>
              <div
                className={cx(css.progressFill, progressPct === 100 && css.progressFillDone)}
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        )}

        {suggested !== undefined && (
          <div className={css.suggestHintRow}>
            {suggested === 'in_review' ? t('req.suggest.in_review') : t('req.suggest.in_progress')}
          </div>
        )}

        <div className={css.reqCardFooter}>
          {topSessionId !== undefined ? (
            <button
              type="button"
              className={css.sessionPulseBtn}
              title={t('attention.jumpToSession')}
              onClick={() => onOpenSession(topSessionId)}
            >
              <SessionStatusDot status={topStatus} title={t(LIVE_STATUS_LABEL_KEY[topStatus])} />
              <span>{t('req.sessionsCount', { count: visibleSessions.length })}</span>
            </button>
          ) : (
            <span className={css.sessionPulseStatic}>
              <SessionStatusDot status={topStatus} title={t(LIVE_STATUS_LABEL_KEY[topStatus])} />
              <span>{t('req.sessionsCount', { count: visibleSessions.length })}</span>
            </span>
          )}

          <div className={css.reqCardBadges}>
            {req.worktreeMode.enabled && (
              <span
                className={cx(base.badge, base.badgeBrand)}
                title={req.worktreeMode.defaultBranch}
              >
                {t('worktree.modeTag')}
              </span>
            )}
          </div>
        </div>

        {hasCollision && (
          <div
            className={css.collisionFooterRow}
            title={collisions.map(c => c.projectName).join(', ')}
          >
            <span className={cx(base.badge, base.badgeError)}>
              {t('kanban.collisionBadge')}
            </span>
            <button
              type="button"
              className={cx(base.btn, base.btnSm)}
              disabled={!gitWorktreeAvailable}
              title={gitWorktreeAvailable ? undefined : t('worktree.unavailableTip')}
              onClick={() => onOpenWorktreeModal(req, 'enable')}
            >
              {t('attention.enableWorktreeQuick')}
            </button>
          </div>
        )}
      </article>
    )
  }

  const canceledRequirements = useMemo(
    () => filteredRequirements.filter(req => req.status === 'canceled'),
    [filteredRequirements],
  )

  const canDropCanceled = draggingReq === undefined || resolveColumnDropTarget(draggingReq, 'canceled') !== null

  return (
    <div className={css.boardRoot}>
      <div className={css.toolbar}>
        <div className={css.toolbarFilters}>
          <div className={css.searchWrap}>
            <input
              type="text"
              className={css.searchField}
              value={searchQuery}
              placeholder={t('req.searchPlaceholder')}
              aria-label={t('req.searchPlaceholder')}
              onChange={e => setSearchQuery(e.target.value)}
            />
            {searchQuery !== '' && (
              <button
                type="button"
                className={css.searchClearBtn}
                title={t('common.clear')}
                aria-label={t('common.clear')}
                onClick={() => setSearchQuery('')}
              >
                ✕
              </button>
            )}
          </div>

          <select
            className={css.filterSelect}
            value={projectFilter}
            aria-label={t('kanban.filterByProject')}
            onChange={e => setProjectFilter(e.target.value)}
          >
            <option value="">{t('kanban.filterByProject')}: {t('common.all')}</option>
            {panel.projects.map(proj => (
              <option key={proj.id} value={proj.id}>{proj.name}</option>
            ))}
          </select>

          <select
            className={css.filterSelect}
            value={tagFilter}
            aria-label={t('kanban.filterByTag')}
            onChange={e => setTagFilter(e.target.value)}
          >
            <option value="">{t('kanban.filterByTag')}: {t('common.all')}</option>
            {allTags.map(tag => (
              <option key={tag} value={tag}>#{tag}</option>
            ))}
          </select>

          <label className={css.toggleLabel}>
            <Checkbox checked={showCanceled} onChange={setShowCanceled} />
            <span>{t('kanban.showCanceled', { count: totalCanceledCount })}</span>
          </label>
        </div>

        <div className={css.toolbarActions}>
          <span className={css.dragHint}>{t('kanban.dragHint')}</span>
          <button
            type="button"
            className={cx(base.btn, base.btnPrimary)}
            onClick={onCreateRequirement}
          >
            + {t('req.new')}
          </button>
        </div>
      </div>

      <div className={css.columnsScroll}>
        <div className={css.columnsRow}>
          {BOARD_COLUMNS.map((col) => {
            const colReqs = filteredRequirements.filter(req => col.matches(req.status))
            const isCompleted = col.key === 'completed'
            const isCollapsed = isCompleted && completedCollapsed
            const isInProgress = col.key === 'in_progress'
            const dropAllowed = draggingReq === undefined || resolveColumnDropTarget(draggingReq, col.key) !== null
            const isDropActive = dragOverTarget === col.key && dropAllowed
            const isDropDisabled = draggingReq !== undefined && !dropAllowed
            const colLabel = t(col.labelKey)

            return (
              <section
                key={col.key}
                className={cx(
                  css.column,
                  isCollapsed && css.columnCollapsed,
                  isInProgress && wipExceeded && css.columnWipWarn,
                  isDropActive && css.columnDropActive,
                  isDropDisabled && css.columnDropDisabled,
                )}
                onDragOver={e => handleDragOver(e, col.key)}
                onDragLeave={e => handleDragLeave(e, col.key)}
                onDrop={e => handleDrop(e, col.key)}
              >
                <header
                  className={cx(
                    css.columnHeader,
                    isCollapsed && css.columnHeaderCollapsed,
                    isInProgress && wipExceeded && css.columnHeaderWipExceeded,
                  )}
                  title={
                    isInProgress && wipExceeded
                      ? t('panel.wipExceeded', { current: totalInProgressCount, limit: panel.wipLimit })
                      : undefined
                  }
                >
                  {isCollapsed ? (
                    <>
                      <button
                        type="button"
                        className={cx(base.btn, base.btnSm, css.expandColBtn)}
                        title={t('common.expand')}
                        aria-label={t('common.expand')}
                        onClick={() => setCompletedCollapsed(false)}
                      >
                        «
                      </button>
                      <span className={base.badge}>{colReqs.length}</span>
                      <h3 className={cx(css.columnTitle, css.columnTitleVertical)}>{colLabel}</h3>
                    </>
                  ) : (
                    <>
                      <div className={css.columnTitleGroup}>
                        <h3 className={css.columnTitle}>{colLabel}</h3>
                        {isInProgress && panel.wipLimit > 0 ? (
                          <span className={cx(base.badge, wipExceeded ? base.badgeWarn : base.badgeBrand)}>
                            {t('kanban.wipCounter', { current: totalInProgressCount, limit: panel.wipLimit })}
                          </span>
                        ) : (
                          <span className={base.badge}>{colReqs.length}</span>
                        )}
                      </div>
                      {isCompleted && (
                        <button
                          type="button"
                          className={cx(base.btn, base.btnSm, base.btnGhost)}
                          title={t('common.collapse')}
                          onClick={() => setCompletedCollapsed(true)}
                        >
                          {t('common.collapse')}
                        </button>
                      )}
                    </>
                  )}
                </header>

                {!isCollapsed && isInProgress && wipExceeded && (
                  <div className={css.wipWarnStrip} role="status">
                    {t('panel.wipExceeded', { current: totalInProgressCount, limit: panel.wipLimit })}
                  </div>
                )}

                {!isCollapsed && isDropActive && (
                  <div className={css.dropHintBar}>
                    {t('kanban.dropHere', { column: colLabel })}
                  </div>
                )}

                {!isCollapsed && (
                  <div className={css.columnBody}>
                    {colReqs.length === 0 ? (
                      <div className={css.columnEmpty}>{t('kanban.emptyColumn')}</div>
                    ) : (
                      colReqs.map((req, idx) =>
                        renderRequirementCard(req, colReqs.length >= 2 && idx === colReqs.length - 1),
                      )
                    )}
                  </div>
                )}
              </section>
            )
          })}
        </div>

        {showCanceled && (
          <section
            className={cx(
              css.canceledSection,
              dragOverTarget === 'canceled' && canDropCanceled && css.columnDropActive,
              draggingReq !== undefined && !canDropCanceled && css.columnDropDisabled,
            )}
            onDragOver={e => handleDragOver(e, 'canceled')}
            onDragLeave={e => handleDragLeave(e, 'canceled')}
            onDrop={e => handleDrop(e, 'canceled')}
          >
            <header className={css.columnHeader}>
              <div className={css.columnTitleGroup}>
                <h3 className={css.columnTitle}>{t('req.status.canceled')}</h3>
                <span className={cx(base.badge, base.badgeMuted)}>{canceledRequirements.length}</span>
              </div>
            </header>
            {dragOverTarget === 'canceled' && canDropCanceled && (
              <div className={css.dropHintBar}>
                {t('kanban.dropHere', { column: t('req.status.canceled') })}
              </div>
            )}
            {canceledRequirements.length === 0 ? (
              <div className={css.columnBody}>
                <div className={css.columnEmpty}>{t('kanban.emptyColumn')}</div>
              </div>
            ) : (
              <div className={css.canceledGrid}>
                {canceledRequirements.map(req => renderRequirementCard(req, true))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
