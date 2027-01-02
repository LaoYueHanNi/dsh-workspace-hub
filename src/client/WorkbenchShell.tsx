import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { filterVisibleSessions } from '../shared/session-tree.ts'
import type {
  HubWarning,
  ManagedSessionRecord,
  ProductPanel,
  Requirement,
  RequirementStatus,
  WorkTaskView,
} from '../shared/types.ts'
import { hubApi } from './api.ts'
import { AttentionBar } from './components/AttentionBar.tsx'
import { SessionStatusDot } from './components/SessionStatusDot.tsx'
import { formatHubError, formatHubWarnings } from './format-feedback.ts'
import { useHubT, type ExternalTranslateFn, type LocaleKey } from './locales.ts'
import { BindSessionModal } from './modals/BindSessionModal.tsx'
import { CreateRequirementModal } from './modals/CreateRequirementModal.tsx'
import {
  DirectoryBrowseModal,
  type HostBrowseDirectoryListing,
} from './modals/DirectoryBrowseModal.tsx'
import { FanOutModal } from './modals/FanOutModal.tsx'
import { PanelSettingsModal } from './modals/PanelSettingsModal.tsx'
import { TaskEditModal } from './modals/TaskEditModal.tsx'
import { WorktreeModal } from './modals/WorktreeModal.tsx'
import { resolveSessionDisplayTitle } from './session-display.ts'
import {
  useHubStore,
  type HubActiveView,
  type HubClientStore,
  type HubRequirementTab,
} from './store/hub-store.ts'
import tokens from './styles/tokens-base.module.css'
import css from './styles/workbench.module.css'
import type { HubNoticeItem, HubNoticeKind, HubNotifyOptions } from './view-contracts.ts'
import { KanbanBoardView } from './views/KanbanBoardView.tsx'
import { RequirementCockpit } from './views/RequirementCockpit.tsx'
import { TopologyView } from './views/TopologyView.tsx'

export interface BrowseDirectoryDriver {
  preferBrowse: boolean
  listDirectory?: (path?: string, signal?: AbortSignal) => Promise<HostBrowseDirectoryListing>
  createDirectory?: (path: string, name: string) => Promise<string>
}

export interface WorkbenchShellProps {
  store: HubClientStore
  t?: ExternalTranslateFn | undefined
  openSession: (sessionId: string) => void
  openFileInSessionSidebar: (sessionId: string, absolutePath: string) => void
  pickDirectory: () => Promise<string | null>
  getBrowseDirectoryDriver?: (() => BrowseDirectoryDriver) | undefined
  stayOnWorkbenchBriefly: (durationMs?: number) => void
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

const MAX_NOTICES = 3

/** Panel-level navigation tabs only (U-1). Requirement views live inside RequirementCockpit. */
const PANEL_TABS: readonly { id: Extract<HubActiveView, 'kanban' | 'repo-map'>; labelKey: LocaleKey }[] = [
  { id: 'kanban', labelKey: 'view.kanban' },
  { id: 'repo-map', labelKey: 'view.topology' },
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

/**
 * Top-level Workspace Hub V2 workbench shell:
 * - Two-level navigation (panel-level Board / Repo map in top bar; requirement detail via cards/breadcrumbs)
 * - Compact sidebar with Panel discussions + up to 5 recent requirements
 * - Queued notifications (up to 3 concurrent) with optional action buttons (e.g. 10s archive undo)
 */
export function WorkbenchShell({
  store,
  t: externalT,
  openSession,
  openFileInSessionSidebar,
  pickDirectory,
  getBrowseDirectoryDriver,
  stayOnWorkbenchBriefly,
}: WorkbenchShellProps) {
  const state = useHubStore(store)
  const tr = useHubT(externalT)

  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1280 : false,
  )
  const [notices, setNotices] = useState<HubNoticeItem[]>([])
  const [creatingDiscussion, setCreatingDiscussion] = useState(false)

  // Unified modal states
  const [panelModal, setPanelModal] = useState<PanelModalState | null>(null)
  const [createReqModalOpen, setCreateReqModalOpen] = useState(false)
  const [taskEditModal, setTaskEditModal] = useState<TaskEditModalState | null>(null)
  const [fanOutModal, setFanOutModal] = useState<FanOutModalState | null>(null)
  const [bindSessionModal, setBindSessionModal] = useState<Requirement | null>(null)
  const [worktreeModal, setWorktreeModal] = useState<WorktreeModalState | null>(null)
  const [browsePickerState, setBrowsePickerState] = useState<{
    listDirectory: (path?: string, signal?: AbortSignal) => Promise<HostBrowseDirectoryListing>
    createDirectory?: (path: string, name: string) => Promise<string>
    resolve: (picked: string | null) => void
  } | null>(null)

  const openInBrowserDirectoryPicker = useCallback((
    driver: BrowseDirectoryDriver,
  ): Promise<string | null> => {
    if (driver.listDirectory === undefined) {
      return Promise.reject(new Error(tr('dirPicker.unavailable')))
    }
    return new Promise<string | null>((resolve) => {
      setBrowsePickerState({
        listDirectory: driver.listDirectory!,
        ...(driver.createDirectory !== undefined ? { createDirectory: driver.createDirectory } : {}),
        resolve,
      })
    })
  }, [tr])

  const effectivePickDirectory = useCallback(async (): Promise<string | null> => {
    const driver = getBrowseDirectoryDriver?.()
    if (driver?.preferBrowse === true && driver.listDirectory !== undefined) {
      return openInBrowserDirectoryPicker(driver)
    }
    try {
      return await pickDirectory()
    } catch (err: unknown) {
      if (driver?.listDirectory !== undefined) {
        return openInBrowserDirectoryPicker(driver)
      }
      throw err
    }
  }, [getBrowseDirectoryDriver, openInBrowserDirectoryPicker, pickDirectory])

  const noticeSeqRef = useRef(0)
  const noticeTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())

  const dismissNotice = useCallback((id: string): void => {
    const timer = noticeTimersRef.current.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      noticeTimersRef.current.delete(id)
    }
    setNotices(prev => prev.filter(item => item.id !== id))
  }, [])

  const onNotify = useCallback((kind: HubNoticeKind, message: string, options?: HubNotifyOptions): void => {
    const id = `notice_${++noticeSeqRef.current}`
    const item: HubNoticeItem = {
      id,
      kind,
      message,
      ...(options?.detail !== undefined ? { detail: options.detail } : {}),
      ...(options?.action !== undefined ? { action: options.action } : {}),
    }

    setNotices((prev) => {
      const next = [...prev, item]
      if (next.length > MAX_NOTICES) {
        const dropped = next.splice(0, next.length - MAX_NOTICES)
        for (const d of dropped) {
          const timer = noticeTimersRef.current.get(d.id)
          if (timer !== undefined) {
            clearTimeout(timer)
            noticeTimersRef.current.delete(d.id)
          }
        }
      }
      return next
    })

    const ttl = options?.durationMs ?? (kind === 'error' ? undefined : kind === 'warn' ? 6000 : 4500)
    if (ttl !== undefined && ttl > 0) {
      const timer = setTimeout(() => {
        noticeTimersRef.current.delete(id)
        setNotices(prev => prev.filter(entry => entry.id !== id))
      }, ttl)
      noticeTimersRef.current.set(id, timer)
    }
  }, [])

  useEffect(() => () => {
    for (const timer of noticeTimersRef.current.values()) {
      clearTimeout(timer)
    }
    noticeTimersRef.current.clear()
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

  const panelRequirementsById = useMemo(() => {
    const map = new Map<string, Requirement>()
    if (snapshot === null || activePanel === null) return map
    for (const req of snapshot.requirements) {
      if (req.panelId === activePanel.id) {
        map.set(req.id, req)
      }
    }
    return map
  }, [snapshot, activePanel])

  const recentRequirements: Requirement[] = useMemo(() => {
    const items: Requirement[] = []
    for (const id of state.recentRequirementIds) {
      const req = panelRequirementsById.get(id)
      if (req !== undefined) items.push(req)
    }
    return items
  }, [state.recentRequirementIds, panelRequirementsById])

  const activeRequirement: Requirement | null = useMemo(() => {
    if (state.selectedRequirementId === null) return null
    return panelRequirementsById.get(state.selectedRequirementId) ?? null
  }, [panelRequirementsById, state.selectedRequirementId])

  const discussionSessions: ManagedSessionRecord[] = useMemo(() => {
    if (snapshot === null || activePanel === null) return []
    const candidates = Object.values(snapshot.sessions).filter(
      item => item.scope === 'panel-discussion' && item.panelId === activePanel.id,
    )
    return filterVisibleSessions(candidates, snapshot.sessionRuntime)
      .filter(item => snapshot.sessionRuntime[item.sessionId]?.archived !== true)
      .sort((a, b) => b.boundAt - a.boundAt)
  }, [snapshot, activePanel])

  // Ensure tasks are loaded whenever a requirement is opened and not yet cached.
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
    store.setRequirementTab('tasks')
    store.setActiveView('requirement')
  }, [store])

  const handleQuickEnableWorktree = useCallback((requirementId: string): void => {
    const req = snapshot?.requirements.find(item => item.id === requirementId)
    if (req === undefined) return
    store.selectRequirement(req.id)
    setWorktreeModal({ requirement: req, mode: 'enable' })
  }, [snapshot, store])

  const handleSwitchPanelTab = useCallback((view: Extract<HubActiveView, 'kanban' | 'repo-map'>): void => {
    store.setActiveView(view)
  }, [store])

  const handleCreateDiscussion = useCallback(async (): Promise<void> => {
    if (activePanel === null || creatingDiscussion) return
    setCreatingDiscussion(true)
    try {
      const result = await hubApi.createPanelDiscussionSession(activePanel.id)
      openSession(result.sessionId)
    } catch (err) {
      const formatted = formatHubError(err, tr)
      onNotify('error', formatted.message, formatted.detail !== undefined ? { detail: formatted.detail } : undefined)
    } finally {
      setCreatingDiscussion(false)
    }
  }, [activePanel, creatingDiscussion, openSession, onNotify, tr])

  const notifyWarnings = useCallback((warnings: readonly HubWarning[]): void => {
    if (warnings.length === 0) return
    onNotify('warn', formatHubWarnings(warnings, tr))
  }, [onNotify, tr])

  const activeRequirementTasks: WorkTaskView[] = activeRequirement !== null
    ? (state.tasksByRequirement[activeRequirement.id] ?? [])
    : []

  return (
    <div className={css.shell}>
      <header className={css.topbar}>
        <div className={css.topbarLeft}>
          {activePanel !== null && (
            <button
              type="button"
              className={`${tokens.btn} ${css.sidebarToggleBtn}`}
              title={sidebarCollapsed ? tr('common.expand') : tr('common.collapse')}
              aria-label={sidebarCollapsed ? tr('common.expand') : tr('common.collapse')}
              onClick={() => setSidebarCollapsed(prev => !prev)}
            >
              {sidebarCollapsed ? '»' : '«'}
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
              className={tokens.btn}
              onClick={() => setPanelModal({ mode: 'edit', panel: activePanel })}
            >
              {tr('panel.settings')}
            </button>
          )}
          <button
            type="button"
            className={tokens.btn}
            onClick={() => setPanelModal({ mode: 'create' })}
          >
            {tr('panel.new')}
          </button>
        </div>

        <nav className={css.topbarTabs} aria-label={tr('sidebar.label')}>
          {PANEL_TABS.map((tab) => {
            const isActive = state.activeView === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                className={`${css.tabBtn} ${isActive ? css.tabBtnActive : ''}`}
                aria-current={isActive ? 'page' : undefined}
                disabled={activePanel === null}
                onClick={() => handleSwitchPanelTab(tab.id)}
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
          <button
            type="button"
            className={tokens.btn}
            disabled={state.loading}
            onClick={() => {
              void store.refresh()
            }}
          >
            {state.loading ? tr('common.loading') : tr('common.refresh')}
          </button>
        </div>
      </header>

      {(state.error !== null || notices.length > 0) && (
        <div className={css.noticeStack}>
          {state.error !== null && (
            <div className={`${tokens.banner} ${tokens.bannerError}`} role="alert" title={state.error}>
              <span>{tr('errors.internal-error')}</span>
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
          {notices.map((notice) => (
            <div
              key={notice.id}
              className={`${tokens.banner} ${getNoticeBannerClass(notice.kind)}`}
              role={notice.kind === 'error' ? 'alert' : 'status'}
              title={notice.detail}
            >
              <span>{notice.message}</span>
              <span className={css.noticeActions}>
                {notice.action !== undefined && (
                  <button
                    type="button"
                    className={`${tokens.btn} ${tokens.btnSm}`}
                    onClick={() => {
                      const fn = notice.action!.onClick
                      dismissNotice(notice.id)
                      fn()
                    }}
                  >
                    {notice.action.label}
                  </button>
                )}
                <button
                  type="button"
                  className={`${tokens.btn} ${tokens.btnGhost} ${tokens.btnSm}`}
                  onClick={() => dismissNotice(notice.id)}
                >
                  {tr('common.close')}
                </button>
              </span>
            </div>
          ))}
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
                    const title = resolveSessionDisplayTitle(session.sessionId, {
                      record: session,
                      runtime,
                      t: tr,
                    })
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
                <span className={css.sideTitle}>{tr('sidebar.recentRequirements')}</span>
                <button
                  type="button"
                  className={`${tokens.btn} ${tokens.btnGhost} ${tokens.btnSm}`}
                  onClick={() => setCreateReqModalOpen(true)}
                >
                  {tr('req.new')}
                </button>
              </div>
              {recentRequirements.length === 0 ? (
                <div className={css.sideEmpty}>{tr('sidebar.recentEmpty')}</div>
              ) : (
                <div className={css.sideList}>
                  {recentRequirements.map((req) => {
                    const isSelected = state.activeView === 'requirement' && activeRequirement?.id === req.id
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
          ) : state.activeView === 'repo-map' ? (
            <TopologyView
              store={store}
              state={state}
              panel={activePanel}
              t={tr}
              onSelectRequirement={handleSelectRequirement}
              onOpenSession={openSession}
            />
          ) : activeRequirement !== null ? (
            <RequirementCockpit
              store={store}
              state={state}
              panel={activePanel}
              requirement={activeRequirement}
              activeTab={state.requirementTab}
              onSelectTab={(tab: HubRequirementTab) => store.setRequirementTab(tab)}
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
                  <button
                    type="button"
                    className={`${tokens.btn} ${tokens.btnPrimary}`}
                    onClick={() => setCreateReqModalOpen(true)}
                  >
                    {tr('req.new')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      {panelModal !== null && (
        <PanelSettingsModal
          mode={panelModal.mode}
          {...(panelModal.mode === 'edit' ? { panel: panelModal.panel } : {})}
          t={tr}
          pickDirectory={effectivePickDirectory}
          onClose={() => setPanelModal(null)}
          onSaved={(savedPanel: ProductPanel, warnings: HubWarning[]) => {
            store.selectPanel(savedPanel.id)
            notifyWarnings(warnings)
            setPanelModal(null)
          }}
          onDeleted={() => {
            setPanelModal(null)
          }}
        />
      )}

      {createReqModalOpen && activePanel !== null && (
        <CreateRequirementModal
          panel={activePanel}
          gitWorktreeAvailable={snapshot?.capabilities.gitWorktreeAvailable ?? false}
          t={tr}
          pickDirectory={effectivePickDirectory}
          onClose={() => setCreateReqModalOpen(false)}
          onCreated={(requirement: Requirement, warnings: HubWarning[]) => {
            store.selectRequirement(requirement.id)
            store.setRequirementTab('tasks')
            store.setActiveView('requirement')
            notifyWarnings(warnings)
            setCreateReqModalOpen(false)
          }}
        />
      )}

      {taskEditModal !== null && (
        <TaskEditModal
          requirement={taskEditModal.requirement}
          existingTasks={state.tasksByRequirement[taskEditModal.requirement.id] ?? activeRequirementTasks}
          {...(taskEditModal.editingTask !== undefined ? { editingTask: taskEditModal.editingTask } : {})}
          t={tr}
          onClose={() => setTaskEditModal(null)}
          onSaved={(warnings: HubWarning[]) => {
            notifyWarnings(warnings)
            setTaskEditModal(null)
          }}
        />
      )}

      {fanOutModal !== null && (
        <FanOutModal
          requirement={fanOutModal.requirement}
          selectedTasks={fanOutModal.selectedTasks}
          promptDispatchAvailable={snapshot?.capabilities.promptDispatchAvailable ?? false}
          t={tr}
          onClose={() => setFanOutModal(null)}
          onDispatched={({ dispatchedCount, failedCount, warnings }) => {
            const warningText = warnings.length > 0 ? `；${formatHubWarnings(warnings, tr)}` : ''
            if (failedCount > 0) {
              onNotify(
                'warn',
                `${tr('task.fanOutPartialResult', { dispatched: dispatchedCount, failed: failedCount })}${warningText}`,
              )
            } else if (warnings.length > 0) {
              onNotify('warn', `${tr('task.fanOutResult', { count: dispatchedCount })}${warningText}`)
            } else {
              onNotify('info', tr('task.fanOutResult', { count: dispatchedCount }))
            }
            setFanOutModal(null)
          }}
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
        />
      )}

      {worktreeModal !== null && (
        <WorktreeModal
          mode={worktreeModal.mode}
          requirement={worktreeModal.requirement}
          windowsSandboxRestricted={snapshot?.capabilities.windowsSandboxRestricted ?? false}
          t={tr}
          onClose={() => setWorktreeModal(null)}
          onCompleted={(warnings: HubWarning[]) => {
            notifyWarnings(warnings)
            setWorktreeModal(null)
          }}
        />
      )}

      {browsePickerState !== null && (
        <DirectoryBrowseModal
          listDirectory={browsePickerState.listDirectory}
          createDirectory={browsePickerState.createDirectory}
          t={tr}
          onSelect={(pickedPath) => {
            const done = browsePickerState.resolve
            setBrowsePickerState(null)
            done(pickedPath)
          }}
          onClose={() => {
            const done = browsePickerState.resolve
            setBrowsePickerState(null)
            done(null)
          }}
        />
      )}
    </div>
  )
}
