// @vitest-environment happy-dom
/**
 * `SettingsWorkspace.vue` 双作用域（全局 + 当前身份）与单身份作用域标签回归测试。
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_ADDRESS_BAR_PINS,
  DEFAULT_CLOSE_BEHAVIOR,
  DEFAULT_SEARCH_ENGINE_TEMPLATE,
  DEFAULT_SHELL_TRANSPARENCY,
  DEFAULT_THEME_PREFERENCE,
  type ChromeProjection,
} from '@ginko/desktop-contracts'
import SettingsWorkspace from '../../../src/shell/components/settings/SettingsWorkspace.vue'
import IdentitiesSection from '../../../src/shell/components/settings/sections/IdentitiesSection.vue'
import SystemSection from '../../../src/shell/components/settings/sections/SystemSection.vue'
import { useShellStore } from '../../../src/shell/store'
import { installMockShellBridge, makeSession, type MockShellEnv } from './helpers'

function makeChromeProjection(
  section: 'bookmarks' | 'passwords' | 'history' | 'downloads',
  revision: number,
): ChromeProjection {
  return {
    viewKind: 'chrome',
    revision,
    app: {
      name: 'Ginko',
      version: '0.4.2',
      platform: 'macos',
      effectiveTheme: 'light',
      mcpSocketPath: '/tmp/ginko.sock',
      mcpBridgePath: '/tmp/bridge.mjs',
      lastRunClean: true,
      bookmarksRevision: 1,
      startedPackageIds: [],
      installedPackages: [],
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
    sessions: [makeSession('ses_1', '运营主号')],
    windows: [{ windowId: 'win_1', sessionId: 'ses_1', focused: true }],
    window: {
      windowId: 'win_1',
      activeSessionId: 'ses_1',
      activeTabId: null,
      viewMode: { kind: 'settings', section },
      tabs: [],
      agentTabs: [],
      mirroringTabId: null,
      surfaces: [],
      decisions: [],
      inboxCount: 0,
      find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
      devTools: { open: false, dock: 'right', sizePx: 420, appliedSizePx: 0, tabId: null },
    } as unknown as ChromeProjection['window'],
  }
}

describe('SettingsWorkspace.vue 作用域标签一致性', () => {
  let env: MockShellEnv

  beforeEach(() => {
    env = installMockShellBridge('chrome')
  })

  afterEach(() => {
    env.cleanup()
    document.body.innerHTML = ''
  })

  it('书签与密码分栏展示双作用域（全局 + 当前身份）标签，历史与下载仅展示当前身份标签', async () => {
    const store = useShellStore()
    store.applyProjection(makeChromeProjection('bookmarks', 1))

    const wrapper = mount(SettingsWorkspace, {
      global: {
        plugins: [env.pinia],
        stubs: {
          BookmarksWorkspace: true,
          PasswordsWorkspace: true,
          HistoryWorkspace: true,
          DownloadsWorkspace: true,
          InboxCapsule: true,
        },
      },
    })
    await nextTick()

    expect(wrapper.find('[role="group"][aria-label="个人数据"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="bookmarks-global-hint"]').text()).toContain('全局共享 + 当前身份隔离')
    expect(wrapper.find('[data-testid="settings-scope-badge"]').text()).toContain('全局 + 运营主号')

    store.applyProjection(makeChromeProjection('passwords', 2))
    await nextTick()
    expect(wrapper.find('[data-testid="passwords-global-hint"]').text()).toContain('全局共享 + 当前身份隔离')
    expect(wrapper.find('[data-testid="settings-scope-badge"]').text()).toContain('全局 + 运营主号')

    store.applyProjection(makeChromeProjection('history', 3))
    await nextTick()
    expect(wrapper.find('[data-testid="settings-scope-badge"]').text()).toBe('运营主号')
    expect(wrapper.find('[data-testid="settings-scope-badge"]').attributes('title')).toBe('当前分栏仅作用于此身份')

    wrapper.unmount()
  })

  it('支持侧栏「搜索设置」按关键词实时过滤、清空与无匹配提示，并保留卡片页居中列结构', async () => {
    const store = useShellStore()
    store.applyProjection(makeChromeProjection('bookmarks', 1))

    const wrapper = mount(SettingsWorkspace, {
      props: { sectionOverride: 'appearance' },
      global: {
        plugins: [env.pinia],
        stubs: {
          AppearanceSection: true,
          InboxCapsule: true,
        },
      },
    })
    await nextTick()

    expect(wrapper.find('.shell-settings-column').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-close"]').classes()).toContain('shell-settings-close-btn')

    const input = wrapper.find('[data-testid="settings-search-input"]')
    await input.setValue('毛玻璃')
    await nextTick()

    expect(wrapper.find('[data-testid="settings-tab-appearance"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-tab-about"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="settings-search-clear"]').exists()).toBe(true)

    await input.setValue('不存在的设置关键词')
    await nextTick()
    expect(wrapper.find('[data-testid="settings-search-empty"]').exists()).toBe(true)

    await wrapper.find('[data-testid="settings-search-clear"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="settings-tab-about"]').exists()).toBe(true)

    wrapper.unmount()
  })

  it('按方案 B 展示 4 组 13 栏顺序，并将默认浏览器归入「常规与系统」', async () => {
    const store = useShellStore()
    store.applyProjection(makeChromeProjection('bookmarks', 1))

    const wrapper = mount(SettingsWorkspace, {
      props: { sectionOverride: 'system' },
      global: {
        plugins: [env.pinia],
        stubs: {
          SystemSection: true,
          InboxCapsule: true,
        },
      },
    })
    await nextTick()

    const groups = wrapper.findAll('[role="group"]').map((group) => ({
      title: group.attributes('aria-label'),
      items: group.findAll('button').map((btn) => btn.attributes('data-testid')),
    }))
    expect(groups).toEqual([
      {
        title: '通用与身份',
        items: ['settings-tab-identities', 'settings-tab-appearance', 'settings-tab-system'],
      },
      {
        title: 'AI 与扩展',
        items: ['settings-tab-pairing', 'settings-tab-packages'],
      },
      {
        title: '个人数据',
        items: [
          'settings-tab-bookmarks',
          'settings-tab-passwords',
          'settings-tab-history',
          'settings-tab-downloads',
          'settings-tab-migration',
        ],
      },
      {
        title: '审计与关于',
        items: ['timeline-button', 'settings-tab-diagnostics', 'settings-tab-about'],
      },
    ])

    await wrapper.find('[data-testid="settings-search-input"]').setValue('默认浏览器')
    await nextTick()
    expect(wrapper.find('[data-testid="settings-tab-system"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-tab-identities"]').exists()).toBe(false)
    wrapper.unmount()

    const systemWrapper = mount(SystemSection, { global: { plugins: [env.pinia] } })
    await nextTick()
    expect(systemWrapper.find('[data-testid="default-browser-card"]').exists()).toBe(true)
    await systemWrapper.find('[data-testid="default-browser-toggle"]').trigger('click')
    expect(env.invokeSpy).toHaveBeenCalledWith('app_setDefaultBrowser', { enable: true })
    systemWrapper.unmount()

    const identitiesWrapper = mount(IdentitiesSection, { global: { plugins: [env.pinia] } })
    await nextTick()
    expect(identitiesWrapper.find('[data-testid="default-browser-card"]').exists()).toBe(false)
    expect(identitiesWrapper.text()).not.toContain('默认浏览器')
    identitiesWrapper.unmount()
  })
})
