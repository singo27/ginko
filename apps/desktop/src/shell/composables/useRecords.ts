/**
 * 记录类共享状态（模块级单例 + `ensureLoaded()`）：动作记录、书签、浏览历史、下载。
 *
 * 设置页「动作记录」审计分栏、设置「个人数据」三栏与 Layer 4 书签/历史/下载锚定气泡
 * 读同一份数据，避免「分栏和气泡各拉一份、互相不同步」。
 */
import { computed, ref } from 'vue'
import type { BookmarkNodeView, BookmarkScope, BookmarkSummary, OverlayAnchorRect } from '@ginko/desktop-contracts'
import { pairAuditLines, type TimelineLine } from '../audit-view'
import type { HistoryEntry } from '../history-view'
import { useShellStore } from '../store'
import { registerShellComposableReset } from './reset'

export type { HistoryEntry } from '../history-view'
export type { PairedAuditRow, TimelineLine } from '../audit-view'

type Bookmark = BookmarkSummary

const TIMELINE_PAGE_SIZE = 100
const timelineLines = ref<TimelineLine[]>([])
const timelineFilterTier = ref('all')
const timelineHasMore = ref(false)
const timelineLoading = ref(false)
const timelineLoadError = ref(false)
const timelineNextBeforeSeq = ref<number | undefined>(undefined)
const pendingDiagnosticsTraceId = ref<string | null>(null)
let timelineRequestSeq = 0
const globalBookmarks = ref<Bookmark[]>([])
const sessionBookmarks = ref<Bookmark[]>([])
const bookmarks = computed(() => [...globalBookmarks.value, ...sessionBookmarks.value])
const globalBookmarkNodes = ref<BookmarkNodeView[]>([])
const sessionBookmarkNodes = ref<BookmarkNodeView[]>([])
const bookmarkNodes = computed(() => [...globalBookmarkNodes.value, ...sessionBookmarkNodes.value])
const bookmarkFavicons = ref<Record<string, string>>({})
const historyEntries = ref<HistoryEntry[]>([])
const historyQuery = ref('')
const historyHasMore = ref(false)
const historyLoading = ref(false)
const historyLoadError = ref(false)
let timelineLoaded = false
let bookmarksLoaded = false
let bookmarkTreeRequestSeq = 0
let bookmarkTreeInFlight: { sessionId: string | null; promise: Promise<void> } | null = null
let bookmarkTreeDirty = false
let bookmarksRequestSeq = 0

registerShellComposableReset(() => {
  timelineLines.value = []
  timelineFilterTier.value = 'all'
  timelineHasMore.value = false
  timelineLoading.value = false
  timelineLoadError.value = false
  timelineNextBeforeSeq.value = undefined
  pendingDiagnosticsTraceId.value = null
  timelineRequestSeq += 1
  globalBookmarks.value = []
  sessionBookmarks.value = []
  globalBookmarkNodes.value = []
  sessionBookmarkNodes.value = []
  bookmarkFavicons.value = {}
  historyEntries.value = []
  historyQuery.value = ''
  historyHasMore.value = false
  historyLoading.value = false
  historyLoadError.value = false
  timelineLoaded = false
  bookmarksLoaded = false
  bookmarkTreeRequestSeq += 1
  bookmarkTreeInFlight = null
  bookmarkTreeDirty = false
  bookmarksRequestSeq += 1
})

export function anchorRectFromEvent(event: MouseEvent): OverlayAnchorRect | undefined {
  const target = event.currentTarget
  if (!(target instanceof HTMLElement)) return undefined
  const rect = target.getBoundingClientRect()
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  }
}

export function useRecords() {
  const store = useShellStore()
  const activeTab = computed(() => store.activeTab)
  const activeTabBookmarked = computed(() => store.activeTabBookmarked)
  const downloads = computed(() => store.downloads)
  const filteredTimeline = computed(() =>
    (timelineFilterTier.value === 'all'
      ? timelineLines.value
      : timelineLines.value.filter((line) => line.tier === timelineFilterTier.value)
    ).toSorted((a, b) => b.auditSeq - a.auditSeq),
  )
  const pairedTimeline = computed(() => pairAuditLines(filteredTimeline.value))

  async function loadTimeline(options: { append?: boolean } = {}): Promise<void> {
    const seq = (timelineRequestSeq += 1)
    timelineLoading.value = true
    timelineLoadError.value = false
    const append = options.append === true && timelineNextBeforeSeq.value !== undefined
    if (!append) {
      timelineNextBeforeSeq.value = undefined
    }
    const beforeSeq = append ? timelineNextBeforeSeq.value : undefined
    const tier = timelineFilterTier.value
    try {
      const result = await store.invoke('audit_list', {
        limit: TIMELINE_PAGE_SIZE,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        ...(tier !== 'all' ? { tier } : {}),
      })
      if (seq !== timelineRequestSeq) return
      if (result === null) {
        timelineLoadError.value = true
        return
      }
      if (append) {
        const seen = new Set(timelineLines.value.map((item) => item.auditId))
        const added = result.lines.filter((item) => !seen.has(item.auditId))
        timelineLines.value = [...timelineLines.value, ...added]
      } else {
        timelineLines.value = result.lines
      }
      timelineHasMore.value = result.hasMore === true
      timelineNextBeforeSeq.value = result.nextBeforeSeq
      timelineLoaded = true
    } finally {
      if (seq === timelineRequestSeq) timelineLoading.value = false
    }
  }

  async function loadMoreTimeline(): Promise<void> {
    await loadTimeline({ append: true })
  }

  function jumpToDiagnosticsTrace(traceId: string): void {
    pendingDiagnosticsTraceId.value = traceId
    void store.selectSettingsView('diagnostics')
  }

  /** 首次读取（模块级单例的懒加载入口；进入「动作记录」分栏仍会新鲜度刷新）。 */
  async function ensureTimelineLoaded(): Promise<void> {
    if (timelineLoaded) return
    await loadTimeline()
  }

  async function runLoadBookmarkTree(): Promise<void> {
    const seq = (bookmarkTreeRequestSeq += 1)
    const expectedSessionId = store.activeSession?.id ?? null
    const [globalResult, sessionResult] = await Promise.all([
      store.invoke('bookmark_tree', { scope: 'global' }),
      expectedSessionId !== null
        ? store.invoke('bookmark_tree', { scope: 'session', sessionId: expectedSessionId })
        : Promise.resolve(null),
    ])
    if (seq !== bookmarkTreeRequestSeq || (store.activeSession?.id ?? null) !== expectedSessionId) return
    globalBookmarkNodes.value = globalResult?.nodes ?? []
    sessionBookmarkNodes.value = sessionResult?.nodes ?? []
    bookmarkFavicons.value = {
      ...(globalResult?.favicons ?? {}),
      ...(sessionResult?.favicons ?? {}),
    }
  }

  async function loadBookmarkTree(): Promise<void> {
    const sessionId = store.activeSession?.id ?? null
    if (bookmarkTreeInFlight !== null && bookmarkTreeInFlight.sessionId === sessionId) {
      bookmarkTreeDirty = true
      return bookmarkTreeInFlight.promise
    }
    bookmarkTreeDirty = false
    let currentPromise!: Promise<void>
    currentPromise = runLoadBookmarkTree().finally(() => {
      if (bookmarkTreeInFlight?.promise === currentPromise) {
        bookmarkTreeInFlight = null
      }
      if (bookmarkTreeDirty && (store.activeSession?.id ?? null) === sessionId) {
        bookmarkTreeDirty = false
        void loadBookmarkTree()
      }
    })
    bookmarkTreeInFlight = { sessionId, promise: currentPromise }
    return currentPromise
  }

  async function loadBookmarks(): Promise<void> {
    const seq = (bookmarksRequestSeq += 1)
    const expectedSessionId = store.activeSession?.id ?? null
    const [globalResult, sessionResult] = await Promise.all([
      store.invoke('bookmark_list', { scope: 'global' }),
      expectedSessionId !== null
        ? store.invoke('bookmark_list', { scope: 'session', sessionId: expectedSessionId })
        : Promise.resolve(null),
    ])
    if (seq !== bookmarksRequestSeq || (store.activeSession?.id ?? null) !== expectedSessionId) return
    globalBookmarks.value = globalResult?.bookmarks ?? []
    sessionBookmarks.value = sessionResult?.bookmarks ?? []
    bookmarkFavicons.value = {
      ...(globalResult?.favicons ?? {}),
      ...(sessionResult?.favicons ?? {}),
    }
    bookmarksLoaded = true
  }

  function faviconForUrl(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string' || raw === '') return null
    try {
      const url = new URL(raw)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
      return bookmarkFavicons.value[url.origin] ?? null
    } catch {
      return null
    }
  }

  /** 首次读取书签（模块级单例的懒加载入口；书签气泡打开时仍会新鲜度刷新）。 */
  async function ensureBookmarksLoaded(): Promise<void> {
    if (bookmarksLoaded) return
    await loadBookmarks()
  }

  const HISTORY_PAGE_SIZE = 200
  /** 请求序号：并发加载时只允许最后一次请求落地（避免旧结果盖掉新搜索词）。 */
  let historyRequestSeq = 0

  async function loadHistory(options: { append?: boolean } = {}): Promise<void> {
    const seq = (historyRequestSeq += 1)
    historyLoading.value = true
    historyLoadError.value = false
    try {
      const append = options.append === true && historyEntries.value.length > 0
      const last = append ? historyEntries.value[historyEntries.value.length - 1] : undefined
      const result = await store.invoke('history_search', {
        query: historyQuery.value,
        limit: HISTORY_PAGE_SIZE,
        ...(last !== undefined ? { beforeTs: last.visitedAt, beforeId: last.id } : {}),
      })
      if (seq !== historyRequestSeq) return
      if (result === null) {
        historyLoadError.value = true
        return
      }
      const page = result.entries
      historyEntries.value = append ? [...historyEntries.value, ...page] : page
      historyHasMore.value = page.length >= HISTORY_PAGE_SIZE
    } finally {
      if (seq === historyRequestSeq) historyLoading.value = false
    }
  }

  async function loadMoreHistory(): Promise<void> {
    await loadHistory({ append: true })
  }

  /** 打开地址栏收藏小卡片（Layer 4 锚定 Popover，支持作用域与文件夹选择）。 */
  async function bookmarkCurrent(event?: MouseEvent): Promise<void> {
    const tab = activeTab.value
    if (tab === null || tab.url === '' || tab.url === 'about:blank') return
    const anchor = event === undefined ? undefined : anchorRectFromEvent(event)
    await store.openPanel('bookmark-star', anchor)
    await loadBookmarkTree()
  }

  async function saveBookmarkFromStar(input: {
    scope: BookmarkScope
    title: string
    url: string
    root: 'toolbar' | 'other'
    parentId: string
  }): Promise<boolean> {
    const sessionId = store.activeSession?.id ?? null
    if (input.scope === 'session' && sessionId === null) return false
    const result = await store.invoke('bookmark_add', {
      scope: input.scope,
      ...(input.scope === 'session' && sessionId !== null ? { sessionId } : {}),
      title: input.title,
      url: input.url,
      root: input.root,
      parentId: input.parentId,
    })
    if (result === null) return false
    await Promise.all([loadBookmarkTree(), loadBookmarks()])
    store.pushNotice('info', input.scope === 'global' ? '已收藏到全局书签' : '已收藏到当前身份')
    return true
  }

  async function openOverlayPanel(
    panel: 'history' | 'bookmarks' | 'bookmark-star' | 'downloads',
    event?: MouseEvent,
  ): Promise<void> {
    const anchor = event === undefined ? undefined : anchorRectFromEvent(event)
    await store.openPanel(panel, anchor)
    // 不依赖乐观投影：浮层打开后无条件拉取（幂等，数据量小）
    if (panel === 'history') await loadHistory()
    if (panel === 'bookmarks') await loadBookmarks()
    if (panel === 'bookmark-star') await loadBookmarkTree()
  }

  async function closeOverlayPanel(panel: 'history' | 'bookmarks' | 'bookmark-star' | 'downloads'): Promise<void> {
    await store.closePanel(panel)
  }

  async function removeBookmark(bookmarkId: string): Promise<void> {
    await store.invoke('bookmark_remove', { bookmarkId })
    await Promise.all([loadBookmarks(), loadBookmarkTree()])
  }

  async function removeHistoryEntry(entryId: number): Promise<void> {
    const result = await store.invoke('history_remove', { entryId })
    if (result !== null) await loadHistory()
  }

  async function clearCurrentHistory(): Promise<void> {
    await store.invoke('history_clear', {})
    await loadHistory()
  }

  function openHistoryEntry(url: string, options: { background?: boolean } = {}): void {
    // 后台打开时保留历史面板，方便连续开多个标签。
    if (options.background === true) {
      void store.invoke('tab_open', { url, activate: false })
      return
    }
    void store.closeActiveOverlay()
    void store.selectSessionView()
    void store.invoke('nav_go', { input: url })
  }

  return {
    activeTabBookmarked,
    downloads,
    timelineLines,
    timelineFilterTier,
    timelineHasMore,
    timelineLoading,
    timelineLoadError,
    filteredTimeline,
    pairedTimeline,
    pendingDiagnosticsTraceId,
    loadMoreTimeline,
    jumpToDiagnosticsTrace,
    bookmarks,
    globalBookmarks,
    sessionBookmarks,
    bookmarkNodes,
    globalBookmarkNodes,
    sessionBookmarkNodes,
    faviconForUrl,
    loadBookmarkTree,
    saveBookmarkFromStar,
    historyEntries,
    historyQuery,
    historyHasMore,
    historyLoading,
    historyLoadError,
    loadMoreHistory,
    loadTimeline,
    ensureTimelineLoaded,
    loadBookmarks,
    ensureBookmarksLoaded,
    loadHistory,
    bookmarkCurrent,
    openOverlayPanel,
    closeOverlayPanel,
    removeBookmark,
    removeHistoryEntry,
    clearCurrentHistory,
    openHistoryEntry,
  }
}
