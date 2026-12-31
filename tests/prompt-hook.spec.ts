import { describe, expect, it } from 'vitest'
import {
  registerNamingRulePromptHook,
  registerWorkspaceHubPromptHooks,
  resolveNamingRuleContext,
  resolveSessionMainlineContext,
} from '../src/host/prompt-hook.ts'
import { STORE_VERSION, type WorkspaceHubStore } from '../src/types.ts'

function createSampleStore(namingRule = 'Use format {{YYYY-MM-DD}}-<module>-<slug>.'): WorkspaceHubStore {
  return {
    version: STORE_VERSION,
    panels: [
      {
        id: 'panel_1',
        name: 'Weather App',
        panelRoot: '/panels/weather',
        projects: [],
        namingRule,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    requirements: [
      {
        id: 'req_1',
        panelId: 'panel_1',
        title: 'Alert',
        status: 'active',
        dirPath: '/panels/weather/2026-12-30-alert',
        workspaceId: 'ws_1',
        projects: [
          {
            projectId: 'p1',
            nameSnapshot: 'weather-web',
            repoPath: '/repos/weather-web',
            mountedPath: '/repos/weather-web',
          },
        ],
        worktreeMode: { enabled: false },
        planArtifacts: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    sessions: {
      s_disc: {
        sessionId: 's_disc',
        scope: 'panel-discussion',
        panelId: 'panel_1',
        role: 'discussion',
        source: 'hub-ui',
        boundAt: 1,
      },
      s_coord: {
        sessionId: 's_coord',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'coordinator',
        source: 'hub-ui',
        boundAt: 1,
      },
      s_focus: {
        sessionId: 's_focus',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'project-focus',
        projectId: 'p1',
        source: 'hub-ui',
        boundAt: 1,
      },
      s_derived: {
        sessionId: 's_derived',
        scope: 'requirement',
        panelId: 'panel_1',
        requirementId: 'req_1',
        role: 'derived',
        source: 'session-tools-event',
        boundAt: 1,
      },
    },
    archiveBatches: [],
  }
}

describe('prompt-hook namingRule dynamic injection', () => {
  it('injects namingRule only for panel-discussion and coordinator sessions, never for focus/derived/unbound', () => {
    const store = createSampleStore()

    const discText = resolveNamingRuleContext(store, { session: { id: 's_disc' } })
    expect(discText).toContain('面板立项与命名规则')
    expect(discText).toContain('{{YYYY-MM-DD}}-<module>-<slug>')
    expect(discText).toContain('requirement_create')

    const coordText = resolveNamingRuleContext(store, { session: { id: 's_coord' } })
    expect(coordText).toContain('面板命名规则参考')
    expect(coordText).toContain('{{YYYY-MM-DD}}-<module>-<slug>')

    expect(resolveNamingRuleContext(store, { session: { id: 's_focus' } })).toBe('')
    expect(resolveNamingRuleContext(store, { session: { id: 's_derived' } })).toBe('')
    expect(resolveNamingRuleContext(store, { session: { id: 's_unbound' } })).toBe('')
  })

  it('registers with interpolate: false and immediately reflects updated namingRule on next evaluation', () => {
    let currentStore = createSampleStore('Rule V1')
    let registeredDef: { interpolate?: boolean; text: (ctx: { session?: { id: string } }) => string } | undefined

    registerNamingRulePromptHook(
      {
        context(def) {
          registeredDef = def
          return () => {}
        },
      },
      () => currentStore,
    )

    expect(registeredDef).toBeDefined()
    expect(registeredDef!.interpolate).toBe(false)
    expect(registeredDef!.text({ session: { id: 's_disc' } })).toContain('Rule V1')

    currentStore = createSampleStore('Rule V2 {{literal}}')
    expect(registeredDef!.text({ session: { id: 's_disc' } })).toContain('Rule V2 {{literal}}')

    currentStore = createSampleStore('   ')
    expect(registeredDef!.text({ session: { id: 's_disc' } })).toBe('')
  })
})

describe('prompt-hook panel discussion mainline injection', () => {
  it('always injects the discussion mainline, even when no naming rule is configured', () => {
    const store = createSampleStore('   ')

    const discText = resolveSessionMainlineContext(store, { session: { id: 's_disc' } })
    expect(discText).toContain('面板讨论会话主线')
    expect(discText).toContain('不是编码开发会话')
    expect(discText).toContain('requirement_create')
    expect(discText).toContain('projectIds')
    expect(discText).toContain('description')
    expect(discText).toContain('planArtifacts')
    expect(discText).toContain('不要以「缺少任务编号/分支名」等理由推迟创建需求或绑定项目')

    expect(resolveSessionMainlineContext(store, { session: { id: 's_derived' } })).toBe('')
    expect(resolveSessionMainlineContext(store, { session: { id: 's_unbound' } })).toBe('')
    expect(resolveNamingRuleContext(store, { session: { id: 's_disc' } })).toBe('')

    const focusText = resolveSessionMainlineContext(store, { session: { id: 's_focus' } })
    expect(focusText).toContain('项目聚焦会话')
    expect(focusText).toContain('主目录')
    expect(focusText).toContain('weather-web')
    expect(focusText).toContain('/panels/weather/2026-12-30-alert')
    expect(focusText).toContain('不要处理需求内其他子项目')

    const coordText = resolveSessionMainlineContext(store, { session: { id: 's_coord' } })
    expect(coordText).toContain('需求统筹会话主线')
    expect(coordText).toContain('Alert')
    expect(coordText).toContain('/panels/weather/2026-12-30-alert')
    expect(coordText).toContain('session_create')
    expect(coordText).toContain('requirement_update')
    expect(coordText).toContain('不要重复创建已有需求')
  })

  it('registers the mainline and naming-rule contexts together and disposes both', () => {
    const registered: Array<{ name: string; text: (ctx: { session?: { id: string } }) => string }> = []
    const disposed: string[] = []
    const dispose = registerWorkspaceHubPromptHooks({
      context(def) {
        registered.push(def)
        return () => {
          disposed.push(def.name)
        }
      },
    }, () => createSampleStore(''))

    expect(registered.map(def => def.name)).toEqual([
      'workspace-hub/session-mainline',
      'workspace-hub/naming-rule',
    ])
    expect(registered[0]?.text({ session: { id: 's_disc' } })).toContain('requirement_create')
    expect(registered[1]?.text({ session: { id: 's_disc' } })).toBe('')

    dispose()
    expect(disposed).toHaveLength(2)
  })
})
