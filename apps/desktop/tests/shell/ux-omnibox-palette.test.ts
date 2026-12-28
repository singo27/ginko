/**
 * 地址栏会话隔离自动补全（Omnibox）、Cmd/Ctrl+K 全局快速跳转面板、客户端更新检查与书签组件拆分单测。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { effectScope, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ADDRESS_BAR_PINS,
  DEFAULT_CLOSE_BEHAVIOR,
  DEFAULT_SEARCH_ENGINE_TEMPLATE,
  DEFAULT_SHELL_TRANSPARENCY,
  DEFAULT_THEME_PREFERENCE,
  type BookmarkSummary,
  type ChromeProjection,
  type HistorySummary,
  type InstalledPackageView,
  type OverlayProjection,
  type SessionSummary,
  type ShellBridge,
  type TabSummary,
} from '@ginko/desktop-contracts'
import { buildCommandPaletteItems } from '../../src/shell/command-palette'
import { useCommandPalette } from '../../src/shell/composables/useCommandPalette'
import { useNavigation } from '../../src/shell/composables/useNavigation'
import { useOmnibox } from '../../src/shell/composables/useOmnibox'
import { buildOmniboxSuggestions, classifyOmniboxPrimaryAction } from '../../src/shell/omnibox'
import { useShellStore } from '../../src/shell/store'

const invokeSpy = vi.fn()
let outboundListener: ((msg: unknown) => void) | null = null

const fakeBridge: ShellBridge = {
  viewKind: 'chrome',
  hello: () => {},
  invoke: invokeSpy as ShellBridge['invoke'],
  onOutbound: (fn) => {
    outboundListener = fn as (msg: unknown) => void
    return () => {
      outboundListener = null
    }
  },
}
;(globalThis as { ginko?: ShellBridge }).ginko = fakeBridge

const shellRoot = join(dirname(fileURLToPath(import.meta.url)), '../../src/shell')

function readShellFile(relPath: string): string {
  return readFileSync(join(shellRoot, relPath), 'utf8')
}

function makeSession(id: string, name: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    name,
    color: 'teal',
    platform: 'generic',
    proxyMode: 'direct',
    health: 'ok',
    pinned: false,
    position: 0,
    lastUsedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeTab(tabId: string, sessionId: string, url: string, title: string, active = false): TabSummary {
  return {
    tabId,
    sessionId,
    owner: 'human',
    render: 'visible',
    url,
    title,
    active,
    loading: false,
    crashed: false,
    audible: false,
    muted: false,
    pinned: false,
    zoomFactor: 1,
    canGoBack: false,
    canGoForward: false,
  }
}

function makeBookmark(
  bookmarkId: string,
  scope: 'global' | 'session',
  sessionId: string | undefined,
  url: string,
  title: string,
): BookmarkSummary {
  return {
    bookmarkId,
    scope,
    ...(sessionId !== undefined ? { sessionId } : {}),
    url,
    title,
    position: 0,
    createdAt: 1_700_000_000_000,
  }
}

function makeChromeProjection(
  activeSessionId: string,
  tabs: TabSummary[],
  sessions: SessionSummary[],
  revision = 1,
): ChromeProjection {
  return {
    viewKind: 'chrome',
    revision,
    app: {
      name: 'Ginko',
      version: '0.3.0',
      platform: 'linux',
      effectiveTheme: 'light',
      mcpSocketPath: '/tmp/ginko.sock',
      mcpBridgePath: '/tmp/bridge.mjs',
      lastRunClean: true,
      bookmarksRevision: 1,
      startedPackageIds: ['pkg.analytics'],
      installedPackages: [
        {
          id: 'pkg.analytics',
          name: '经营看板',
          version: '1.2.0',
          description: '本地多维分析工作台',
          started: true,
          hasUi: true,
          hasCompanion: false,
          capabilities: [],
        } as unknown as InstalledPackageView,
      ],
      preferences: {
        bookmarkBarVisible: false,
        defaultBookmarkScope: 'global',
        addressBarPins: { ...DEFAULT_ADDRESS_BAR_PINS },
        searchEngineTemplate: DEFAULT_SEARCH_ENGINE_TEMPLATE,
        homeUrl: '',
        themePreference: DEFAULT_THEME_PREFERENCE,
        shellTransparency: DEFAULT_SHELL_TRANSPARENCY,
        uiScale: 1,
        closeBehavior: DEFAULT_CLOSE_BEHAVIOR,
        hideClientUserAgent: false,
        spellcheck: false,
      },
    } as unknown as ChromeProjection['app'],
    sessions,
    windows: [{ windowId: 'win_1', sessionId: activeSessionId, focused: true }],
    window: {
      windowId: 'win_1',
      activeSessionId,
      activeTabId: tabs.find((t) => t.active)?.tabId ?? null,
      viewMode: { kind: 'browse' },
      tabs,
      agentTabs: [],
      mirroringTabId: null,
      surfaces: [],
      decisions: [],
      inboxCount: 0,
      find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
      devTools: { open: false, dock: 'right', sizePx: 420, appliedSizePx: 0, tabId: null },
    } as unknown as ChromeProjection['window'],
  }
}

function keyEvent(
  key: string,
  extra: Partial<{ shiftKey: boolean; isComposing: boolean; keyCode: number }> = {},
): KeyboardEvent & { prevented: boolean } {
  const state = { prevented: false }
  return {
    key,
    shiftKey: extra.shiftKey === true,
    isComposing: extra.isComposing === true,
    keyCode: extra.keyCode ?? 0,
    preventDefault() {
      state.prevented = true
    },
    get prevented() {
      return state.prevented
    },
  } as unknown as KeyboardEvent & { prevented: boolean }
}

describe('Omnibox 会话隔离自动补全', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    invokeSpy.mockReset()
    invokeSpy.mockResolvedValue({ ok: true, data: {} })
    const { addressValue } = useNavigation()
    addressValue.value = ''
  })

  afterAll(() => {
    delete (globalThis as { ginko?: ShellBridge }).ginko
    void outboundListener
  })

  it('classifyOmniboxPrimaryAction 区分完整网址、域名与搜索词，并阻断危险协议', () => {
    expect(classifyOmniboxPrimaryAction('   ', 'Bing')).toBeNull()
    expect(classifyOmniboxPrimaryAction('javascript:alert(1)', 'Bing')).toBeNull()
    expect(classifyOmniboxPrimaryAction('file:///etc/passwd', 'Bing')).toBeNull()
    expect(classifyOmniboxPrimaryAction('data:text/html,hi', 'Bing')).toBeNull()

    const fullUrl = classifyOmniboxPrimaryAction('https://docs.example.com/guide', 'Bing')
    expect(fullUrl).toMatchObject({ kind: 'action-url', url: 'https://docs.example.com/guide' })

    const domain = classifyOmniboxPrimaryAction('github.com/openai', 'Bing')
    expect(domain).toMatchObject({ kind: 'action-url', url: 'https://github.com/openai' })

    const local = classifyOmniboxPrimaryAction('localhost:5173/app', 'Bing')
    expect(local).toMatchObject({ kind: 'action-url', url: 'http://localhost:5173/app' })

    const search = classifyOmniboxPrimaryAction('multi identity browser', 'DuckDuckGo')
    expect(search).toMatchObject({
      kind: 'action-search',
      query: 'multi identity browser',
      subtitle: 'DuckDuckGo 搜索',
    })
  })

  it('buildOmniboxSuggestions 严格过滤非当前会话标签与书签，零跨身份数据泄漏', () => {
    const tabs: TabSummary[] = [
      makeTab('tab_active', 'ses_a', 'https://active.example.com', 'Active Docs', true),
      makeTab('tab_a_open', 'ses_a', 'https://console.example.com/alpha', 'Alpha Console', false),
      makeTab('tab_b_secret', 'ses_b', 'https://secret-b.example.com/alpha', 'Beta Secret Alpha', false),
    ]
    const bookmarks: BookmarkSummary[] = [
      makeBookmark('bm_global', 'global', undefined, 'https://global.example.com/alpha', 'Global Alpha'),
      makeBookmark('bm_b_secret', 'session', 'ses_b', 'https://bm-beta.example.com/alpha', 'Beta Bookmark Alpha'),
      makeBookmark('bm_a_valid', 'session', 'ses_a', 'https://bm-alpha.example.com/docs/', 'Alpha Bookmark'),
    ]
    const history: HistorySummary[] = [
      // 与书签同 URL（仅末尾斜杠差异）应被去重
      { id: 1, url: 'https://bm-alpha.example.com/docs', title: 'Alpha Bookmark Dup', visitCount: 3, visitedAt: 200 },
      {
        id: 2,
        url: 'https://hist-alpha.example.com/notes',
        title: 'Alpha History Notes',
        visitCount: 1,
        visitedAt: 300,
      },
    ]

    const result = buildOmniboxSuggestions({
      query: 'alpha',
      activeSessionId: 'ses_a',
      activeTabId: 'tab_active',
      searchEngineName: 'Bing',
      tabs,
      bookmarks,
      bookmarkFavicons: { 'https://bm-alpha.example.com': 'data:image/png;base64,AAA' },
      history,
    })

    expect(result.map((item) => item.id)).toEqual([
      'action-search:alpha',
      'tab:tab_a_open',
      'bookmark:bm_a_valid',
      'history:2',
    ])
    expect(JSON.stringify(result)).not.toContain('ses_b')
    expect(JSON.stringify(result)).not.toContain('secret-b')
    expect(JSON.stringify(result)).not.toContain('bm_global')
    expect(JSON.stringify(result)).not.toContain('tab_active')

    // 无激活会话时只返回基础输入动作
    const noSession = buildOmniboxSuggestions({
      query: 'alpha',
      activeSessionId: null,
      searchEngineName: 'Bing',
      tabs,
      bookmarks,
      history,
    })
    expect(noSession).toHaveLength(1)
    expect(noSession[0]?.kind).toBe('action-search')
  })

  it('useOmnibox 支持键盘上下选择/回车跳转/Esc 分级收起，并在切换身份时立即清空缓存与丢弃旧会话在途响应', async () => {
    const sessions = [makeSession('ses_a', '身份 A'), makeSession('ses_b', '身份 B')]
    const tabsA = [
      makeTab('tab_a1', 'ses_a', 'https://home.example.com', 'Home', true),
      makeTab('tab_a2', 'ses_a', 'https://work.example.com/project', 'Project Dashboard', false),
    ]
    const store = useShellStore()
    store.applyProjection(makeChromeProjection('ses_a', tabsA, sessions))

    let resolveStaleHistory: ((val: unknown) => void) | null = null
    invokeSpy.mockImplementation((channel: string, payload: Record<string, unknown>) => {
      if (channel === 'bookmark_list') {
        if (payload.sessionId === 'ses_a') {
          return Promise.resolve({
            ok: true,
            data: {
              bookmarks: [
                makeBookmark('bm_a1', 'session', 'ses_a', 'https://bookmarks.example.com/project', 'Project Spec'),
              ],
              folders: [],
              favicons: {},
            },
          })
        }
        return Promise.resolve({ ok: true, data: { bookmarks: [], folders: [], favicons: {} } })
      }
      if (channel === 'history_search') {
        if (payload.sessionId === 'ses_a' && payload.query === 'race') {
          return new Promise((resolve) => {
            resolveStaleHistory = resolve
          })
        }
        return Promise.resolve({
          ok: true,
          data: {
            entries: [
              {
                id: 9,
                url: 'https://history.example.com/project-log',
                title: 'Project Log',
                visitCount: 2,
                visitedAt: 500,
              },
            ],
          },
        })
      }
      return Promise.resolve({ ok: true, data: { kind: 'url', url: String(payload.input ?? '') } })
    })

    let resetCount = 0
    const scope = effectScope()
    const { addressValue } = useNavigation()
    const omnibox = scope.run(() => useOmnibox({ onResetAddress: () => (resetCount += 1) }))!

    addressValue.value = 'project'
    omnibox.handleInput(true)
    await vi.waitFor(() => {
      expect(omnibox.suggestions.value.map((s) => s.kind)).toEqual(['action-search', 'tab', 'bookmark', 'history'])
    })

    expect(omnibox.isOpen.value).toBe(true)

    // IME 组合输入期间按键不误触发
    const imeDown = keyEvent('ArrowDown', { isComposing: true })
    omnibox.handleKeydown(imeDown)
    expect(omnibox.activeIndex.value).toBe(0)

    // ArrowDown 选中 tab 建议并回车 -> 调用 tab_activate
    const down1 = keyEvent('ArrowDown')
    omnibox.handleKeydown(down1)
    expect(down1.prevented).toBe(true)
    expect(omnibox.activeIndex.value).toBe(1)

    const enterTab = keyEvent('Enter')
    omnibox.handleKeydown(enterTab)
    await vi.waitFor(() => {
      expect(invokeSpy).toHaveBeenCalledWith('tab_activate', { tabId: 'tab_a2', sessionId: 'ses_a' })
    })
    expect(omnibox.isOpen.value).toBe(false)

    // 重新展开，ArrowUp 环绕到最后一项 history 并回车 -> 调用 nav_go
    addressValue.value = 'project'
    omnibox.handleInput(true)
    await vi.waitFor(() => {
      expect(omnibox.suggestions.value).toHaveLength(4)
    })
    omnibox.handleKeydown(keyEvent('ArrowUp'))
    expect(omnibox.activeIndex.value).toBe(omnibox.suggestions.value.length - 1)
    omnibox.handleKeydown(keyEvent('Enter'))
    await vi.waitFor(() => {
      expect(invokeSpy).toHaveBeenCalledWith('nav_go', { input: 'https://history.example.com/project-log' })
    })

    // Esc 第一次只收起下拉不重置地址，第二次才触发 onResetAddress
    addressValue.value = 'project'
    omnibox.handleInput(true)
    omnibox.handleKeydown(keyEvent('Escape'))
    expect(omnibox.isOpen.value).toBe(false)
    expect(resetCount).toBe(0)
    omnibox.handleKeydown(keyEvent('Escape'))
    expect(resetCount).toBe(1)

    // 跨会话竞态保护：ses_a 发出慢请求后立即切到 ses_b，迟到响应绝不污染 ses_b
    addressValue.value = 'race'
    omnibox.handleInput(true)
    expect(resolveStaleHistory).not.toBeNull()

    store.applyProjection(
      makeChromeProjection('ses_b', [makeTab('tab_b1', 'ses_b', 'https://b.example.com', 'B', true)], sessions, 2),
    )
    await nextTick()
    expect(omnibox.isOpen.value).toBe(false)

    addressValue.value = 'race'
    omnibox.isOpen.value = true
    resolveStaleHistory!({
      ok: true,
      data: {
        entries: [{ id: 99, url: 'https://leaked-a.example.com/race', title: 'Leaked A', visitCount: 1, visitedAt: 9 }],
      },
    })
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()

    expect(JSON.stringify(omnibox.suggestions.value)).not.toContain('leaked-a.example.com')
    scope.stop()
  })
})

describe('Cmd/Ctrl + K 全局快速跳转面板与诊断检查更新', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    invokeSpy.mockReset()
    invokeSpy.mockResolvedValue({ ok: true, data: {} })
  })

  it('buildCommandPaletteItems 聚合身份、当前会话标签、已启动插件工作台与设置分栏（零跨身份标签泄漏）', () => {
    const sessions = [makeSession('ses_a', '主力工作'), makeSession('ses_b', '测试隔离')]
    const tabs = [
      makeTab('tab_a1', 'ses_a', 'https://docs.example.com', '架构文档', true),
      makeTab('tab_b1', 'ses_b', 'https://private-b.example.com', '隔离隐私页', false),
    ]
    const allItems = buildCommandPaletteItems({
      query: '',
      activeSessionId: 'ses_a',
      activeRightView: 'session',
      sessions,
      tabs,
      startedPackageIds: ['pkg.analytics'],
      installedPackages: [
        {
          id: 'pkg.analytics',
          name: '经营看板',
          version: '1.0.0',
          description: '本地分析插件',
          started: true,
          hasUi: true,
          hasCompanion: false,
          capabilities: [],
        } as unknown as InstalledPackageView,
      ],
    })

    expect(allItems.filter((i) => i.group === 'identity').map((i) => i.title)).toEqual(['主力工作', '测试隔离'])
    expect(allItems.filter((i) => i.group === 'tab').map((i) => i.title)).toEqual(['架构文档'])
    expect(JSON.stringify(allItems)).not.toContain('private-b.example.com')
    expect(allItems.filter((i) => i.group === 'workbench').map((i) => i.title)).toEqual(['经营看板 工作台'])
    expect(allItems.some((i) => i.group === 'settings' && i.section === 'diagnostics')).toBe(true)

    // 关键词检索：拼写检查命中外观分栏，检查更新命中诊断分栏
    const spellItems = buildCommandPaletteItems({
      query: '拼写检查',
      activeSessionId: 'ses_a',
      sessions,
      tabs,
      startedPackageIds: [],
    })
    expect(spellItems[0]).toMatchObject({ group: 'settings', section: 'appearance' })

    const updateItems = buildCommandPaletteItems({
      query: '检查更新',
      activeSessionId: 'ses_a',
      sessions,
      tabs,
      startedPackageIds: [],
    })
    expect(updateItems[0]).toMatchObject({ group: 'settings', section: 'diagnostics' })
  })

  it('useCommandPalette 与 store.toggleCommandPalette 支持 Mod+K 开关与四类目标一键跳转', async () => {
    const sessions = [makeSession('ses_a', '身份 A'), makeSession('ses_b', '身份 B')]
    const tabs = [makeTab('tab_a2', 'ses_a', 'https://report.example.com', '周报页', false)]
    const store = useShellStore()

    // 验证 OverlayProjection 也能完整水合 tabs / startedPackageIds / installedPackages
    const overlayProj: OverlayProjection = {
      viewKind: 'overlay',
      revision: 2,
      effectiveTheme: 'dark',
      windowId: 'win_1',
      activeSessionId: 'ses_a',
      uiScale: 1,
      overlayRect: { x: 0, y: 0, width: 1280, height: 800 },
      catcher: null,
      surfaces: [
        {
          surfaceId: 'modal:identity-switcher',
          band: 'modal',
          rect: { x: 360, y: 80, width: 560, height: 460 },
          dismissal: { esc: true, outside: 'close', routeChange: true, sessionSwitch: false },
          content: { key: 'identity-switcher' },
        },
      ],
      decisions: [],
      focusOwner: { surface: 'modal:identity-switcher' },
      sessions,
      activeTab: null,
      tabs,
      startedPackageIds: ['pkg.analytics'],
      installedPackages: [
        {
          id: 'pkg.analytics',
          name: '经营看板',
          version: '1.0.0',
          description: '本地分析工作台',
          started: true,
          hasUi: true,
          hasCompanion: false,
          capabilities: [],
        } as unknown as InstalledPackageView,
      ],
      platform: 'linux',
      mcpSocketPath: '/tmp/ginko.sock',
      mcpBridgePath: '/tmp/bridge.mjs',
      bookmarksRevision: 1,
      inboxCount: 0,
      agentTabs: [],
      mirroringTabId: null,
      find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
    }
    store.applyProjection(overlayProj)

    // 已打开时 toggleCommandPalette 发送 ui_closeSurface
    await store.toggleCommandPalette()
    expect(invokeSpy).toHaveBeenCalledWith('ui_closeSurface', { surfaceId: 'modal:identity-switcher' })

    const scope = effectScope()
    const palette = scope.run(() => useCommandPalette())!

    // 1. 跳转身份（普通回车 -> session_switch；Shift+Enter -> app_newWindow）
    const identityTarget = palette.items.value.find((i) => i.group === 'identity' && i.sessionId === 'ses_b')!
    await palette.executeItem(identityTarget)
    expect(invokeSpy).toHaveBeenCalledWith('session_switch', { sessionId: 'ses_b' })

    await palette.executeItem(identityTarget, { newWindow: true })
    expect(invokeSpy).toHaveBeenCalledWith('app_newWindow', { sessionId: 'ses_b' })

    // 2. 跳转当前身份标签 -> ui_setViewMode(browse) + tab_activate
    const tabTarget = palette.items.value.find((i) => i.group === 'tab' && i.tabId === 'tab_a2')!
    await palette.executeItem(tabTarget)
    expect(invokeSpy).toHaveBeenCalledWith('tab_activate', { tabId: 'tab_a2', sessionId: 'ses_a' })

    // 3. 跳转已启动插件工作台 -> ui_setViewMode(workspace)
    const wbTarget = palette.items.value.find((i) => i.group === 'workbench' && i.packageId === 'pkg.analytics')!
    await palette.executeItem(wbTarget)
    expect(invokeSpy).toHaveBeenCalledWith('ui_setViewMode', {
      mode: { kind: 'workspace', packageId: 'pkg.analytics', panel: 'overview' },
    })

    // 4. 跳转设置分栏 -> ui_setViewMode(settings)
    const settingsTarget = palette.items.value.find((i) => i.group === 'settings' && i.section === 'diagnostics')!
    await palette.executeItem(settingsTarget)
    expect(invokeSpy).toHaveBeenCalledWith('ui_setViewMode', {
      mode: { kind: 'settings', section: 'diagnostics' },
    })

    // 5. 键盘上下导航与 Esc 关闭
    invokeSpy.mockClear()
    palette.handleKeydown(keyEvent('ArrowDown'))
    expect(palette.highlight.value).toBe(1)
    palette.handleKeydown(keyEvent('Escape'))
    expect(invokeSpy).toHaveBeenCalledWith('ui_closeSurface', { surfaceId: 'modal:identity-switcher' })

    scope.stop()
  })

  it('壳层模板接线：Mod+K、app_checkUpdate、拼写检查开关与书签子组件行数预算全部合规', () => {
    const appVue = readShellFile('App.vue')
    const diagnosticsVue = readShellFile('components/settings/sections/DiagnosticsSection.vue')
    const appearanceVue = readShellFile('components/settings/sections/AppearanceSection.vue')
    const addressBarVue = readShellFile('components/browser/AddressBar.vue')
    const omniboxDialogVue = readShellFile('components/dialogs/OmniboxDropdownDialog.vue')
    const overlayRegistry = readShellFile('overlay-registry.ts')
    const commandPaletteVue = readShellFile('components/dialogs/CommandPalette.vue')

    expect(appVue).toContain('void store.toggleCommandPalette()')
    expect(diagnosticsVue).toContain('data-testid="diagnostic-check-update"')
    expect(diagnosticsVue).toContain("'app_checkUpdate'")
    expect(appearanceVue).toContain('data-testid="toggle-spellcheck"')
    // 地址栏自动补全走轻量 shell-ipc（omnibox_sync），挂在 Layer 4 `omnibox` 浮层防止被原生 pageView 遮挡
    expect(addressBarVue).not.toContain('data-testid="omnibox-dropdown"')
    expect(addressBarVue).toContain("'omnibox_sync'")
    expect(addressBarVue).toContain("'omnibox_close'")
    expect(omniboxDialogVue).toContain('data-testid="omnibox-dropdown"')
    expect(overlayRegistry).toContain('omnibox: OmniboxDropdownDialog')
    expect(commandPaletteVue).toContain('data-testid="identity-switcher-modal"')

    const bookmarkFiles = [
      'components/bookmarks/BookmarksWorkspace.vue',
      'components/bookmarks/BookmarksToolbar.vue',
      'components/bookmarks/BookmarksCreateBar.vue',
      'components/bookmarks/BookmarksOutlineSection.vue',
      'components/bookmarks/BookmarksRowItem.vue',
      'components/bookmarks/useBookmarksWorkspace.ts',
      'components/bookmarks/useBookmarksDragDrop.ts',
      'components/bookmarks/bookmarks-outline.ts',
    ]
    for (const rel of bookmarkFiles) {
      const lines = readShellFile(rel).split('\n').length
      expect(lines, `${rel} should stay under 450 lines`).toBeLessThan(450)
    }
  })
})
