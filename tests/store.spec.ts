import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionOwnershipConflictError, StoreManager } from '../src/store.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wh-store-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('StoreManager', () => {
  it('persists atomically, writes backup, and recovers automatically when store.json is corrupted', async () => {
    const dir = await makeTempDir()
    const warnings: string[] = []
    const store = new StoreManager({ storeDir: dir, onWarning: m => warnings.push(m) })
    await store.load()

    const panel1 = await store.createPanel({
      name: 'Weather App',
      panelRoot: join(dir, 'panels', 'weather'),
      projects: [{ name: 'weather-web', path: join(dir, 'repos', 'web') }],
    })
    await store.updatePanel({ panelId: panel1.id, namingRule: 'Always prefix with date.' })

    // Both store.json and store.json.bak should exist after second write.
    const rawPrimary = JSON.parse(await readFile(store.storePath, 'utf8')) as { panels: Array<{ namingRule: string }> }
    expect(rawPrimary.panels[0]?.namingRule).toBe('Always prefix with date.')
    const rawBak = JSON.parse(await readFile(store.backupPath, 'utf8')) as { panels: Array<{ name: string }> }
    expect(rawBak.panels[0]?.name).toBe('Weather App')

    // Corrupt primary store.json and reload with a fresh manager.
    await writeFile(store.storePath, '{ corrupted json !!!', 'utf8')
    const recoveredWarnings: string[] = []
    const recovered = new StoreManager({ storeDir: dir, onWarning: m => recoveredWarnings.push(m) })
    const snap = await recovered.load()

    expect(snap.panels).toHaveLength(1)
    expect(snap.panels[0]?.id).toBe(panel1.id)
    expect(recoveredWarnings.some(w => w.includes('recovered from store.json.bak'))).toBe(true)
  })

  it('serializes concurrent mutations without lost updates', async () => {
    const dir = await makeTempDir()
    const store = new StoreManager({ storeDir: dir })
    await store.load()

    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.createPanel({
          name: `Panel ${idx}`,
          panelRoot: join(dir, `p-${idx}`),
        }),
      ),
    )

    const reloaded = new StoreManager({ storeDir: dir })
    const snap = await reloaded.load()
    expect(snap.panels).toHaveLength(12)
  })

  it('enforces single-session ownership uniqueness and rejects conflicting binds', async () => {
    const dir = await makeTempDir()
    const store = new StoreManager({ storeDir: dir })
    await store.load()

    const panel = await store.createPanel({ name: 'App', panelRoot: join(dir, 'root') })
    const req1 = await store.createRequirement({
      panelId: panel.id,
      title: 'Req 1',
      dirPath: join(dir, 'root', 'r1'),
      workspaceId: 'ws-1',
      projects: [],
    })
    const req2 = await store.createRequirement({
      panelId: panel.id,
      title: 'Req 2',
      dirPath: join(dir, 'root', 'r2'),
      workspaceId: 'ws-2',
      projects: [],
    })

    await store.bindSession({
      sessionId: 'sess-1',
      scope: 'requirement',
      panelId: panel.id,
      requirementId: req1.id,
      role: 'coordinator',
      source: 'hub-ui',
    })

    // Binding the same session to another requirement must reject without mutating state.
    await expect(
      store.bindSession({
        sessionId: 'sess-1',
        scope: 'requirement',
        panelId: panel.id,
        requirementId: req2.id,
        role: 'coordinator',
        source: 'manual-bind',
      }),
    ).rejects.toBeInstanceOf(SessionOwnershipConflictError)

    expect(store.getSnapshot().sessions['sess-1']?.requirementId).toBe(req1.id)

    // Same-owner metadata enrichment (e.g. parentSessionId / projectId) is permitted.
    const updated = await store.bindSession({
      sessionId: 'sess-1',
      scope: 'requirement',
      panelId: panel.id,
      requirementId: req1.id,
      role: 'coordinator',
      parentSessionId: 'sess-parent',
      source: 'hub-ui',
    })
    expect(updated.parentSessionId).toBe('sess-parent')
  })

  it('records archive batches with pinned sessions and marks revert idempotently', async () => {
    const dir = await makeTempDir()
    const store = new StoreManager({ storeDir: dir })
    await store.load()

    const batch = await store.recordArchiveBatch({
      requirementId: 'req-1',
      sessionIds: ['s1', 's2'],
      pinnedSessionIds: ['s1'],
    })
    expect(batch.pinnedSessionIds).toEqual(['s1'])
    expect(batch.revertedAt).toBeUndefined()

    const firstRevert = await store.markArchiveBatchReverted(batch.id)
    expect(firstRevert.revertedAt).toBeTypeOf('number')

    const secondRevert = await store.markArchiveBatchReverted(batch.id)
    expect(secondRevert.revertedAt).toBe(firstRevert.revertedAt)
  })
})
