import type {
  HubWarning,
  ProductPanel,
  Requirement,
  SessionRuntimeInfo,
  WorkTaskView,
} from '../shared/types.ts'
import type { TranslateFn } from './locales.ts'
import type {
  HubActiveView,
  HubClientStore,
  HubClientStoreState,
  HubRequirementTab,
} from './store/hub-store.ts'

export type HubNoticeKind = 'info' | 'warn' | 'error'

export interface HubNoticeAction {
  label: string
  onClick: () => void
}

export interface HubNoticeItem {
  id: string
  kind: HubNoticeKind
  message: string
  detail?: string
  action?: HubNoticeAction
}

export interface HubNotifyOptions {
  detail?: string
  action?: HubNoticeAction
  durationMs?: number
}

export type HubNotifyFn = (
  kind: HubNoticeKind,
  message: string,
  options?: HubNotifyOptions,
) => void

export interface AttentionBarProps {
  store: HubClientStore
  state: HubClientStoreState
  panelId?: string | null
  t: TranslateFn
  onOpenSession: (sessionId: string) => void
  onOpenRequirement: (requirementId: string) => void
  onQuickEnableWorktree: (requirementId: string) => void
}

export interface KanbanBoardViewProps {
  store: HubClientStore
  state: HubClientStoreState
  panel: ProductPanel
  t: TranslateFn
  onSelectRequirement: (requirementId: string) => void
  onCreateRequirement: () => void
  onOpenSession: (sessionId: string) => void
  onOpenWorktreeModal: (requirement: Requirement, mode: 'enable' | 'clean') => void
  onNotify: HubNotifyFn
}

export interface RequirementCockpitProps {
  store: HubClientStore
  state: HubClientStoreState
  panel: ProductPanel
  requirement: Requirement
  activeTab: HubRequirementTab
  onSelectTab: (tab: HubRequirementTab) => void
  t: TranslateFn
  onBackToKanban: () => void
  onOpenSession: (sessionId: string) => void
  onOpenFileInSessionSidebar: (sessionId: string, absolutePath: string) => void
  onStayOnWorkbenchBriefly: (durationMs?: number) => void
  onOpenTaskEdit: (task?: WorkTaskView) => void
  onOpenFanOut: (tasks: WorkTaskView[]) => void
  onOpenBindSession: () => void
  onOpenWorktreeModal: (mode: 'enable' | 'clean') => void
  onSwitchView: (view: HubActiveView) => void
  onNotify: HubNotifyFn
}

export interface TopologyViewProps {
  store: HubClientStore
  state: HubClientStoreState
  panel: ProductPanel
  t: TranslateFn
  onSelectRequirement: (requirementId: string) => void
  onOpenSession: (sessionId: string) => void
}

export interface PlanDiagramViewProps {
  store: HubClientStore
  state: HubClientStoreState
  requirement: Requirement
  t: TranslateFn
  onOpenSession: (sessionId: string) => void
  onOpenTaskEdit: (task: WorkTaskView) => void
  onNotify: HubNotifyFn
}

export interface PanelSettingsModalProps {
  mode: 'create' | 'edit'
  panel?: ProductPanel
  t: TranslateFn
  pickDirectory: () => Promise<string | null>
  onClose: () => void
  onSaved: (panel: ProductPanel, warnings: HubWarning[]) => void
  onDeleted?: (panelId: string) => void
}

export interface CreateRequirementModalProps {
  panel: ProductPanel
  gitWorktreeAvailable: boolean
  t: TranslateFn
  pickDirectory: () => Promise<string | null>
  onClose: () => void
  onCreated: (requirement: Requirement, warnings: HubWarning[]) => void
}

export interface TaskEditModalProps {
  requirement: Requirement
  existingTasks: readonly WorkTaskView[]
  editingTask?: WorkTaskView
  t: TranslateFn
  onClose: () => void
  onSaved: (warnings: HubWarning[]) => void
}

export interface FanOutModalProps {
  requirement: Requirement
  selectedTasks: readonly WorkTaskView[]
  promptDispatchAvailable: boolean
  t: TranslateFn
  onClose: () => void
  onDispatched: (result: {
    dispatchedCount: number
    failedCount: number
    warnings: HubWarning[]
  }) => void
}

export interface BindSessionModalProps {
  requirement: Requirement
  tasks: readonly WorkTaskView[]
  unboundSessions: readonly SessionRuntimeInfo[]
  t: TranslateFn
  onClose: () => void
  onBound: () => void
}

export interface WorktreeModalProps {
  mode: 'enable' | 'clean'
  requirement: Requirement
  windowsSandboxRestricted: boolean
  t: TranslateFn
  onClose: () => void
  onCompleted: (warnings: HubWarning[]) => void
}
