/**
 * 标签页面生命周期事件回归测试：
 * 1. `ginko://` 内部链接仅放行可见人类内置页（外部页 / 后台页 / 客户端标签拦下并审计）；
 * 2. `render-process-gone` 忽略 `clean-exit`，连续崩溃抑制无限循环；
 * 3. `internalNavigationUrl` 按标签隔离，不互相覆盖。
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createDefaultSessionPolicy, MemoryBrowserStore } from '@ginko/browser-core'
import { wireTabPageEvents, type TabPageHost } from '../../src/main/session-runtime/tab-page-events'
import type { TabViewEntry } from '../../src/main/session-runtime/types'

vi.mock('electron', () => ({
  nativeImage: { createFromBuffer: vi.fn() },
  clipboard: { writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
}))

function createTabHostHarness(options: { startPort?: number } = {}) {
  const baseUrl = `http://127.0.0.1:${options.startPort ?? 49999}`
  const store = new MemoryBrowserStore()
  store.insertSession({
    id: 'ses_1',
    name: 'S1',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: 'session:ses_1',
    storagePath: '/tmp/ses_1',
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: 1,
    lastUsedAt: 1,
    pinned: false,
    position: 0,
  })
  const internalUrls = new Map<string, string>()
  const webContentsMap = new Map<
    string,
    EventEmitter & {
      loadURL: ReturnType<typeof vi.fn>
      isDestroyed: () => boolean
      navigationHistory: { canGoBack: () => boolean; canGoForward: () => boolean }
    }
  >()
  const audits: Array<{ type: string; [key: string]: unknown }> = []
  const internalLinks: string[] = []
  const tabUpdates: Array<{ tabId: string; patch: Record<string, unknown> }> = []

  const host: TabPageHost = {
    deps: {
      sessionId: 'ses_1',
      store,
      clock: { now: () => 1_000 },
      sessions: {
        touch: vi.fn(),
        setLastActiveTabUrl: vi.fn(),
      } as never,
      tabs: {
        updateTabState: vi.fn((tabId: string, patch: Record<string, unknown>) => tabUpdates.push({ tabId, patch })),
        get: vi.fn(() => ({ lend: undefined })),
      } as never,
      clipboard: { registerCopiedUrl: vi.fn() } as never,
      getElectronSession: () => ({}) as Electron.Session,
      onChanged: vi.fn(),
      openInOtherIdentity: vi.fn(),
      openUrlInNewTab: vi.fn(),
      isStartPageUrl: (url) => url.startsWith(`${baseUrl}/start`),
      isInternalPageUrl: (url) => url.startsWith(`${baseUrl}/`),
      crashPageUrl: ({ reason, url }) =>
        `${baseUrl}/crash?reason=${encodeURIComponent(reason)}&url=${encodeURIComponent(url)}`,
      errorPageUrl: ({ code, url }) => `${baseUrl}/error?code=${code}&url=${encodeURIComponent(url)}`,
      onInternalLink: (action) => internalLinks.push(action),
      onAudit: (event) => audits.push(event),
    },
    boundWindow: null,
    findState: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
    activeTabId: 'tab_1',
    webContentsOf: (entry) => webContentsMap.get(entry.tabId) as unknown as Electron.WebContents,
    persistOpenTabs: vi.fn(),
    updateWindowTitle: vi.fn(),
    applyZoom: vi.fn(),
    setZoom: vi.fn(() => 1),
    markNeedsHuman: vi.fn(),
    navigateActive: vi.fn(() => ({ kind: 'url', url: '' })),
    goBack: vi.fn(),
    goForward: vi.fn(),
    reload: vi.fn(),
    getInternalNavigationUrl: (tabId) => internalUrls.get(tabId) ?? null,
    setInternalNavigationUrl: (tabId, url) => {
      if (url === null) internalUrls.delete(tabId)
      else internalUrls.set(tabId, url)
    },
  }

  const attachTab = (overrides: Partial<TabViewEntry> = {}): TabViewEntry => {
    const tabId = overrides.tabId ?? 'tab_1'
    const wc = Object.assign(new EventEmitter(), {
      loadURL: vi.fn(async () => undefined),
      isDestroyed: () => false,
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    })
    webContentsMap.set(tabId, wc)
    const entry: TabViewEntry = {
      tabId,
      sessionId: 'ses_1',
      owner: 'human',
      render: 'visible',
      view: null,
      osrWindow: null,
      needsHuman: null,
      needsHumanAt: null,
      url: 'https://example.com/',
      title: 'Example',
      loading: false,
      crashed: false,
      audible: false,
      muted: false,
      pinned: false,
      zoomFactor: 1,
      faviconUrl: null,
      createdAt: 1,
      ...overrides,
    }
    wireTabPageEvents(host, entry, '默认身份')
    return entry
  }

  return { baseUrl, host, webContentsMap, audits, internalLinks, tabUpdates, internalUrls, attachTab }
}

describe('wireTabPageEvents 安全与崩溃循环守卫', () => {
  it('ginko:// 仅在可见人类内置页触发，外部页与受控/后台标签拦截并记审计', () => {
    const h = createTabHostHarness()
    const humanTab = h.attachTab({ tabId: 'tab_human', url: 'https://evil.example/' })
    const wcHuman = h.webContentsMap.get('tab_human')!

    const ev1 = { preventDefault: vi.fn() }
    wcHuman.emit('will-navigate', ev1, 'ginko://identities')
    expect(ev1.preventDefault).toHaveBeenCalledTimes(1)
    expect(h.internalLinks).toEqual([])
    expect(h.audits.some((item) => item.type === 'navigation_blocked' && item.tabId === 'tab_human')).toBe(true)

    // 切到内置起始页后允许跳转
    humanTab.url = `${h.baseUrl}/start?session=ses_1`
    const ev2 = { preventDefault: vi.fn() }
    wcHuman.emit('will-navigate', ev2, 'ginko://migration')
    expect(ev2.preventDefault).toHaveBeenCalledTimes(1)
    expect(h.internalLinks).toEqual(['migration'])

    // 客户端可见/后台标签即使位于内置页也禁止触发 ginko://
    h.attachTab({
      tabId: 'tab_client',
      owner: { clientId: 'harness:1' },
      render: 'background',
      url: `${h.baseUrl}/start?session=ses_1`,
    })
    const wcClient = h.webContentsMap.get('tab_client')!
    const ev3 = { preventDefault: vi.fn() }
    wcClient.emit('will-navigate', ev3, 'ginko://settings')
    expect(ev3.preventDefault).toHaveBeenCalledTimes(1)
    expect(h.internalLinks).toEqual(['migration'])
  })

  it('render-process-gone 忽略 clean-exit，并在连续崩溃时抑制无限重拉循环', () => {
    const h = createTabHostHarness()
    const entry = h.attachTab({ tabId: 'tab_crash', url: 'https://shop.example/' })
    const wc = h.webContentsMap.get('tab_crash')!

    // 1. clean-exit 不计崩溃、不跳崩溃页
    wc.emit('render-process-gone', {}, { reason: 'clean-exit' })
    expect(entry.crashed).toBe(false)
    expect(wc.loadURL).not.toHaveBeenCalled()

    // 2. 首次异常崩溃：切崩溃专页
    wc.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(entry.crashed).toBe(true)
    expect(wc.loadURL).toHaveBeenCalledTimes(1)
    expect(String(wc.loadURL.mock.calls[0]?.[0])).toContain('/crash?reason=crashed')

    // 3. 崩溃页自身在提交前再次 launch-failed：禁止再次 loadURL 陷入死循环
    wc.emit('render-process-gone', {}, { reason: 'launch-failed' })
    expect(wc.loadURL).toHaveBeenCalledTimes(1)
    expect(h.audits.some((item) => item.type === 'error_page_suppressed' && item.tabId === 'tab_crash')).toBe(true)

    // 4. 导航回正常页并提交后复位守卫，后续崩溃可再次恢复
    wc.emit('did-navigate', {}, 'https://shop.example/recovered')
    expect(entry.crashed).toBe(false)
    wc.emit('render-process-gone', {}, { reason: 'oom' })
    expect(wc.loadURL).toHaveBeenCalledTimes(2)
  })

  it('多标签并发失败时各自持有独立的 internalNavigationUrl，互不覆盖', () => {
    const h = createTabHostHarness()
    h.attachTab({ tabId: 'tab_a', url: 'https://a.example/' })
    h.attachTab({ tabId: 'tab_b', url: 'https://b.example/' })
    const wcA = h.webContentsMap.get('tab_a')!
    const wcB = h.webContentsMap.get('tab_b')!

    wcA.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://a.example/', true)
    wcB.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://b.example/', true)

    const urlA = h.internalUrls.get('tab_a')!
    const urlB = h.internalUrls.get('tab_b')!
    expect(urlA).toContain('https%3A%2F%2Fa.example%2F')
    expect(urlB).toContain('https%3A%2F%2Fb.example%2F')

    const navA = { preventDefault: vi.fn() }
    const navB = { preventDefault: vi.fn() }
    wcA.emit('will-navigate', navA, urlA)
    wcB.emit('will-navigate', navB, urlB)
    expect(navA.preventDefault).not.toHaveBeenCalled()
    expect(navB.preventDefault).not.toHaveBeenCalled()
  })
})
