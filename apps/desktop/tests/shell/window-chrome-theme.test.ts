/**
 * 窗口控制按钮（Windows `titleBarOverlay` / Linux 壳层自绘三键）主题同步与跨视图加载零覆盖回归单测。
 */
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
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
  loadedUrls: string[]
  loadedFiles: string[]
  reloadCount: number
  isDestroyed: () => boolean
  close: () => void
  send: () => void
  loadURL: (url: string) => Promise<void>
  loadFile: (path: string) => Promise<void>
  reload: () => void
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
  minimizedCount: number
  maximized: boolean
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
        loadedUrls: [] as string[],
        loadedFiles: [] as string[],
        reloadCount: 0,
        isDestroyed: () => wc.destroyed,
        close: () => {
          wc.destroyed = true
        },
        send: () => {},
        loadURL: async (url: string) => {
          wc.loadedUrls.push(url)
        },
        loadFile: async (path: string) => {
          wc.loadedFiles.push(path)
        },
        reload: () => {
          wc.reloadCount += 1
        },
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
    minimizedCount = 0
    maximized = false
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
    isMaximized(): boolean {
      return this.maximized
    }
    minimize(): void {
      this.minimizedCount += 1
    }
    maximize(): void {
      this.maximized = true
      this.emit('maximize')
    }
    unmaximize(): void {
      this.maximized = false
      this.emit('unmaximize')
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

function makeSnapshot(
  effectiveTheme: 'light' | 'dark' = 'light',
  platform: 'macos' | 'windows' | 'linux' = 'windows',
): ShellSnapshot {
  return {
    revision: 1,
    app: {
      name: 'Ginko',
      version: '0.2.1',
      platform,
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

describe('WindowHost 窗口控制按钮（Windows titleBarOverlay / Linux 自绘三键）与主题同步', () => {
  beforeEach(() => {
    electronHarness.reset()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete (globalThis as { ginko?: ShellBridge }).ginko
  })

  it('浅色初始主题建窗后，applyUiScale 与双渲染器 did-finish-load 均不会把按钮刷回深色', () => {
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

    // 随后双壳层渲染器（chrome / overlay）触发 did-finish-load，均不得重刷或覆盖按钮配色，且无第三壳层视图
    const callsBeforeViewLoads = win.overlayCalls.length
    expect(electronHarness.createdViews).toHaveLength(2)
    const [chromeView, overlayView] = electronHarness.createdViews
    overlayView!.webContents.emit('did-finish-load')
    chromeView!.webContents.emit('did-finish-load')

    expect(win.overlayCalls).toHaveLength(callsBeforeViewLoads)
    expect(overlayView!.webContents.zoomFactors).toEqual([1, 1])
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

    // 首次快照到达（windows + light）：CSS 变量为空时按 light 调色板兜底，首次 invoke 抛错并回滚缓存
    store.applySnapshot(makeSnapshot('light', 'windows'))
    await flushAsync()

    expect(invokeSpy).toHaveBeenCalledTimes(1)
    expect(invokeSpy).toHaveBeenLastCalledWith('layout_updateWindowControls', THEME_CHROME_PALETTE.light)

    // 再次触发 platform 监听（如快照重连）：因上次失败已回滚去重键，同一浅色载荷可成功重发
    store.snapshot = null
    await nextTick()
    store.applySnapshot(makeSnapshot('light', 'windows'))
    await flushAsync()

    expect(invokeSpy).toHaveBeenCalledTimes(2)
    expect(invokeSpy).toHaveBeenLastCalledWith('layout_updateWindowControls', THEME_CHROME_PALETTE.light)

    // 第 2 次已成功缓存去重键：即使再次重连且配色未变化，也不再重复发送 IPC
    store.snapshot = null
    await nextTick()
    store.applySnapshot({ ...makeSnapshot('light', 'windows'), revision: 2 })
    await flushAsync()
    expect(invokeSpy).toHaveBeenCalledTimes(2)

    scope.stop()
  })

  it('Linux 纯无边框建窗不启用原生 titleBarOverlay，支持壳层三键控制与最大化状态事件同步', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    const stateChanges: string[] = []
    const host = new WindowHost({
      windowId: 'win_linux_custom',
      shellEntry: { type: 'url', url: 'https://ginko.local/shell' },
      preloadPath: '/tmp/preload.cjs',
      title: 'Ginko',
      initialTheme: 'light',
      onClosed: () => {},
      onRendererGone: () => {},
      onWindowStateChanged: (windowId) => stateChanges.push(windowId),
    })

    const win = electronHarness.createdWindows[0]!
    expect(win.ctorOptions['frame']).toBe(false)
    expect(win.ctorOptions['titleBarOverlay']).toBeUndefined()
    expect(win.ctorOptions['titleBarStyle']).toBeUndefined()

    // 缩放、主题切换与 updateWindowControls 均不得调用原生 setTitleBarOverlay
    host.applyUiScale(1.25)
    host.applyTheme('dark')
    host.updateWindowControls(THEME_CHROME_PALETTE.light)
    expect(win.overlayCalls).toEqual([])
    expect(win.backgroundColors.at(-1)).toBe(THEME_WINDOW_BACKGROUND.dark)

    // 壳层自绘三键直通最小化 / 最大化切换 / 关闭，并回调状态变化
    expect(host.performWindowControl('minimize')).toBe(false)
    expect(win.minimizedCount).toBe(1)
    expect(host.performWindowControl('toggleMaximize')).toBe(true)
    expect(win.maximized).toBe(true)
    expect(host.performWindowControl('toggleMaximize')).toBe(false)
    expect(win.maximized).toBe(false)
    expect(stateChanges).toEqual(['win_linux_custom', 'win_linux_custom'])
    expect(host.performWindowControl('close')).toBe(false)
    expect(host.isClosed).toBe(true)

    // Linux 壳层 useWindowChrome 不留 WCO spacer 且不上报 layout_updateWindowControls
    const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve))
    setActivePinia(createPinia())
    const invokeSpy = vi.fn().mockResolvedValue({ ok: true, data: { ok: true } })
    ;(globalThis as { ginko?: ShellBridge }).ginko = {
      viewKind: 'chrome',
      hello: () => {},
      invoke: invokeSpy as ShellBridge['invoke'],
      onOutbound: () => () => {},
    }
    vi.stubGlobal('window', { innerWidth: 1280, addEventListener: () => {}, removeEventListener: () => {} })
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }))

    const store = useShellStore()
    const rootEl = ref({} as HTMLElement)
    const scope = effectScope()
    const controlsInset = scope.run(() => useWindowChrome(rootEl).controlsInset)!
    store.applySnapshot(makeSnapshot('light', 'linux'))
    await flushAsync()

    expect(controlsInset.value).toBeNull()
    expect(invokeSpy).not.toHaveBeenCalled()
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

  it('双壳层入口拆分：chrome 加载 index.html，overlay 加载独立 overlay.html（file 与 url 双模式）', () => {
    const fileEntryPath = join('/app/dist/shell', 'index.html')
    const expectedOverlayPath = join('/app/dist/shell', 'overlay.html')
    new WindowHost({
      windowId: 'win_split_file',
      shellEntry: { type: 'file', path: fileEntryPath },
      preloadPath: '/tmp/preload.cjs',
      title: 'Ginko',
      onClosed: () => {},
      onRendererGone: () => {},
    })
    expect(electronHarness.createdViews[0]?.webContents.loadedFiles).toEqual([fileEntryPath])
    expect(electronHarness.createdViews[1]?.webContents.loadedFiles).toEqual([expectedOverlayPath])

    new WindowHost({
      windowId: 'win_split_url',
      shellEntry: { type: 'url', url: 'http://127.0.0.1:5173' },
      preloadPath: '/tmp/preload.cjs',
      title: 'Ginko',
      onClosed: () => {},
      onRendererGone: () => {},
    })
    expect(electronHarness.createdViews[2]?.webContents.loadedUrls).toEqual(['http://127.0.0.1:5173'])
    expect(electronHarness.createdViews[3]?.webContents.loadedUrls).toEqual(['http://127.0.0.1:5173/overlay.html'])
  })

  it('渲染进程崩溃采用指数退避持续恢复（超过 2 次仍可恢复），稳定运行后复位计数，关窗清理定时器', async () => {
    vi.useFakeTimers()
    try {
      const host = new WindowHost({
        windowId: 'win_backoff',
        shellEntry: { type: 'file', path: '/app/dist/shell/index.html' },
        preloadPath: '/tmp/preload.cjs',
        title: 'Ginko',
        crashBackoffMs: [100, 300, 800],
        crashStableResetMs: 5_000,
        onClosed: () => {},
        onRendererGone: () => {},
      })
      const overlayWc = electronHarness.createdViews[1]!.webContents
      const win = electronHarness.createdWindows[0]!

      // 连续崩溃 4 次（超旧版 generation<=3 死限）：第 1/2/3/4 次分别按 100 / 300 / 800 / 800ms 退避重载
      overlayWc.emit('render-process-gone')
      expect(overlayWc.reloadCount).toBe(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(overlayWc.reloadCount).toBe(1)

      overlayWc.emit('render-process-gone')
      await vi.advanceTimersByTimeAsync(250)
      expect(overlayWc.reloadCount).toBe(1)
      await vi.advanceTimersByTimeAsync(50)
      expect(overlayWc.reloadCount).toBe(2)

      overlayWc.emit('render-process-gone')
      await vi.advanceTimersByTimeAsync(800)
      expect(overlayWc.reloadCount).toBe(3)

      overlayWc.emit('render-process-gone')
      await vi.advanceTimersByTimeAsync(800)
      expect(overlayWc.reloadCount).toBe(4)

      // 重载成功并稳定运行满 crashStableResetMs 后，连续崩溃计数复位为 0（下次崩溃重新从 100ms 起跳）
      overlayWc.emit('did-finish-load')
      await vi.advanceTimersByTimeAsync(5_000)
      overlayWc.emit('render-process-gone')
      await vi.advanceTimersByTimeAsync(100)
      expect(overlayWc.reloadCount).toBe(5)

      // 崩溃后尚在退避期内窗口关闭 → 定时器被清除，绝不向已关闭视图触发 reload
      overlayWc.emit('render-process-gone')
      win.emit('closed')
      expect(host.isClosed).toBe(true)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(overlayWc.reloadCount).toBe(5)
    } finally {
      vi.useRealTimers()
    }
  })
})
