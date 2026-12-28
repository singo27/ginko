/**
 * 设置工作区展示辅助函数与设置分栏记忆行为单测。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShellBridge, SurfaceSpec } from '@ginko/desktop-contracts'
import { useNavigation } from '../../src/shell/composables/useNavigation'
import {
  exposureFromLabel,
  platformSystemLabel,
  proxyModeLabel,
  proxySourceLabel,
  sharedSurfaceLabel,
  tierLabel,
  webRtcPolicyLabel,
} from '../../src/shell/labels'
import { useShellStore } from '../../src/shell/store'
import { identityExposureSessionIdOf } from '../../src/shell/surfaces'

describe('设置页展示辅助与分栏记忆', () => {
  const invokeSpy = vi.fn()
  const fakeBridge: ShellBridge = {
    viewKind: 'chrome',
    hello: async () => {
      throw new Error('unused')
    },
    invoke: invokeSpy as ShellBridge['invoke'],
    onOutbound: () => () => {},
  }
  ;(globalThis as { ginko?: ShellBridge }).ginko = fakeBridge

  beforeEach(() => {
    setActivePinia(createPinia())
    invokeSpy.mockReset()
    invokeSpy.mockResolvedValue({ ok: true, data: {} })
  })

  afterAll(() => {
    delete (globalThis as { ginko?: ShellBridge }).ginko
  })

  it('proxyModeLabel 与 platformSystemLabel 输出面向用户的中文标签', () => {
    expect(proxyModeLabel(undefined)).toBe('跟随系统')
    expect(proxyModeLabel('system')).toBe('跟随系统')
    expect(proxyModeLabel('direct')).toBe('直连')
    expect(proxyModeLabel('fixed_servers')).toBe('固定代理')
    expect(proxyModeLabel('inherit')).toBe('跟随软件默认')
    expect(proxyModeLabel('profile')).toBe('已选配置')
    expect(proxyModeLabel('profile', '机场')).toBe('机场')

    expect(platformSystemLabel('macos')).toBe('macOS')
    expect(platformSystemLabel('windows')).toBe('Windows')
    expect(platformSystemLabel('linux')).toBe('Linux')
    expect(proxySourceLabel('session')).toBe('身份配置')
    expect(proxySourceLabel('software')).toBe('软件默认')
    expect(proxySourceLabel('system')).toBe('系统')
    expect(exposureFromLabel('page')).toBe('页面')
    expect(exposureFromLabel('session')).toBe('身份')
    expect(exposureFromLabel('os')).toBe('系统')
    expect(tierLabel('data.write')).toBe('数据写')
    expect(tierLabel('gate_request')).toBe('写闸门')
    expect(webRtcPolicyLabel('disable_non_proxied_udp')).toBe('仅经代理转发（禁用直连 UDP）')
    expect(webRtcPolicyLabel('default')).toBe('系统默认')
    expect(sharedSurfaceLabel('gpu')).toBe('GPU 设备')
    expect(sharedSurfaceLabel('tls')).toBe('TLS 握手特征')
  })

  it('从设置切回浏览后再次打开设置，保留上次访问的分栏', async () => {
    const store = useShellStore()
    const { openSettings } = useNavigation()

    expect(store.ui.settingsSection).toBe('pairing')
    await openSettings('appearance')
    expect(store.ui.rightView).toBe('settings')
    expect(store.ui.settingsSection).toBe('appearance')

    await store.selectSessionView()
    expect(store.ui.rightView).toBe('session')
    expect(store.ui.settingsSection).toBe('appearance')

    await openSettings(store.ui.settingsSection)
    expect(store.ui.rightView).toBe('settings')
    expect(store.ui.settingsSection).toBe('appearance')
  })

  it('支持切换到关于（about）设置分栏并透传视图模式命令', async () => {
    const store = useShellStore()
    const { openSettings } = useNavigation()

    await openSettings('about')

    expect(store.ui.rightView).toBe('settings')
    expect(store.ui.settingsSection).toBe('about')
    expect(invokeSpy).toHaveBeenCalledWith('ui_setViewMode', { mode: { kind: 'settings', section: 'about' } })
  })

  it('暴露面通过真 Layer 4 modal 浮层打开并提取 sessionId，且全壳层零 Teleport 本地遮罩（0063）', async () => {
    const store = useShellStore()
    await store.openIdentityExposure('sess_01demo')

    expect(invokeSpy).toHaveBeenCalledWith('ui_openSurface', {
      surface: {
        band: 'modal',
        content: {
          key: 'identity-exposure',
          props: { sessionId: 'sess_01demo' },
        },
      },
    })

    const surface: SurfaceSpec = {
      surfaceId: 'surf_1',
      windowId: 'win_1',
      slot: 'overlay',
      plane: 'modal',
      band: 'modal',
      modality: 'window',
      geometry: { kind: 'full' },
      content: { key: 'identity-exposure', props: { sessionId: 'sess_01demo' } },
      dismissal: { esc: true, outside: 'none', closeButton: true },
      trust: 'trusted',
      restore: 'reload',
      openedAt: 1,
    }
    expect(identityExposureSessionIdOf([surface])).toBe('sess_01demo')
    expect(identityExposureSessionIdOf([])).toBeNull()

    const shellRoot = join(dirname(fileURLToPath(import.meta.url)), '../../src/shell')
    const walkVue = (dir: string): string[] => {
      const found: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) found.push(...walkVue(full))
        else if (entry.name.endsWith('.vue')) found.push(full)
      }
      return found
    }
    for (const file of walkVue(shellRoot)) {
      const content = readFileSync(file, 'utf8')
      expect(content).not.toMatch(/<\s*Teleport\b/)
      expect(content).not.toMatch(/window\.addEventListener\(\s*['"]keydown['"]/)
    }
  })
})
