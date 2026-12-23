/**
 * `plugin-protocol.ts` 活跃版本 UI 根目录内存缓存单测：
 * - 验证突发 `ginko-pkg://<id>/...` 静态资源请求直接命中 `(userDataDir, packageId)` 内存缓存，不再每次重读 `registry.json`；
 * - 验证 `invalidatePluginUiRootCache(packageId?)` 立即精确失效单包或全量缓存；
 * - 验证超出热窗口（`PLUGIN_UI_ROOT_HOT_CACHE_TTL_MS`）后，若 `registry.json` 发生版本升级/回滚也能自动感知切换。
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  invalidatePluginUiRootCache,
  PLUGIN_UI_ROOT_HOT_CACHE_TTL_MS,
  resolvePluginUiRoot,
  servePluginProtocolRequest,
} from '../../src/adapters/electron/plugin-protocol'

vi.mock('electron', () => ({
  session: { fromPartition: vi.fn() },
}))

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-pkg-cache-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  invalidatePluginUiRootCache()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('plugin-protocol 内存活跃包版本缓存', () => {
  it('热窗口内连续加载多个 ginko-pkg:// 资源零重复读取 registry.json，显式 invalidatePluginUiRootCache 即时切版', async () => {
    const root = makeTempDir()
    const userDataDir = join(root, 'userData')
    const uiV1 = join(userDataDir, 'packages', 'alpha@1.0.0', 'ui')
    const uiV2 = join(userDataDir, 'packages', 'alpha@2.0.0', 'ui')
    const betaUi = join(userDataDir, 'packages', 'beta@1.0.0', 'ui')
    mkdirSync(join(uiV1, 'assets'), { recursive: true })
    mkdirSync(uiV2, { recursive: true })
    mkdirSync(betaUi, { recursive: true })
    writeFileSync(join(uiV1, 'index.html'), '<h1>Alpha v1</h1>')
    writeFileSync(join(uiV1, 'assets', 'main.js'), 'export const ver = 1;')
    writeFileSync(join(uiV2, 'index.html'), '<h1>Alpha v2</h1>')

    const registryPath = join(userDataDir, 'packages', 'registry.json')
    writeFileSync(registryPath, JSON.stringify({ activeVersions: { alpha: '1.0.0', beta: '1.0.0' } }))

    const t0 = 100_000
    expect(resolvePluginUiRoot('alpha', { userDataDir, now: t0 })).toBe(uiV1)
    expect(resolvePluginUiRoot('beta', { userDataDir, now: t0 })).toBe(betaUi)

    // 热窗口内即使 registry.json 已改写为 2.0.0，未显式失效前仍直接命中内存缓存（零磁盘重读 registry.json）
    writeFileSync(registryPath, JSON.stringify({ activeVersions: { alpha: '2.0.0', beta: '1.0.0' } }))
    const resCached = await servePluginProtocolRequest('alpha', 'ginko-pkg://alpha/index.html', (id) =>
      resolvePluginUiRoot(id, { userDataDir, now: t0 + 50 }),
    )
    expect(resCached.status).toBe(200)
    expect(await resCached.text()).toContain('Alpha v1')

    // 显式失效单包 alpha（不影响 beta），立即切换到 alpha@2.0.0
    invalidatePluginUiRootCache('alpha')
    expect(resolvePluginUiRoot('alpha', { userDataDir, now: t0 + 60 })).toBe(uiV2)
    const resSwitched = await servePluginProtocolRequest('alpha', 'ginko-pkg://alpha/index.html', (id) =>
      resolvePluginUiRoot(id, { userDataDir, now: t0 + 70 }),
    )
    expect(await resSwitched.text()).toContain('Alpha v2')
  })

  it('超出热窗口后自动通过轻量 stat 感知 registry.json mtime/size 变化并更新缓存', () => {
    const root = makeTempDir()
    const userDataDir = join(root, 'userData')
    const uiV1 = join(userDataDir, 'packages', 'gamma@1.0.0', 'ui')
    const uiV2 = join(userDataDir, 'packages', 'gamma@1.1.0', 'ui')
    mkdirSync(uiV1, { recursive: true })
    mkdirSync(uiV2, { recursive: true })

    const registryPath = join(userDataDir, 'packages', 'registry.json')
    writeFileSync(registryPath, JSON.stringify({ activeVersions: { gamma: '1.0.0' } }))
    utimesSync(registryPath, 1_000, 1_000)

    const t0 = 500_000
    expect(resolvePluginUiRoot('gamma', { userDataDir, now: t0 })).toBe(uiV1)

    // 模拟升级改写 registry.json 且 mtime 推进
    writeFileSync(registryPath, JSON.stringify({ activeVersions: { gamma: '1.1.0' } }))
    utimesSync(registryPath, 2_000, 2_000)

    // 超出热窗口后自动复验并切换到 1.1.0
    expect(resolvePluginUiRoot('gamma', { userDataDir, now: t0 + PLUGIN_UI_ROOT_HOT_CACHE_TTL_MS + 10 })).toBe(uiV2)
  })
})
