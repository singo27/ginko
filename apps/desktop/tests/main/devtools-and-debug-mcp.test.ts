import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: {
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  nativeImage: {
    createFromBitmap: vi.fn(),
  },
}))
import type { Context } from '../../src/main/bedrock/api'
import { bindDevToolsCommands } from '../../src/main/plugins/tabs-navigation/devtools'
import { bindPageRead } from '../../src/main/plugins/tabs-navigation/page-read'
import { ControlledTabGuard, redactConsoleText } from '../../src/main/session-runtime/controlled-tab-guard'
import { NetworkActivityTracker, redactNetworkUrl } from '../../src/main/session-runtime/network-activity-tracker'
import { planWindowViews, solveDockedDevToolsLayout } from '../../src/main/window-runtime/plan'

describe('Docked DevTools — planWindowViews 与 solveDockedDevToolsLayout', () => {
  const baseInput = {
    bounds: { x: 0, y: 0, width: 1280, height: 860 },
    contentRect: { x: 228, y: 100, width: 1042, height: 750 },
    contentMode: { kind: 'browse' as const },
    layoutReady: true,
    uiScale: 1,
    lendingActive: false,
    mirroring: false,
    surfaces: [],
    noticeCount: 0,
    focus: [],
    generation: 1,
  }

  it('右侧停靠时切分 page 与 devtools 槽位，中间预留 6px 分隔缝隙', () => {
    const plan = planWindowViews({
      ...baseInput,
      devtools: { open: true, dock: 'right', sizePx: 400 },
    })
    const page = plan.layers.find((l) => l.slot === 'page')
    const dt = plan.layers.find((l) => l.slot === 'devtools')
    expect(page?.visible).toBe(true)
    expect(dt?.visible).toBe(true)
    expect(dt?.rect.width).toBe(400)
    expect(page?.rect.width).toBe(1042 - 400 - 6)
    expect(dt?.rect.x).toBe(228 + (1042 - 400 - 6) + 6)
    expect(dt?.rect.height).toBe(750)
  })

  it('底部停靠时上下切分 page 与 devtools 槽位', () => {
    const plan = planWindowViews({
      ...baseInput,
      devtools: { open: true, dock: 'bottom', sizePx: 260 },
    })
    const page = plan.layers.find((l) => l.slot === 'page')
    const dt = plan.layers.find((l) => l.slot === 'devtools')
    expect(page?.visible).toBe(true)
    expect(dt?.visible).toBe(true)
    expect(dt?.rect.height).toBe(260)
    expect(page?.rect.height).toBe(750 - 260 - 6)
    expect(dt?.rect.y).toBe(100 + (750 - 260 - 6) + 6)
  })

  it('窗口过窄或 sizePx 超限时正确夹取并在不足空间时回退为 appliedSizePx=0', () => {
    const clamped = solveDockedDevToolsLayout(
      { x: 0, y: 0, width: 700, height: 600 },
      { open: true, dock: 'right', sizePx: 1200 },
    )
    expect(clamped.appliedSizePx).toBe(700 - 280 - 6)
    expect(clamped.devtoolsRect.width).toBe(clamped.appliedSizePx)

    const tooNarrow = solveDockedDevToolsLayout(
      { x: 0, y: 0, width: 320, height: 600 },
      { open: true, dock: 'right', sizePx: 400 },
    )
    expect(tooNarrow.appliedSizePx).toBe(0)
    expect(tooNarrow.devtoolsRect.width).toBe(0)
    expect(tooNarrow.pageRect.width).toBe(320)
  })

  it('借出受控期或非浏览模式自动隐藏 devtools 槽位，page 恢复占满或隐藏', () => {
    const lentPlan = planWindowViews({
      ...baseInput,
      lendingActive: true,
      devtools: { open: true, dock: 'right', sizePx: 400 },
    })
    expect(lentPlan.layers.find((l) => l.slot === 'devtools')?.visible).toBe(false)
    expect(lentPlan.layers.find((l) => l.slot === 'page')?.rect.width).toBe(1042)
  })
})

type FakeWebContents = {
  id: number
  docked: boolean
  detachedOpen: boolean
  destroyed: boolean
  url: string
  devToolsTitle: string | null
  listeners: Map<string, Array<() => void>>
  inspectCalls: Array<[number, number]>
  openCalls: number
  closeCalls: number
  isDestroyed: () => boolean
  isDevToolsOpened: () => boolean
  openDevTools: (opts?: unknown) => void
  closeDevTools: () => void
  setDevToolsTitle: (title: string) => void
  inspectElement: (x: number, y: number) => void
  getURL: () => string
  once: (ev: string, fn: () => void) => void
  emit: (ev: string) => void
  devToolsWebContents: { isDestroyed: () => boolean; focus: () => void; sendInputEvent: (e: unknown) => void } | null
}

function makeFakeWebContents(id: number, url = 'https://app.test/'): FakeWebContents {
  const wc: FakeWebContents = {
    id,
    docked: false,
    detachedOpen: false,
    destroyed: false,
    url,
    devToolsTitle: null,
    listeners: new Map(),
    inspectCalls: [],
    openCalls: 0,
    closeCalls: 0,
    devToolsWebContents: null,
    isDestroyed: () => wc.destroyed,
    // 复现 Electron 45 真实语义：绑定外部 setDevToolsWebContents 停靠时 isDevToolsOpened() 恒返回 false！
    isDevToolsOpened: () => wc.detachedOpen && !wc.docked,
    openDevTools: () => {
      wc.openCalls += 1
      if (!wc.docked) wc.detachedOpen = true
    },
    closeDevTools: () => {
      wc.closeCalls += 1
      if (!wc.docked) wc.detachedOpen = false
    },
    setDevToolsTitle: (title: string) => {
      wc.devToolsTitle = title
    },
    inspectElement: (x: number, y: number) => {
      wc.inspectCalls.push([x, y])
    },
    getURL: () => wc.url,
    once: (ev: string, fn: () => void) => {
      const list = wc.listeners.get(ev) ?? []
      list.push(fn)
      wc.listeners.set(ev, list)
    },
    emit: (ev: string) => {
      const list = wc.listeners.get(ev) ?? []
      wc.listeners.delete(ev)
      for (const fn of list) fn()
    },
  }
  return wc
}

describe('devtools.ts 状态机 — Electron 45 停靠/独立/切标签/借出拒绝', () => {
  function setupDevToolsHarness() {
    const handlers = new Map<string, (input: Record<string, unknown>, inv: { windowId: string }) => Promise<unknown>>()
    const events = new Map<string, Array<(...args: unknown[]) => void>>()
    const notices: Array<{ windowId: string; message: string }> = []
    const storedSettings = new Map<string, unknown>()
    const sendInputEvents: unknown[] = []

    const wc1 = makeFakeWebContents(101, 'https://a.test/')
    const wc2 = makeFakeWebContents(102, 'https://b.test/')
    const wcOther = makeFakeWebContents(103, 'https://c.test/')

    let attachCount = 0
    let detachCount = 0
    let currentDockedTarget: FakeWebContents | null = null
    const tabsMap = new Map<
      string,
      {
        sessionId: string
        owner: 'human' | { clientId: string }
        title: string
        wc: FakeWebContents
        lend?: { status: string; clientId: string }
      }
    >([
      ['tab_1', { sessionId: 'ses_1', owner: 'human', title: '页面一', wc: wc1 }],
      ['tab_2', { sessionId: 'ses_1', owner: 'human', title: '页面二', wc: wc2 }],
      ['tab_other', { sessionId: 'ses_2', owner: 'human', title: '他身份页', wc: wcOther }],
    ])
    let activeTabId = 'tab_1'

    const state = {
      sessionId: 'ses_1',
      devTools: {
        dock: 'right' as 'right' | 'bottom' | 'detach',
        sizePx: 420,
        openTabId: null as string | null,
        openGen: 0,
      },
      host: {
        windowId: 'win_1',
        isClosed: false,
        get devtoolsWebContents() {
          return currentDockedTarget !== null
            ? {
                isDestroyed: () => false,
                focus: () => {},
                sendInputEvent: (e: unknown) => sendInputEvents.push(e),
              }
            : null
        },
        attachDevToolsView: (target: FakeWebContents) => {
          if (currentDockedTarget !== null) {
            currentDockedTarget.docked = false
            detachCount += 1
          }
          attachCount += 1
          target.docked = true
          currentDockedTarget = target
          return { webContents: {} }
        },
        detachDevToolsView: () => {
          if (currentDockedTarget !== null) {
            currentDockedTarget.docked = false
            currentDockedTarget = null
          }
          detachCount += 1
        },
      },
    }

    const runtimeFor = (sid: string) => ({
      getActiveEntry: () => {
        const t = tabsMap.get(activeTabId)
        if (!t || t.sessionId !== sid) return null
        return {
          tabId: activeTabId,
          sessionId: t.sessionId,
          owner: t.owner,
          title: t.title,
          view: { webContents: t.wc },
        }
      },
      webContentsFor: (tid: string) => tabsMap.get(tid)!.wc,
      ensureTabHydrated: () => false,
    })

    const ctx = {
      on: (name: string, fn: (...args: unknown[]) => void) => {
        const list = events.get(name) ?? []
        list.push(fn)
        events.set(name, list)
      },
      core: {
        clock: { now: () => 10_000 },
        store: {
          getSession: (sid: string) => ({ name: sid === 'ses_1' ? '工作号' : '私号' }),
          setSetting: (k: string, v: unknown) => storedSettings.set(k, v),
        },
      },
      windowManager: {
        windows: new Map([['win_1', state]]),
        requireWindow: () => state,
        applyPlan: vi.fn(),
        broadcast: vi.fn(),
        notices: {
          raise: (windowId: string, opts: { message: string }) => notices.push({ windowId, message: opts.message }),
        },
      },
      sessionHost: {
        tabs: {
          get: (tid: string) => {
            const t = tabsMap.get(tid)
            return { tabId: tid, owner: t?.owner ?? 'human', lend: t?.lend }
          },
        },
        findTab: (tid: string) => {
          const t = tabsMap.get(tid)
          if (!t) return null
          return {
            sessionId: t.sessionId,
            runtime: runtimeFor(t.sessionId),
            entry: { tabId: tid, sessionId: t.sessionId, owner: t.owner, title: t.title, view: { webContents: t.wc } },
            windowId: 'win_1',
          }
        },
        sessionRuntime: {
          get: (sid: string) => runtimeFor(sid),
        },
      },
      capabilities: {
        bind: (id: string, fn: (input: Record<string, unknown>, inv: { windowId: string }) => Promise<unknown>) => {
          handlers.set(id, fn)
        },
      },
    } as unknown as Context

    bindDevToolsCommands(ctx)
    return {
      invoke: (id: string, input: Record<string, unknown> = {}) => handlers.get(id)!(input, { windowId: 'win_1' }),
      emit: (name: string, ...args: unknown[]) => {
        for (const fn of events.get(name) ?? []) fn(...args)
      },
      state,
      wc1,
      wc2,
      tabsMap,
      setActive: (tid: string) => {
        activeTabId = tid
      },
      getAttachCount: () => attachCount,
      getDetachCount: () => detachCount,
      storedSettings,
      notices,
      sendInputEvents,
    }
  }

  it('停靠打开后即使 Electron isDevToolsOpened() 返回 false，再次 toggle 也能彻底关闭并销毁承载视图', async () => {
    const h = setupDevToolsHarness()
    const opened = (await h.invoke('devtools_toggle', {})) as { open: boolean; dock: string; tabId: string | null }
    expect(opened.open).toBe(true)
    expect(opened.dock).toBe('right')
    expect(opened.tabId).toBe('tab_1')
    expect(h.wc1.isDevToolsOpened()).toBe(false) // Electron 45 真实表现

    const closed = (await h.invoke('devtools_toggle', {})) as { open: boolean; tabId: string | null }
    expect(closed.open).toBe(false)
    expect(closed.tabId).toBeNull()
    expect(h.state.devTools.openTabId).toBeNull()
    expect(h.wc1.docked).toBe(false)
  })

  it('right ↔ bottom 原地重排零销毁零重开；right → detach 先销毁停靠视图再弹独立窗并设原生标题', async () => {
    const h = setupDevToolsHarness()
    await h.invoke('devtools_toggle', { action: 'open', dock: 'right' })
    const attachBefore = h.getAttachCount()
    const detachBefore = h.getDetachCount()
    const openBefore = h.wc1.openCalls

    const moved = (await h.invoke('devtools_toggle', { action: 'set-dock', dock: 'bottom' })) as {
      open: boolean
      dock: string
      sizePx: number
    }
    expect(moved.open).toBe(true)
    expect(moved.dock).toBe('bottom')
    expect(moved.sizePx).toBe(300)
    expect(h.getAttachCount()).toBe(attachBefore)
    expect(h.getDetachCount()).toBe(detachBefore)
    expect(h.wc1.openCalls).toBe(openBefore)
    expect(h.storedSettings.get('devtools.prefs')).toEqual({ dock: 'bottom', sizePx: 300 })

    const detached = (await h.invoke('devtools_toggle', { action: 'set-dock', dock: 'detach' })) as {
      open: boolean
      dock: string
    }
    expect(detached.open).toBe(true)
    expect(detached.dock).toBe('detach')
    expect(h.getDetachCount()).toBeGreaterThan(detachBefore)
    expect(h.wc1.docked).toBe(false)
    expect(h.wc1.isDevToolsOpened()).toBe(true)
    expect(h.wc1.devToolsTitle).toBe('[工作号] DevTools — 页面一')

    // 标题变化同步更新独立窗标题
    h.emit('ginko:tab/title-updated', 'ses_1', 'tab_1', 'https://a.test/2', '新标题')
    expect(h.wc1.devToolsTitle).toBe('[工作号] DevTools — 新标题')
  })

  it('跨标签切开停靠 DevTools 会先销毁旧标签视图再绑定新标签；关标签自动清理 openTabId', async () => {
    const h = setupDevToolsHarness()
    await h.invoke('devtools_toggle', { action: 'open', dock: 'right' })
    expect(h.state.devTools.openTabId).toBe('tab_1')

    h.setActive('tab_2')
    await h.invoke('devtools_toggle', { action: 'open' })
    expect(h.state.devTools.openTabId).toBe('tab_2')
    expect(h.wc1.docked).toBe(false)
    expect(h.wc2.docked).toBe(true)
    expect(h.getAttachCount()).toBe(2)

    h.tabsMap.delete('tab_2')
    h.emit('ginko:tab/changed', 'ses_1')
    expect(h.state.devTools.openTabId).toBeNull()
    expect(h.wc2.docked).toBe(false)
  })

  it('devtools_inspect 支持右键坐标定位与无坐标元素拾取，且拒绝受控/借出与跨身份标签', async () => {
    const h = setupDevToolsHarness()
    await h.invoke('devtools_inspect', { x: 120, y: 240 })
    expect(h.wc1.inspectCalls).toEqual([[120, 240]])

    // 已打开时再按 Cmd/Ctrl+Shift+C（无坐标）派发原生拾取器按键
    await h.invoke('devtools_inspect', {})
    expect(h.sendInputEvents.length).toBe(2)

    // 跨身份标签拒绝
    await expect(h.invoke('devtools_toggle', { tabId: 'tab_other' })).rejects.toMatchObject({ code: 'GRANT_DENIED' })

    // 借出标签拒绝并弹出提示
    h.tabsMap.get('tab_1')!.lend = { status: 'active', clientId: 'cli_1' }
    await expect(h.invoke('devtools_toggle', { tabId: 'tab_1' })).rejects.toMatchObject({ code: 'GRANT_DENIED' })
    expect(h.notices.some((n) => n.message.includes('收回控制权'))).toBe(true)
  })
})

describe('零 CDP 开发者观测 — 脱敏加固、跨站点隔离、未水合审计与内存清理', () => {
  it('redactNetworkUrl 覆盖 userinfo/hash、下划线与驼峰查询参、凭据值、路径令牌与非法 URL 兜底', () => {
    const out = redactNetworkUrl(
      'https://alice:secret123@api.example.com/v1/ginko_pat_pathleak999/orders?page=2&accessToken=camel_tok&clientSecret=camel_sec&sessionId=sid_99&q=ginko_pat_valleak88&api_key=xyz#id_token=frag',
    )
    expect(out).not.toContain('alice')
    expect(out).not.toContain('secret123')
    expect(out).not.toContain('pathleak999')
    expect(out).not.toContain('camel_tok')
    expect(out).not.toContain('camel_sec')
    expect(out).not.toContain('sid_99')
    expect(out).not.toContain('valleak88')
    expect(out).not.toContain('xyz')
    expect(out).not.toContain('id_token')
    expect(out).toContain('page=2')

    const fallback = redactNetworkUrl('not a valid url https://u:p@host/path?accessToken=leak999#hash')
    expect(fallback).not.toContain('u:p@')
    expect(fallback).not.toContain('leak999')
    expect(fallback).not.toContain('#hash')
  })

  it('redactConsoleText 覆盖 JSON 密码/驼峰令牌、Basic/Cookie/JWT 与嵌入 URL 凭据', () => {
    const jsonLog = redactConsoleText(
      JSON.stringify({ user: 'alice', password: 'superSecretPassword', accessToken: 'tok_camel_12345' }),
    )
    expect(jsonLog).toContain('alice')
    expect(jsonLog).not.toContain('superSecretPassword')
    expect(jsonLog).not.toContain('tok_camel_12345')

    const headerLog = redactConsoleText(
      'Headers: Basic dXNlcjpwYXNz; Cookie: sid=rawcookie123; JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig123456; https://bob:pw99@a.test/x?apiKey=k_secret',
    )
    expect(headerLog).not.toContain('dXNlcjpwYXNz')
    expect(headerLog).not.toContain('rawcookie123')
    expect(headerLog).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(headerLog).not.toContain('pw99')
    expect(headerLog).not.toContain('k_secret')
  })

  it('NetworkActivityTracker 与 ControlledTabGuard 严格按 origin 隔离并支持 clearTab 清理', () => {
    let now = 1_000
    const guard = new ControlledTabGuard({
      clock: { now: () => now },
      onDetach: () => {},
      onAudit: () => {},
      onFileChooser: () => {},
      onGatedRequest: async () => 'continue',
    })
    let onSend: ((d: Record<string, unknown>) => void) | null = null
    let onCompleted: ((d: Record<string, unknown>) => void) | null = null
    let onError: ((d: Record<string, unknown>) => void) | null = null
    guard.trackSession({
      webRequest: {
        onSendHeaders: (fn) => {
          onSend = fn as never
        },
        onCompleted: (fn) => {
          onCompleted = fn as never
        },
        onErrorOccurred: (fn) => {
          onError = fn as never
        },
      },
    })

    // 站点 A（银行页，未授权）产生控制台日志与请求
    onSend?.({ id: 1, webContentsId: 42, url: 'https://bank.example/home', method: 'GET', resourceType: 'mainFrame' })
    now = 1_050
    onCompleted?.({ id: 1, webContentsId: 42, statusCode: 200 })
    onSend?.({
      id: 2,
      webContentsId: 42,
      url: 'https://bank.example/api/balance?accessToken=secret_bank',
      method: 'GET',
      resourceType: 'xhr',
    })
    now = 1_200
    onCompleted?.({ id: 2, webContentsId: 42, statusCode: 500 })
    guard.recordConsoleMessage({
      webContentsId: 42,
      level: 3,
      message: 'bank balance error',
      line: 1,
      sourceId: 'https://bank.example/app.js',
      origin: 'https://bank.example',
    })

    // 同标签跳转到站点 B（文档页，已授权）
    guard.handleTabOriginChanged(42, 'https://docs.example')
    onSend?.({ id: 3, webContentsId: 42, url: 'https://docs.example/guide', method: 'GET', resourceType: 'mainFrame' })
    now = 2_000
    onCompleted?.({ id: 3, webContentsId: 42, statusCode: 200 })
    onSend?.({ id: 4, webContentsId: 42, url: 'https://docs.example/slow', method: 'POST', resourceType: 'xhr' })
    now = 3_500
    onError?.({ id: 4, webContentsId: 42, error: 'net::ERR_CONNECTION_REFUSED' })
    guard.recordConsoleMessage({
      webContentsId: 42,
      level: 3,
      message: 'docs load failed',
      line: 9,
      sourceId: 'https://docs.example/main.js',
      origin: 'https://docs.example',
    })

    const docsConsole = guard.listConsoleMessages(42, { expectedOrigin: 'https://docs.example' })
    expect(docsConsole.entries).toHaveLength(1)
    expect(docsConsole.entries[0]?.message).toBe('docs load failed')
    expect(docsConsole.totalBuffered).toBe(1)

    const docsNet = guard.networkTracker.listRecentRequests(42, {
      status: 'all',
      expectedOrigin: 'https://docs.example',
    })
    expect(docsNet.entries.every((e) => !e.url.includes('bank.example'))).toBe(true)
    expect(docsNet.entries).toHaveLength(2)

    const slowDocs = guard.networkTracker.listRecentRequests(42, {
      status: 'slow',
      slowThresholdMs: 1_000,
      expectedOrigin: 'https://docs.example',
    })
    expect(slowDocs.entries).toHaveLength(1)
    expect(slowDocs.entries[0]?.durationMs).toBe(1_500)

    // clearTab 彻底释放双缓冲
    guard.clearTab(42)
    expect(guard.listConsoleMessages(42).totalBuffered).toBe(0)
    expect(guard.networkTracker.listRecentRequests(42).totalBuffered).toBe(0)
    guard.dispose()
  })

  it('未水合人标签调用 page_console 与 page_network 仍触发只读审计（markReadIfPeeking）', async () => {
    const handlers = new Map<string, (input: Record<string, unknown>, inv: { clientId: string }) => Promise<unknown>>()
    const audits: Array<Record<string, unknown>> = []
    const markedRead: Array<[string, string]> = []
    const ctx = {
      core: {
        onAudit: (ev: Record<string, unknown>) => audits.push(ev),
      },
      windowManager: {
        broadcast: vi.fn(),
        broadcastAll: vi.fn(),
      },
      sessionHost: {
        tabs: {
          get: () => ({ tabId: 'tab_idle', sessionId: 'ses_1', owner: 'human', lend: undefined }),
          markReadBy: (tabId: string, clientId: string) => markedRead.push([tabId, clientId]),
        },
        findTab: () => ({
          sessionId: 'ses_1',
          windowId: 'win_1',
          entry: { tabId: 'tab_idle', url: 'https://idle.example/p' },
          runtime: {
            isTabHydrated: () => false,
          },
        }),
        noteAgentAction: vi.fn(),
      },
      capabilities: {
        bind: (id: string, fn: (input: Record<string, unknown>, inv: { clientId: string }) => Promise<unknown>) => {
          handlers.set(id, fn)
        },
      },
    } as unknown as Context

    bindPageRead(ctx)
    const cRes = (await handlers.get('page_console')!({ tabId: 'tab_idle' }, { clientId: 'cli_1' })) as {
      entries: unknown[]
      origin: string
    }
    const nRes = (await handlers.get('page_network')!({ tabId: 'tab_idle' }, { clientId: 'cli_1' })) as {
      entries: unknown[]
      origin: string
    }
    expect(cRes.entries).toEqual([])
    expect(cRes.origin).toBe('https://idle.example')
    expect(nRes.entries).toEqual([])
    expect(markedRead).toEqual([
      ['tab_idle', 'cli_1'],
      ['tab_idle', 'cli_1'],
    ])
    expect(audits.map((a) => a.type)).toEqual(['page_console_read', 'page_network_read'])
  })

  it('NetworkActivityTracker 淘汰 meta 与 evictIdleTabs 不泄漏 requestToTab', () => {
    let now = 1_000
    const tracker = new NetworkActivityTracker({ clock: { now: () => now }, staleRequestMs: 1_000 })
    let onSend: ((d: Record<string, unknown>) => void) | null = null
    tracker.attachSession({
      webRequest: {
        onSendHeaders: (fn) => {
          onSend = fn as never
        },
        onCompleted: () => {},
        onErrorOccurred: () => {},
      },
    })
    for (let i = 1; i <= 250; i += 1) {
      onSend?.({ id: i, webContentsId: 9, url: `https://a.test/img/${i}.png`, method: 'GET', resourceType: 'image' })
    }
    const mapSize = (tracker as unknown as { requestToTab: Map<number, number> }).requestToTab.size
    expect(mapSize).toBeLessThanOrEqual(200)
    tracker.clear()
  })
})
