import { describe, expect, it } from 'vitest'
import {
  buildDefaultRequirementDirName,
  isSubPathOrEqual,
  matchProjectByCwd,
  normalizePath,
  pathsEqual,
  resolvePathWithinRoot,
  sanitizeDirSegment,
  slugifyBranchName,
} from '../src/utils/path.ts'

describe('path utilities', () => {
  it('normalizes POSIX and Windows paths consistently', () => {
    expect(normalizePath('/Users/dev/project///', 'posix')).toBe('/Users/dev/project')
    expect(normalizePath('/', 'posix')).toBe('/')
    expect(normalizePath('d:\\Panels\\weather-app\\sub\\', 'win32')).toBe('D:/Panels/weather-app/sub')
    expect(normalizePath('C:\\', 'win32')).toBe('C:/')
    expect(pathsEqual('D:\\Panels\\App', 'd:/panels/app/', 'win32')).toBe(true)
    expect(pathsEqual('/Repo/App', '/repo/app', 'posix')).toBe(false)
  })

  it('enforces directory segment boundaries in prefix matching', () => {
    expect(isSubPathOrEqual('/work/weather-api/src', '/work/weather-api', 'posix')).toBe(true)
    expect(isSubPathOrEqual('/work/weather-api-v2', '/work/weather-api', 'posix')).toBe(false)
    expect(isSubPathOrEqual('D:\\Work\\Weather-Web\\src\\app.tsx', 'd:/work/weather-web', 'win32')).toBe(true)
    expect(isSubPathOrEqual('D:\\Work\\Weather-Web2', 'd:/work/weather-web', 'win32')).toBe(false)
  })

  it('matches cwd to attached projects preferring mountedPath and longest prefix', () => {
    const projects = [
      {
        projectId: 'p-root',
        nameSnapshot: 'monorepo',
        repoPath: '/repos/mono',
        mountedPath: '/repos/mono',
      },
      {
        projectId: 'p-web',
        nameSnapshot: 'web',
        repoPath: '/repos/mono/web',
        mountedPath: '/repos/mono/web/.dsh/gitworktree/feat-alert',
      },
      {
        projectId: 'p-api',
        nameSnapshot: 'api',
        repoPath: 'D:\\Repos\\weather-api',
        mountedPath: 'D:\\Repos\\weather-api\\.dsh\\gitworktree\\feat-alert',
      },
    ]

    expect(matchProjectByCwd('/repos/mono/web/.dsh/gitworktree/feat-alert/src', projects, 'posix')).toBe('p-web')
    expect(matchProjectByCwd('/repos/mono/web/src', projects, 'posix')).toBe('p-web')
    expect(matchProjectByCwd('/repos/mono/shared', projects, 'posix')).toBe('p-root')
    expect(matchProjectByCwd('d:/repos/weather-api/src/index.ts', projects, 'win32')).toBe('p-api')
    expect(matchProjectByCwd('/unrelated/path', projects, 'posix')).toBeUndefined()
  })

  it('sanitizes directory segments and generates default names & branch slugs', () => {
    expect(sanitizeDirSegment('  feat: weather / alert? *  ')).toBe('feat-weather-alert')
    expect(sanitizeDirSegment('..')).toBe('requirement')
    expect(sanitizeDirSegment('CON')).toBe('CON-dir')
    expect(buildDefaultRequirementDirName('Weather Alert Push', new Date(2026, 11, 30))).toBe('2026-12-30-Weather-Alert-Push')
    expect(slugifyBranchName('Weather Alert Push')).toBe('feat/weather-alert-push')
    expect(slugifyBranchName('新增预警推送')).toBe('feat/新增预警推送')
  })

  it('blocks path traversal escaping root directory', () => {
    const ok = resolvePathWithinRoot('/tmp/req-dir', 'docs/plan.mmd')
    expect(ok.relativePath).toBe('docs/plan.mmd')
    expect(() => resolvePathWithinRoot('/tmp/req-dir', '../secret.txt')).toThrow(/escapes root directory/)
    expect(() => resolvePathWithinRoot('/tmp/req-dir', '/etc/passwd')).toThrow(/escapes root directory/)
  })
})
