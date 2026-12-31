import type {
  ManagedSessionRecord,
  ManagedSessionRole,
  SessionRuntimeInfo,
} from './types.ts'

export interface SessionTreeNode {
  record: ManagedSessionRecord
  runtime?: SessionRuntimeInfo
  depth: number
  orphanParent: boolean
  children: SessionTreeNode[]
}

export interface FlattenedSessionTreeItem {
  record: ManagedSessionRecord
  runtime?: SessionRuntimeInfo
  depth: number
  hasChildren: boolean
  orphanParent: boolean
}

export interface BuildSessionTreeOptions {
  runtimeMap?: Readonly<Record<string, SessionRuntimeInfo>>
  /** When false (default), sessions with `runtimeMap[id]?.blank === true` are hidden. */
  includeBlank?: boolean
  /** When false, archived sessions (`runtimeMap[id]?.archived === true`) are excluded. Defaults to true. */
  includeArchived?: boolean
}

const ROLE_ORDER: Readonly<Record<ManagedSessionRole, number>> = {
  discussion: 0,
  coordinator: 1,
  'project-focus': 2,
  derived: 3,
}

/**
 * Single authoritative visibility check across Kanban cards, Requirement Cockpit, and Chat Panel.
 * Filters out unstarted empty draft sessions (`blank === true`).
 */
export function isVisibleSession(
  sessionId: string,
  runtimeMap: Readonly<Record<string, SessionRuntimeInfo>>,
): boolean {
  return runtimeMap[sessionId]?.blank !== true
}

/** Filter a list of session records/entries to only visible (non-blank) sessions. */
export function filterVisibleSessions<T extends { sessionId: string }>(
  items: readonly T[],
  runtimeMap: Readonly<Record<string, SessionRuntimeInfo>>,
): T[] {
  return items.filter(item => isVisibleSession(item.sessionId, runtimeMap))
}

function compareSessionRecords(a: ManagedSessionRecord, b: ManagedSessionRecord): number {
  const roleDiff = ROLE_ORDER[a.role] - ROLE_ORDER[b.role]
  if (roleDiff !== 0) return roleDiff
  if (a.boundAt !== b.boundAt) return a.boundAt - b.boundAt
  return a.sessionId.localeCompare(b.sessionId)
}

/**
 * Build a deterministic parent-child session lineage tree.
 * - Filters `blank === true` drafts by default via `isVisibleSession`.
 * - Promotes orphaned child sessions (missing/filtered parent or cycle) cleanly to top level.
 * - Sorts each sibling level deterministically by role priority, then `boundAt`, then `sessionId`.
 */
export function buildSessionTree(
  records: readonly ManagedSessionRecord[],
  options: BuildSessionTreeOptions = {},
): SessionTreeNode[] {
  const runtimeMap = options.runtimeMap ?? {}
  const includeBlank = options.includeBlank === true
  const includeArchived = options.includeArchived !== false

  const filtered = records.filter((record) => {
    if (!includeBlank && !isVisibleSession(record.sessionId, runtimeMap)) return false
    if (!includeArchived && runtimeMap[record.sessionId]?.archived === true) return false
    return true
  })

  const recordById = new Map<string, ManagedSessionRecord>()
  for (const record of filtered) {
    recordById.set(record.sessionId, record)
  }

  const childrenByParent = new Map<string, ManagedSessionRecord[]>()
  const rootRecords: ManagedSessionRecord[] = []
  const orphanIds = new Set<string>()

  const createsCycle = (childId: string, candidateParentId: string): boolean => {
    let cursor: string | undefined = candidateParentId
    const visited = new Set<string>([childId])
    while (cursor !== undefined) {
      if (visited.has(cursor)) return true
      visited.add(cursor)
      cursor = recordById.get(cursor)?.parentSessionId
    }
    return false
  }

  for (const record of filtered) {
    const parentId = record.parentSessionId
    if (
      parentId !== undefined
      && parentId !== record.sessionId
      && recordById.has(parentId)
      && !createsCycle(record.sessionId, parentId)
    ) {
      let siblings = childrenByParent.get(parentId)
      if (siblings === undefined) {
        siblings = []
        childrenByParent.set(parentId, siblings)
      }
      siblings.push(record)
    } else {
      if (parentId !== undefined) {
        orphanIds.add(record.sessionId)
      }
      rootRecords.push(record)
    }
  }

  const materialize = (record: ManagedSessionRecord, depth: number): SessionTreeNode => {
    const runtime = runtimeMap[record.sessionId]
    const rawChildren = childrenByParent.get(record.sessionId) ?? []
    rawChildren.sort(compareSessionRecords)
    const children = rawChildren.map(child => materialize(child, depth + 1))

    return {
      record,
      ...(runtime !== undefined ? { runtime } : {}),
      depth,
      orphanParent: orphanIds.has(record.sessionId),
      children,
    }
  }

  rootRecords.sort(compareSessionRecords)
  return rootRecords.map(root => materialize(root, 0))
}

/** Pre-order flatten a session lineage tree for indented list rendering. */
export function flattenSessionTree(roots: readonly SessionTreeNode[]): FlattenedSessionTreeItem[] {
  const out: FlattenedSessionTreeItem[] = []
  const walk = (node: SessionTreeNode): void => {
    out.push({
      record: node.record,
      ...(node.runtime !== undefined ? { runtime: node.runtime } : {}),
      depth: node.depth,
      hasChildren: node.children.length > 0,
      orphanParent: node.orphanParent,
    })
    for (const child of node.children) {
      walk(child)
    }
  }
  for (const root of roots) {
    walk(root)
  }
  return out
}
