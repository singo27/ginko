/**
 * 产品版本跟随最近的 git tag（去掉前导 v）。标签前进时断言仍成立。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { APP_VERSION_FALLBACK, resolveAppVersion } from '../../scripts/resolve-app-version.mjs'

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

describe('resolveAppVersion', () => {
  it('显式版本去掉前导 v', () => {
    expect(resolveAppVersion({ cwd: desktopRoot, explicit: 'v0.2.1-alpha.2' })).toBe('0.2.1-alpha.2')
    expect(resolveAppVersion({ cwd: desktopRoot, explicit: '0.2.0-alpha.7' })).toBe('0.2.0-alpha.7')
  })

  it('无显式版本时等于本仓库最近 semver tag（若无 tag 则回退 APP_VERSION_FALLBACK），非法显式参数抛错', () => {
    let expected = APP_VERSION_FALLBACK
    try {
      const tag = execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*.[0-9]*.[0-9]*'], {
        cwd: desktopRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (tag !== '') expected = tag.replace(/^v/, '')
    } catch {
      expected = APP_VERSION_FALLBACK
    }
    expect(resolveAppVersion({ cwd: desktopRoot })).toBe(expected)
    expect(() => resolveAppVersion({ cwd: desktopRoot, explicit: '' })).toThrow()
    expect(() => resolveAppVersion({ cwd: desktopRoot, explicit: '--skip-build' })).toThrow()
  })

  it('仓库仅存在非 semver tag 时跳过该 tag 并回退 fallback', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ginko-app-version-tag-'))
    dirs.push(cwd)
    execFileSync('git', ['init'], { cwd, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd, stdio: 'ignore' })
    writeFileSync(join(cwd, 'a.txt'), 'hi', 'utf8')
    execFileSync('git', ['add', '.'], { cwd, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd, stdio: 'ignore' })
    execFileSync('git', ['tag', 'backup-1'], { cwd, stdio: 'ignore' })
    expect(resolveAppVersion({ cwd, fallback: '1.2.3' })).toBe('1.2.3')
  })

  it('没有 git tag 时回退给定版本，缺省为 package.json 占位', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ginko-app-version-'))
    dirs.push(cwd)
    expect(resolveAppVersion({ cwd, fallback: '9.9.9' })).toBe('9.9.9')
    expect(resolveAppVersion({ cwd })).toBe(APP_VERSION_FALLBACK)
  })
})
