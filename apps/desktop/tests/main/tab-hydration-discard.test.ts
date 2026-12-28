/**
 * 规格 `0019` 第六刀单测：
 * - 空白 / `deferNavigate` 后台 OSR 标签自动 `scheduleOsrIdleSuspend` 停表；
 * - 冷启动 / 首次切身份 `activateSession` 仅对激活标签实例化 1 个 `WebContentsView`（1-of-N 惰性水合），
 *   其余标签建无视图元数据壳并预填缓存图标 / 固定 / 静音 / 站点缩放，零启动网络请求；
 * - 未水合 / 已回收标签执行 `toggleMute`、`applyUserAgentForSession` 零抛错，点击 / 导航 / `approveLend` 按需水合；
 * - `page_snapshot` / `page_read` 自动水合并等待 `did-stop-loading`（零 CDP，守 I12），
 *   `page_screenshot` 对未水合 / 已回收标签立即返 `SCREENSHOT_UNAVAILABLE`；
 * - `SessionRuntimeManager.sweepIdleHumanTabs`：`MAX_LIVE_IDLE_HUMAN_VIEWS` LRU 水位回收 + `IDLE_TAB_DISCARD_MS` 30min TTL，
 *   以及绑定窗口当前激活标签、借出 / 持租约、固定、发声 / 加载中、60s 冷却期与探针脏输入全量豁免。
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import {
  ClipboardOriginRegistry,
  DEFAULT_LIMITS,
  GinkoError,
  IDLE_TAB_DISCARD_MS,
  IDLE_TAB_MIN_COOLDOWN_MS,
  MAX_LIVE_IDLE_HUMAN_VIEWS,
  ManualClock,
  MemoryBrowserStore,
  SessionRegistry,
  TabLeaseManager,
  TabRegistry,
  limitsFromEnv,
  limitsWithOverrides,
  newId,
} from '@ginko/browser-core'
import type { CommandInput, CommandName, ProbeReadResult, ProbeSnapshot } from '@ginko/desktop-contracts'
import type { CapabilityHandler } from '@ginko/control-plane'
import { activateSession } from '../../src/main/bedrock/window-lifecycle-ops'
import type { WindowManagerService, WindowState } from '../../src/main/bedrock/types-host'
import { approveLend } from '../../src/main/plugins/tab-lending/lend'
import { bindPageRead } from '../../src/main/plugins/tabs-navigation/page-read'
import { SessionRuntimeManager } from '../../src/main/session-runtime/session-runtime-manager'
import { ZOOM_SETTING_KEY, type BoundWindowHost } from '../../src/main/session-runtime/types'

type MockWebContents = EventEmitter & {
  id: number
  currentUrl: string
  currentTitle: string
  destroyed: boolean
  painting: boolean
  muted: boolean
  zoomFactor: number
  userAgent: string
  backgroundThrottling: boolean
  frameRate: number
  autoEmitStopLoading: boolean
  loadURL: ReturnType<typeof vi.fn>
  getURL: () => string
  getTitle: () => string
  isDestroyed: () => boolean
  close: ReturnType<typeof vi.fn>
  focus: ReturnType<typeof vi.fn>
  reload: ReturnType<typeof vi.fn>
  reloadIgnoringCache: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  stopFindInPage: ReturnType<typeof vi.fn>
  setAudioMuted: ReturnType<typeof vi.fn>
  setZoomFactor: ReturnType<typeof vi.fn>
  getZoomFactor: () => number
  setUserAgent: ReturnType<typeof vi.fn>
  setBackgroundThrottling: ReturnType<typeof vi.fn>
  setFrameRate: ReturnType<typeof vi.fn>
  setWindowOpenHandler: ReturnType<typeof vi.fn>
  setWebRTCIPHandlingPolicy: ReturnType<typeof vi.fn>
  isPainting: () => boolean
  startPainting: ReturnType<typeof vi.fn>
  stopPainting: ReturnType<typeof vi.fn>
  invalidate: ReturnType<typeof vi.fn>
  navigationHistory: {
    canGoBack: () => boolean
    canGoForward: () => boolean
    goBack: ReturnType<typeof vi.fn>
    goForward: ReturnType<typeof vi.fn>
  }
}

const electronMocks = vi.hoisted(() => {
  let nextWcId = 100
  const createdViews: Array<{ webContents: MockWebContents }> = []
  const createdOsrWindows: Array<{ webContents: MockWebContents; destroy: ReturnType<typeof vi.fn> }> = []
  let autoStopLoadingOnLoadUrl = true

  function makeWebContents(): MockWebContents {
    const emitter = new EventEmitter()
    const wc = Object.assign(emitter, {
      id: (nextWcId += 1),
      currentUrl: 'about:blank',
      currentTitle: '',
      destroyed: false,
      painting: true,
      muted: false,
      zoomFactor: 1,
      userAgent: 'Mozilla/5.0 Default',
      backgroundThrottling: true,
      frameRate: 60,
      autoEmitStopLoading: autoStopLoadingOnLoadUrl,
      loadURL: vi.fn((url: string) => {
        wc.currentUrl = url
        if (wc.autoEmitStopLoading) {
          queueMicrotask(() => {
            if (!wc.destroyed) {
              wc.emit('did-navigate', {}, url)
              wc.emit('did-stop-loading')
            }
          })
        }
        return Promise.resolve()
      }),
      getURL: () => wc.currentUrl,
      getTitle: () => wc.currentTitle,
      isDestroyed: () => wc.destroyed,
      close: vi.fn(() => {
        wc.destroyed = true
        wc.emit('destroyed')
      }),
      focus: vi.fn(),
      reload: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      stop: vi.fn(),
      stopFindInPage: vi.fn(),
      setAudioMuted: vi.fn((muted: boolean) => {
        wc.muted = muted
      }),
      setZoomFactor: vi.fn((factor: number) => {
        wc.zoomFactor = factor
      }),
      getZoomFactor: () => wc.zoomFactor,
      setUserAgent: vi.fn((ua: string) => {
        wc.userAgent = ua
      }),
      setBackgroundThrottling: vi.fn((enabled: boolean) => {
        wc.backgroundThrottling = enabled
      }),
      setFrameRate: vi.fn((fps: number) => {
        wc.frameRate = fps
      }),
      setWindowOpenHandler: vi.fn(),
      setWebRTCIPHandlingPolicy: vi.fn(),
      isPainting: () => wc.painting,
      startPainting: vi.fn(() => {
        wc.painting = true
      }),
      stopPainting: vi.fn(() => {
        wc.painting = false
      }),
      invalidate: vi.fn(),
      navigationHistory: {
        canGoBack: () => true,
        canGoForward: () => true,
        goBack: vi.fn(),
        goForward: vi.fn(),
      },
    })
    return wc
  }

  class FakeWebContentsView {
    readonly webContents: MockWebContents
    constructor() {
      this.webContents = makeWebContents()
      createdViews.push(this)
    }
  }

  class FakeBrowserWindow {
    readonly webContents: MockWebContents
    readonly destroy = vi.fn(() => {
      this.webContents.destroyed = true
    })
    constructor() {
      this.webContents = makeWebContents()
      createdOsrWindows.push(this)
    }
  }

  return {
    createdViews,
    createdOsrWindows,
    FakeWebContentsView,
    FakeBrowserWindow,
    reset() {
      createdViews.length = 0
      createdOsrWindows.length = 0
      autoStopLoadingOnLoadUrl = true
    },
    setAutoStopLoading(enabled: boolean) {
      autoStopLoadingOnLoadUrl = enabled
    },
  }
})

vi.mock('electron', () => ({
  app: { isPackaged: false },
  screen: {
    getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    getAllDisplays: () => [],
  },
  clipboard: { readText: () => '', writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
  nativeImage: { createFromBuffer: vi.fn(), createFromBitmap: vi.fn() },
  WebContentsView: electronMocks.FakeWebContentsView,
  BrowserWindow: electronMocks.FakeBrowserWindow,
}))

const SESSION_DATA_DIR = '/tmp/ginko-hydration-test'

function createRuntimeEnv(options?: {
  maxLiveIdleHumanViews?: number
  idleTabDiscardMs?: number
  isTabDiscardSafe?: (wc: Electron.WebContents) => Promise<boolean>
  startPageUrl?: string | null
}) {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const leases = new TabLeaseManager({ clock })
  const clipboard = new ClipboardOriginRegistry({ clock })
  const sessions = new SessionRegistry({
    store,
    clock,
    sessionDataDir: SESSION_DATA_DIR,
  })
  const tabs = new TabRegistry({
    store,
    clock,
    leases,
  })
  const createdSession = (() => {
    const id = newId('ses', clock.now())
    return sessions.create(
      {
        name: '测试身份',
        storagePath: `${SESSION_DATA_DIR}/Partitions/session/${id}`,
      },
      { id },
    )
  })()

  const attachedViews: unknown[] = []
  const boundWindow: BoundWindowHost = {
    windowId: newId('win', 1),
    attachPage: vi.fn((view) => {
      attachedViews.push(view)
    }),
    detachPage: vi.fn(),
    setTitle: vi.fn(),
    popupWindow: () => null,
  }

  const manager = new SessionRuntimeManager({
    store,
    clock,
    sessions,
    tabs,
    clipboard,
    getElectronSession: () => ({}) as Electron.Session,
    ...(options?.startPageUrl !== undefined ? { startPageUrl: () => options.startPageUrl ?? null } : {}),
    isStartPageUrl: (url) => url.startsWith('http://127.0.0.1:48123/start'),
    onChanged: () => {},
    openInOtherIdentity: () => {},
    openUrlInNewTab: () => {},
    onInternalLink: () => {},
    onTabActivated: () => {},
    onMirrorFrame: () => {},
    onControlledTabReady: () => {},
    onAudit: () => {},
    ...(options?.maxLiveIdleHumanViews !== undefined || options?.idleTabDiscardMs !== undefined
      ? {
          limits: {
            ...(options.maxLiveIdleHumanViews !== undefined
              ? { MAX_LIVE_IDLE_HUMAN_VIEWS: options.maxLiveIdleHumanViews }
              : {}),
            ...(options.idleTabDiscardMs !== undefined ? { IDLE_TAB_DISCARD_MS: options.idleTabDiscardMs } : {}),
          },
        }
      : {}),
    isTabDiscardSafe: options?.isTabDiscardSafe ?? (async () => true),
    isTabBlockedFromDiscard: (tabId) => {
      if (leases.current(tabId) !== null) return true
      try {
        return tabs.get(tabId).lend !== undefined
      } catch {
        return true
      }
    },
    resolveSessionUserAgent: (sid) => {
      try {
        return sessions.get(sid).userAgent
      } catch {
        return undefined
      }
    },
  })

  return { store, clock, leases, sessions, tabs, sessionId: createdSession.id, boundWindow, attachedViews, manager }
}

const activeManagers: SessionRuntimeManager[] = []

beforeEach(() => {
  electronMocks.reset()
})

afterEach(() => {
  vi.useRealTimers()
  while (activeManagers.length > 0) {
    activeManagers.pop()?.shutdown()
  }
})

describe('limits：空闲视图水位与 TTL 常量及覆盖', () => {
  it('导出默认值并支持 limitsWithOverrides 与 limitsFromEnv 覆盖', () => {
    expect(MAX_LIVE_IDLE_HUMAN_VIEWS).toBe(20)
    expect(IDLE_TAB_DISCARD_MS).toBe(1_800_000)
    expect(IDLE_TAB_MIN_COOLDOWN_MS).toBe(60_000)
    expect(DEFAULT_LIMITS.MAX_LIVE_IDLE_HUMAN_VIEWS).toBe(20)
    expect(DEFAULT_LIMITS.IDLE_TAB_DISCARD_MS).toBe(1_800_000)

    const overridden = limitsWithOverrides({ MAX_LIVE_IDLE_HUMAN_VIEWS: 6, IDLE_TAB_DISCARD_MS: 120_000 })
    expect(overridden.MAX_LIVE_IDLE_HUMAN_VIEWS).toBe(6)
    expect(overridden.IDLE_TAB_DISCARD_MS).toBe(120_000)

    const fromEnv = limitsFromEnv({
      GINKO_LIMIT_MAX_LIVE_IDLE_HUMAN_VIEWS: '12',
      GINKO_LIMIT_IDLE_TAB_DISCARD_MS: '600000',
    })
    expect(fromEnv.MAX_LIVE_IDLE_HUMAN_VIEWS).toBe(12)
    expect(fromEnv.IDLE_TAB_DISCARD_MS).toBe(600_000)
  })
})

describe('OSR 后台标签空白 / deferNavigate 自动停表', () => {
  it('openClientTab(background) 在 about:blank 或 deferNavigate: true 下排程空闲停表', () => {
    vi.useFakeTimers()
    const env = createRuntimeEnv()
    activeManagers.push(env.manager)
    const runtime = env.manager.ensure(env.sessionId)

    const blankOsr = runtime.openClientTab(env.sessionId, 'harness:1', {
      url: 'about:blank',
      render: 'background',
    })
    const deferredOsr = runtime.openClientTab(env.sessionId, 'harness:1', {
      url: 'https://shop.example.com/report',
      render: 'background',
      deferNavigate: true,
    })

    const blankWc = blankOsr.osrWindow?.webContents as unknown as MockWebContents
    const deferredWc = deferredOsr.osrWindow?.webContents as unknown as MockWebContents
    expect(blankWc.isPainting()).toBe(true)
    expect(deferredWc.isPainting()).toBe(true)

    vi.advanceTimersByTime(1_250)
    expect(blankWc.stopPainting).toHaveBeenCalledTimes(1)
    expect(blankWc.isPainting()).toBe(false)
    expect(deferredWc.stopPainting).toHaveBeenCalledTimes(1)
    expect(deferredWc.isPainting()).toBe(false)
  })
})

describe('冷启动 / 首切身份 1-of-N 惰性水合与按需唤醒', () => {
  it('activateSession 仅实例化激活标签的 WebContentsView，非激活标签保留缓存图标 / 固定 / 静音 / 缩放且零网络请求', async () => {
    const env = createRuntimeEnv({ startPageUrl: 'http://127.0.0.1:48123/start?s=1' })
    activeManagers.push(env.manager)
    const cachedIcon =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    env.store.upsertSiteFavicon({
      sessionId: env.sessionId,
      origin: 'https://orders.example.com',
      dataUrl: cachedIcon,
      updatedAt: env.clock.now(),
    })
    env.store.setSetting(ZOOM_SETTING_KEY, { [`${env.sessionId}|https://orders.example.com`]: 1.25 }, env.clock.now())
    env.store.setSessionLastActiveTabUrl(env.sessionId, 'https://active.example.com/dashboard')
    env.store.replaceSessionTabsState(env.sessionId, [
      {
        id: newId('tab', 1),
        sessionId: env.sessionId,
        state: 'open',
        url: 'https://orders.example.com/list',
        title: '订单列表',
        position: 0,
        pinned: true,
        muted: true,
        closedAt: null,
      },
      {
        id: newId('tab', 2),
        sessionId: env.sessionId,
        state: 'open',
        url: 'https://active.example.com/dashboard',
        title: '经营看板',
        position: 1,
        pinned: false,
        muted: false,
        closedAt: null,
      },
      {
        id: newId('tab', 3),
        sessionId: env.sessionId,
        state: 'open',
        url: 'about:blank',
        title: '',
        position: 2,
        pinned: false,
        muted: true,
        closedAt: null,
      },
    ])

    const windowState = {
      host: {
        windowId: env.boundWindow.windowId,
        window: { isMaximized: () => false, isFullScreen: () => false },
        getGeometry: () => ({ x: 0, y: 0, width: 1280, height: 800, maximized: false, fullScreen: false }),
      },
      sessionId: null,
      viewMode: { kind: 'browse' },
    } as unknown as WindowState

    const wm = {
      windows: new Map([[env.boundWindow.windowId, windowState]]),
      boundHost: () => env.boundWindow,
      notices: { raise: vi.fn() },
      broadcast: vi.fn(),
    } as unknown as WindowManagerService

    const ctx = {
      core: { store: env.store, clock: env.clock, onWarning: vi.fn() },
      sessionHost: {
        sessions: env.sessions,
        tabs: env.tabs,
        sessionRuntime: env.manager,
        ensurePartition: vi.fn(async () => ({}) as Electron.Session),
      },
      emit: vi.fn(),
    } as unknown as Context

    await activateSession(wm, ctx, windowState, env.sessionId)

    // 3 个恢复标签中只为激活标签创建了 1 个 WebContentsView、发出了 1 次导航
    expect(electronMocks.createdViews).toHaveLength(1)
    const runtime = env.manager.ensure(env.sessionId)
    const entries = runtime.listForSession(env.sessionId)
    expect(entries).toHaveLength(3)

    const [ordersTab, activeTab, blankTab] = entries
    expect(ordersTab?.view).toBeNull()
    expect(ordersTab?.title).toBe('订单列表')
    expect(ordersTab?.pinned).toBe(true)
    expect(ordersTab?.muted).toBe(true)
    expect(ordersTab?.zoomFactor).toBe(1.25)
    expect(ordersTab?.faviconUrl).toBe(cachedIcon)
    expect(env.tabs.get(ordersTab!.tabId).mount).toBe('detached_idle')

    expect(activeTab?.view).not.toBeNull()
    expect(runtime.activeTabId).toBe(activeTab?.tabId)
    expect(env.tabs.get(activeTab!.tabId).mount).toBe('active_in_window')
    const activeWc = activeTab?.view?.webContents as unknown as MockWebContents
    expect(activeWc.loadURL).toHaveBeenCalledTimes(1)
    expect(activeWc.loadURL).toHaveBeenCalledWith('https://active.example.com/dashboard')

    expect(blankTab?.view).toBeNull()
    expect(blankTab?.muted).toBe(true)
    expect(env.tabs.get(blankTab!.tabId).mount).toBe('detached_idle')

    // 壳层摘要完整展示全部 3 个标签
    const barSummaries = runtime.summaries(env.sessionId)
    expect(
      barSummaries.map((item) => ({
        title: item.title,
        pinned: item.pinned,
        muted: item.muted,
        active: item.active,
        faviconUrl: item.faviconUrl,
      })),
    ).toEqual([
      { title: '订单列表', pinned: true, muted: true, active: false, faviconUrl: cachedIcon },
      { title: '经营看板', pinned: false, muted: false, active: true, faviconUrl: undefined },
      { title: '新标签页', pinned: false, muted: true, active: false, faviconUrl: undefined },
    ])

    // 在未水合标签上调用 toggleMute 与 applyUserAgentForSession 绝不抛错
    const customUa = 'Mozilla/5.0 (Macintosh) GinkoCustom/1.0'
    env.sessions.update(env.sessionId, { userAgent: customUa })
    expect(() => runtime.applyUserAgentForSession(env.sessionId, customUa)).not.toThrow()
    expect(activeWc.userAgent).toBe(customUa)
    expect(runtime.toggleMute(ordersTab!.tabId)).toBe(false)
    expect(runtime.toggleMute(ordersTab!.tabId)).toBe(true)
    expect(ordersTab?.view).toBeNull()

    // 点击切换到未水合的订单标签：按需创建 WebContentsView、恢复静音与自定义 UA 并导航
    runtime.activateTab(ordersTab!.tabId)
    expect(electronMocks.createdViews).toHaveLength(2)
    expect(ordersTab?.view).not.toBeNull()
    const ordersWc = ordersTab?.view?.webContents as unknown as MockWebContents
    expect(ordersWc.muted).toBe(true)
    expect(ordersWc.userAgent).toBe(customUa)
    expect(ordersWc.loadURL).toHaveBeenCalledWith('https://orders.example.com/list')
    expect(env.tabs.get(ordersTab!.tabId).mount).toBe('active_in_window')

    // 点击切换到未水合的 about:blank 标签：自动走 startPageUrl
    runtime.activateTab(blankTab!.tabId)
    expect(electronMocks.createdViews).toHaveLength(3)
    const blankWc = blankTab?.view?.webContents as unknown as MockWebContents
    expect(blankWc.muted).toBe(true)
    expect(blankWc.userAgent).toBe(customUa)
    expect(blankWc.loadURL).toHaveBeenCalledWith('http://127.0.0.1:48123/start?s=1')
  })

  it('reloadTab / goBackTab / goForwardTab 与 approveLend 在未水合标签上自动按需水合', async () => {
    const env = createRuntimeEnv()
    activeManagers.push(env.manager)
    const runtime = env.manager.ensure(env.sessionId)
    runtime.bindWindow(env.boundWindow)

    const t1 = runtime.openDeferredHumanTab(env.sessionId, { url: 'https://a.example.com/1', title: 'A1' })
    const t2 = runtime.openDeferredHumanTab(env.sessionId, { url: 'https://b.example.com/2', title: 'B2' })
    expect(electronMocks.createdViews).toHaveLength(0)

    runtime.reloadTab(t1.tabId)
    expect(t1.view).not.toBeNull()
    expect(electronMocks.createdViews).toHaveLength(1)

    // 对仍未水合的 t2 发起借出并批准：approveLend 自动水合后再挂 CDP 与拦截层
    env.tabs.requestLend(t2.tabId, 'harness:1', '检查页面', ['https://b.example.com'])
    const ensureCdp = vi.fn(async () => ({}))
    const attachShieldFor = vi.fn()
    const lendCtx = {
      windowManager: {
        requireWindow: () => ({ host: {} }),
        broadcastAll: vi.fn(),
      },
      sessionHost: {
        requireFoundTab: (tabId: string) => {
          const found = env.manager.findTab(tabId)
          if (!found) throw new GinkoError('NOT_FOUND', tabId)
          return { ...found, windowId: env.boundWindow.windowId }
        },
        tabs: env.tabs,
        ensureCdp,
        setControlledPolicy: vi.fn(async () => {}),
        attachShieldFor,
        tabGuard: { disposeTab: vi.fn() },
      },
      writeGateSource: { supersedeForTab: vi.fn() },
      core: { onAudit: vi.fn() },
    } as unknown as Context

    expect(t2.view).toBeNull()
    await approveLend(lendCtx, env.boundWindow.windowId, t2.tabId)
    expect(t2.view).not.toBeNull()
    expect(ensureCdp).toHaveBeenCalledWith(t2.tabId, t2.view?.webContents, true)
    expect(attachShieldFor).toHaveBeenCalledWith(env.boundWindow.windowId, t2.tabId)
  })
})

describe('只读通道：page_snapshot / page_read 自动水合 vs page_screenshot SCREENSHOT_UNAVAILABLE', () => {
  it('page_screenshot 遇未水合标签立即返 SCREENSHOT_UNAVAILABLE；page_snapshot / page_read 等待 did-stop-loading 且零 CDP', async () => {
    const env = createRuntimeEnv()
    activeManagers.push(env.manager)
    const runtime = env.manager.ensure(env.sessionId)
    const unhydratedSnapTab = runtime.openDeferredHumanTab(env.sessionId, {
      url: 'https://read.example.com/doc',
      title: '文档页',
    })
    const unhydratedReadTab = runtime.openDeferredHumanTab(env.sessionId, {
      url: 'https://read.example.com/article',
      title: '文章页',
    })

    const handlers = new Map<CommandName, CapabilityHandler<CommandName>>()
    const audits: Array<{ type: string; [key: string]: unknown }> = []
    const ensureCdp = vi.fn()
    let stopLoadingObservedBeforeSnapshot = false
    let stopLoadingObservedBeforeRead = false

    electronMocks.setAutoStopLoading(false)

    const probe = {
      snapshot: vi.fn(async (wc: MockWebContents): Promise<ProbeSnapshot> => {
        stopLoadingObservedBeforeSnapshot = wc.listenerCount('did-stop-loading') === 1 // 仅剩 wireTabPageEvents 持久监听器
        return {
          docGen: 'g1',
          url: wc.getURL(),
          origin: 'https://read.example.com',
          title: '文档页',
          nodes: [],
          truncated: false,
          omitted: { nodes: 0, chars: 0 },
        }
      }),
      read: vi.fn(async (wc: MockWebContents): Promise<ProbeReadResult> => {
        stopLoadingObservedBeforeRead = wc.listenerCount('did-stop-loading') === 1
        return {
          docGen: 'g1',
          url: wc.getURL(),
          origin: 'https://read.example.com',
          title: '文章页',
          mode: 'text',
          content: '水合后正文',
          truncated: false,
          omittedChars: 0,
        }
      }),
      sensitiveRects: vi.fn(async () => ({ rects: [] })),
    }

    const ctx = {
      capabilities: {
        bind: <C extends CommandName>(id: C, handler: CapabilityHandler<C>) => {
          handlers.set(id, handler as CapabilityHandler<CommandName>)
          return () => handlers.delete(id)
        },
      },
      windowManager: {
        scheduleBroadcast: vi.fn(),
        broadcast: vi.fn(),
        broadcastAll: vi.fn(),
      },
      core: {
        onAudit: (e: { type: string; [key: string]: unknown }) => audits.push(e),
      },
      sessionHost: {
        noteAgentAction: vi.fn(),
        findTab: (tabId: string) => {
          const found = env.manager.findTab(tabId)
          return found ? { ...found, windowId: env.boundWindow.windowId } : null
        },
        tabs: env.tabs,
        ensureCdp,
        tabGuard: { probe },
      },
    } as unknown as Context

    bindPageRead(ctx)
    const call = <C extends CommandName>(id: C, input: CommandInput<C>) =>
      handlers.get(id)!(input as never, { clientId: 'harness:reader', windowId: env.boundWindow.windowId })

    // 1) 未水合标签截图立即返 SCREENSHOT_UNAVAILABLE，不触发水合
    await expect(call('page_screenshot', { tabId: unhydratedSnapTab.tabId })).rejects.toMatchObject({
      code: 'SCREENSHOT_UNAVAILABLE',
    })
    expect(unhydratedSnapTab.view).toBeNull()
    expect(electronMocks.createdViews).toHaveLength(0)

    // 2) page_snapshot 自动水合并等待 did-stop-loading 后再调探针，全程零 CDP（守 I12）
    const snapPromise = call('page_snapshot', { tabId: unhydratedSnapTab.tabId })
    expect(unhydratedSnapTab.view).not.toBeNull()
    expect(probe.snapshot).not.toHaveBeenCalled()
    const snapWc = unhydratedSnapTab.view?.webContents as unknown as MockWebContents
    snapWc.emit('did-stop-loading')
    const snapOut = await snapPromise
    expect(stopLoadingObservedBeforeSnapshot).toBe(true)
    expect(probe.snapshot).toHaveBeenCalledTimes(1)
    expect(ensureCdp).not.toHaveBeenCalled()
    expect(snapOut).toMatchObject({ untrusted: true, origin: 'https://read.example.com' })

    // 3) page_read 同样自动水合并等待 did-stop-loading，零 CDP
    const readPromise = call('page_read', { tabId: unhydratedReadTab.tabId })
    expect(unhydratedReadTab.view).not.toBeNull()
    expect(probe.read).not.toHaveBeenCalled()
    const readWc = unhydratedReadTab.view?.webContents as unknown as MockWebContents
    readWc.emit('did-stop-loading')
    const readOut = await readPromise
    expect(stopLoadingObservedBeforeRead).toBe(true)
    expect(probe.read).toHaveBeenCalledTimes(1)
    expect(ensureCdp).not.toHaveBeenCalled()
    expect(readOut).toMatchObject({ content: '水合后正文' })
    expect(audits.map((a) => a.type)).toEqual(['page_snapshot_read', 'page_read'])

    // 4) ensureTabHydratedReady 有界超时兜底（加载挂起不永久死锁）
    const hungTab = runtime.openDeferredHumanTab(env.sessionId, { url: 'https://hung.example.com/' })
    await expect(runtime.ensureTabHydratedReady(hungTab.tabId, 25)).resolves.toBeUndefined()
    expect(hungTab.view).not.toBeNull()
  })
})

describe('双闸门脏安全空闲人类标签回收（sweepIdleHumanTabs）', () => {
  it('按 MAX_LIVE_IDLE_HUMAN_VIEWS 水位执行 60s 冷却 + LRU 淘汰，保留全部展示元数据并可点击重水合', async () => {
    const env = createRuntimeEnv({ maxLiveIdleHumanViews: 2, idleTabDiscardMs: 1_800_000 })
    activeManagers.push(env.manager)
    const cachedFavicon =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    env.store.upsertSiteFavicon({
      sessionId: env.sessionId,
      origin: 'https://t1.example.com',
      dataUrl: cachedFavicon,
      updatedAt: env.clock.now(),
    })

    const runtime = env.manager.ensure(env.sessionId)
    runtime.bindWindow(env.boundWindow)

    // 依次打开 4 个标签：t1 最老 idle，t2 次老 idle，t3 较新 idle，t4 为当前窗口激活标签
    const t1 = runtime.openTab(env.sessionId, 'https://t1.example.com/page')
    await Promise.resolve()
    t1.title = '最老标签 T1'
    runtime.toggleMute(t1.tabId)
    runtime.setZoom('in') // 1 -> 1.1
    const expectedZoom = t1.zoomFactor
    const t1Wc = t1.view?.webContents as unknown as MockWebContents

    env.clock.advance(5_000)
    const t2 = runtime.openTab(env.sessionId, 'https://t2.example.com/page')
    t2.title = '次老标签 T2'

    env.clock.advance(5_000)
    const t3 = runtime.openTab(env.sessionId, 'https://t3.example.com/page')
    t3.title = '较新标签 T3'

    env.clock.advance(5_000)
    const t4 = runtime.openTab(env.sessionId, 'https://t4.example.com/page')
    expect(runtime.activeTabId).toBe(t4.tabId)

    // 冷却期内（< 60s）不淘汰任何标签
    env.clock.advance(30_000)
    expect(await env.manager.sweepIdleHumanTabs()).toBe(0)
    expect(t1.view).not.toBeNull()

    // 跨过 60s 冷却期后：3 个空闲视图 > 水位 2，仅淘汰最老的 t1（淘汰 1 个）
    env.clock.advance(IDLE_TAB_MIN_COOLDOWN_MS)
    expect(await env.manager.sweepIdleHumanTabs()).toBe(1)
    expect(t1.view).toBeNull()
    expect(t1Wc.close).toHaveBeenCalledTimes(1)
    expect(t2.view).not.toBeNull()
    expect(t3.view).not.toBeNull()
    expect(t4.view).not.toBeNull()

    // 元数据与缓存图标、静音、缩放完整保留
    expect(t1).toMatchObject({
      url: 'https://t1.example.com/page',
      title: '最老标签 T1',
      faviconUrl: cachedFavicon,
      muted: true,
      zoomFactor: expectedZoom,
      loading: false,
      audible: false,
      crashed: false,
    })
    expect(env.tabs.get(t1.tabId).mount).toBe('detached_idle')

    // 已回收标签调用截图返 SCREENSHOT_UNAVAILABLE；用户点回 t1 时无缝重水合
    expect(runtime.isTabHydrated(t1.tabId)).toBe(false)
    runtime.activateTab(t1.tabId)
    expect(runtime.isTabHydrated(t1.tabId)).toBe(true)
    expect(t1.view).not.toBeNull()
    const rehydratedWc = t1.view?.webContents as unknown as MockWebContents
    expect(rehydratedWc.muted).toBe(true)
    expect(rehydratedWc.loadURL).toHaveBeenCalledWith('https://t1.example.com/page')
  })

  it('超过 30 分钟 IDLE_TAB_DISCARD_MS 静默 TTL 时即使未超水位也自动回收，但当前窗口激活标签绝不回收', async () => {
    const env = createRuntimeEnv({ maxLiveIdleHumanViews: 20, idleTabDiscardMs: IDLE_TAB_DISCARD_MS })
    activeManagers.push(env.manager)
    const runtime = env.manager.ensure(env.sessionId)
    runtime.bindWindow(env.boundWindow)

    const idleTab = runtime.openTab(env.sessionId, 'https://idle.example.com/')
    env.clock.advance(1_000)
    const activeWindowTab = runtime.openTab(env.sessionId, 'https://active.example.com/')
    expect(runtime.activeTabId).toBe(activeWindowTab.tabId)

    // 40 分钟后（即便窗口临时切到数据/设置视图，boundWindow 仍绑定）：idleTab 被 TTL 回收，activeWindowTab 严格豁免
    env.clock.advance(IDLE_TAB_DISCARD_MS + 600_000)
    expect(await env.manager.sweepIdleHumanTabs()).toBe(1)
    expect(idleTab.view).toBeNull()
    expect(activeWindowTab.view).not.toBeNull()
  })

  it('严格豁免固定、发声、加载中、借出/持租约与探针检出脏输入的标签，且异步探针期间被激活不误杀', async () => {
    const dirtyWebContents = new Set<Electron.WebContents>()
    let onCheckingCandidate: (() => void) | null = null

    const env = createRuntimeEnv({
      maxLiveIdleHumanViews: 1,
      idleTabDiscardMs: IDLE_TAB_DISCARD_MS,
      isTabDiscardSafe: async (wc) => {
        onCheckingCandidate?.()
        if (dirtyWebContents.has(wc)) return false
        return true
      },
    })
    activeManagers.push(env.manager)
    const runtime = env.manager.ensure(env.sessionId)
    runtime.bindWindow(env.boundWindow)

    const pinnedTab = runtime.openTab(env.sessionId, 'https://pinned.example.com/')
    pinnedTab.pinned = true

    env.clock.advance(1_000)
    const audibleTab = runtime.openTab(env.sessionId, 'https://audible.example.com/')
    audibleTab.audible = true

    env.clock.advance(1_000)
    const loadingTab = runtime.openTab(env.sessionId, 'https://loading.example.com/')

    env.clock.advance(1_000)
    const lentTab = runtime.openTab(env.sessionId, 'https://lent.example.com/')
    env.tabs.requestLend(lentTab.tabId, 'harness:1', '借出中保护')

    env.clock.advance(1_000)
    const leasedTab = runtime.openTab(env.sessionId, 'https://leased.example.com/')

    env.clock.advance(1_000)
    const dirtyTab = runtime.openTab(env.sessionId, 'https://dirty.example.com/')
    dirtyWebContents.add(dirtyTab.view!.webContents)

    env.clock.advance(1_000)
    const cleanTab = runtime.openTab(env.sessionId, 'https://clean.example.com/')

    env.clock.advance(1_000)
    const activeTab = runtime.openTab(env.sessionId, 'https://current.example.com/')
    expect(runtime.activeTabId).toBe(activeTab.tabId)

    // 等初始导航微任务落地后，将 loadingTab 置于在途加载、并为 leasedTab 获取当前有效调用租约
    await Promise.resolve()
    ;(loadingTab.view!.webContents as unknown as MockWebContents).emit('did-start-loading')
    expect(loadingTab.loading).toBe(true)

    // 推进超过 30min TTL 后获取在途有效租约：前 6 个全部因各自硬豁免 / 脏输入保留，只有 cleanTab 被安全回收
    env.clock.advance(IDLE_TAB_DISCARD_MS + 120_000)
    const lease = env.leases.acquire(leasedTab.tabId, 'harness:2')
    expect(await env.manager.sweepIdleHumanTabs()).toBe(1)

    expect(pinnedTab.view).not.toBeNull()
    expect(audibleTab.view).not.toBeNull()
    expect(loadingTab.view).not.toBeNull()
    expect(lentTab.view).not.toBeNull()
    expect(leasedTab.view).not.toBeNull()
    expect(dirtyTab.view).not.toBeNull()
    expect(activeTab.view).not.toBeNull()
    expect(cleanTab.view).toBeNull()

    // 释放租约并在异步 checkDiscardSafe 期间将 leasedTab 激活到窗口：重验豁免必须拦下误杀
    env.leases.release(leasedTab.tabId, 'harness:2', lease.callId, lease.generation)
    onCheckingCandidate = () => {
      runtime.activateTab(leasedTab.tabId)
    }
    expect(await env.manager.sweepIdleHumanTabs()).toBe(0)
    expect(leasedTab.view).not.toBeNull()
  })
})
