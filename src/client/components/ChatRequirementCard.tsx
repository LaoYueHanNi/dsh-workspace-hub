import { useEffect, useMemo, useRef, useState } from 'react'
import { filterVisibleSessions } from '../../shared/session-tree.ts'
import type {
  ArtifactEntry,
  ManagedSessionRecord,
  ManagedSessionRole,
  RequirementStatus,
  WorkTaskView,
} from '../../shared/types.ts'
import { hubApi } from '../api.ts'
import { formatHubError } from '../format-feedback.ts'
import { useHubT, type ExternalTranslateFn, type LocaleKey } from '../locales.ts'
import { resolveSessionDisplayTitle } from '../session-display.ts'
import { useHubStore, type HubClientStore } from '../store/hub-store.ts'
import css from '../styles/chat-card.module.css'
import tokens from '../styles/tokens-base.module.css'
import { Checkbox } from './Checkbox.tsx'
import { SessionStatusDot } from './SessionStatusDot.tsx'

export interface ChatRequirementCardProps {
  sessionId?: string | undefined
  presentation?: 'docked' | 'overlay' | undefined
  dismissOverlay?: (() => void) | undefined
  store: HubClientStore
  t?: ExternalTranslateFn | undefined
  openSession: (sessionId: string) => void
  openWorkbenchRequirement: (panelId: string, requirementId: string) => void
  openFileInSessionSidebar: (sessionId: string, absolutePath: string) => void
}

const MAX_ARTIFACT_SHORTCUTS = 6

const ROLE_ORDER: Readonly<Record<ManagedSessionRole, number>> = {
  discussion: 0,
  coordinator: 1,
  'project-focus': 2,
  derived: 3,
}

function getStatusBadgeClass(status: RequirementStatus): string {
  switch (status) {
    case 'in_progress':
      return tokens.badgeBrand!
    case 'in_review':
      return tokens.badgeWarn!
    case 'completed':
      return tokens.badgeSuccess!
    case 'canceled':
      return tokens.badgeMuted!
    case 'triage':
    case 'shaping':
      return tokens.badge!
  }
}

function flattenArtifactFiles(entries: readonly ArtifactEntry[], limit: number): ArtifactEntry[] {
  const result: ArtifactEntry[] = []
  const visit = (list: readonly ArtifactEntry[]): void => {
    for (const entry of list) {
      if (result.length >= limit) return
      if (entry.isDirectory) {
        if (entry.children !== undefined && entry.children.length > 0) {
          visit(entry.children)
        }
      } else {
        result.push(entry)
      }
    }
  }
  visit(entries)
  return result
}

/**
 * Compact requirement context card rendered inside DSH's Chat Session Panel
 * (`conversation.session.panel.section`). Returns `null` when the active session
 * does not belong to any Workspace Hub requirement so DSH hides the section automatically.
 */
export function ChatRequirementCard({
  sessionId,
  dismissOverlay,
  store,
  t: externalT,
  openSession,
  openWorkbenchRequirement,
  openFileInSessionSidebar,
}: ChatRequirementCardProps) {
  const state = useHubStore(store)
  const tr = useHubT(externalT)

  const snapshot = state.snapshot
  const record = sessionId !== undefined && snapshot !== null
    ? snapshot.sessions[sessionId]
    : undefined
  const requirementId = record?.requirementId
  const requirement = requirementId !== undefined && snapshot !== null
    ? snapshot.requirements.find(req => req.id === requirementId)
    : undefined
  const panel = requirement !== undefined && snapshot !== null
    ? snapshot.panels.find(item => item.id === requirement.panelId)
    : undefined

  const taskId = record?.taskId
  const reqTasks = requirement !== undefined ? state.tasksByRequirement[requirement.id] : undefined

  const [artifacts, setArtifacts] = useState<ArtifactEntry[]>([])
  const [updatingCriterionKey, setUpdatingCriterionKey] = useState<string | null>(null)
  const [taskError, setTaskError] = useState<string | null>(null)
  const requestedTasksRef = useRef<Set<string>>(new Set())

  // Ensure tasks are loaded when the active session is linked to a task.
  useEffect(() => {
    if (requirement === undefined || taskId === undefined) return
    if (reqTasks !== undefined) return
    if (requestedTasksRef.current.has(requirement.id)) return
    requestedTasksRef.current.add(requirement.id)
    void store.loadRequirementTasks(requirement.id).catch(() => {
      requestedTasksRef.current.delete(requirement.id)
    })
  }, [requirement, taskId, reqTasks, store])

  // Load up to 6 non-directory shared artifacts on demand for the bound requirement.
  useEffect(() => {
    if (requirement === undefined) {
      setArtifacts([])
      return
    }
    let canceled = false
    void hubApi.listArtifacts(requirement.id)
      .then((res) => {
        if (canceled) return
        setArtifacts(flattenArtifactFiles(res.artifacts, MAX_ARTIFACT_SHORTCUTS))
      })
      .catch(() => {
        if (!canceled) setArtifacts([])
      })
    return () => {
      canceled = true
    }
  }, [requirement?.id])

  const currentTask: WorkTaskView | undefined = useMemo(() => {
    if (taskId === undefined || reqTasks === undefined) return undefined
    return reqTasks.find(item => item.id === taskId)
  }, [taskId, reqTasks])

  const siblingSessions: ManagedSessionRecord[] = useMemo(() => {
    if (requirement === undefined || sessionId === undefined || snapshot === null) return []
    const candidates = Object.values(snapshot.sessions).filter(
      item => item.requirementId === requirement.id && item.sessionId !== sessionId,
    )
    const visible = filterVisibleSessions(candidates, snapshot.sessionRuntime)
    return visible
      .filter(item => snapshot.sessionRuntime[item.sessionId]?.archived !== true)
      .sort((a, b) => {
        const roleDiff = ROLE_ORDER[a.role] - ROLE_ORDER[b.role]
        if (roleDiff !== 0) return roleDiff
        return a.boundAt - b.boundAt
      })
  }, [requirement, sessionId, snapshot])

  if (sessionId === undefined || record === undefined || requirement === undefined || snapshot === null) {
    return null
  }

  const handleOpenCockpit = (): void => {
    dismissOverlay?.()
    openWorkbenchRequirement(requirement.panelId, requirement.id)
  }

  const handleOpenSibling = (targetSessionId: string): void => {
    dismissOverlay?.()
    openSession(targetSessionId)
  }

  const handleOpenArtifact = (absolutePath: string): void => {
    dismissOverlay?.()
    openFileInSessionSidebar(sessionId, absolutePath)
  }

  const handleToggleCriterion = async (task: WorkTaskView, index: number, checked: boolean): Promise<void> => {
    const key = `${task.id}:${index}`
    setUpdatingCriterionKey(key)
    setTaskError(null)
    const nextCriteria = task.acceptanceCriteria.map((criterion, idx) =>
      idx === index ? { ...criterion, done: checked } : criterion,
    )
    try {
      await hubApi.upsertTasks({
        requirementId: requirement.id,
        items: [
          {
            id: task.id,
            expectedRevision: task.revision,
            acceptanceCriteria: nextCriteria,
          },
        ],
      })
    } catch (err) {
      const formatted = formatHubError(err, tr)
      setTaskError(formatted.message)
      if (formatted.code === 'task-revision-conflict') {
        void store.loadRequirementTasks(requirement.id)
      }
    } finally {
      setUpdatingCriterionKey(null)
    }
  }

  const reqStatusKey = `req.status.${requirement.status}` as LocaleKey
  const doneCriteriaCount = currentTask
    ? currentTask.acceptanceCriteria.filter(item => item.done).length
    : 0
  const totalCriteriaCount = currentTask?.acceptanceCriteria.length ?? 0

  return (
    <div className={css.root}>
      <div className={css.header}>
        <div className={css.metaRow}>
          <span className={css.panelName} title={panel?.name}>
            {panel?.name ?? requirement.panelId}
          </span>
          <span className={`${tokens.badge} ${getStatusBadgeClass(requirement.status)}`}>
            {tr(reqStatusKey)}
          </span>
        </div>
        <h4 className={css.reqTitle}>{requirement.title}</h4>
        <button
          type="button"
          className={`${tokens.btn} ${tokens.btnSm} ${css.cockpitBtn}`}
          onClick={handleOpenCockpit}
        >
          {tr('chatPanel.openCockpit')}
        </button>
      </div>

      {currentTask !== undefined && (
        <div className={css.section}>
          <div className={css.sectionHeader}>
            <span className={css.sectionTitle}>{tr('chatPanel.currentTask')}</span>
            {totalCriteriaCount > 0 && (
              <span className={tokens.badge}>
                {tr('chatPanel.acceptanceProgress', {
                  done: doneCriteriaCount,
                  total: totalCriteriaCount,
                })}
              </span>
            )}
          </div>
          <div className={css.taskBox}>
            <div className={css.taskHead}>
              <span className={css.taskId}>{currentTask.id}</span>
              <span className={css.taskTitle}>{currentTask.title}</span>
            </div>
            {totalCriteriaCount > 0 && (
              <div className={css.criteriaList}>
                {currentTask.acceptanceCriteria.map((criterion, idx) => {
                  const rowKey = `${currentTask.id}:${idx}`
                  const busy = updatingCriterionKey !== null
                  return (
                    <label key={rowKey} className={css.criterionRow}>
                      <Checkbox
                        checked={criterion.done}
                        disabled={busy}
                        ariaLabel={criterion.text}
                        onChange={(checked) => {
                          void handleToggleCriterion(currentTask, idx, checked)
                        }}
                      />
                      <span
                        className={`${css.criterionText} ${criterion.done ? css.criterionDone : ''}`}
                      >
                        {criterion.text}
                      </span>
                    </label>
                  )
                })}
              </div>
            )}
            {taskError !== null && (
              <div className={css.inlineError} role="alert">
                {taskError}
              </div>
            )}
          </div>
        </div>
      )}

      <div className={css.section}>
        <div className={css.sectionHeader}>
          <span className={css.sectionTitle}>{tr('chatPanel.siblingSessions')}</span>
          {siblingSessions.length > 0 && (
            <span className={tokens.badge}>{siblingSessions.length}</span>
          )}
        </div>
        {siblingSessions.length === 0 ? (
          <div className={css.mutedHint}>{tr('chatPanel.noSiblings')}</div>
        ) : (
          <div className={css.itemList}>
            {siblingSessions.map((sib) => {
              const runtime = snapshot.sessionRuntime[sib.sessionId]
              const liveStatus = store.getSessionLiveStatus(sib.sessionId)
              const roleKey = `session.role.${sib.role}` as LocaleKey
              const liveKey = `session.live.${liveStatus}` as LocaleKey
              const title = resolveSessionDisplayTitle(sib.sessionId, {
                record: sib,
                runtime,
                tasks: reqTasks,
                projects: requirement.projects,
                t: tr,
              })
              return (
                <button
                  key={sib.sessionId}
                  type="button"
                  className={css.siblingBtn}
                  title={title}
                  onClick={() => handleOpenSibling(sib.sessionId)}
                >
                  <SessionStatusDot status={liveStatus} size="sm" title={tr(liveKey)} />
                  <span className={css.siblingTitle}>{title}</span>
                  <span className={tokens.badge}>{tr(roleKey)}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {artifacts.length > 0 && (
        <div className={css.section}>
          <div className={css.sectionHeader}>
            <span className={css.sectionTitle}>{tr('chatPanel.artifacts')}</span>
            <span className={tokens.badge}>{artifacts.length}</span>
          </div>
          <div className={css.itemList}>
            {artifacts.map(entry => (
              <button
                key={entry.relativePath}
                type="button"
                className={css.artifactBtn}
                title={entry.relativePath}
                onClick={() => handleOpenArtifact(entry.absolutePath)}
              >
                <span className={css.artifactPath}>{entry.relativePath}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
