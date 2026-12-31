import { realpath } from 'node:fs/promises'
import type {
  DshDirectoryResource,
  DshEnvironmentLike,
  DshSessionControllerLike,
  DshSessionLike,
  DshWorkspaceLike,
  DshWorkspaceRegistryLike,
} from '../../src/host/dsh-adapter.ts'
import { normalizePath, pathCompareKey } from '../../src/utils/path.ts'

export class FakeWorkspaceActiveSessionError extends Error {
  constructor(readonly sessionId: string, readonly activity: readonly { kind: string }[]) {
    super(`Session ${sessionId} is active`)
    this.name = 'WorkspaceActiveSessionError'
  }
}

export interface FakeDshHarness {
  registry: DshWorkspaceRegistryLike
  sessionController: DshSessionControllerLike
  sessions: Map<string, DshSessionLike>
  titles: Map<string, string>
  /** Sessions whose list metadata still reports `blank: true` (no turn started). */
  blankSessions: Set<string>
  activeSessionIds: Set<string>
  unavailablePaths: Set<string>
  pinSessionIds: Set<string>
  archivedSessionIds: Set<string>
  deleteWorkspace(workspaceId: string): void
}

export function createFakeDshHarness(): FakeDshHarness {
  let wsSeq = 0
  let envSeq = 0
  let sessSeq = 0

  const workspaces = new Map<string, DshWorkspaceLike & { _title: string; _sessionIds: string[] }>()
  const environments = new Map<string, DshEnvironmentLike>()
  const sessions = new Map<string, DshSessionLike>()
  const titles = new Map<string, string>()
  const blankSessions = new Set<string>()
  const activeSessionIds = new Set<string>()
  const unavailablePaths = new Set<string>()
  const pinSessionIds = new Set<string>()
  const archivedSessionIds = new Set<string>()

  const registry: DshWorkspaceRegistryLike = {
    environments: {
      get(id) {
        return environments.get(id)
      },
      mainDirectory(id) {
        const env = environments.get(id)
        if (env === undefined || env.resources.length === 0) throw new Error(`Unknown environment ${id}`)
        return env.resources[0]!.path
      },
      async setResources(id, resources) {
        if (resources.length === 0) throw new Error('EnvironmentResourcesInvalidError: empty')
        const seen = new Set<string>()
        for (const res of resources) {
          const k = pathCompareKey(res.path)
          if (seen.has(k)) throw new Error(`EnvironmentResourcesInvalidError: duplicate ${res.path}`)
          seen.add(k)
        }
        const next: DshEnvironmentLike = {
          id,
          resources: resources.map(r => ({ kind: 'dir', path: normalizePath(r.path) })),
        }
        environments.set(id, next)
        return next
      },
      async unavailable(resources) {
        const missing: DshDirectoryResource[] = []
        for (const res of resources) {
          if (unavailablePaths.has(pathCompareKey(res.path))) {
            missing.push(res)
          }
        }
        return missing
      },
    },
    get archivedSessionIds() {
      return [...archivedSessionIds]
    },
    get pinnedSessionIds() {
      return [...pinSessionIds]
    },
    list() {
      return [...workspaces.values()]
    },
    get(id) {
      return workspaces.get(id)
    },
    async findByMainDirectory(path) {
      let target = path
      try {
        target = await realpath(path)
      } catch {
        target = path
      }
      const key = pathCompareKey(target)
      return [...workspaces.values()].filter((ws) => {
        const env = environments.get(ws.defaultEnvironmentId)
        return env !== undefined && pathCompareKey(env.resources[0]?.path ?? '') === key
      })
    },
    async create(path, title) {
      let canonical = path
      try {
        canonical = await realpath(path)
      } catch {
        canonical = path
      }
      const existing = await this.findByMainDirectory!(canonical)
      if (existing.length > 0) return existing[0]!

      const id = `ws_${++wsSeq}`
      const envId = `env_${++envSeq}`
      environments.set(envId, {
        id: envId,
        resources: [{ kind: 'dir', path: normalizePath(canonical) }],
      })

      const entry: DshWorkspaceLike & { _title: string; _sessionIds: string[] } = {
        id,
        defaultEnvironmentId: envId,
        _title: title ?? normalizePath(canonical).split('/').pop() ?? id,
        _sessionIds: [],
        get title() {
          return this._title
        },
        get sessionIds() {
          return this._sessionIds
        },
        async setTitle(nextTitle) {
          this._title = nextTitle
        },
        async attachSession(sessionId) {
          if (!this._sessionIds.includes(sessionId)) {
            this._sessionIds.unshift(sessionId)
          }
        },
        async detachSession(sessionId) {
          this._sessionIds = this._sessionIds.filter(s => s !== sessionId)
        },
      }
      workspaces.set(id, entry)
      return entry
    },
    resolveBySession(sessionId) {
      for (const ws of workspaces.values()) {
        if (ws.sessionIds.includes(sessionId)) return ws
      }
      return undefined
    },
    async archiveSession(sessionId, options) {
      if (activeSessionIds.has(sessionId) && options?.stopActivity !== true) {
        throw new FakeWorkspaceActiveSessionError(sessionId, [{ kind: 'turn' }])
      }
      archivedSessionIds.add(sessionId)
      pinSessionIds.delete(sessionId)
    },
    async unarchiveSession(sessionId) {
      archivedSessionIds.delete(sessionId)
    },
    async pinSession(sessionId) {
      if (archivedSessionIds.has(sessionId)) throw new Error('Cannot pin archived session')
      pinSessionIds.add(sessionId)
    },
  }

  const sessionController: DshSessionControllerLike = {
    async create(request) {
      if (request.workspaceId !== undefined && request.cwd !== undefined) {
        throw new Error('session.create accepts workspaceId or cwd, not both')
      }
      const ws = request.workspaceId !== undefined ? workspaces.get(request.workspaceId) : undefined
      if (request.workspaceId !== undefined && ws === undefined) {
        throw new Error(`workspace ${request.workspaceId} not found`)
      }
      const cwd = ws !== undefined ? registry.environments.mainDirectory(ws.defaultEnvironmentId) : request.cwd
      const sessionId = `sess_${++sessSeq}`
      const session: DshSessionLike = {
        id: sessionId,
        header: {
          id: sessionId,
          ...(cwd !== undefined ? { cwd } : {}),
          createdAt: Date.now(),
        },
      }
      sessions.set(sessionId, session)
      blankSessions.add(sessionId)
      if (ws !== undefined) await ws.attachSession(sessionId)
      return { sessionId }
    },
  }

  return {
    registry,
    sessionController,
    sessions,
    titles,
    blankSessions,
    activeSessionIds,
    unavailablePaths,
    pinSessionIds,
    archivedSessionIds,
    deleteWorkspace(workspaceId) {
      const ws = workspaces.get(workspaceId)
      if (ws !== undefined) {
        environments.delete(ws.defaultEnvironmentId)
        workspaces.delete(workspaceId)
      }
    },
  }
}
