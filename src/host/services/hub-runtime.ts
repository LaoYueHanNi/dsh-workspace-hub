import {
  HUB_SCHEMA_VERSION,
  type HostDirectoryItem,
  type HubCapabilities,
  type HubStateSnapshot,
  type RequirementTaskSummary,
} from '../../shared/types.ts'
import { computeGitRepoCollisions } from '../path-utils.ts'
import type {
  AgentsMdSyncLike,
  ArtifactsServiceLike,
  DshHostContextLike,
  HubEventBusLike,
  HubRuntimeServices,
  RegistryStoreLike,
  TaskStoreLike,
} from '../contracts.ts'
import { DshAdapter } from '../dsh-adapter.ts'
import { SessionBridge } from '../session-bridge.ts'
import { isWindowsSandboxRestricted, WorktreeBridge } from '../worktree-bridge.ts'
import { DeliveryService } from './delivery-service.ts'
import { PanelService } from './panel-service.ts'
import { RequirementService } from './requirement-service.ts'
import { TaskService } from './task-service.ts'

export interface CreateHubRuntimeServicesDeps {
  ctx: DshHostContextLike
  registry: RegistryStoreLike
  taskStore: TaskStoreLike
  agentsMd: AgentsMdSyncLike
  artifacts: ArtifactsServiceLike
  eventBus: HubEventBusLike
  getCommandsAvailable: () => boolean
}

export function createHubRuntimeServices(deps: CreateHubRuntimeServicesDeps): {
  services: HubRuntimeServices
  sessionBridge: SessionBridge
  worktree: WorktreeBridge
  dsh: DshAdapter
} {
  const dsh = new DshAdapter(deps.ctx)
  const worktree = new WorktreeBridge(deps.ctx)
  const sessionBridge = new SessionBridge(deps.ctx, {
    registry: deps.registry,
    dsh,
    eventBus: deps.eventBus,
  })

  const panels = new PanelService({
    registry: deps.registry,
    dsh,
    agentsMd: deps.agentsMd,
    eventBus: deps.eventBus,
  })

  const requirements = new RequirementService({
    registry: deps.registry,
    taskStore: deps.taskStore,
    dsh,
    worktree,
    agentsMd: deps.agentsMd,
    eventBus: deps.eventBus,
  })

  const tasks = new TaskService({
    registry: deps.registry,
    taskStore: deps.taskStore,
    dsh,
    requirementService: requirements,
    eventBus: deps.eventBus,
    onWarning: message => deps.ctx.logger?.warn?.(`[workspace-hub] ${message}`),
  })

  const delivery = new DeliveryService({
    registry: deps.registry,
    dsh,
    worktree,
  })

  const getCapabilities = (): HubCapabilities => ({
    gitWorktreeAvailable: worktree.isAvailable(),
    windowsSandboxRestricted: isWindowsSandboxRestricted(deps.ctx),
    promptDispatchAvailable: dsh.isPromptDispatchAvailable(),
    workspaceChangesAvailable: dsh.isWorkspaceChangesAvailable(),
    commandsAvailable: deps.getCommandsAvailable(),
  })

  const getState = async (): Promise<HubStateSnapshot> => {
    const snap = deps.registry.getSnapshot()
    const managedIds = new Set(Object.keys(snap.sessions))
    const [{ sessionRuntime, unboundSessions }, refreshedSummaries, repoCollisions] = await Promise.all([
      dsh.collectSessionRuntime(managedIds),
      deps.taskStore.refreshDirectoryAvailability !== undefined
        ? deps.taskStore.refreshDirectoryAvailability(snap.requirements)
        : Promise.resolve(undefined),
      computeGitRepoCollisions(snap.requirements),
    ])

    const taskSummaries: Record<string, RequirementTaskSummary> = refreshedSummaries ?? {}
    if (refreshedSummaries === undefined) {
      for (const req of snap.requirements) {
        taskSummaries[req.id] = deps.taskStore.getCachedSummary(req.id)
      }
    }

    return {
      version: HUB_SCHEMA_VERSION,
      rev: deps.eventBus.currentRev,
      panels: snap.panels,
      requirements: snap.requirements,
      taskSummaries,
      sessions: snap.sessions,
      archiveBatches: snap.archiveBatches,
      sessionRuntime,
      unboundSessions,
      repoCollisions,
      capabilities: getCapabilities(),
    }
  }

  const listHostDirectories = (): HostDirectoryItem[] => dsh.listHostDirectories()

  const services: HubRuntimeServices = {
    registry: deps.registry,
    taskStore: deps.taskStore,
    eventBus: deps.eventBus,
    dsh,
    worktree,
    artifacts: deps.artifacts,
    panels,
    requirements,
    tasks,
    delivery,
    getState,
    getCapabilities,
    listHostDirectories,
  }

  return {
    services,
    sessionBridge,
    worktree,
    dsh,
  }
}
