/**
 * 个人数据设置分栏路由单测：`handleUiCommand` 把个人数据页命令落到 settings 分栏、
 * `openPersonalDataSection` 关闭浮层后切设置分栏，以及 main 拒绝时回滚乐观投影。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShellBridge } from '@ginko/desktop-contracts'
import { useShellStore } from '../../src/shell/store'

const invokeSpy = vi.fn()
const fakeBridge: ShellBridge = {
  viewKind: 'chrome',
  hello: () => {},
  invoke: invokeSpy as ShellBridge['invoke'],
  onOutbound: () => () => {},
}
;(globalThis as { ginko?: ShellBridge }).ginko = fakeBridge

/** main 成功返回的通用信封。 */
const okEnvelope = { ok: true as const, data: {} }

describe('个人数据设置分栏路由与失败回滚', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    invokeSpy.mockReset()
    invokeSpy.mockResolvedValue(okEnvelope)
  })

  afterAll(() => {
    delete (globalThis as { ginko?: ShellBridge }).ginko
  })

  it('setViewMode 把个人数据 settings 分栏映射到 rightView 并下发 ui_setViewMode', async () => {
    const store = useShellStore()
    const sections = ['downloads', 'history', 'bookmarks'] as const
    for (const section of sections) {
      await store.setViewMode({ kind: 'settings', section })
      expect(store.ui.rightView).toBe('settings')
      expect(store.ui.settingsSection).toBe(section)
      expect(invokeSpy).toHaveBeenCalledWith('ui_setViewMode', { mode: { kind: 'settings', section } })
    }
  })

  it('handleUiCommand 把个人数据页命令落到对应设置分栏', async () => {
    const store = useShellStore()
    const commands = [
      ['open-downloads-page', 'downloads'],
      ['open-history-page', 'history'],
      ['open-bookmarks-page', 'bookmarks'],
    ] as const
    for (const [type, section] of commands) {
      await store.handleUiCommand({ type })
      expect(store.ui.rightView).toBe('settings')
      expect(store.ui.settingsSection).toBe(section)
      expect(invokeSpy).toHaveBeenCalledWith('ui_setViewMode', { mode: { kind: 'settings', section } })
    }
  })

  it('openPersonalDataSection 成功时切到对应设置分栏', async () => {
    const store = useShellStore()
    await store.openPersonalDataSection('downloads')
    expect(store.ui.rightView).toBe('settings')
    expect(store.ui.settingsSection).toBe('downloads')
    expect(invokeSpy).toHaveBeenCalledWith('ui_setViewMode', {
      mode: { kind: 'settings', section: 'downloads' },
    })
  })

  it('main 拒绝 ui_setViewMode 时回滚 rightView 与 settingsSection', async () => {
    const store = useShellStore()
    invokeSpy.mockImplementation(async (channel: string) =>
      channel === 'ui_setViewMode'
        ? { ok: false, error: { code: 'INVALID_INPUT', message: 'main 拒绝打开分栏' } }
        : okEnvelope,
    )
    expect(store.ui.rightView).toBe('session')
    await store.openPersonalDataSection('history')
    expect(store.ui.rightView).toBe('session')
    expect(store.ui.settingsSection).toBe('pairing')
    expect(invokeSpy).toHaveBeenCalledWith('ui_setViewMode', {
      mode: { kind: 'settings', section: 'history' },
    })
  })

  it('从设置分栏打开个人数据失败时回滚到原设置分栏', async () => {
    const store = useShellStore()
    store.ui.rightView = 'settings'
    store.ui.settingsSection = 'appearance'
    invokeSpy.mockImplementation(async (channel: string) =>
      channel === 'ui_setViewMode'
        ? { ok: false, error: { code: 'INTERNAL', message: 'main 拒绝打开分栏' } }
        : okEnvelope,
    )
    await store.openPersonalDataSection('bookmarks')
    expect(store.ui.rightView).toBe('settings')
    expect(store.ui.settingsSection).toBe('appearance')
  })

  it('全壳层组件严禁再调用已废弃的 app route (bookmarks/history/downloads)', () => {
    const shellRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/shell')
    const walk = (dir: string): string[] => {
      const out: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) out.push(...walk(full))
        else if (entry.name.endsWith('.vue') || entry.name.endsWith('.ts')) out.push(full)
      }
      return out
    }
    const deprecatedRoutePattern = /kind:\s*['"]app['"][^}]*route:\s*['"](?:bookmarks|history|downloads)['"]/
    for (const file of walk(shellRoot)) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(deprecatedRoutePattern)
    }
  })
})
