/** 按 sessionId 驻留的标签运行态（① / ② 视图与 ③ OSR；窗口只借还激活可见标签）。 */
import type { WebContentsView } from 'electron'
import { classifyAddressBarInput, GinkoError } from '@ginko/browser-core'
import { buildSearchUrl, DEFAULT_SEARCH_ENGINE_TEMPLATE, type FindStateView } from '@ginko/desktop-contracts'
import { wireTabPageEvents, type TabPageHost } from './tab-page-events'
import { syncTabCachedFavicon } from './tab-favicon'
import {
  applyResolvedSessionUserAgent,
  discardHumanTab as discardHumanTabView,
  ensureEntryHydrated as ensureEntryHydratedView,
  ensureTabHydratedReady as ensureTabHydratedReadyView,
  isEntryHydrated,
  openDeferredHumanTab as openDeferredHumanTabView,
  type DeferredHumanTabInput,
} from './tab-hydration'
import {
  applyZoom,
  find,
  goBackActive,
  goBackTab as goBackBoundTab,
  goForwardActive,
  goForwardTab as goForwardBoundTab,
  invalidatePersistedTabsFingerprint,
  persistOpenTabs,
  reloadActive,
  reloadTab as reloadBoundTab,
  restoreRecentlyClosed,
  setZoom,
  stopFind,
  stopLoading,
  summaries,
  updateWindowTitle,
} from './tab-features'
import {
  activateTab as activateBoundTab,
  attachActiveToWindow as attachBoundView,
  clearNeedsHuman as clearBoundNeedsHuman,
  ensureWebContentsPainting,
  markNeedsHuman as markBoundNeedsHuman,
  releaseFromWindow as releaseBoundWindow,
  startMirror as startBoundMirror,
  stopMirror as stopBoundMirror,
} from './tab-window-binding'
import { applyWebRtcPolicy, createClientTabView, createHumanTabView } from './tab-view-factory'
import type { BoundWindowHost, PersistedTabState, SessionTabRuntimeDeps, TabViewEntry } from './types'

export type { BoundWindowHost, PersistedTabState, SessionTabRuntimeDeps, TabViewEntry }

export class SessionTabRuntime {
  readonly entries = new Map<string, TabViewEntry>()
  readonly tabOrder = new Map<string, string[]>()
  mirrorTabId: string | null = null
  readonly mirrorLastFrameAt = new Map<string, number>()
  readonly mirrorListeners = new Map<
    string,
    (event: Electron.Event, dirty: Electron.Rectangle, image: Electron.NativeImage) => void
  >()
  activeTabId: string | null = null
  findState: FindStateView = { open: false, query: '', matches: 0, activeMatchOrdinal: 0 }
  private readonly internalNavigationUrls = new Map<string, string>()
  private readonly retryTargetUrls = new Map<string, string>()
  private readonly persistTimers = new Map<string, NodeJS.Timeout>()
  private readonly osrIdleTimers = new Map<string, NodeJS.Timeout>()
  boundWindow: BoundWindowHost | null = null
  disposed = false

  constructor(readonly deps: SessionTabRuntimeDeps) {}

  get sessionId(): string {
    return this.deps.sessionId
  }

  get boundWindowId(): string | null {
    return this.boundWindow?.windowId ?? null
  }

  bindWindow(host: BoundWindowHost): void {
    this.boundWindow = host
  }

  get mirroringTabId(): string | null {
    return this.mirrorTabId
  }

  startMirror(tabId: string): void {
    startBoundMirror(this, tabId)
  }

  stopMirror(): void {
    stopBoundMirror(this)
  }

  markNeedsHuman(tabId: string, reason: NonNullable<TabViewEntry['needsHuman']>): void {
    markBoundNeedsHuman(this, tabId, reason)
  }

  clearNeedsHuman(tabId: string): void {
    clearBoundNeedsHuman(this, tabId)
  }

  webContentsFor(tabId: string): Electron.WebContents {
    return this.webContentsOf(this.getEntry(tabId))
  }

  webContentsOf(entry: TabViewEntry): Electron.WebContents {
    const webContents = entry.view?.webContents ?? entry.osrWindow?.webContents
    if (webContents === undefined) {
      throw new GinkoError('STAGE_UNAVAILABLE', `标签缺少 webContents：${entry.tabId}`)
    }
    return webContents
  }

  getEntry(tabId: string): TabViewEntry {
    const entry = this.entries.get(tabId)
    if (!entry) throw new GinkoError('NOT_FOUND', `标签不存在：${tabId}`)
    return entry
  }

  peekEntry(tabId: string): TabViewEntry | undefined {
    return this.entries.get(tabId)
  }

  rememberEntry(entry: TabViewEntry): void {
    this.entries.set(entry.tabId, entry)
    this.deps.onTabRegistered?.(entry.tabId)
  }

  getActiveEntry(): TabViewEntry | null {
    return this.activeTabId ? (this.entries.get(this.activeTabId) ?? null) : null
  }

  listForSession(sessionId: string): TabViewEntry[] {
    return this.orderedEntries(sessionId).filter((entry) => entry.owner === 'human')
  }

  listClientTabs(sessionId: string): TabViewEntry[] {
    return [...this.entries.values()].filter((entry) => entry.sessionId === sessionId && entry.owner !== 'human')
  }

  listAllForSession(sessionId: string): TabViewEntry[] {
    return [...this.entries.values()].filter((entry) => entry.sessionId === sessionId)
  }

  private orderedEntries(sessionId: string): TabViewEntry[] {
    const order = this.tabOrder.get(sessionId) ?? []
    const result: TabViewEntry[] = []
    for (const tabId of order) {
      const entry = this.entries.get(tabId)
      if (entry !== undefined && entry.sessionId === sessionId) result.push(entry)
    }
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId && !order.includes(entry.tabId)) result.push(entry)
    }
    return result
  }

  applyWebRtcForSession(sessionId: string, mode: string): void {
    for (const entry of this.listAllForSession(sessionId)) {
      if (entry.view === null && entry.osrWindow === null) continue
      try {
        applyWebRtcPolicy(this.webContentsOf(entry), mode)
      } catch {
        // webContents 可能已销毁
      }
    }
  }

  applyUserAgentForSession(sessionId: string, userAgent: string): void {
    const applied = userAgent.trim()
    if (applied === '') {
      throw new GinkoError('INVALID_INPUT', '禁止 setUserAgent 空串（会恢复带 Electron/ 的默认 UA）')
    }
    for (const entry of this.listAllForSession(sessionId)) {
      if (entry.view === null && entry.osrWindow === null) continue
      this.webContentsOf(entry).setUserAgent(applied)
    }
  }

  registerOrder(sessionId: string, tabId: string): void {
    const order = this.tabOrder.get(sessionId)
    if (order === undefined) this.tabOrder.set(sessionId, [tabId])
    else if (!order.includes(tabId)) order.push(tabId)
  }

  private unregisterOrder(sessionId: string, tabId: string): void {
    const order = this.tabOrder.get(sessionId)
    if (order !== undefined)
      this.tabOrder.set(
        sessionId,
        order.filter((id) => id !== tabId),
      )
  }

  list(): TabViewEntry[] {
    return [...this.entries.values()]
  }

  get currentFind(): FindStateView {
    return this.findState
  }

  openHumanTab(sessionId: string, url = 'about:blank', options: { activate?: boolean } = {}): TabViewEntry {
    const previousActiveTabId = this.activeTabId
    const session = this.deps.sessions.get(sessionId)
    const record = this.deps.tabs.openHumanTab(sessionId, { url })
    const entry = createHumanTabView(this.deps, sessionId, record, this.deps.getElectronSession(sessionId))
    entry.lastActiveAt = entry.createdAt
    applyResolvedSessionUserAgent(this.deps, sessionId, this.webContentsOf(entry))
    this.entries.set(entry.tabId, entry)
    this.deps.onTabRegistered?.(entry.tabId)
    this.registerOrder(sessionId, entry.tabId)
    this.wirePageEvents(entry, session.name)
    const requestedUrl = url === '' || url === 'about:blank' ? null : url
    if (
      requestedUrl !== null &&
      this.deps.isStartPageUrl?.(requestedUrl) !== true &&
      this.deps.isInternalPageUrl?.(requestedUrl) !== true
    ) {
      // 在异步 did-navigate / did-fail-load 返回前先写入外部目标地址，防止恢复期立刻 persistOpenTabs + SIGKILL 把活动标签洗成 about:blank。
      entry.url = requestedUrl
      entry.closeOnInitialDownload = true
      const prevEntry = previousActiveTabId !== null ? this.entries.get(previousActiveTabId) : undefined
      entry.openerTabId =
        prevEntry?.closeOnInitialDownload === true ? (prevEntry.openerTabId ?? null) : previousActiveTabId
    }
    if (options.activate !== false) {
      this.activateTab(entry.tabId)
      // 纯新建空白标签：焦点交给地址栏（Cmd+T 后直接打字就能搜索 / 输网址）。
      if (requestedUrl === null) this.deps.focusAddressBar?.()
    } else {
      this.deps.tabs.setMount(entry.tabId, 'detached_idle')
      this.deps.onIdlePoolChanged?.()
    }
    const initialUrl = requestedUrl ?? this.deps.startPageUrl?.(sessionId) ?? null
    if (initialUrl !== null && initialUrl !== 'about:blank') this.navigateEntry(entry, initialUrl)
    this.persistOpenTabs(sessionId)
    this.deps.onChanged()
    return entry
  }

  openDeferredHumanTab(sessionId: string, input: DeferredHumanTabInput): TabViewEntry {
    return openDeferredHumanTabView(this, sessionId, input)
  }

  isTabHydrated(tabId: string): boolean {
    return isEntryHydrated(this.getEntry(tabId))
  }

  ensureEntryHydrated(entry: TabViewEntry): boolean {
    return ensureEntryHydratedView(this, entry)
  }

  ensureTabHydrated(tabId: string): boolean {
    return ensureEntryHydratedView(this, this.getEntry(tabId))
  }

  ensureTabHydratedReady(tabId: string, timeoutMs?: number): Promise<void> {
    return ensureTabHydratedReadyView(this, tabId, timeoutMs)
  }

  discardHumanTab(tabId: string): boolean {
    return discardHumanTabView(this, tabId)
  }

  openTab(sessionId: string, url = 'about:blank', options: { activate?: boolean } = {}): TabViewEntry {
    return this.openHumanTab(sessionId, url, options)
  }

  openClientTab(
    sessionId: string,
    clientId: string,
    input: {
      url?: string
      render: import('@ginko/browser-core').TabRender
      activate?: boolean
      deferNavigate?: boolean
    },
  ): TabViewEntry {
    this.deps.sessions.get(sessionId)
    const record = this.deps.tabs.openClientTab(sessionId, clientId, {
      url: input.url ?? 'about:blank',
      render: input.render,
    })
    const entry = createClientTabView(
      this.deps,
      sessionId,
      clientId,
      record,
      input.render,
      this.deps.getElectronSession(sessionId),
      (tabId, targetUrl) => {
        this.markNeedsHuman(tabId, 'window_open')
        this.deps.onAudit?.({ type: 'window_open_denied', tabId, url: targetUrl.slice(0, 2_000) })
      },
    )
    entry.lastActiveAt = entry.createdAt
    this.entries.set(entry.tabId, entry)
    this.deps.onTabRegistered?.(entry.tabId)
    this.wirePageEvents(entry, clientId)
    if (input.render === 'visible' && input.activate === true) this.activateTab(entry.tabId)
    const targetUrl = input.url ?? ''
    if (input.deferNavigate !== true && targetUrl !== '' && targetUrl !== 'about:blank') {
      this.navigateEntry(entry, targetUrl)
    }
    if (input.render === 'background') this.scheduleOsrIdleSuspend(entry.tabId)
    this.deps.onChanged()
    return entry
  }

  activateTab(tabId: string): void {
    activateBoundTab(this, tabId)
  }

  releaseFromWindow(): void {
    releaseBoundWindow(this)
  }

  attachActiveToWindow(host: BoundWindowHost): WebContentsView | null {
    return attachBoundView(this, host)
  }

  closeTab(tabId: string, options: { recordRecentlyClosed?: boolean; preferredNextTabId?: string | null } = {}): void {
    const entry = this.getEntry(tabId)
    const wasMirroring = this.mirrorTabId === tabId
    const wasActive = this.activeTabId === tabId
    this.stopFind(false)
    this.deps.tabs.closeTab(tabId, {
      pinned: entry.pinned,
      muted: entry.muted,
      ...(options.recordRecentlyClosed !== undefined ? { recordRecentlyClosed: options.recordRecentlyClosed } : {}),
    })
    invalidatePersistedTabsFingerprint(this, entry.sessionId)
    this.entries.delete(tabId)
    this.deps.onTabUnregistered?.(tabId)
    this.cancelOsrIdleSuspend(tabId)
    this.internalNavigationUrls.delete(tabId)
    this.retryTargetUrls.delete(tabId)
    this.unregisterOrder(entry.sessionId, tabId)
    if (wasMirroring) stopBoundMirror(this, { silent: true, closingEntry: entry })
    if (entry.view !== null || entry.osrWindow !== null) {
      try {
        const wc = this.webContentsOf(entry)
        this.deps.onTabWebContentsDisposed?.(wc.id, tabId)
        wc.close()
      } catch {
        // webContents 可能已随窗口销毁
      }
    }
    entry.osrWindow?.destroy()
    if (wasActive) {
      this.activeTabId = null
      this.boundWindow?.detachPage()
      const remaining = this.listForSession(entry.sessionId)
      const preferred =
        options.preferredNextTabId !== null && options.preferredNextTabId !== undefined
          ? remaining.find((candidate) => candidate.tabId === options.preferredNextTabId)
          : undefined
      const next = preferred ?? remaining[remaining.length - 1]
      if (next) {
        this.activateTab(next.tabId)
      } else {
        // 关掉最后一个标签不能把窗口留在「无激活标签」死态（地址栏/查找/主页全部 NOT_FOUND）：
        // 立刻补一张起始页标签，保持窗口可用（对齐 Chrome 的「最后一个标签关闭后回到新标签页」）。
        this.openHumanTab(entry.sessionId)
      }
    }
    this.persistOpenTabs(entry.sessionId)
    this.deps.onChanged()
  }

  closeClientTabView(tabId: string): void {
    const entry = this.entries.get(tabId)
    if (entry === undefined) return
    const wasMirroring = this.mirrorTabId === tabId
    const wasActive = this.activeTabId === tabId
    // 先从 entries 移除再静默解绑镜像监听：避免 TabRegistry 已删而 entries 仍在时，
    // stopMirror 同步重入 onChanged -> broadcast -> listLendRequests 抛出 NOT_FOUND 中断后续 OSR 销毁。
    this.entries.delete(tabId)
    this.deps.onTabUnregistered?.(tabId)
    this.cancelOsrIdleSuspend(tabId)
    this.internalNavigationUrls.delete(tabId)
    this.retryTargetUrls.delete(tabId)
    this.unregisterOrder(entry.sessionId, tabId)
    if (wasMirroring) stopBoundMirror(this, { silent: true, closingEntry: entry })
    try {
      const wc = this.webContentsOf(entry)
      this.deps.onTabWebContentsDisposed?.(wc.id, tabId)
      wc.close()
    } catch {
      // 已销毁
    }
    try {
      entry.osrWindow?.destroy()
    } catch {
      // 已销毁
    }
    if (wasActive) {
      this.activeTabId = null
      this.boundWindow?.detachPage()
      const remaining = this.listForSession(entry.sessionId)
      const next = remaining[remaining.length - 1]
      if (next !== undefined) this.activateTab(next.tabId)
    }
    this.deps.onChanged()
  }

  closeOthers(tabId: string): void {
    const keep = this.getEntry(tabId)
    for (const entry of this.listForSession(keep.sessionId)) {
      if (entry.tabId !== tabId) this.closeTab(entry.tabId)
    }
  }

  togglePin(tabId: string): boolean {
    const entry = this.getEntry(tabId)
    entry.pinned = !entry.pinned
    this.persistOpenTabs(entry.sessionId)
    this.deps.onChanged()
    return entry.pinned
  }

  toggleMute(tabId: string): boolean {
    const entry = this.getEntry(tabId)
    entry.muted = !entry.muted
    if (entry.view !== null || entry.osrWindow !== null) {
      this.webContentsOf(entry).setAudioMuted(entry.muted)
    }
    this.persistOpenTabs(entry.sessionId)
    this.deps.onChanged()
    return entry.muted
  }

  reorderTab(tabId: string, toIndex: number): void {
    const entry = this.getEntry(tabId)
    const order = this.tabOrder.get(entry.sessionId) ?? []
    const from = order.indexOf(tabId)
    if (from < 0) return
    const clamped = Math.max(0, Math.min(toIndex, order.length - 1))
    if (from === clamped) return
    order.splice(from, 1)
    order.splice(clamped, 0, tabId)
    this.tabOrder.set(entry.sessionId, order)
    this.persistOpenTabs(entry.sessionId)
    this.deps.onChanged()
  }

  restoreRecentlyClosed(sessionId: string): string | null {
    return restoreRecentlyClosed(this, sessionId)
  }

  navigateActive(rawInput: string): { kind: 'url' | 'search'; url: string } {
    const entry = this.getActiveEntry()
    if (!entry) throw new GinkoError('NOT_FOUND', '当前窗口没有激活标签')
    const classified = classifyAddressBarInput(rawInput)
    if (classified.kind === 'blocked') {
      throw new GinkoError('INVALID_INPUT', `不支持该协议：${classified.value}`, { reason: 'blocked_protocol' })
    }
    const target = classified.kind === 'url' ? classified.value : this.buildSearchUrl(classified.value)
    this.navigateEntry(entry, target)
    return { kind: classified.kind, url: target }
  }

  private buildSearchUrl(query: string): string {
    const preferences = this.deps.store.getSetting('preferences') as { searchEngineTemplate?: string } | null
    const template = preferences?.searchEngineTemplate ?? DEFAULT_SEARCH_ENGINE_TEMPLATE
    return buildSearchUrl(template, query)
  }

  navigateEntry(entry: TabViewEntry, url: string): void {
    const target = url.trim() === '' ? 'about:blank' : url
    if (target !== 'about:blank' && !/^https?:/i.test(target)) {
      throw new GinkoError('INVALID_INPUT', `仅允许 http/https 导航：${target}`)
    }
    this.ensureEntryHydrated(entry)
    this.ensureTabPainting(entry.tabId)
    syncTabCachedFavicon(
      entry,
      target,
      this.deps.store,
      (u) => this.deps.isStartPageUrl?.(u) === true || this.deps.isInternalPageUrl?.(u) === true,
    )
    void this.webContentsOf(entry)
      .loadURL(target)
      .catch(() => {})
  }

  goBack(): void {
    goBackActive(this)
  }

  goForward(): void {
    goForwardActive(this)
  }

  reload(ignoreCache = false): void {
    reloadActive(this, ignoreCache)
  }

  goBackTab(tabId: string): { url: string; title: string } {
    return goBackBoundTab(this, tabId)
  }

  goForwardTab(tabId: string): { url: string; title: string } {
    return goForwardBoundTab(this, tabId)
  }

  reloadTab(tabId: string, ignoreCache = false): { ok: true } {
    return reloadBoundTab(this, tabId, ignoreCache)
  }

  tabCounts(): { human: number; clientVisible: number; clientBackground: number } {
    let human = 0
    let clientVisible = 0
    let clientBackground = 0
    for (const entry of this.entries.values()) {
      if (entry.owner === 'human') human += 1
      else if (entry.render === 'background') clientBackground += 1
      else clientVisible += 1
    }
    return { human, clientVisible, clientBackground }
  }

  stop(): void {
    stopLoading(this)
  }

  setZoom(action: 'in' | 'out' | 'reset'): number {
    return setZoom(this, action)
  }

  find(action: 'start' | 'update' | 'next' | 'prev' | 'stop', query?: string): FindStateView {
    return find(this, action, query)
  }

  stopFind(clearSelection: boolean): void {
    stopFind(this, clearSelection)
  }

  destroy(): void {
    this.flushAllPersistTimers()
    for (const timer of this.osrIdleTimers.values()) clearTimeout(timer)
    this.osrIdleTimers.clear()
    this.disposed = true
    for (const entry of this.entries.values()) {
      if (entry.view !== null || entry.osrWindow !== null) {
        try {
          const webContents = this.webContentsOf(entry)
          this.deps.onTabWebContentsDisposed?.(webContents.id, entry.tabId)
          webContents.removeAllListeners()
          webContents.close()
        } catch {
          // ignore
        }
      }
      try {
        entry.osrWindow?.destroy()
      } catch {
        // ignore
      }
    }
    for (const tabId of this.entries.keys()) {
      this.deps.onTabUnregistered?.(tabId)
    }
    this.entries.clear()
    this.tabOrder.clear()
    this.activeTabId = null
    this.internalNavigationUrls.clear()
    this.retryTargetUrls.clear()
  }

  getInternalNavigationUrl(tabId: string): string | null {
    return this.internalNavigationUrls.get(tabId) ?? null
  }

  setInternalNavigationUrl(tabId: string, url: string | null): void {
    if (url === null) this.internalNavigationUrls.delete(tabId)
    else this.internalNavigationUrls.set(tabId, url)
  }

  getRetryTargetUrl(tabId: string): string | null {
    return this.retryTargetUrls.get(tabId) ?? null
  }

  setRetryTargetUrl(tabId: string, url: string | null): void {
    if (url === null) this.retryTargetUrls.delete(tabId)
    else this.retryTargetUrls.set(tabId, url)
  }

  private cancelPersistTimer(sessionId: string): void {
    const timer = this.persistTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.persistTimers.delete(sessionId)
    }
  }

  private flushAllPersistTimers(): void {
    for (const sessionId of [...this.persistTimers.keys()]) {
      this.cancelPersistTimer(sessionId)
      persistOpenTabs(this, sessionId, this.listForSession(sessionId))
    }
  }

  schedulePersistOpenTabs(sessionId: string): void {
    if (this.disposed || this.persistTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.persistTimers.delete(sessionId)
      if (!this.disposed) persistOpenTabs(this, sessionId, this.listForSession(sessionId))
    }, 250)
    timer.unref?.()
    this.persistTimers.set(sessionId, timer)
  }

  cancelOsrIdleSuspend(tabId: string): void {
    const timer = this.osrIdleTimers.get(tabId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.osrIdleTimers.delete(tabId)
    }
  }

  /** 空闲 OSR 后台标签超过 1.2s 无镜像且加载完毕时停止离屏合成器空转刷帧。 */
  scheduleOsrIdleSuspend(tabId: string, delayMs = 1_200): void {
    if (this.disposed || this.mirrorTabId === tabId) return
    const entry = this.entries.get(tabId)
    if (entry === undefined || entry.render !== 'background' || entry.osrWindow === null) return
    this.cancelOsrIdleSuspend(tabId)
    const timer = setTimeout(() => {
      this.osrIdleTimers.delete(tabId)
      if (this.disposed || this.mirrorTabId === tabId) return
      const current = this.entries.get(tabId)
      if (current === undefined || current.render !== 'background' || current.osrWindow === null) return
      if (current.loading) {
        this.scheduleOsrIdleSuspend(tabId, delayMs)
        return
      }
      const wc = current.osrWindow.webContents as Electron.WebContents & {
        isPainting?: () => boolean
        stopPainting?: () => void
      }
      if (wc.isDestroyed()) return
      if (typeof wc.isPainting === 'function' && wc.isPainting()) {
        wc.stopPainting?.()
      }
    }, delayMs)
    timer.unref?.()
    this.osrIdleTimers.set(tabId, timer)
  }

  /** 唤醒停表的 OSR 后台标签（返回是否刚从停表态恢复）。 */
  ensureTabPainting(tabId: string): boolean {
    const entry = this.entries.get(tabId)
    if (entry === undefined || entry.render !== 'background' || entry.osrWindow === null) return false
    this.cancelOsrIdleSuspend(tabId)
    const wc = entry.osrWindow.webContents
    if (wc.isDestroyed()) return false
    const woke = ensureWebContentsPainting(wc)
    if (this.mirrorTabId !== tabId) this.scheduleOsrIdleSuspend(tabId)
    return woke
  }

  persistOpenTabs(sessionId: string, ordered = this.listForSession(sessionId)): void {
    this.cancelPersistTimer(sessionId)
    persistOpenTabs(this, sessionId, ordered)
  }

  summaries(sessionId: string) {
    return summaries(this, sessionId)
  }

  wirePageEvents(entry: TabViewEntry, sessionName: string): void {
    wireTabPageEvents(this as unknown as TabPageHost, entry, sessionName)
  }

  applyZoom(entry: TabViewEntry): void {
    applyZoom(this, entry)
  }

  updateWindowTitle(): void {
    updateWindowTitle(this)
  }
}
