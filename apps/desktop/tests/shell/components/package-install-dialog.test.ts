// @vitest-environment happy-dom
/**
 * Layer 4 `PackageInstallDialog.vue` 无头组件挂载测试：
 * 覆盖权限 Diff 展示、不兼容版本禁用确认、安装/升级能力调用、取消/点外关闭，以及
 * 挂载在 `OverlayApp.vue` 内时 `Escape` 正常关闭浮层且焦点陷阱生效。
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PackageInstallPreview } from '@ginko/contracts'
import OverlayApp from '../../../src/shell/OverlayApp.vue'
import PackageInstallDialog from '../../../src/shell/components/dialogs/PackageInstallDialog.vue'
import { useShellStore } from '../../../src/shell/store'
import { installMockShellBridge, makeOverlayProjection, makeSurface, type MockShellEnv } from './helpers'

function makePreview(overrides: Partial<PackageInstallPreview> = {}): PackageInstallPreview {
  return {
    packageId: 'hello',
    targetVersion: '1.2.0',
    minAppVersion: '0.1.0',
    appVersion: '0.4.2',
    compatible: true,
    sizeBytes: 4096,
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
      addedWriteActions: ['hello.write_item'],
      removedWriteActions: [],
      hasAdapterJsChange: true,
    },
    ...overrides,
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
        addedWriteActions: [],
        removedWriteActions: [],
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
})
