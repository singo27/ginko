// @vitest-environment happy-dom
/**
 * Layer 4 设置模态弹窗 + Agent 配对与授权重构 + 历史伴生凭据清理回归测试。
 */
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryBrowserStore, systemClock } from '@ginko/browser-core'
import { GrantService, PairingService } from '@ginko/control-plane'
import {
  DEFAULT_ADDRESS_BAR_PINS,
  DEFAULT_CLOSE_BEHAVIOR,
  DEFAULT_SEARCH_ENGINE_TEMPLATE,
  DEFAULT_SHELL_TRANSPARENCY,
  DEFAULT_THEME_PREFERENCE,
  type AdminGrantView,
  type ChromeProjection,
  type SurfaceSpec,
} from '@ginko/desktop-contracts'
import type { Context } from '../../../src/main/bedrock/api'
import { cleanupLegacyCompanionPairings, listPairings } from '../../../src/main/plugins/control-mcp/pairing'
import { SurfaceManager } from '../../../src/main/surface-model'
import SettingsDialog from '../../../src/shell/components/dialogs/SettingsDialog.vue'
import PairingSection from '../../../src/shell/components/settings/sections/PairingSection.vue'
import { describeGrantScope } from '../../../src/shell/composables/useGrants'
import { useShellStore } from '../../../src/shell/store'
import { installMockShellBridge, makeSession, type MockShellEnv } from './helpers'

function makeSettingsSurface(section: 'pairing' | 'history' | 'about' = 'pairing'): SurfaceSpec<'settings'> {
  return {
    surfaceId: 'surf_settings_1',
    windowId: 'win-1',
    slot: 'overlay',
    plane: 'modal',
    band: 'modal',
    modality: 'window',
    geometry: { kind: 'full' },
    content: { key: 'settings', props: { section } },
    dismissal: { esc: true, outside: 'close', closeButton: true },
    trust: 'trusted',
    restore: 'reload',
    openedAt: 1,
  }
}

function makeChromeProjection(sessionName: string, revision = 1): ChromeProjection {
  return {
    viewKind: 'chrome',
    revision,
    app: {
      name: 'Ginko',
      version: '0.6.0',
      platform: 'linux',
      effectiveTheme: 'light',
      mcpSocketPath: '/tmp/ginko.sock',
      mcpBridgePath: '/tmp/bridge.mjs',
      mcpHttpUrl: 'http://127.0.0.1:47822/mcp',
      lastRunClean: true,
      bookmarksRevision: 1,
      startedPackageIds: [],
      installedPackages: [],
      skills: [],
      preferences: {
        bookmarkBarVisible: false,
        defaultBookmarkScope: 'global',
        addressBarPins: { ...DEFAULT_ADDRESS_BAR_PINS },
        searchEngineTemplate: DEFAULT_SEARCH_ENGINE_TEMPLATE,
        homeUrl: '',
        themePreference: DEFAULT_THEME_PREFERENCE,
        shellTransparency: DEFAULT_SHELL_TRANSPARENCY,
        uiScale: 1,
        closeBehavior: DEFAULT_CLOSE_BEHAVIOR,
        hideClientUserAgent: false,
        spellcheck: false,
      },
    } as unknown as ChromeProjection['app'],
    sessions: [makeSession('s1', sessionName)],
    windows: [{ windowId: 'win-1', sessionId: 's1', focused: true, title: 'Ginko', viewMode: 'browse' }],
    window: {
      windowId: 'win-1',
      activeSessionId: 's1',
      activeTabId: null,
      viewMode: { kind: 'browse' },
      tabs: [],
      agentTabs: [],
      mirroringTabId: null,
      surfaces: [],
      decisions: [],
      inboxCount: 0,
      find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
      downloads: [],
      bookmarksRevision: 1,
    } as unknown as ChromeProjection['window'],
  }
}

describe('Layer 4 设置弹窗与 Agent 配对页重整', () => {
  let env: MockShellEnv | null = null

  beforeEach(() => {
    env = installMockShellBridge('overlay')
  })

  afterEach(() => {
    env?.cleanup()
    env = null
    document.body.innerHTML = ''
  })

  it('SurfaceManager 重复打开 settings 模态时原地切换 section 不重建 surfaceId', () => {
    const manager = new SurfaceManager({ clock: systemClock, onChanged: () => undefined })
    const first = manager.open('win-1', {
      band: 'modal',
      content: { key: 'settings', props: { section: 'pairing' } },
    })
    const second = manager.open('win-1', {
      band: 'modal',
      content: { key: 'settings', props: { section: 'history' } },
    })
    expect(second.surfaceId).toBe(first.surfaceId)
    expect(second.content).toEqual({ key: 'settings', props: { section: 'history' } })
    expect(manager.list('win-1')).toHaveLength(1)
  })

  it('SettingsDialog 在模态遮罩中挂载，支持点遮罩或关闭按钮关闭弹窗', async () => {
    const store = useShellStore()
    store.applyProjection(makeChromeProjection('工作账号'))
    const closeSpy = vi.spyOn(store, 'closeSurface').mockResolvedValue()

    const wrapper = mount(SettingsDialog, {
      props: { surface: makeSettingsSurface('about') },
    })
    await flushPromises()

    expect(wrapper.find('[data-testid="settings-dialog"]').exists()).toBe(true)
    expect(wrapper.find('.shell-settings-modal').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-page"]').exists()).toBe(true)

    await wrapper.find('[data-testid="settings-close"]').trigger('click')
    expect(closeSpy).toHaveBeenCalledWith('surf_settings_1')

    await wrapper.find('[data-testid="settings-dialog"]').trigger('mousedown')
    expect(closeSpy).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('describeGrantScope 区分单站点与多站点并剥离协议前缀，同时在 fullDetail 保留完整地址', () => {
    const names = new Map([['s1', '测试身份']])
    const base: AdminGrantView = {
      grantId: 'g1',
      clientId: 'c1',
      capabilities: ['page_snapshot'],
      sessions: ['s1'],
      origins: ['https://a.example.com'],
      entities: [],
      expiresAt: null,
      createdAt: 1,
      source: 'manual',
    }
    const single = describeGrantScope(base, names)
    expect(single.kindLabel).toBe('单站点')
    expect(single.detail).toBe('测试身份 · a.example.com')
    expect(single.fullDetail).toBe('测试身份 · https://a.example.com')

    const multi = describeGrantScope(
      { ...base, origins: ['https://a.example.com', 'https://b.example.com', 'https://c.example.com'] },
      names,
    )
    expect(multi.kindLabel).toBe('多站点 (3)')
    expect(multi.detail).toBe('测试身份 · a.example.com、b.example.com、c.example.com')
    expect(multi.fullDetail).toBe('测试身份 · https://a.example.com、https://b.example.com、https://c.example.com')
  })

  it('PairingSection 支持轻量二级切换、独立凭据卡、权限条折叠与已吊销折叠批量清空', async () => {
    const store = useShellStore()
    store.applyProjection(makeChromeProjection('日常身份'))

    const deletedIds: string[] = []
    let activePairings = [
      {
        clientId: 'cli_active',
        displayName: 'Claude Code',
        harnessKind: 'claude-code',
        createdAt: 1000,
        lastSeenAt: 2000,
        revokedAt: null,
      },
      {
        clientId: 'cli_rev_1',
        displayName: '旧客户端 1',
        harnessKind: 'generic',
        createdAt: 500,
        lastSeenAt: null,
        revokedAt: 600,
      },
      {
        clientId: 'cli_rev_2',
        displayName: '旧客户端 2',
        harnessKind: 'generic',
        createdAt: 400,
        lastSeenAt: null,
        revokedAt: 500,
      },
    ]
    const grants: AdminGrantView[] = [1, 2, 3, 4].map((idx) => ({
      grantId: `g_${idx}`,
      clientId: 'cli_active',
      capabilities: ['page_act'],
      sessions: ['s1'],
      origins: idx === 1 ? ['https://a.example.com', 'https://b.example.com'] : [`https://site${idx}.example.com`],
      entities: [],
      expiresAt: null,
      createdAt: idx,
      source: 'manual',
    }))

    vi.spyOn(store, 'invoke').mockImplementation((async (channel: string, payload?: unknown) => {
      if (channel === 'pairing_list') return { pairings: activePairings }
      if (channel === 'grant_admin_list') return { grants }
      if (channel === 'cli_status') {
        return {
          cli: {
            supported: true,
            installed: true,
            inPath: true,
            conflict: false,
            cliReady: true,
            targetPath: '/usr/local/bin/ginko',
          },
        }
      }
      if (channel === 'pairing_delete') {
        const cid = (payload as { clientId: string }).clientId
        deletedIds.push(cid)
        activePairings = activePairings.filter((item) => item.clientId !== cid)
        return { ok: true }
      }
      return null
    }) as typeof store.invoke)

    const wrapper = mount(PairingSection)
    await flushPromises()

    expect(wrapper.findAll('[data-testid="pairing-credential-item"]')).toHaveLength(1)
    expect(wrapper.findAll('[data-testid="client-grant-item"]')).toHaveLength(3)
    expect(wrapper.text()).toContain('多站点 (2)')
    expect(wrapper.text()).toContain('a.example.com、b.example.com')

    await wrapper.find('[data-testid="toggle-client-grants-expand"]').trigger('click')
    expect(wrapper.findAll('[data-testid="client-grant-item"]')).toHaveLength(4)

    expect(wrapper.findAll('[data-testid="revoked-pairing-item"]')).toHaveLength(0)
    await wrapper.find('[data-testid="toggle-revoked-pairings"]').trigger('click')
    expect(wrapper.findAll('[data-testid="revoked-pairing-item"]')).toHaveLength(2)

    const clearBtn = wrapper.find('[data-testid="clear-revoked-pairings"]')
    await clearBtn.trigger('click')
    expect(clearBtn.text()).toContain('确认清空全部')
    await clearBtn.trigger('click')
    await flushPromises()
    expect(deletedIds).toEqual(['cli_rev_1', 'cli_rev_2'])
    expect(wrapper.find('[data-testid="revoked-pairings-section"]').exists()).toBe(false)

    await wrapper.find('[data-testid="pairing-subtab-skills"]').trigger('click')
    expect(wrapper.find('[data-testid="skills-overview-card"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="pairing-credentials-card"]').exists()).toBe(false)

    wrapper.unmount()
  })

  it('cleanupLegacyCompanionPairings 清理老版本以 generic 落库的伴生凭据且保留外部 Agent 凭据', async () => {
    const store = new MemoryBrowserStore()
    const pairing = new PairingService({ store, clock: systemClock })
    const grants = new GrantService({ store, clock: systemClock })

    const external = pairing.create({ displayName: 'Codex', harnessKind: 'generic' })
    const legacyActive = pairing.create({ displayName: 'Legacy Companion Active', harnessKind: 'generic' })
    grants.createCompanionHeartbeatGrant(legacyActive.pairing.clientId)

    const legacyRevoked = pairing.create({ displayName: 'Legacy Companion Revoked', harnessKind: 'generic' })
    grants.createCompanionHeartbeatGrant(legacyRevoked.pairing.clientId)
    pairing.revoke(legacyRevoked.pairing.clientId)

    const modernCompanion = pairing.create({ displayName: 'Companion:hello', harnessKind: 'companion' })
    grants.createCompanionHeartbeatGrant(modernCompanion.pairing.clientId)

    const ctx = {
      core: {
        store,
        pairing,
        grants,
      },
    } as unknown as Context

    const cleaned = cleanupLegacyCompanionPairings(ctx)
    expect(cleaned).toBe(3)

    const listed = await listPairings(ctx)
    expect(listed.pairings.map((item) => item.clientId)).toEqual([external.pairing.clientId])
    expect(grants.listActive(legacyActive.pairing.clientId)).toHaveLength(0)
  })
})
