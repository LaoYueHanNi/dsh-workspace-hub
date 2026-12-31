import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractSenderSessionIdFromEnvelope, SessionBridge } from '../src/host/session-bridge.ts'
import { StoreManager } from '../src/store.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-sbridge-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('SessionBridge (real-time events + envelope fallback)', () => {
  it('parses session-tools Chinese handoff envelopes even when sender title contains closing corner bracket', () => {
    const simple = '[来自会话「需求统筹」(sess_parent_1)]\n\n请实现 API 接口'
    expect(extractSenderSessionIdFromEnvelope(simple)).toBe('sess_parent_1')

    const withBracket = '[来自会话「模块「A」联调」(sess_parent_2)]\r\n\r\n处理边界'
    expect(extractSenderSessionIdFromEnvelope(withBracket)).toBe('sess_parent_2')

    expect(extractSenderSessionIdFromEnvelope('ordinary user prompt')).toBeUndefined()
  })

  it('adopts derived sessions via Channel 1 (session-tools event) and tags projectId from explicit cwd', async () => {
    const dir = await makeTempDir()
    const store = new StoreManager({ storeDir: dir })
    await store.load()

    const panel = await store.createPanel({ name: 'Weather', panelRoot: join(dir, 'panel') })
    const req = await store.createRequirement({
      panelId: panel.id,
      title: 'Alert Push',
      dirPath: join(dir, 'panel', 'req-1'),
      workspaceId: 'ws_req_1',
      projects: [
        {
          projectId: 'proj_api',
          nameSnapshot: 'weather-api',
          repoPath: '/repos/weather-api',
          mountedPath: '/repos/weather-api/.dsh/gitworktree/feat-alert',
        },
      ],
    })

    await store.bindSession({
      sessionId: 'sess_coord',
      scope: 'requirement',
      panelId: panel.id,
      requirementId: req.id,
      role: 'coordinator',
      source: 'hub-ui',
      workspaceId: req.workspaceId,
    })

    const bridge = new SessionBridge(store, {
      on: () => () => {},
      resolveWorkspaceIdForSession: () => 'ws_other',
      getSessionCwd: () => '/repos/weather-api/src',
    })

    const adopted = await bridge.handleSessionToolsCreated({
      fromSessionId: 'sess_coord',
      toSessionId: 'sess_child_api',
      title: '[weather-api] 实现推送接口',
      workspaceId: 'ws_standalone_api',
      cwd: '/repos/weather-api/src/routes',
      createdAt: Date.now(),
    })

    expect(adopted).toBe(true)
    const child = store.getSnapshot().sessions['sess_child_api']
    expect(child).toBeDefined()
    expect(child?.requirementId).toBe(req.id)
    expect(child?.role).toBe('derived')
    expect(child?.source).toBe('session-tools-event')
    expect(child?.parentSessionId).toBe('sess_coord')
    expect(child?.projectId).toBe('proj_api')
    expect(child?.workspaceId).toBe('ws_standalone_api')

    // Single-ownership protection: another requirement cannot steal sess_child_api.
    const req2 = await store.createRequirement({
      panelId: panel.id,
      title: 'Other Req',
      dirPath: join(dir, 'panel', 'req-2'),
      workspaceId: 'ws_req_2',
      projects: [],
    })
    await store.bindSession({
      sessionId: 'sess_other_parent',
      scope: 'requirement',
      panelId: panel.id,
      requirementId: req2.id,
      role: 'coordinator',
      source: 'hub-ui',
      workspaceId: req2.workspaceId,
    })
    const stolen = await bridge.handleSessionToolsCreated({
      fromSessionId: 'sess_other_parent',
      toSessionId: 'sess_child_api',
      workspaceId: req2.workspaceId,
      cwd: '/repos/weather-api',
      createdAt: Date.now(),
    })
    expect(stolen).toBe(false)
    expect(store.getSnapshot().sessions['sess_child_api']?.requirementId).toBe(req.id)
  })

  it('auto-adopts sessions created in a requirement workspace and upgrades via Channel 2 envelope fallback', async () => {
    const dir = await makeTempDir()
    const store = new StoreManager({ storeDir: dir })
    await store.load()

    const panel = await store.createPanel({ name: 'Weather', panelRoot: join(dir, 'panel') })
    const req = await store.createRequirement({
      panelId: panel.id,
      title: 'Alert Push',
      dirPath: join(dir, 'panel', 'req-1'),
      workspaceId: 'ws_req_1',
      projects: [
        {
          projectId: 'proj_web',
          nameSnapshot: 'weather-web',
          repoPath: '/repos/weather-web',
          mountedPath: '/repos/weather-web',
        },
      ],
    })
    await store.bindSession({
      sessionId: 'sess_coord',
      scope: 'requirement',
      panelId: panel.id,
      requirementId: req.id,
      role: 'coordinator',
      source: 'hub-ui',
      workspaceId: req.workspaceId,
    })

    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const bridge = new SessionBridge(store, {
      on(event, fn) {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return () => {}
      },
      resolveWorkspaceIdForSession(sid) {
        if (sid === 'sess_auto') return req.workspaceId
        if (sid === 'sess_fallback') return 'ws_web_only'
        return undefined
      },
      getSessionCwd(sid) {
        if (sid === 'sess_fallback') return '/repos/weather-web/src'
        return req.dirPath
      },
    })
    const dispose = bridge.install()

    // Channel 2a: host session/created inside requirement workspace.
    await bridge.handleHostSessionCreated('sess_auto', req.dirPath)
    expect(store.getSnapshot().sessions['sess_auto']?.source).toBe('workspace-auto')
    expect(store.getSnapshot().sessions['sess_auto']?.role).toBe('coordinator')

    // Channel 2b: envelope fallback adopts an external workspace session and tags projectId.
    const adopted = await bridge.handleEnvelopeCandidate('sess_fallback', {
      content: [{ type: 'text', text: '[来自会话「需求统筹」(sess_coord)]\n\n完成前端预警卡片' }],
    })
    expect(adopted).toBe(true)
    const fallbackRec = store.getSnapshot().sessions['sess_fallback']
    expect(fallbackRec?.requirementId).toBe(req.id)
    expect(fallbackRec?.role).toBe('derived')
    expect(fallbackRec?.source).toBe('envelope-fallback')
    expect(fallbackRec?.parentSessionId).toBe('sess_coord')
    expect(fallbackRec?.projectId).toBe('proj_web')

    // Channel cleanup: workspace/session-deleted removes permanently deleted bindings.
    for (const fn of listeners.get('workspace/session-deleted') ?? []) {
      fn({ sessionIds: ['sess_auto'] })
    }
    // Wait for the async store mutation (disk fsync can exceed a fixed short delay under load).
    for (let i = 0; i < 100 && store.getSnapshot().sessions['sess_auto'] !== undefined; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(store.getSnapshot().sessions['sess_auto']).toBeUndefined()
    dispose()
  })
})
