import { useMemo, useState } from 'react'
import { detectBatchWriteScopeCollisions } from '../../../shared/dag.ts'
import type { Requirement, WorkTaskView } from '../../../shared/types.ts'
import type { TranslateFn } from '../../locales.ts'
import { resolveSessionDisplayTitle } from '../../session-display.ts'
import type { HubClientStore, HubClientStoreState } from '../../store/hub-store.ts'
import css from '../../styles/cockpit.module.css'
import base from '../../styles/tokens-base.module.css'
import type { HubNotifyFn } from '../../view-contracts.ts'
import { TaskCard } from './TaskCard.tsx'

export interface TaskSectionProps {
  store: HubClientStore
  state: HubClientStoreState
  requirement: Requirement
  tasks: readonly WorkTaskView[]
  t: TranslateFn
  onOpenSession: (sessionId: string) => void
  onOpenTaskEdit: (task?: WorkTaskView) => void
  onOpenFanOut: (tasks: WorkTaskView[]) => void
  onNotify: HubNotifyFn
}

type GroupMode = 'status' | 'project'

function taskSortWeight(task: WorkTaskView): number {
  if (task.ready) return 0
  if (task.status === 'in_progress') return 1
  if (task.status === 'pending') return 2
  if (task.status === 'done') return 3
  return 4
}

/**
 * Task list section inside RequirementCockpit (U-3):
 * - Ready tasks always sort to the top with a "Select all ready" toggle.
 * - Live pairwise write-scope overlap detection across selected batch tasks, displayed directly on cards.
 */
export function TaskSection({
  store,
  state,
  requirement,
  tasks,
  t,
  onOpenSession,
  onOpenTaskEdit,
  onOpenFanOut,
  onNotify,
}: TaskSectionProps) {
  const [groupMode, setGroupMode] = useState<GroupMode>('status')
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())

  const promptDispatchAvailable = state.snapshot?.capabilities.promptDispatchAvailable === true
  const sessionRuntime = state.snapshot?.sessionRuntime ?? {}

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of requirement.projects) {
      map.set(p.projectId, p.nameSnapshot)
    }
    return map
  }, [requirement.projects])

  const readyTasks = useMemo(() => tasks.filter(task => task.ready), [tasks])

  const selectedReadyTasks = useMemo(
    () => readyTasks.filter(task => selectedIds.has(task.id)),
    [readyTasks, selectedIds],
  )

  const batchOverlapByTaskId = useMemo(() => {
    const map = new Map<string, string[]>()
    if (selectedReadyTasks.length < 2) return map
    const collisions = detectBatchWriteScopeCollisions(selectedReadyTasks)
    for (const col of collisions) {
      const scope = col.scopeA.length >= col.scopeB.length ? col.scopeA : col.scopeB
      const listA = map.get(col.taskAId) ?? []
      if (!listA.includes(scope)) listA.push(scope)
      map.set(col.taskAId, listA)

      const listB = map.get(col.taskBId) ?? []
      if (!listB.includes(scope)) listB.push(scope)
      map.set(col.taskBId, listB)
    }
    return map
  }, [selectedReadyTasks])

  const sortedTasks = useMemo(
    () => tasks.slice().sort((a, b) => taskSortWeight(a) - taskSortWeight(b) || a.id.localeCompare(b.id)),
    [tasks],
  )

  const grouped = useMemo(() => {
    if (groupMode === 'status') {
      const buckets: Array<{ key: string; label: string; items: WorkTaskView[] }> = [
        { key: 'ready', label: t('task.readyBadge'), items: [] },
        { key: 'in_progress', label: t('task.status.in_progress'), items: [] },
        { key: 'waiting', label: t('task.status.pending'), items: [] },
        { key: 'done', label: t('task.status.done'), items: [] },
        { key: 'canceled', label: t('task.status.canceled'), items: [] },
      ]
      for (const task of sortedTasks) {
        if (task.ready) buckets[0]!.items.push(task)
        else if (task.status === 'in_progress') buckets[1]!.items.push(task)
        else if (task.status === 'pending') buckets[2]!.items.push(task)
        else if (task.status === 'done') buckets[3]!.items.push(task)
        else buckets[4]!.items.push(task)
      }
      return buckets.filter(b => b.items.length > 0)
    }

    const byProject = new Map<string, WorkTaskView[]>()
    for (const task of sortedTasks) {
      const key = task.projectId ?? '__shared__'
      const list = byProject.get(key) ?? []
      list.push(task)
      byProject.set(key, list)
    }
    return [...byProject.entries()].map(([key, items]) => ({
      key,
      label: key === '__shared__' ? t('task.noProject') : (projectNameById.get(key) ?? key),
      items,
    }))
  }, [groupMode, sortedTasks, projectNameById, t])

  const allReadySelected = readyTasks.length > 0 && selectedReadyTasks.length === readyTasks.length

  return (
    <section className={css.section}>
      <div className={css.sectionHeader}>
        <div className={css.inlineGroup}>
          <h3 className={css.sectionTitle}>
            {t('task.sectionTitle')}
            <span className={base.badge}>{tasks.length}</span>
          </h3>

          <div className={css.segmented}>
            <button
              type="button"
              className={`${css.segBtn} ${groupMode === 'status' ? css.segBtnActive : ''}`}
              onClick={() => setGroupMode('status')}
            >
              {t('task.groupByStatus')}
            </button>
            <button
              type="button"
              className={`${css.segBtn} ${groupMode === 'project' ? css.segBtnActive : ''}`}
              onClick={() => setGroupMode('project')}
            >
              {t('task.groupByProject')}
            </button>
          </div>
        </div>

        <div className={css.inlineGroup}>
          {readyTasks.length > 0 && (
            <button
              type="button"
              className={`${base.btn} ${base.btnSm}`}
              onClick={() => {
                if (allReadySelected) {
                  setSelectedIds(new Set())
                } else {
                  setSelectedIds(new Set(readyTasks.map(task => task.id)))
                }
              }}
            >
              {allReadySelected ? t('task.clearSelection') : t('task.selectAllReady')}
            </button>
          )}
          {selectedReadyTasks.length > 0 && (
            <button
              type="button"
              className={`${base.btn} ${base.btnPrimary} ${base.btnSm}`}
              onClick={() => onOpenFanOut(selectedReadyTasks)}
            >
              {t('task.fanOutButton', { count: selectedReadyTasks.length })}
            </button>
          )}
          <button
            type="button"
            className={`${base.btn} ${base.btnSm}`}
            onClick={() => onOpenTaskEdit()}
          >
            + {t('task.new')}
          </button>
        </div>
      </div>

      {tasks.length === 0 ? (
        <div className={base.emptyState}>
          <p className={base.emptyDesc}>{t('task.empty')}</p>
        </div>
      ) : (
        grouped.map(group => (
          <div key={group.key} className={css.taskGroup}>
            <div className={css.taskGroupHeader}>
              <span>{group.label}</span>
              <span className={base.badge}>{group.items.length}</span>
            </div>
            {group.items.map((task) => {
              const ownerId = task.ownerSessionId
              const ownerStatus = ownerId !== undefined ? store.getSessionLiveStatus(ownerId) : undefined
              const ownerTitle = ownerId !== undefined
                ? resolveSessionDisplayTitle(ownerId, {
                    record: state.snapshot?.sessions[ownerId],
                    runtime: sessionRuntime[ownerId],
                    tasks,
                    projects: requirement.projects,
                    t,
                  })
                : undefined
              return (
                <TaskCard
                  key={task.id}
                  requirement={requirement}
                  task={task}
                  projectName={task.projectId !== undefined ? (projectNameById.get(task.projectId) ?? task.projectId) : undefined}
                  ownerSessionStatus={ownerStatus}
                  ownerSessionTitle={ownerTitle}
                  selectedForBatch={selectedIds.has(task.id)}
                  batchOverlapScopes={batchOverlapByTaskId.get(task.id) ?? []}
                  promptDispatchAvailable={promptDispatchAvailable}
                  t={t}
                  onToggleBatchSelect={(checked) => {
                    setSelectedIds((prev) => {
                      const next = new Set(prev)
                      if (checked) next.add(task.id)
                      else next.delete(task.id)
                      return next
                    })
                  }}
                  onOpenSession={onOpenSession}
                  onOpenTaskEdit={onOpenTaskEdit}
                  onNotify={onNotify}
                />
              )
            })}
          </div>
        ))
      )}
    </section>
  )
}
