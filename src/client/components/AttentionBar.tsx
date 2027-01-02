import { useEffect, useMemo, useRef, useState } from 'react'
import { formatPathCompact } from '../../shared/naming.ts'
import { normalizeManagedSessionRole } from '../../shared/session-tree.ts'
import type { ManagedSessionRole, Requirement } from '../../shared/types.ts'
import type { HubConnectionState } from '../api.ts'
import type { LocaleKey } from '../locales.ts'
import { resolveSessionDisplayTitle } from '../session-display.ts'
import type { HubAttentionSessionItem } from '../store/hub-store.ts'
import type { AttentionBarProps } from '../view-contracts.ts'
import { SessionStatusDot } from './SessionStatusDot.tsx'
import base from '../styles/tokens-base.module.css'
import css from '../styles/kanban.module.css'

type OpenMenuKind = 'attention' | 'failed' | 'unavailable' | 'collision' | 'running' | 'unread' | null

const CONNECTION_LABEL_KEY: Readonly<Record<HubConnectionState, LocaleKey>> = {
  connecting: 'connection.connecting',
  open: 'connection.open',
  reconnecting: 'connection.reconnecting',
  closed: 'connection.closed',
}

const ROLE_LABEL_KEY: Readonly<Record<ManagedSessionRole, LocaleKey>> = {
  discussion: 'session.role.discussion',
  coordinator: 'session.role.coordinator',
  'project-focus': 'session.role.project-focus',
  task: 'session.role.task',
  derived: 'session.role.derived',
}

function cx(...classes: ReadonlyArray<string | false | null | undefined>): string {
  return classes.filter((c): c is string => typeof c === 'string' && c.length > 0).join(' ')
}

/**
 * Persistent top-bar attention inbox aggregating live session states and
 * cross-requirement main-repo collisions from `HubClientStore`.
 */
export function AttentionBar({
  store,
  state,
  panelId,
  t,
  onOpenSession,
  onOpenRequirement,
  onQuickEnableWorktree,
}: AttentionBarProps) {
  const [openMenu, setOpenMenu] = useState<OpenMenuKind>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const summary = useMemo(
    () => store.getAttentionSummary(panelId ?? undefined),
    [store, state.snapshot, state.dshStatuses, state.dshStatusBound, panelId],
  )

  const reqMap = useMemo(() => {
    const map = new Map<string, Requirement>()
    for (const req of state.snapshot?.requirements ?? []) {
      map.set(req.id, req)
    }
    return map
  }, [state.snapshot])

  useEffect(() => {
    if (openMenu === null) return
    const handleMouseDown = (event: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
        setOpenMenu(null)
      }
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpenMenu(null)
      }
    }
    document.addEventListener('mousedown', handleMouseDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleMouseDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [openMenu])

  const gitWorktreeAvailable = state.snapshot?.capabilities.gitWorktreeAvailable === true
  const connectionLabel = t(CONNECTION_LABEL_KEY[state.connectionState])
  const connDotClass = state.connectionState === 'open'
    ? css.connOpen
    : state.connectionState === 'closed'
      ? css.connClosed
      : css.connConnecting

  const allClear = summary.attentionSessions.length === 0
    && summary.failedSessions.length === 0
    && summary.unavailableRequirements.length === 0
    && summary.repoCollisions.length === 0
    && summary.runningSessions.length === 0
    && summary.unreadSessions.length === 0

  const toggleMenu = (kind: Exclude<OpenMenuKind, null>): void => {
    setOpenMenu(prev => (prev === kind ? null : kind))
  }

  const handleSessionClick = (
    kind: 'attention' | 'failed' | 'running' | 'unread',
    items: readonly HubAttentionSessionItem[],
    directOnSingle: boolean,
  ): void => {
    if (directOnSingle && items.length === 1 && items[0] !== undefined) {
      setOpenMenu(null)
      onOpenSession(items[0].sessionId)
      return
    }
    toggleMenu(kind)
  }

  const renderSessionDropdown = (items: readonly HubAttentionSessionItem[]) => (
    <div className={css.dropdown} role="menu">
      {items.map((item) => {
        const req = item.requirementId !== undefined ? reqMap.get(item.requirementId) : undefined
        const displayTitle = resolveSessionDisplayTitle(item.sessionId, {
          record: item.record,
          runtime: item.runtime,
          tasks: item.requirementId !== undefined ? state.tasksByRequirement[item.requirementId] : undefined,
          projects: req?.projects,
          t,
        })
        return (
          <button
            key={item.sessionId}
            type="button"
            role="menuitem"
            className={css.dropdownItem}
            title={t('attention.jumpToSession')}
            onClick={() => {
              setOpenMenu(null)
              onOpenSession(item.sessionId)
            }}
          >
            <SessionStatusDot status={item.status} />
            <span className={css.dropdownItemMain}>
              <span className={css.dropdownItemTitle}>{displayTitle}</span>
              <span className={css.dropdownItemSub}>
                {req !== undefined ? `${req.title} · ` : ''}
                {t(ROLE_LABEL_KEY[normalizeManagedSessionRole(item.record)])}
              </span>
            </span>
          </button>
        )
      })}
    </div>
  )

  return (
    <div ref={rootRef} className={css.attentionBar} aria-label={t('attention.title')}>
      {state.connectionState !== 'open' && (
        <span className={css.connChip} title={connectionLabel} aria-label={connectionLabel}>
          <span className={cx(css.connDot, connDotClass)} aria-hidden="true" />
          <span>{connectionLabel}</span>
        </span>
      )}

      {allClear ? (
        <span className={css.pillAllClear} title={connectionLabel}>
          <SessionStatusDot status="unread" title={t('attention.allClear')} />
          <span>{t('attention.allClear')}</span>
        </span>
      ) : (
        <>
          {summary.unavailableRequirements.length > 0 && (
            <div className={css.pillWrap}>
              <button
                type="button"
                className={cx(css.pill, css.pillAttention)}
                aria-expanded={openMenu === 'unavailable'}
                onClick={() => {
                  if (summary.unavailableRequirements.length === 1 && summary.unavailableRequirements[0] !== undefined) {
                    setOpenMenu(null)
                    onOpenRequirement(summary.unavailableRequirements[0].id)
                    return
                  }
                  toggleMenu('unavailable')
                }}
              >
                <span>{t('attention.dirUnavailable', { count: summary.unavailableRequirements.length })}</span>
                {summary.unavailableRequirements.length > 1 && <span className={css.caret} aria-hidden="true">▾</span>}
              </button>
              {openMenu === 'unavailable' && (
                <div className={css.dropdown} role="menu">
                  {summary.unavailableRequirements.map(req => (
                    <button
                      key={req.id}
                      type="button"
                      role="menuitem"
                      className={css.dropdownItem}
                      title={req.dirPath}
                      onClick={() => {
                        setOpenMenu(null)
                        onOpenRequirement(req.id)
                      }}
                    >
                      <span className={css.dropdownItemMain}>
                        <span className={css.dropdownItemTitle}>{req.title}</span>
                        <span className={css.dropdownItemSub}>{formatPathCompact(req.dirPath, 44)}</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {summary.attentionSessions.length > 0 && (
            <div className={css.pillWrap}>
              <button
                type="button"
                className={cx(css.pill, css.pillAttention)}
                aria-expanded={openMenu === 'attention'}
                title={
                  summary.attentionSessions.length === 1 && summary.attentionSessions[0] !== undefined
                    ? `${summary.attentionSessions[0].title} — ${t('attention.jumpToSession')}`
                    : t('attention.attention', { count: summary.attentionSessions.length })
                }
                onClick={() => handleSessionClick('attention', summary.attentionSessions, true)}
              >
                <SessionStatusDot status="attention" title={t('session.live.attention')} />
                <span>{t('attention.attention', { count: summary.attentionSessions.length })}</span>
                {summary.attentionSessions.length > 1 && <span className={css.caret} aria-hidden="true">▾</span>}
              </button>
              {openMenu === 'attention' && renderSessionDropdown(summary.attentionSessions)}
            </div>
          )}

          {summary.failedSessions.length > 0 && (
            <div className={css.pillWrap}>
              <button
                type="button"
                className={cx(css.pill, css.pillWarn)}
                aria-expanded={openMenu === 'failed'}
                title={
                  summary.failedSessions.length === 1 && summary.failedSessions[0] !== undefined
                    ? `${summary.failedSessions[0].title} — ${t('attention.jumpToSession')}`
                    : t('attention.failed', { count: summary.failedSessions.length })
                }
                onClick={() => handleSessionClick('failed', summary.failedSessions, true)}
              >
                <SessionStatusDot status="failed" title={t('session.live.failed')} />
                <span>{t('attention.failed', { count: summary.failedSessions.length })}</span>
                {summary.failedSessions.length > 1 && <span className={css.caret} aria-hidden="true">▾</span>}
              </button>
              {openMenu === 'failed' && renderSessionDropdown(summary.failedSessions)}
            </div>
          )}

          {summary.repoCollisions.length > 0 && (
            <div className={css.pillWrap}>
              <button
                type="button"
                className={cx(css.pill, css.pillWarn)}
                aria-expanded={openMenu === 'collision'}
                onClick={() => toggleMenu('collision')}
              >
                <span>{t('attention.repoCollision', { count: summary.repoCollisions.length })}</span>
                <span className={css.caret} aria-hidden="true">▾</span>
              </button>
              {openMenu === 'collision' && (
                <div className={css.dropdown} role="menu">
                  {summary.repoCollisions.map((col) => (
                    <div key={col.repoPath} className={css.collisionCard}>
                      <div className={css.collisionDetail}>
                        {t('attention.repoCollisionDetail', {
                          name: col.projectName,
                          count: col.requirementIds.length,
                        })}
                      </div>
                      <div className={css.collisionPath} title={col.repoPath}>
                        {formatPathCompact(col.repoPath, 44)}
                      </div>
                      <div className={css.collisionReqList}>
                        {col.requirementIds.map((reqId) => {
                          const req = reqMap.get(reqId)
                          return (
                            <div key={reqId} className={css.collisionReqRow}>
                              <button
                                type="button"
                                className={css.collisionReqBtn}
                                onClick={() => {
                                  setOpenMenu(null)
                                  onOpenRequirement(reqId)
                                }}
                              >
                                {req?.title ?? reqId}
                              </button>
                              <button
                                type="button"
                                className={cx(base.btn, base.btnSm)}
                                disabled={!gitWorktreeAvailable}
                                title={gitWorktreeAvailable ? undefined : t('worktree.unavailableTip')}
                                onClick={() => {
                                  setOpenMenu(null)
                                  onQuickEnableWorktree(reqId)
                                }}
                              >
                                {t('attention.enableWorktreeQuick')}
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {summary.runningSessions.length > 0 && (
            <div className={css.pillWrap}>
              <button
                type="button"
                className={cx(css.pill, css.pillRunning)}
                aria-expanded={openMenu === 'running'}
                onClick={() => handleSessionClick('running', summary.runningSessions, false)}
              >
                <SessionStatusDot status="running" title={t('session.live.running')} />
                <span>{t('attention.running', { count: summary.runningSessions.length })}</span>
                <span className={css.caret} aria-hidden="true">▾</span>
              </button>
              {openMenu === 'running' && renderSessionDropdown(summary.runningSessions)}
            </div>
          )}

          {summary.unreadSessions.length > 0 && (
            <div className={css.pillWrap}>
              <button
                type="button"
                className={cx(css.pill, css.pillUnread)}
                aria-expanded={openMenu === 'unread'}
                title={
                  summary.unreadSessions.length === 1 && summary.unreadSessions[0] !== undefined
                    ? `${summary.unreadSessions[0].title} — ${t('attention.jumpToSession')}`
                    : t('attention.unread', { count: summary.unreadSessions.length })
                }
                onClick={() => handleSessionClick('unread', summary.unreadSessions, true)}
              >
                <SessionStatusDot status="unread" title={t('session.live.unread')} />
                <span>{t('attention.unread', { count: summary.unreadSessions.length })}</span>
                {summary.unreadSessions.length > 1 && <span className={css.caret} aria-hidden="true">▾</span>}
              </button>
              {openMenu === 'unread' && renderSessionDropdown(summary.unreadSessions)}
            </div>
          )}
        </>
      )}
    </div>
  )
}
