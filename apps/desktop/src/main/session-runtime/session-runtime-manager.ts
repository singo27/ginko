/**
 * 会话运行态管理器：按 `sessionId` 驻留标签 / 分区钩子 / 全局查找。
 *
 * 权威出处：`docs/design/02-control/control-plane.md`、
 * `docs/design/01-browser/tab-model.md` §4.1。
 * 窗口只绑定 sessionId 并向本管理器借还激活可见标签的 `WebContentsView`。
 */
import type { WebContentsView } from 'electron'
import { GinkoError, IDLE_TAB_MIN_COOLDOWN_MS, limitsFromEnv } from '@ginko/browser-core'
import type {
  BrowserStore,
  ClipboardOriginRegistry,
  Clock,
  Limits,
  SessionRegistry,
  TabRegistry,
} from '@ginko/browser-core'
import { SessionTabRuntime } from './session-tab-runtime'
import type { BoundWindowHost, SessionTabRuntimeDeps, TabViewEntry } from './types'

export type SessionRuntimeHost = {
  store: BrowserStore
  clock: Clock
  sessions: SessionRegistry
  tabs: TabRegistry
  clipboard: ClipboardOriginRegistry
  getElectronSession: (sessionId: string) => Electron.Session
  /** 该身份生效代理 mode（解析失败按非直连处理，避免 WebRTC 泄漏）。 */
  webRtcProxyMode?: (sessionId: string) => string
  keepalive?: { park(view: WebContentsView): void; unpark(view: WebContentsView): void }
  probePreloadPath?: string
  startPageUrl?: (sessionId: string) => string | null
  isStartPageUrl?: (url: string) => boolean
  isInternalPageUrl?: (url: string) => boolean
  isSessionProxyBlocked?: (sessionId: string) => boolean
  errorPageUrl?: (input: { code: number; description: string; url: string }) => string | null
  proxyBlockedPageUrl?: (input: {
    code: number
    description: string
    url: string
    sessionId?: string
    identity?: string
    blocked?: boolean
  }) => string | null
  crashPageUrl?: (input: { reason: string; url: string }) => string | null
  /** 新空白标签建立后聚焦地址栏（壳层焦点指令）。 */
  focusAddressBar?: (sessionId: string) => void
  /** 顶层导航（清理该身份的「仅这次」权限放行）。 */
  onNavigation?: (sessionId: string, url: string) => void
  onDidNavigate?: (sessionId: string, info: { tabId: string; url: string; title: string; isTopLevel: boolean }) => void
  onTitleUpdated?: (sessionId: string, info: { tabId: string; url: string; title: string }) => void
  onSiteFaviconUpdated?: (sessionId: string, origin: string) => void
  onChanged: (sessionId: string) => void
  openInOtherIdentity: (url: string, fromSessionId: string) => void
  openUrlInNewTab: (sessionId: string, url: string, options?: { activate?: boolean }) => void
  invokeHumanCapability?: (capabilityId: string, payload: unknown, windowId: string) => void
  onInternalLink: (sessionId: string, action: string) => void
  onTabActivated: (sessionId: string, tabId: string) => void
  onMirrorFrame: (sessionId: string, tabId: string, image: Electron.NativeImage) => void
  onControlledTabReady: (tabId: string) => void
  onAudit: (event: { type: string; [key: string]: unknown }) => void
  /** 可选覆盖空闲标签水位与回收 TTL（默认读 `tabs.limitsSnapshot` 或 `limitsFromEnv()`）。 */
  limits?: Partial<Pick<Limits, 'MAX_LIVE_IDLE_HUMAN_VIEWS' | 'IDLE_TAB_DISCARD_MS'>>
  /** 隔离探针脏状态判定：返回 `false` 或抛错时跳过回收，严防丢用户输入。 */
  isTabDiscardSafe?: (webContents: Electron.WebContents) => Promise<boolean>
  /** 借出状态机或活跃租约保护判定：返回 `true` 时豁免回收（守 I4）。 */
  isTabBlockedFromDiscard?: (tabId: string) => boolean
  /** 读取会话自定义 UA（供新建或水合 WebContents 应用）。 */
  resolveSessionUserAgent?: (sessionId: string) => string | undefined
  /** 读取全局网页输入拼写检查偏好（缺省 false）。 */
  isSpellcheckEnabled?: () => boolean
  /** 页面控制台消息回调（零 CDP 观测，供 `page_console` 有界环形缓冲）。 */
  onConsoleMessage?: (info: {
    tabId: string
    webContentsId: number
    level: number
    message: string
    line: number
    sourceId: string
    origin: string
  }) => void
  /** 顶层跨域导航通知（清理旧 origin 观测缓冲，防 Grant 跨站点越权）。 */
  onTabOriginChanged?: (webContentsId: number, nextOrigin: string) => void
  /** 标签底层 WebContents 关闭或休眠销毁通知（释放控制台与网络观测缓冲）。 */
  onTabWebContentsDisposed?: (webContentsId: number, tabId: string) => void
  /** 窗口级停靠 DevTools 占用判定：返回 `true` 时豁免空闲休眠回收。 */
  isTabDevToolsOpen?: (tabId: string) => boolean
}

export type FoundTab = {
  sessionId: string
  runtime: SessionTabRuntime
  entry: TabViewEntry
}

/** 按 sessionId 驻留的标签运行态集合。 */
export class SessionRuntimeManager {
  private readonly runtimes = new Map<string, SessionTabRuntime>()
  private readonly tabToRuntime = new Map<string, SessionTabRuntime>()
  private readonly host: SessionRuntimeHost
  private readonly idleSweepTimer: NodeJS.Timeout
  private sweepTail: Promise<void> = Promise.resolve()
  private shutdownDone = false

  constructor(host: SessionRuntimeHost) {
    this.host = host
    this.idleSweepTimer = setInterval(() => {
      void this.sweepIdleHumanTabs()
    }, 60_000)
    this.idleSweepTimer.unref?.()
  }

  /** 惰性取得（必要时创建）某身份的标签运行态。 */
  ensure(sessionId: string): SessionTabRuntime {
    const existing = this.runtimes.get(sessionId)
    if (existing !== undefined) return existing
    this.host.sessions.get(sessionId)
    const runtime: SessionTabRuntime = new SessionTabRuntime(
      this.runtimeDeps(sessionId, (): SessionTabRuntime => runtime),
    )
    this.runtimes.set(sessionId, runtime)
    return runtime
  }

  get(sessionId: string): SessionTabRuntime | null {
    return this.runtimes.get(sessionId) ?? null
  }

  /** 全局按 tabId 查找（O(1) 索引命中，自愈回退零异常栈构造）。 */
  findTab(tabId: string): FoundTab | null {
    const indexed = this.tabToRuntime.get(tabId)
    if (indexed !== undefined) {
      if (!indexed.disposed) {
        const entry = indexed.peekEntry(tabId)
        if (entry !== undefined) return { sessionId: indexed.sessionId, runtime: indexed, entry }
      }
      this.tabToRuntime.delete(tabId)
    }
    for (const [sessionId, runtime] of this.runtimes) {
      const entry = runtime.peekEntry(tabId)
      if (entry !== undefined) {
        this.tabToRuntime.set(tabId, runtime)
        return { sessionId, runtime, entry }
      }
    }
    return null
  }

  webContentsFor(tabId: string): Electron.WebContents {
    const found = this.findTab(tabId)
    if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${tabId}`)
    return found.runtime.webContentsFor(tabId)
  }

  /**
   * 窗口绑定到 sessionId 时挂载当前激活可见标签。
   * 先 `keepalive.unpark` 再 `attachPage`。
   */
  acquireActiveView(sessionId: string, bound: BoundWindowHost): WebContentsView | null {
    const runtime = this.ensure(sessionId)
    return runtime.attachActiveToWindow(bound)
  }

  /**
   * 窗口切走身份或关闭：先 `detachPage`，受控可见标签进保活。
   * 不销毁其他身份、不销毁后台 OSR / 借出标签。
   */
  releaseWindowViews(bound: BoundWindowHost, sessionId: string | null): void {
    if (sessionId === null) {
      bound.detachPage()
      return
    }
    const runtime = this.runtimes.get(sessionId)
    if (runtime === undefined) {
      bound.detachPage()
      return
    }
    if (runtime.boundWindowId === bound.windowId || runtime.boundWindowId === null) {
      runtime.releaseFromWindow()
      void this.sweepIdleHumanTabs()
      return
    }
    bound.detachPage()
  }

  persistSession(sessionId: string): void {
    this.runtimes.get(sessionId)?.persistOpenTabs(sessionId)
  }

  persistAll(): void {
    for (const [sessionId, runtime] of this.runtimes) runtime.persistOpenTabs(sessionId)
  }

  /** 窗口关闭 / 切走身份后：该会话全部标签静音（视图仍保活，但不该在没有窗口时出声）。 */
  silenceSession(sessionId: string): void {
    const runtime = this.runtimes.get(sessionId)
    if (runtime === undefined) return
    for (const entry of runtime.list()) {
      if (entry.view === null && entry.osrWindow === null) continue
      try {
        runtime.webContentsFor(entry.tabId).setAudioMuted(true)
      } catch {
        // 视图可能已销毁
      }
    }
  }

  /** 删除身份：全量销毁该会话标签与 OSR。 */
  destroySession(sessionId: string): void {
    const runtime = this.runtimes.get(sessionId)
    if (runtime === undefined) return
    runtime.destroy()
    this.runtimes.delete(sessionId)
  }

  /** 应用退出：持久化全部人标签栈后销毁运行态。 */
  shutdown(): void {
    this.shutdownDone = true
    clearInterval(this.idleSweepTimer)
    this.persistAll()
    for (const runtime of this.runtimes.values()) runtime.destroy()
    this.runtimes.clear()
    this.tabToRuntime.clear()
  }

  allRuntimes(): SessionTabRuntime[] {
    return [...this.runtimes.values()]
  }

  /** 按全局空闲水位（`MAX_LIVE_IDLE_HUMAN_VIEWS`）与静默 TTL（`IDLE_TAB_DISCARD_MS`）双闸门安全回收空闲人类标签视图。 */
  async sweepIdleHumanTabs(now = this.host.clock.now()): Promise<number> {
    const run = async (): Promise<number> => {
      if (this.shutdownDone) return 0
      return this.runSweepIdleHumanTabs(now)
    }
    const task = this.sweepTail.then(run, run)
    this.sweepTail = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  private maybeSweepOverWatermark(): void {
    if (this.shutdownDone) return
    if (this.countLiveIdleHumanViews() > this.resolveIdleLimits().maxLiveIdleHumanViews) {
      void this.sweepIdleHumanTabs()
    }
  }

  private resolveIdleLimits(): { maxLiveIdleHumanViews: number; idleTabDiscardMs: number } {
    const envLimits = limitsFromEnv()
    const snapshot = (
      this.host.tabs as {
        limitsSnapshot?: Partial<Pick<Limits, 'MAX_LIVE_IDLE_HUMAN_VIEWS' | 'IDLE_TAB_DISCARD_MS'>>
      }
    ).limitsSnapshot
    return {
      maxLiveIdleHumanViews:
        this.host.limits?.MAX_LIVE_IDLE_HUMAN_VIEWS ??
        snapshot?.MAX_LIVE_IDLE_HUMAN_VIEWS ??
        envLimits.MAX_LIVE_IDLE_HUMAN_VIEWS,
      idleTabDiscardMs:
        this.host.limits?.IDLE_TAB_DISCARD_MS ?? snapshot?.IDLE_TAB_DISCARD_MS ?? envLimits.IDLE_TAB_DISCARD_MS,
    }
  }

  private isBlockedFromDiscard(tabId: string): boolean {
    if (this.host.isTabBlockedFromDiscard !== undefined) {
      return this.host.isTabBlockedFromDiscard(tabId)
    }
    try {
      return this.host.tabs.get(tabId).lend !== undefined
    } catch {
      return true
    }
  }

  private countLiveIdleHumanViews(): number {
    let count = 0
    for (const runtime of this.runtimes.values()) {
      if (runtime.disposed) continue
      for (const entry of runtime.list()) {
        if (entry.owner !== 'human' || entry.render !== 'visible' || entry.view === null) continue
        if (runtime.boundWindow !== null && runtime.activeTabId === entry.tabId) continue
        if (this.isBlockedFromDiscard(entry.tabId)) continue
        count += 1
      }
    }
    return count
  }

  private isExemptFromDiscard(runtime: SessionTabRuntime, entry: TabViewEntry, now: number): boolean {
    if (runtime.disposed || runtime.peekEntry(entry.tabId) !== entry) return true
    if (entry.owner !== 'human' || entry.render !== 'visible' || entry.view === null) return true
    // 豁免 1：任意绑定窗口运行态的当前激活标签（含窗口临时切到数据 / 设置视图期）。
    if (runtime.boundWindow !== null && runtime.activeTabId === entry.tabId) return true
    // 豁免 2：处于借出流程（requested/active/suspended/reclaiming）或持有活跃租约（I4）。
    if (this.isBlockedFromDiscard(entry.tabId)) return true
    // 豁免 3：正在发声或正在加载。
    if (entry.audible || entry.loading) return true
    // 豁免 4：固定标签。
    if (entry.pinned) return true
    // 豁免 5：正在打开开发者工具（含窗内停靠与独立窗）的标签，避免后台查资料时丢失调试现场。
    if (this.host.isTabDevToolsOpen?.(entry.tabId) === true) return true
    try {
      if (entry.view.webContents.isDevToolsOpened?.() === true) return true
    } catch {
      // webContents 已销毁时按非豁免处理
    }
    // 豁免 6：60 秒最短空闲冷却期。
    const lastActiveAt = entry.lastActiveAt ?? entry.createdAt
    if (now - lastActiveAt < IDLE_TAB_MIN_COOLDOWN_MS) return true
    return false
  }

  private async runSweepIdleHumanTabs(now: number): Promise<number> {
    const { maxLiveIdleHumanViews, idleTabDiscardMs } = this.resolveIdleLimits()
    const candidates: Array<{ runtime: SessionTabRuntime; entry: TabViewEntry; lastActiveAt: number }> = []
    for (const runtime of this.runtimes.values()) {
      if (runtime.disposed) continue
      for (const entry of runtime.list()) {
        if (this.isExemptFromDiscard(runtime, entry, now)) continue
        candidates.push({ runtime, entry, lastActiveAt: entry.lastActiveAt ?? entry.createdAt })
      }
    }
    candidates.sort((a, b) => a.lastActiveAt - b.lastActiveAt)

    let discarded = 0
    for (const { runtime, entry } of candidates) {
      if (this.shutdownDone) break
      const lastActiveBefore = entry.lastActiveAt ?? entry.createdAt
      const overWatermark = this.countLiveIdleHumanViews() > maxLiveIdleHumanViews
      const expiredTtl = now - lastActiveBefore >= idleTabDiscardMs
      if (!overWatermark && !expiredTtl) continue
      if (entry.view === null) continue

      let safe = false
      try {
        safe = this.host.isTabDiscardSafe ? await this.host.isTabDiscardSafe(entry.view.webContents) : true
      } catch {
        safe = false
      }
      if (!safe) continue

      // 异步探针检查期间标签可能已被人点开、借出、固定或重新导航，必须重验豁免与水位。
      const afterNow = Math.max(now, this.host.clock.now())
      if ((entry.lastActiveAt ?? entry.createdAt) !== lastActiveBefore) continue
      if (this.isExemptFromDiscard(runtime, entry, afterNow)) continue
      const stillOverWatermark = this.countLiveIdleHumanViews() > maxLiveIdleHumanViews
      const stillExpiredTtl = afterNow - (entry.lastActiveAt ?? entry.createdAt) >= idleTabDiscardMs
      if (!stillOverWatermark && !stillExpiredTtl) continue

      if (runtime.discardHumanTab(entry.tabId)) {
        discarded += 1
      }
    }
    return discarded
  }

  private runtimeDeps(sessionId: string, getRuntime: () => SessionTabRuntime): SessionTabRuntimeDeps {
    const host = this.host
    const deps: SessionTabRuntimeDeps = {
      sessionId,
      store: host.store,
      clock: host.clock,
      sessions: host.sessions,
      tabs: host.tabs,
      clipboard: host.clipboard,
      getElectronSession: host.getElectronSession,
      onChanged: () => host.onChanged(sessionId),
      openInOtherIdentity: host.openInOtherIdentity,
      openUrlInNewTab: host.openUrlInNewTab,
      ...(host.invokeHumanCapability !== undefined ? { invokeHumanCapability: host.invokeHumanCapability } : {}),
      onInternalLink: (action) => host.onInternalLink(sessionId, action),
      ...(host.focusAddressBar !== undefined ? { focusAddressBar: () => host.focusAddressBar?.(sessionId) } : {}),
      ...(host.onNavigation !== undefined
        ? { onNavigation: (url: string) => host.onNavigation?.(sessionId, url) }
        : {}),
      ...(host.onDidNavigate !== undefined
        ? {
            onDidNavigate: (info: { tabId: string; url: string; title: string; isTopLevel: boolean }) =>
              host.onDidNavigate?.(sessionId, info),
          }
        : {}),
      ...(host.onTitleUpdated !== undefined
        ? {
            onTitleUpdated: (info: { tabId: string; url: string; title: string }) =>
              host.onTitleUpdated?.(sessionId, info),
          }
        : {}),
      ...(host.onSiteFaviconUpdated !== undefined
        ? {
            onSiteFaviconUpdated: (origin: string) => host.onSiteFaviconUpdated?.(sessionId, origin),
          }
        : {}),
      onTabActivated: (tabId) => host.onTabActivated(sessionId, tabId),
      onMirrorFrame: (tabId, image) => host.onMirrorFrame(sessionId, tabId, image),
      onControlledTabReady: host.onControlledTabReady,
      onAudit: host.onAudit,
    }
    if (host.keepalive !== undefined) deps.keepalive = host.keepalive
    if (host.probePreloadPath !== undefined) deps.probePreloadPath = host.probePreloadPath
    if (host.startPageUrl !== undefined) deps.startPageUrl = host.startPageUrl
    if (host.isStartPageUrl !== undefined) deps.isStartPageUrl = host.isStartPageUrl
    if (host.isInternalPageUrl !== undefined) deps.isInternalPageUrl = host.isInternalPageUrl
    if (host.isSessionProxyBlocked !== undefined) deps.isSessionProxyBlocked = host.isSessionProxyBlocked
    if (host.errorPageUrl !== undefined) deps.errorPageUrl = host.errorPageUrl
    if (host.proxyBlockedPageUrl !== undefined) deps.proxyBlockedPageUrl = host.proxyBlockedPageUrl
    if (host.crashPageUrl !== undefined) deps.crashPageUrl = host.crashPageUrl
    if (host.webRtcProxyMode !== undefined) deps.webRtcProxyMode = host.webRtcProxyMode
    if (host.resolveSessionUserAgent !== undefined) deps.resolveSessionUserAgent = host.resolveSessionUserAgent
    if (host.isSpellcheckEnabled !== undefined) deps.isSpellcheckEnabled = host.isSpellcheckEnabled
    if (host.onConsoleMessage !== undefined) deps.onConsoleMessage = host.onConsoleMessage
    if (host.onTabOriginChanged !== undefined) deps.onTabOriginChanged = host.onTabOriginChanged
    if (host.onTabWebContentsDisposed !== undefined) deps.onTabWebContentsDisposed = host.onTabWebContentsDisposed
    deps.onIdlePoolChanged = () => this.maybeSweepOverWatermark()
    deps.onTabRegistered = (tabId) => {
      this.tabToRuntime.set(tabId, getRuntime())
    }
    deps.onTabUnregistered = (tabId) => {
      if (this.tabToRuntime.get(tabId) === getRuntime()) {
        this.tabToRuntime.delete(tabId)
      }
    }
    return deps
  }
}
