import { describe, expect, it } from 'vitest'
import type { HubDomainEvent } from '../src/shared/types.ts'
import { DshAdapter } from '../src/host/dsh-adapter.ts'
import { HubEventBus } from '../src/host/event-bus.ts'
import { extractSenderSessionIdFromEnvelope, SessionBridge } from '../src/host/session-bridge.ts'
import { createFakeDshV2, createInMemoryRegistryStore } from './helpers/fake-dsh-v2.ts'

describe('SessionBridge V2 (taskId pass-through, envelope fallback, workspace/changes tracking, SSE events)', () => {
  it('parses Chinese handoff envelopes including sender titles containing closing corner brackets', () => {
    expect(
      extractSenderSessionIdFromEnvelope('[来自会话「模块「A」联调」(sess_parent_2)]\r\n\r\n处理边界'),
    ).toBe('sess_parent_2')
    expect(extractSenderSessionIdFromEnvelope('plain user prompt')).toBeUndefined()
  })

  it('adopts session-tools/session-created with optional taskId, prevents cross-requirement theft, and publishes session.changed', async () => {
    const fakeDsh = createFakeDshV2()
    const registry = createInMemoryRegistryStore()
    const eventBus = new HubEventBus()
    const events: HubDomainEvent[] = []
    eventBus.subscribe(ev => events.push(ev))

    const dsh = new DshAdapter(fakeDsh.ctx)
    const bridge = new SessionBridge(fakeDsh.ctx, { registry, dsh, eventBus })

    const panel = await registry.createPanel({ name: 'Weather', panelRoot: '/panels/weather' })
    const req1 = await registry.createRequirement({
      panelId: panel.id,
      title: 'Alert Push',
      dirPath: '/panels/weather/req-1',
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
    const req2 = await registry.createRequirement({
      panelId: panel.id,
      title: 'Other Req',
      dirPath: '/panels/weather/req-2',
      workspaceId: 'ws_req_2',
      projects: [],
    })

    await registry.bindSession({
      sessionId: 'sess_coord',
      scope: 'requirement',
      panelId: panel.id,
      requirementId: req1.id,
      role: 'coordinator',
      source: 'hub-ui',
      workspaceId: req1.workspaceId,
    })
    await registry.bindSession({
      sessionId: 'sess_other_coord',
      scope: 'requirement',
      panelId: panel.id,
      requirementId: req2.id,
      role: 'coordinator',
      source: 'hub-ui',
      workspaceId: req2.workspaceId,
    })

    const adopted = await bridge.handleSessionToolsCreated({
      fromSessionId: 'sess_coord',
      toSessionId: 'sess_child_1',
      workspaceId: 'ws_api_focus',
      cwd: '/repos/weather-api/src/routes',
      taskId: 'T-7',
      createdAt: Date.now(),
    })

    expect(adopted).toBe(true)
    const rec = registry.getSnapshot().sessions['sess_child_1']
    expect(rec).toMatchObject({
      sessionId: 'sess_child_1',
      requirementId: req1.id,
      role: 'derived',
      projectId: 'proj_api',
      taskId: 'T-7',
      parentSessionId: 'sess_coord',
      source: 'session-tools-event',
      workspaceId: 'ws_api_focus',
    })
    expect(events.some(e => e.kind === 'session.changed' && e.record.sessionId === 'sess_child_1')).toBe(true)

    // Single-ownership protection: another requirement cannot steal sess_child_1.
    const stolen = await bridge.handleSessionToolsCreated({
      fromSessionId: 'sess_other_coord',
      toSessionId: 'sess_child_1',
      workspaceId: req2.workspaceId,
      cwd: '/repos/weather-api',
      taskId: 'T-99',
      createdAt: Date.now(),
    })
    expect(stolen).toBe(false)
    expect(registry.getSnapshot().sessions['sess_child_1']?.requirementId).toBe(req1.id)
    expect(registry.getSnapshot().sessions['sess_child_1']?.taskId).toBe('T-7')

    // Race protection: if Channel 2a already auto-adopted a child as workspace-auto coordinator,
    // session-tools/session-created upgrades it to derived instead of leaving coordinator+taskId.
    await registry.bindSession({
      sessionId: 'sess_auto_race',
      scope: 'requirement',
      panelId: panel.id,
      requirementId: req1.id,
      role: 'coordinator',
      source: 'workspace-auto',
      workspaceId: req1.workspaceId,
    })
    const upgraded = await bridge.handleSessionToolsCreated({
      fromSessionId: 'sess_coord',
      toSessionId: 'sess_auto_race',
      workspaceId: req1.workspaceId,
      cwd: req1.dirPath,
      taskId: 'T-8',
      createdAt: Date.now(),
    })
    expect(upgraded).toBe(true)
    expect(registry.getSnapshot().sessions['sess_auto_race']).toMatchObject({
      role: 'derived',
      source: 'session-tools-event',
      parentSessionId: 'sess_coord',
      taskId: 'T-8',
    })
  })

  it('tracks workspace/changes events via session/event, upgrades envelope fallback, and emits session.removed on deletion', async () => {
    const fakeDsh = createFakeDshV2({ enableWorkspaceChanges: true })
    const registry = createInMemoryRegistryStore()
    const eventBus = new HubEventBus()
    const events: HubDomainEvent[] = []
    eventBus.subscribe(ev => events.push(ev))

    const dsh = new DshAdapter(fakeDsh.ctx)
    const bridge = new SessionBridge(fakeDsh.ctx, { registry, dsh, eventBus })
    const dispose = bridge.install()

    const panel = await registry.createPanel({ name: 'Weather', panelRoot: '/panels/weather' })
    const req = await registry.createRequirement({
      panelId: panel.id,
      title: 'Alert Push',
      dirPath: '/panels/weather/req-1',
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
    await registry.bindSession({
      sessionId: 'sess_coord',
      scope: 'requirement',
      panelId: panel.id,
      requirementId: req.id,
      role: 'coordinator',
      source: 'hub-ui',
      workspaceId: req.workspaceId,
    })

    // Envelope fallback via session/event (user/message)
    await fakeDsh.emit(
      'session/event',
      { id: 'sess_derived_env', header: { cwd: '/repos/weather-web/src' } },
      {
        type: 'user/message',
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: '[来自会话「需求统筹」(sess_coord)]\n\n完成前端改造' }],
        },
      },
    )
    // Wait briefly for async listener settlement.
    for (let i = 0; i < 20 && registry.getSnapshot().sessions['sess_derived_env'] === undefined; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    const derived = registry.getSnapshot().sessions['sess_derived_env']
    expect(derived).toMatchObject({
      requirementId: req.id,
      role: 'derived',
      projectId: 'proj_web',
      parentSessionId: 'sess_coord',
      source: 'envelope-fallback',
    })

    // workspace/changes tracking via session/event (keeps highest seq, ignores stale older seq)
    fakeDsh.setWorkspaceChangesSummary('sess_derived_env', 10, {
      turn: 2,
      cwd: '/repos/weather-web',
      total: 1,
      added: 12,
      deleted: 3,
      files: [{ path: 'src/App.tsx', display: 'src/App.tsx', added: 12, deleted: 3 }],
    })
    await fakeDsh.emit(
      'session/event',
      { id: 'sess_derived_env' },
      { type: 'workspace/changes', seq: 10, data: { turn: 2 } },
    )
    await fakeDsh.emit(
      'session/event',
      { id: 'sess_derived_env' },
      { type: 'workspace/changes', seq: 5, data: { turn: 1 } },
    )
    const latest = dsh.getLatestWorkspaceChanges('sess_derived_env')
    expect(latest?.seq).toBe(10)
    expect(latest?.turn).toBe(2)
    expect(latest?.summary.added).toBe(12)

    // Host session deletion cleans ledger and emits session.removed
    await fakeDsh.emit('workspace/session-deleted', { sessionIds: ['sess_derived_env'] })
    for (let i = 0; i < 20 && registry.getSnapshot().sessions['sess_derived_env'] !== undefined; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(registry.getSnapshot().sessions['sess_derived_env']).toBeUndefined()
    expect(
      events.some(e => e.kind === 'session.removed' && e.sessionIds.includes('sess_derived_env')),
    ).toBe(true)

    // Channel 2a: auto-adopt new host session created directly inside a requirement workspace,
    // and flip blank: false once the first ordinary user/message arrives.
    const reqWs = await fakeDsh.registry.create('/panels/weather/req-auto')
    const reqAuto = await registry.createRequirement({
      panelId: panel.id,
      title: 'Auto Adopt Req',
      dirPath: '/panels/weather/req-auto',
      workspaceId: reqWs.id,
      projects: [],
    })
    const createdAuto = await (fakeDsh.ctx.get('sessionController') as {
      create(r: { workspaceId: string }): Promise<{ sessionId: string }>
    }).create({ workspaceId: reqWs.id })

    const autoAdopted = await bridge.handleHostSessionCreated(createdAuto.sessionId, reqAuto.dirPath)
    expect(autoAdopted).toBe(true)
    expect(registry.getSnapshot().sessions[createdAuto.sessionId]).toMatchObject({
      requirementId: reqAuto.id,
      role: 'coordinator',
      source: 'workspace-auto',
    })

    const countBeforeMsg = events.filter(
      e => e.kind === 'session.changed' && e.record.sessionId === createdAuto.sessionId,
    ).length
    await fakeDsh.emit(
      'session/event',
      { id: createdAuto.sessionId, header: { cwd: reqAuto.dirPath } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: 'Hello first turn' } },
    )
    for (let i = 0; i < 20 && events.filter(e => e.kind === 'session.changed' && e.record.sessionId === createdAuto.sessionId).length === countBeforeMsg; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const activatedEv = events
      .filter(e => e.kind === 'session.changed' && e.record.sessionId === createdAuto.sessionId)
      .pop()
    expect(activatedEv?.kind === 'session.changed' ? activatedEv.runtime?.blank : undefined).toBe(false)

    dispose()
  })
})
