import { stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { computeRepoCollisions, pathCompareKey } from '../shared/naming.ts'
import type { RepoCollisionWarning, Requirement } from '../shared/types.ts'
import { HubDomainError } from './errors.ts'

/**
 * Compute active main-repo collisions while filtering out existing on-disk non-Git directories
 * (e.g. plain documentation folders that cannot use Git Worktree isolation).
 * Non-existent paths (such as virtual paths in unit tests) are kept as-is to avoid false negatives.
 */
export async function computeGitRepoCollisions(
  requirements: readonly Requirement[],
): Promise<RepoCollisionWarning[]> {
  const raw = computeRepoCollisions(requirements)
  if (raw.length === 0) return raw

  const nonGitRepoKeys = new Set<string>()
  await Promise.all(
    raw.map(async (col) => {
      try {
        const dirInfo = await stat(col.repoPath)
        if (!dirInfo.isDirectory()) return
      } catch {
        // Directory does not exist on disk (e.g. virtual test path or unmounted drive): do not suppress.
        return
      }
      try {
        await stat(join(col.repoPath, '.git'))
      } catch {
        nonGitRepoKeys.add(pathCompareKey(col.repoPath))
      }
    }),
  )

  if (nonGitRepoKeys.size === 0) return raw
  return computeRepoCollisions(requirements, { nonGitRepoKeys })
}

/**
 * Resolve `targetPath` relative to `rootDir` on the Host filesystem and reject
 * empty paths, NUL bytes, or any traversal escaping outside `rootDir`.
 */
export function resolvePathWithinRoot(
  rootDir: string,
  targetPath: string,
): {
  absolutePath: string
  relativePath: string
} {
  const trimmedRoot = rootDir.trim()
  if (trimmedRoot === '' || trimmedRoot.includes('\0')) {
    throw new HubDomainError('bad-request', 400, 'Root directory must be a non-empty valid path', {
      rootDir,
    })
  }

  const trimmedTarget = targetPath.trim()
  if (trimmedTarget === '' || trimmedTarget.includes('\0')) {
    throw new HubDomainError('bad-request', 400, 'Path must be a non-empty valid relative path', {
      targetPath,
    })
  }

  const absRoot = resolve(trimmedRoot)
  const absTarget = isAbsolute(trimmedTarget) ? resolve(trimmedTarget) : resolve(absRoot, trimmedTarget)
  const rel = relative(absRoot, absTarget)

  if (rel === '' || rel === '.') {
    return { absolutePath: absTarget, relativePath: '' }
  }

  if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) {
    throw new HubDomainError('bad-request', 400, `Path "${targetPath}" escapes root directory "${rootDir}"`, {
      rootDir,
      targetPath,
    })
  }

  return {
    absolutePath: absTarget,
    relativePath: rel.replace(/\\/g, '/'),
  }
}
