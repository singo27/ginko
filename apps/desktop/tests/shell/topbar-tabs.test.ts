/**
 * 贯通顶栏（`TopBar`）常驻标签切回浏览（`decisions/0046`）回归单测。
 */
import { createPinia, setActivePinia } from 'pinia'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShellBridge, ShellSnapshot } from '@ginko/contracts'
import { useShellStore } from '../../src/shell/store'
import { useTabs } from '../../src/shell/composables/useTabs'

function makeSnapshot(
  overrides: {
    platform?: 'macos' | 'windows' | 'linux'
    viewMode?: ShellSnapshot['window']['viewMode']
  } = {},
): ShellSnapshot {
  return {
    revision: 1,
    app: {
      platform: overrides.platform ?? 'macos',
      isDefaultBrowser: false,
      lastRunClean: true,
      mcpSocketPath: '/tmp/mcp.sock',
      mcpBridgePath: '/tmp/ginko-mcp.cjs',
      inboxCount: 0,
      effectiveTheme: 'light',
      startedPackageIds: ['alpha'],
      preferences: {
        bookmarkBarVisible: false,
        searchEngineTemplate: 'https://www.bing.com/search?q=%s',
        homeUrl: '',
        themePreference: 'light',
        uiScale: 1,
        closeBehavior: 'tray',
      },
      trayAvailable: false,
    },
    sessions: [
      {
        id: 'sess-1',
        name: '默认',
        color: 'crimson',
        health: 'ok',
        pinned: false,
        pendingCount: 0,
        proxyMode: 'direct',
        accountHint: null,
        userAgent: null,
      },
    ],
    windows: [
      {
        windowId: 'win-1',
        activeSessionId: 'sess-1',
        focused: true,
      },
    ],
    window: {
      windowId: 'win-1',
      activeSessionId: 'sess-1',
      activeTabId: 'tab-1',
      activeTabBookmarked: false,
      bookmarksRevision: 1,
      canGoBack: false,
      canGoForward: false,
      loading: false,
      maxVisibleTabsPerSession: 50,
      mirroringTabId: null,
      viewMode: overrides.viewMode ?? { kind: 'browse' },
      tabs: [
        {
          tabId: 'tab-1',
          sessionId: 'sess-1',
          title: '新标签页',
          url: 'about:blank',
          active: true,
          loading: false,
          pinned: false,
          muted: false,
          zoomFactor: 1,
          lendStatus: 'none',
          lastReadBy: null,
        },
        {
          tabId: 'tab-2',
          sessionId: 'sess-1',
          title: '订单列表',
          url: 'https://example.com/orders',
          active: false,
          loading: false,
          pinned: false,
          muted: false,
          zoomFactor: 1,
          lendStatus: 'none',
          lastReadBy: null,
        },
      ],
      agentTabs: [],
      downloads: [],
      find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
      surfaces: [],
      decisions: [],
    },
  }
}

describe('贯通顶栏常驻标签与视图切回（0046）', () => {
  const invokeSpy = vi.fn()
  const fakeBridge: ShellBridge = {
    viewKind: 'chrome',
    hello: async () => ({
      protocolVersion: 1,
      cursor: 0,
      projection: {
        viewKind: 'chrome',
        revision: 1,
        ...makeSnapshot(),
      },
    }),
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

  it('处于设置页时点击常驻顶栏标签，自动切回 browse 视图并激活目标标签', async () => {
    const store = useShellStore()
    store.applySnapshot(makeSnapshot({ viewMode: { kind: 'settings', section: 'pairing' } }))
    expect(store.ui.rightView).toBe('settings')

    const { activateTab } = useTabs()
    activateTab('tab-2')
    await Promise.resolve()

    expect(store.ui.rightView).toBe('session')
    expect(invokeSpy).toHaveBeenCalledWith('ui_setViewMode', { mode: { kind: 'browse' } })
    expect(invokeSpy).toHaveBeenCalledWith('tab_activate', { tabId: 'tab-2' })
  })

  it('处于平台独立页时点击顶栏「+ 新建标签」，自动切回 browse 视图并新建标签', async () => {
    const store = useShellStore()
    store.applySnapshot(makeSnapshot({ viewMode: { kind: 'workspace', packageId: 'alpha' } }))
    expect(store.ui.rightView).toBe('package')

    const { newTab } = useTabs()
    newTab()
    await Promise.resolve()

    expect(store.ui.rightView).toBe('session')
    expect(invokeSpy).toHaveBeenCalledWith('ui_setViewMode', { mode: { kind: 'browse' } })
    expect(invokeSpy).toHaveBeenCalledWith('tab_open', {})
  })

  it('已在浏览态时点击标签，只触发 tab_activate 而不重复发 ui_setViewMode', async () => {
    const store = useShellStore()
    store.applySnapshot(makeSnapshot({ viewMode: { kind: 'browse' } }))
    expect(store.ui.rightView).toBe('session')

    const { activateTab } = useTabs()
    activateTab('tab-2')
    await Promise.resolve()

    expect(invokeSpy).not.toHaveBeenCalledWith('ui_setViewMode', expect.anything())
    expect(invokeSpy).toHaveBeenCalledWith('tab_activate', { tabId: 'tab-2' })
  })
})
