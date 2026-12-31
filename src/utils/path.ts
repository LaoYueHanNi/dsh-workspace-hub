import { isAbsolute, posix, relative, resolve, win32 } from 'node:path'
import type { RequirementProjectRef } from '../types.ts'

export type PathPlatform = 'win32' | 'posix'

export function detectPlatform(inputPath?: string): PathPlatform {
  if (inputPath !== undefined && (/^[A-Za-z]:[\\/]/.test(inputPath) || inputPath.startsWith('\\\\'))) {
    return 'win32'
  }
  return process.platform === 'win32' ? 'win32' : 'posix'
}

/**
 * Normalize a filesystem path for cross-platform comparison.
 * - Windows paths use forward slashes, uppercase drive letter, and lowercased comparison key via `pathCompareKey`.
 * - Trailing slashes are stripped except for filesystem roots (`/` or `C:/`).
 */
export function normalizePath(input: string, platform: PathPlatform = detectPlatform(input)): string {
  const trimmed = input.trim()
  if (trimmed === '') return ''
  if (platform === 'win32') {
    const normalized = win32.normalize(trimmed).replace(/\\/g, '/')
    const withDrive = /^[a-z]:\//.test(normalized)
      ? `${normalized[0]!.toUpperCase()}${normalized.slice(1)}`
      : normalized
    if (/^[A-Za-z]:\/$/.test(withDrive) || withDrive === '//') return withDrive
    return withDrive.replace(/\/+$/, '')
  }
  const normalized = posix.normalize(trimmed.replace(/\\/g, '/'))
  if (normalized === '/') return '/'
  return normalized.replace(/\/+$/, '')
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

export function slugifyBranchName(title: string, prefix = 'feat/'): string {
  const ascii = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '')
  if (ascii !== '') return `${prefix}${ascii}`
  const fallback = sanitizeDirSegment(title, 'requirement')
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return `${prefix}${fallback || 'work'}`
}

/**
 * Resolve `targetPath` relative to `rootDir` and throw if it escapes outside `rootDir`.
 */
export function resolvePathWithinRoot(rootDir: string, targetPath: string): {
  absolutePath: string
  relativePath: string
} {
  const trimmed = targetPath.trim()
  if (trimmed === '' || trimmed.includes('\0')) {
    throw new Error('Path must be a non-empty valid relative path')
  }
  const absRoot = resolve(rootDir)
  const absTarget = isAbsolute(trimmed) ? resolve(trimmed) : resolve(absRoot, trimmed)
  const rel = relative(absRoot, absTarget)
  if (rel === '' || rel === '.') {
    return { absolutePath: absTarget, relativePath: '' }
  }
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path "${targetPath}" escapes root directory "${rootDir}"`)
  }
  return {
    absolutePath: absTarget,
    relativePath: rel.replace(/\\/g, '/'),
  }
}

export function pathBasename(input: string): string {
  const normalized = normalizePath(input)
  if (normalized === '' || normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)) return normalized
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}
