/**
 * 人的可见标签 ① 惰性水合（Lazy Hydration）与安全休眠回收（Safe Discard）。
 *
 * 统一元数据壳模型：
 * - 冷启动 / 首次切身份恢复出的非激活标签，与运行期 LRU / TTL 回收的标签，
 *   共享同一形态：`owner === 'human' && render === 'visible' && entry.view === null`
 *   （`TabRegistry.mount === 'detached_idle'`），完整保留 `url`、`title`、`faviconUrl`、
 *   `pinned`、`muted`、`zoomFactor`，零 `WebContentsView` 实例、零启动期网络请求；
 * - 激活、上窗、历史前进后退、重载、借出批准或受控只读（`page.snapshot` / `page.read`）时按需水合。
 */
import { tryNormalizeOrigin } from '@ginko/browser-core'
import { sanitizeRestoredTabUrl } from './internal-url'
import { syncTabCachedFavicon } from './tab-favicon'
import { createHumanTabView } from './tab-view-factory'
import { ZOOM_SETTING_KEY, type SessionTabRuntimeDeps, type TabViewEntry } from './types'

export const HYDRATION_READY_TIMEOUT_MS = 5_000

export type DeferredHumanTabInput = {
  url: string
  title?: string
  pinned?: boolean
  muted?: boolean
}

export type TabHydrationHost = {
  deps: SessionTabRuntimeDeps
  disposed: boolean
  getEntry(tabId: string): TabViewEntry
  peekEntry(tabId: string): TabViewEntry | undefined
  rememberEntry(entry: TabViewEntry): void
  registerOrder(sessionId: string, tabId: string): void
  wirePageEvents(entry: TabViewEntry, sessionName: string): void
  navigateEntry(entry: TabViewEntry, url: string): void
  persistOpenTabs(sessionId: string): void
}

function isInternalOrStartUrl(deps: SessionTabRuntimeDeps, url: string): boolean {
  return deps.isStartPageUrl?.(url) === true || deps.isInternalPageUrl?.(url) === true
}

function storedZoomForUrl(deps: SessionTabRuntimeDeps, sessionId: string, url: string): number {
  const origin = isInternalOrStartUrl(deps, url) ? null : tryNormalizeOrigin(url)
  if (origin === null) return 1
  const map = (deps.store.getSetting(ZOOM_SETTING_KEY) as Record<string, number> | null) ?? {}
  const stored = map[`${sessionId}|${origin}`]
  return typeof stored === 'number' && Number.isFinite(stored) && stored > 0.25 && stored < 5 ? stored : 1
}

export function applyResolvedSessionUserAgent(
  deps: SessionTabRuntimeDeps,
  sessionId: string,
  webContents: Electron.WebContents,
): void {
  const ua = deps.resolveSessionUserAgent?.(sessionId)?.trim()
  if (ua !== undefined && ua !== '') {
    webContents.setUserAgent?.(ua)
  }
}

export function resolveHydrationTargetUrl(deps: SessionTabRuntimeDeps, sessionId: string, rawUrl: string): string {
  const sanitized = sanitizeRestoredTabUrl(rawUrl, deps)
  if (sanitized === '' || sanitized === 'about:blank') {
    const startUrl = deps.startPageUrl?.(sessionId)?.trim() ?? ''
    if (startUrl !== '' && startUrl !== 'about:blank') return startUrl
    return 'about:blank'
  }
  return /^https?:/i.test(sanitized) ? sanitized : 'about:blank'
}

export function isEntryHydrated(entry: TabViewEntry): boolean {
  return entry.view !== null || entry.osrWindow !== null
}

/** 创建零 `WebContentsView`、零网络请求的延迟水合人类标签元数据壳。 */
export function openDeferredHumanTab(
  host: TabHydrationHost,
  sessionId: string,
  input: DeferredHumanTabInput,
): TabViewEntry {
  host.deps.sessions.get(sessionId)
  const normalizedUrl = input.url.trim() === '' ? 'about:blank' : input.url
  const record = host.deps.tabs.openHumanTab(sessionId, { url: normalizedUrl })
  if (input.title !== undefined && input.title !== '') {
    host.deps.tabs.updateTabState(record.tabId, { title: input.title })
  }
  host.deps.tabs.setMount(record.tabId, 'detached_idle')
  const now = host.deps.clock.now()
  const entry: TabViewEntry = {
    tabId: record.tabId,
    sessionId,
    owner: 'human',
    render: 'visible',
    view: null,
    osrWindow: null,
    needsHuman: null,
    needsHumanAt: null,
    url: normalizedUrl,
    title: input.title ?? '',
    loading: false,
    crashed: false,
    audible: false,
    muted: input.muted === true,
    pinned: input.pinned === true,
    zoomFactor: storedZoomForUrl(host.deps, sessionId, normalizedUrl),
    faviconUrl: null,
    createdAt: now,
    lastActiveAt: now,
  }
  syncTabCachedFavicon(entry, normalizedUrl, host.deps.store, (u) => isInternalOrStartUrl(host.deps, u))
  host.rememberEntry(entry)
  host.registerOrder(sessionId, entry.tabId)
  host.persistOpenTabs(sessionId)
  host.deps.onChanged()
  return entry
}

function hydrateEntryView(
  host: TabHydrationHost,
  entry: TabViewEntry,
  beforeNavigate?: (webContents: Electron.WebContents, targetUrl: string) => void,
): boolean {
  if (entry.owner !== 'human' || entry.render !== 'visible' || entry.view !== null) return false
  const session = host.deps.sessions.get(entry.sessionId)
  const record = host.deps.tabs.get(entry.tabId)
  const created = createHumanTabView(host.deps, entry.sessionId, record, host.deps.getElectronSession(entry.sessionId))
  if (created.view === null) return false
  const prevFavicon = entry.faviconUrl
  entry.view = created.view
  entry.lastActiveAt = host.deps.clock.now()
  const wc = created.view.webContents
  wc.setAudioMuted(entry.muted)
  if (entry.zoomFactor !== 1) wc.setZoomFactor?.(entry.zoomFactor)
  applyResolvedSessionUserAgent(host.deps, entry.sessionId, wc)
  host.wirePageEvents(entry, session.name)
  const targetUrl = resolveHydrationTargetUrl(host.deps, entry.sessionId, entry.url)
  beforeNavigate?.(wc, targetUrl)
  host.navigateEntry(entry, targetUrl)
  if (entry.faviconUrl === null && prevFavicon !== null && targetUrl !== 'about:blank') {
    entry.faviconUrl = prevFavicon
  }
  host.deps.onIdlePoolChanged?.()
  return true
}

/** 同步按需水合未实例化或已休眠回收的人的可见标签。 */
export function ensureEntryHydrated(host: TabHydrationHost, entry: TabViewEntry): boolean {
  return hydrateEntryView(host, entry)
}

/**
 * 为只读探针（`page.snapshot` / `page.read`）按需水合并等待 `did-stop-loading`（有界 5,000ms 超时，零 CDP）。
 * 已水合标签直接立即返回，不改变在途页面读取行为。
 */
export async function ensureTabHydratedReady(
  host: TabHydrationHost,
  tabId: string,
  timeoutMs = HYDRATION_READY_TIMEOUT_MS,
): Promise<void> {
  const entry = host.getEntry(tabId)
  if (entry.owner !== 'human' || entry.render !== 'visible' || entry.view !== null) return
  let waitDone: Promise<void> = Promise.resolve()
  hydrateEntryView(host, entry, (wc) => {
    if (typeof wc.once !== 'function') return
    waitDone = new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        wc.removeListener?.('did-stop-loading', finish)
        wc.removeListener?.('destroyed', finish)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      wc.once('did-stop-loading', finish)
      wc.once('destroyed', finish)
    })
  })
  await waitDone
}

/** 销毁空闲人类标签的 `WebContentsView` 并退回统一元数据壳（保留标题 / URL / 图标 / 固定 / 静音 / 缩放）。 */
export function discardHumanTab(host: TabHydrationHost, tabId: string): boolean {
  const entry = host.peekEntry(tabId)
  if (entry === undefined || entry.owner !== 'human' || entry.render !== 'visible' || entry.view === null) {
    return false
  }
  const prevView = entry.view
  const wc = prevView.webContents
  entry.view = null
  entry.loading = false
  entry.audible = false
  entry.crashed = false
  host.deps.tabs.updateTabState(entry.tabId, { loading: false, crashed: false })
  host.deps.tabs.setMount(entry.tabId, 'detached_idle')
  host.deps.keepalive?.unpark(prevView)
  try {
    host.deps.onTabWebContentsDisposed?.(wc.id, entry.tabId)
    wc.removeAllListeners()
    if (!wc.isDestroyed()) wc.close()
  } catch {
    // webContents 可能已随进程销毁
  }
  host.deps.onChanged()
  return true
}
