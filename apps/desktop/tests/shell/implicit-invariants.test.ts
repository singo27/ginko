/**
 * Shell 隐式不变量回归单测：
 * - PL-F2：已连接态收到 `reset`（含 `revision === 0`）必须无条件强制应用投影快照，绝不静默丢弃。
 */
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import type { ChromeProjection, ShellSnapshot } from '@ginko/desktop-contracts'
import { useShellStore } from '../../src/shell/store'

function makeChromeProjection(revision: number, title: string, activeSessionName: string): ChromeProjection {
  const snapshot: ShellSnapshot = {
    revision,
    app: {
      platform: 'linux',
      isDefaultBrowser: false,
      lastRunClean: true,
      mcpSocketPath: '/tmp/mcp.sock',
      mcpBridgePath: '/tmp/ginko-mcp.cjs',
      inboxCount: 0,
      effectiveTheme: 'light',
      startedPackageIds: [],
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
        id: 'ses_1',
        name: activeSessionName,
        color: 'crimson',
        health: 'unknown',
        pinned: false,
        pendingCount: 0,
        proxyMode: 'direct',
        accountHint: null,
        userAgent: null,
      },
    ],
    windows: [
      {
        windowId: 'win_1',
        activeSessionId: 'ses_1',
        focused: true,
      },
    ],
    window: {
      windowId: 'win_1',
      activeSessionId: 'ses_1',
      activeTabId: 'tab_1',
      activeTabBookmarked: false,
      bookmarksRevision: 1,
      canGoBack: false,
      canGoForward: false,
      loading: false,
      maxVisibleTabsPerSession: 50,
      mirroringTabId: null,
      viewMode: { kind: 'browse' },
      tabs: [
        {
          tabId: 'tab_1',
          sessionId: 'ses_1',
          title,
          url: 'https://example.com',
          active: true,
          loading: false,
          pinned: false,
          muted: false,
          zoomFactor: 1,
          lendStatus: 'none',
        },
      ],
      agentTabs: [],
      surfaces: [],
      decisions: [],
      notices: [],
    },
  }
  return {
    viewKind: 'chrome',
    ...snapshot,
  }
}

describe('Shell 隐式不变量回归（PL-F2）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('PL-F2：connected === true 且 projectionRevision > 0 时收到 revision === 0 的 reset 帧必须强制应用快照', () => {
    const store = useShellStore()

    // 1. 初始 welcome(revision=5) 建立已连接态
    store.applyOutbound({
      t: 'welcome',
      protocolVersion: 1,
      viewKind: 'chrome',
      projection: makeChromeProjection(5, '旧页面', '旧身份'),
    })
    expect(store.connected).toBe(true)
    expect(store.projectionRevision).toBe(5)
    expect(store.snapshot?.window.tabs[0]?.title).toBe('旧页面')

    // 2. 常规低版本 projection(revision=3) 仍按单调性丢弃
    store.applyOutbound({
      t: 'projection',
      projection: makeChromeProjection(3, '过期页面', '过期身份'),
    })
    expect(store.projectionRevision).toBe(5)
    expect(store.snapshot?.window.tabs[0]?.title).toBe('旧页面')

    // 3. 收到 reset(revision=0) 时必须无条件重置并覆盖快照
    store.applyOutbound({
      t: 'reset',
      reason: 'resync',
      projection: makeChromeProjection(0, '重置后新页面', '重置后身份'),
    })
    expect(store.connected).toBe(true)
    expect(store.projectionRevision).toBe(0)
    expect(store.snapshot?.window.tabs[0]?.title).toBe('重置后新页面')
    expect(store.snapshot?.sessions[0]?.name).toBe('重置后身份')

    // 4. reset 后新版本 projection(revision=1) 正常递增应用
    store.applyOutbound({
      t: 'projection',
      projection: makeChromeProjection(1, '续传页面', '重置后身份'),
    })
    expect(store.projectionRevision).toBe(1)
    expect(store.snapshot?.window.tabs[0]?.title).toBe('续传页面')
  })
})
