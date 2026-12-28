/**
 * 网页右键菜单与标签条右键菜单回归测试：
 * 1. 选中文本搜索改为同会话新标签打开（`tab_open`）；
 * 2. 合法 `http(s)` 图片补齐四项右键菜单（新标签打开、复制图片、复制图片地址记来源、另存为）；
 * 3. 未借出人类 ① 标签在网页右键与标签条右键提供「交给 Agent ▸」子菜单（含无客户端灰显提示）。
 */
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import { createDefaultSessionPolicy, MemoryBrowserStore } from '@ginko/browser-core'
import { wireTabPageEvents, type TabPageHost } from '../../src/main/session-runtime/tab-page-events'
import type { TabViewEntry } from '../../src/main/session-runtime/types'
import { bindTabCommands } from '../../src/main/plugins/tabs-navigation/tab-commands'

const capturedTemplates: Electron.MenuItemConstructorOptions[][] = []
const clipboardWriteText = vi.fn()

vi.mock('electron', () => ({
  nativeImage: { createFromBuffer: vi.fn() },
  clipboard: { writeText: (...args: unknown[]) => clipboardWriteText(...args) },
  Menu: {
    buildFromTemplate: vi.fn((template: Electron.MenuItemConstructorOptions[]) => {
      capturedTemplates.push(template)
      return { popup: vi.fn() }
    }),
  },
}))

function createMenuHarness(options: { lendStatus?: 'active' | 'requested' | undefined } = {}) {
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
  const invoked: Array<{ capabilityId: string; payload: unknown; windowId: string }> = []
  const copiedUrls: Array<{ url: string; fromSessionId: string }> = []
  const wc = Object.assign(new EventEmitter(), {
    loadURL: vi.fn(async () => undefined),
    isDestroyed: () => false,
    copyImageAt: vi.fn(),
    downloadURL: vi.fn(),
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
  })

  const host: TabPageHost = {
    deps: {
      sessionId: 'ses_1',
      store,
      clock: { now: () => 1_000 },
      sessions: { touch: vi.fn(), setLastActiveTabUrl: vi.fn() } as never,
      tabs: {
        updateTabState: vi.fn(),
        get: vi.fn(() => ({
          tabId: 'tab_1',
          sessionId: 'ses_1',
          owner: 'human',
          render: 'visible',
          lend: options.lendStatus !== undefined ? { status: options.lendStatus, clientId: 'harness:1' } : undefined,
        })),
      } as never,
      clipboard: {
        registerCopiedUrl: (item: { url: string; fromSessionId: string }) => copiedUrls.push(item),
      } as never,
      getElectronSession: () => ({}) as Electron.Session,
      onChanged: vi.fn(),
      openInOtherIdentity: vi.fn(),
      openUrlInNewTab: vi.fn(),
      invokeHumanCapability: (capabilityId, payload, windowId) => invoked.push({ capabilityId, payload, windowId }),
    },
    boundWindow: {
      windowId: 'win_1',
      attachPage: vi.fn(),
      detachPage: vi.fn(),
      setTitle: vi.fn(),
      popupWindow: () => ({}) as Electron.BrowserWindow,
    },
    findState: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
    activeTabId: 'tab_1',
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

  const entry: TabViewEntry = {
    tabId: 'tab_1',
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
  }
  wireTabPageEvents(host, entry, 'S1')
  return { store, wc, invoked, copiedUrls, entry }
}

beforeEach(() => {
  capturedTemplates.length = 0
  clipboardWriteText.mockClear()
})

describe('网页与标签条右键菜单（browser-shell §2.3 / tab-model §3.1）', () => {
  it('选中文本搜索调用 tab_open 在同会话新标签打开，不覆盖当前页', () => {
    const h = createMenuHarness()
    h.wc.emit('context-menu', {}, { selectionText: 'ginko browser', isEditable: false, linkURL: '', x: 10, y: 20 })
    const template = capturedTemplates.at(-1)!
    const searchItem = template.find((item) => item.label?.startsWith('搜索「'))
    expect(searchItem).toBeDefined()
    searchItem?.click?.({} as never, undefined, {} as never)

    expect(h.invoked).toHaveLength(1)
    expect(h.invoked[0]?.capabilityId).toBe('tab_open')
    expect(h.invoked[0]?.payload).toMatchObject({
      sessionId: 'ses_1',
      activate: true,
    })
    const searchPayload = h.invoked[0]?.payload as { url?: string } | undefined
    expect(String(searchPayload?.url ?? '')).toContain('ginko')
  })

  it('http(s) 图片补齐 4 项图片菜单并登记跨会话剪贴板来源，非 http(s) 图片不显示', () => {
    const h = createMenuHarness()
    h.wc.emit(
      'context-menu',
      {},
      {
        selectionText: '',
        isEditable: false,
        linkURL: '',
        mediaType: 'image',
        srcURL: 'https://cdn.example.com/pic.png',
        x: 42,
        y: 84,
      },
    )
    const template = capturedTemplates.at(-1)!
    const openImg = template.find((item) => item.label === '在新标签页中打开图片')
    const copyImg = template.find((item) => item.label === '复制图片')
    const copySrc = template.find((item) => item.label === '复制图片地址')
    const saveImg = template.find((item) => item.label === '图片另存为')
    expect(openImg).toBeDefined()
    expect(copyImg).toBeDefined()
    expect(copySrc).toBeDefined()
    expect(saveImg).toBeDefined()

    openImg?.click?.({} as never, undefined, {} as never)
    expect(h.invoked.at(-1)).toMatchObject({
      capabilityId: 'tab_open',
      payload: { sessionId: 'ses_1', url: 'https://cdn.example.com/pic.png', activate: true },
    })

    copyImg?.click?.({} as never, undefined, {} as never)
    expect(h.wc.copyImageAt).toHaveBeenCalledWith(42, 84)

    copySrc?.click?.({} as never, undefined, {} as never)
    expect(h.copiedUrls).toEqual([{ url: 'https://cdn.example.com/pic.png', fromSessionId: 'ses_1' }])
    expect(clipboardWriteText).toHaveBeenCalledWith('https://cdn.example.com/pic.png')

    saveImg?.click?.({} as never, undefined, {} as never)
    expect(h.wc.downloadURL).toHaveBeenCalledWith('https://cdn.example.com/pic.png')

    // data: URL 图片不显示图片菜单项
    h.wc.emit(
      'context-menu',
      {},
      {
        selectionText: '',
        isEditable: false,
        linkURL: '',
        mediaType: 'image',
        srcURL: 'data:image/png;base64,abc',
        x: 1,
        y: 2,
      },
    )
    const dataTemplate = capturedTemplates.at(-1)!
    expect(dataTemplate.find((item) => item.label === '复制图片')).toBeUndefined()
  })

  it('未借出 ① 标签网页右键展示「交给 Agent」子菜单（无客户端灰显、有客户端过滤已吊销并调用 tab_lend），借出态隐藏', () => {
    const h = createMenuHarness()
    // 1. 无客户端时灰显提示
    h.wc.emit('context-menu', {}, { selectionText: '', isEditable: false, linkURL: '', x: 0, y: 0 })
    const emptyLend = capturedTemplates.at(-1)!.find((item) => item.label === '交给 Agent')
    expect(emptyLend).toBeDefined()
    const emptySub = emptyLend?.submenu as Electron.MenuItemConstructorOptions[]
    expect(emptySub).toHaveLength(1)
    expect(emptySub[0]?.enabled).toBe(false)

    // 2. 插入 1 个活跃 + 1 个已吊销配对
    h.store.insertPairing({
      clientId: 'harness:active',
      displayName: 'Claude Code',
      harnessKind: 'claude-code',
      tokenSha256: 'hash1',
      createdAt: 1,
      lastSeenAt: null,
      revokedAt: null,
    })
    h.store.insertPairing({
      clientId: 'harness:revoked',
      displayName: 'Revoked Agent',
      harnessKind: 'generic',
      tokenSha256: 'hash2',
      createdAt: 2,
      lastSeenAt: null,
      revokedAt: 3,
    })
    h.wc.emit('context-menu', {}, { selectionText: '', isEditable: false, linkURL: '', x: 0, y: 0 })
    const lendMenu = capturedTemplates.at(-1)!.find((item) => item.label === '交给 Agent')
    const sub = lendMenu?.submenu as Electron.MenuItemConstructorOptions[]
    expect(sub.map((item) => item.label)).toEqual(['Claude Code'])
    sub[0]?.click?.({} as never, undefined, {} as never)
    expect(h.invoked.at(-1)).toEqual({
      capabilityId: 'tab_lend',
      payload: { tabId: 'tab_1', clientId: 'harness:active' },
      windowId: 'win_1',
    })

    // 3. 已借出标签不展示「交给 Agent」
    const lent = createMenuHarness({ lendStatus: 'active' })
    lent.wc.emit('context-menu', {}, { selectionText: '', isEditable: false, linkURL: '', x: 0, y: 0 })
    expect(capturedTemplates.at(-1)!.find((item) => item.label === '交给 Agent')).toBeUndefined()
  })

  it('标签条右键菜单 tab_showMenu 为未借出人类 ① 标签提供「交给 Agent」子菜单', async () => {
    const handlers = new Map<string, (input: unknown, inv: unknown) => Promise<unknown>>()
    const runHuman = vi.fn()
    const pairings = [
      { clientId: 'harness:1', displayName: 'Cursor', revokedAt: null },
      { clientId: 'harness:2', displayName: 'Revoked', revokedAt: 10 },
    ]
    const ctx = {
      capabilities: {
        bind: (id: string, fn: (input: unknown, inv: unknown) => Promise<unknown>) => handlers.set(id, fn),
      },
      shellUi: {
        handle: (id: string, fn: (input: unknown, inv: unknown) => Promise<unknown>) => handlers.set(id, fn),
      },
      core: {
        pairing: { list: () => pairings },
        runHuman,
      },
      windowManager: {
        requireWindow: () => ({ sessionId: 'ses_1', host: { window: {} } }),
      },
      sessionHost: {
        tabs: {
          get: () => ({ tabId: 'tab_1', sessionId: 'ses_1', owner: 'human', render: 'visible', lend: undefined }),
        },
        sessionRuntime: {
          ensure: () => ({
            getEntry: () => ({
              tabId: 'tab_1',
              sessionId: 'ses_1',
              owner: 'human',
              render: 'visible',
              pinned: false,
              muted: false,
              url: 'https://example.com/',
            }),
          }),
        },
      },
    } as unknown as Context

    bindTabCommands(ctx)
    const showMenu = handlers.get('tab_showMenu')!
    await showMenu({ tabId: 'tab_1' }, { clientId: 'human', windowId: 'win_1' })

    const template = capturedTemplates.at(-1)!
    const lendMenu = template.find((item) => item.label === '交给 Agent')
    expect(lendMenu).toBeDefined()
    const sub = lendMenu?.submenu as Electron.MenuItemConstructorOptions[]
    expect(sub.map((item) => item.label)).toEqual(['Cursor'])
    sub[0]?.click?.({} as never, undefined, {} as never)
    expect(runHuman).toHaveBeenCalledWith('tab_lend', { tabId: 'tab_1', clientId: 'harness:1' }, 'win_1')
  })
})
