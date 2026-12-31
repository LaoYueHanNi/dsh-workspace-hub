import { isAbsolute, relative, resolve } from 'node:path'
import { HubDomainError } from './errors.ts'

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
