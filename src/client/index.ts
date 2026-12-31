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
import { buildSessionFileAddress } from './api.ts'
import { en, NS, zh } from './locales.ts'
import { WorkbenchPage } from './WorkbenchPage.tsx'

export const name = 'workspace-hub-client'
export const inject = ['slots', 'layout', 'locale'] as const

const WORKSPACE_HUB_PANEL_ID = 'workspace-hub' as MainPanelId

function WorkspaceHubSidebarIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return createElement(IconLayersOutlineRegular, { size })
}

interface UiWorkspaceLike {
  openSession?: (sessionId: string) => void
  pickDirectory?: () => Promise<string | null>
}

interface SidebarRightLike {
  mounted?: unknown
  openResource?: (address: string, options?: { destination?: 'sidebar' }) => void
}

/**
 * Browser client entry for `@laoyuehanni/dsh-workspace-hub`.
 * Export discipline: never exports `Config` schema so the host accepts the client bundle cleanly.
 */
export function apply(ctx: ClientContext): void {
  const clientCtx = ctx as unknown as {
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
    get(key: string): unknown
    effect(fn: () => (() => void) | void, label?: string): () => void
  }

  clientCtx.effect(
    () => clientCtx.locale.register(NS, { zh, en }),
    'workspace-hub: register locale dictionaries',
  )

  const t = clientCtx.locale.bind(NS)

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

  const pickDirectory = (): Promise<string | null> => {
    const uiWorkspace = clientCtx.get('uiWorkspace') as UiWorkspaceLike | undefined
    return uiWorkspace?.pickDirectory?.() ?? Promise.resolve(null)
  }

  // Pair 1: Top-level sidebar navigation row (peer to Plugins & Automation tasks).
  clientCtx.slots.inject('sidebar.panellist', () =>
    clientCtx.slots.register({
      name: 'sidebar.panellist',
      id: WORKSPACE_HUB_PANEL_ID,
      order: 20,
      locale: NS,
      label: () => t('sidebar.label'),
    }, WorkspaceHubSidebarIcon),
  )

  // Pair 2: Full-width main workbench view keyed by the same MainPanelId.
  clientCtx.slots.inject('main', () =>
    clientCtx.slots.register({
      name: 'main',
      key: WORKSPACE_HUB_PANEL_ID,
      locale: NS,
      inject: () => ({
        openSession,
        openFileInSessionSidebar,
        pickDirectory,
        stayOnWorkbenchBriefly,
      }),
    }, WorkbenchPage),
  )
}
