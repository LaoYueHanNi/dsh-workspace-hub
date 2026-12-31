import { readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type {
  GitWorktreeBridgeService,
  ProductPanel,
  RegisteredProject,
  Requirement,
  RequirementProjectRef,
  WorktreeInspectItem,
} from '../types.ts'
import type { StoreManager } from '../store.ts'
import { normalizePath, pathCompareKey, pathsEqual } from '../utils/path.ts'

const GITDIR_POINTER_RE = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m

export interface WorktreeBridgeOptions {
  getService: () => GitWorktreeBridgeService | undefined
  onWarning?: (message: string) => void
}

export class WorktreeServiceUnavailableError extends Error {
  constructor() {
    super('需要安装或升级 @laoyuehanni/dsh-git-worktree（apiVersion: 1）以启用工作树开发模式')
    this.name = 'WorktreeServiceUnavailableError'
  }
}

export class WorktreeBridge {
  constructor(private readonly options: WorktreeBridgeOptions) {}

  getService(): GitWorktreeBridgeService | undefined {
    const svc = this.options.getService()
    if (svc !== undefined && svc.apiVersion === 1) return svc
    return undefined
  }

  isAvailable(): boolean {
    return this.getService() !== undefined
  }

  private requireService(): GitWorktreeBridgeService {
    const svc = this.getService()
    if (svc === undefined) throw new WorktreeServiceUnavailableError()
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
      if (targetBranch !== undefined && targetBranch !== '') {
        for (const other of input.allRequirements) {
          if (other.id === input.currentRequirementId) continue
          const match = other.projects.find(
            ref => pathsEqual(ref.repoPath, project.path) && ref.worktree?.branch === targetBranch,
          )
          if (match !== undefined) {
            occupiedByRequirement = { requirementId: other.id, title: other.title }
            break
          }
        }
      }

      return {
        projectId: project.id,
        name: project.name,
        repoPath: normalizePath(project.path),
        mountedPath: normalizePath(project.path),
        isGitRepo: repoInfo.isGitRepo,
        ...(repoInfo.currentBranch !== undefined ? { currentBranch: repoInfo.currentBranch } : {}),
        branches: repoInfo.branches ?? [],
        ...(occupiedByRequirement !== undefined ? { occupiedByRequirement } : {}),
      }
    }))
  }

  /**
   * Enable worktree mode for a requirement's projects:
   * - Non-Git projects keep their original directory mount.
   * - Rejects when `ensureWorktree` returns the main repository path (branch occupied by main worktree).
   */
  async enableForProjects(input: {
    projects: readonly RequirementProjectRef[]
    branchName: string
    baseBranches?: Record<string, string>
  }): Promise<{
    projects: RequirementProjectRef[]
    warnings: string[]
  }> {
    const svc = this.requireService()
    const branch = input.branchName.trim()
    if (branch === '') throw new Error('Worktree branch name must not be empty')

    const warnings: string[] = []
    const nextProjects: RequirementProjectRef[] = []

    for (const ref of input.projects) {
      if (ref.worktree !== undefined) {
        nextProjects.push(ref)
        continue
      }

      const repoInfo = await svc.inspectRepo(ref.repoPath)
      if (!repoInfo.isGitRepo) {
        nextProjects.push(ref)
        continue
      }

      const baseBranch = input.baseBranches?.[ref.projectId]?.trim() || repoInfo.currentBranch || 'main'
      if (repoInfo.currentBranch === branch) {
        throw new Error(
          `子项目「${ref.nameSnapshot}」的主仓库当前已检出分支 "${branch}"，请更换需求分支名以免与主仓冲突`,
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
        throw new Error(
          `子项目「${ref.nameSnapshot}」的分支 "${branch}" 已由主仓占用，拒绝将主仓路径作为隔离工作树挂载`,
        )
      }

      const normalizedWt = normalizePath(ensured.worktreePath)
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
    warnings: string[]
  }> {
    const svc = this.requireService()
    const removedPaths: string[] = []
    const warnings: string[] = []
    const nextProjects: RequirementProjectRef[] = []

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
        warnings.push(`Worktree "${ref.worktree.path}" was already absent or could not be removed.`)
      }

      const restored: RequirementProjectRef = {
        projectId: ref.projectId,
        nameSnapshot: ref.nameSnapshot,
        repoPath: ref.repoPath,
        mountedPath: ref.repoPath,
      }
      nextProjects.push(restored)
    }

    return { projects: nextProjects, removedPaths, warnings }
  }
}

// ---- Multi-directory linked worktree Sandbox `.git` write grant ----

export interface SandboxPolicyLike {
  resolve?(request: { readonly session: object }): {
    readonly additionalWritableRoots?: readonly string[]
    readonly mode?: unknown
    readonly type?: unknown
    readonly kind?: unknown
    readonly preset?: unknown
    readonly sandboxMode?: unknown
    readonly enabled?: unknown
    readonly fullAccess?: unknown
    readonly unrestricted?: unknown
  }
  registerWritableRoot(session: object, directory: string): () => void
}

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

const RESTRICTED_SANDBOX_MODES = new Set(['workspace-write', 'read-only'])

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
 * Grant `<repo>/.git` writable roots to sessions running in a worktree-mode requirement
 * so `git add` / `git commit` inside attached linked worktrees succeed under DSH sandbox.
 */
export async function grantRequirementWorktreeSandboxRoots(
  sandboxPolicy: SandboxPolicyLike,
  session: object,
  requirement: Requirement,
): Promise<Array<() => void>> {
  const disposers: Array<() => void> = []
  if (!requirement.worktreeMode.enabled) return disposers

  const existingRoots = new Set<string>()
  try {
    const resolved = sandboxPolicy.resolve?.({ session })
    for (const root of resolved?.additionalWritableRoots ?? []) {
      existingRoots.add(pathCompareKey(root))
    }
  } catch {
    // Ignore resolve errors; still proceed with local dedup.
  }

  for (const project of requirement.projects) {
    if (project.worktree === undefined) continue
    const commonGitDir = await resolveLinkedWorktreeCommonGitDir(project.worktree.path)
    if (commonGitDir === undefined) continue
    const key = pathCompareKey(commonGitDir)
    if (existingRoots.has(key)) continue
    existingRoots.add(key)
    disposers.push(sandboxPolicy.registerWritableRoot(session, commonGitDir))
  }

  return disposers
}

export function installWorktreeSandboxGrantHook(
  host: {
    on(event: string, listener: (...args: unknown[]) => unknown): () => void
    sandboxPolicy: SandboxPolicyLike
    onWarning?: (msg: string) => void
  },
  store: StoreManager,
): () => void {
  const disposersBySession = new Map<string, Array<() => void>>()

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

  const offCreated = host.on('agent/created', async (payload: unknown) => {
    const p = payload as { agent?: { id?: string; session?: object } } | undefined
    const sessionId = p?.agent?.id
    const session = p?.agent?.session
    if (sessionId === undefined || session === undefined) return

    const snapshot = store.getSnapshot()
    const record = snapshot.sessions[sessionId]
    if (record?.scope !== 'requirement' || record.requirementId === undefined) return
    const req = snapshot.requirements.find(r => r.id === record.requirementId)
    if (req === undefined || !req.worktreeMode.enabled) return

    try {
      disposeSession(sessionId)
      const grants = await grantRequirementWorktreeSandboxRoots(host.sandboxPolicy, session, req)
      if (grants.length > 0) disposersBySession.set(sessionId, grants)
    } catch (error: unknown) {
      host.onWarning?.(`Failed to grant worktree sandbox .git roots for session ${sessionId}: ${String(error)}`)
    }
  })

  const offDisposed = host.on('agent/disposed', (payload: unknown) => {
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
