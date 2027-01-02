import { readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type {
  GitWorktreeBridgeService,
  HubWarning,
  ProductPanel,
  RegisteredProject,
  Requirement,
  RequirementProjectRef,
  WorktreeInspectItem,
} from '../shared/types.ts'
import { normalizePath, pathCompareKey, pathsEqual } from '../shared/naming.ts'
import type {
  DshHostContextLike,
  DshSandboxPolicyLike,
  DshSessionStoreLike,
  WorktreeBridgeLike,
} from './contracts.ts'
import { HubDomainError, isHubDomainError } from './errors.ts'

const GITDIR_POINTER_RE = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m
const RESTRICTED_SANDBOX_MODES = new Set(['workspace-write', 'read-only'])
const BRANCH_CONFLICT_ERROR_RE = /already checked out|already used by worktree|branch.*conflict|已检出|已由主仓|占用/i

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isDirectory()
  } catch {
    return false
  }
}

function isBranchConflictError(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === 'WorktreeBranchConflictError') return true
    if (BRANCH_CONFLICT_ERROR_RE.test(error.message)) return true
  }
  return false
}

export class WorktreeBridge implements WorktreeBridgeLike {
  constructor(private readonly ctx: DshHostContextLike) {}

  getService(): GitWorktreeBridgeService | undefined {
    const svc = this.ctx.get('gitWorktreeService') as GitWorktreeBridgeService | undefined
    if (svc !== undefined && typeof svc === 'object' && svc.apiVersion === 1) {
      return svc
    }
    return undefined
  }

  isAvailable(): boolean {
    return this.getService() !== undefined
  }

  private requireService(): GitWorktreeBridgeService {
    const svc = this.getService()
    if (svc === undefined) {
      throw new HubDomainError(
        'worktree-service-unavailable',
        503,
        '需要安装或升级 @laoyuehanni/dsh-git-worktree（apiVersion: 1）以启用工作树开发模式',
      )
    }
    return svc
  }

  /**
   * Inspect sub-projects before enabling worktree mode, including cross-requirement branch collision detection.
   */
  async inspectForEnable(input: {
    panel: ProductPanel
    projectIds: readonly string[]
    branchName?: string
    allRequirements: readonly Requirement[]
    currentRequirementId?: string
  }): Promise<WorktreeInspectItem[]> {
    const svc = this.requireService()
    const targetBranch = input.branchName?.trim()
    const projectById = new Map(input.panel.projects.map(p => [p.id, p]))
    const selected: RegisteredProject[] = []
    for (const id of input.projectIds) {
      const p = projectById.get(id)
      if (p !== undefined) selected.push(p)
    }

    return Promise.all(selected.map(async (project): Promise<WorktreeInspectItem> => {
      const repoInfo = await svc.inspectRepo(project.path)
      let occupiedByRequirement: { requirementId: string; title: string } | undefined
      const otherReqWorktreeBranches = new Set<string>()
      for (const other of input.allRequirements) {
        if (other.id === input.currentRequirementId) continue
        for (const ref of other.projects) {
          if (!pathsEqual(ref.repoPath, project.path)) continue
          if (ref.worktree?.branch !== undefined) {
            otherReqWorktreeBranches.add(ref.worktree.branch)
            if (targetBranch !== undefined && targetBranch !== '' && ref.worktree.branch === targetBranch && occupiedByRequirement === undefined) {
              occupiedByRequirement = { requirementId: other.id, title: other.title }
            }
          }
        }
      }

      const rawBranches = repoInfo.branches ?? []
      const branchPriority = (branch: string): number => {
        if (branch === repoInfo.currentBranch) return 0
        if (branch === 'main' || branch === 'master') return 1
        if (branch === 'develop' || branch === 'dev') return 2
        if (otherReqWorktreeBranches.has(branch)) return 4
        return 3
      }
      const sortedBranches = rawBranches
        .slice()
        .sort((a, b) => branchPriority(a) - branchPriority(b) || a.localeCompare(b))

      return {
        projectId: project.id,
        name: project.name,
        repoPath: normalizePath(project.path),
        mountedPath: normalizePath(project.path),
        isGitRepo: repoInfo.isGitRepo,
        ...(repoInfo.currentBranch !== undefined ? { currentBranch: repoInfo.currentBranch } : {}),
        branches: sortedBranches,
        ...(occupiedByRequirement !== undefined ? { occupiedByRequirement } : {}),
      }
    }))
  }

  /**
   * Read-only Git status inspection across all requirement projects regardless of
   * whether worktree mode is enabled (powers the delivery readiness matrix).
   * Degrades gracefully without throwing when `dsh-git-worktree` is absent.
   */
  async inspectStatus(req: Requirement): Promise<WorktreeInspectItem[]> {
    const svc = this.getService()
    if (svc === undefined) {
      return Promise.all(req.projects.map(async (ref): Promise<WorktreeInspectItem> => {
        const exists = await isExistingDirectory(ref.mountedPath)
        return {
          projectId: ref.projectId,
          name: ref.nameSnapshot,
          repoPath: ref.repoPath,
          mountedPath: ref.mountedPath,
          isGitRepo: false,
          branches: [],
          ...(ref.worktree !== undefined
            ? { worktreePath: ref.worktree.path, worktreeBranch: ref.worktree.branch }
            : {}),
          exists,
        }
      }))
    }

    return Promise.all(req.projects.map(async (ref): Promise<WorktreeInspectItem> => {
      let isGitRepo = false
      let currentBranch: string | undefined
      let branches: string[] = []

      try {
        const repoInfo = await svc.inspectRepo(ref.repoPath)
        isGitRepo = repoInfo.isGitRepo
        currentBranch = repoInfo.currentBranch
        branches = repoInfo.branches ?? []
      } catch {
        isGitRepo = false
      }

      if (!isGitRepo) {
        const exists = await isExistingDirectory(ref.mountedPath)
        return {
          projectId: ref.projectId,
          name: ref.nameSnapshot,
          repoPath: ref.repoPath,
          mountedPath: ref.mountedPath,
          isGitRepo: false,
          branches: [],
          ...(ref.worktree !== undefined
            ? { worktreePath: ref.worktree.path, worktreeBranch: ref.worktree.branch }
            : {}),
          exists,
        }
      }

      try {
        const inspected = await svc.inspectWorktree(ref.mountedPath)
        const uncommittedCount = inspected.uncommittedCount ?? inspected.dirty ?? 0
        const aheadCount = inspected.aheadCount ?? inspected.ahead
        const effectiveBranch = inspected.branch ?? ref.worktree?.branch ?? currentBranch

        return {
          projectId: ref.projectId,
          name: ref.nameSnapshot,
          repoPath: ref.repoPath,
          mountedPath: ref.mountedPath,
          isGitRepo: true,
          ...(effectiveBranch !== undefined ? { currentBranch: effectiveBranch } : {}),
          branches,
          ...(ref.worktree !== undefined
            ? {
                worktreePath: ref.worktree.path,
                ...(effectiveBranch !== undefined ? { worktreeBranch: effectiveBranch } : {}),
              }
            : {}),
          exists: inspected.exists,
          uncommittedCount,
          ...(aheadCount !== undefined ? { aheadCount } : {}),
          ...(inspected.inProgressOp !== undefined ? { inProgressOp: inspected.inProgressOp } : {}),
          ...(inspected.conflicted !== undefined ? { conflicted: inspected.conflicted } : {}),
        }
      } catch {
        const exists = await isExistingDirectory(ref.mountedPath)
        return {
          projectId: ref.projectId,
          name: ref.nameSnapshot,
          repoPath: ref.repoPath,
          mountedPath: ref.mountedPath,
          isGitRepo: true,
          ...(currentBranch !== undefined ? { currentBranch } : {}),
          branches,
          ...(ref.worktree !== undefined
            ? { worktreePath: ref.worktree.path, worktreeBranch: ref.worktree.branch }
            : {}),
          exists,
        }
      }
    }))
  }

  /**
   * Enable worktree mode for a requirement's projects with Saga rollback compensation:
   * - Non-Git projects keep their original directory mount.
   * - Rejects when target branch is already checked out in main repo or returned as main repo path (409).
   * - Tracks `newlyCreatedPaths` (only `reused === false`); on any mid-flight failure, rolls back
   *   newly created worktrees in reverse order with `force: true` without ever touching reused worktrees.
   */
  async enableForProjects(input: {
    projects: readonly RequirementProjectRef[]
    branchName: string
    baseBranches?: Record<string, string>
  }): Promise<{
    projects: RequirementProjectRef[]
    warnings: HubWarning[]
  }> {
    const svc = this.requireService()
    const branch = input.branchName.trim()
    if (branch === '') {
      throw new HubDomainError('bad-request', 400, 'Worktree branch name must not be empty', {
        field: 'branchName',
      })
    }

    const warnings: HubWarning[] = []
    const nextProjects: RequirementProjectRef[] = []
    const newlyCreatedPaths: string[] = []

    const rollbackNewlyCreated = async (): Promise<{
      rolledBackPaths: string[]
      rollbackFailures: Array<{ worktreePath: string; error: string }>
    }> => {
      const rolledBackPaths: string[] = []
      const rollbackFailures: Array<{ worktreePath: string; error: string }> = []

      for (let i = newlyCreatedPaths.length - 1; i >= 0; i -= 1) {
        const worktreePath = newlyCreatedPaths[i]!
        try {
          const res = await svc.removeWorktree({ worktreePath, force: true })
          if (res.removed) {
            rolledBackPaths.push(worktreePath)
          } else {
            rollbackFailures.push({
              worktreePath,
              error: 'removeWorktree returned removed=false during rollback',
            })
          }
        } catch (rollbackError: unknown) {
          rollbackFailures.push({
            worktreePath,
            error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          })
        }
      }

      if (rollbackFailures.length > 0) {
        this.ctx.logger?.warn?.(
          `[workspace-hub] Worktree Saga rollback encountered ${rollbackFailures.length} failure(s): ${JSON.stringify(rollbackFailures)}`,
        )
      }

      return { rolledBackPaths, rollbackFailures }
    }

    for (const ref of input.projects) {
      if (ref.worktree !== undefined) {
        nextProjects.push(ref)
        continue
      }

      try {
        const repoInfo = await svc.inspectRepo(ref.repoPath)
        if (!repoInfo.isGitRepo) {
          warnings.push({
            code: 'worktree-non-git-skipped',
            params: { projectName: ref.nameSnapshot },
            message: `Project "${ref.nameSnapshot}" is not a Git repository; kept its original directory.`,
          })
          nextProjects.push(ref)
          continue
        }

        const baseBranch = input.baseBranches?.[ref.projectId]?.trim() || repoInfo.currentBranch || 'main'
        if (repoInfo.currentBranch === branch) {
          throw new HubDomainError(
            'worktree-branch-conflict',
            409,
            `子项目「${ref.nameSnapshot}」的主仓库当前已检出分支 "${branch}"，请更换需求分支名以免与主仓冲突`,
            { projectId: ref.projectId, repoPath: ref.repoPath, branch },
          )
        }

        const ensured = await svc.ensureWorktree({
          repoPath: ref.repoPath,
          branch,
          baseBranch,
          registerWorkspace: false,
        })

        // Hard safety guard: never accept main repo path masquerading as an isolated worktree.
        if (pathsEqual(ensured.worktreePath, ref.repoPath)) {
          throw new HubDomainError(
            'worktree-branch-conflict',
            409,
            `子项目「${ref.nameSnapshot}」的分支 "${branch}" 已由主仓占用，拒绝将主仓路径作为隔离工作树挂载`,
            { projectId: ref.projectId, repoPath: ref.repoPath, branch },
          )
        }

        const normalizedWt = normalizePath(ensured.worktreePath)
        if (!ensured.reused) {
          newlyCreatedPaths.push(normalizedWt)
        }

        nextProjects.push({
          ...ref,
          mountedPath: normalizedWt,
          worktree: {
            path: normalizedWt,
            branch: ensured.branch,
            baseBranch,
            createdByHub: !ensured.reused,
          },
        })
      } catch (error: unknown) {
        const { rolledBackPaths, rollbackFailures } = await rollbackNewlyCreated()
        const sagaDetails: Record<string, unknown> = {
          failedProjectId: ref.projectId,
          failedRepoPath: ref.repoPath,
          branch,
          rolledBackPaths,
          ...(rollbackFailures.length > 0 ? { rollbackFailures } : {}),
        }

        if (isHubDomainError(error)) {
          throw new HubDomainError(
            error.code,
            error.httpStatus,
            error.message,
            { ...(error.details ?? {}), ...sagaDetails },
          )
        }

        const message = error instanceof Error ? error.message : String(error)
        if (isBranchConflictError(error)) {
          throw new HubDomainError('worktree-branch-conflict', 409, message, sagaDetails)
        }
        throw new HubDomainError('internal-error', 500, message, sagaDetails)
      }
    }

    return { projects: nextProjects, warnings }
  }

  /**
   * Inspect all worktrees attached to a requirement prior to clean-up.
   */
  async inspectForClean(req: Requirement): Promise<WorktreeInspectItem[]> {
    const svc = this.requireService()
    return Promise.all(req.projects.map(async (ref): Promise<WorktreeInspectItem> => {
      if (ref.worktree === undefined) {
        return {
          projectId: ref.projectId,
          name: ref.nameSnapshot,
          repoPath: ref.repoPath,
          mountedPath: ref.mountedPath,
          isGitRepo: false,
          branches: [],
        }
      }

      const inspected = await svc.inspectWorktree(ref.worktree.path)
      const uncommittedCount = inspected.uncommittedCount ?? inspected.dirty ?? 0
      const aheadCount = inspected.aheadCount ?? inspected.ahead

      return {
        projectId: ref.projectId,
        name: ref.nameSnapshot,
        repoPath: ref.repoPath,
        mountedPath: ref.mountedPath,
        isGitRepo: true,
        branches: [],
        worktreePath: ref.worktree.path,
        worktreeBranch: inspected.branch ?? ref.worktree.branch,
        exists: inspected.exists,
        uncommittedCount,
        ...(aheadCount !== undefined ? { aheadCount } : {}),
        ...(inspected.inProgressOp !== undefined ? { inProgressOp: inspected.inProgressOp } : {}),
        ...(inspected.conflicted !== undefined ? { conflicted: inspected.conflicted } : {}),
      }
    }))
  }

  /**
   * Clean all requirement worktrees (preserving local branches) and revert each project back to `repoPath`.
   */
  async cleanForRequirement(
    req: Requirement,
    options: { force?: boolean } = {},
  ): Promise<{
    projects: RequirementProjectRef[]
    removedPaths: string[]
    warnings: HubWarning[]
  }> {
    const svc = this.requireService()
    const removedPaths: string[] = []
    const warnings: HubWarning[] = []
    const nextProjects: RequirementProjectRef[] = []

    // Atomic pre-check when force is not set: refuse before removing any worktree if any is dirty/conflicted.
    if (options.force !== true) {
      const worktreeRefs = req.projects.filter(ref => ref.worktree !== undefined)
      const dirtyProjects: Array<{ projectId: string; name: string; uncommittedCount: number; conflicted: boolean; inProgressOp?: string }> = []
      await Promise.all(
        worktreeRefs.map(async (ref) => {
          const wt = ref.worktree!
          try {
            const inspected = await svc.inspectWorktree(wt.path)
            if (!inspected.exists) return
            const uncommittedCount = inspected.uncommittedCount ?? inspected.dirty ?? 0
            const conflicted = inspected.conflicted === true
            if (uncommittedCount > 0 || conflicted || inspected.inProgressOp !== undefined) {
              dirtyProjects.push({
                projectId: ref.projectId,
                name: ref.nameSnapshot,
                uncommittedCount,
                conflicted,
                ...(inspected.inProgressOp !== undefined ? { inProgressOp: inspected.inProgressOp } : {}),
              })
            }
          } catch {
            // Defer unexpected inspect errors to removeWorktree.
          }
        }),
      )

      if (dirtyProjects.length > 0) {
        const names = dirtyProjects.map(item => item.name).join(', ')
        throw new HubDomainError(
          'worktree-dirty',
          409,
          `Cannot clean worktrees with uncommitted changes or conflicts (${names}); commit/stash first or retry with force.`,
          { projects: dirtyProjects },
        )
      }
    }

    for (const ref of req.projects) {
      if (ref.worktree === undefined) {
        nextProjects.push(ref)
        continue
      }

      const result = await svc.removeWorktree({
        worktreePath: ref.worktree.path,
        ...(options.force === true ? { force: true } : {}),
      })
      if (result.removed) {
        removedPaths.push(ref.worktree.path)
      } else {
        warnings.push({
          code: 'worktree-already-absent',
          params: { path: ref.worktree.path },
          message: `Worktree "${ref.worktree.path}" was already absent or could not be removed.`,
        })
      }

      nextProjects.push({
        projectId: ref.projectId,
        nameSnapshot: ref.nameSnapshot,
        repoPath: ref.repoPath,
        mountedPath: ref.repoPath,
      })
    }

    return { projects: nextProjects, removedPaths, warnings }
  }
}

// ---- Multi-directory linked worktree Sandbox `.git` write grant ----

/**
 * Resolve the shared common `.git` directory for a linked Git worktree path.
 * Returns `undefined` when `worktreePath` is not a linked worktree.
 */
export async function resolveLinkedWorktreeCommonGitDir(worktreePath: string): Promise<string | undefined> {
  const dotGitPath = join(worktreePath, '.git')
  let dotGitStat
  try {
    dotGitStat = await stat(dotGitPath)
  } catch {
    return undefined
  }
  if (!dotGitStat.isFile()) return undefined

  let content: string
  try {
    content = await readFile(dotGitPath, 'utf8')
  } catch {
    return undefined
  }

  const match = GITDIR_POINTER_RE.exec(content)
  if (match === null) return undefined
  const rawGitDir = match[1]!.trim()
  const resolvedGitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(worktreePath, rawGitDir)

  // Prefer reading `<gitdir>/commondir` (standard Git linked worktree metadata).
  try {
    const commonRel = (await readFile(join(resolvedGitDir, 'commondir'), 'utf8')).trim()
    if (commonRel !== '') {
      return resolve(resolvedGitDir, commonRel)
    }
  } catch {
    // Fall back to inferring parent `<repo>/.git` from `<repo>/.git/worktrees/<name>`.
  }

  const parent = dirname(resolvedGitDir)
  if (parent.endsWith('/worktrees') || parent.endsWith('\\worktrees')) {
    return dirname(parent)
  }
  return resolvedGitDir
}

export function isRestrictedSandboxPolicy(resolved: unknown): boolean {
  if (typeof resolved !== 'object' || resolved === null) return false
  const rec = resolved as Record<string, unknown>
  if (rec.enabled === false || rec.fullAccess === true || rec.unrestricted === true) return false
  for (const field of ['mode', 'type', 'kind', 'preset', 'sandboxMode']) {
    const val = rec[field]
    if (typeof val === 'string' && RESTRICTED_SANDBOX_MODES.has(val.trim().toLowerCase())) {
      return true
    }
  }
  return false
}

/**
 * Grant `<repo>/.git` writable roots to a session for every linked worktree directory
 * in `candidateDirs`, deduplicating against `sandboxPolicy.resolve().additionalWritableRoots`.
 */
export async function grantLinkedWorktreeSandboxRootsForDirs(
  sandboxPolicy: DshSandboxPolicyLike,
  session: object,
  candidateDirs: readonly string[],
): Promise<Array<() => void>> {
  const disposers: Array<() => void> = []
  if (candidateDirs.length === 0) return disposers

  const existingRoots = new Set<string>()
  try {
    const resolved = sandboxPolicy.resolve?.({ session })
    for (const root of resolved?.additionalWritableRoots ?? []) {
      existingRoots.add(pathCompareKey(root))
    }
  } catch {
    // Ignore resolve errors; still proceed with local dedup.
  }

  const seenDirs = new Set<string>()
  for (const dir of candidateDirs) {
    const dirKey = pathCompareKey(dir)
    if (dirKey === '' || seenDirs.has(dirKey)) continue
    seenDirs.add(dirKey)

    const commonGitDir = await resolveLinkedWorktreeCommonGitDir(dir)
    if (commonGitDir === undefined) continue
    const key = pathCompareKey(commonGitDir)
    if (existingRoots.has(key)) continue
    existingRoots.add(key)
    disposers.push(sandboxPolicy.registerWritableRoot(session, commonGitDir))
  }

  return disposers
}

/**
 * Grant `<repo>/.git` writable roots to sessions running in a worktree-mode requirement.
 */
export async function grantRequirementWorktreeSandboxRoots(
  sandboxPolicy: DshSandboxPolicyLike,
  session: object,
  requirement: Requirement,
): Promise<Array<() => void>> {
  if (!requirement.worktreeMode.enabled) return []
  const worktreeDirs = requirement.projects
    .filter(project => project.worktree !== undefined)
    .map(project => project.worktree!.path)
  return grantLinkedWorktreeSandboxRootsForDirs(sandboxPolicy, session, worktreeDirs)
}

/**
 * Install the linked worktree `.git` common-dir sandbox write grant hook on the host context.
 * Resolves linked worktree directories directly from the session's DSH workspace resources
 * (and session cwd) so coordinator, task, project-focus, and derived sessions all receive grants.
 */
export function installWorktreeSandboxAccess(
  ctx: DshHostContextLike,
  onWarning?: (msg: string) => void,
): () => void {
  const disposersBySession = new Map<string, Array<() => void>>()
  const warn = onWarning ?? ((msg: string) => ctx.logger?.warn?.(`[workspace-hub] ${msg}`))

  const disposeSession = (sessionId: string): void => {
    const list = disposersBySession.get(sessionId)
    if (list === undefined) return
    disposersBySession.delete(sessionId)
    for (const fn of list) {
      try {
        fn()
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  const offCreated = ctx.on('agent/created', async (payload: unknown) => {
    const p = payload as { agent?: { id?: string; session?: { header?: { cwd?: string } } } } | undefined
    const sessionId = p?.agent?.id
    const session = p?.agent?.session
    if (sessionId === undefined || session === undefined) return

    const sandboxPolicy = ctx.get('sandboxPolicy') as DshSandboxPolicyLike | undefined
    if (sandboxPolicy === undefined) return

    const candidateDirs: string[] = []
    const ws = ctx.workspaceRegistry.resolveBySession(sessionId)
    if (ws !== undefined) {
      const env = ctx.workspaceRegistry.environments.get(ws.defaultEnvironmentId)
      for (const res of env?.resources ?? []) {
        candidateDirs.push(res.path)
      }
    }
    if (typeof session.header?.cwd === 'string' && session.header.cwd.trim() !== '') {
      candidateDirs.push(session.header.cwd)
    }
    if (candidateDirs.length === 0) return

    try {
      disposeSession(sessionId)
      const grants = await grantLinkedWorktreeSandboxRootsForDirs(sandboxPolicy, session, candidateDirs)
      if (grants.length > 0) disposersBySession.set(sessionId, grants)
    } catch (error: unknown) {
      warn(`Failed to grant worktree sandbox .git roots for session ${sessionId}: ${String(error)}`)
    }
  })

  const offDisposed = ctx.on('agent/disposed', (payload: unknown) => {
    const p = payload as { agent?: { id?: string } } | undefined
    if (p?.agent?.id !== undefined) disposeSession(p.agent.id)
  })

  return () => {
    offCreated()
    offDisposed()
    for (const sessionId of [...disposersBySession.keys()]) {
      disposeSession(sessionId)
    }
  }
}

/**
 * Detect whether the current Windows host runs under a restricted sandbox policy
 * (`workspace-write` / `read-only`) where linked worktree `.git` writes may require user awareness.
 */
export function isWindowsSandboxRestricted(
  ctx: DshHostContextLike,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false
  const sandboxPolicy = ctx.get('sandboxPolicy') as DshSandboxPolicyLike | undefined
  if (sandboxPolicy?.resolve === undefined) return false

  try {
    const sessions = ctx.get('sessions') as DshSessionStoreLike | undefined
    let probeSession: object | undefined
    for (const ws of ctx.workspaceRegistry.list()) {
      for (const sid of ws.sessionIds) {
        const live = sessions?.get(sid)
        if (live !== undefined) {
          probeSession = live
          break
        }
      }
      if (probeSession !== undefined) break
    }
    return isRestrictedSandboxPolicy(sandboxPolicy.resolve({ session: probeSession ?? {} }))
  } catch {
    return false
  }
}
