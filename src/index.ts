import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { GitWorktreeBridgeService } from './types.ts'
import { resolveStoreDir, StoreManager } from './store.ts'
import { registerWorkspaceHubTools, type ToolsRegistryLike } from './host/agent-tools.ts'
import {
  DshAdapter,
  type DshAgentRegistryLike,
  type DshSessionControllerLike,
  type DshSessionProjectionsLike,
  type DshSessionQueryLike,
  type DshSessionStoreLike,
  type DshSessionTitleLike,
  type DshWorkingDirectoryLike,
  type DshWorkspaceRegistryLike,
} from './host/dsh-adapter.ts'
import { HubController } from './host/hub-controller.ts'
import { registerWorkspaceHubPromptHooks, type SystemPromptServiceLike } from './host/prompt-hook.ts'
import { registerWorkspaceHubRoutes, type ConnectionFetchRegistryLike } from './host/routes.ts'
import { SessionBridge } from './host/session-bridge.ts'
import {
  installWorktreeSandboxGrantHook,
  isRestrictedSandboxPolicy,
  WorktreeBridge,
  type SandboxPolicyLike,
} from './host/worktree-bridge.ts'

export * from './types.ts'
export { StoreManager, resolveStoreDir, SessionOwnershipConflictError } from './store.ts'
export { DshAdapter } from './host/dsh-adapter.ts'
export { HubController } from './host/hub-controller.ts'
export { WorktreeBridge, WorktreeServiceUnavailableError } from './host/worktree-bridge.ts'
export { SessionBridge, extractSenderSessionIdFromEnvelope, SESSION_TOOLS_ENVELOPE_RE } from './host/session-bridge.ts'
export {
  MANAGED_BLOCK_BEGIN,
  MANAGED_BLOCK_END,
  upsertManagedBlock,
  renderPanelAgentsBlock,
  renderRequirementAgentsBlock,
  syncPanelAgentsMd,
  syncRequirementAgentsMd,
} from './host/agents-md.ts'
export {
  resolveNamingRuleContext,
  buildNamingRulePromptText,
  registerNamingRulePromptHook,
  resolveSessionMainlineContext,
  buildPanelDiscussionMainlinePromptText,
  registerWorkspaceHubPromptHooks,
} from './host/prompt-hook.ts'

export const name = 'workspace-hub'

export const inject = ['workspaceRegistry'] as const

export interface WorkspaceHubConfig {
  storeDir?: string
}

/** Native Schemastery config schema required by DSH 0.4 plugin config validation. */
export const Config = z.object({
  storeDir: z.string().description('Custom directory for Workspace Hub ledger storage (defaults to $DSH_HOME/workspace-hub).'),
})

interface HostContextView {
  readonly workspaceRegistry: DshWorkspaceRegistryLike
  readonly logger?: { warn?(...args: unknown[]): void; info?(...args: unknown[]): void }
  readonly profileContext?: { readonly home?: string }
  get(key: string): unknown
  on(event: string, listener: (...args: unknown[]) => unknown, options?: { readonly prepend?: boolean }): () => void
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): () => void
  inject(deps: readonly string[], callback: (scope: HostContextView) => void): unknown
}

export async function apply(ctx: Context, config: WorkspaceHubConfig = {}): Promise<void> {
  const hostCtx = ctx as unknown as HostContextView
  const warn = (message: string): void => {
    hostCtx.logger?.warn?.(`[workspace-hub] ${message}`)
  }

  const profileHome = (hostCtx.get('profileContext') as { home?: string } | undefined)?.home
    ?? hostCtx.profileContext?.home
  const storeDir = resolveStoreDir({
    ...(config.storeDir !== undefined ? { configuredDir: config.storeDir } : {}),
    ...(profileHome !== undefined ? { profileHome } : {}),
  })

  const store = new StoreManager({ storeDir, onWarning: warn })
  await store.load()

  const dsh = new DshAdapter({
    workspaceRegistry: hostCtx.workspaceRegistry,
    getSessionController: () => hostCtx.get('sessionController') as DshSessionControllerLike | undefined,
    getAgents: () => hostCtx.get('agents') as DshAgentRegistryLike | undefined,
    getSessions: () => hostCtx.get('sessions') as DshSessionStoreLike | undefined,
    getSessionTitle: () => hostCtx.get('sessionTitle') as DshSessionTitleLike | undefined,
    getSessionProjections: () => hostCtx.get('sessionProjections') as DshSessionProjectionsLike | undefined,
    getSessionQuery: () => hostCtx.get('sessionQuery') as DshSessionQueryLike | undefined,
    getWorkingDirectory: () => hostCtx.get('workingDirectory') as DshWorkingDirectoryLike | undefined,
    onWarning: warn,
  })

  // Track optional gitWorktreeService dynamically (supports hot enable/disable of dsh-git-worktree).
  let liveWorktreeService: GitWorktreeBridgeService | undefined =
    hostCtx.get('gitWorktreeService') as GitWorktreeBridgeService | undefined

  hostCtx.inject(['gitWorktreeService'], (wtCtx) => {
    liveWorktreeService = wtCtx.get('gitWorktreeService') as GitWorktreeBridgeService | undefined
    wtCtx.effect(() => () => {
      liveWorktreeService = undefined
    }, 'workspace-hub: gitWorktreeService bridge')
  })

  const worktree = new WorktreeBridge({
    getService: () => liveWorktreeService ?? (hostCtx.get('gitWorktreeService') as GitWorktreeBridgeService | undefined),
    onWarning: warn,
  })

  let sandboxPolicyRef: SandboxPolicyLike | undefined
  hostCtx.inject(['sandboxPolicy'], (sbCtx) => {
    const policy = sbCtx.get('sandboxPolicy') as SandboxPolicyLike | undefined
    if (policy === undefined) return
    sandboxPolicyRef = policy
    const disposeHook = installWorktreeSandboxGrantHook({
      on: (event, listener) => sbCtx.on(event, listener),
      sandboxPolicy: policy,
      onWarning: warn,
    }, store)
    sbCtx.effect(() => () => {
      disposeHook()
      if (sandboxPolicyRef === policy) sandboxPolicyRef = undefined
    }, 'workspace-hub: worktree sandbox .git grant')
  })

  const isWindowsSandboxRestricted = (): boolean => {
    if (process.platform !== 'win32' || sandboxPolicyRef?.resolve === undefined) return false
    try {
      const sessions = hostCtx.get('sessions') as DshSessionStoreLike | undefined
      const anySessionId = Object.keys(store.getSnapshot().sessions)[0]
      const session = anySessionId !== undefined ? sessions?.get(anySessionId) : undefined
      if (session === undefined) return false
      return isRestrictedSandboxPolicy(sandboxPolicyRef.resolve({ session }))
    } catch {
      return false
    }
  }

  const controller = new HubController({
    store,
    dsh,
    worktree,
    isWindowsSandboxRestricted,
    onWarning: warn,
  })

  // Session bridge: real-time session-tools events + host session/inbox envelope fallbacks.
  const sessionBridge = new SessionBridge(store, {
    on: (event, listener) => hostCtx.on(event, listener),
    resolveWorkspaceIdForSession: sid => dsh.resolveWorkspaceIdForSession(sid),
    getSessionCwd: sid => dsh.getSessionCwd(sid),
    onWarning: warn,
  })
  hostCtx.effect(() => sessionBridge.install(), 'workspace-hub: session-bridge')

  // Runtime session mainline + naming rule injection via ctx.systemPrompt.context (never modifies AGENTS.md).
  hostCtx.inject(['systemPrompt'], (spCtx) => {
    const systemPrompt = spCtx.get('systemPrompt') as SystemPromptServiceLike | undefined
    if (systemPrompt === undefined) return
    spCtx.effect(
      () => registerWorkspaceHubPromptHooks(systemPrompt, () => store.getSnapshot()),
      'workspace-hub: session-mainline & naming-rule prompt contexts',
    )
  })

  // 4 global Agent read/write tools.
  hostCtx.inject(['tools'], (toolCtx) => {
    const tools = toolCtx.get('tools') as ToolsRegistryLike | undefined
    if (tools === undefined) return
    toolCtx.effect(
      () => registerWorkspaceHubTools(tools, store, controller),
      'workspace-hub: agent tools',
    )
  })

  // Owner-authenticated shared /api Fetch routes (Web HTTP + Electron IPC compatible).
  hostCtx.inject(['connection'], (connCtx) => {
    const connection = connCtx.get('connection') as { fetch?: ConnectionFetchRegistryLike } | undefined
    if (connection?.fetch === undefined) return
    connCtx.effect(
      () => registerWorkspaceHubRoutes(connection.fetch!, controller),
      'workspace-hub: connection fetch routes',
    )
  })
}
