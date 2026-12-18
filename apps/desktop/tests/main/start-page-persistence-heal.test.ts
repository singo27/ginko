/**
 * 随机端口内置页（`/start` / `/error` / `/crash` / `/proxy-blocked`）持久化防污染与跨重启自愈回归测试：
 * 1. `did-navigate` 命中起始页 / 错误页时，传给 `TabRegistry.updateTabState` 的 url 已归一，绝不把临时端口写进库；
 * 2. 激活或释放起始页标签时，不把随机端口 URL 写入 `sessions.last_active_tab_url`；
 * 3. 重启换新端口后，`sanitizeRestoredTabUrl` / `resolveHydrationTargetUrl` / `restoreSessionTabs`
 *    自动洗净历史遗留的旧端口 `/start?session=ses_...` 与嵌套错误页，且不误伤用户本地开发服务。
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  createDefaultSessionPolicy,
  MemoryBrowserStore,
  SessionRegistry,
  TabLeaseManager,
  TabRegistry,
} from '@ginko/browser-core'
import {
  persistedUrlForTab,
  sanitizeRestoredTabUrl,
  type InternalUrlPredicateDeps,
} from '../../src/main/session-runtime/internal-url'
import { resolveHydrationTargetUrl } from '../../src/main/session-runtime/tab-hydration'
import { wireTabPageEvents, type TabPageHost } from '../../src/main/session-runtime/tab-page-events'
import { activateTab, releaseFromWindow, type TabBindingHost } from '../../src/main/session-runtime/tab-window-binding'
import { restoreSessionTabs } from '../../src/main/bedrock/window-session-restore'
import type { SessionTabRuntimeDeps, TabViewEntry } from '../../src/main/session-runtime/types'

vi.mock('electron', () => ({
  nativeImage: { createFromBuffer: vi.fn() },
  clipboard: { writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
}))

function createPredicates(port: number): InternalUrlPredicateDeps {
  const baseUrl = `http://127.0.0.1:${port}`
  return {
    isStartPageUrl: (url) => url === `${baseUrl}/start` || url.startsWith(`${baseUrl}/start?`),
    isInternalPageUrl: (url) => url === baseUrl || url.startsWith(`${baseUrl}/`),
  }
}

describe('随机端口内置页持久化防污染与跨重启自愈', () => {
  it('persistedUrlForTab 与 sanitizeRestoredTabUrl 清洗当前及历史遗留随机端口内置页，且不误伤用户本地服务', () => {
    const currentPredicates = createPredicates(53120)

    // 当前进程起始页与历史旧端口起始页均归一为 about:blank
    expect(persistedUrlForTab(currentPredicates, 'http://127.0.0.1:53120/start?session=ses_abc')).toBe('about:blank')
    expect(
      sanitizeRestoredTabUrl('http://127.0.0.1:50845/start?session=ses_01m9j3ycwmr36j1c44g4kwtmqx', currentPredicates),
    ).toBe('about:blank')

    // 旧端口错误页 / 崩溃页恢复原始外链；若错误页包裹的仍是旧端口起始页，则递归清洗为 about:blank
    expect(
      sanitizeRestoredTabUrl(
        'http://127.0.0.1:50845/error?code=-102&description=ERR_CONNECTION_REFUSED&url=https%3A%2F%2Fexample.com%2Fshop',
        currentPredicates,
      ),
    ).toBe('https://example.com/shop')
    expect(
      sanitizeRestoredTabUrl(
        'http://127.0.0.1:53120/error?code=-102&description=ERR_CONNECTION_REFUSED&url=http%3A%2F%2F127.0.0.1%3A50845%2Fstart%3Fsession%3Dses_01m9j3ycwmr36j1c44g4kwtmqx',
        currentPredicates,
      ),
    ).toBe('about:blank')

    // 用户自己的本地开发服务不受任何影响
    expect(sanitizeRestoredTabUrl('http://127.0.0.1:3000/', currentPredicates)).toBe('http://127.0.0.1:3000/')
    expect(sanitizeRestoredTabUrl('http://127.0.0.1:5173/start', currentPredicates)).toBe('http://127.0.0.1:5173/start')
    expect(sanitizeRestoredTabUrl('http://127.0.0.1:8080/start?session=custom_demo', currentPredicates)).toBe(
      'http://127.0.0.1:8080/start?session=custom_demo',
    )
  })

  it('resolveHydrationTargetUrl 将旧随机端口起始页映射回当前进程的新起始页端口', () => {
    const deps = {
      ...createPredicates(53120),
      startPageUrl: (sessionId: string) => `http://127.0.0.1:53120/start?session=${sessionId}`,
    } as SessionTabRuntimeDeps

    expect(
      resolveHydrationTargetUrl(deps, 'ses_1', 'http://127.0.0.1:50845/start?session=ses_01m9j3ycwmr36j1c44g4kwtmqx'),
    ).toBe('http://127.0.0.1:53120/start?session=ses_1')
  })

  it('did-navigate 加载起始页后，TabRegistry.syncOpenRow 落盘仍为 about:blank 而非随机端口', () => {
    const store = new MemoryBrowserStore()
    const clock = { now: () => 1_000 }
    const sessions = new SessionRegistry({ store, clock, sessionDataDir: '/tmp/ginko-test-sessions' })
    const leases = new TabLeaseManager({ clock })
    const tabs = new TabRegistry({ store, clock, leases })
    const sessionId = 'ses_01m9j3ycwmr36j1c44g4kwtm01'
    store.insertSession({
      id: sessionId,
      name: '工作身份',
      color: 'crimson',
      platform: 'custom',
      proxy: { mode: 'system' },
      partitionKey: `session:${sessionId}`,
      storagePath: `/tmp/ginko-test-sessions/${sessionId}`,
      health: 'valid',
      identityFingerprint: 'custom',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1_000,
      lastUsedAt: 1_000,
      pinned: false,
      position: 0,
    })
    const session = sessions.get(sessionId)
    const tabRecord = tabs.openHumanTab(session.id, { url: 'about:blank' })

    const wc = Object.assign(new EventEmitter(), {
      loadURL: vi.fn(async () => undefined),
      isDestroyed: () => false,
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    })

    const predicates = createPredicates(50845)
    const stubView = {
      webContents: { setBackgroundThrottling: vi.fn(), setAudioMuted: vi.fn(), focus: vi.fn() },
    } as unknown as TabViewEntry['view']
    const entry: TabViewEntry = {
      tabId: tabRecord.tabId,
      sessionId: session.id,
      owner: 'human',
      render: 'visible',
      view: stubView,
      osrWindow: null,
      needsHuman: null,
      needsHumanAt: null,
      url: 'about:blank',
      title: '',
      loading: false,
      crashed: false,
      audible: false,
      muted: false,
      pinned: false,
      zoomFactor: 1,
      faviconUrl: null,
      createdAt: 1_000,
    }

    const host: TabPageHost = {
      deps: {
        sessionId: session.id,
        store,
        clock,
        sessions,
        tabs,
        clipboard: { registerCopiedUrl: vi.fn() } as never,
        getElectronSession: () => ({}) as Electron.Session,
        onChanged: vi.fn(),
        openInOtherIdentity: vi.fn(),
        openUrlInNewTab: vi.fn(),
        ...predicates,
      },
      boundWindow: null,
      findState: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
      activeTabId: tabRecord.tabId,
      webContentsOf: () => wc as unknown as Electron.WebContents,
      persistOpenTabs: vi.fn(),
      updateWindowTitle: vi.fn(),
      applyZoom: vi.fn(),
      setZoom: vi.fn(() => 1),
      markNeedsHuman: vi.fn(),
      navigateActive: vi.fn(() => ({ kind: 'url', url: '' })),
      goBack: vi.fn(),
      goForward: vi.fn(),
      reload: vi.fn(),
      getInternalNavigationUrl: () => null,
      setInternalNavigationUrl: vi.fn(),
    }

    wireTabPageEvents(host, entry, session.name)
    wc.emit('did-navigate', {}, `http://127.0.0.1:50845/start?session=${session.id}`)

    // 内存里保留真实起始页 URL 供内部链接与地址栏隐藏判断，但 TabRegistry 与持久化表里已归一成 about:blank
    expect(entry.url).toBe(`http://127.0.0.1:50845/start?session=${session.id}`)
    expect(tabs.get(tabRecord.tabId).url).toBe('about:blank')
    expect(store.listSessionTabsState(session.id, 'open')[0]?.url).toBe('about:blank')
  })

  it('activateTab 与 releaseFromWindow 在起始页上不覆写 sessions.last_active_tab_url', () => {
    const store = new MemoryBrowserStore()
    const clock = { now: () => 2_000 }
    const sessions = new SessionRegistry({ store, clock, sessionDataDir: '/tmp/ginko-test-sessions' })
    const leases = new TabLeaseManager({ clock })
    const tabs = new TabRegistry({ store, clock, leases })
    const sessionId = 'ses_01m9j3ycwmr36j1c44g4kwtm02'
    store.insertSession({
      id: sessionId,
      name: '店铺',
      color: 'azure',
      platform: 'custom',
      proxy: { mode: 'system' },
      partitionKey: `session:${sessionId}`,
      storagePath: `/tmp/ginko-test-sessions/${sessionId}`,
      health: 'valid',
      identityFingerprint: 'custom',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 2_000,
      lastUsedAt: 2_000,
      pinned: false,
      position: 0,
    })
    const session = sessions.get(sessionId)
    sessions.setLastActiveTabUrl(session.id, 'https://example.com/dashboard')
    const tabRecord = tabs.openHumanTab(session.id, { url: 'about:blank' })

    const stubView = {
      webContents: { setBackgroundThrottling: vi.fn(), setAudioMuted: vi.fn(), focus: vi.fn() },
    } as unknown as TabViewEntry['view']
    const entry: TabViewEntry = {
      tabId: tabRecord.tabId,
      sessionId: session.id,
      owner: 'human',
      render: 'visible',
      view: stubView,
      osrWindow: null,
      needsHuman: null,
      needsHumanAt: null,
      url: `http://127.0.0.1:50845/start?session=${session.id}`,
      title: '新标签页',
      loading: false,
      crashed: false,
      audible: false,
      muted: false,
      pinned: false,
      zoomFactor: 1,
      faviconUrl: null,
      createdAt: 2_000,
    }

    const host: TabBindingHost = {
      deps: {
        sessionId: session.id,
        store,
        clock,
        sessions,
        tabs,
        clipboard: { registerCopiedUrl: vi.fn() } as never,
        getElectronSession: () => ({}) as Electron.Session,
        onChanged: vi.fn(),
        openInOtherIdentity: vi.fn(),
        openUrlInNewTab: vi.fn(),
        ...createPredicates(50845),
      },
      boundWindow: null,
      activeTabId: tabRecord.tabId,
      mirrorTabId: null,
      mirrorLastFrameAt: new Map(),
      mirrorListeners: new Map(),
      getEntry: () => entry,
      peekEntry: () => entry,
      getActiveEntry: () => entry,
      webContentsOf: () => ({ setAudioMuted: vi.fn(), focus: vi.fn() }) as unknown as Electron.WebContents,
      listForSession: () => [entry],
      listClientTabs: () => [],
      applyZoom: vi.fn(),
      updateWindowTitle: vi.fn(),
      persistOpenTabs: vi.fn(),
      stopFind: vi.fn(),
    }

    activateTab(host, tabRecord.tabId)
    releaseFromWindow(host)

    expect(sessions.getLastActiveTabUrl(session.id)).toBe('https://example.com/dashboard')
  })

  it('restoreSessionTabs 自动自愈库内遗留的旧随机端口起始页与 last_active_tab_url', () => {
    const store = new MemoryBrowserStore()
    const clock = { now: () => 3_000 }
    const sessions = new SessionRegistry({ store, clock, sessionDataDir: '/tmp/ginko-test-sessions' })
    const leases = new TabLeaseManager({ clock })
    const tabs = new TabRegistry({ store, clock, leases })
    store.insertSession({
      id: 'ses_01m9j3ycwmr36j1c44g4kwtmqx',
      name: '默认身份',
      color: 'crimson',
      platform: 'custom',
      proxy: { mode: 'system' },
      partitionKey: 'session:ses_01m9j3ycwmr36j1c44g4kwtmqx',
      storagePath: '/tmp/ses_old',
      health: 'valid',
      identityFingerprint: 'custom',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
      pinned: false,
      position: 0,
    })
    const staleStartUrl = 'http://127.0.0.1:50845/start?session=ses_01m9j3ycwmr36j1c44g4kwtmqx'
    store.setSessionLastActiveTabUrl('ses_01m9j3ycwmr36j1c44g4kwtmqx', staleStartUrl)
    store.replaceSessionTabsState('ses_01m9j3ycwmr36j1c44g4kwtmqx', [
      {
        id: 'tab_stale_active',
        sessionId: 'ses_01m9j3ycwmr36j1c44g4kwtmqx',
        state: 'open',
        url: staleStartUrl,
        title: '新标签页',
        position: 0,
        pinned: false,
        muted: false,
        closedAt: null,
      },
      {
        id: 'tab_real',
        sessionId: 'ses_01m9j3ycwmr36j1c44g4kwtmqx',
        state: 'open',
        url: 'https://example.com/',
        title: 'Example',
        position: 1,
        pinned: false,
        muted: false,
        closedAt: null,
      },
    ])

    const openedUrls: string[] = []
    const deferredUrls: string[] = []
    const runtime = {
      listClientTabs: () => [],
      openTab: (_sessionId: string, url: string) => {
        openedUrls.push(url)
        return { tabId: `opened_${openedUrls.length}`, url, pinned: false, muted: false, title: '' } as TabViewEntry
      },
      openDeferredHumanTab: (_sessionId: string, input: { url: string }) => {
        deferredUrls.push(input.url)
        return { tabId: `deferred_${deferredUrls.length}`, url: input.url } as TabViewEntry
      },
      webContentsFor: () => ({ setAudioMuted: vi.fn() }),
      persistOpenTabs: vi.fn(),
    }
    const ctx = {
      core: { store },
      sessionHost: { sessions, tabs },
      get: () => createPredicates(53120),
    }

    restoreSessionTabs(
      { notices: { raise: vi.fn() } } as never,
      ctx as never,
      { host: { windowId: 'win_1' } } as never,
      runtime as never,
      'ses_01m9j3ycwmr36j1c44g4kwtmqx',
      staleStartUrl,
    )

    // 旧端口 last_active_tab_url 已被清零，恢复出的历史起始页被洗净成 about:blank（绝不再请求 50845）
    expect(store.getSessionLastActiveTabUrl('ses_01m9j3ycwmr36j1c44g4kwtmqx')).toBeNull()
    expect(deferredUrls).toEqual(['about:blank'])
    expect(openedUrls).toEqual(['https://example.com/'])
  })
})
