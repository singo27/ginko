// @vitest-environment happy-dom
/**
 * `PackagesSection.vue` + `PackageFeedsPanel.vue` 无头组件挂载测试（`specs/0033` P2）：
 * - 多签名订阅源管理面板（内置 `official-public` 编辑/重置不可删、官方私有源令牌不回显、自定义公钥源校验与警示）；
 * - 商店目录私有橱窗卡片（禁直下、展示作者联系与配置私有源入口）与自定义源警示标签；
 * - 已安装包卡片作者与自定义源警示渲染。
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ADDRESS_BAR_PINS,
  DEFAULT_CLOSE_BEHAVIOR,
  DEFAULT_PACKAGE_REGISTRY_URL,
  DEFAULT_SEARCH_ENGINE_TEMPLATE,
  DEFAULT_SHELL_TRANSPARENCY,
  DEFAULT_THEME_PREFERENCE,
  OFFICIAL_PUBLIC_FEED_ID,
  type ChromeProjection,
  type InstalledPackageView,
  type PackageFeedConfig,
  type PackageStoreState,
} from '@ginko/desktop-contracts'
import PackagesSection from '../../../src/shell/components/settings/sections/PackagesSection.vue'
import { useShellStore } from '../../../src/shell/store'
import { installMockShellBridge, makeSession, type MockShellEnv } from './helpers'

const SAMPLE_PUBLIC_KEY = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAexamplekey\n-----END PUBLIC KEY-----'

const BUILTIN_FEED: PackageFeedConfig = {
  id: OFFICIAL_PUBLIC_FEED_ID,
  name: '官方公开源',
  url: DEFAULT_PACKAGE_REGISTRY_URL,
  enabled: true,
  trustMode: 'official',
  builtin: true,
}

const OFFICIAL_PRIVATE_FEED: PackageFeedConfig = {
  id: 'official-private',
  name: '官方私有订阅源',
  url: 'https://private.example.com/store/v1',
  enabled: true,
  trustMode: 'official',
  hasAuthToken: true,
}

const CUSTOM_KEY_FEED: PackageFeedConfig = {
  id: 'community-custom',
  name: '社区自定义源',
  url: 'https://community.example.com/store/v1',
  enabled: true,
  trustMode: 'custom-key',
  customTrustRoot: {
    keyId: 'community-key-1',
    publicKeyPem: SAMPLE_PUBLIC_KEY,
  },
}

function makeChromeProjection(
  installedPackages: InstalledPackageView[],
  packageStore: PackageStoreState,
): ChromeProjection {
  return {
    viewKind: 'chrome',
    revision: 1,
    app: {
      name: 'Ginko',
      version: '0.4.2',
      platform: 'linux',
      effectiveTheme: 'light',
      mcpSocketPath: '/tmp/ginko.sock',
      mcpBridgePath: '/tmp/bridge.mjs',
      lastRunClean: true,
      bookmarksRevision: 1,
      startedPackageIds: [],
      installedPackages,
      packageStore,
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
    sessions: [makeSession('ses_1', '主力身份')],
    windows: [{ windowId: 'win_1', sessionId: 'ses_1', focused: true }],
    window: {
      windowId: 'win_1',
      activeSessionId: 'ses_1',
      activeTabId: null,
      viewMode: { kind: 'settings', section: 'packages' },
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

describe('PackagesSection.vue 多源管理、私有橱窗与自定义源警示', () => {
  let env: MockShellEnv

  beforeEach(() => {
    env = installMockShellBridge('chrome')
  })

  afterEach(() => {
    env.cleanup()
    document.body.innerHTML = ''
  })

  it('渲染多订阅源列表：内置官方源不可删可重置、官方私有源无警示标已配置令牌、自定义源标警示且表单提交后清空 Token', async () => {
    const store = useShellStore()
    const feeds = [BUILTIN_FEED, OFFICIAL_PRIVATE_FEED, CUSTOM_KEY_FEED]
    env.invokeSpy.mockImplementation(async (channel: string) => {
      if (channel === 'pkg_feed_list') {
        return {
          ok: true,
          data: {
            feeds,
            statuses: [{ feedId: OFFICIAL_PUBLIC_FEED_ID, status: 'ready', catalogSeq: 8 }],
          },
        }
      }
      if (channel === 'pkg_feed_reset_official') {
        return { ok: true, data: { feed: BUILTIN_FEED } }
      }
      if (channel === 'pkg_feed_add') {
        return {
          ok: true,
          data: {
            feed: {
              id: 'new-private',
              name: '新私有源',
              url: 'https://new-private.example.com/store/v1',
              enabled: true,
              trustMode: 'official',
              hasAuthToken: true,
            },
          },
        }
      }
      return { ok: true, data: {} }
    })

    store.applyProjection(
      makeChromeProjection([], {
        status: 'ready',
        registryUrl: DEFAULT_PACKAGE_REGISTRY_URL,
        webStoreUrl: 'https://ginko.tapi.fun/store',
        updateCount: 0,
        feeds,
      }),
    )

    const wrapper = mount(PackagesSection, { global: { plugins: [env.pinia] } })
    await vi.waitFor(() => {
      expect(env.invokeSpy).toHaveBeenCalledWith('pkg_feed_list', {})
    })
    await nextTick()

    const officialRow = wrapper.find(`[data-feed-id="${OFFICIAL_PUBLIC_FEED_ID}"]`)
    expect(officialRow.find('[data-testid="feed-trust-official"]').exists()).toBe(true)
    expect(officialRow.find('[data-testid="feed-trust-custom"]').exists()).toBe(false)
    expect(officialRow.find(`[data-testid="feed-remove-${OFFICIAL_PUBLIC_FEED_ID}"]`).exists()).toBe(false)
    expect(officialRow.find('[data-testid="feed-reset-official"]').exists()).toBe(true)

    const privateRow = wrapper.find('[data-feed-id="official-private"]')
    expect(privateRow.find('[data-testid="feed-trust-official"]').exists()).toBe(true)
    expect(privateRow.find('[data-testid="feed-trust-custom"]').exists()).toBe(false)
    expect(privateRow.find('[data-testid="feed-has-token"]').text()).toContain('已配置令牌')

    const customRow = wrapper.find('[data-feed-id="community-custom"]')
    expect(customRow.find('[data-testid="feed-trust-custom"]').text()).toContain('自定义源')
    expect(customRow.text()).toContain('community-key-1')
    expect(customRow.find('[data-testid="feed-remove-community-custom"]').exists()).toBe(true)

    // 重置官方公开源
    await officialRow.find('[data-testid="feed-reset-official"]').trigger('click')
    await vi.waitFor(() => {
      expect(env.invokeSpy).toHaveBeenCalledWith('pkg_feed_reset_official', {})
      expect(wrapper.find('[data-testid="feed-add-open"]').attributes('disabled')).toBeUndefined()
    })

    // 添加自定义公钥源校验：缺 keyId/publicKeyPem 阻止提交
    await wrapper.find('[data-testid="feed-add-open"]').trigger('click')
    await nextTick()
    await wrapper.find('[data-testid="feed-form-name"]').setValue('测试源')
    await wrapper.find('[data-testid="feed-form-url"]').setValue('https://new-private.example.com/store/v1')
    await wrapper.find('[data-testid="feed-form-trust-custom"]').trigger('click')
    await wrapper.find('[data-testid="feed-form-submit"]').trigger('click')
    expect(wrapper.find('[data-testid="feed-form-validation-error"]').text()).toContain('keyId')

    // 切回官方信任根 + Bearer Token 提交，验证提交后不回显/不保留明文 Token
    await wrapper.find('[data-testid="feed-form-trust-official"]').trigger('click')
    await wrapper.find('[data-testid="feed-form-name"]').setValue('新私有源')
    const tokenValue = 'ephemeral_token_12345'
    await wrapper.find('[data-testid="feed-form-token"]').setValue(tokenValue)
    await wrapper.find('[data-testid="feed-form-submit"]').trigger('click')

    await vi.waitFor(() => {
      expect(env.invokeSpy).toHaveBeenCalledWith('pkg_feed_add', {
        name: '新私有源',
        url: 'https://new-private.example.com/store/v1',
        trustMode: 'official',
        authToken: tokenValue,
      })
      expect(wrapper.find('[data-testid="feed-editor-form"]').exists()).toBe(false)
    })
    await nextTick()
    expect(wrapper.html()).not.toContain(tokenValue)

    // 编辑已配置令牌的官方私有源：展示已配置令牌标识、密码框为空、支持清除令牌
    await wrapper.find('[data-testid="feed-edit-official-private"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="feed-form-token-configured"]').text()).toContain('已配置令牌')
    expect((wrapper.find('[data-testid="feed-form-token"]').element as HTMLInputElement).value).toBe('')
    expect(wrapper.find('[data-testid="feed-form-clear-token"]').exists()).toBe(true)

    wrapper.unmount()
  })

  it('商店目录渲染私有橱窗（禁直下 + 引导配置私有源 + 作者联系）、自定义源警示及已安装包作者/源信息', async () => {
    const store = useShellStore()
    const installedCustom: InstalledPackageView = {
      id: 'community-helper',
      version: 'community-helper@1.0.0',
      activeVersion: '1.0.0',
      availableLocalVersions: ['1.0.0'],
      hash: 'a'.repeat(64),
      source: 'official-store',
      feedId: 'community-custom',
      trustMode: 'custom-key',
      author: {
        id: 'community-dev',
        name: '社区开发者',
        contact: 'dev@example.org',
        url: 'https://community.example.com',
      },
      installedAt: '2026-12-25T00:00:00Z',
      name: '社区辅助插件',
      shortBadge: '社区',
      accent: 'amber',
      badgeClass: 'shell-package-badge-amber',
      description: '来自自定义源的示例插件',
      category: 'tools',
      portals: [],
      scripts: [],
      origins: ['https://example.com'],
      permissions: [],
      hasUpdate: false,
    }

    env.invokeSpy.mockImplementation(async (channel: string) => {
      if (channel === 'pkg_feed_list') {
        return { ok: true, data: { feeds: [BUILTIN_FEED, CUSTOM_KEY_FEED], statuses: [] } }
      }
      return { ok: true, data: {} }
    })

    store.applyProjection(
      makeChromeProjection([installedCustom], {
        status: 'ready',
        registryUrl: DEFAULT_PACKAGE_REGISTRY_URL,
        webStoreUrl: 'https://ginko.tapi.fun/store',
        updateCount: 0,
        feeds: [BUILTIN_FEED, CUSTOM_KEY_FEED],
        catalog: {
          schemaVersion: 1,
          seq: 4,
          publishedAt: '2026-12-25T00:00:00Z',
          packages: [
            {
              id: 'private-showcase-pkg',
              kind: 'platform',
              latest: '2.0.0',
              access: 'private',
              feedId: OFFICIAL_PUBLIC_FEED_ID,
              trustMode: 'official',
              author: {
                id: 'studio-example',
                name: '示例工作室',
                contact: 'access@example.org',
                url: 'https://studio.example.org',
              },
              display: {
                name: '私有示例套件',
                shortBadge: '私有',
                accent: 'violet',
                description: '仅向授权私有源分发的示例插件',
                category: 'analytics',
                portals: [],
              },
              versions: [],
            },
            {
              id: 'community-tool',
              kind: 'platform',
              latest: '1.3.0',
              access: 'public',
              feedId: 'community-custom',
              trustMode: 'custom-key',
              author: {
                id: 'community-dev',
                name: '社区开发者',
                contact: 'javascript:alert(1)',
              },
              display: {
                name: '社区自定义工具',
                shortBadge: '工具',
                accent: 'sky',
                description: '自定义公钥签名的扩展工具',
                category: 'tools',
                portals: [],
              },
              versions: [
                {
                  version: '1.3.0',
                  sdk: 1,
                  publishedAt: '2026-12-25T00:00:00Z',
                  changelog: '初始版本',
                  artifactUrl: 'packages/community-tool/1.3.0.gpkg',
                  metaUrl: 'packages/community-tool/1.3.0.meta.json',
                  sizeBytes: 1024,
                  archiveSha256: 'c'.repeat(64),
                  dirSha256: 'd'.repeat(64),
                  summary: {
                    origins: ['https://example.com'],
                    permissions: [],
                    downloadHosts: [],
                    writeActions: [],
                    hasAdapterJs: false,
                  },
                },
              ],
            },
          ],
        },
      }),
    )

    const wrapper = mount(PackagesSection, { global: { plugins: [env.pinia] } })
    await nextTick()

    // 已安装页签展示作者与自定义源警示
    const installedRow = wrapper.find('[data-testid="package-row"][data-package-id="community-helper"]')
    expect(installedRow.find('[data-testid="package-custom-source-badge"]').text()).toContain('自定义源')
    expect(installedRow.find('[data-testid="installed-package-author"]').text()).toContain('社区开发者')
    expect(installedRow.find('[data-testid="installed-package-author"]').text()).toContain('dev@example.org')

    // 切换到插件商店页签
    await wrapper.find('[data-testid="packages-tab-store"]').trigger('click')
    await nextTick()

    // 私有橱窗卡片：有私有橱窗标识、作者联系、引导配置私有源，无直接安装按钮
    const showcaseRow = wrapper.find('[data-testid="store-package-row"][data-package-id="private-showcase-pkg"]')
    expect(showcaseRow.find('[data-testid="store-showcase-badge"]').text()).toContain('私有橱窗')
    expect(showcaseRow.find('[data-testid="store-showcase-guidance"]').text()).toContain('私有源')
    expect(showcaseRow.find('[data-testid="store-showcase-guidance"]').text()).toContain('access@example.org')
    expect(showcaseRow.find('[data-testid="store-install-private-showcase-pkg"]').exists()).toBe(false)
    expect(showcaseRow.find('[data-testid="store-configure-feed-private-showcase-pkg"]').exists()).toBe(true)

    // 点击「配置私有源」展开下方添加订阅源表单
    await showcaseRow.find('[data-testid="store-configure-feed-private-showcase-pkg"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="feed-editor-form"]').exists()).toBe(true)

    // 自定义源商店卡片：标自定义源警示，且不渲染 javascript: 链接
    const customStoreRow = wrapper.find('[data-testid="store-package-row"][data-package-id="community-tool"]')
    expect(customStoreRow.find('[data-testid="store-custom-source-badge"]').text()).toContain('自定义源')
    expect(customStoreRow.find('[data-testid="store-install-community-tool"]').exists()).toBe(true)
    expect(customStoreRow.find('a[href^="javascript:"]').exists()).toBe(false)

    wrapper.unmount()
  })
})
