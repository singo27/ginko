// @vitest-environment happy-dom
/**
 * Layer 4 `PackageInstallDialog.vue` 无头组件挂载测试：
 * 覆盖权限 Diff 展示、不兼容版本禁用确认、安装/升级能力调用、取消/点外关闭、
 * 挂载在 `OverlayApp.vue` 内时 `Escape` 关闭浮层、作者/自定义源警示，以及跨包伴生权限摘要与升级 Diff（`specs/0033`）。
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ADDRESS_BAR_PINS,
  DEFAULT_CLOSE_BEHAVIOR,
  DEFAULT_SEARCH_ENGINE_TEMPLATE,
  DEFAULT_SHELL_TRANSPARENCY,
  DEFAULT_THEME_PREFERENCE,
  type ChromeProjection,
  type PackageInstallPreview,
  type PackageStoreState,
} from '@ginko/desktop-contracts'
import OverlayApp from '../../../src/shell/OverlayApp.vue'
import PackageInstallDialog from '../../../src/shell/components/dialogs/PackageInstallDialog.vue'
import { useShellStore } from '../../../src/shell/store'
import { installMockShellBridge, makeOverlayProjection, makeSession, makeSurface, type MockShellEnv } from './helpers'

function makePreview(overrides: Partial<PackageInstallPreview> = {}): PackageInstallPreview {
  return {
    packageId: 'hello',
    kind: 'platform',
    targetVersion: '1.2.0',
    minAppVersion: '0.1.0',
    appVersion: '0.4.2',
    compatible: true,
    sizeBytes: 4096,
    publishedAt: '2026-12-25T00:00:00Z',
    archiveSha256: '1111111111111111111111111111111111111111111111111111111111111111',
    dirSha256: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    changelog: '支持新版工作台接口',
    display: {
      name: '示例工作台',
      shortBadge: '示例',
      accent: 'indigo',
      description: '官方示例插件',
      category: 'tools',
      portals: [],
      scripts: [],
    },
    diff: {
      isFirstInstall: true,
      hasRiskExpansion: true,
      addedOrigins: ['https://example.com'],
      removedOrigins: [],
      addedPermissions: ['signed_fetch'],
      removedPermissions: [],
      addedDownloadHosts: [],
      removedDownloadHosts: [],
      addedDependencies: [],
      removedDependencies: [],
      addedWriteActions: ['hello.write_item'],
      addedPeerTools: [],
      removedPeerTools: [],
      addedPeerBindingScopes: [],
      addedPeerExports: [],
      hasAdapterJsChange: true,
    },
    ...overrides,
  }
}

function makeChromeProjectionWithStore(packageStore: PackageStoreState): ChromeProjection {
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
      installedPackages: [],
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

describe('PackageInstallDialog.vue Layer 4 模态挂载行为', () => {
  let env: MockShellEnv

  beforeEach(() => {
    env = installMockShellBridge('overlay')
  })

  afterEach(() => {
    env.cleanup()
    document.body.innerHTML = ''
  })

  it('渲染权限变更 Diff、点击确认调用 pkg_install 并关闭浮层', async () => {
    const store = useShellStore()
    const preview = makePreview()
    const surface = makeSurface({
      surfaceId: 'surf_pkg_install',
      band: 'modal',
      dismissal: { esc: true, outside: 'close', closeButton: true },
      content: {
        key: 'package-install',
        props: { packageId: 'hello', version: '1.2.0', preview },
      },
    })
    store.applyProjection(makeOverlayProjection({ surfaces: [surface] }))

    const wrapper = mount(PackageInstallDialog, {
      props: { surface },
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    expect(wrapper.find('[data-testid="package-install-dialog"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="package-diff-risk"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="package-custom-feed-warning"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('https://example.com')
    expect(wrapper.text()).toContain('signed_fetch')
    expect(wrapper.text()).toContain('hello.write_item')
    expect(wrapper.text()).toContain('adapter.js')
    expect(wrapper.text()).toContain('abcdef0123456789')

    await wrapper.find('[data-testid="package-install-confirm"]').trigger('click')
    await vi.waitFor(() => {
      expect(env.invokeSpy).toHaveBeenCalledWith('pkg_install', {
        packageId: 'hello',
        version: '1.2.0',
        expectedDirSha256: preview.dirSha256,
      })
      expect(env.invokeSpy).toHaveBeenCalledWith('ui_closeSurface', { surfaceId: 'surf_pkg_install' })
    })

    wrapper.unmount()
  })

  it('版本不兼容时展示告警并禁用确认按钮；升级模式调用 pkg_upgrade', async () => {
    const store = useShellStore()
    const incompatible = makePreview({ compatible: false, minAppVersion: '9.0.0' })
    const surfaceIncompat = makeSurface({
      surfaceId: 'surf_pkg_incompat',
      band: 'modal',
      content: { key: 'package-install', props: { packageId: 'hello', preview: incompatible } },
    })
    store.applyProjection(makeOverlayProjection({ revision: 1, surfaces: [surfaceIncompat] }))

    const wrapper = mount(PackageInstallDialog, {
      props: { surface: surfaceIncompat },
      global: { plugins: [env.pinia] },
    })
    await nextTick()
    expect(wrapper.find('[data-testid="package-incompatible-banner"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="package-install-confirm"]').attributes('disabled')).toBeDefined()
    wrapper.unmount()

    const upgradePreview = makePreview({
      currentVersion: '1.0.0',
      diff: {
        isFirstInstall: false,
        hasRiskExpansion: false,
        addedOrigins: [],
        removedOrigins: [],
        addedPermissions: [],
        removedPermissions: [],
        addedDownloadHosts: [],
        removedDownloadHosts: [],
        addedDependencies: [],
        removedDependencies: [],
        addedWriteActions: [],
        addedPeerTools: [],
        removedPeerTools: [],
        addedPeerBindingScopes: [],
        addedPeerExports: [],
        hasAdapterJsChange: false,
      },
    })
    const surfaceUpgrade = makeSurface({
      surfaceId: 'surf_pkg_upgrade',
      band: 'modal',
      content: { key: 'package-install', props: { packageId: 'hello', preview: upgradePreview } },
    })
    store.applyProjection(makeOverlayProjection({ revision: 2, surfaces: [surfaceUpgrade] }))

    const upgradeWrapper = mount(PackageInstallDialog, {
      props: { surface: surfaceUpgrade },
      global: { plugins: [env.pinia] },
    })
    await nextTick()
    expect(upgradeWrapper.find('[data-testid="package-diff-safe"]').exists()).toBe(true)
    expect(upgradeWrapper.find('[data-testid="package-risk-expansion-banner"]').exists()).toBe(false)
    await upgradeWrapper.find('[data-testid="package-install-confirm"]').trigger('click')
    await vi.waitFor(() => {
      expect(env.invokeSpy).toHaveBeenCalledWith('pkg_upgrade', {
        packageId: 'hello',
        version: '1.2.0',
        expectedDirSha256: upgradePreview.dirSha256,
      })
    })
    upgradeWrapper.unmount()
  })

  it('经 OverlayApp 挂载时 Escape 与取消按钮均走 ui_closeSurface，不误退出设置工作区', async () => {
    const store = useShellStore()
    const surface = makeSurface({
      surfaceId: 'surf_pkg_esc',
      band: 'modal',
      dismissal: { esc: true, outside: 'close', closeButton: true },
      content: { key: 'package-install', props: { packageId: 'hello', preview: makePreview() } },
    })
    store.applyProjection(makeOverlayProjection({ surfaces: [surface] }))

    const wrapper = mount(OverlayApp, {
      attachTo: document.body,
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    expect(wrapper.find('[data-testid="package-install-dialog"]').exists()).toBe(true)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    expect(env.invokeSpy).toHaveBeenCalledWith('ui_closeSurface', { surfaceId: 'surf_pkg_esc' })

    env.invokeSpy.mockClear()
    await wrapper.find('[data-testid="package-install-cancel"]').trigger('click')
    expect(env.invokeSpy).toHaveBeenCalledWith('ui_closeSurface', { surfaceId: 'surf_pkg_esc' })

    wrapper.unmount()
  })

  it('未传 preview 时自动调用 pkg_store_preview 拉取权限摘要', async () => {
    const store = useShellStore()
    const preview = makePreview()
    env.invokeSpy.mockImplementation(async (channel: string) => {
      if (channel === 'pkg_store_preview') return { ok: true, data: { preview } }
      return { ok: true, data: {} }
    })

    const surface = makeSurface({
      surfaceId: 'surf_pkg_fetch',
      band: 'modal',
      content: { key: 'package-install', props: { packageId: 'hello', version: '1.2.0' } },
    })
    store.applyProjection(makeOverlayProjection({ surfaces: [surface] }))

    const wrapper = mount(PackageInstallDialog, {
      props: { surface },
      global: { plugins: [env.pinia] },
    })
    await vi.waitFor(() => {
      expect(env.invokeSpy).toHaveBeenCalledWith('pkg_store_preview', { packageId: 'hello', version: '1.2.0' })
      expect(wrapper.text()).toContain('示例工作台')
    })

    wrapper.unmount()
  })

  it('展示自定义源告警、作者信息与升级跨包伴生权限 Diff（added/removed peer tools, scopes, exports）', async () => {
    const store = useShellStore()
    const preview = makePreview({
      packageId: 'example-companion',
      currentVersion: '1.0.0',
      targetVersion: '1.1.0',
      feedId: 'community-feed',
      trustMode: 'custom-key',
      author: {
        id: 'community-lab',
        name: '社区示例作者',
        contact: 'support@example.org',
        url: 'javascript:alert(1)',
      },
      diff: {
        isFirstInstall: false,
        hasRiskExpansion: true,
        addedOrigins: [],
        removedOrigins: [],
        addedPermissions: [],
        removedPermissions: [],
        addedDownloadHosts: ['cdn.example.org'],
        removedDownloadHosts: [],
        addedDependencies: [],
        removedDependencies: [],
        addedWriteActions: [],
        addedPeerTools: ['example-data:example_data_import_file'],
        removedPeerTools: ['example-data:example_data_legacy_sync'],
        addedPeerBindingScopes: ['example-data:scope-a'],
        addedPeerExports: ['example_companion_status'],
        hasAdapterJsChange: false,
      },
    })
    const surface = makeSurface({
      surfaceId: 'surf_pkg_peer_upgrade',
      band: 'modal',
      content: { key: 'package-install', props: { packageId: 'example-companion', preview } },
    })
    store.applyProjection(makeOverlayProjection({ surfaces: [surface] }))

    const wrapper = mount(PackageInstallDialog, {
      props: { surface },
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    expect(wrapper.find('[data-testid="package-install-custom-badge"]').text()).toContain('自定义源')
    expect(wrapper.find('[data-testid="package-custom-feed-warning"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="package-risk-expansion-banner"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="package-install-author"]').text()).toContain('社区示例作者')
    expect(wrapper.find('[data-testid="package-install-author"]').text()).toContain('support@example.org')
    expect(wrapper.html()).not.toContain('javascript:alert(1)')

    expect(wrapper.find('[data-testid="package-peer-permissions"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="package-peer-target"]').text()).toContain('example-data')
    expect(wrapper.find('[data-testid="package-peer-added-tools"]').text()).toContain(
      'example-data:example_data_import_file',
    )
    expect(wrapper.find('[data-testid="package-peer-removed-tools"]').text()).toContain(
      'example-data:example_data_legacy_sync',
    )
    expect(wrapper.find('[data-testid="package-peer-added-scopes"]').text()).toContain('example-data:scope-a')
    expect(wrapper.find('[data-testid="package-peer-added-exports"]').text()).toContain('example_companion_status')
    expect(wrapper.text()).toContain('Ed25519 自定义源公钥已验')
    expect(wrapper.text()).toContain('cdn.example.org')

    wrapper.unmount()
  })

  it('首次安装时结合目录 summary 展示 peerAccessTarget / peerTools / peerBindingScopes / peerExports', async () => {
    const store = useShellStore()
    store.applyProjection(
      makeChromeProjectionWithStore({
        status: 'ready',
        registryUrl: 'https://example.com/store/v1',
        webStoreUrl: 'https://example.com/store',
        updateCount: 0,
        feeds: [
          {
            id: 'official-private',
            name: '官方私有源',
            url: 'https://private.example.com/store/v1',
            enabled: true,
            trustMode: 'official',
            hasAuthToken: true,
          },
        ],
        catalog: {
          schemaVersion: 1,
          seq: 5,
          publishedAt: '2026-12-25T00:00:00Z',
          packages: [
            {
              id: 'example-companion',
              kind: 'platform',
              latest: '1.0.0',
              feedId: 'official-private',
              trustMode: 'official',
              display: {
                name: '示例伴生插件',
                shortBadge: '伴生',
                accent: 'emerald',
                description: '跨包伴生采集插件',
                category: 'tools',
                portals: [],
              },
              versions: [
                {
                  version: '1.0.0',
                  sdk: 1,
                  publishedAt: '2026-12-25T00:00:00Z',
                  changelog: '首个版本',
                  artifactUrl: 'packages/example-companion/1.0.0.gpkg',
                  metaUrl: 'packages/example-companion/1.0.0.meta.json',
                  sizeBytes: 2048,
                  archiveSha256: 'a'.repeat(64),
                  dirSha256: 'b'.repeat(64),
                  summary: {
                    origins: ['https://portal.example.com'],
                    permissions: [],
                    downloadHosts: [],
                    writeActions: [],
                    hasAdapterJs: false,
                    peerAccessTarget: 'example-data',
                    peerTools: ['example_data_entity_list', 'example_data_health'],
                    peerBindingScopes: ['scope-b'],
                    peerExports: ['example_companion_probe'],
                  },
                },
              ],
            },
          ],
        },
      }),
    )

    const preview = makePreview({
      packageId: 'example-companion',
      targetVersion: '1.0.0',
      feedId: 'official-private',
      trustMode: 'official',
      diff: {
        isFirstInstall: true,
        hasRiskExpansion: true,
        addedOrigins: ['https://portal.example.com'],
        removedOrigins: [],
        addedPermissions: [],
        removedPermissions: [],
        addedDownloadHosts: [],
        removedDownloadHosts: [],
        addedDependencies: [],
        removedDependencies: [],
        addedWriteActions: [],
        addedPeerTools: [],
        removedPeerTools: [],
        addedPeerBindingScopes: [],
        addedPeerExports: [],
        hasAdapterJsChange: false,
      },
    })
    const surface = makeSurface({
      surfaceId: 'surf_pkg_peer_fresh',
      band: 'modal',
      content: { key: 'package-install', props: { packageId: 'example-companion', preview } },
    })

    const wrapper = mount(PackageInstallDialog, {
      props: { surface },
      global: { plugins: [env.pinia] },
    })
    await nextTick()

    expect(wrapper.find('[data-testid="package-custom-feed-warning"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('官方私有源')
    expect(wrapper.find('[data-testid="package-peer-target"]').text()).toContain('example-data')
    expect(wrapper.find('[data-testid="package-peer-added-tools"]').text()).toContain(
      'example-data:example_data_entity_list',
    )
    expect(wrapper.find('[data-testid="package-peer-added-tools"]').text()).toContain(
      'example-data:example_data_health',
    )
    expect(wrapper.find('[data-testid="package-peer-added-scopes"]').text()).toContain('example-data:scope-b')
    expect(wrapper.find('[data-testid="package-peer-added-exports"]').text()).toContain('example_companion_probe')

    wrapper.unmount()
  })
})
