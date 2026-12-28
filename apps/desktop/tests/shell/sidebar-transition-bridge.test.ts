/**
 * 侧栏展开/收起视口快照桥接状态机单测：
 * - 完整闭环：capture → hold → flip → finishSidebarTransition → commit；
 * - 捕获失败 / 超时返回 null 时零阻塞回退实时缩放；
 * - 过渡中途反向触发复用现有快照、不重复 capture；
 * - 非浏览态（设置/平台页）直接切换、零 IPC 开销；
 * - abortSidebarBridge 立即清理并向主进程补发 commit。
 */
import { createPinia, setActivePinia } from 'pinia'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShellBridge, ShellSnapshot, ViewportRect } from '@ginko/desktop-contracts'
import { useShellStore } from '../../src/shell/store'

const invokeSpy = vi.fn()
const fakeBridge: ShellBridge = {
  viewKind: 'chrome',
  hello: () => {},
  invoke: invokeSpy as ShellBridge['invoke'],
  onOutbound: () => () => {},
}
;(globalThis as { ginko?: ShellBridge }).ginko = fakeBridge

const initialRect: ViewportRect = { x: 229, y: 101, width: 1040, height: 748 }
const collapsedRect: ViewportRect = { x: 73, y: 101, width: 1196, height: 748 }

function makeMinimalSnapshot(): ShellSnapshot {
  return {
    app: {
      platform: 'linux',
      version: '0.2.1',
      mcpPort: null,
      mcpEnabled: false,
      lastRunClean: true,
      preferences: {
        themePreference: 'dark',
        effectiveTheme: 'dark',
        uiScale: 1,
        bookmarkBarVisible: false,
        defaultSearchEngine: 'bing',
        closeBehavior: 'quit',
        trayAvailable: false,
      },
      startedPackageIds: [],
      pendingDecisionCount: 0,
      pendingDecisions: [],
      pairedClients: [],
      activeClients: [],
      proxyPool: [],
    },
    sessions: [
      {
        id: 's1',
        name: '默认',
        color: 'crimson',
        pinned: false,
        orderIndex: 0,
        health: 'ok',
        pendingCount: 0,
        tabCount: 1,
        openInWindowIds: ['w1'],
        createdAt: 1,
        lastUsedAt: 1,
      },
    ],
    windows: [],
    window: {
      windowId: 'w1',
      activeSessionId: 's1',
      activeTabId: 't1',
      viewMode: { kind: 'browse' },
      tabs: [
        {
          tabId: 't1',
          sessionId: 's1',
          title: '测试页',
          url: 'https://example.com',
          active: true,
          pinned: false,
          muted: false,
          loading: false,
          canGoBack: false,
          canGoForward: false,
          zoomFactor: 1,
          lendStatus: 'none',
          ownerClientId: null,
          ownerClientName: null,
          controlled: false,
          lastReadBy: null,
        },
      ],
      bookmarks: [],
      downloads: [],
      find: { open: false, query: '', activeMatch: 0, totalMatches: 0 },
      surfaces: [],
      notices: [],
      focusOwner: 'page',
      canGoBack: false,
      canGoForward: false,
      loading: false,
      zoomFactor: 1,
      mirroringTabId: null,
    },
  } as unknown as ShellSnapshot
}

describe('侧栏展开/收起视口快照桥接状态机', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    invokeSpy.mockReset()
  })

  afterEach(() => {
    const store = useShellStore()
    store.abortSidebarBridge()
    store.registerViewportMeasurer(null)
  })

  afterAll(() => {
    delete (globalThis as { ginko?: ShellBridge }).ginko
  })

  it('浏览态完整走完 capture → hold → 翻转 → commit 并清理快照', async () => {
    const store = useShellStore()
    store.snapshot = makeMinimalSnapshot()
    let currentRect = initialRect
    store.registerViewportMeasurer(() => currentRect)
    invokeSpy.mockImplementation(async (_channel: string, input: { transition?: string }) => {
      if (input.transition === 'capture') {
        return { ok: true, data: { ok: true, snapshotDataUrl: 'data:image/jpeg;base64,AAA=' } }
      }
      return { ok: true, data: { ok: true } }
    })

    expect(store.ui.sidebarCollapsed).toBe(false)
    await store.toggleSidebarCollapsed()

    expect(store.ui.sidebarCollapsed).toBe(true)
    expect(store.ui.sidebarBridging).toBe(true)
    expect(store.ui.viewportSnapshotUrl).toBe('data:image/jpeg;base64,AAA=')
    expect(invokeSpy).toHaveBeenNthCalledWith(1, 'layout_reportViewport', {
      rect: initialRect,
      transition: 'capture',
    })
    expect(invokeSpy).toHaveBeenNthCalledWith(2, 'layout_reportViewport', {
      rect: initialRect,
      transition: 'hold',
    })

    currentRect = collapsedRect
    await store.finishSidebarTransition()

    expect(store.ui.sidebarBridging).toBe(false)
    expect(store.ui.viewportSnapshotUrl).toBeNull()
    expect(invokeSpy).toHaveBeenNthCalledWith(3, 'layout_reportViewport', {
      rect: collapsedRect,
      transition: 'commit',
    })
  })

  it('capture 返回 null 时跳过 hold 并直接翻转侧栏（超时/静默自测回退）', async () => {
    const store = useShellStore()
    store.snapshot = makeMinimalSnapshot()
    store.registerViewportMeasurer(() => initialRect)
    invokeSpy.mockResolvedValue({ ok: true, data: { ok: true, snapshotDataUrl: null } })

    await store.toggleSidebarCollapsed()

    expect(store.ui.sidebarCollapsed).toBe(true)
    expect(store.ui.sidebarBridging).toBe(false)
    expect(store.ui.viewportSnapshotUrl).toBeNull()
    expect(invokeSpy).toHaveBeenCalledTimes(1)
    expect(invokeSpy).toHaveBeenCalledWith('layout_reportViewport', {
      rect: initialRect,
      transition: 'capture',
    })
  })

  it('过渡中途反向点击复用现有快照、不重复 capture 并续期 hold', async () => {
    const store = useShellStore()
    store.snapshot = makeMinimalSnapshot()
    store.registerViewportMeasurer(() => initialRect)
    invokeSpy.mockImplementation(async (_channel: string, input: { transition?: string }) => {
      if (input.transition === 'capture') {
        return { ok: true, data: { ok: true, snapshotDataUrl: 'data:image/jpeg;base64,BBB=' } }
      }
      return { ok: true, data: { ok: true } }
    })

    await store.toggleSidebarCollapsed()
    expect(store.ui.sidebarCollapsed).toBe(true)
    expect(store.ui.sidebarBridging).toBe(true)

    await store.toggleSidebarCollapsed()
    expect(store.ui.sidebarCollapsed).toBe(false)
    expect(store.ui.sidebarBridging).toBe(true)
    expect(store.ui.viewportSnapshotUrl).toBe('data:image/jpeg;base64,BBB=')

    const transitions = invokeSpy.mock.calls.map((call) => (call[1] as { transition?: string }).transition)
    expect(transitions).toEqual(['capture', 'hold', 'hold'])
  })

  it('非浏览态（设置页）切换侧栏不触发 capture 或 hold', async () => {
    const store = useShellStore()
    store.snapshot = makeMinimalSnapshot()
    store.ui.rightView = 'settings'
    store.registerViewportMeasurer(() => initialRect)

    await store.toggleSidebarCollapsed()

    expect(store.ui.sidebarCollapsed).toBe(true)
    expect(store.ui.sidebarBridging).toBe(false)
    expect(invokeSpy).not.toHaveBeenCalled()
  })

  it('abortSidebarBridge 立即清空快照并向主进程补发 commit', async () => {
    const store = useShellStore()
    store.snapshot = makeMinimalSnapshot()
    store.registerViewportMeasurer(() => initialRect)
    invokeSpy.mockImplementation(async (_channel: string, input: { transition?: string }) => {
      if (input.transition === 'capture') {
        return { ok: true, data: { ok: true, snapshotDataUrl: 'data:image/jpeg;base64,CCC=' } }
      }
      return { ok: true, data: { ok: true } }
    })

    await store.toggleSidebarCollapsed()
    expect(store.ui.sidebarBridging).toBe(true)

    store.abortSidebarBridge()

    expect(store.ui.sidebarBridging).toBe(false)
    expect(store.ui.viewportSnapshotUrl).toBeNull()
    expect(invokeSpy).toHaveBeenLastCalledWith('layout_reportViewport', {
      rect: initialRect,
      transition: 'commit',
    })
  })
})
