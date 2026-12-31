import type {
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
} from './store/hub-store.ts'

export type HubNoticeKind = 'info' | 'warn' | 'error'
export type HubNotifyFn = (kind: HubNoticeKind, message: string) => void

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
  requirement: Requirement | null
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
  onSaved: (panel: ProductPanel, warnings: string[]) => void
  onDeleted?: (panelId: string) => void
  onNotify: HubNotifyFn
}

export interface CreateRequirementModalProps {
  panel: ProductPanel
  gitWorktreeAvailable: boolean
  t: TranslateFn
  pickDirectory: () => Promise<string | null>
  onClose: () => void
  onCreated: (requirement: Requirement, warnings: string[]) => void
  onNotify: HubNotifyFn
}

export interface TaskEditModalProps {
  requirement: Requirement
  existingTasks: readonly WorkTaskView[]
  editingTask?: WorkTaskView
  t: TranslateFn
  onClose: () => void
  onSaved: (warnings: string[]) => void
  onNotify: HubNotifyFn
}

export interface FanOutModalProps {
  requirement: Requirement
  selectedTasks: readonly WorkTaskView[]
  promptDispatchAvailable: boolean
  t: TranslateFn
  onClose: () => void
  onDispatched: (count: number, warnings: string[]) => void
  onNotify: HubNotifyFn
}

export interface BindSessionModalProps {
  requirement: Requirement
  tasks: readonly WorkTaskView[]
  unboundSessions: readonly SessionRuntimeInfo[]
  t: TranslateFn
  onClose: () => void
  onBound: () => void
  onNotify: HubNotifyFn
}

export interface WorktreeModalProps {
  mode: 'enable' | 'clean'
  requirement: Requirement
  windowsSandboxRestricted: boolean
  t: TranslateFn
  onClose: () => void
  onCompleted: (warnings: string[]) => void
  onNotify: HubNotifyFn
}
