import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { filterVisibleSessions } from '../shared/session-tree.ts'
import type {
  ManagedSessionRecord,
  ProductPanel,
  Requirement,
  RequirementStatus,
  WorkTaskView,
} from '../shared/types.ts'
import { hubApi, HubRpcError } from './api.ts'
import { AttentionBar } from './components/AttentionBar.tsx'
import { SessionStatusDot } from './components/SessionStatusDot.tsx'
import { useHubT, type ExternalTranslateFn, type LocaleKey } from './locales.ts'
import { BindSessionModal } from './modals/BindSessionModal.tsx'
import { CreateRequirementModal } from './modals/CreateRequirementModal.tsx'
import { FanOutModal } from './modals/FanOutModal.tsx'
import { PanelSettingsModal } from './modals/PanelSettingsModal.tsx'
import { TaskEditModal } from './modals/TaskEditModal.tsx'
import { WorktreeModal } from './modals/WorktreeModal.tsx'
import {
  useHubStore,
  type HubActiveView,
  type HubClientStore,
} from './store/hub-store.ts'
import tokens from './styles/tokens-base.module.css'
import css from './styles/workbench.module.css'
import type { HubNoticeKind } from './view-contracts.ts'
import { KanbanBoardView } from './views/KanbanBoardView.tsx'
import { PlanDiagramView } from './views/PlanDiagramView.tsx'
import { RequirementCockpit } from './views/RequirementCockpit.tsx'
import { TopologyView } from './views/TopologyView.tsx'

export interface WorkbenchShellProps {
  store: HubClientStore
  t?: ExternalTranslateFn | undefined
  openSession: (sessionId: string) => void
  openFileInSessionSidebar: (sessionId: string, absolutePath: string) => void
  pickDirectory: () => Promise<string | null>
  stayOnWorkbenchBriefly: (durationMs?: number) => void
}

interface HubNotice {
  id: number
  kind: HubNoticeKind
  message: string
}

type PanelModalState =
  | { mode: 'create' }
  | { mode: 'edit'; panel: ProductPanel }

interface TaskEditModalState {
  requirement: Requirement
  editingTask?: WorkTaskView
}

interface FanOutModalState {
  requirement: Requirement
  selectedTasks: WorkTaskView[]
}

interface WorktreeModalState {
  requirement: Requirement
  mode: 'enable' | 'clean'
}

const VIEW_TABS: readonly { id: HubActiveView; labelKey: LocaleKey }[] = [
  { id: 'kanban', labelKey: 'view.kanban' },
  { id: 'cockpit', labelKey: 'view.cockpit' },
  { id: 'topology', labelKey: 'view.topology' },
  { id: 'plan', labelKey: 'view.plan' },
]

function getStageDotClass(status: RequirementStatus): string {
  switch (status) {
    case 'triage':
      return css.stageTriage!
    case 'shaping':
      return css.stageShaping!
    case 'in_progress':
      return css.stageInProgress!
    case 'in_review':
      return css.stageInReview!
    case 'completed':
      return css.stageCompleted!
    case 'canceled':
      return css.stageCanceled!
  }
}

function getNoticeBannerClass(kind: HubNoticeKind): string {
  switch (kind) {
    case 'info':
      return tokens.bannerInfo!
    case 'warn':
      return tokens.bannerWarn!
    case 'error':
      return tokens.bannerError!
  }
}

function getConnectionDotClass(connectionState: 'connecting' | 'open' | 'reconnecting' | 'closed'): string {
  switch (connectionState) {
    case 'open':
      return css.connOpen!
    case 'connecting':
    case 'reconnecting':
      return css.connConnecting!
    case 'closed':
      return css.connClosed!
  }
}

/**
 * Top-level Workspace Hub V2 workbench shell:
 * top navigation bar (panel switcher, view tabs, AttentionBar, refresh),
 * collapsible panel sidebar (discussion sessions & requirement quick-jump),
 * active view canvas, toast/banner notifications, and unified modal orchestration.
 */
export function WorkbenchShell({
  store,
  t: externalT,
  openSession,
  openFileInSessionSidebar,
  pickDirectory,
  stayOnWorkbenchBriefly,
}: WorkbenchShellProps) {
  const state = useHubStore(store)
  const tr = useHubT(externalT)

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [notice, setNotice] = useState<HubNotice | null>(null)
  const [creatingDiscussion, setCreatingDiscussion] = useState(false)

  // Unified modal states
  const [panelModal, setPanelModal] = useState<PanelModalState | null>(null)
  const [createReqModalOpen, setCreateReqModalOpen] = useState(false)
  const [taskEditModal, setTaskEditModal] = useState<TaskEditModalState | null>(null)
  const [fanOutModal, setFanOutModal] = useState<FanOutModalState | null>(null)
  const [bindSessionModal, setBindSessionModal] = useState<Requirement | null>(null)
  const [worktreeModal, setWorktreeModal] = useState<WorktreeModalState | null>(null)

  const noticeSeqRef = useRef(0)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const onNotify = useCallback((kind: HubNoticeKind, message: string): void => {
    if (noticeTimerRef.current !== undefined) {
      clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = undefined
    }
    const id = ++noticeSeqRef.current
    setNotice({ id, kind, message })
    if (kind !== 'error') {
      const ttl = kind === 'warn' ? 6000 : 4500
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = undefined
        setNotice(prev => (prev?.id === id ? null : prev))
      }, ttl)
    }
  }, [])

  useEffect(() => () => {
    if (noticeTimerRef.current !== undefined) {
      clearTimeout(noticeTimerRef.current)
    }
  }, [])

  const snapshot = state.snapshot
  const panels = snapshot?.panels ?? []
  const activePanel: ProductPanel | null = useMemo(() => {
    if (panels.length === 0) return null
    if (state.selectedPanelId !== null) {
      const matched = panels.find(item => item.id === state.selectedPanelId)
      if (matched !== undefined) return matched
    }
    return panels[0] ?? null
  }, [panels, state.selectedPanelId])

  const panelRequirements: Requirement[] = useMemo(() => {
    if (snapshot === null || activePanel === null) return []
    return snapshot.requirements
      .filter(req => req.panelId === activePanel.id)
      .sort((a, b) => {
        const aCanceled = a.status === 'canceled' ? 1 : 0
        const bCanceled = b.status === 'canceled' ? 1 : 0
        if (aCanceled !== bCanceled) return aCanceled - bCanceled
        return b.updatedAt - a.updatedAt
      })
  }, [snapshot, activePanel])

  const activeRequirement: Requirement | null = useMemo(() => {
    if (snapshot === null || state.selectedRequirementId === null) return null
    const matched = snapshot.requirements.find(req => req.id === state.selectedRequirementId)
    if (matched === undefined) return null
    if (activePanel !== null && matched.panelId !== activePanel.id) return null
    return matched
  }, [snapshot, state.selectedRequirementId, activePanel])

  const discussionSessions: ManagedSessionRecord[] = useMemo(() => {
    if (snapshot === null || activePanel === null) return []
    const candidates = Object.values(snapshot.sessions).filter(
      item => item.scope === 'panel-discussion' && item.panelId === activePanel.id,
    )
    return filterVisibleSessions(candidates, snapshot.sessionRuntime)
      .filter(item => snapshot.sessionRuntime[item.sessionId]?.archived !== true)
      .sort((a, b) => b.boundAt - a.boundAt)
  }, [snapshot, activePanel])

  // Ensure tasks are loaded whenever a requirement is selected and not yet cached.
  const loadedTaskReqRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (activeRequirement === null) return
    if (state.tasksByRequirement[activeRequirement.id] !== undefined) return
    if (loadedTaskReqRef.current.has(activeRequirement.id)) return
    loadedTaskReqRef.current.add(activeRequirement.id)
    void store.loadRequirementTasks(activeRequirement.id).catch(() => {
      loadedTaskReqRef.current.delete(activeRequirement.id)
    })
  }, [activeRequirement, state.tasksByRequirement, store])

  const handleSelectRequirement = useCallback((requirementId: string): void => {
    store.selectRequirement(requirementId)
    store.setActiveView('cockpit')
  }, [store])

  const handleQuickEnableWorktree = useCallback((requirementId: string): void => {
    const req = snapshot?.requirements.find(item => item.id === requirementId)
    if (req === undefined) return
    store.selectRequirement(req.id)
    setWorktreeModal({ requirement: req, mode: 'enable' })
  }, [snapshot, store])

  const handleSwitchTab = useCallback((view: HubActiveView): void => {
    if ((view === 'cockpit' || view === 'plan') && activeRequirement === null && panelRequirements.length > 0) {
      const firstReq = panelRequirements[0]
      if (firstReq !== undefined) {
        store.selectRequirement(firstReq.id)
      }
    }
    store.setActiveView(view)
  }, [activeRequirement, panelRequirements, store])

  const handleCreateDiscussion = useCallback(async (): Promise<void> => {
    if (activePanel === null || creatingDiscussion) return
    setCreatingDiscussion(true)
    try {
      const result = await hubApi.createPanelDiscussionSession(activePanel.id)
      openSession(result.sessionId)
    } catch (err) {
      if (err instanceof HubRpcError) {
        onNotify('error', tr(`errors.${err.code}` as LocaleKey))
      } else {
        onNotify('error', err instanceof Error ? err.message : String(err))
      }
    } finally {
      setCreatingDiscussion(false)
    }
  }, [activePanel, creatingDiscussion, openSession, onNotify, tr])

  const activeRequirementTasks: WorkTaskView[] = activeRequirement !== null
    ? (state.tasksByRequirement[activeRequirement.id] ?? [])
    : []

  const connectionLabel = tr(`connection.${state.connectionState}` as LocaleKey)

  const renderRequirementRequiredEmpty = () => (
    <div className={css.centerEmpty}>
      <div className={tokens.emptyState}>
        <p className={tokens.emptyDesc}>{tr('req.emptySelect')}</p>
        <div className={css.emptyActions}>
          <button
            type="button"
            className={tokens.btn}
            onClick={() => store.setActiveView('kanban')}
          >
            {tr('req.backToKanban')}
          </button>
          {activePanel !== null && (
            <button
              type="button"
              className={`${tokens.btn} ${tokens.btnPrimary}`}
              onClick={() => setCreateReqModalOpen(true)}
            >
              {tr('req.new')}
            </button>
          )}
        </div>
      </div>
    </div>
  )

  return (
    <div className={css.shell}>
      <header className={css.topbar}>
        <div className={css.topbarLeft}>
          {activePanel !== null && (
            <button
              type="button"
              className={`${tokens.btn} ${tokens.btnGhost} ${tokens.btnSm}`}
              title={sidebarCollapsed ? tr('common.expand') : tr('common.collapse')}
              aria-label={sidebarCollapsed ? tr('common.expand') : tr('common.collapse')}
              onClick={() => setSidebarCollapsed(prev => !prev)}
            >
              {sidebarCollapsed ? '▸' : '▾'}
            </button>
          )}
          <select
            className={`${tokens.select} ${css.panelSelect}`}
            aria-label={tr('panel.listTitle')}
            value={activePanel?.id ?? ''}
            onChange={(e) => {
              const nextId = e.target.value
              store.selectPanel(nextId === '' ? null : nextId)
            }}
            disabled={panels.length === 0}
          >
            {panels.length === 0 ? (
              <option value="">{tr('panel.selectPlaceholder')}</option>
            ) : (
              panels.map(panel => (
                <option key={panel.id} value={panel.id}>
                  {panel.name}
                </option>
              ))
            )}
          </select>
          {activePanel !== null && (
            <button
              type="button"
              className={`${tokens.btn} ${tokens.btnSm}`}
              onClick={() => setPanelModal({ mode: 'edit', panel: activePanel })}
            >
              {tr('panel.settings')}
            </button>
          )}
          <button
            type="button"
            className={`${tokens.btn} ${tokens.btnSm}`}
            onClick={() => setPanelModal({ mode: 'create' })}
          >
            {tr('panel.new')}
          </button>
        </div>

        <nav className={css.topbarTabs} aria-label={tr('sidebar.label')}>
          {VIEW_TABS.map((tab) => {
            const isActive = state.activeView === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                className={`${css.tabBtn} ${isActive ? css.tabBtnActive : ''}`}
                aria-current={isActive ? 'page' : undefined}
                disabled={activePanel === null}
                onClick={() => handleSwitchTab(tab.id)}
              >
                {tr(tab.labelKey)}
              </button>
            )
          })}
        </nav>

        <div className={css.topbarRight}>
          <AttentionBar
            store={store}
            state={state}
            panelId={activePanel?.id ?? null}
            t={tr}
            onOpenSession={openSession}
            onOpenRequirement={handleSelectRequirement}
            onQuickEnableWorktree={handleQuickEnableWorktree}
          />
          <span
            className={`${css.connDot} ${getConnectionDotClass(state.connectionState)}`}
            title={connectionLabel}
            aria-label={connectionLabel}
          />
          <button
            type="button"
            className={`${tokens.btn} ${tokens.btnSm}`}
            disabled={state.loading}
            onClick={() => {
              void store.refresh()
            }}
          >
            {state.loading ? tr('common.loading') : tr('common.refresh')}
          </button>
        </div>
      </header>

      {(state.error !== null || notice !== null) && (
        <div className={css.noticeStack}>
          {state.error !== null && (
            <div className={`${tokens.banner} ${tokens.bannerError}`} role="alert">
              <span>{state.error}</span>
              <span className={css.noticeActions}>
                <button
                  type="button"
                  className={`${tokens.btn} ${tokens.btnSm}`}
                  onClick={() => {
                    void store.refresh()
                  }}
                >
                  {tr('common.retry')}
                </button>
              </span>
            </div>
          )}
          {notice !== null && (
            <div
              className={`${tokens.banner} ${getNoticeBannerClass(notice.kind)}`}
              role={notice.kind === 'error' ? 'alert' : 'status'}
            >
              <span>{notice.message}</span>
              <span className={css.noticeActions}>
                <button
                  type="button"
                  className={`${tokens.btn} ${tokens.btnGhost} ${tokens.btnSm}`}
                  onClick={() => setNotice(null)}
                >
                  {tr('common.close')}
                </button>
              </span>
            </div>
          )}
        </div>
      )}

      <div className={css.body}>
        {activePanel !== null && !sidebarCollapsed && (
          <aside className={css.sidebar}>
            <section className={css.sideSection}>
              <div className={css.sideHeader}>
                <span className={css.sideTitle}>{tr('discussion.title')}</span>
                <button
                  type="button"
                  className={`${tokens.btn} ${tokens.btnGhost} ${tokens.btnSm}`}
                  disabled={creatingDiscussion}
                  onClick={() => {
                    void handleCreateDiscussion()
                  }}
                >
                  {tr('discussion.new')}
                </button>
              </div>
              {discussionSessions.length === 0 ? (
                <div className={css.sideEmpty}>{tr('discussion.empty')}</div>
              ) : (
                <div className={css.sideList}>
                  {discussionSessions.map((session) => {
                    const runtime = snapshot?.sessionRuntime[session.sessionId]
                    const liveStatus = store.getSessionLiveStatus(session.sessionId)
                    const title = runtime?.title ?? session.sessionId
                    const liveKey = `session.live.${liveStatus}` as LocaleKey
                    return (
                      <button
                        key={session.sessionId}
                        type="button"
                        className={css.sideItemBtn}
                        title={title}
                        onClick={() => openSession(session.sessionId)}
                      >
                        <SessionStatusDot status={liveStatus} size="sm" title={tr(liveKey)} />
                        <span className={css.sideItemText}>{title}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </section>

            <section className={css.sideSection}>
              <div className={css.sideHeader}>
                <span className={css.sideTitle}>{tr('req.listTitle')}</span>
                <button
                  type="button"
                  className={`${tokens.btn} ${tokens.btnGhost} ${tokens.btnSm}`}
                  onClick={() => setCreateReqModalOpen(true)}
                >
                  {tr('req.new')}
                </button>
              </div>
              {panelRequirements.length === 0 ? (
                <div className={css.sideEmpty}>{tr('common.empty')}</div>
              ) : (
                <div className={css.sideList}>
                  {panelRequirements.map((req) => {
                    const isSelected = activeRequirement?.id === req.id
                    const summary = snapshot?.taskSummaries[req.id]
                    const statusKey = `req.status.${req.status}` as LocaleKey
                    return (
                      <button
                        key={req.id}
                        type="button"
                        className={`${css.sideItemBtn} ${isSelected ? css.sideItemActive : ''}`}
                        title={`${req.title} · ${tr(statusKey)}`}
                        onClick={() => handleSelectRequirement(req.id)}
                      >
                        <span
                          className={`${css.stageDot} ${getStageDotClass(req.status)}`}
                          aria-hidden="true"
                        />
                        <span className={css.sideItemText}>{req.title}</span>
                        {summary !== undefined && summary.total > 0 && (
                          <span className={css.sideItemMeta}>
                            {summary.done}/{summary.total}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              )}
            </section>
          </aside>
        )}

        <main className={css.canvas}>
          {!state.initialized && state.loading ? (
            <div className={css.centerEmpty}>
              <div className={tokens.emptyState}>
                <p className={tokens.emptyDesc}>{tr('common.loading')}</p>
              </div>
            </div>
          ) : activePanel === null ? (
            <div className={css.centerEmpty}>
              <div className={tokens.emptyState}>
                <h3 className={tokens.emptyTitle}>{tr('panel.emptyTitle')}</h3>
                <p className={tokens.emptyDesc}>{tr('panel.emptyDesc')}</p>
                <div className={css.emptyActions}>
                  <button
                    type="button"
                    className={`${tokens.btn} ${tokens.btnPrimary}`}
                    onClick={() => setPanelModal({ mode: 'create' })}
                  >
                    {tr('panel.new')}
                  </button>
                </div>
              </div>
            </div>
          ) : state.activeView === 'kanban' ? (
            <KanbanBoardView
              store={store}
              state={state}
              panel={activePanel}
              t={tr}
              onSelectRequirement={handleSelectRequirement}
              onCreateRequirement={() => setCreateReqModalOpen(true)}
              onOpenSession={openSession}
              onOpenWorktreeModal={(requirement: Requirement, mode: 'enable' | 'clean') =>
                setWorktreeModal({ requirement, mode })
              }
              onNotify={onNotify}
            />
          ) : state.activeView === 'cockpit' ? (
            activeRequirement !== null ? (
              <RequirementCockpit
                store={store}
                state={state}
                panel={activePanel}
                requirement={activeRequirement}
                t={tr}
                onBackToKanban={() => store.setActiveView('kanban')}
                onOpenSession={openSession}
                onOpenFileInSessionSidebar={openFileInSessionSidebar}
                onStayOnWorkbenchBriefly={stayOnWorkbenchBriefly}
                onOpenTaskEdit={(editingTask?: WorkTaskView) =>
                  setTaskEditModal({
                    requirement: activeRequirement,
                    ...(editingTask !== undefined ? { editingTask } : {}),
                  })
                }
                onOpenFanOut={(selectedTasks: WorkTaskView[]) =>
                  setFanOutModal({ requirement: activeRequirement, selectedTasks })
                }
                onOpenBindSession={() => setBindSessionModal(activeRequirement)}
                onOpenWorktreeModal={(mode: 'enable' | 'clean') =>
                  setWorktreeModal({ requirement: activeRequirement, mode })
                }
                onSwitchView={(view: HubActiveView) => store.setActiveView(view)}
                onNotify={onNotify}
              />
            ) : (
              renderRequirementRequiredEmpty()
            )
          ) : state.activeView === 'topology' ? (
            <TopologyView
              store={store}
              state={state}
              panel={activePanel}
              requirement={activeRequirement}
              t={tr}
              onSelectRequirement={handleSelectRequirement}
              onOpenSession={openSession}
            />
          ) : activeRequirement !== null ? (
            <PlanDiagramView
              store={store}
              state={state}
              requirement={activeRequirement}
              t={tr}
              onOpenSession={openSession}
              onOpenTaskEdit={(editingTask: WorkTaskView) =>
                setTaskEditModal({ requirement: activeRequirement, editingTask })
              }
              onNotify={onNotify}
            />
          ) : (
            renderRequirementRequiredEmpty()
          )}
        </main>
      </div>

      {panelModal !== null && (
        <PanelSettingsModal
          mode={panelModal.mode}
          {...(panelModal.mode === 'edit' ? { panel: panelModal.panel } : {})}
          t={tr}
          pickDirectory={pickDirectory}
          onClose={() => setPanelModal(null)}
          onSaved={(savedPanel: ProductPanel, warnings: string[]) => {
            store.selectPanel(savedPanel.id)
            if (warnings.length > 0) {
              onNotify('warn', warnings.join(' · '))
            }
            setPanelModal(null)
          }}
          onDeleted={() => {
            setPanelModal(null)
          }}
          onNotify={onNotify}
        />
      )}

      {createReqModalOpen && activePanel !== null && (
        <CreateRequirementModal
          panel={activePanel}
          gitWorktreeAvailable={snapshot?.capabilities.gitWorktreeAvailable ?? false}
          t={tr}
          pickDirectory={pickDirectory}
          onClose={() => setCreateReqModalOpen(false)}
          onCreated={(requirement: Requirement, warnings: string[]) => {
            store.selectRequirement(requirement.id)
            store.setActiveView('cockpit')
            if (warnings.length > 0) {
              onNotify('warn', warnings.join(' · '))
            }
            setCreateReqModalOpen(false)
          }}
          onNotify={onNotify}
        />
      )}

      {taskEditModal !== null && (
        <TaskEditModal
          requirement={taskEditModal.requirement}
          existingTasks={state.tasksByRequirement[taskEditModal.requirement.id] ?? activeRequirementTasks}
          {...(taskEditModal.editingTask !== undefined ? { editingTask: taskEditModal.editingTask } : {})}
          t={tr}
          onClose={() => setTaskEditModal(null)}
          onSaved={(warnings: string[]) => {
            if (warnings.length > 0) {
              onNotify('warn', warnings.join(' · '))
            }
            setTaskEditModal(null)
          }}
          onNotify={onNotify}
        />
      )}

      {fanOutModal !== null && (
        <FanOutModal
          requirement={fanOutModal.requirement}
          selectedTasks={fanOutModal.selectedTasks}
          promptDispatchAvailable={snapshot?.capabilities.promptDispatchAvailable ?? false}
          t={tr}
          onClose={() => setFanOutModal(null)}
          onDispatched={(count: number, warnings: string[]) => {
            if (warnings.length > 0) {
              onNotify('warn', `${tr('task.fanOutResult', { count })} · ${warnings.join(' · ')}`)
            } else {
              onNotify('info', tr('task.fanOutResult', { count }))
            }
            setFanOutModal(null)
          }}
          onNotify={onNotify}
        />
      )}

      {bindSessionModal !== null && (
        <BindSessionModal
          requirement={bindSessionModal}
          tasks={state.tasksByRequirement[bindSessionModal.id] ?? []}
          unboundSessions={snapshot?.unboundSessions ?? []}
          t={tr}
          onClose={() => setBindSessionModal(null)}
          onBound={() => setBindSessionModal(null)}
          onNotify={onNotify}
        />
      )}

      {worktreeModal !== null && (
        <WorktreeModal
          mode={worktreeModal.mode}
          requirement={worktreeModal.requirement}
          windowsSandboxRestricted={snapshot?.capabilities.windowsSandboxRestricted ?? false}
          t={tr}
          onClose={() => setWorktreeModal(null)}
          onCompleted={(warnings: string[]) => {
            if (warnings.length > 0) {
              onNotify('warn', warnings.join(' · '))
            }
            setWorktreeModal(null)
          }}
          onNotify={onNotify}
        />
      )}
    </div>
  )
}
