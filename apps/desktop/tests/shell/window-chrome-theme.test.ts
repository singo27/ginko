/**
 * 窗口控制按钮（Win/Linux `titleBarOverlay`）主题同步与跨视图加载零覆盖回归单测。
 */
import { EventEmitter } from 'node:events'
import { effectScope, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  THEME_CHROME_PALETTE,
  THEME_WINDOW_BACKGROUND,
  type ShellBridge,
  type ShellSnapshot,
} from '@ginko/desktop-contracts'

type OverlayCall = { height: number; color: string; symbolColor: string }

type FakeWebContents = EventEmitter & {
  id: number
  destroyed: boolean
  zoomFactors: number[]
  executedScripts: string[]
  isDestroyed: () => boolean
  close: () => void
  send: () => void
  loadURL: () => Promise<void>
  loadFile: () => Promise<void>
  setWindowOpenHandler: () => void
  setZoomFactor: (factor: number) => void
  executeJavaScript: (code: string) => Promise<unknown>
  focus: () => void
}

type FakeWebContentsView = {
  webContents: FakeWebContents
  backgroundColors: string[]
  setBackgroundColor: (color: string) => void
  setBounds: () => void
  getBounds: () => { x: number; y: number; width: number; height: number }
  setVisible: () => void
  setBorderRadius: () => void
}

type FakeBaseWindow = EventEmitter & {
  ctorOptions: Record<string, unknown>
  backgroundColors: string[]
  overlayCalls: OverlayCall[]
}

const electronHarness = vi.hoisted(() => {
  let nextId = 1
  const createdWindows: FakeBaseWindow[] = []
  const createdViews: FakeWebContentsView[] = []
  const state = {
    shouldUseDarkColors: false,
  }
  return {
    createdWindows,
    createdViews,
    state,
    allocateId: () => nextId++,
    reset: () => {
      createdWindows.length = 0
      createdViews.length = 0
      state.shouldUseDarkColors = false
    },
  }
})

vi.mock('electron', async () => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events')

  class MockWebContentsView {
    readonly webContents: FakeWebContents
    readonly backgroundColors: string[] = []

    constructor() {
      const emitter = new NodeEventEmitter()
      const wc = Object.assign(emitter, {
        id: electronHarness.allocateId(),
        destroyed: false,
        zoomFactors: [] as number[],
        executedScripts: [] as string[],
        isDestroyed: () => wc.destroyed,
        close: () => {
          wc.destroyed = true
        },
        send: () => {},
        loadURL: async () => {},
        loadFile: async () => {},
        setWindowOpenHandler: () => {},
        setZoomFactor: (factor: number) => {
          wc.zoomFactors.push(factor)
        },
        executeJavaScript: async (code: string) => {
          wc.executedScripts.push(code)
          return undefined
        },
        focus: () => {},
      })
      this.webContents = wc
      electronHarness.createdViews.push(this as unknown as FakeWebContentsView)
    }

    setBackgroundColor(color: string): void {
      this.backgroundColors.push(color)
    }
    setBounds(): void {}
    getBounds(): { x: number; y: number; width: number; height: number } {
      return { x: 0, y: 0, width: 1280, height: 860 }
    }
    setVisible(): void {}
    setBorderRadius(): void {}
  }

  class MockBaseWindow extends NodeEventEmitter {
    private destroyed = false
    readonly ctorOptions: Record<string, unknown>
    readonly backgroundColors: string[] = []
    readonly overlayCalls: OverlayCall[] = []
    readonly contentView = {
      addChildView: () => {},
      removeChildView: () => {},
    }

    constructor(opts: Record<string, unknown>) {
      super()
      this.ctorOptions = opts
      electronHarness.createdWindows.push(this as unknown as FakeBaseWindow)
    }

    isDestroyed(): boolean {
      return this.destroyed
    }
    isFocused(): boolean {
      return true
    }
    getBounds(): { x: number; y: number; width: number; height: number } {
      return { x: 0, y: 0, width: 1280, height: 860 }
    }
    getNormalBounds(): { x: number; y: number; width: number; height: number } {
      return { x: 0, y: 0, width: 1280, height: 860 }
    }
    getContentBounds(): { x: number; y: number; width: number; height: number } {
      return { x: 0, y: 0, width: 1280, height: 860 }
    }
    setBounds(): void {}
    setBackgroundColor(color: string): void {
      this.backgroundColors.push(color)
    }
    setTitleBarOverlay(overlay: OverlayCall): void {
      this.overlayCalls.push(overlay)
    }
    setWindowButtonPosition(): void {}
    setTitle(): void {}
    getTitle(): string {
      return 'Ginko'
    }
    show(): void {}
    showInactive(): void {}
    focus(): void {}
    close(): void {
      this.destroyed = true
      this.emit('closed')
    }
  }

  return {
    BaseWindow: MockBaseWindow,
    WebContentsView: MockWebContentsView,
    nativeTheme: {
      get shouldUseDarkColors() {
        return electronHarness.state.shouldUseDarkColors
      },
      on: () => {},
      off: () => {},
    },
  }
})

import { WindowHost } from '../../src/adapters/electron/window-host'
import { useWindowChrome } from '../../src/shell/composables/useWindowChrome'
import { useShellStore } from '../../src/shell/store'

function makeSnapshot(effectiveTheme: 'light' | 'dark' = 'light'): ShellSnapshot {
  return {
    revision: 1,
    app: {
      name: 'Ginko',
      version: '0.2.1',
      platform: 'linux',
      effectiveTheme,
      isDefaultBrowser: false,
      defaultBrowserPrompted: false,
      preferences: {
        bookmarkBarVisible: false,
        searchEngineTemplate: 'https://www.bing.com/search?q=%s',
        homeUrl: '',
        themePreference: 'system',
        uiScale: 1,
        closeBehavior: 'tray',
      },
      startedPackageIds: [],
      mcpSocketPath: '/tmp/mcp.sock',
      mcpBridgePath: '/tmp/ginko-mcp.cjs',
      mcpHttpUrl: '',
      lastRunClean: true,
      trayAvailable: false,
    },
    sessions: [
      {
        id: 'ses_1',
        name: '我的身份',
        color: 'crimson',
        platform: 'custom',
        health: 'valid',
        proxy: { mode: 'system' },
        proxySource: 'system',
        lastUsedAt: 1_700_000_000_000,
        pinned: false,
        pendingCount: 0,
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
      tabs: [],
      agentTabs: [],
      downloads: [],
      find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
      surfaces: [],
      decisions: [],
      inboxCount: 0,
    },
  }
}

describe('WindowHost 系统窗口按钮（titleBarOverlay）主题同步', () => {
  beforeEach(() => {
    electronHarness.reset()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete (globalThis as { ginko?: ShellBridge }).ginko
  })

  it('浅色初始主题建窗后，applyUiScale / overlay did-finish-load / ensureNoticeView 均不会把按钮刷回深色', () => {
    // 即使 nativeTheme 暂时为 dark，显式传入的权威 initialTheme ('light') 也必须优先
    electronHarness.state.shouldUseDarkColors = true
    const host = new WindowHost({
      windowId: 'win_light',
      shellEntry: { type: 'url', url: 'https://ginko.local/shell' },
      preloadPath: '/tmp/preload.cjs',
      title: 'Ginko',
      initialTheme: 'light',
      onClosed: () => {},
      onRendererGone: () => {},
    })

    const win = electronHarness.createdWindows[0]!
    expect(win.ctorOptions['backgroundColor']).toBe(THEME_WINDOW_BACKGROUND.light)
    expect(win.ctorOptions['titleBarOverlay']).toEqual({
      height: 47,
      color: THEME_CHROME_PALETTE.light.color,
      symbolColor: THEME_CHROME_PALETTE.light.symbolColor,
    })

    // createWindow 紧接调用的 applyUiScale(1) 必须保持浅色，不能退回默认 dark
    host.applyUiScale(1)
    expect(win.overlayCalls).toEqual([
      {
        height: 47,
        color: THEME_CHROME_PALETTE.light.color,
        symbolColor: THEME_CHROME_PALETTE.light.symbolColor,
      },
    ])

    // 壳层挂载后上报 CSS 实测浅色
    const measuredLight = { color: '#e6ebf2', symbolColor: '#434c5d' }
    host.updateWindowControls(measuredLight)
    expect(win.overlayCalls.at(-1)).toEqual({ height: 47, ...measuredLight })

    // 随后 overlay / chrome 触发 did-finish-load，以及运行期惰性创建 noticeView，均不得重刷或覆盖按钮配色
    const callsBeforeViewLoads = win.overlayCalls.length
    const [chromeView, overlayView] = electronHarness.createdViews
    overlayView!.webContents.emit('did-finish-load')
    chromeView!.webContents.emit('did-finish-load')
    host.ensureNoticeView()
    const noticeView = electronHarness.createdViews[2]!
    noticeView.webContents.emit('did-finish-load')

    expect(win.overlayCalls).toHaveLength(callsBeforeViewLoads)
    expect(noticeView.webContents.zoomFactors).toEqual([1, 1])
  })

  it('缩放变更保留壳层上报的实测配色仅重算高度，显式 applyTheme 才切换整套主题调色板', () => {
    const host = new WindowHost({
      windowId: 'win_scale',
      shellEntry: { type: 'url', url: 'https://ginko.local/shell' },
      preloadPath: '/tmp/preload.cjs',
      title: 'Ginko',
      initialTheme: 'light',
      onClosed: () => {},
      onRendererGone: () => {},
    })
    const win = electronHarness.createdWindows[0]!

    const customPalette = { color: '#e8edf5', symbolColor: '#404859' }
    host.updateWindowControls(customPalette)
    host.applyUiScale(1.25)

    // 48 * 1.25 = 60 -> titleBarOverlayHeight(60) = 59，颜色保留 customPalette
    expect(win.overlayCalls.at(-1)).toEqual({
      height: 59,
      ...customPalette,
    })

    // 切换到深色主题：同步窗口底色与深色系统按钮调色板，且维持 1.25x 高度 59
    host.applyTheme('dark')
    expect(win.backgroundColors.at(-1)).toBe(THEME_WINDOW_BACKGROUND.dark)
    expect(win.overlayCalls.at(-1)).toEqual({
      height: 59,
      color: THEME_CHROME_PALETTE.dark.color,
      symbolColor: THEME_CHROME_PALETTE.dark.symbolColor,
    })
  })

  it('useWindowChrome 在上报失败时回滚去重缓存允许重试，成功后去重，且无 CSS 变量时按当前主题兜底', async () => {
    const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve))
    setActivePinia(createPinia())
    const invokeSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error('IPC 暂不可用'))
      .mockResolvedValue({ ok: true, data: { ok: true } })

    ;(globalThis as { ginko?: ShellBridge }).ginko = {
      viewKind: 'chrome',
      hello: () => {},
      invoke: invokeSpy as ShellBridge['invoke'],
      onOutbound: () => () => {},
    }
    vi.stubGlobal('window', {
      innerWidth: 1280,
      addEventListener: () => {},
      removeEventListener: () => {},
    })
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('getComputedStyle', () => ({
      getPropertyValue: () => '',
    }))

    const store = useShellStore()
    // 模拟系统乐观主题已为 light：快照到达时只有 platform 变更触发一次上报
    store.ui.theme = 'light'
    const rootEl = ref({} as HTMLElement)
    const scope = effectScope()
    scope.run(() => {
      useWindowChrome(rootEl)
    })

    // 首次快照到达（linux + light）：CSS 变量为空时按 light 调色板兜底，首次 invoke 抛错并回滚缓存
    store.applySnapshot(makeSnapshot('light'))
    await flushAsync()

    expect(invokeSpy).toHaveBeenCalledTimes(1)
    expect(invokeSpy).toHaveBeenLastCalledWith('layout_updateWindowControls', THEME_CHROME_PALETTE.light)

    // 再次触发 platform 监听（如快照重连）：因上次失败已回滚去重键，同一浅色载荷可成功重发
    store.snapshot = null
    await nextTick()
    store.applySnapshot(makeSnapshot('light'))
    await flushAsync()

    expect(invokeSpy).toHaveBeenCalledTimes(2)
    expect(invokeSpy).toHaveBeenLastCalledWith('layout_updateWindowControls', THEME_CHROME_PALETTE.light)

    // 第 2 次已成功缓存去重键：即使再次重连且配色未变化，也不再重复发送 IPC
    store.snapshot = null
    await nextTick()
    store.applySnapshot({ ...makeSnapshot('light'), revision: 2 })
    await flushAsync()
    expect(invokeSpy).toHaveBeenCalledTimes(2)

    scope.stop()
  })

  it('macOS 启用原生毛玻璃 vibrancy 并保持窗口与壳层视图透明，切主题不刷回不透明底色', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const host = new WindowHost({
      windowId: 'win_mac_vibrancy',
      shellEntry: { type: 'url', url: 'https://ginko.local/shell' },
      preloadPath: '/tmp/preload.cjs',
      title: 'Ginko',
      initialTheme: 'light',
      onClosed: () => {},
      onRendererGone: () => {},
    })

    const win = electronHarness.createdWindows[0]!
    const chromeView = electronHarness.createdViews[0]!
    expect(win.ctorOptions['vibrancy']).toBe('hud')
    expect(win.ctorOptions['visualEffectState']).toBe('followWindow')
    expect(win.ctorOptions['backgroundColor']).toBe('#00000000')
    expect(chromeView.backgroundColors).toEqual(['#00000000'])

    host.applyTheme('dark')
    expect(win.backgroundColors).toEqual([])
    expect(win.overlayCalls).toEqual([])
  })
})
