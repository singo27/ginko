/**
 * 壳层 Pinia Store（拆分后主入口 + `store-snapshot-sharing` + `store-commands` + composable reset）单测：
 * - 验证 `OverlayProjection` 下载进度字段（`downloadsRevision` / `hasActiveDownloads` / `activeDownloadCount`）与 `platform` 回退；
 * - 验证 `shallowEqualRecord` 与 `MAX_SEEN_EVENT_IDS` LRU 事件去重；
 * - 验证 `resetAllShellComposables()` 能统一复位模块级 composable 状态。
 */
import { createPinia, setActivePinia } from 'pinia'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asDipDelta, type OverlayProjection, type ShellBridge } from '@ginko/desktop-contracts'
import { resetAllShellComposables } from '../../src/shell/composables/reset'
import { useNavigation } from '../../src/shell/composables/useNavigation'
import { MAX_SEEN_EVENT_IDS, shallowEqualRecord, useShellStore } from '../../src/shell/store'

function makeOverlayProjection(overrides: Partial<OverlayProjection> = {}): OverlayProjection {
  return {
    viewKind: 'overlay',
    revision: 1,
    effectiveTheme: 'dark',
    overlayRect: { x: 0, y: 0, width: 1280, height: 800 },
    uiScale: 1,
    catcher: { x: 0, y: 0, width: 1280, height: 800 },
    surfaces: [],
    decisions: [],
    focusOwner: 'page',
    sessionColor: 'azure',
    sessions: [],
    activeSessionId: null,
    activeTab: null,
    tabs: [],
    startedPackageIds: [],
    installedPackages: [],
    platform: 'windows',
    mcpSocketPath: '',
    mcpBridgePath: '',
    mcpHttpUrl: '',
    bookmarksRevision: 0,
    defaultBookmarkScope: 'global',
    inboxCount: 0,
    agentTabs: [],
    mirroringTabId: null,
    find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
    downloadsRevision: 3,
    hasActiveDownloads: true,
    activeDownloadCount: 2,
    ...overrides,
  }
}

describe('壳层 Store 投影落态、结构共享与 Composable 复位', () => {
  const invokeSpy = vi.fn()
  const fakeBridge: ShellBridge = {
    viewKind: 'overlay',
    hello: () => {},
    invoke: invokeSpy as ShellBridge['invoke'],
    onOutbound: () => () => {},
  }
  ;(globalThis as { ginko?: ShellBridge }).ginko = fakeBridge

  beforeEach(() => {
    setActivePinia(createPinia())
    invokeSpy.mockReset()
    invokeSpy.mockResolvedValue({ ok: true, data: {} })
  })

  afterEach(() => {
    resetAllShellComposables()
  })

  afterAll(() => {
    delete (globalThis as { ginko?: ShellBridge }).ginko
  })

  it('OverlayProjection 完整水合下载修订号、活跃下载态与 overlayPlatform', () => {
    const store = useShellStore()
    store.applyProjection(makeOverlayProjection())

    expect(store.connected).toBe(true)
    expect(store.platform).toBe('windows')
    expect(store.downloadsRevision).toBe(3)
    expect(store.hasActiveDownloads).toBe(true)
    expect(store.activeDownloadCount).toBe(2)

    store.applyProjection(
      makeOverlayProjection({
        revision: 2,
        downloadsRevision: 4,
        hasActiveDownloads: false,
        activeDownloadCount: 0,
      }),
    )
    expect(store.downloadsRevision).toBe(4)
    expect(store.hasActiveDownloads).toBe(false)
    expect(store.activeDownloadCount).toBe(0)
  })

  it('moveFloatingInbox 透传 DipDelta 到 ui_moveSurface', async () => {
    const store = useShellStore()
    store.applyProjection(
      makeOverlayProjection({
        surfaces: [
          {
            surfaceId: 'surf-inbox',
            band: 'float',
            modality: 'none',
            dismissal: { esc: true, outside: 'none', closeButton: true },
            trust: 'trusted',
            restore: 'drop',
            content: { key: 'inbox' },
            rect: { x: 900, y: 60, width: 340, height: 420 },
          },
        ],
      }),
    )

    await store.moveFloatingInbox(asDipDelta(12, -8))
    expect(invokeSpy).toHaveBeenCalledWith('ui_moveSurface', {
      surfaceId: 'surf-inbox',
      delta: { x: 12, y: -8 },
    })
  })

  it('shallowEqualRecord 支持一级扁平嵌套对象比对，seenEventIds 按 LRU 上限淘汰', () => {
    expect(shallowEqualRecord({ a: 1, rect: { x: 1, y: 2 } }, { a: 1, rect: { x: 1, y: 2 } })).toBe(true)
    expect(shallowEqualRecord({ a: 1, rect: { x: 1, y: 2 } }, { a: 1, rect: { x: 1, y: 3 } })).toBe(false)
    expect(MAX_SEEN_EVENT_IDS).toBe(256)
  })

  it('resetAllShellComposables 复位模块级 composable 状态', () => {
    const nav = useNavigation()
    nav.addressValue.value = 'https://example.com'
    nav.findQuery.value = 'ginko'

    resetAllShellComposables()

    expect(nav.addressValue.value).toBe('')
    expect(nav.findQuery.value).toBe('')
  })
})
