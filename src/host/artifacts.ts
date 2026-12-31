import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ArtifactEntry, PlanDiagramEntry, Requirement } from '../types.ts'
import { extractMermaidBlocks } from '../utils/mermaid.ts'
import { normalizePath, resolvePathWithinRoot } from '../utils/path.ts'

const IGNORED_ENTRIES = new Set(['.git', 'node_modules', '.DS_Store', '.dsh'])
const MAX_PREVIEW_BYTES = 512 * 1024
const MAX_SCAN_DEPTH = 2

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
    const { relativePath } = resolvePathWithinRoot(rootDir, absPath)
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

export async function listRequirementArtifacts(req: Requirement): Promise<ArtifactEntry[]> {
  return scanDirectory(req.dirPath, req.dirPath, 0)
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

/**
 * Discover Mermaid `flowchart` / `gantt` diagrams in a requirement directory.
 * Priority: 1) explicitly registered `req.planArtifacts`, 2) auto-discovered `.mmd`/`.md` files.
 */
export async function discoverRequirementDiagrams(
  req: Requirement,
  artifacts?: readonly ArtifactEntry[],
): Promise<PlanDiagramEntry[]> {
  const entries = artifacts ?? await listRequirementArtifacts(req)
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

export async function readRequirementArtifact(
  req: Requirement,
  relativePath: string,
): Promise<{ relativePath: string; absolutePath: string; content: string; truncated: boolean }> {
  const resolved = resolvePathWithinRoot(req.dirPath, relativePath)
  const info = await stat(resolved.absolutePath)
  if (!info.isFile()) {
    throw new Error(`Artifact "${relativePath}" is not a regular file`)
  }
  const truncated = info.size > MAX_PREVIEW_BYTES
  const raw = await readFile(resolved.absolutePath, 'utf8')
  return {
    relativePath: resolved.relativePath,
    absolutePath: normalizePath(resolved.absolutePath),
    content: truncated ? raw.slice(0, MAX_PREVIEW_BYTES) : raw,
    truncated,
  }
}

export async function createRequirementArtifact(
  req: Requirement,
  relativePath: string,
  initialContent?: string,
): Promise<ArtifactEntry> {
  const trimmed = relativePath.trim()
  if (trimmed === '') throw new Error('Artifact filename must not be empty')
  const normalizedTarget = /\.[A-Za-z0-9]+$/.test(trimmed) ? trimmed : `${trimmed}.md`
  const resolved = resolvePathWithinRoot(req.dirPath, normalizedTarget)

  try {
    await stat(resolved.absolutePath)
    throw new Error(`Artifact "${resolved.relativePath}" already exists`)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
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
