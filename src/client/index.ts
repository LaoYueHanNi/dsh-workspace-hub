import { createElement } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { IconLayersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { filterVisibleSessions, normalizeManagedSessionRole } from '../shared/session-tree.ts'
import { buildSessionFileAddress } from './api.ts'
import { ChatRequirementCard } from './components/ChatRequirementCard.tsx'
import { createTranslator, en, NS, zh, type LocaleKey } from './locales.ts'
import type { HostBrowseDirectoryListing } from './modals/DirectoryBrowseModal.tsx'
import { resolveSessionDisplayTitle } from './session-display.ts'
import {
  HubClientStore,
  type DshSessionStatusServiceLike,
  type SessionLiveStatusKind,
} from './store/hub-store.ts'
import { WorkbenchShell } from './WorkbenchShell.tsx'

export const name = 'workspace-hub-client'
export const inject = ['slots', 'layout', 'locale'] as const

const WORKSPACE_HUB_PANEL_ID = 'workspace-hub' as MainPanelId
const SIBLING_ACTIVITY_ID = 'workspace-hub-siblings' as const

function WorkspaceHubSidebarIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return createElement(IconLayersOutlineRegular, { size })
}

function SiblingActivityIcon() {
  return createElement(IconLayersOutlineRegular, { size: 16 })
}

interface UiWorkspaceLike {
  openSession?: (sessionId: string) => void
  pickDirectory?: () => Promise<string | null>
  listDirectory?: (path?: string, signal?: AbortSignal) => Promise<HostBrowseDirectoryListing>
  createDirectory?: (path: string, name: string) => Promise<string>
}

function getAdvertisedDirectoryPickerKind(): 'native' | 'browse' | undefined {
  const raw = (globalThis as Record<string, unknown>).__DSH_DIRECTORY_PICKER_BACKEND__
  if (typeof raw !== 'object' || raw === null || !('kind' in raw)) return undefined
  const kind = (raw as { kind?: unknown }).kind
  return kind === 'native' || kind === 'browse' ? kind : undefined
}

interface SidebarRightLike {
  mounted?: unknown
  openResource?: (address: string, options?: { destination?: 'sidebar' }) => void
}

interface DshSessionPanelActivityItemLike {
  readonly id: string
  readonly status: 'running' | 'attention' | 'waiting' | 'done' | 'failed' | 'canceled' | 'inactive'
  readonly text: string
  readonly time?: number | string | null | undefined
  readonly action?: { readonly kind: 'goto'; readonly onClick: () => void }
  readonly details?: { readonly title?: string; readonly description?: readonly string[] }
}

interface DshSessionPanelActivitiesLike {
  register(activity: {
    readonly id: string
    readonly title: () => string
    readonly order?: number
    readonly showOnIsland?: boolean
    readonly observe: (sessionId: string) => {
      getSnapshot(): readonly DshSessionPanelActivityItemLike[]
      subscribe(listener: () => void): () => void
    }
  }): () => void
}

interface ClientScopeLike {
  get(key: string): unknown
  effect(fn: () => (() => void) | void, label?: string): () => void
}

interface ClientContextLike extends ClientScopeLike {
  locale: {
    register(ns: string, dicts: Record<string, Record<string, string>>): () => void
    bind(ns: string): (key: string, params?: Record<string, string | number>) => string
  }
  slots: {
    inject(slotName: string, callback: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  layout: {
    panelInfo?: {
      getSnapshot(): { readonly activePanelId: MainPanelId | null }
      subscribe(listener: () => void): () => void
    }
    selectPanel(panelId: MainPanelId | null): void
  }
  inject?: (deps: readonly string[], callback: (scope: ClientScopeLike) => void) => unknown
}

const EMPTY_ACTIVITY_ITEMS: readonly DshSessionPanelActivityItemLike[] = Object.freeze([])

const ACTIVITY_PRIORITY: Readonly<Record<'attention' | 'failed' | 'running', number>> = {
  attention: 0,
  failed: 1,
  running: 2,
}

function isIslandActiveStatus(
  status: SessionLiveStatusKind,
): status is 'attention' | 'failed' | 'running' {
  return status === 'attention' || status === 'failed' || status === 'running'
}

function areActivityListsEqual(
  prev: readonly DshSessionPanelActivityItemLike[],
  next: readonly DshSessionPanelActivityItemLike[],
): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]
    const b = next[i]
    if (a === undefined || b === undefined) return false
    if (a.id !== b.id || a.status !== b.status || a.text !== b.text || a.time !== b.time) {
      return false
    }
  }
  return true
}

/**
 * Browser client entry for `@laoyuehanni/dsh-workspace-hub`.
 * Export discipline: never exports `Config` schema so the host accepts the client bundle cleanly.
 */
export function apply(ctx: ClientContext): void {
  const clientCtx = ctx as unknown as ClientContextLike

  clientCtx.effect(
    () => clientCtx.locale.register(NS, { zh, en }),
    'workspace-hub: register locale dictionaries',
  )

  const rawT = clientCtx.locale.bind(NS)
  const tr = createTranslator(rawT)

  const hubStore = new HubClientStore()
  clientCtx.effect(
    () => hubStore.start(),
    'workspace-hub: start hub store & SSE stream',
  )

  // Guard against DSH host `ui-workspace` switching `activePanelId` to `null`
  // when archiving sessions that happen to include the previously selected session.
  let stayGuardCleanup: (() => void) | undefined
  const stayOnWorkbenchBriefly = (durationMs = 1500): void => {
    stayGuardCleanup?.()
    const panelInfo = clientCtx.layout.panelInfo
    const restore = (): void => {
      if (panelInfo?.getSnapshot().activePanelId === null) {
        clientCtx.layout.selectPanel(WORKSPACE_HUB_PANEL_ID)
      }
    }
    const unsub = panelInfo?.subscribe(restore)
    const timer = setTimeout(() => {
      unsub?.()
      stayGuardCleanup = undefined
    }, durationMs)
    stayGuardCleanup = () => {
      clearTimeout(timer)
      unsub?.()
      stayGuardCleanup = undefined
    }
  }
  clientCtx.effect(() => () => { stayGuardCleanup?.() }, 'workspace-hub: stay-on-panel guard')

  const openSession = (sessionId: string): void => {
    stayGuardCleanup?.()
    const uiWorkspace = clientCtx.get('uiWorkspace') as UiWorkspaceLike | undefined
    if (typeof uiWorkspace?.openSession === 'function') {
      uiWorkspace.openSession(sessionId)
    } else {
      clientCtx.layout.selectPanel(null)
    }
  }

  const openWorkbenchRequirement = (panelId: string, requirementId: string): void => {
    hubStore.selectPanel(panelId)
    hubStore.selectRequirement(requirementId)
    hubStore.setActiveView('requirement')
    clientCtx.layout.selectPanel(WORKSPACE_HUB_PANEL_ID)
  }

  // `ctx.sidebarRight` requires an on-screen Session (`mounted !== undefined`).
  // Switch back to the target Session first, then open the file resource once mounted.
  const openFileInSessionSidebar = (sessionId: string, absolutePath: string): void => {
    openSession(sessionId)
    const address = buildSessionFileAddress(sessionId, absolutePath)
    let attempts = 0
    const tryOpen = (): void => {
      const sidebarRight = clientCtx.get('sidebarRight') as SidebarRightLike | undefined
      if (typeof sidebarRight?.openResource === 'function' && sidebarRight.mounted !== undefined) {
        try {
          sidebarRight.openResource(address, { destination: 'sidebar' })
          return
        } catch {
          // Retry briefly while session view finishes mounting.
        }
      }
      if (++attempts < 12) {
        setTimeout(tryOpen, 80)
      }
    }
    setTimeout(tryOpen, 60)
  }

  const pickNativeDirectory = (): Promise<string | null> => {
    const uiWorkspace = clientCtx.get('uiWorkspace') as UiWorkspaceLike | undefined
    return uiWorkspace?.pickDirectory?.() ?? Promise.resolve(null)
  }

  const getBrowseDirectoryDriver = (): {
    preferBrowse: boolean
    listDirectory?: (path?: string, signal?: AbortSignal) => Promise<HostBrowseDirectoryListing>
    createDirectory?: (path: string, name: string) => Promise<string>
  } => {
    const uiWorkspace = clientCtx.get('uiWorkspace') as UiWorkspaceLike | undefined
    const advertised = getAdvertisedDirectoryPickerKind()
    const hasList = typeof uiWorkspace?.listDirectory === 'function'
    const hasNative = typeof uiWorkspace?.pickDirectory === 'function'
    return {
      preferBrowse: advertised === 'browse' || (!hasNative && hasList),
      ...(hasList ? { listDirectory: (p?: string, sig?: AbortSignal) => uiWorkspace!.listDirectory!(p, sig) } : {}),
      ...(typeof uiWorkspace?.createDirectory === 'function'
        ? { createDirectory: (p: string, n: string) => uiWorkspace!.createDirectory!(p, n) }
        : {}),
    }
  }

  // Optional bridge 1: DSH 0.4 `uiSession:sessionStatus` for live AttentionBar & status dots.
  if (typeof clientCtx.inject === 'function') {
    try {
      clientCtx.inject(['uiSession', 'uiSession:sessionStatus'], (scope) => {
        const svc = scope.get('uiSession:sessionStatus') as DshSessionStatusServiceLike | undefined
        if (svc === undefined || typeof svc.getSnapshot !== 'function' || typeof svc.subscribe !== 'function') {
          return
        }
        scope.effect(
          () => hubStore.bindDshSessionStatus(svc),
          'workspace-hub: bridge uiSession:sessionStatus',
        )
      })
    } catch {
      // Optional service absent in this host build; store degrades to Host runtime active status.
    }
  }

  // Pair 1: Top-level sidebar navigation row (peer to Plugins & Automation tasks).
  clientCtx.slots.inject('sidebar.panellist', () =>
    clientCtx.slots.register({
      name: 'sidebar.panellist',
      id: WORKSPACE_HUB_PANEL_ID,
      order: 20,
      locale: NS,
      label: () => rawT('sidebar.label'),
    }, WorkspaceHubSidebarIcon),
  )

  // Pair 2: Full-width main workbench view keyed by the same MainPanelId.
  clientCtx.slots.inject('main', () =>
    clientCtx.slots.register({
      name: 'main',
      key: WORKSPACE_HUB_PANEL_ID,
      locale: NS,
      inject: () => ({
        store: hubStore,
        openSession,
        openFileInSessionSidebar,
        pickDirectory: pickNativeDirectory,
        getBrowseDirectoryDriver,
        stayOnWorkbenchBriefly,
      }),
    }, WorkbenchShell),
  )

  // Optional slot 3: Chat Session Panel requirement context card (`ui-session-panel`).
  try {
    clientCtx.slots.inject('conversation.session.panel.section', () =>
      clientCtx.slots.register({
        name: 'conversation.session.panel.section',
        id: WORKSPACE_HUB_PANEL_ID,
        order: 50,
        locale: NS,
        label: () => rawT('chatPanel.title'),
        inject: () => ({
          store: hubStore,
          openSession,
          openWorkbenchRequirement,
          openFileInSessionSidebar,
        }),
      }, ChatRequirementCard),
    )
  } catch {
    // Optional `ui-session-panel` slot absent in host build; degrade silently.
  }

  // Optional bridge 4: Session Dynamic Island activity observer (`sessionPanelActivities`) + 16px icon.
  try {
    clientCtx.slots.inject('conversation.session.panel.activity.icon', () =>
      clientCtx.slots.register({
        name: 'conversation.session.panel.activity.icon',
        key: SIBLING_ACTIVITY_ID,
      }, SiblingActivityIcon),
    )
  } catch {
    // Optional activity icon slot absent; degrade silently.
  }

  if (typeof clientCtx.inject === 'function') {
    try {
      clientCtx.inject(['sessionPanelActivities'], (scope) => {
        const activities = scope.get('sessionPanelActivities') as DshSessionPanelActivitiesLike | undefined
        if (activities === undefined || typeof activities.register !== 'function') {
          return
        }

        const buildSiblingItems = (sessionId: string): readonly DshSessionPanelActivityItemLike[] => {
          const snapshot = hubStore.getSnapshot().snapshot
          if (snapshot === null) return EMPTY_ACTIVITY_ITEMS

          const currentRecord = snapshot.sessions[sessionId]
          const requirementId = currentRecord?.requirementId
          if (requirementId === undefined) return EMPTY_ACTIVITY_ITEMS

          const requirement = snapshot.requirements.find(req => req.id === requirementId)
          const rawSiblings = Object.values(snapshot.sessions).filter(
            item => item.requirementId === requirementId && item.sessionId !== sessionId,
          )
          const visibleSiblings = filterVisibleSessions(rawSiblings, snapshot.sessionRuntime)

          const activeEntries: Array<{
            priority: number
            item: DshSessionPanelActivityItemLike
          }> = []

          for (const sib of visibleSiblings) {
            const runtime = snapshot.sessionRuntime[sib.sessionId]
            if (runtime?.archived === true) continue

            const liveStatus = hubStore.getSessionLiveStatus(sib.sessionId)
            if (!isIslandActiveStatus(liveStatus)) continue

            const title = resolveSessionDisplayTitle(sib.sessionId, {
              record: sib,
              runtime,
              tasks: hubStore.getSnapshot().tasksByRequirement[requirementId],
              projects: requirement?.projects,
              t: tr,
            })
            const textKey: LocaleKey = liveStatus === 'attention'
              ? 'activity.siblingAttention'
              : liveStatus === 'failed'
                ? 'activity.siblingFailed'
                : 'activity.siblingRunning'
            const roleLabel = tr(`session.role.${normalizeManagedSessionRole(sib)}` as LocaleKey)
            const description: string[] = requirement !== undefined
              ? [requirement.title, roleLabel]
              : [roleLabel]

            activeEntries.push({
              priority: ACTIVITY_PRIORITY[liveStatus],
              item: {
                id: sib.sessionId,
                status: liveStatus,
                text: tr(textKey, { title }),
                time: runtime?.updatedAt ?? sib.boundAt,
                action: {
                  kind: 'goto',
                  onClick: () => openSession(sib.sessionId),
                },
                details: {
                  title,
                  description,
                },
              },
            })
          }

          if (activeEntries.length === 0) return EMPTY_ACTIVITY_ITEMS

          activeEntries.sort((a, b) => a.priority - b.priority || a.item.id.localeCompare(b.item.id))
          return activeEntries.map(entry => entry.item)
        }

        scope.effect(
          () => activities.register({
            id: SIBLING_ACTIVITY_ID,
            title: () => tr('activity.title'),
            order: 260,
            showOnIsland: true,
            observe: (sessionId: string) => {
              let cached: readonly DshSessionPanelActivityItemLike[] = buildSiblingItems(sessionId)
              const refreshCache = (): boolean => {
                const next = buildSiblingItems(sessionId)
                if (areActivityListsEqual(cached, next)) return false
                cached = next
                return true
              }
              return {
                getSnapshot: () => {
                  refreshCache()
                  return cached
                },
                subscribe: (listener: () => void) => hubStore.subscribe(() => {
                  if (refreshCache()) {
                    listener()
                  }
                }),
              }
            },
          }),
          'workspace-hub: register sessionPanelActivities sibling observer',
        )
      })
    } catch {
      // Optional `sessionPanelActivities` service absent; degrade silently.
    }
  }
}
