import { stat } from 'node:fs/promises'
import type {
  RequirementDeliveryProjectItem,
  RequirementDeliverySessionChange,
  RequirementDeliverySummary,
  WorktreeInspectItem,
} from '../../shared/types.ts'
import { normalizePath } from '../../shared/naming.ts'
import type {
  DeliveryServiceLike,
  DshAdapterLike,
  RegistryStoreLike,
  WorktreeBridgeLike,
} from '../contracts.ts'
import { HubDomainError } from '../errors.ts'

export interface DeliveryServiceDeps {
  registry: RegistryStoreLike
  dsh: DshAdapterLike
  worktree: WorktreeBridgeLike
}

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isDirectory()
  } catch {
    return false
  }
}

export class DeliveryService implements DeliveryServiceLike {
  constructor(private readonly deps: DeliveryServiceDeps) {}

  async inspectChanges(requirementId: string): Promise<RequirementDeliverySummary> {
    const snap = this.deps.registry.getSnapshot()
    const req = snap.requirements.find(r => r.id === requirementId)
    if (req === undefined) {
      throw new HubDomainError('not-found', 404, `Requirement "${requirementId}" not found`, {
        requirementId,
      })
    }

    const gitWorktreeAvailable = this.deps.worktree.isAvailable()
    const inspectedByProjectId = new Map<string, WorktreeInspectItem>()

    if (gitWorktreeAvailable) {
      try {
        const items = await this.deps.worktree.inspectStatus(req)
        for (const item of items) {
          inspectedByProjectId.set(item.projectId, item)
        }
      } catch {
        // Degrade gracefully to directory availability check below.
      }
    }

    const projects: RequirementDeliveryProjectItem[] = await Promise.all(
      req.projects.map(async (ref): Promise<RequirementDeliveryProjectItem> => {
        const inspected = inspectedByProjectId.get(ref.projectId)
        const dirAvailable = inspected?.exists ?? await isExistingDirectory(ref.mountedPath)
        const branch = inspected?.worktreeBranch ?? inspected?.currentBranch ?? ref.worktree?.branch

        return {
          projectId: ref.projectId,
          name: ref.nameSnapshot,
          repoPath: ref.repoPath,
          mountedPath: ref.mountedPath,
          isWorktree: ref.worktree !== undefined,
          ...(inspected !== undefined ? { isGitRepo: inspected.isGitRepo } : {}),
          ...(branch !== undefined ? { branch } : {}),
          ...(inspected?.uncommittedCount !== undefined ? { uncommittedCount: inspected.uncommittedCount } : {}),
          ...(inspected?.aheadCount !== undefined ? { aheadCount: inspected.aheadCount } : {}),
          ...(inspected?.inProgressOp !== undefined ? { inProgressOp: inspected.inProgressOp } : {}),
          ...(inspected?.conflicted !== undefined ? { conflicted: inspected.conflicted } : {}),
          dirAvailable,
        }
      }),
    )

    const sessionChanges: RequirementDeliverySessionChange[] = []
    const reqSessionIds = Object.values(snap.sessions)
      .filter(s => s.scope === 'requirement' && s.requirementId === req.id)
      .map(s => s.sessionId)

    if (reqSessionIds.length > 0 && this.deps.dsh.isWorkspaceChangesAvailable()) {
      const { sessionRuntime } = await this.deps.dsh.collectSessionRuntime(new Set(reqSessionIds))
      for (const sessionId of reqSessionIds) {
        const latest = this.deps.dsh.getLatestWorkspaceChanges(sessionId)
        if (latest === undefined) continue
        sessionChanges.push({
          sessionId,
          sessionTitle: sessionRuntime[sessionId]?.title ?? sessionId,
          turn: latest.turn,
          seq: latest.seq,
          cwd: normalizePath(latest.summary.cwd),
          totalFiles: latest.summary.total,
          added: latest.summary.added,
          deleted: latest.summary.deleted,
          files: latest.summary.files.map(file => ({
            path: file.path,
            display: file.display,
            added: file.added,
            deleted: file.deleted,
            ...(file.binary === true ? { binary: true as const } : {}),
            ...(file.oversized === true ? { oversized: true as const } : {}),
          })),
        })
      }
      sessionChanges.sort((a, b) => b.seq - a.seq || b.turn - a.turn)
    }

    return {
      requirementId: req.id,
      gitWorktreeAvailable,
      projects,
      sessionChanges,
      checkedAt: Date.now(),
    }
  }
}
