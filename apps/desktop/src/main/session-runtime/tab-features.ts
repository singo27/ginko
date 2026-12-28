/**
 * 查找 / 缩放 / 人标签栈持久化与恢复：从 `SessionTabRuntime` 拆出以遵守 ≤450 行上限。
 *
 * 权威出处：`docs/design/01-browser/tab-model.md` §4 / `browser-shell.md` 查找条。
 */
import { tryNormalizeOrigin } from '@ginko/browser-core'
import type { FindStateView } from '@ginko/desktop-contracts'
import { applyResolvedSessionUserAgent, resolveHydrationTargetUrl } from './tab-hydration'
import {
  isAnyInternalUrl,
  isEphemeralDataOrNonHttpUrl,
  persistedUrlForTab,
  recoverableUrlForInternalPage,
  sanitizeRestoredTabUrl,
} from './internal-url'
import { createRestoredTabView } from './tab-view-factory'
import { ZOOM_SETTING_KEY, ZOOM_STEPS, type SessionTabRuntimeDeps, type TabViewEntry } from './types'

export type TabFeatureHost = {
  deps: SessionTabRuntimeDeps
  findState: FindStateView
  boundWindow: import('./types').BoundWindowHost | null
  disposed: boolean
  activeTabId: string | null
  getActiveEntry(): TabViewEntry | null
  getEntry(tabId: string): TabViewEntry
  webContentsOf(entry: TabViewEntry): Electron.WebContents
  listForSession(sessionId: string): TabViewEntry[]
  registerOrder(sessionId: string, tabId: string): void
  wirePageEvents(entry: TabViewEntry, sessionName: string): void
  activateTab(tabId: string): void
  navigateEntry(entry: TabViewEntry, url: string): void
  rememberEntry(entry: TabViewEntry): void
  ensureEntryHydrated?(entry: TabViewEntry): boolean
  getRetryTargetUrl?(tabId: string): string | null
}

export function setZoom(host: TabFeatureHost, action: 'in' | 'out' | 'reset'): number {
  const entry = host.getActiveEntry()
  if (!entry) return 1
  if (action === 'reset') {
    entry.zoomFactor = 1
  } else {
    const currentIndex = closestZoomIndex(entry.zoomFactor)
    const nextIndex =
      action === 'in' ? Math.min(currentIndex + 1, ZOOM_STEPS.length - 1) : Math.max(currentIndex - 1, 0)
    entry.zoomFactor = ZOOM_STEPS[nextIndex] ?? 1
  }
  if (entry.view !== null || entry.osrWindow !== null) {
    host.webContentsOf(entry).setZoomFactor(entry.zoomFactor)
  }
  persistZoom(host, entry)
  return entry.zoomFactor
}

export function find(
  host: TabFeatureHost,
  action: 'start' | 'update' | 'next' | 'prev' | 'stop',
  query?: string,
): FindStateView {
  const entry = host.getActiveEntry()
  if (!entry) return host.findState
  if (action !== 'stop') host.ensureEntryHydrated?.(entry)
  if (entry.view === null && entry.osrWindow === null) {
    if (action === 'stop') stopFind(host, true)
    return host.findState
  }
  const webContents = host.webContentsOf(entry)
  if (action === 'stop') {
    stopFind(host, true)
    // 焦点归还网页（browser-shell.md §2.1）：受控/拦截层激活时不抢走 Shield 焦点（BR-SR4）。
    if (!webContents.isDestroyed() && !isEntryShielded(host, entry)) webContents.focus()
    return host.findState
  }
  if (action === 'start') {
    host.findState = {
      open: true,
      query: query ?? host.findState.query,
      matches: 0,
      activeMatchOrdinal: 0,
    }
    if (host.findState.query.trim() !== '') {
      nativeFindInPage(webContents, host.findState.query, { forward: true, findNext: false })
    }
    return host.findState
  }
  if (action === 'update') {
    host.findState.query = query ?? ''
    host.findState.open = true
    if (host.findState.query.trim() === '') {
      webContents.stopFindInPage('clearSelection')
      host.findState.matches = 0
      host.findState.activeMatchOrdinal = 0
    } else {
      nativeFindInPage(webContents, host.findState.query, { forward: true, findNext: false })
    }
    return host.findState
  }
  if (host.findState.query.trim() !== '') {
    nativeFindInPage(webContents, host.findState.query, { forward: action === 'next', findNext: true })
  }
  return host.findState
}

function isEntryShielded(host: TabFeatureHost, entry: TabViewEntry): boolean {
  if (entry.owner !== 'human' && entry.render === 'visible') return true
  try {
    const record = host.deps.tabs.get(entry.tabId)
    return record.lend?.status === 'active' || (record.owner !== 'human' && record.render === 'visible')
  } catch {
    return false
  }
}

function nativeFindInPage(
  webContents: Electron.WebContents,
  query: string,
  options: { forward: boolean; findNext: boolean },
): void {
  webContents.findInPage(query, { forward: options.forward, findNext: options.findNext })
}

export function goBackActive(host: TabFeatureHost): void {
  const entry = host.getActiveEntry()
  if (entry !== null) goBackTab(host, entry.tabId)
}

export function goForwardActive(host: TabFeatureHost): void {
  const entry = host.getActiveEntry()
  if (entry !== null) goForwardTab(host, entry.tabId)
}

export function reloadActive(host: TabFeatureHost, ignoreCache = false): void {
  const entry = host.getActiveEntry()
  if (entry !== null) reloadTab(host, entry.tabId, ignoreCache)
}

export function goBackTab(host: TabFeatureHost, tabId: string): { url: string; title: string } {
  const entry = host.getEntry(tabId)
  host.ensureEntryHydrated?.(entry)
  const webContents = host.webContentsOf(entry)
  if (webContents.navigationHistory.canGoBack()) webContents.navigationHistory.goBack()
  return { url: webContents.getURL(), title: webContents.getTitle() }
}

export function goForwardTab(host: TabFeatureHost, tabId: string): { url: string; title: string } {
  const entry = host.getEntry(tabId)
  host.ensureEntryHydrated?.(entry)
  const webContents = host.webContentsOf(entry)
  if (webContents.navigationHistory.canGoForward()) webContents.navigationHistory.goForward()
  return { url: webContents.getURL(), title: webContents.getTitle() }
}

export function reloadTab(host: TabFeatureHost, tabId: string, ignoreCache = false): { ok: true } {
  const entry = host.getEntry(tabId)
  host.ensureEntryHydrated?.(entry)
  const retryUrl = recoverableUrlForInternalPage(host.deps, entry.url, host.getRetryTargetUrl?.(tabId))
  if (retryUrl !== null) {
    host.navigateEntry(entry, retryUrl)
    return { ok: true }
  }
  const webContents = host.webContentsOf(entry)
  if (ignoreCache) webContents.reloadIgnoringCache()
  else webContents.reload()
  return { ok: true }
}

export function stopLoading(host: TabFeatureHost): void {
  const active = host.getActiveEntry()
  if (active !== null && (active.view !== null || active.osrWindow !== null)) {
    host.webContentsOf(active).stop()
  }
}

export function stopFind(host: TabFeatureHost, clearSelection: boolean): void {
  const entry = host.getActiveEntry()
  if (entry && (entry.view !== null || entry.osrWindow !== null)) {
    host.webContentsOf(entry).stopFindInPage(clearSelection ? 'clearSelection' : 'keepSelection')
  }
  host.findState = { open: false, query: host.findState.query, matches: 0, activeMatchOrdinal: 0 }
}

type CachedOpenTabField = {
  tabId: string
  rawUrl: string
  retryUrl: string | null
  persistedUrl: string
  title: string
  pinned: boolean
  muted: boolean
}

const persistedOpenSnapshots = new WeakMap<TabFeatureHost, Map<string, CachedOpenTabField[]>>()

function openSnapshotMapOf(host: TabFeatureHost): Map<string, CachedOpenTabField[]> {
  let map = persistedOpenSnapshots.get(host)
  if (map === undefined) {
    map = new Map()
    persistedOpenSnapshots.set(host, map)
  }
  return map
}

export function invalidatePersistedTabsFingerprint(host: TabFeatureHost, sessionId: string): void {
  openSnapshotMapOf(host).delete(sessionId)
}

export function persistOpenTabs(
  host: TabFeatureHost,
  sessionId: string,
  ordered = host.listForSession(sessionId),
): void {
  if (host.disposed) return
  const count = ordered.length
  const snapshots = openSnapshotMapOf(host)
  const prev = snapshots.get(sessionId)
  const hasRetryLookup = host.getRetryTargetUrl !== undefined

  if (prev !== undefined && prev.length === count) {
    let rawIdentical = true
    for (let i = 0; i < count; i += 1) {
      const p = prev[i]!
      const e = ordered[i]!
      const retryUrl = hasRetryLookup ? host.getRetryTargetUrl!(e.tabId) : null
      if (
        p.tabId !== e.tabId ||
        p.title !== e.title ||
        p.rawUrl !== e.url ||
        p.pinned !== e.pinned ||
        p.muted !== e.muted ||
        p.retryUrl !== retryUrl
      ) {
        rawIdentical = false
        break
      }
    }
    if (rawIdentical) return
  }

  const nextSnap = new Array<CachedOpenTabField>(count)
  let persistedIdentical = prev !== undefined && prev.length === count
  for (let i = 0; i < count; i += 1) {
    const entry = ordered[i]!
    const retryUrl = hasRetryLookup ? host.getRetryTargetUrl!(entry.tabId) : null
    const prevItem = prev?.[i]
    const persistedUrl =
      prevItem !== undefined && prevItem.rawUrl === entry.url && prevItem.retryUrl === retryUrl
        ? prevItem.persistedUrl
        : persistedUrlForTab(host.deps, entry.url, retryUrl)
    if (
      persistedIdentical &&
      (prevItem!.tabId !== entry.tabId ||
        prevItem!.persistedUrl !== persistedUrl ||
        prevItem!.title !== entry.title ||
        prevItem!.pinned !== entry.pinned ||
        prevItem!.muted !== entry.muted)
    ) {
      persistedIdentical = false
    }
    nextSnap[i] = {
      tabId: entry.tabId,
      rawUrl: entry.url,
      retryUrl,
      persistedUrl,
      title: entry.title,
      pinned: entry.pinned,
      muted: entry.muted,
    }
  }
  snapshots.set(sessionId, nextSnap)
  if (persistedIdentical) return

  const openRecords = new Array(count)
  for (let i = 0; i < count; i += 1) {
    const snap = nextSnap[i]!
    openRecords[i] = {
      id: snap.tabId,
      sessionId,
      state: 'open' as const,
      url: snap.persistedUrl,
      title: snap.title,
      position: i,
      pinned: snap.pinned,
      muted: snap.muted,
      closedAt: null,
    }
  }
  const closed = host.deps.store.listSessionTabsState(sessionId, 'recently_closed')
  host.deps.store.replaceSessionTabsState(sessionId, closed.length === 0 ? openRecords : [...openRecords, ...closed])
}

export function summaries(
  host: TabFeatureHost,
  sessionId: string,
): Array<{
  tabId: string
  sessionId: string
  title: string
  url: string
  loading: boolean
  pinned: boolean
  muted: boolean
  audible: boolean
  crashed: boolean
  active: boolean
  zoomFactor: number
  faviconUrl?: string
}> {
  return host.listForSession(sessionId).map((entry) => {
    const internal = isAnyInternalUrl(host.deps, entry.url) || isEphemeralDataOrNonHttpUrl(entry.url)
    return {
      tabId: entry.tabId,
      sessionId: entry.sessionId,
      title: entry.title === '' ? '新标签页' : entry.title,
      url: internal
        ? (recoverableUrlForInternalPage(host.deps, entry.url, host.getRetryTargetUrl?.(entry.tabId)) ?? '')
        : entry.url,
      loading: entry.loading,
      pinned: entry.pinned,
      muted: entry.muted,
      audible: entry.audible,
      crashed: entry.crashed,
      active: entry.tabId === host.activeTabId,
      zoomFactor: entry.zoomFactor,
      ...(entry.faviconUrl !== null && !internal ? { faviconUrl: entry.faviconUrl } : {}),
    }
  })
}

export function restoreRecentlyClosed(host: TabFeatureHost, sessionId: string): string | null {
  // 关闭前的固定 / 静音标记存在最近关闭栈里；恢复后要回到标签上，不能悄悄丢状态。
  const closedRows = host.deps.store.listSessionTabsState(sessionId, 'recently_closed')
  const lastClosed = closedRows[closedRows.length - 1]
  const restored = host.deps.tabs.restoreRecentlyClosed(sessionId)
  if (!restored) return null
  const entry = createRestoredTabView(host.deps, restored, host.deps.getElectronSession(restored.sessionId))
  entry.lastActiveAt = entry.createdAt
  entry.pinned = lastClosed?.pinned === true
  entry.muted = lastClosed?.muted === true
  const restoredWc = host.webContentsOf(entry)
  if (entry.muted) restoredWc.setAudioMuted(true)
  applyResolvedSessionUserAgent(host.deps, sessionId, restoredWc)
  host.rememberEntry(entry)
  host.registerOrder(sessionId, entry.tabId)
  host.wirePageEvents(entry, host.deps.sessions.get(sessionId).name)
  host.activateTab(entry.tabId)
  const restoredTarget = resolveHydrationTargetUrl(
    host.deps,
    sessionId,
    sanitizeRestoredTabUrl(restored.url, host.deps),
  )
  host.navigateEntry(entry, restoredTarget)
  invalidatePersistedTabsFingerprint(host, sessionId)
  persistOpenTabs(host, sessionId)
  host.deps.onChanged()
  return entry.tabId
}

export function updateWindowTitle(host: TabFeatureHost): void {
  const bound = host.boundWindow
  if (bound === null) return
  const entry = host.getActiveEntry()
  if (!entry) {
    bound.setTitle(null, '新标签页')
    return
  }
  const session = host.deps.sessions.get(entry.sessionId)
  bound.setTitle(session.name, entry.title)
}

export function applyZoom(host: TabFeatureHost, entry: TabViewEntry): void {
  const origin = isAnyInternalUrl(host.deps, entry.url) ? null : tryNormalizeOrigin(entry.url)
  if (origin === null) {
    // 起始页 / 内置页 / about:blank 等不参与「按站点记忆」：每次回到 100%，避免临时端口串味。
    entry.zoomFactor = 1
    if (entry.view !== null || entry.osrWindow !== null) host.webContentsOf(entry).setZoomFactor(1)
    return
  }
  let map: Record<string, number>
  try {
    map = (host.deps.store.getSetting(ZOOM_SETTING_KEY) as Record<string, number> | null) ?? {}
  } catch {
    return
  }
  const stored = map[zoomStorageKey(entry)]
  // 没有存档的站点显式回到 100%：不能把上一个站点的 entry.zoomFactor 带过来。
  entry.zoomFactor = typeof stored === 'number' && Number.isFinite(stored) && stored > 0.25 && stored < 5 ? stored : 1
  if (entry.view !== null || entry.osrWindow !== null) host.webContentsOf(entry).setZoomFactor(entry.zoomFactor)
}

function persistZoom(host: TabFeatureHost, entry: TabViewEntry): void {
  if (isAnyInternalUrl(host.deps, entry.url) || tryNormalizeOrigin(entry.url) === null) return
  let map: Record<string, number>
  try {
    map = (host.deps.store.getSetting(ZOOM_SETTING_KEY) as Record<string, number> | null) ?? {}
  } catch {
    return
  }
  map[zoomStorageKey(entry)] = entry.zoomFactor
  host.deps.store.setSetting(ZOOM_SETTING_KEY, map, host.deps.clock.now())
}

function zoomStorageKey(entry: TabViewEntry): string {
  const origin = tryNormalizeOrigin(entry.url) ?? 'unknown'
  return `${entry.sessionId}|${origin}`
}

function closestZoomIndex(factor: number): number {
  let best = 0
  let bestDelta = Number.POSITIVE_INFINITY
  ZOOM_STEPS.forEach((step, index) => {
    const delta = Math.abs(step - factor)
    if (delta < bestDelta) {
      best = index
      bestDelta = delta
    }
  })
  return best
}
