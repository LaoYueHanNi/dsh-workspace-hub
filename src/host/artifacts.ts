import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { extractMermaidBlocks } from '../shared/mermaid.ts'
import { normalizePath } from '../shared/naming.ts'
import type { ArtifactEntry, PlanDiagramEntry, Requirement } from '../shared/types.ts'
import type { ArtifactsServiceLike } from './contracts.ts'
import { HubDomainError } from './errors.ts'
import { resolvePathWithinRoot } from './path-utils.ts'

const IGNORED_ENTRIES = new Set(['.git', 'node_modules', '.DS_Store', '.dsh', '.workspace-hub'])
const MAX_PREVIEW_BYTES = 512 * 1024
const MAX_SCAN_DEPTH = 2

function getErrorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

async function scanDirectory(
  rootDir: string,
  currentDir: string,
  depth: number,
): Promise<ArtifactEntry[]> {
  let dirEntries
  try {
    dirEntries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return []
  }

  const results: ArtifactEntry[] = []
  for (const dirent of dirEntries) {
    if (IGNORED_ENTRIES.has(dirent.name)) continue
    const absPath = join(currentDir, dirent.name)
    let relativePath: string
    try {
      relativePath = resolvePathWithinRoot(rootDir, absPath).relativePath
    } catch {
      continue
    }

    let fileStat
    try {
      fileStat = await stat(absPath)
    } catch {
      continue
    }

    if (dirent.isDirectory()) {
      const children = depth < MAX_SCAN_DEPTH
        ? await scanDirectory(rootDir, absPath, depth + 1)
        : []
      results.push({
        name: dirent.name,
        relativePath,
        absolutePath: normalizePath(absPath),
        isDirectory: true,
        updatedAt: Math.round(fileStat.mtimeMs),
        children,
      })
    } else if (dirent.isFile()) {
      results.push({
        name: dirent.name,
        relativePath,
        absolutePath: normalizePath(absPath),
        isDirectory: false,
        size: fileStat.size,
        updatedAt: Math.round(fileStat.mtimeMs),
        ...(relativePath === 'AGENTS.md' ? { managed: true } : {}),
      })
    }
  }

  results.sort((a, b) => {
    if (a.managed !== b.managed) return a.managed ? -1 : 1
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return results
}

function collectCandidateFiles(entries: readonly ArtifactEntry[], out: ArtifactEntry[] = []): ArtifactEntry[] {
  for (const entry of entries) {
    if (entry.isDirectory) {
      if (entry.children !== undefined) collectCandidateFiles(entry.children, out)
    } else {
      const lower = entry.name.toLowerCase()
      if (lower.endsWith('.mmd') || lower.endsWith('.mermaid') || lower.endsWith('.md')) {
        out.push(entry)
      }
    }
  }
  return out
}

async function readPrefixUtf8(filePath: string, maxBytes: number): Promise<string> {
  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(maxBytes)
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

/**
 * Requirement artifact browsing, bounded preview reading, creation, and static Mermaid diagram discovery.
 */
export class ArtifactsService implements ArtifactsServiceLike {
  async listArtifacts(req: Requirement): Promise<ArtifactEntry[]> {
    return scanDirectory(req.dirPath, req.dirPath, 0)
  }

  async discoverDiagrams(
    req: Requirement,
    artifacts?: readonly ArtifactEntry[],
  ): Promise<PlanDiagramEntry[]> {
    const entries = artifacts ?? await this.listArtifacts(req)
    const diagrams: PlanDiagramEntry[] = []
    const seenSources = new Set<string>()

    const inspectFile = async (relativePath: string, registered: boolean, fallbackTitle?: string): Promise<void> => {
      let resolved
      try {
        resolved = resolvePathWithinRoot(req.dirPath, relativePath)
      } catch {
        return
      }
      let content: string
      try {
        const info = await stat(resolved.absolutePath)
        if (!info.isFile() || info.size > MAX_PREVIEW_BYTES) return
        content = await readFile(resolved.absolutePath, 'utf8')
      } catch {
        return
      }

      const blocks = extractMermaidBlocks(content, resolved.relativePath)
      for (const block of blocks) {
        const dedupKey = `${resolved.relativePath}#${block.index}`
        if (seenSources.has(dedupKey)) continue
        seenSources.add(dedupKey)
        const baseTitle = fallbackTitle ?? block.title ?? resolved.relativePath
        const displayTitle = blocks.length > 1 ? `${baseTitle} #${block.index + 1}` : baseTitle
        diagrams.push({
          id: dedupKey,
          relativePath: resolved.relativePath,
          absolutePath: normalizePath(resolved.absolutePath),
          title: displayTitle,
          kind: block.kind,
          source: block.source,
          registered,
        })
      }
    }

    for (const ref of req.planArtifacts) {
      await inspectFile(ref.relativePath, true, ref.title)
    }

    for (const file of collectCandidateFiles(entries)) {
      if (file.managed) continue
      await inspectFile(file.relativePath, false)
    }

    return diagrams
  }

  async listArtifactsAndDiagrams(
    req: Requirement,
  ): Promise<{ artifacts: ArtifactEntry[]; diagrams: PlanDiagramEntry[] }> {
    const artifacts = await this.listArtifacts(req)
    const diagrams = await this.discoverDiagrams(req, artifacts)
    return { artifacts, diagrams }
  }

  async readArtifact(
    req: Requirement,
    relativePath: string,
  ): Promise<{ relativePath: string; absolutePath: string; content: string; truncated: boolean }> {
    const resolved = resolvePathWithinRoot(req.dirPath, relativePath)
    let info
    try {
      info = await stat(resolved.absolutePath)
    } catch (error: unknown) {
      if (getErrorCode(error) === 'ENOENT') {
        throw new HubDomainError('not-found', 404, `Artifact "${relativePath}" not found`, {
          relativePath,
        })
      }
      throw error
    }

    if (!info.isFile()) {
      throw new HubDomainError('bad-request', 400, `Artifact "${relativePath}" is not a regular file`, {
        relativePath,
      })
    }

    const truncated = info.size > MAX_PREVIEW_BYTES
    const content = truncated
      ? await readPrefixUtf8(resolved.absolutePath, MAX_PREVIEW_BYTES)
      : await readFile(resolved.absolutePath, 'utf8')

    return {
      relativePath: resolved.relativePath,
      absolutePath: normalizePath(resolved.absolutePath),
      content,
      truncated,
    }
  }

  async createArtifact(
    req: Requirement,
    relativePath: string,
    initialContent?: string,
    options?: { overwrite?: boolean },
  ): Promise<ArtifactEntry> {
    const trimmed = relativePath.trim()
    if (trimmed === '') {
      throw new HubDomainError('bad-request', 400, 'Artifact filename must not be empty')
    }

    const overwrite = options?.overwrite === true
    const normalizedTarget = overwrite || /\.[A-Za-z0-9]+$/.test(trimmed) ? trimmed : `${trimmed}.md`
    const resolved = resolvePathWithinRoot(req.dirPath, normalizedTarget)

    if (
      resolved.relativePath === ''
      || resolved.relativePath === '.workspace-hub'
      || resolved.relativePath.startsWith('.workspace-hub/')
      || (overwrite && resolved.relativePath === 'AGENTS.md')
    ) {
      throw new HubDomainError('bad-request', 400, `Artifact path "${relativePath}" targets a reserved location`, {
        relativePath,
      })
    }

    if (!overwrite) {
      try {
        await stat(resolved.absolutePath)
        throw new HubDomainError('bad-request', 400, `Artifact "${resolved.relativePath}" already exists`, {
          relativePath: resolved.relativePath,
        })
      } catch (error: unknown) {
        if (error instanceof HubDomainError) throw error
        if (getErrorCode(error) !== 'ENOENT') throw error
      }
    }

    await mkdir(dirname(resolved.absolutePath), { recursive: true })
    const defaultBody = initialContent !== undefined
      ? initialContent
      : resolved.relativePath.toLowerCase().endsWith('.mmd')
        ? 'flowchart LR\n  A[Start] --> B[End]\n'
        : `# ${resolved.relativePath.replace(/\.[^.]+$/, '')}\n\n`
    await writeFile(resolved.absolutePath, defaultBody, 'utf8')
    const info = await stat(resolved.absolutePath)
    const name = resolved.relativePath.split('/').pop() ?? resolved.relativePath

    return {
      name,
      relativePath: resolved.relativePath,
      absolutePath: normalizePath(resolved.absolutePath),
      isDirectory: false,
      size: info.size,
      updatedAt: Math.round(info.mtimeMs),
    }
  }
}
