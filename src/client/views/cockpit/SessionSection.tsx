import { useMemo, useState } from 'react'
import {
  buildSessionTree,
  normalizeManagedSessionRole,
  partitionRequirementSessionRoots,
  type SessionTreeNode,
} from '../../../shared/session-tree.ts'
import type {
  ManagedSessionRecord,
  Requirement,
  WorkTaskView,
} from '../../../shared/types.ts'
import { hubApi } from '../../api.ts'
import { SessionStatusDot } from '../../components/SessionStatusDot.tsx'
import { formatHubError } from '../../format-feedback.ts'
import type { LocaleKey, TranslateFn } from '../../locales.ts'
import { resolveSessionDisplayTitle } from '../../session-display.ts'
import type { HubClientStore, HubClientStoreState } from '../../store/hub-store.ts'
import css from '../../styles/cockpit.module.css'
import base from '../../styles/tokens-base.module.css'
import type { HubNotifyFn } from '../../view-contracts.ts'

export interface SessionSectionProps {
  store: HubClientStore
  state: HubClientStoreState
  requirement: Requirement
  tasks: readonly WorkTaskView[]
  t: TranslateFn
  onOpenSession: (sessionId: string) => void
  onOpenBindSession: () => void
  onNotify: HubNotifyFn
}

/**
 * Requirement sessions tab: coordinator sessions + other linked sessions tree.
 */
export function SessionSection({
  store,
  state,
  requirement,
  tasks,
  t,
  onOpenSession,
  onOpenBindSession,
  onNotify,
}: SessionSectionProps) {
  const [busy, setBusy] = useState(false)
  const snapshot = state.snapshot

  const { coordinators, subTree } = useMemo(() => {
    if (snapshot === null) {
      return { coordinators: [] as SessionTreeNode[], subTree: [] as SessionTreeNode[] }
    }
    const reqSessions = Object.values(snapshot.sessions).filter(
      s => s.scope === 'requirement' && s.requirementId === requirement.id,
    )
    const roots = buildSessionTree(reqSessions, {
      runtimeMap: snapshot.sessionRuntime,
      includeBlank: false,
    })
    const { coordinators: coords, others } = partitionRequirementSessionRoots(roots)
    return { coordinators: coords, subTree: others }
  }, [snapshot, requirement.id])

  const handleCreateCoordinator = async (): Promise<void> => {
    setBusy(true)
    try {
      const created = await hubApi.createRequirementSession({ requirementId: requirement.id })
      onOpenSession(created.sessionId)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleUpdateTag = async (
    record: ManagedSessionRecord,
    patch: { projectId?: string | null; taskId?: string | null },
  ): Promise<void> => {
    try {
      await hubApi.bindSession({
        action: 'bind',
        requirementId: requirement.id,
        sessionId: record.sessionId,
        ...patch,
      })
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    }
  }

  const handleUnbind = async (sessionId: string): Promise<void> => {
    try {
      await hubApi.bindSession({
        action: 'unbind',
        sessionId,
      })
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    }
  }

  const renderNode = (node: SessionTreeNode, depth = 0) => {
    const rec = node.record
    const liveStatus = store.getSessionLiveStatus(rec.sessionId)
    const title = resolveSessionDisplayTitle(rec.sessionId, {
      record: rec,
      runtime: node.runtime,
      tasks,
      projects: requirement.projects,
      t,
    })
    const archived = node.runtime?.archived === true
    const roleKey = `session.role.${normalizeManagedSessionRole(rec)}` as LocaleKey
    const liveKey = `session.live.${liveStatus}` as LocaleKey

    return (
      <div key={rec.sessionId} style={{ marginLeft: depth > 0 ? Math.min(depth, 4) * 16 : 0 }}>
        <div className={css.sessionRow}>
          <button
            type="button"
            className={css.sessionMain}
            title={title}
            onClick={() => onOpenSession(rec.sessionId)}
          >
            <SessionStatusDot status={liveStatus} size="sm" title={t(liveKey)} />
            <span className={css.sessionTitle}>{title}</span>
            <span className={base.badge}>{t(roleKey)}</span>
            {archived && (
              <span className={`${base.badge} ${base.badgeMuted}`}>{t('session.stateArchived')}</span>
            )}
          </button>

          <div className={css.sessionControls}>
            <span className={css.miniSelectWrap}>
              <select
                className={css.miniSelect}
                aria-label={t('session.changeProject')}
                title={
                  requirement.projects.find(p => p.projectId === rec.projectId)?.nameSnapshot
                  ?? t('session.noProjectTag')
                }
                value={rec.projectId ?? ''}
                onChange={(e) => {
                  const val = e.target.value
                  void handleUpdateTag(rec, { projectId: val === '' ? null : val })
                }}
              >
                <option value="">{t('session.noProjectTag')}</option>
                {requirement.projects.map(p => (
                  <option key={p.projectId} value={p.projectId}>{p.nameSnapshot}</option>
                ))}
              </select>
            </span>

            <span className={css.miniSelectWrap}>
              <select
                className={css.miniSelect}
                aria-label={t('session.changeTask')}
                title={(() => {
                  const matched = tasks.find(task => task.id === rec.taskId)
                  return matched !== undefined ? `${matched.id} ${matched.title}` : t('session.noTaskTag')
                })()}
                value={rec.taskId ?? ''}
                onChange={(e) => {
                  const val = e.target.value
                  void handleUpdateTag(rec, { taskId: val === '' ? null : val })
                }}
              >
                <option value="">{t('session.noTaskTag')}</option>
                {tasks.map(task => (
                  <option key={task.id} value={task.id}>{task.id} {task.title}</option>
                ))}
              </select>
            </span>

            <button
              type="button"
              className={`${base.btn} ${base.btnSm} ${base.btnGhost}`}
              onClick={() => void handleUnbind(rec.sessionId)}
            >
              {t('session.unbind')}
            </button>
          </div>
        </div>
        {node.children.map(child => renderNode(child, depth + 1))}
      </div>
    )
  }

  return (
    <section className={css.section}>
      <div className={css.sectionHeader}>
        <h3 className={css.sectionTitle}>{t('req.tab.sessions')}</h3>
        <div className={css.inlineGroup}>
          <button
            type="button"
            className={`${base.btn} ${base.btnSm} ${base.btnPrimary}`}
            disabled={busy}
            onClick={() => void handleCreateCoordinator()}
          >
            + {t('session.newCoordinator')}
          </button>
          <button
            type="button"
            className={`${base.btn} ${base.btnSm}`}
            onClick={onOpenBindSession}
          >
            {t('session.bind')}
          </button>
        </div>
      </div>

      <div className={css.sessionColumns}>
        <div className={css.sessionPanel}>
          <h4 className={css.sectionTitle}>
            {t('session.coordinatorSectionTitle')}
            <span className={base.badge}>
              {coordinators.filter(n => n.runtime?.archived !== true).length}
              {coordinators.some(n => n.runtime?.archived === true) ? `/${coordinators.length}` : ''}
            </span>
          </h4>
          {coordinators.length === 0 ? (
            <span className={css.hintText}>{t('session.coordinatorEmpty')}</span>
          ) : (
            <div className={css.sessionList}>
              {coordinators.map(node => renderNode(node, 0))}
            </div>
          )}
        </div>

        <div className={css.sessionPanel}>
          <h4 className={css.sectionTitle}>
            {t('session.sectionTitle')}
            <span className={base.badge}>
              {subTree.filter(n => n.runtime?.archived !== true).length}
              {subTree.some(n => n.runtime?.archived === true) ? `/${subTree.length}` : ''}
            </span>
          </h4>
          {subTree.length === 0 ? (
            <span className={css.hintText}>{t('session.empty')}</span>
          ) : (
            <div className={css.sessionList}>
              {subTree.map(node => renderNode(node, 0))}
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
