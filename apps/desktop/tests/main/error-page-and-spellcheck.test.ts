/**
 * 主帧加载失败内置错误页 / 身份代理诊断页（零临时 URL 落库、保留重试目标）与可配置拼写检查偏好单测。
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '../../src/main/bedrock/api'
import {
  ClipboardOriginRegistry,
  GinkoError,
  MemoryBrowserStore,
  SessionRegistry,
  TabLeaseManager,
  TabRegistry,
} from '@ginko/browser-core'
import type { ShellPreferences } from '@ginko/desktop-contracts'

const { createdWebPreferences, createdFakeWebContents, MiniEmitter, makeFakeWebContents } = vi.hoisted(() => {
  class Emitter {
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    on(event: string, fn: (...args: unknown[]) => void) {
      const arr = this.listeners.get(event) ?? []
      arr.push(fn)
      this.listeners.set(event, arr)
      return this
    }
    once(event: string, fn: (...args: unknown[]) => void) {
      const wrapper = (...args: unknown[]) => {
        this.removeListener(event, wrapper)
        fn(...args)
      }
      return this.on(event, wrapper)
    }
    removeListener(event: string, fn: (...args: unknown[]) => void) {
      const arr = this.listeners.get(event)
      if (arr !== undefined) {
        this.listeners.set(
          event,
          arr.filter((item) => item !== fn),
        )
      }
      return this
    }
    removeAllListeners() {
      this.listeners.clear()
      return this
    }
    emit(event: string, ...args: unknown[]) {
      const arr = [...(this.listeners.get(event) ?? [])]
      for (const fn of arr) fn(...args)
      return arr.length > 0
    }
  }

  type FakeWc = Emitter & {
    id: number
    session: { setSpellCheckerEnabled: ReturnType<typeof vi.fn> }
    loadURL: ReturnType<typeof vi.fn>
    loadFile: ReturnType<typeof vi.fn>
    reload: ReturnType<typeof vi.fn>
    reloadIgnoringCache: ReturnType<typeof vi.fn>
    getURL: () => string
    isDestroyed: () => boolean
    close: () => void
    focus: () => void
    setZoomFactor: ReturnType<typeof vi.fn>
    setAudioMuted: ReturnType<typeof vi.fn>
    setWindowOpenHandler: ReturnType<typeof vi.fn>
    setWebRTCIPHandlingPolicy: ReturnType<typeof vi.fn>
    setBackgroundThrottling: ReturnType<typeof vi.fn>
    setFrameRate: ReturnType<typeof vi.fn>
    stopFindInPage: ReturnType<typeof vi.fn>
    navigationHistory: { canGoBack: () => boolean; canGoForward: () => boolean }
  }

  const prefsList: Array<Record<string, unknown>> = []
  const wcList: FakeWc[] = []
  let nextWcId = 100

  function createWc(prefs: Record<string, unknown> = {}): FakeWc {
    prefsList.push(prefs)
    let currentUrl = 'about:blank'
    let destroyed = false
    const sessionObj = (prefs.session as { setSpellCheckerEnabled?: ReturnType<typeof vi.fn> } | undefined) ?? {
      setSpellCheckerEnabled: vi.fn(),
    }
    if (typeof sessionObj.setSpellCheckerEnabled !== 'function') {
      sessionObj.setSpellCheckerEnabled = vi.fn()
    }
    const wc = Object.assign(new Emitter(), {
      id: nextWcId++,
      session: sessionObj as { setSpellCheckerEnabled: ReturnType<typeof vi.fn> },
      loadURL: vi.fn(async (url: string) => {
        currentUrl = url
      }),
      loadFile: vi.fn(async () => undefined),
      reload: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      getURL: () => currentUrl,
      isDestroyed: () => destroyed,
      close: () => {
        destroyed = true
        wc.emit('destroyed')
      },
      focus: () => undefined,
      setZoomFactor: vi.fn(),
      setAudioMuted: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      setWebRTCIPHandlingPolicy: vi.fn(),
      setBackgroundThrottling: vi.fn(),
      setFrameRate: vi.fn(),
      stopFindInPage: vi.fn(),
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    })
    wcList.push(wc)
    return wc
  }

  return {
    createdWebPreferences: prefsList,
    createdFakeWebContents: wcList,
    MiniEmitter: Emitter,
    makeFakeWebContents: createWc,
  }
})

vi.mock('electron', () => {
  class FakeWebContentsView {
    webContents: ReturnType<typeof makeFakeWebContents>
    private bounds = { x: 0, y: 0, width: 0, height: 0 }
    constructor(opts?: { webPreferences?: Record<string, unknown> }) {
      this.webContents = makeFakeWebContents(opts?.webPreferences ?? {})
    }
    setBackgroundColor() {}
    setBounds(rect: { x: number; y: number; width: number; height: number }) {
      this.bounds = { ...rect }
    }
    getBounds() {
      return this.bounds
    }
    setVisible() {}
    setBorderRadius() {}
  }

  class FakeBrowserWindow extends MiniEmitter {
    webContents: ReturnType<typeof makeFakeWebContents>
    private destroyed = false
    constructor(opts?: { webPreferences?: Record<string, unknown> }) {
      super()
      this.webContents = makeFakeWebContents(opts?.webPreferences ?? {})
    }
    destroy() {
      this.destroyed = true
    }
    isDestroyed() {
      return this.destroyed
    }
  }

  class FakeBaseWindow extends MiniEmitter {
    contentView = {
      addChildView: vi.fn(),
      removeChildView: vi.fn(),
    }
    private bounds = { x: 0, y: 0, width: 1280, height: 860 }
    isDestroyed() {
      return false
    }
    isFocused() {
      return false
    }
    isVisible() {
      return false
    }
    getBounds() {
      return this.bounds
    }
    getNormalBounds() {
      return this.bounds
    }
    getContentBounds() {
      return { x: 0, y: 0, width: this.bounds.width, height: this.bounds.height }
    }
    setBounds(rect: { x: number; y: number; width: number; height: number }) {
      this.bounds = { ...rect }
    }
    setBackgroundColor() {}
    setTitleBarOverlay() {}
    setWindowButtonPosition() {}
    setTitle() {}
    show() {}
    showInactive() {}
    focus() {}
    close() {
      this.emit('closed')
    }
  }

  return {
    app: {
      isPackaged: false,
      isDefaultProtocolClient: () => false,
      setAsDefaultProtocolClient: () => true,
      removeAsDefaultProtocolClient: () => true,
    },
    nativeTheme: {
      shouldUseDarkColors: false,
      on: () => {},
      off: () => {},
    },
    nativeImage: { createFromBuffer: vi.fn() },
    clipboard: { writeText: vi.fn(), readText: () => '' },
    Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
    WebContentsView: FakeWebContentsView,
    BrowserWindow: FakeBrowserWindow,
    BaseWindow: FakeBaseWindow,
  }
})

import { isProxyErrorCode, renderErrorPage, renderProxyBlockedPage } from '../../src/adapters/electron/page-assets'
import { WindowHost } from '../../src/adapters/electron/window-host'
import {
  DEFAULT_PREFERENCES,
  normalizeStoredPreferences,
  readSpellcheckPreference,
} from '../../src/main/bedrock/tab-summary'
import { preferencesPlugin } from '../../src/main/plugins/preferences'
import { persistedUrlForTab } from '../../src/main/session-runtime/internal-url'
import { SessionTabRuntime } from '../../src/main/session-runtime/session-tab-runtime'
import {
  createClientTabView,
  createHumanTabView,
  createRestoredTabView,
} from '../../src/main/session-runtime/tab-view-factory'

function buildRuntimeHarness(
  options: {
    useLocalPageServer?: boolean
    proxyBlocked?: boolean
    spellcheckEnabled?: () => boolean
  } = {},
) {
  const baseUrl = 'http://127.0.0.1:48123'
  const store = new MemoryBrowserStore()
  const clock = { now: () => 1_700_000_000_000 }
  const sessions = new SessionRegistry({ store, clock, sessionDataDir: '/tmp/ginko-test-sessions' })
  const leases = new TabLeaseManager({ clock })
  const tabs = new TabRegistry({ store, clock, leases })
  const clipboard = new ClipboardOriginRegistry({ clock })

  const sessionId = 'ses_01m9j3ycwmr36j1c44g4kwtm01'
  const created = sessions.create(
    {
      name: '跨境身份 A',
      color: 'teal',
      proxy: { mode: 'fixed_servers', rules: 'socks5://127.0.0.1:1080' },
      storagePath: `/tmp/ginko-test-sessions/Partitions/session/${sessionId}`,
    },
    { id: sessionId },
  )
  const audits: Array<{ type: string; [key: string]: unknown }> = []
  const electronSession = { setSpellCheckerEnabled: vi.fn() } as unknown as Electron.Session

  const runtime = new SessionTabRuntime({
    sessionId: created.id,
    store,
    clock,
    sessions,
    tabs,
    clipboard,
    getElectronSession: () => electronSession,
    onChanged: () => undefined,
    openInOtherIdentity: () => undefined,
    openUrlInNewTab: () => undefined,
    isStartPageUrl: (url) => url.startsWith(`${baseUrl}/start`),
    isInternalPageUrl: (url) => url.startsWith(`${baseUrl}/`),
    isSessionProxyBlocked: () => options.proxyBlocked === true,
    ...(options.useLocalPageServer !== false
      ? {
          errorPageUrl: ({ code, description, url }) =>
            `${baseUrl}/error?code=${code}&description=${encodeURIComponent(description)}&url=${encodeURIComponent(url)}`,
          proxyBlockedPageUrl: ({ code, description, url, identity, blocked }) => {
            const p = new URLSearchParams({
              code: String(code),
              description,
              url,
              ...(identity !== undefined && identity !== '' ? { identity } : {}),
              ...(blocked === true ? { blocked: '1' } : {}),
            })
            return `${baseUrl}/proxy-blocked?${p.toString()}`
          },
          crashPageUrl: ({ reason, url }) =>
            `${baseUrl}/crash?reason=${encodeURIComponent(reason)}&url=${encodeURIComponent(url)}`,
        }
      : {}),
    ...(options.spellcheckEnabled !== undefined ? { isSpellcheckEnabled: options.spellcheckEnabled } : {}),
    onAudit: (ev) => audits.push(ev),
  })

  return { baseUrl, store, sessions, tabs, runtime, sessionId: created.id, audits, electronSession }
}

describe('内置加载错误页、身份代理诊断与零临时 URL 落库', () => {
  it('isProxyErrorCode 覆盖 ERR_PROXY_* / ERR_SOCKS_* / ERR_TUNNEL_*，且渲染完整的身份代理诊断与排查建议', () => {
    expect(isProxyErrorCode(-130, 'ERR_PROXY_CONNECTION_FAILED')).toBe(true)
    expect(isProxyErrorCode(-120, 'ERR_SOCKS_CONNECTION_FAILED')).toBe(true)
    expect(isProxyErrorCode(-111, 'ERR_TUNNEL_CONNECTION_FAILED')).toBe(true)
    expect(isProxyErrorCode(0, 'net::ERR_PROXY_AUTH_REQUESTED')).toBe(true)
    expect(isProxyErrorCode(0, 'net::ERR_SOCKS_CONNECTION_HOST_UNREACHABLE')).toBe(true)
    expect(isProxyErrorCode(-105, 'ERR_NAME_NOT_RESOLVED')).toBe(false)

    const proxyHtml = renderProxyBlockedPage(
      new URLSearchParams({
        code: '-120',
        description: 'ERR_SOCKS_CONNECTION_FAILED',
        url: 'https://portal.example.com/orders?page=2',
        identity: '独立店铺 A',
        blocked: '1',
      }),
      { preferSource: true, inlineStyles: true },
    )
    expect(proxyHtml).toContain('身份代理诊断与恢复指引')
    expect(proxyHtml).toContain('独立店铺 A')
    expect(proxyHtml).toContain('fail-closed')
    expect(proxyHtml).toContain('href="ginko://identities"')
    expect(proxyHtml).toContain('href="https://portal.example.com/orders?page=2"')

    const errorHtml = renderErrorPage(
      new URLSearchParams({
        code: '-105',
        description: 'ERR_NAME_NOT_RESOLVED',
        url: 'https://missing.example.com/dashboard',
      }),
      { preferSource: true, inlineStyles: true },
    )
    expect(errorHtml).toContain('页面加载失败')
    expect(errorHtml).toContain('域名解析失败')
    expect(errorHtml).toContain('排查建议')
    expect(errorHtml).toContain('href="https://missing.example.com/dashboard"')
  })

  it('主帧 did-fail-load 忽略 -3 ERR_ABORTED 与子帧失败，不把 127.0.0.1/error 或 data: URL 落库，且 reload 重试原目标 URL', () => {
    // 1. 本地内置页服务模式
    const h1 = buildRuntimeHarness({ useLocalPageServer: true })
    const entry1 = h1.runtime.openHumanTab(h1.sessionId, 'https://target.example.com/ workspace'.replace(' ', ''))
    const wc1 = createdFakeWebContents[createdFakeWebContents.length - 1]!

    wc1.loadURL.mockClear()
    // 忽略 -3 ERR_ABORTED 与非主帧失败
    wc1.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://target.example.com/workspace', true)
    wc1.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://ads.example.com/frame', false)
    expect(wc1.loadURL).not.toHaveBeenCalled()

    // 主帧真实加载失败 -> 跳转内置 /error 页，但持久化与摘要保持原外部 URL
    wc1.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://target.example.com/workspace', true)
    expect(wc1.loadURL).toHaveBeenCalledTimes(1)
    const errorUrl = String(wc1.loadURL.mock.calls[0]?.[0])
    expect(errorUrl).toContain(`${h1.baseUrl}/error?code=-105`)

    // 模拟内置错误页完成 did-navigate 提交
    wc1.emit('did-navigate', {}, errorUrl)

    const persisted1 = h1.store.listSessionTabsState(h1.sessionId, 'open')
    expect(persisted1).toHaveLength(1)
    expect(persisted1[0]?.url).toBe('https://target.example.com/workspace')
    expect(h1.tabs.get(entry1.tabId).url).toBe('https://target.example.com/workspace')
    expect(h1.runtime.summaries(h1.sessionId)[0]?.url).toBe('https://target.example.com/workspace')

    // 点击刷新（reloadTab）必须重新请求原始目标网址，而不是刷新 /error 页自身
    wc1.loadURL.mockClear()
    h1.runtime.reloadTab(entry1.tabId)
    expect(wc1.loadURL).toHaveBeenCalledWith('https://target.example.com/workspace')
    expect(wc1.reload).not.toHaveBeenCalled()

    h1.runtime.destroy()

    // 2. 无本地页面服务时的 data:text/html 降级 + 会话 proxyBlocked 分流专页
    const h2 = buildRuntimeHarness({ useLocalPageServer: false, proxyBlocked: true })
    const entry2 = h2.runtime.openHumanTab(h2.sessionId, 'https://guarded.example.com/account')
    const wc2 = createdFakeWebContents[createdFakeWebContents.length - 1]!
    wc2.loadURL.mockClear()

    wc2.emit('did-fail-load', {}, -118, 'ERR_CONNECTION_TIMED_OUT', 'https://guarded.example.com/account', true)
    expect(wc2.loadURL).toHaveBeenCalledTimes(1)
    const dataUrl = String(wc2.loadURL.mock.calls[0]?.[0])
    expect(dataUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true)
    expect(decodeURIComponent(dataUrl)).toContain('身份代理诊断与恢复指引')

    // data: URL 绝不落库，持久化记录与 reloadTab 仍保留原始 https://guarded.example.com/account
    expect(persistedUrlForTab(undefined, dataUrl, 'https://guarded.example.com/account')).toBe(
      'https://guarded.example.com/account',
    )
    const persisted2 = h2.store.listSessionTabsState(h2.sessionId, 'open')
    expect(persisted2[0]?.url).toBe('https://guarded.example.com/account')

    // 递归保护：data: 错误页自身若触发 did-fail-load 立即抑制并记录审计
    wc2.loadURL.mockClear()
    wc2.emit('did-fail-load', {}, -300, 'ERR_INVALID_URL', dataUrl, true)
    expect(wc2.loadURL).not.toHaveBeenCalled()
    expect(h2.audits.some((a) => a.type === 'error_page_suppressed' && a.tabId === entry2.tabId)).toBe(true)

    h2.runtime.destroy()

    // 3. 本地内置页服务模式 + proxyBlocked=true：HTTP 路径必须透传 identity 与 blocked=1
    const h3 = buildRuntimeHarness({ useLocalPageServer: true, proxyBlocked: true })
    h3.runtime.openHumanTab(h3.sessionId, 'https://guarded-http.example.com/orders')
    const wc3 = createdFakeWebContents[createdFakeWebContents.length - 1]!
    wc3.loadURL.mockClear()

    wc3.emit('did-fail-load', {}, -130, 'ERR_PROXY_CONNECTION_FAILED', 'https://guarded-http.example.com/orders', true)
    expect(wc3.loadURL).toHaveBeenCalledTimes(1)
    const proxyHttpUrl = new URL(String(wc3.loadURL.mock.calls[0]?.[0]))
    expect(proxyHttpUrl.pathname).toBe('/proxy-blocked')
    expect(proxyHttpUrl.searchParams.get('identity')).toBe('跨境身份 A')
    expect(proxyHttpUrl.searchParams.get('blocked')).toBe('1')
    expect(proxyHttpUrl.searchParams.has('session')).toBe(false)
    h3.runtime.destroy()
  })
})

describe('可配置拼写检查偏好（ShellPreferences.spellcheck）', () => {
  it('DEFAULT_PREFERENCES 默认关闭 spellcheck，normalizeStoredPreferences 严格归一化布尔值', () => {
    expect(DEFAULT_PREFERENCES.spellcheck).toBe(false)
    expect(readSpellcheckPreference(undefined)).toBe(false)
    expect(readSpellcheckPreference({ spellcheck: 'true' })).toBe(false)
    expect(readSpellcheckPreference({ spellcheck: true })).toBe(true)

    const normDefault = normalizeStoredPreferences({}, 'system', 1)
    expect(normDefault.spellcheck).toBe(false)

    const normEnabled = normalizeStoredPreferences({ spellcheck: true }, 'dark', 1)
    expect(normEnabled.spellcheck).toBe(true)
  })

  it('tab-view-factory 与 WindowHost 按偏好写入 webPreferences.spellcheck 并支持运行期动态切换', () => {
    let spellcheckFlag = false
    const h = buildRuntimeHarness({ spellcheckEnabled: () => spellcheckFlag })
    const tabRecA = h.tabs.openHumanTab(h.sessionId, { url: 'https://a.example.com' })

    createdWebPreferences.length = 0
    createHumanTabView(h.runtime['deps'], h.sessionId, tabRecA, h.electronSession)
    expect(createdWebPreferences[0]?.spellcheck).toBe(false)
    expect(createdWebPreferences[0]?.sandbox).toBe(true)

    spellcheckFlag = true
    const tabRecB = h.tabs.openHumanTab(h.sessionId, { url: 'https://b.example.com' })
    const clientRec = h.tabs.openClientTab(h.sessionId, 'agent:1', {
      url: 'https://c.example.com',
      render: 'background',
    })

    createdWebPreferences.length = 0
    createHumanTabView(h.runtime['deps'], h.sessionId, tabRecB, h.electronSession)
    createClientTabView(h.runtime['deps'], h.sessionId, 'agent:1', clientRec, 'background', h.electronSession, () => {})
    createRestoredTabView(h.runtime['deps'], tabRecB, h.electronSession)

    expect(createdWebPreferences.map((p) => p.spellcheck)).toEqual([true, true, true])
    h.runtime.destroy()

    // WindowHost 初始偏好与动态同步（shield 拦截层始终保持 spellcheck: false）
    createdWebPreferences.length = 0
    const winHost = new WindowHost({
      shellEntry: { type: 'url', url: 'http://127.0.0.1:5173' },
      preloadPath: '/tmp/preload.cjs',
      shieldPreloadPath: '/tmp/shield.cjs',
      title: 'Ginko',
      spellcheck: true,
      onClosed: () => {},
      onRendererGone: () => {},
    })
    // chrome + overlay 均继承 spellcheck: true
    expect(createdWebPreferences[0]?.spellcheck).toBe(true)
    expect(createdWebPreferences[1]?.spellcheck).toBe(true)

    createdWebPreferences.length = 0
    winHost.attachShield('tab_1')
    expect(createdWebPreferences[0]?.spellcheck).toBe(false)

    // 动态关闭拼写检查：同步已挂载视图 session 并影响后续新建插件视图
    winHost.setSpellcheckEnabled(false)
    expect(
      (winHost.shellWebContents as unknown as { session: { setSpellCheckerEnabled: ReturnType<typeof vi.fn> } }).session
        .setSpellCheckerEnabled,
    ).toHaveBeenCalledWith(false)

    createdWebPreferences.length = 0
    winHost.setActivePlugin('pkg.demo')
    expect(createdWebPreferences[0]?.spellcheck).toBe(false)
    winHost.close()
  })

  it('preferencesPlugin 校验并持久化 spellcheck，立即同步已挂载身份分区与窗口宿主', async () => {
    const settings = new Map<string, unknown>()
    const handlers = new Map<string, (input: unknown) => unknown>()
    const sesSpellCallsA: boolean[] = []
    const sesSpellCallsB: boolean[] = []
    const winHostSpellCalls: boolean[] = []

    const electronSessions = new Map([
      ['ses_a', { setSpellCheckerEnabled: (v: boolean) => sesSpellCallsA.push(v) }],
      ['ses_b', { setSpellCheckerEnabled: (v: boolean) => sesSpellCallsB.push(v) }],
    ])
    const windows = new Map([['win_1', { host: { setSpellcheckEnabled: (v: boolean) => winHostSpellCalls.push(v) } }]])

    const readPreferences = (): ShellPreferences => {
      const raw = settings.get('preferences')
      return {
        ...DEFAULT_PREFERENCES,
        ...(typeof raw === 'object' && raw !== null ? (raw as Partial<ShellPreferences>) : {}),
      }
    }

    const ctx = new Context().extend({
      core: {
        store: {
          getSetting: (key: string) => settings.get(key),
          setSetting: (key: string, value: unknown) => settings.set(key, value),
        },
        clock: { now: () => 1_700_000_000_000 },
        onAudit: () => undefined,
      },
      capabilities: {
        bind: (id: string, fn: (input: unknown) => unknown) => handlers.set(id, fn),
      },
      sessionHost: {
        sessions: { get: () => ({ id: 'ses_a' }) },
        electronSessions,
        tabs: {
          limitsSnapshot: {
            MAX_VISIBLE_TABS_PER_SESSION: 50,
            MAX_BACKGROUND_TABS_GLOBAL: 60,
          },
        },
      },
      windowManager: {
        windows,
        uiScaleTimers: new Map(),
        applyThemeSource: () => undefined,
        broadcastAll: () => undefined,
      },
      projection: {
        storedThemePreference: () => DEFAULT_PREFERENCES.themePreference,
        contributeApp: () => undefined,
        getPreferences: readPreferences,
      },
    } as unknown as Partial<Context>)

    preferencesPlugin.apply(ctx, undefined)
    const getSettings = handlers.get('settings_get')!
    const updateSettings = handlers.get('settings_update')!

    expect((getSettings({}) as { spellcheck: boolean }).spellcheck).toBe(false)

    await updateSettings({ patch: { spellcheck: true } })
    expect((getSettings({}) as { spellcheck: boolean }).spellcheck).toBe(true)
    expect((settings.get('preferences') as { spellcheck?: boolean }).spellcheck).toBe(true)
    expect(sesSpellCallsA).toEqual([true])
    expect(sesSpellCallsB).toEqual([true])
    expect(winHostSpellCalls).toEqual([true])

    await updateSettings({ patch: { spellcheck: false } })
    expect((getSettings({}) as { spellcheck: boolean }).spellcheck).toBe(false)
    expect(sesSpellCallsA).toEqual([true, false])
    expect(sesSpellCallsB).toEqual([true, false])
    expect(winHostSpellCalls).toEqual([true, false])

    await expect(updateSettings({ patch: { spellcheck: 'enabled' } })).rejects.toThrow(GinkoError)
    expect((getSettings({}) as { spellcheck: boolean }).spellcheck).toBe(false)
  })
})
