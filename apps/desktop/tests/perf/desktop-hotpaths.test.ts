/**
 * `@ginko/desktop` 热路径索引、布隆过滤、环形缓冲、O(1) 标签路由与 Pinia 直通投影回归单测。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ClipboardOriginRegistry,
  MemoryBrowserStore,
  SessionRegistry,
  TabLeaseManager,
  TabRegistry,
  createDefaultSessionPolicy,
  partitionKeyForSession,
} from '@ginko/browser-core'
import type {
  BookmarkNodeView,
  BookmarkSummary,
  ChromeProjection,
  DownloadSummary,
  HistorySummary,
  OverlayProjection,
  SessionSummary,
  TabSummary,
} from '@ginko/desktop-contracts'
import { readGitRefsStamp } from '../../scripts/resolve-app-version.mjs'
import { EventHub } from '../../src/main/event/hub'
import { SessionRuntimeManager } from '../../src/main/session-runtime/session-runtime-manager'
import { persistOpenTabs } from '../../src/main/session-runtime/tab-features'
import type { TabViewEntry } from '../../src/main/session-runtime/types'
import {
  buildOutlineRows,
  computeChildCountMap,
  filterBookmarkSearchResults,
  folderKey,
} from '../../src/shell/components/bookmarks/bookmarks-outline'
import { downloadHostLabel, filterDownloads } from '../../src/shell/downloads-view'
import { flattenHistoryRows, groupHistoryByDay } from '../../src/shell/history-view'
import { buildOmniboxSuggestions } from '../../src/shell/omnibox'
import { useShellStore } from '../../src/shell/store'
import { computeVirtualWindow, type VirtualItem } from '../../src/shell/virtual-list'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Git 版本指纹免子进程校验（readGitRefsStamp）', () => {
  it('非 Git 目录返回 null，Git 提交或打标签后指纹确定性变化', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'ginko-stamp-empty-'))
    tempDirs.push(emptyDir)
    expect(readGitRefsStamp(emptyDir)).toBeNull()

    const repoDir = mkdtempSync(join(tmpdir(), 'ginko-stamp-git-'))
    tempDirs.push(repoDir)
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
    writeFileSync(join(repoDir, 'readme.txt'), 'v1', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'c1'], { cwd: repoDir, stdio: 'ignore' })

    const stamp1 = readGitRefsStamp(repoDir)
    expect(stamp1).not.toBe('')
    expect(readGitRefsStamp(repoDir)).toBe(stamp1)

    execFileSync('git', ['tag', 'v0.1.0'], { cwd: repoDir, stdio: 'ignore' })
    const stamp2 = readGitRefsStamp(repoDir)
    expect(stamp2).not.toBe(stamp1)
  })
})

describe('壳层搜索索引与 128-bit Bigram 布隆过滤器（Omnibox / 书签 / 下载）', () => {
  it('Omnibox 预索引在单字符、多字符、中文关键词、会话隔离与原地 push 下保持精确匹配', () => {
    const bookmarks: BookmarkSummary[] = Array.from({ length: 48 }, (_, i) => ({
      bookmarkId: `bm_${i}`,
      scope: 'session',
      sessionId: i % 5 === 0 ? 'ses_other' : 'ses_active',
      folder: 'Docs',
      title: i === 42 ? '架构设计规范 Unicode 指南' : `Reference Item ${i}`,
      url: `https://www.docs-${i}.example.org/guide/section-${i}`,
      position: i,
      createdAt: 1_700_000_000_000 + i,
    }))
    const history: HistorySummary[] = Array.from({ length: 48 }, (_, i) => ({
      id: i + 1,
      title: i === 17 ? '性能优化白皮书' : `History Entry ${i}`,
      url: `https://archive.example.org/post/${i}`,
      visitedAt: 1_700_000_000_000 + i * 1_000,
    }))

    // 单字符（64-bit char mask 路径）与中文多字符（128-bit bigram 路径）
    const singleChar = buildOmniboxSuggestions({
      query: 'z',
      activeSessionId: 'ses_active',
      searchEngineName: 'Google',
      tabs: [],
      bookmarks,
      history,
    })
    expect(singleChar).toHaveLength(1)
    expect(singleChar[0]?.kind).toBe('action-search')

    const cjkHit = buildOmniboxSuggestions({
      query: '架构设计',
      activeSessionId: 'ses_active',
      searchEngineName: 'Google',
      tabs: [],
      bookmarks,
      history,
    })
    expect(cjkHit.map((item) => item.id)).toContain('bookmark:bm_42')

    // 跨会话条目 bm_0（ses_other）严禁泄漏
    const leaked = buildOmniboxSuggestions({
      query: 'docs-0.example.org',
      activeSessionId: 'ses_active',
      searchEngineName: 'Google',
      tabs: [],
      bookmarks,
      history,
    })
    expect(leaked.some((item) => item.id === 'bookmark:bm_0')).toBe(false)

    // 原地 push 新书签后 WeakMap 校验 length/last 自动失效重算
    bookmarks.push({
      bookmarkId: 'bm_pushed',
      scope: 'session',
      sessionId: 'ses_active',
      folder: 'Docs',
      title: '热更新追加条目',
      url: 'https://fresh-pushed.example.org/welcome',
      position: 99,
      createdAt: 1_700_000_999_000,
    })
    const afterPush = buildOmniboxSuggestions({
      query: 'fresh-pushed',
      activeSessionId: 'ses_active',
      searchEngineName: 'Google',
      tabs: [],
      bookmarks,
      history,
    })
    expect(afterPush.map((item) => item.id)).toContain('bookmark:bm_pushed')
  })

  it('书签大纲预索引支持排序搜索、200 条上限截断、子节点计数与展开树行投影', () => {
    const nodes: BookmarkNodeView[] = [
      {
        bookmarkId: 'f_root',
        scope: 'global',
        sessionId: null,
        parentId: '',
        root: 'toolbar',
        kind: 'folder',
        title: '核心目录',
        url: null,
        position: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    for (let i = 0; i < 240; i += 1) {
      nodes.push({
        bookmarkId: `n_${i}`,
        scope: 'global',
        sessionId: null,
        parentId: 'f_root',
        root: 'toolbar',
        kind: 'url',
        title: `匹配书签 ${String(i).padStart(3, '0')}`,
        url: `https://example.org/item/${i}`,
        position: 240 - i,
        createdAt: i,
        updatedAt: i,
      })
    }

    const hits = filterBookmarkSearchResults(nodes, '匹配书签')
    expect(hits).toHaveLength(200)
    expect(hits[0]?.title).toBe('匹配书签 000')

    const counts = computeChildCountMap(nodes)
    expect(counts.get('f_root')).toBe(240)

    const rowsCollapsed = buildOutlineRows(nodes, 'toolbar', new Set())
    expect(rowsCollapsed).toHaveLength(1)
    const rowsExpanded = buildOutlineRows(nodes, 'toolbar', new Set([folderKey('f_root')]))
    expect(rowsExpanded).toHaveLength(241)
    // 子节点按 position 升序排列（n_239 的 position 为 1）
    expect(rowsExpanded[1]?.kind === 'node' ? rowsExpanded[1].node.bookmarkId : '').toBe('n_239')
  })

  it('下载列表快速主机提取与布隆过滤搜索覆盖默认端口、自定义端口、IDN 与空关键词', () => {
    expect(downloadHostLabel('https://CDN.Example.org:443/a.zip')).toBe('cdn.example.org')
    expect(downloadHostLabel('http://cdn.example.org:80/a.zip')).toBe('cdn.example.org')
    expect(downloadHostLabel('https://cdn.example.org:8443/a.zip')).toBe('cdn.example.org:8443')
    expect(downloadHostLabel('https://例え.テスト/file.bin')).toBe(new URL('https://例え.テスト/file.bin').host)
    expect(downloadHostLabel('not a valid url')).toBe('')

    const downloads: DownloadSummary[] = Array.from({ length: 40 }, (_, i) => ({
      id: `dl_${i}`,
      sessionId: 'ses_1',
      fileName: i === 33 ? '季度财务报表-2026.xlsx' : `archive-${i}.tar.gz`,
      url: i === 33 ? 'https://例え.テスト/reports/q4.xlsx' : `https://mirror-${i}.example.org/pkg.tar.gz`,
      state: 'completed',
      receivedBytes: 1024,
      totalBytes: 1024,
      savePath: `/tmp/dl_${i}`,
      startedAt: 1_000 + i,
    }))

    expect(filterDownloads(downloads, '   ')).toBe(downloads)
    expect(filterDownloads(downloads, '财务报表').map((d) => d.id)).toEqual(['dl_33'])
    // Punycode host（不在原始 Unicode URL 子串内）仍可通过 extraHosts 命中
    const punyHost = new URL('https://例え.テスト/reports/q4.xlsx').host
    expect(filterDownloads(downloads, punyHost).map((d) => d.id)).toEqual(['dl_33'])
  })
})

describe('历史跨日分桶缓存与前缀和二分虚拟列表（history-view / virtual-list）', () => {
  it('groupHistoryByDay 在跨多日非单调时间戳下与逐条本地日期格式化一致，virtual-list 二分定位精确', () => {
    const base = new Date(2026, 5, 15, 23, 50, 0).getTime()
    const entries: HistorySummary[] = []
    for (let i = 0; i < 60; i += 1) {
      // 跨越午夜前后数天
      const offsetMs = (30 - i) * 3_600_000
      entries.push({
        id: i + 1,
        url: `https://example.org/h/${i}`,
        title: `Entry ${i}`,
        visitedAt: base + offsetMs,
      })
    }
    const groups = groupHistoryByDay(entries)
    expect(groups.length).toBeGreaterThanOrEqual(3)
    const totalGrouped = groups.reduce((acc, g) => acc + g.entries.length, 0)
    expect(totalGrouped).toBe(entries.length)

    const flat = flattenHistoryRows(groups, new Set([groups[1]!.key]), false)
    const vItems: VirtualItem<number>[] = flat.map((r, idx) => ({
      key: r.kind === 'day' ? `d:${r.key}` : `e:${r.entry.id}`,
      height: r.height,
      data: idx,
    }))

    for (const scrollTop of [0, 45, 280, 900, 99_999]) {
      const win = computeVirtualWindow(vItems, scrollTop, 180, 2)
      const expectedTotal = vItems.reduce((sum, it) => sum + it.height, 0)
      expect(win.totalHeight).toBe(expectedTotal)
      expect(win.visibleItems.length).toBe(win.endIndex - win.startIndex)
      if (win.visibleItems.length > 0) {
        expect(win.offsetY).toBe(win.visibleItems[0]!.top)
      }
    }
  })
})

describe('EventHub 环形缓冲、二分游标读取、分槽合并与池化 CSPRNG ULID', () => {
  it('跨 8KB 随机池边界生成合法 evt_ ULID，环满淘汰后精确返回 events 或 reset，且 signal 不覆盖 invalidate', () => {
    let now = 1_700_000_000_000
    const hub = new EventHub({
      clock: { now: () => (now += 1) },
      capacity: 16,
      signalQueueLimit: 8,
      coalesceFlushMs: 16,
    })

    // 连续产出 900 条事件（900 * 10 = 9000 bytes > 8192 bytes，覆盖 CSPRNG 池自动重填）
    const seenIds = new Set<string>()
    for (let i = 0; i < 900; i += 1) {
      const env = hub.emit({
        type: 'window.focused',
        stream: 'window:win_1',
        scope: { windowId: 'win_1' },
        payload: { i },
      })
      expect(env).not.toBeNull()
      expect(env!.id).toMatch(/^evt_[0-9abcdefghjkmnpqrstvwxyz]{26}$/)
      seenIds.add(env!.id)
    }
    expect(seenIds.size).toBe(900)

    // 容量 16：当前最新 seq 为 900，保留 885..900；afterSeq=884 仍可无缝续读，afterSeq=883 触发 reset
    const okRead = hub.read({ stream: 'window:win_1', afterSeq: 884 })
    expect(okRead.kind).toBe('events')
    if (okRead.kind === 'events') {
      expect(okRead.events).toHaveLength(16)
      expect(okRead.events[0]?.seq).toBe(885)
      expect(okRead.events[15]?.seq).toBe(900)
    }

    const gapRead = hub.read({ stream: 'window:win_1', afterSeq: 883 })
    expect(gapRead.kind).toBe('reset')

    // 同一 coalesceKey 下同时入队 invalidate 与 signal：两者必须分槽保留，signal 绝不可吞掉 invalidate
    const deliveredClasses: string[] = []
    hub.subscribe('app', (ev) => {
      deliveredClasses.push(`${ev.class}:${(ev.payload as { tag: string }).tag}`)
    })
    hub.enqueue({
      type: 'window.focused',
      stream: 'app',
      scope: {},
      class: 'invalidate',
      coalesceKey: 'ses:1',
      payload: { tag: 'inv-1' },
    })
    hub.enqueue({
      type: 'window.focused',
      stream: 'app',
      scope: {},
      class: 'signal',
      coalesceKey: 'ses:1',
      payload: { tag: 'sig-1' },
    })
    hub.enqueue({
      type: 'window.focused',
      stream: 'app',
      scope: {},
      class: 'invalidate',
      coalesceKey: 'ses:1',
      payload: { tag: 'inv-2' },
    })
    hub.flush()
    expect(deliveredClasses).toEqual(['invalidate:inv-2', 'signal:sig-1'])
    hub.dispose()
  })
})

describe('SessionRuntimeManager O(1) findTab 路由与 persistOpenTabs 快照去重', () => {
  it('rememberEntry / closeClientTabView / destroy 实时维护 O(1) 索引，未变更标签列表跳过重复落库', () => {
    const store = new MemoryBrowserStore()
    let ts = 1_700_000_000_000
    const clock = { now: () => (ts += 1) }
    const sessions = new SessionRegistry({ store, clock, sessionDataDir: '/tmp/ginko-test-rt' })
    const leases = new TabLeaseManager({ clock })
    const tabs = new TabRegistry({ store, clock, leases })
    const clipboard = new ClipboardOriginRegistry({ clock })

    for (const sid of ['ses_a', 'ses_b']) {
      store.insertSession({
        id: sid,
        name: sid,
        color: 'indigo',
        platform: 'generic',
        proxy: { mode: 'system' },
        partitionKey: partitionKeyForSession(sid),
        storagePath: `/tmp/ginko-test-rt/${sid}`,
        health: 'valid',
        identityFingerprint: 'generic',
        identityEpoch: 0,
        policy: createDefaultSessionPolicy(),
        createdAt: ts,
        lastUsedAt: ts,
        pinned: false,
        position: 0,
      })
    }

    const manager = new SessionRuntimeManager({
      store,
      clock,
      sessions,
      tabs,
      clipboard,
      getElectronSession: () => ({}) as Electron.Session,
      onChanged: () => {},
      openInOtherIdentity: () => {},
      openUrlInNewTab: () => {},
      onInternalLink: () => {},
      onTabActivated: () => {},
      onMirrorFrame: () => {},
      onControlledTabReady: () => {},
      onAudit: () => {},
    })

    const rtA = manager.ensure('ses_a')
    const rtB = manager.ensure('ses_b')
    const makeEntry = (sessionId: string, tabId: string): TabViewEntry => ({
      tabId,
      sessionId,
      owner: 'human',
      render: 'visible',
      view: null,
      osrWindow: null,
      url: `https://example.org/${tabId}`,
      title: `Title ${tabId}`,
      loading: false,
      pinned: false,
      muted: false,
      audible: false,
      crashed: false,
      createdAt: ts,
      lastActiveAt: ts,
      zoomFactor: 1,
      faviconUrl: null,
      needsHuman: null,
      needsHumanAt: null,
    })

    const entryA = makeEntry('ses_a', 'tab_a1')
    const entryB = makeEntry('ses_b', 'tab_b1')
    rtA.rememberEntry(entryA)
    rtA.registerOrder('ses_a', 'tab_a1')
    rtB.rememberEntry(entryB)
    rtB.registerOrder('ses_b', 'tab_b1')

    expect(manager.findTab('tab_a1')?.runtime).toBe(rtA)
    expect(manager.findTab('tab_b1')?.runtime).toBe(rtB)
    expect(manager.findTab('tab_unknown')).toBeNull()

    const replaceSpy = vi.spyOn(store, 'replaceSessionTabsState')
    const orderedA = rtA.listForSession('ses_a')
    persistOpenTabs(rtA, 'ses_a', orderedA)
    persistOpenTabs(rtA, 'ses_a', orderedA)
    expect(replaceSpy).toHaveBeenCalledTimes(1)

    entryA.title = 'Updated Title'
    persistOpenTabs(rtA, 'ses_a', orderedA)
    expect(replaceSpy).toHaveBeenCalledTimes(2)

    rtA.closeClientTabView('tab_a1')
    expect(manager.findTab('tab_a1')).toBeNull()

    rtB.destroy()
    expect(manager.findTab('tab_b1')).toBeNull()
    manager.shutdown()
  })
})

describe('useShellStore 直通状态投影与两段式按需索引查找', () => {
  it('在大规模会话/标签列表复用与切换 activeTabId / activeSessionId 时精确命中两段式缓存', () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useShellStore(pinia)

    const sessions: SessionSummary[] = Array.from({ length: 40 }, (_, i) => ({
      id: `ses_${i}`,
      name: `Identity ${i}`,
      color: 'indigo',
      platform: 'generic',
      health: 'valid',
      lastUsedAt: 1_000 + i,
      pinned: false,
      pendingCount: 0,
    }))
    const tabs: TabSummary[] = Array.from({ length: 40 }, (_, i) => ({
      tabId: `tab_${i}`,
      sessionId: 'ses_5',
      title: `Tab ${i}`,
      url: `https://example.org/t/${i}`,
      loading: false,
      pinned: false,
      muted: false,
      audible: false,
      crashed: false,
      active: i === 10,
      zoomFactor: 1,
    }))

    const makeChrome = (rev: number, activeSessionId: string, activeTabId: string): ChromeProjection => ({
      viewKind: 'chrome',
      revision: rev,
      app: {
        name: 'Ginko',
        version: '0.4.0',
        platform: 'linux',
        runtime: { arch: 'x64' },
        effectiveTheme: 'dark',
        isDefaultBrowser: false,
        defaultBrowserPrompted: false,
        preferences: {
          themePreference: 'system',
          uiScale: 1,
          defaultSearchEngine: 'google',
          searchEngineTemplate: 'https://www.google.com/search?q=%s',
          showBookmarkBar: true,
          defaultBookmarkScope: 'session',
          closeBehavior: 'quit',
          hideClientUserAgent: true,
          spellcheck: false,
        },
        startedPackageIds: [],
        mcpSocketPath: '/tmp/g.sock',
        mcpBridgePath: '/tmp/g-mcp.cjs',
        lastRunClean: true,
        trayAvailable: true,
      },
      sessions: sessions.map((s) => ({ ...s })),
      windows: [{ windowId: 'win_1', sessionId: activeSessionId, focused: true, title: 'Ginko', viewMode: 'browse' }],
      window: {
        windowId: 'win_1',
        activeSessionId,
        tabs: tabs.map((t) => ({ ...t })),
        activeTabId,
        maxVisibleTabsPerSession: 50,
        activeTabBookmarked: false,
        viewMode: { kind: 'browse' },
        surfaces: [],
        loading: false,
        canGoBack: false,
        canGoForward: false,
        find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
        mirroringTabId: null,
        agentTabs: [],
        downloads: [],
        bookmarksRevision: 0,
        inboxCount: 0,
        runningCount: 0,
        decisions: [],
        devTools: { open: false, dock: 'right', sizePx: 420, appliedSizePx: 0, canShowDocked: true },
      },
    })

    // 第 1、2、3 次投影：sessions 与 tabs 内容不变（shareKeyedList 复用同一数组引用），activeId 连续切换触发 seenOnce -> WeakMap 建表 -> O(1) 命中
    store.applyOutbound({ t: 'welcome', projection: makeChrome(1, 'ses_5', 'tab_10') })
    expect(store.activeSession?.id).toBe('ses_5')
    expect(store.activeTab?.tabId).toBe('tab_10')

    const sharedSessionsRef = store.sessions
    const sharedTabsRef = store.tabs

    store.applyOutbound({ t: 'projection', projection: makeChrome(2, 'ses_19', 'tab_27') })
    expect(store.sessions).toBe(sharedSessionsRef)
    expect(store.tabs).toBe(sharedTabsRef)
    expect(store.activeSession?.id).toBe('ses_19')
    expect(store.activeTab?.tabId).toBe('tab_27')

    store.applyOutbound({ t: 'projection', projection: makeChrome(3, 'ses_38', 'tab_39') })
    expect(store.activeSession?.id).toBe('ses_38')
    expect(store.activeTab?.tabId).toBe('tab_39')

    // overlay 投影同样共享并保持修订推进
    const overlay: OverlayProjection = {
      viewKind: 'overlay',
      revision: 4,
      effectiveTheme: 'dark',
      windowId: 'win_1',
      activeSessionId: 'ses_12',
      sessionColor: 'indigo',
      uiScale: 1,
      overlayRect: { x: 0, y: 0, width: 800, height: 600 },
      catcher: null,
      surfaces: [],
      decisions: [],
      focusOwner: 'page',
      sessions: sessions.map((s) => ({ ...s })),
      activeTab: { ...tabs[3]! },
      tabs: tabs.map((t) => ({ ...t })),
      platform: 'linux',
      mcpSocketPath: '/tmp/g.sock',
      mcpBridgePath: '/tmp/g-mcp.cjs',
      bookmarksRevision: 0,
      inboxCount: 0,
      agentTabs: [],
      mirroringTabId: null,
      find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
    }
    store.applyOutbound({ t: 'projection', projection: overlay })
    expect(store.projectionRevision).toBe(4)
  })
})
