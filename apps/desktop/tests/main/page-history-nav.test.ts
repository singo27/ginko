import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import { GinkoError, ManualClock, TabLeaseManager } from '@ginko/browser-core'
import type { CommandInput, CommandName } from '@ginko/desktop-contracts'
import { bindPageNavWait, HISTORY_NAV_WAIT_MS } from '../../src/main/plugins/tabs-navigation/page-nav-wait'

type CapabilityHandler<C extends CommandName> = (
  input: CommandInput<C>,
  invocation: { clientId: string; windowId: string; signal?: AbortSignal },
) => unknown

type MockHistoryWebContents = {
  id: number
  getURL: () => string
  getTitle: () => string
  isDestroyed: () => boolean
  setUrlAndTitle: (url: string, title: string) => void
  setDestroyed: (value: boolean) => void
  setHistoryFlags: (flags: { canGoBack?: boolean; canGoForward?: boolean }) => void
  navigationHistory: {
    canGoBack: () => boolean
    canGoForward: () => boolean
    goBack: ReturnType<typeof vi.fn>
    goForward: ReturnType<typeof vi.fn>
  }
  on: (event: string, listener: (...args: unknown[]) => void) => EventEmitter
  removeListener: (event: string, listener: (...args: unknown[]) => void) => EventEmitter
  emit: (event: string, ...args: unknown[]) => boolean
  listenerCount: (event: string) => number
}

function createHistoryNavHarness(options: {
  initialUrl: string
  initialTitle: string
  canGoBack?: boolean
  canGoForward?: boolean
  onGoBack?: (wc: MockHistoryWebContents) => void
  onGoForward?: (wc: MockHistoryWebContents) => void
}) {
  const clock = new ManualClock(1_000)
  const leases = new TabLeaseManager({
    clock,
    limits: { LEASE_TTL_MS: 30_000, LEASE_HEARTBEAT_MS: 10_000 },
  })
  const handlers = new Map<string, CapabilityHandler<CommandName>>()

  let currentUrl = options.initialUrl
  let currentTitle = options.initialTitle
  let canBack = options.canGoBack ?? true
  let canForward = options.canGoForward ?? true
  let destroyed = false

  const emitter = new EventEmitter()
  const webContents: MockHistoryWebContents = {
    id: 21,
    getURL: () => currentUrl,
    getTitle: () => currentTitle,
    isDestroyed: () => destroyed,
    setUrlAndTitle: (url: string, title: string) => {
      currentUrl = url
      currentTitle = title
    },
    setDestroyed: (value: boolean) => {
      destroyed = value
    },
    setHistoryFlags: (flags: { canGoBack?: boolean; canGoForward?: boolean }) => {
      if (flags.canGoBack !== undefined) canBack = flags.canGoBack
      if (flags.canGoForward !== undefined) canForward = flags.canGoForward
    },
    navigationHistory: {
      canGoBack: () => canBack,
      canGoForward: () => canForward,
      goBack: vi.fn(),
      goForward: vi.fn(),
    },
    on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener),
    removeListener: (event: string, listener: (...args: unknown[]) => void) => emitter.removeListener(event, listener),
    emit: (event: string, ...args: unknown[]) => emitter.emit(event, ...args),
    listenerCount: (event: string) => emitter.listenerCount(event),
  }

  const runtime = {
    ensureTabHydrated: vi.fn(() => true),
    ensureTabPainting: vi.fn(() => false),
    webContentsFor: () => webContents,
    goBackTab: vi.fn(() => {
      if (canBack) {
        webContents.navigationHistory.goBack()
        options.onGoBack?.(webContents)
      }
      return { url: webContents.getURL(), title: webContents.getTitle() }
    }),
    goForwardTab: vi.fn(() => {
      if (canForward) {
        webContents.navigationHistory.goForward()
        options.onGoForward?.(webContents)
      }
      return { url: webContents.getURL(), title: webContents.getTitle() }
    }),
  }

  const tab = {
    tabId: 'tab_spa',
    sessionId: 'ses_1',
    owner: { clientId: 'harness:1' },
    render: 'visible' as const,
  }

  const ctx = {
    capabilities: {
      bind: <C extends CommandName>(id: C, handler: CapabilityHandler<C>) => {
        handlers.set(id, handler as CapabilityHandler<CommandName>)
        return () => handlers.delete(id)
      },
    },
    windowManager: {
      broadcast: vi.fn(),
      broadcastAll: vi.fn(),
    },
    sessionHost: {
      leases,
      tabs: {
        get: (tabId: string) => {
          if (tabId !== tab.tabId) throw new GinkoError('NOT_FOUND', tabId)
          return tab
        },
      },
      requireFoundTab: (tabId: string) => {
        if (tabId !== tab.tabId) throw new GinkoError('NOT_FOUND', tabId)
        return { sessionId: tab.sessionId, windowId: 'win_1', runtime }
      },
    },
  } as unknown as Context

  bindPageNavWait(ctx)

  const call = <C extends CommandName>(id: C, input: CommandInput<C>, clientId = 'harness:1', signal?: AbortSignal) => {
    const handler = handlers.get(id)
    if (handler === undefined) throw new Error(`未绑定能力：${id}`)
    return handler(input as never, { clientId, windowId: 'win_1', ...(signal !== undefined ? { signal } : {}) })
  }

  return { call, webContents, runtime }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('page_back / page_forward 等待导航提交回归', () => {
  it('SPA Hash 路由后退/前进等待主框架 did-navigate-in-page，返回新 URL 与标题并清理监听', async () => {
    const h = createHistoryNavHarness({
      initialUrl: 'https://spa.example/#/home/analytics',
      initialTitle: 'Analytics',
      onGoBack: (wc) => {
        setTimeout(() => {
          // 子框架 in-page 导航应被忽略，主框架提交后才结束等待
          wc.emit('did-navigate-in-page', {}, 'https://spa.example/iframe#sub', false)
          wc.setUrlAndTitle('https://spa.example/#/home/product', 'Product')
          wc.emit('did-navigate-in-page', {}, 'https://spa.example/#/home/product', true)
        }, 5)
      },
      onGoForward: (wc) => {
        setTimeout(() => {
          wc.setUrlAndTitle('https://spa.example/#/home/analytics', 'Analytics')
          wc.emit('did-navigate-in-page', {}, 'https://spa.example/#/home/analytics', true)
        }, 5)
      },
    })

    const back = await h.call('page_back', { tabId: 'tab_spa' })
    expect(back).toEqual({ url: 'https://spa.example/#/home/product', title: 'Product' })
    expect(h.webContents.listenerCount('did-navigate')).toBe(0)
    expect(h.webContents.listenerCount('did-navigate-in-page')).toBe(0)
    expect(h.webContents.listenerCount('did-fail-load')).toBe(0)
    expect(h.webContents.listenerCount('destroyed')).toBe(0)

    const forward = await h.call('page_forward', { tabId: 'tab_spa' })
    expect(forward).toEqual({ url: 'https://spa.example/#/home/analytics', title: 'Analytics' })
    expect(h.webContents.listenerCount('did-navigate-in-page')).toBe(0)
  })

  it('整页历史跳转等待 did-navigate 后返回更新后的 URL 与标题', async () => {
    const h = createHistoryNavHarness({
      initialUrl: 'https://site.example/page-2',
      initialTitle: 'Page 2',
      onGoBack: (wc) => {
        setTimeout(() => {
          wc.setUrlAndTitle('https://site.example/page-1', 'Page 1')
          wc.emit('did-navigate', {}, 'https://site.example/page-1')
        }, 5)
      },
    })

    const back = await h.call('page_back', { tabId: 'tab_spa' })
    expect(back).toEqual({ url: 'https://site.example/page-1', title: 'Page 1' })
    expect(h.webContents.listenerCount('did-navigate')).toBe(0)
  })

  it('canGoBack/canGoForward 为 false 时不挂监听、不等待超时并立即返回', async () => {
    vi.useFakeTimers()
    const h = createHistoryNavHarness({
      initialUrl: 'https://spa.example/#/home/product',
      initialTitle: 'Product',
      canGoBack: false,
      canGoForward: false,
    })

    const back = await h.call('page_back', { tabId: 'tab_spa' })
    const forward = await h.call('page_forward', { tabId: 'tab_spa' })
    expect(back).toEqual({ url: 'https://spa.example/#/home/product', title: 'Product' })
    expect(forward).toEqual({ url: 'https://spa.example/#/home/product', title: 'Product' })
    expect(h.webContents.listenerCount('did-navigate')).toBe(0)
    expect(h.webContents.listenerCount('did-navigate-in-page')).toBe(0)
  })

  it('未收到导航事件时在有界超时后正常结束并清理全部监听', async () => {
    vi.useFakeTimers()
    const h = createHistoryNavHarness({
      initialUrl: 'https://spa.example/#/stuck',
      initialTitle: 'Stuck',
      canGoBack: true,
    })

    const pending = h.call('page_back', { tabId: 'tab_spa' })
    await vi.advanceTimersByTimeAsync(HISTORY_NAV_WAIT_MS)
    const result = await pending
    expect(result).toEqual({ url: 'https://spa.example/#/stuck', title: 'Stuck' })
    expect(h.webContents.listenerCount('did-navigate')).toBe(0)
    expect(h.webContents.listenerCount('did-navigate-in-page')).toBe(0)
    expect(h.webContents.listenerCount('did-fail-load')).toBe(0)
    expect(h.webContents.listenerCount('destroyed')).toBe(0)
  })
})
