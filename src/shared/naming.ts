import type {
  RepoCollisionWarning,
  Requirement,
  RequirementProjectRef,
} from './types.ts'

export type PathPlatform = 'win32' | 'posix'

function detectRuntimePlatform(): PathPlatform {
  const g = globalThis as {
    process?: { platform?: unknown }
    navigator?: { platform?: unknown; userAgent?: unknown }
  }
  if (typeof g.process?.platform === 'string') {
    return g.process.platform === 'win32' ? 'win32' : 'posix'
  }
  const navPlatform = typeof g.navigator?.platform === 'string'
    ? g.navigator.platform
    : typeof g.navigator?.userAgent === 'string'
      ? g.navigator.userAgent
      : ''
  if (/win/i.test(navPlatform)) return 'win32'
  return 'posix'
}

/** Detect path platform from explicit Windows path markers or runtime host environment (browser-safe). */
export function detectPlatform(inputPath?: string): PathPlatform {
  if (inputPath !== undefined && (/^[A-Za-z]:[\\/]/.test(inputPath) || inputPath.startsWith('\\\\'))) {
    return 'win32'
  }
  return detectRuntimePlatform()
}

function collapsePathSegments(rawRest: string, isAbsolutePath: boolean): string[] {
  const stack: string[] = []
  for (const segment of rawRest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else if (!isAbsolutePath) {
        stack.push('..')
      }
      continue
    }
    stack.push(segment)
  }
  return stack
}

/**
 * Pure isomorphic path normalizer (zero `node:path` dependency, safe in browser bundles).
 * - Windows paths use forward slashes, uppercase drive letter, and case-insensitive keys via `pathCompareKey`.
 * - Trailing slashes are stripped except for filesystem roots (`/` or `C:/`).
 */
export function normalizePath(input: string, platform: PathPlatform = detectPlatform(input)): string {
  const trimmed = input.trim()
  if (trimmed === '') return ''

  const slashed = trimmed.replace(/\\/g, '/')

  if (platform === 'win32') {
    const driveAbs = /^([A-Za-z]):\/(.*)$/.exec(slashed)
    if (driveAbs !== null) {
      const drive = driveAbs[1]!.toUpperCase()
      const segments = collapsePathSegments(driveAbs[2]!, true)
      return segments.length === 0 ? `${drive}:/` : `${drive}:/${segments.join('/')}`
    }

    const driveRel = /^([A-Za-z]):(.*)$/.exec(slashed)
    if (driveRel !== null) {
      const drive = driveRel[1]!.toUpperCase()
      const segments = collapsePathSegments(driveRel[2]!, false)
      return segments.length === 0 ? `${drive}:` : `${drive}:${segments.join('/')}`
    }

    if (slashed.startsWith('//')) {
      const uncMatch = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(slashed)
      if (uncMatch !== null) {
        const host = uncMatch[1]!
        const share = uncMatch[2]!
        const segments = collapsePathSegments(uncMatch[3] ?? '', true)
        return segments.length === 0 ? `//${host}/${share}` : `//${host}/${share}/${segments.join('/')}`
      }
      const segments = collapsePathSegments(slashed.slice(2), true)
      return segments.length === 0 ? '//' : `//${segments.join('/')}`
    }

    if (slashed.startsWith('/')) {
      const segments = collapsePathSegments(slashed.slice(1), true)
      return segments.length === 0 ? '/' : `/${segments.join('/')}`
    }

    const segments = collapsePathSegments(slashed, false)
    return segments.length === 0 ? '.' : segments.join('/')
  }

  const isAbs = slashed.startsWith('/')
  const segments = collapsePathSegments(isAbs ? slashed.slice(1) : slashed, isAbs)
  if (isAbs) {
    return segments.length === 0 ? '/' : `/${segments.join('/')}`
  }
  return segments.length === 0 ? '.' : segments.join('/')
}

export function pathCompareKey(input: string, platform: PathPlatform = detectPlatform(input)): string {
  const normalized = normalizePath(input, platform)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function pathsEqual(a: string, b: string, platform: PathPlatform = detectPlatform(a || b)): boolean {
  if (a.trim() === '' || b.trim() === '') return false
  return pathCompareKey(a, platform) === pathCompareKey(b, platform)
}

/**
 * Returns true when `candidate` equals `root` or lies strictly underneath `root`
 * along a directory segment boundary (so `/repo-api` never matches `/repo`).
 */
export function isSubPathOrEqual(
  candidate: string,
  root: string,
  platform: PathPlatform = detectPlatform(root || candidate),
): boolean {
  const candKey = pathCompareKey(candidate, platform)
  const rootKey = pathCompareKey(root, platform)
  if (candKey === '' || rootKey === '') return false
  if (candKey === rootKey) return true
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return candKey.startsWith(prefix)
}

/**
 * Match a session `cwd` against a requirement's attached projects.
 * Checks `mountedPath` first, then `repoPath`, preferring the longest matching path prefix.
 */
export function matchProjectByCwd(
  cwd: string | undefined,
  projects: readonly RequirementProjectRef[],
  platform?: PathPlatform,
): string | undefined {
  if (cwd === undefined || cwd.trim() === '' || projects.length === 0) return undefined
  const effectivePlatform = platform ?? detectPlatform(cwd)

  let best: { projectId: string; len: number; fromMounted: boolean } | undefined

  const consider = (projectId: string, candidateRoot: string, fromMounted: boolean): void => {
    if (!isSubPathOrEqual(cwd, candidateRoot, effectivePlatform)) return
    const len = pathCompareKey(candidateRoot, effectivePlatform).length
    if (
      best === undefined
      || len > best.len
      || (len === best.len && fromMounted && !best.fromMounted)
    ) {
      best = { projectId, len, fromMounted }
    }
  }

  for (const project of projects) {
    consider(project.projectId, project.mountedPath, true)
    consider(project.projectId, project.repoPath, false)
  }
  return best?.projectId
}

/**
 * Sanitize an arbitrary title or segment into a safe single directory name across POSIX & Windows.
 */
export function sanitizeDirSegment(raw: string, fallback = 'requirement'): string {
  const cleaned = raw
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 80)
    .replace(/[.\s-]+$/g, '')
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback
  // Guard Windows reserved device names.
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    return `${cleaned}-dir`
  }
  return cleaned
}

export function formatLocalDate(now: Date = new Date()): string {
  const year = String(now.getFullYear())
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function buildDefaultRequirementDirName(title: string, now: Date = new Date()): string {
  return `${formatLocalDate(now)}-${sanitizeDirSegment(title, 'req')}`
}

export function slugifyBranchName(title: string, prefix?: string): string {
  const effectivePrefix = prefix ?? (/(?:修复|缺陷|故障|问题|bug|fix|hotfix)/i.test(title) ? 'fix/' : 'feat/')
  const ascii = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '')
  if (ascii !== '') return `${effectivePrefix}${ascii}`
  const fallback = sanitizeDirSegment(title, 'requirement')
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return `${effectivePrefix}${fallback || 'work'}`
}

/**
 * Truncate a path from the middle while preserving the trailing segments (repo/file name).
 */
export function formatPathCompact(input: string, maxChars = 34): string {
  const normalized = normalizePath(input)
  if (normalized.length <= maxChars) return normalized
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length >= 2) {
    const tail2 = `…/${parts.slice(-2).join('/')}`
    if (tail2.length <= maxChars) return tail2
  }
  const tail1 = parts.length >= 1 ? `…/${parts[parts.length - 1]}` : normalized
  if (tail1.length <= maxChars) return tail1
  const keepHead = Math.max(4, Math.floor((maxChars - 1) * 0.35))
  const keepTail = Math.max(6, maxChars - 1 - keepHead)
  return `${normalized.slice(0, keepHead)}…${normalized.slice(-keepTail)}`
}

export function pathBasename(input: string, platform: PathPlatform = detectPlatform(input)): string {
  const normalized = normalizePath(input, platform)
  if (normalized === '' || normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)) return normalized
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

/**
 * Detect active main-repository mount collisions across `in_progress` and `in_review` requirements.
 * Emits a warning whenever `>= 2` requirements concurrently mount the same normalized `repoPath`
 * without Worktree isolation.
 */
export function computeRepoCollisions(
  requirements: readonly Requirement[],
  options?: { nonGitRepoKeys?: ReadonlySet<string> },
): RepoCollisionWarning[] {
  const nonGitRepoKeys = options?.nonGitRepoKeys
  const byRepoKey = new Map<string, { repoPath: string; projectName: string; requirementIds: string[]; seenReqs: Set<string> }>()

  for (const req of requirements) {
    if (req.status !== 'in_progress' && req.status !== 'in_review') continue
    for (const project of req.projects) {
      if (project.worktree !== undefined) continue
      if (!pathsEqual(project.mountedPath, project.repoPath)) continue

      const normalizedRepo = normalizePath(project.repoPath)
      if (normalizedRepo === '') continue
      const key = pathCompareKey(normalizedRepo)
      if (nonGitRepoKeys?.has(key) === true) continue

      let entry = byRepoKey.get(key)
      if (entry === undefined) {
        entry = {
          repoPath: normalizedRepo,
          projectName: project.nameSnapshot,
          requirementIds: [],
          seenReqs: new Set<string>(),
        }
        byRepoKey.set(key, entry)
      }
      if (!entry.seenReqs.has(req.id)) {
        entry.seenReqs.add(req.id)
        entry.requirementIds.push(req.id)
      }
    }
  }

  const warnings: RepoCollisionWarning[] = []
  for (const entry of byRepoKey.values()) {
    if (entry.requirementIds.length >= 2) {
      warnings.push({
        repoPath: entry.repoPath,
        projectName: entry.projectName,
        requirementIds: entry.requirementIds,
      })
    }
  }

  warnings.sort((a, b) => a.repoPath.localeCompare(b.repoPath))
  return warnings
}
