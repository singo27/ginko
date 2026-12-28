/**
 * 壳层结构共享、池化拦截层首挂异步回放与 `shield-ring` 显隐、单次 `store.listSessions()` 回归单测。
 */
import { EventEmitter } from 'node:events'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '../../src/main/bedrock/api'
import {
  createDefaultSessionPolicy,
  ManualClock,
  MemoryBrowserStore,
  partitionKeyForSession,
  type Session,
} from '@ginko/browser-core'
import type { OverlayProjection, SessionSummary, ShellSnapshot, TabSummary } from '@ginko/desktop-contracts'

type FakeWebContents = EventEmitter & {
  id: number
  destroyed: boolean
  sent: Array<{ channel: string; payload: unknown }>
  loadedUrls: string[]
  isDestroyed: () => boolean
  close: () => void
  send: (channel: string, payload: unknown) => void
  loadURL: (url: string) => Promise<void>
  loadFile: (path: string) => Promise<void>
  setWindowOpenHandler: () => void
  setZoomFactor: () => void
  backgroundThrottling: boolean | null
  setBackgroundThrottling: (allowed: boolean) => void
  executeJavaScript: () => Promise<unknown>
  focus: () => void
}

type FakeWebContentsView = {
  webPreferences: Record<string, unknown>
  webContents: FakeWebContents
  bounds: { x: number; y: number; width: number; height: number }
  visible: boolean
  setBackgroundColor: () => void
  setBounds: (rect: { x: number; y: number; width: number; height: number }) => void
  getBounds: () => { x: number; y: number; width: number; height: number }
  setVisible: (visible: boolean) => void
  setBorderRadius: () => void
}

const electronHarness = vi.hoisted(() => {
  let nextContentsId = 1
  const createdViews: FakeWebContentsView[] = []
  const ipcRendererListeners = new Map<string, Array<(_event: unknown, payload: unknown) => void>>()
  return {
    createdViews,
    ipcRendererListeners,
    allocateId: () => nextContentsId++,
    reset: () => {
      createdViews.length = 0
      ipcRendererListeners.clear()
    },
  }
})

vi.mock('electron', async () => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events')
  class MockWebContentsView {
    readonly webPreferences: Record<string, unknown>
    readonly webContents: FakeWebContents
    bounds = { x: 0, y: 0, width: 0, height: 0 }
    visible = true

    constructor(opts?: { webPreferences?: Record<string, unknown> }) {
      this.webPreferences = opts?.webPreferences ?? {}
      const emitter = new NodeEventEmitter()
      const wc = Object.assign(emitter, {
        id: electronHarness.allocateId(),
        destroyed: false,
        sent: [] as Array<{ channel: string; payload: unknown }>,
        loadedUrls: [] as string[],
        isDestroyed: () => wc.destroyed,
        close: () => {
          wc.destroyed = true
        },
        send: (channel: string, payload: unknown) => {
          wc.sent.push({ channel, payload })
        },
        loadURL: async (url: string) => {
          wc.loadedUrls.push(url)
        },
        loadFile: async (path: string) => {
          wc.loadedUrls.push(path)
        },
        setWindowOpenHandler: () => {},
        setZoomFactor: () => {},
        backgroundThrottling: null as boolean | null,
        setBackgroundThrottling: (allowed: boolean) => {
          wc.backgroundThrottling = allowed
        },
        executeJavaScript: async () => undefined,
        focus: () => {},
      })
      this.webContents = wc
      electronHarness.createdViews.push(this as unknown as FakeWebContentsView)
    }

    setBackgroundColor(): void {}
    setBounds(rect: { x: number; y: number; width: number; height: number }): void {
      this.bounds = { ...rect }
    }
    getBounds(): { x: number; y: number; width: number; height: number } {
      return { ...this.bounds }
    }
    setVisible(visible: boolean): void {
      this.visible = visible
    }
    setBorderRadius(): void {}
  }

  class MockBaseWindow extends NodeEventEmitter {
    private destroyed = false
    private title = ''
    readonly children: unknown[] = []
    readonly contentView = {
      addChildView: (view: unknown) => {
        const idx = this.children.indexOf(view)
        if (idx >= 0) this.children.splice(idx, 1)
        this.children.push(view)
      },
      removeChildView: (view: unknown) => {
        const idx = this.children.indexOf(view)
        if (idx >= 0) this.children.splice(idx, 1)
      },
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
    setBackgroundColor(): void {}
    setTitleBarOverlay(): void {}
    setWindowButtonPosition(): void {}
    setTitle(next: string): void {
      this.title = next
    }
    getTitle(): string {
      return this.title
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
      shouldUseDarkColors: true,
      on: () => {},
      off: () => {},
    },
    ipcRenderer: {
      on: (channel: string, listener: (_event: unknown, payload: unknown) => void) => {
        const list = electronHarness.ipcRendererListeners.get(channel) ?? []
        list.push(listener)
        electronHarness.ipcRendererListeners.set(channel, list)
      },
      invoke: async () => ({ action: 'proceed' }),
    },
  }
})

import { WindowHost } from '../../src/adapters/electron/window-host'
import { ProjectionComposer } from '../../src/main/bedrock/projection-composer'
import { listSessionsOf } from '../../src/main/bedrock/session-host-queries'
import { pushShieldState } from '../../src/main/bedrock/session-host-reclaim'
import type { SessionHostService, WindowManagerService, WindowState } from '../../src/main/bedrock/types-host'
import { shallowEqualRecord, useShellStore } from '../../src/shell/store'

function makeSessionSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'ses_1',
    name: '主店身份',
    color: 'crimson',
    platform: 'alpha',
    health: 'valid',
    proxy: { mode: 'fixed_servers', rules: 'socks5://127.0.0.1:1080' },
    proxySource: 'session',
    lastUsedAt: 1_700_000_000_000,
    pinned: true,
    pendingCount: 0,
    ...overrides,
  }
}

function makeTabSummary(overrides: Partial<TabSummary> = {}): TabSummary {
  return {
    tabId: 'tab_1',
    sessionId: 'ses_1',
    title: '甲工作台后台',
    url: 'https://fxg.portal-alpha.com',
    loading: false,
    pinned: false,
    muted: false,
    audible: false,
    crashed: false,
    active: true,
    zoomFactor: 100,
    lastReadBy: { clientId: 'cli_1', clientName: 'Codex', at: 1_700_000_000_100 },
    ...overrides,
  }
}

function makeSnapshot(revision: number, sessions: SessionSummary[], tabs: TabSummary[]): ShellSnapshot {
  return {
    revision,
    app: {
      name: 'Ginko',
      version: '0.2.1',
      platform: 'macos',
      effectiveTheme: 'dark',
      isDefaultBrowser: false,
      defaultBrowserPrompted: false,
      preferences: {
        bookmarkBarVisible: false,
        searchEngineTemplate: 'https://www.bing.com/search?q=%s',
        homeUrl: '',
        themePreference: 'dark',
        uiScale: 1,
        closeBehavior: 'quit',
      },
      startedPackageIds: [],
      mcpSocketPath: '/tmp/ginko.sock',
      mcpBridgePath: '/tmp/ginko-mcp',
      mcpHttpUrl: '',
      lastRunClean: true,
      trayAvailable: false,
    },
    sessions,
    windows: [
      {
        windowId: 'win_1',
        sessionId: 'ses_1',
        focused: true,
        title: '主店身份',
        viewMode: 'browse',
      },
    ],
    window: {
      windowId: 'win_1',
      activeSessionId: 'ses_1',
      tabs,
      activeTabId: tabs[0]?.tabId ?? null,
      maxVisibleTabsPerSession: 50,
      activeTabBookmarked: false,
      viewMode: { kind: 'browse' },
      surfaces: [],
      loading: false,
      canGoBack: false,
      canGoForward: false,
      find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
      agentTabs: [],
      downloads: [],
      bookmarksRevision: 0,
      mirroringTabId: null,
      inboxCount: 0,
      runningCount: 0,
      decisions: [],
    },
  }
}

describe('shallowEqualRecord 与 shareSnapshot / applyProjection 结构共享', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('修复 Object.hasOwn 漏洞：含 undefined 属性值但键集不同的对象必须判定不相等', () => {
    expect(shallowEqualRecord({ id: '1', optA: undefined }, { id: '1', optB: 'new' })).toBe(false)
    expect(
      shallowEqualRecord(
        { id: '1', proxy: { mode: 'direct', optA: undefined } },
        { id: '1', proxy: { mode: 'direct', optB: 'new' } },
      ),
    ).toBe(false)
    expect(shallowEqualRecord({ id: '1', optA: undefined }, { id: '1', optA: undefined })).toBe(true)
  })

  it('跨 structuredClone IPC 负载保持未变 SessionSummary（含 proxy）与 TabSummary（含 lastReadBy）引用稳定', () => {
    const store = useShellStore()
    const snap1 = structuredClone(makeSnapshot(1, [makeSessionSummary()], [makeTabSummary()]))
    store.applySnapshot(snap1)

    const prevSessions = store.sessions
    const prevSession = store.sessions[0]!
    const prevTabs = store.tabs
    const prevTab = store.tabs[0]!

    // 模拟下一次广播经 Electron IPC structuredClone 产生全新的嵌套 proxy / lastReadBy 对象引用
    const snap2 = structuredClone(makeSnapshot(2, [makeSessionSummary()], [makeTabSummary()]))
    expect(snap2.sessions[0]!.proxy).not.toBe(prevSession.proxy)
    expect(snap2.window.tabs[0]!.lastReadBy).not.toBe(prevTab.lastReadBy)

    store.applySnapshot(snap2)
    expect(store.sessions).toBe(prevSessions)
    expect(store.sessions[0]).toBe(prevSession)
    expect(store.tabs).toBe(prevTabs)
    expect(store.tabs[0]).toBe(prevTab)

    // 嵌套字段值真实变化时立即吐出新引用
    const snap3 = structuredClone(
      makeSnapshot(
        3,
        [makeSessionSummary({ proxy: { mode: 'system' } })],
        [makeTabSummary({ lastReadBy: { clientId: 'cli_1', clientName: 'Codex', at: 1_700_000_000_999 } })],
      ),
    )
    store.applySnapshot(snap3)
    expect(store.sessions[0]).not.toBe(prevSession)
    expect(store.sessions[0]?.proxy).toEqual({ mode: 'system' })
    expect(store.tabs[0]).not.toBe(prevTab)
    expect(store.tabs[0]?.lastReadBy?.at).toBe(1_700_000_000_999)
  })

  it('applyProjection("overlay") 同样跨克隆负载复用 overlaySessions 与 overlayActiveTab 引用', () => {
    const store = useShellStore()
    const makeOverlay = (revision: number, proxyMode: 'direct' | 'system' = 'direct'): OverlayProjection => ({
      viewKind: 'overlay',
      revision,
      effectiveTheme: 'dark',
      windowId: 'win_1',
      activeSessionId: 'ses_1',
      sessionColor: 'crimson',
      uiScale: 1,
      overlayRect: { x: 0, y: 0, width: 400, height: 300 },
      catcher: null,
      surfaces: [],
      decisions: [],
      focusOwner: 'page',
      sessions: [makeSessionSummary({ proxy: { mode: proxyMode } })],
      activeTab: makeTabSummary(),
      platform: 'macos',
      mcpSocketPath: '/tmp/ginko.sock',
      mcpBridgePath: '/tmp/ginko-mcp',
      mcpHttpUrl: '',
      bookmarksRevision: 0,
      inboxCount: 0,
      agentTabs: [],
      mirroringTabId: null,
      find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
    })

    store.applyProjection(structuredClone(makeOverlay(1, 'direct')))
    const firstOverlaySession = store.overlaySessions[0]!
    const firstOverlayTab = store.overlayActiveTab!

    store.applyProjection(structuredClone(makeOverlay(2, 'direct')))
    expect(store.overlaySessions[0]).toBe(firstOverlaySession)
    expect(store.overlayActiveTab).toBe(firstOverlayTab)

    store.applyProjection(structuredClone(makeOverlay(3, 'system')))
    expect(store.overlaySessions[0]).not.toBe(firstOverlaySession)
    expect(store.overlaySessions[0]?.proxy).toEqual({ mode: 'system' })
  })
})

describe('WindowHost pooledShieldView 首挂 did-finish-load 状态回放与 shield-ring 复位', () => {
  beforeEach(() => {
    electronHarness.reset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('首挂异步 loadURL 完成前缓存最新 pushShieldState，did-finish-load 时精确回放且二次借出复用单实例', () => {
    const host = new WindowHost({
      windowId: 'win_shield',
      shellEntry: { type: 'url', url: 'https://ginko.local/shell' },
      preloadPath: '/tmp/preload.cjs',
      shieldPreloadPath: '/tmp/shield-preload.cjs',
      title: 'Ginko',
      onClosed: () => {},
      onRendererGone: () => {},
    })

    const state = {
      host,
      sessionId: 'ses_1',
    } as unknown as WindowState

    const sessionHost = {
      tabs: {
        get: () => ({
          tabId: 'tab_1',
          sessionId: 'ses_1',
          owner: 'human' as const,
          lend: { status: 'active' as const, clientId: 'cli_claude', lendGen: 1 },
        }),
      },
      getAgentAction: () => ({ action: '点击提交按钮', at: 1_000 }),
    } as unknown as SessionHostService

    const ctx = {
      core: {
        pairing: {
          get: (id: string) => (id === 'cli_claude' ? { displayName: 'Claude Code' } : undefined),
        },
      },
      windowManager: {
        windows: new Map([['win_shield', state]]),
      },
    } as unknown as Context

    // 首次借出：pooledShieldView 创建并开始异步 loadURL，尚未触发 did-finish-load
    host.attachShield('tab_1')
    pushShieldState(sessionHost, ctx, 'win_shield')

    // createdViews: [0]=chrome, [1]=overlay, [2]=pooledShieldView
    expect(electronHarness.createdViews).toHaveLength(3)
    const shieldView = electronHarness.createdViews[2]!
    expect(host.shieldWebContents).toBe(shieldView.webContents)
    // 文档加载完成前不提前丢弃消息
    expect(shieldView.webContents.sent).toEqual([])

    // 触发首次 did-finish-load：必须自动补推包含 clientName 与 action 的最新 shield-state
    shieldView.webContents.emit('did-finish-load')
    expect(shieldView.webContents.sent).toEqual([
      {
        channel: 'ginko:shield-state',
        payload: { clientName: 'Claude Code', action: '点击提交按钮', visible: true },
      },
    ])

    // 收回摘除：下发 visible: false，对外隐藏 shieldWebContents，但不销毁池化视图
    host.detachShield()
    expect(host.shieldTab).toBeNull()
    expect(host.shieldWebContents).toBeNull()
    expect(shieldView.webContents.isDestroyed()).toBe(false)
    expect(shieldView.webContents.sent.at(-1)).toEqual({
      channel: 'ginko:shield-state',
      payload: { visible: false },
    })

    // 二次借出：复用同一 pooledShieldView（已 loaded），同步即时推送状态
    shieldView.webContents.sent.length = 0
    host.attachShield('tab_1')
    pushShieldState(sessionHost, ctx, 'win_shield')
    expect(electronHarness.createdViews).toHaveLength(3)
    expect(shieldView.webContents.sent).toEqual([
      { channel: 'ginko:shield-state', payload: { visible: true } },
      {
        channel: 'ginko:shield-state',
        payload: { clientName: 'Claude Code', action: '点击提交按钮', visible: true },
      },
    ])

    host.close()
    expect(shieldView.webContents.isDestroyed()).toBe(true)

    // 兼容不含 updateShieldState 的旧测试夹具：自动回退到 shieldWebContents.send
    const fallbackSend = vi.fn()
    const legacyState = {
      host: {
        shieldTab: 'tab_1',
        shieldWebContents: { send: fallbackSend },
      },
      sessionId: 'ses_1',
    } as unknown as WindowState
    const legacyCtx = {
      core: ctx.core,
      windowManager: { windows: new Map([['win_legacy', legacyState]]) },
    } as unknown as Context
    pushShieldState(sessionHost, legacyCtx, 'win_legacy')
    expect(fallbackSend).toHaveBeenCalledWith('ginko:shield-state', {
      clientName: 'Claude Code',
      action: '点击提交按钮',
      visible: true,
    })
  })

  it('preload/shield.ts 在 visible: false 时同步隐藏 shield-ring 与 shield-capsule，并在恢复可见时还原 ring', async () => {
    type FakeElement = {
      tagName: string
      attrs: Record<string, string>
      style: Record<string, string>
      textContent: string
      children: FakeElement[]
      removed: boolean
      setAttribute: (k: string, v: string) => void
      getAttribute: (k: string) => string | undefined
      appendChild: (child: FakeElement) => FakeElement
      append: (...nodes: FakeElement[]) => void
      remove: () => void
    }

    const makeEl = (tagName: string): FakeElement => {
      const el: FakeElement = {
        tagName,
        attrs: {},
        style: {},
        textContent: '',
        children: [],
        removed: false,
        setAttribute(k, v) {
          el.attrs[k] = v
        },
        getAttribute(k) {
          return el.attrs[k]
        },
        appendChild(child) {
          child.removed = false
          el.children.push(child)
          return child
        },
        append(...nodes) {
          for (const n of nodes) el.appendChild(n)
        },
        remove() {
          el.removed = true
        },
      }
      return el
    }

    const body = makeEl('body')
    const docListeners = new Map<string, Array<() => void>>()
    const findByTestId = (testId: string): FakeElement | undefined => {
      const queue = [...body.children]
      while (queue.length > 0) {
        const cur = queue.shift()!
        if (!cur.removed && cur.attrs['data-testid'] === testId) return cur
        queue.push(...cur.children)
      }
      return undefined
    }

    vi.stubGlobal('window', { addEventListener: () => {} })
    vi.stubGlobal('document', {
      title: '',
      body,
      createElement: (tag: string) => makeEl(tag),
      addEventListener: (event: string, cb: () => void) => {
        const list = docListeners.get(event) ?? []
        list.push(cb)
        docListeners.set(event, list)
      },
    })

    vi.resetModules()
    await import('../../src/preload/shield')

    for (const cb of docListeners.get('DOMContentLoaded') ?? []) cb()

    const emitShieldState = (payload: unknown): void => {
      for (const listener of electronHarness.ipcRendererListeners.get('ginko:shield-state') ?? []) {
        listener({}, payload)
      }
    }

    emitShieldState({ clientName: 'Codex', action: '读取订单表', visible: true })
    const ring = findByTestId('shield-ring')
    const capsule = findByTestId('shield-capsule')
    const label = findByTestId('shield-capsule-label')
    expect(ring).toBeDefined()
    expect(ring?.style.display).toBe('block')
    expect(capsule?.style.display).toBe('flex')
    expect(label?.textContent).toBe('Codex 正在操作此页 · 读取订单表')

    emitShieldState({ visible: false })
    expect(ring?.style.display).toBe('none')
    expect(capsule?.style.display).toBe('none')

    emitShieldState({ clientName: 'Claude', action: '填写备注', visible: true })
    expect(ring?.style.display).toBe('block')
    expect(capsule?.style.display).toBe('flex')
    expect(label?.textContent).toBe('Claude 正在操作此页 · 填写备注')
  })
})

describe('ProjectionComposer.buildSnapshot 消除重复 store.listSessions()', () => {
  it('默认路径与注册 sessionSummary 切片路径下每轮 buildSnapshot 均只调用 1 次 store.listSessions()', () => {
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
    const session: Session = {
      id: 'ses_alpha',
      name: '旗舰店A',
      color: 'indigo',
      platform: 'alpha',
      proxy: { mode: 'direct' },
      partitionKey: partitionKeyForSession('ses_alpha'),
      storagePath: '/tmp/ginko-test/ses_alpha',
      health: 'valid',
      identityFingerprint: 'alpha',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: clock.now(),
      lastUsedAt: clock.now(),
      pinned: false,
      position: 0,
    }
    store.insertSession(session)

    const ctx = new Context()
    const state = {
      sessionId: 'ses_alpha',
      viewMode: { kind: 'browse' as const },
      contentRect: { x: 0, y: 80, width: 1200, height: 720 },
      uiScale: 1,
      pendingUiScale: null,
      planGeneration: 1,
      record: { windowId: 'win_1', lifecycle: 'visible', focus: ['page'] },
      revisions: { chrome: 0, overlay: 0, notice: 0 },
      hiddenByClose: false,
      viewportBridging: false,
      host: {
        windowId: 'win_1',
        shieldTab: null,
        window: { isFocused: () => true, getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }) },
        getSurfacePlaneBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
      },
    } as unknown as WindowState

    const sessionHost: Partial<SessionHostService> = {
      proxyBlocked: new Set<string>(),
      sessionRuntime: { get: () => undefined } as unknown as SessionHostService['sessionRuntime'],
      tabs: {
        limitsSnapshot: { MAX_VISIBLE_TABS_PER_SESSION: 50 },
      } as unknown as SessionHostService['tabs'],
      listLendRequests: () => ({ requests: [] }),
      listNeedsHuman: () => ({ items: [] }),
      lookupTab: () => null,
      listSessions: () => listSessionsOf(sessionHost as SessionHostService, ctx),
    }

    ctx.core = {
      store,
      clock,
      appVersion: '0.2.1',
      paths: {
        userDataDir: '/tmp',
        sessionDataDir: '/tmp',
        shellEntry: { type: 'url', url: 'https://ginko.local' },
        preloadPath: '/tmp/preload.cjs',
        mcpSocketPath: '/tmp/mcp.sock',
        mcpBridgePath: '/tmp/ginko-mcp',
        mcpHttpUrl: '',
        trayIconPath: '/tmp/tray.png',
      },
      bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: true },
      confirmations: { listPending: () => [] },
      pairing: { get: () => undefined },
      onWarning: () => {},
    } as unknown as Context['core']
    ctx.proxyResolver = {
      resolve: () => ({ config: { mode: 'direct' }, source: 'session' }),
    } as unknown as Context['proxyResolver']
    ctx.sessionHost = sessionHost as SessionHostService
    ctx.windowManager = {
      effectiveTheme: 'dark',
      trayAvailable: false,
      windows: new Map([['win_1', state]]),
      surfaces: { list: () => [] },
      mirroringTabId: () => null,
      decisions: { listPendingViewsForWindow: () => [], listPending: () => [] },
      resolution: { pendingCount: () => 0 },
    } as unknown as WindowManagerService

    const composer = new ProjectionComposer(ctx)
    const listSpy = vi.spyOn(store, 'listSessions')

    const snap1 = composer.buildSnapshot(state)
    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(snap1.windows[0]?.title).toBe('旗舰店A')
    expect(snap1.sessions[0]?.name).toBe('旗舰店A')

    // 注册 sessionSummary 切片时同样只调用 1 次 store.listSessions()
    listSpy.mockClear()
    const disposeSlice = composer.contributeSessionSummary((record, summary) => ({
      ...summary,
      accountHint: `${record.platform}:sliced`,
    }))
    const snap2 = composer.buildSnapshot(state)
    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(snap2.sessions[0]?.accountHint).toBe('alpha:sliced')
    disposeSlice()
  })

  it('0023 P1-3：隐藏的 overlay / notice / shield 辅助视图自动降为休眠节流，显示时即时唤醒', () => {
    electronHarness.reset()
    const host = new WindowHost({
      windowId: 'win_dormant',
      shellEntry: { type: 'url', url: 'https://ginko.local' },
      preloadPath: '/tmp/preload.cjs',
      shieldPreloadPath: '/tmp/shield.cjs',
      title: 'Dormancy Test',
      onClosed: () => {},
      onRendererGone: () => {},
    })
    const shellView = electronHarness.createdViews[0]!
    const overlayView = electronHarness.createdViews[1]!
    host.attachShield('tab_1')
    const shieldView = electronHarness.createdViews[2]!

    const makePlan = (opts: { overlayVisible: boolean; noticeVisible: boolean; shieldVisible: boolean }) => ({
      windowId: 'win_dormant',
      generation: 1,
      focusOwner: 'chrome' as const,
      pageVisibility: { visible: true, reason: 'normal' as const },
      layers: [
        { slot: 'chrome' as const, visible: true, rect: { x: 0, y: 0, width: 1280, height: 860 } },
        {
          slot: 'shield' as const,
          visible: opts.shieldVisible,
          rect: { x: 0, y: 40, width: 1280, height: 820 },
        },
        {
          slot: 'overlay' as const,
          visible: opts.overlayVisible,
          rect: { x: 880, y: 48, width: 380, height: 420 },
        },
        {
          slot: 'notice' as const,
          visible: opts.noticeVisible,
          rect: { x: 920, y: 16, width: 340, height: 72 },
        },
      ],
    })

    // 1. 初始隐藏态：overlay & shield 均进入 setVisible(false) + backgroundThrottling=true；notice 尚未创建；chrome 保持活跃
    host.applyViewPlan(makePlan({ overlayVisible: false, noticeVisible: false, shieldVisible: false }))
    expect(shellView.visible).toBe(true)
    expect(shellView.webContents.backgroundThrottling).toBeNull()
    expect(overlayView.visible).toBe(false)
    expect(overlayView.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 })
    expect(overlayView.webContents.backgroundThrottling).toBe(true)
    expect(shieldView.visible).toBe(false)
    expect(shieldView.webContents.backgroundThrottling).toBe(true)
    expect(host.noticeWebContents).toBeNull()

    // 2. 全部显现：懒创建 notice，三层均立即解除节流并恢复可见
    host.applyViewPlan(makePlan({ overlayVisible: true, noticeVisible: true, shieldVisible: true }))
    const noticeView = electronHarness.createdViews.find((v) => v.webContents === (host.noticeWebContents as unknown))!
    expect(noticeView).toBeDefined()
    expect(overlayView.visible).toBe(true)
    expect(overlayView.webContents.backgroundThrottling).toBe(false)
    expect(noticeView.visible).toBe(true)
    expect(noticeView.webContents.backgroundThrottling).toBe(false)
    expect(shieldView.visible).toBe(true)
    expect(shieldView.webContents.backgroundThrottling).toBe(false)

    // 3. 再次收起：overlay / notice / shield 全部回到休眠节流态
    host.applyViewPlan(makePlan({ overlayVisible: false, noticeVisible: false, shieldVisible: false }))
    expect(overlayView.visible).toBe(false)
    expect(overlayView.webContents.backgroundThrottling).toBe(true)
    expect(noticeView.visible).toBe(false)
    expect(noticeView.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 })
    expect(noticeView.webContents.backgroundThrottling).toBe(true)
    expect(shieldView.visible).toBe(false)
    expect(shieldView.webContents.backgroundThrottling).toBe(true)

    // 4. detachShield 卸下池化拦截层后必须主动恢复隐藏与节流态
    host.applyViewPlan(makePlan({ overlayVisible: false, noticeVisible: false, shieldVisible: true }))
    expect(shieldView.webContents.backgroundThrottling).toBe(false)
    host.detachShield()
    expect(shieldView.visible).toBe(false)
    expect(shieldView.webContents.backgroundThrottling).toBe(true)
  })
})
