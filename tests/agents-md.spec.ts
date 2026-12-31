import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MANAGED_BLOCK_BEGIN,
  MANAGED_BLOCK_END,
  renderPanelAgentsBlock,
  renderRequirementAgentsBlock,
  syncPanelAgentsMd,
  syncRequirementAgentsMd,
  upsertManagedBlock,
} from '../src/host/agents-md.ts'
import type { ProductPanel, Requirement } from '../src/types.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-agents-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('AGENTS.md controlled sync', () => {
  it('preserves every byte outside markers on updates and appends when markers are absent', () => {
    const created = upsertManagedBlock(null, 'hello v1')
    expect(created.status).toBe('created')
    if (created.status === 'skipped-malformed-markers') throw new Error('unexpected')

    const customHeader = '# Custom User Notes\n\nKeep this exact wording!\n\n'
    const customFooter = '\n\n## Tail Notes\nDo not touch.\n'
    const withUserProse = `${customHeader}${created.content.trim()}${customFooter}`

    const updated = upsertManagedBlock(withUserProse, 'hello v2')
    expect(updated.status).toBe('updated')
    if (updated.status === 'skipped-malformed-markers') throw new Error('unexpected')
    expect(updated.content.startsWith(customHeader)).toBe(true)
    expect(updated.content.endsWith(customFooter)).toBe(true)
    expect(updated.content).toContain('hello v2')
    expect(updated.content).not.toContain('hello v1')

    const appended = upsertManagedBlock('# Existing Manual File\nLine 2', 'managed body')
    expect(appended.status).toBe('appended')
    if (appended.status === 'skipped-malformed-markers') throw new Error('unexpected')
    expect(appended.content).toBe(
      `# Existing Manual File\nLine 2\n\n${MANAGED_BLOCK_BEGIN}\nmanaged body\n${MANAGED_BLOCK_END}\n`,
    )
  })

  it('skips overwriting when markers are incomplete or inverted', () => {
    const missingEnd = `header\n${MANAGED_BLOCK_BEGIN}\nbody without end`
    expect(upsertManagedBlock(missingEnd, 'new').status).toBe('skipped-malformed-markers')

    const inverted = `${MANAGED_BLOCK_END}\nmiddle\n${MANAGED_BLOCK_BEGIN}`
    expect(upsertManagedBlock(inverted, 'new').status).toBe('skipped-malformed-markers')
  })

  it('never writes namingRule into panelRoot/AGENTS.md and includes sub-project AGENTS.md guidance in requirement AGENTS.md', async () => {
    const dir = await makeTempDir()
    const panel: ProductPanel = {
      id: 'panel_1',
      name: 'Weather App',
      panelRoot: dir,
      projects: [
        { id: 'proj_web', name: 'weather-web', path: '/repos/weather-web', tags: ['fe'], note: 'React frontend' },
      ],
      namingRule: 'SECRET_NAMING_RULE_MUST_NOT_BE_ON_DISK',
      createdAt: 1,
      updatedAt: 1,
    }
    const reqDir = join(dir, '2026-12-30-alert')
    const req: Requirement = {
      id: 'req_1',
      panelId: panel.id,
      title: 'Alert Push',
      description: 'Add severe weather alert notifications',
      status: 'active',
      dirPath: reqDir,
      workspaceId: 'ws_1',
      projects: [
        {
          projectId: 'proj_web',
          nameSnapshot: 'weather-web',
          repoPath: '/repos/weather-web',
          mountedPath: '/repos/weather-web/.dsh/gitworktree/feat-alert',
          worktree: {
            path: '/repos/weather-web/.dsh/gitworktree/feat-alert',
            branch: 'feat/alert',
            baseBranch: 'main',
            createdByHub: true,
          },
        },
      ],
      worktreeMode: { enabled: true, defaultBranch: 'feat/alert' },
      planArtifacts: [],
      createdAt: 1,
      updatedAt: 1,
    }

    const panelBlock = renderPanelAgentsBlock(panel, [req])
    expect(panelBlock).not.toContain('SECRET_NAMING_RULE_MUST_NOT_BE_ON_DISK')
    expect(panelBlock).toContain('weather-web')
    expect(panelBlock).toContain('Alert Push')

    const reqBlock = renderRequirementAgentsBlock(panel, req)
    expect(reqBlock).toContain('feat/alert')
    expect(reqBlock).toContain('AGENTS.md')

    // Write manual prose first, sync, and verify manual prose survives intact.
    await writeFile(join(dir, 'AGENTS.md'), '# Team Rules\nStay awesome.\n', 'utf8')
    await syncPanelAgentsMd(panel, [req])
    const onDiskPanel = await readFile(join(dir, 'AGENTS.md'), 'utf8')
    expect(onDiskPanel).toContain('# Team Rules\nStay awesome.')
    expect(onDiskPanel).toContain(MANAGED_BLOCK_BEGIN)
    expect(onDiskPanel).not.toContain('SECRET_NAMING_RULE_MUST_NOT_BE_ON_DISK')

    await syncRequirementAgentsMd(panel, req)
    const onDiskReq = await readFile(join(reqDir, 'AGENTS.md'), 'utf8')
    expect(onDiskReq).toContain('Alert Push')
    expect(onDiskReq).toContain('/repos/weather-web/.dsh/gitworktree/feat-alert')
  })
})
