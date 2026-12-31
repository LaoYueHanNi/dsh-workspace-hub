import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  AgentsMdSync,
  MANAGED_BEGIN,
  MANAGED_END,
  renderPanelAgentsBlock,
  renderRequirementAgentsBlock,
  upsertManagedBlock,
} from '../src/host/agents-md.ts'
import type { ProductPanel, Requirement } from '../src/shared/types.ts'

describe('V2 Slim AGENTS.md Sync', () => {
  let tempRoot: string

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'dsh-wh-v2-agents-'))
  })

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  function makePanel(panelRoot: string): ProductPanel {
    return {
      id: 'panel_core',
      name: 'Core Platform',
      panelRoot,
      projects: [
        {
          id: 'proj_api',
          name: 'backend-api',
          path: '/repos/backend-api',
          tags: ['node', 'rpc'],
          note: 'Main API service',
        },
      ],
      namingRule: 'SECRET_NAMING_RULE_NEVER_WRITE_TO_DISK: req-YYYYMMDD-<slug>',
      wipLimit: 3,
      createdAt: 1000,
      updatedAt: 1000,
    }
  }

  function makeRequirement(panelId: string, dirPath: string, status: Requirement['status'] = 'in_progress'): Requirement {
    return {
      id: 'req_auth_v2',
      panelId,
      title: 'Unified OAuth2 Flow',
      description: 'Consolidate OAuth2 across web and desktop.',
      status,
      priority: 'high',
      dirPath,
      workspaceId: 'ws_1',
      projects: [
        {
          projectId: 'proj_api',
          nameSnapshot: 'backend-api',
          repoPath: '/repos/backend-api',
          mountedPath: '/worktrees/req-auth/backend-api',
          worktree: {
            path: '/worktrees/req-auth/backend-api',
            branch: 'feat/oauth2-v2',
            baseBranch: 'main',
            createdByHub: true,
          },
        },
      ],
      worktreeMode: { enabled: true, defaultBranch: 'feat/oauth2-v2' },
      planArtifacts: [],
      createdAt: 1000,
      updatedAt: 1000,
    }
  }

  it('preserves user handwritten content outside managed markers byte-for-byte', () => {
    const header = '# My Custom Rules\n\nDo NOT touch this line.\n\n'
    const footer = '\n\n## Footer Notes\nKeep exact spacing.   \n'
    const initial = `${header}${MANAGED_BEGIN}\nold block\n${MANAGED_END}${footer}`

    const updated = upsertManagedBlock(initial, 'new slim content')
    expect(updated.status).toBe('updated')
    if (updated.status === 'updated') {
      expect(updated.content).toBe(`${header}${MANAGED_BEGIN}\nnew slim content\n${MANAGED_END}${footer}`)
    }

    const appended = upsertManagedBlock('# Existing User Doc\n', 'hello')
    expect(appended.status).toBe('appended')
    if (appended.status === 'appended') {
      expect(appended.content.startsWith('# Existing User Doc\n\n')).toBe(true)
      expect(appended.content).toContain(`${MANAGED_BEGIN}\nhello\n${MANAGED_END}\n`)
    }
  })

  it('protects user file when markers are missing one side, duplicated, or inverted', async () => {
    const cases = [
      `# Hand-written\n${MANAGED_BEGIN}\nunclosed content\n`,
      `${MANAGED_BEGIN}\na\n${MANAGED_END}\n${MANAGED_BEGIN}\nb\n${MANAGED_END}\n`,
      `${MANAGED_END}\ninverted\n${MANAGED_BEGIN}\n`,
    ]

    for (const raw of cases) {
      const res = upsertManagedBlock(raw, 'replacement')
      expect(res.status).toBe('skipped-malformed-markers')
    }

    const panelDir = join(tempRoot, 'malformed-panel')
    const panel = makePanel(panelDir)
    const sync = new AgentsMdSync()
    await sync.syncPanelAgentsMd(panel)

    const corrupted = `# Important user notes\n${MANAGED_BEGIN}\nmissing end marker\n`
    await writeFile(join(panelDir, 'AGENTS.md'), corrupted, 'utf8')

    const warnings: string[] = []
    const res = await sync.syncPanelAgentsMd(panel, msg => warnings.push(msg))
    expect(res.status).toBe('skipped-malformed-markers')
    expect(warnings).toHaveLength(1)

    // File must remain completely untouched
    expect(await readFile(join(panelDir, 'AGENTS.md'), 'utf8')).toBe(corrupted)
  })

  it('renders panelRoot/AGENTS.md without namingRule or volatile requirement statuses', async () => {
    const panelDir = join(tempRoot, 'panel-root')
    const panel = makePanel(panelDir)
    const sync = new AgentsMdSync()

    const block = renderPanelAgentsBlock(panel)
    expect(block).toContain('panel_core')
    expect(block).toContain('backend-api')
    expect(block).toContain('panel_overview')
    expect(block).toContain('task_ready')
    expect(block).not.toContain('SECRET_NAMING_RULE_NEVER_WRITE_TO_DISK')
    expect(block).not.toContain('namingRule')
    expect(block).not.toContain('进行中的需求')
    expect(block).not.toContain('in_progress')

    const res = await sync.syncPanelAgentsMd(panel)
    expect(res.status).toBe('created')
    const disk = await readFile(join(panelDir, 'AGENTS.md'), 'utf8')
    expect(disk).toContain(MANAGED_BEGIN)
    expect(disk).toContain(MANAGED_END)
    expect(disk).not.toContain('SECRET_NAMING_RULE_NEVER_WRITE_TO_DISK')
  })

  it('renders <reqDir>/AGENTS.md with tasks.jsonl tool guidance and without volatile status field', async () => {
    const panelDir = join(tempRoot, 'panel-root-2')
    const reqDir = join(panelDir, 'req-oauth2')
    const panel = makePanel(panelDir)
    const reqInProgress = makeRequirement(panel.id, reqDir, 'in_progress')
    const reqInReview = makeRequirement(panel.id, reqDir, 'in_review')
    const sync = new AgentsMdSync()

    const blockA = renderRequirementAgentsBlock(panel, reqInProgress)
    const blockB = renderRequirementAgentsBlock(panel, reqInReview)

    // Output must be identical regardless of volatile requirement status changes
    expect(blockA).toBe(blockB)
    expect(blockA).toContain('req_auth_v2')
    expect(blockA).toContain('Unified OAuth2 Flow')
    expect(blockA).toContain('feat/oauth2-v2')
    expect(blockA).toContain('.workspace-hub/tasks.jsonl')
    expect(blockA).toContain('task_ready')
    expect(blockA).toContain('task_upsert')
    expect(blockA).toContain('task_handoff')
    expect(blockA).not.toContain('需求状态')
    expect(blockA).not.toContain('in_progress')
    expect(blockA).not.toContain('in_review')

    const res = await sync.syncRequirementAgentsMd(panel, reqInProgress)
    expect(res.status).toBe('created')
    const disk = await readFile(join(reqDir, 'AGENTS.md'), 'utf8')
    expect(disk).toContain('.workspace-hub/tasks.jsonl')
    expect(disk).not.toContain('in_progress')
  })
})
