import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { AgentsMdSync } from './host/agents-md.ts'
import { createAgentTools, registerAgentTools } from './host/agent-tools.ts'
import { ArtifactsService } from './host/artifacts.ts'
import { handleHubCommand, handleTaskCommand, registerSlashCommands } from './host/commands.ts'
import type { DshHostContextLike } from './host/contracts.ts'
import { HubEventBus } from './host/event-bus.ts'
import { registerPromptHooks } from './host/prompt-hook.ts'
import { registerHubRoutes } from './host/routes.ts'
import { createHubRuntimeServices } from './host/services/hub-runtime.ts'
import { RegistryStore } from './host/storage/registry-store.ts'
import { TaskStore } from './host/storage/task-store.ts'
import { installWorktreeSandboxAccess } from './host/worktree-bridge.ts'

export * from './shared/types.ts'
export * from './host/errors.ts'
export * from './host/event-bus.ts'
export * from './host/contracts.ts'
export {
  SESSION_MAINLINE_CONTEXT_NAME,
  SESSION_MAINLINE_CONTEXT_ORDER,
  NAMING_RULE_CONTEXT_NAME,
  NAMING_RULE_CONTEXT_ORDER,
  buildNamingRulePromptText,
  buildPanelDiscussionMainlinePromptText,
  buildRequirementCoordinatorPromptText,
  buildProjectFocusPromptText,
  buildTaskSessionPromptText,
  buildDerivedSessionPromptText,
  resolveSessionMainlineContext,
  resolveNamingRuleContext,
  registerPromptProvidersOnService,
  registerPromptHooks,
} from './host/prompt-hook.ts'
export { createAgentTools, registerAgentTools }
export { handleHubCommand, handleTaskCommand, registerSlashCommands }
export {
  SSE_HEARTBEAT_INTERVAL_MS,
  dispatchHubRpc,
  handleRpcRequest,
  createEventsResponse,
  registerHubRoutesOnFetch,
  registerHubRoutes,
} from './host/routes.ts'

export const name = 'workspace-hub'

export const inject = ['workspaceRegistry'] as const

export interface WorkspaceHubConfig {
  storeDir?: string
}

export interface StoreDirOptions {
  configuredDir?: string
  profileHome?: string
  env?: NodeJS.ProcessEnv
}

/** Native Schemastery config schema required by DSH 0.4 plugin config validation. */
export const Config = z.object({
  storeDir: z.string().description(
    'Custom directory for Workspace Hub ledger storage (defaults to $DSH_HOME/workspace-hub).',
  ),
})

/** Resolve Workspace Hub global shard directory (`$DSH_HOME/workspace-hub` by default). */
export function resolveStoreDir(options: StoreDirOptions = {}): string {
  const configured = options.configuredDir?.trim()
  if (configured !== undefined && configured !== '') {
    return resolve(configured)
  }
  const profileHome = options.profileHome?.trim()
  if (profileHome !== undefined && profileHome !== '') {
    return join(resolve(profileHome), 'workspace-hub')
  }
  const env = options.env ?? process.env
  const envHome = env.DSH_HOME?.trim()
  if (envHome !== undefined && envHome !== '') {
    return join(resolve(envHome), 'workspace-hub')
  }
  return join(homedir(), '.dsh', 'workspace-hub')
}

export async function apply(ctx: Context, config: WorkspaceHubConfig = {}): Promise<void> {
  const hostCtx = ctx as unknown as DshHostContextLike
  const warn = (message: string): void => {
    hostCtx.logger?.warn?.(`[workspace-hub] ${message}`)
  }

  let pluginDisposed = false
  hostCtx.effect(() => () => {
    pluginDisposed = true
  }, 'workspace-hub: lifecycle-guard')

  const profileHome = (hostCtx.get('profileContext') as { home?: string } | undefined)?.home
    ?? hostCtx.profileContext?.home
  const storeDir = resolveStoreDir({
    ...(config.storeDir !== undefined ? { configuredDir: config.storeDir } : {}),
    ...(profileHome !== undefined ? { profileHome } : {}),
  })

  const registry = new RegistryStore(storeDir, { onWarning: warn })
  const taskStore = new TaskStore({ onWarning: warn })
  const agentsMd = new AgentsMdSync()
  const artifacts = new ArtifactsService()
  const eventBus = new HubEventBus({
    onListenerError: (error) => {
      warn(`Event bus listener error: ${error instanceof Error ? error.message : String(error)}`)
    },
  })

  let commandsAvailable = false

  const { services, sessionBridge } = createHubRuntimeServices({
    ctx: hostCtx,
    registry,
    taskStore,
    agentsMd,
    artifacts,
    eventBus,
    getCommandsAvailable: () => commandsAvailable,
  })

  const initialSnapshot = await registry.load()
  await taskStore.preloadSummaries(initialSnapshot.requirements)

  let lastCapabilitiesKey = JSON.stringify(services.getCapabilities())
  const publishCapabilitiesIfChanged = (): void => {
    if (pluginDisposed) return
    const capabilities = services.getCapabilities()
    const key = JSON.stringify(capabilities)
    if (key === lastCapabilitiesKey) return
    lastCapabilitiesKey = key
    eventBus.publish({
      kind: 'capabilities.changed',
      capabilities,
    })
  }

  hostCtx.effect(() => sessionBridge.install(), 'workspace-hub: session-bridge')
  hostCtx.effect(
    () => installWorktreeSandboxAccess(hostCtx, warn),
    'workspace-hub: worktree-sandbox-access',
  )
  hostCtx.effect(
    () => registerPromptHooks(hostCtx, { registry, taskStore }),
    'workspace-hub: prompt-hooks',
  )
  hostCtx.effect(
    () => registerAgentTools(hostCtx, services),
    'workspace-hub: agent-tools',
  )
  hostCtx.effect(
    () => registerSlashCommands(hostCtx, services, (available) => {
      if (commandsAvailable === available) return
      commandsAvailable = available
      publishCapabilitiesIfChanged()
    }),
    'workspace-hub: slash-commands',
  )
  hostCtx.effect(
    () => registerHubRoutes(hostCtx, services),
    'workspace-hub: routes',
  )

  // Watch optional gitWorktreeService availability transitions and broadcast capabilities.changed.
  hostCtx.inject(['gitWorktreeService'], (wtCtx) => {
    publishCapabilitiesIfChanged()
    wtCtx.effect(() => () => {
      publishCapabilitiesIfChanged()
      queueMicrotask(() => {
        publishCapabilitiesIfChanged()
      })
    }, 'workspace-hub: gitWorktreeService capabilities watcher')
  })
}
