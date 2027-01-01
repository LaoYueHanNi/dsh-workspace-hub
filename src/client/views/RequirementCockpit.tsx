import { useCallback, useMemo } from 'react'
import { filterVisibleSessions } from '../../shared/session-tree.ts'
import { hubApi } from '../api.ts'
import { formatHubError } from '../format-feedback.ts'
import css from '../styles/cockpit.module.css'
import type { RequirementCockpitProps } from '../view-contracts.ts'
import { PlanDiagramView } from './PlanDiagramView.tsx'
import { ArtifactSection } from './cockpit/ArtifactSection.tsx'
import { CockpitHeader } from './cockpit/CockpitHeader.tsx'
import { DeliverySection } from './cockpit/DeliverySection.tsx'
import { SessionSection } from './cockpit/SessionSection.tsx'
import { TaskSection } from './cockpit/TaskSection.tsx'

/**
 * Modular Requirement detail view (U-1, U-2, U-3, U-4):
 * lightweight 2-row header + sub-tabs (Tasks | Dependencies | Repositories | Sessions | Files).
 */
export function RequirementCockpit({
  store,
  state,
  panel,
  requirement,
  activeTab,
  onSelectTab,
  t,
  onBackToKanban,
  onOpenSession,
  onOpenFileInSessionSidebar,
  onStayOnWorkbenchBriefly,
  onOpenTaskEdit,
  onOpenFanOut,
  onOpenBindSession,
  onOpenWorktreeModal,
  onNotify,
}: RequirementCockpitProps) {
  const snapshot = state.snapshot
  const tasks = state.tasksByRequirement[requirement.id] ?? []
  const taskSummary = snapshot?.taskSummaries[requirement.id]
  const health = state.healthByRequirement[requirement.id]
  const delivery = state.deliveryByRequirement[requirement.id]
  const gitWorktreeAvailable = snapshot?.capabilities.gitWorktreeAvailable === true

  const collisions = useMemo(
    () => (snapshot?.repoCollisions ?? []).filter(col => col.requirementIds.includes(requirement.id)),
    [snapshot?.repoCollisions, requirement.id],
  )

  const visibleSessions = useMemo(() => {
    if (snapshot === null) return []
    const reqSessions = Object.values(snapshot.sessions).filter(
      s => s.scope === 'requirement' && s.requirementId === requirement.id,
    )
    return filterVisibleSessions(reqSessions, snapshot.sessionRuntime)
  }, [snapshot, requirement.id])

  const activeSessions = useMemo(
    () => visibleSessions.filter(s => snapshot?.sessionRuntime[s.sessionId]?.archived !== true),
    [visibleSessions, snapshot],
  )

  const runningSessionCount = useMemo(
    () => activeSessions.filter(s => store.getSessionLiveStatus(s.sessionId) === 'running').length,
    [activeSessions, store, state.dshStatuses, state.dshStatusBound],
  )

  const anchorSessionId = activeSessions[0]?.sessionId ?? visibleSessions[0]?.sessionId

  const handleInspectHealth = useCallback(async (): Promise<void> => {
    try {
      await store.inspectRequirementHealth(requirement.id)
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    }
  }, [store, requirement.id, onNotify, t])

  const handleArchiveAll = useCallback(async (stopActivity: boolean): Promise<void> => {
    onStayOnWorkbenchBriefly(1500)
    try {
      const res = await hubApi.archiveRequirementSessions(requirement.id, stopActivity)
      const baseMsg = t('session.archiveResult', { archived: res.archivedIds.length })
      const skippedMsg = res.skippedActive.length > 0
        ? t('session.archiveSkipped', { skipped: res.skippedActive.length })
        : ''

      const batchId = res.batch?.id
      onNotify('info', `${baseMsg}${skippedMsg}`, {
        durationMs: batchId !== undefined ? 10_000 : 4500,
        ...(batchId !== undefined
          ? {
              action: {
                label: t('session.undoAction'),
                onClick: () => {
                  void hubApi
                    .unarchiveRequirementSessions(requirement.id, batchId)
                    .then((restored) => {
                      onNotify('info', t('session.undoResult', { count: restored.restoredIds.length }))
                    })
                    .catch((undoErr: unknown) => {
                      const formatted = formatHubError(undoErr, t)
                      onNotify(
                        'error',
                        formatted.message,
                        formatted.detail !== undefined ? { detail: formatted.detail } : undefined,
                      )
                    })
                },
              },
            }
          : {}),
      })
    } catch (err) {
      const formatted = formatHubError(err, t)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    }
  }, [requirement.id, onStayOnWorkbenchBriefly, onNotify, t])

  return (
    <div className={css.cockpitRoot}>
      <CockpitHeader
        panel={panel}
        requirement={requirement}
        tasks={tasks}
        taskSummary={taskSummary}
        health={health}
        collisions={collisions}
        activeSessionCount={activeSessions.length}
        runningSessionCount={runningSessionCount}
        gitWorktreeAvailable={gitWorktreeAvailable}
        activeTab={activeTab}
        onSelectTab={onSelectTab}
        t={t}
        onBackToKanban={onBackToKanban}
        onOpenTaskEdit={() => onOpenTaskEdit()}
        onOpenFanOut={onOpenFanOut}
        onOpenWorktreeModal={onOpenWorktreeModal}
        onInspectHealth={handleInspectHealth}
        onArchiveAll={handleArchiveAll}
        onNotify={onNotify}
      />

      {activeTab === 'plan' ? (
        <div className={css.tabPaneFull}>
          <PlanDiagramView
            store={store}
            state={state}
            requirement={requirement}
            t={t}
            onOpenSession={onOpenSession}
            onOpenTaskEdit={onOpenTaskEdit}
            onNotify={onNotify}
          />
        </div>
      ) : (
        <div className={css.bodyScroll}>
          {activeTab === 'tasks' && (
            <TaskSection
              store={store}
              state={state}
              requirement={requirement}
              tasks={tasks}
              t={t}
              onOpenSession={onOpenSession}
              onOpenTaskEdit={onOpenTaskEdit}
              onOpenFanOut={onOpenFanOut}
              onNotify={onNotify}
            />
          )}

          {activeTab === 'delivery' && (
            <DeliverySection
              requirement={requirement}
              delivery={delivery}
              health={health}
              t={t}
              onRefreshDelivery={async () => {
                await store.inspectRequirementDelivery(requirement.id)
              }}
              onOpenSession={onOpenSession}
              onOpenFileInSessionSidebar={onOpenFileInSessionSidebar}
              onNotify={onNotify}
            />
          )}

          {activeTab === 'sessions' && (
            <SessionSection
              store={store}
              state={state}
              requirement={requirement}
              tasks={tasks}
              t={t}
              onOpenSession={onOpenSession}
              onOpenBindSession={onOpenBindSession}
              onNotify={onNotify}
            />
          )}

          {activeTab === 'artifacts' && (
            <ArtifactSection
              requirement={requirement}
              anchorSessionId={anchorSessionId}
              t={t}
              onOpenFileInSessionSidebar={onOpenFileInSessionSidebar}
              onNotify={onNotify}
            />
          )}
        </div>
      )}
    </div>
  )
}
