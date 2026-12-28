/**
 * 零 CDP 分区网络活动追踪器（决策 `0060`）。
 *
 * 纪律（`security.md` I12 / S3）：
 * - 仅挂载非阻塞 `onSendHeaders` / `onCompleted` / `onErrorOccurred`，**绝不触碰 `onBeforeRequest`**
 *   （`onBeforeRequest` 归 `adapters/partition.ts` 的 S3 导航白名单独占，Electron 同 hook 后注册会静默覆盖前监听）；
 * - 零 CDP 附着：可在未借出人标签上精确判断真实 `networkidle`；
 * - 忽略长连接（WebSocket / SSE `text/event-stream`）与非业务噪声（`image`/`font`/`media`/`ping`/`cspReport`），
 *   并按 `NETWORK_IDLE_STALE_REQUEST_MS` 自动淘汰陈旧在途记录，防死锁。
 */
import { NETWORK_IDLE_QUIET_MS, NETWORK_IDLE_STALE_REQUEST_MS, type Clock } from '@ginko/browser-core'
import type { PageNetworkEntry } from '@ginko/desktop-contracts'

export type WebRequestStartDetails = {
  id: number
  webContentsId?: number
  url?: string
  method?: string
  resourceType?: string
  requestHeaders?: Record<string, string | string[]>
}

export type WebRequestResponseDetails = {
  id: number
  webContentsId?: number
  statusCode?: number
  responseHeaders?: Record<string, string | string[]>
}

export type WebRequestEndDetails = {
  id: number
  webContentsId?: number
  url?: string
  method?: string
  resourceType?: string
  statusCode?: number
  error?: string
}

export type WebRequestLike = {
  onSendHeaders?: (listener: ((details: WebRequestStartDetails) => void) | null) => void
  onResponseStarted?: (listener: ((details: WebRequestResponseDetails) => void) | null) => void
  onCompleted?: (listener: ((details: WebRequestEndDetails) => void) | null) => void
  onErrorOccurred?: (listener: ((details: WebRequestEndDetails) => void) | null) => void
}

export type WebRequestSessionLike = {
  webRequest?: WebRequestLike
}

export type NetworkActivityTrackerOptions = {
  clock: Clock
  staleRequestMs?: number
}

type InflightRequestMeta = {
  startedAt: number
  url: string
  method: string
  resourceType: string
  documentOrigin: string
}

type BufferedNetworkEntry = PageNetworkEntry & {
  documentOrigin: string
}

type TabNetworkState = {
  inflight: Map<number, number>
  meta: Map<number, InflightRequestMeta>
  history: BufferedNetworkEntry[]
  currentOrigin: string
  lastActivityAt: number
}

const MAX_NETWORK_HISTORY_PER_TAB = 200
const MAX_NETWORK_URL_CHARS = 512
const SENSITIVE_QUERY_WORD_RE =
  /(?:^|[_-])(token|key|secret|pass|password|pwd|auth|authorization|code|session|sid|ticket|sig|signature|jwt|cookie|credential|apikey|access|refresh|csrf|xsrf|nonce|otp|pin|private)(?:$|[_-])/i
const SENSITIVE_VALUE_RE =
  /(?:\bBearer\s+\S|\bginko_pat_[A-Za-z0-9_-]{6,}|\b(?:sk|pk|ghp|gho|xoxb|xoxp)[-_][A-Za-z0-9_-]{10,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,})/i
const PATH_TOKEN_RE =
  /(?:\bginko_pat_[A-Za-z0-9_-]{6,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,})/g

function isSensitiveQueryKey(rawKey: string): boolean {
  const splitCamel = rawKey.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return SENSITIVE_QUERY_WORD_RE.test(splitCamel)
}

function safeHttpOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : ''
  } catch {
    return ''
  }
}

/** 脱敏网络 URL（守 S1/I20）：剥离 userinfo 与 hash，脱敏驼峰/下划线敏感查询参、凭据值与路径令牌。 */
export function redactNetworkUrl(rawUrl: string): string {
  if (rawUrl === '') return ''
  try {
    const parsed = new URL(rawUrl)
    parsed.username = ''
    parsed.password = ''
    parsed.hash = ''
    if (PATH_TOKEN_RE.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(PATH_TOKEN_RE, '[REDACTED]')
    }
    PATH_TOKEN_RE.lastIndex = 0
    for (const [key, value] of [...parsed.searchParams.entries()]) {
      if (isSensitiveQueryKey(key) || value.length > 64 || SENSITIVE_VALUE_RE.test(value)) {
        parsed.searchParams.set(key, '[REDACTED]')
      }
    }
    const serialized = parsed.toString()
    return serialized.length > MAX_NETWORK_URL_CHARS ? `${serialized.slice(0, MAX_NETWORK_URL_CHARS)}…` : serialized
  } catch {
    const stripped = (rawUrl.split('#')[0] ?? rawUrl)
      .replace(/(\/\/)[^/\s@]+@/g, '$1[REDACTED]@')
      .replace(PATH_TOKEN_RE, '[REDACTED]')
      .replace(/([?&])([^=&\s]+)=([^&\s]*)/g, (full, sep: string, key: string, val: string) =>
        isSensitiveQueryKey(key) || val.length > 64 || SENSITIVE_VALUE_RE.test(val) ? `${sep}${key}=[REDACTED]` : full,
      )
    return stripped.length > MAX_NETWORK_URL_CHARS ? `${stripped.slice(0, MAX_NETWORK_URL_CHARS)}…` : stripped
  }
}

const TRACKED_RESOURCE_TYPES = new Set<string>(['mainFrame', 'subFrame', 'xhr', 'script', 'stylesheet', 'other'])

function hasEventStreamHeader(headers: Record<string, string | string[]> | undefined, headerName: string): boolean {
  if (headers === undefined) return false
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== headerName) continue
    const raw = Array.isArray(value) ? value.join(',') : value
    if (raw.toLowerCase().includes('text/event-stream')) return true
  }
  return false
}

const MAX_TRACKED_TABS = 256

type IdleWaiter = {
  quietMs: number
  timer: ReturnType<typeof setTimeout> | null
  resolve: (idle: boolean) => void
  cleanup: () => void
}

export class NetworkActivityTracker {
  private readonly clock: Clock
  private readonly staleRequestMs: number
  private readonly attachedSessions = new WeakSet<object>()
  private readonly attachedWebRequests = new Set<WebRequestLike>()
  private readonly tabs = new Map<number, TabNetworkState>()
  /** `requestId -> webContentsId` 反向索引：即使 `onErrorOccurred` 缺失 `webContentsId` 也能及时清理。 */
  private readonly requestToTab = new Map<number, number>()
  private readonly idleWaiters = new Map<number, Set<IdleWaiter>>()
  private readonly settledListeners = new Set<(details: WebRequestEndDetails, isError: boolean) => void>()

  constructor(options: NetworkActivityTrackerOptions) {
    this.clock = options.clock
    this.staleRequestMs = options.staleRequestMs ?? NETWORK_IDLE_STALE_REQUEST_MS
  }

  /**
   * 幂等挂载分区 `webRequest` 非阻塞监听。
   * 返回 `true` 表示该分区已被本追踪器监听；返回 `false` 表示缺少 `webRequest` 接口（如精简测试桩）。
   */
  attachSession(session: WebRequestSessionLike | null | undefined): boolean {
    if (session === null || session === undefined || typeof session !== 'object') return false
    const webRequest = session.webRequest
    if (
      webRequest === undefined ||
      typeof webRequest.onSendHeaders !== 'function' ||
      typeof webRequest.onCompleted !== 'function' ||
      typeof webRequest.onErrorOccurred !== 'function'
    ) {
      return false
    }
    if (this.attachedSessions.has(session)) return true
    this.attachedSessions.add(session)
    this.attachedWebRequests.add(webRequest)

    webRequest.onSendHeaders((details) => this.handleRequestStart(details))
    if (typeof webRequest.onResponseStarted === 'function') {
      webRequest.onResponseStarted((details) => this.handleResponseStarted(details))
    }
    webRequest.onCompleted((details) => this.handleRequestEnd(details, false))
    webRequest.onErrorOccurred((details) => this.handleRequestEnd(details, true))
    return true
  }

  /** 解除指定分区的 `webRequest` 非阻塞监听，避免已删会话保留强引用。 */
  detachSession(session: WebRequestSessionLike | null | undefined): void {
    if (session === null || session === undefined || typeof session !== 'object') return
    const webRequest = session.webRequest
    if (webRequest === undefined || !this.attachedWebRequests.has(webRequest)) return
    this.detachWebRequest(webRequest)
    this.attachedSessions.delete(session)
  }

  /**
   * 检查指定 `webContentsId` 当前是否无活跃追踪请求且已连续静默满 `quietMs`。
   * 会自动淘汰超过 `staleRequestMs` 的悬挂请求。
   */
  isIdle(webContentsId: number, quietMs = NETWORK_IDLE_QUIET_MS, now = this.clock.now()): boolean {
    const state = this.tabs.get(webContentsId)
    if (state === undefined) return true
    this.pruneStale(state, now)
    if (state.inflight.size > 0) return false
    return state.lastActivityAt === 0 || now - state.lastActivityAt >= quietMs
  }

  /** 顶层文档 origin 切换时清掉上一站点请求历史（防跨域 Grant 越权读取）。 */
  setTabOrigin(webContentsId: number, origin: string): void {
    let state = this.tabs.get(webContentsId)
    if (state === undefined) {
      if (origin === '') return
      if (this.tabs.size >= MAX_TRACKED_TABS) {
        this.evictIdleTabs(this.clock.now())
      }
      state = { inflight: new Map(), meta: new Map(), history: [], currentOrigin: origin, lastActivityAt: 0 }
      this.tabs.set(webContentsId, state)
      return
    }
    if (state.currentOrigin !== '' && origin !== state.currentOrigin) {
      state.history = state.history.filter((entry) => entry.documentOrigin === origin)
    }
    state.currentOrigin = origin
  }

  /** 返回指定标签近期网络请求摘要（按时间正序，零 Cookie/Header/Body，URL 敏感参已脱敏）。 */
  listRecentRequests(
    webContentsId: number,
    filter: {
      status?: 'all' | 'failed' | 'slow'
      limit?: number
      sinceTs?: number
      slowThresholdMs?: number
      /** 传入时仅返回该顶层文档 origin 下产生的请求，防止跨站点历史泄漏。 */
      expectedOrigin?: string
    } = {},
  ): { entries: PageNetworkEntry[]; totalBuffered: number; truncated: boolean } {
    const state = this.tabs.get(webContentsId)
    if (state === undefined || state.history.length === 0) {
      return { entries: [], totalBuffered: 0, truncated: false }
    }
    const statusMode = filter.status ?? 'all'
    const slowMs = filter.slowThresholdMs ?? 1_000
    const sinceTs = filter.sinceTs ?? 0
    const limit = Math.max(1, Math.min(MAX_NETWORK_HISTORY_PER_TAB, Math.floor(filter.limit ?? 50)))
    const scoped =
      filter.expectedOrigin !== undefined
        ? state.history.filter((entry) => entry.documentOrigin === filter.expectedOrigin)
        : state.history
    const matched = scoped.filter((entry) => {
      if (sinceTs > 0 && entry.startedAt < sinceTs) return false
      if (statusMode === 'failed') return entry.failed
      if (statusMode === 'slow') return entry.durationMs >= slowMs
      return true
    })
    const truncated = matched.length > limit
    const slice = truncated ? matched.slice(matched.length - limit) : matched
    const entries: PageNetworkEntry[] = slice.map(({ documentOrigin: _origin, ...rest }) => rest)
    return { entries, totalBuffered: scoped.length, truncated }
  }

  /** 返回当前指定标签仍在途的追踪请求数（自动清理陈旧条目）。 */
  inFlightCount(webContentsId: number, now = this.clock.now()): number {
    const state = this.tabs.get(webContentsId)
    if (state === undefined) return 0
    this.pruneStale(state, now)
    return state.inflight.size
  }

  /**
   * 事件驱动等待指定 `webContentsId` 达成连续 `quietMs` 网络静默（0019 §2.4）：
   * - 已满足静默时立即返回 `true`；
   * - 在途归零后按精确剩余 `quietMs` 单次定时唤醒，新请求到达时自动撤回重排；
   * - 超过 `budgetMs` 或收到 `signal` 取消时返回 `false`，零 80ms 轮询抖动。
   */
  waitForIdle(
    webContentsId: number,
    quietMs = NETWORK_IDLE_QUIET_MS,
    budgetMs = NETWORK_IDLE_STALE_REQUEST_MS,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false)
    const now = this.clock.now()
    if (this.isIdle(webContentsId, quietMs, now)) return Promise.resolve(true)
    if (budgetMs <= 0) return Promise.resolve(false)

    return new Promise<boolean>((resolve) => {
      let settled = false
      const waiter: IdleWaiter = {
        quietMs,
        timer: null,
        resolve: (ok) => {
          if (settled) return
          settled = true
          waiter.cleanup()
          resolve(ok)
        },
        cleanup: () => {
          if (waiter.timer !== null) {
            clearTimeout(waiter.timer)
            waiter.timer = null
          }
          clearTimeout(deadlineTimer)
          if (signal !== undefined) signal.removeEventListener('abort', onAbort)
          const set = this.idleWaiters.get(webContentsId)
          if (set !== undefined) {
            set.delete(waiter)
            if (set.size === 0) this.idleWaiters.delete(webContentsId)
          }
        },
      }
      const onAbort = () => waiter.resolve(false)
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      const deadlineTimer = setTimeout(
        () => {
          if (this.isIdle(webContentsId, quietMs)) waiter.resolve(true)
          else waiter.resolve(false)
        },
        Math.max(1, Math.floor(budgetMs)),
      )
      deadlineTimer.unref?.()

      let set = this.idleWaiters.get(webContentsId)
      if (set === undefined) {
        set = new Set()
        this.idleWaiters.set(webContentsId, set)
      }
      set.add(waiter)
      this.rescheduleWaiter(webContentsId, waiter, this.clock.now())
    })
  }

  private rescheduleTabWaiters(webContentsId: number, now: number): void {
    const set = this.idleWaiters.get(webContentsId)
    if (set === undefined) return
    for (const waiter of [...set]) {
      this.rescheduleWaiter(webContentsId, waiter, now)
    }
  }

  private rescheduleWaiter(webContentsId: number, waiter: IdleWaiter, now: number): void {
    if (waiter.timer !== null) {
      clearTimeout(waiter.timer)
      waiter.timer = null
    }
    const state = this.tabs.get(webContentsId)
    if (state === undefined) {
      waiter.resolve(true)
      return
    }
    this.pruneStale(state, now)
    if (state.inflight.size > 0) {
      // 有在途请求：挂陈旧请求超时的兜底重查定时器，正常请求结束时由 handleRequestEnd 立即重排
      const oldest = Math.min(...state.inflight.values())
      const staleDelay = Math.max(10, this.staleRequestMs - (now - oldest) + 2)
      waiter.timer = setTimeout(() => {
        waiter.timer = null
        this.rescheduleWaiter(webContentsId, waiter, this.clock.now())
      }, staleDelay)
      waiter.timer.unref?.()
      return
    }
    const elapsed = state.lastActivityAt === 0 ? waiter.quietMs : now - state.lastActivityAt
    if (elapsed >= waiter.quietMs) {
      waiter.resolve(true)
      return
    }
    const remainingQuiet = Math.max(1, waiter.quietMs - elapsed)
    waiter.timer = setTimeout(() => {
      waiter.timer = null
      if (this.isIdle(webContentsId, waiter.quietMs)) waiter.resolve(true)
      else this.rescheduleWaiter(webContentsId, waiter, this.clock.now())
    }, remainingQuiet)
    waiter.timer.unref?.()
  }

  /** 订阅 `onCompleted` / `onErrorOccurred` 终态回调（覆盖无 `webContentsId` 的 Worker/SW 请求，供写锁释放）。 */
  onRequestSettled(listener: (details: WebRequestEndDetails, isError: boolean) => void): () => void {
    this.settledListeners.add(listener)
    return () => {
      this.settledListeners.delete(listener)
    }
  }

  clearTab(webContentsId: number): void {
    const state = this.tabs.get(webContentsId)
    if (state !== undefined) {
      for (const reqId of state.inflight.keys()) {
        this.requestToTab.delete(reqId)
      }
      for (const reqId of state.meta.keys()) {
        this.requestToTab.delete(reqId)
      }
      this.tabs.delete(webContentsId)
    }
    this.rescheduleTabWaiters(webContentsId, this.clock.now())
  }

  clear(): void {
    for (const webRequest of [...this.attachedWebRequests]) {
      this.detachWebRequest(webRequest)
    }
    this.tabs.clear()
    this.requestToTab.clear()
    for (const set of [...this.idleWaiters.values()]) {
      for (const waiter of [...set]) waiter.resolve(false)
    }
    this.idleWaiters.clear()
    this.settledListeners.clear()
  }

  private detachWebRequest(webRequest: WebRequestLike): void {
    this.attachedWebRequests.delete(webRequest)
    try {
      webRequest.onSendHeaders?.(null)
      webRequest.onResponseStarted?.(null)
      webRequest.onCompleted?.(null)
      webRequest.onErrorOccurred?.(null)
    } catch {
      // session 已销毁时忽略
    }
  }

  private handleRequestStart(details: WebRequestStartDetails): void {
    if (typeof details.webContentsId !== 'number') return
    const now = this.clock.now()
    let state = this.tabs.get(details.webContentsId)
    if (state === undefined) {
      if (this.tabs.size >= MAX_TRACKED_TABS) {
        this.evictIdleTabs(now)
      }
      state = { inflight: new Map(), meta: new Map(), history: [], currentOrigin: '', lastActivityAt: 0 }
      this.tabs.set(details.webContentsId, state)
    } else if (state.inflight.size >= 64) {
      this.pruneStale(state, now)
    }
    // BR-SR1：不得在导航提交（did-navigate -> setTabOrigin）前根据 mainFrame 的 onSendHeaders
    // 投机改写 state.currentOrigin，否则 204/下载等未提交导航会污染仍在运行的旧页 XHR 归属。
    const requestDocumentOrigin =
      details.resourceType === 'mainFrame' && details.url !== undefined && details.url !== ''
        ? safeHttpOrigin(details.url) || state.currentOrigin
        : state.currentOrigin
    if (details.url !== undefined && details.url !== '') {
      state.meta.set(details.id, {
        startedAt: now,
        url: redactNetworkUrl(details.url),
        method: (details.method ?? 'GET').toUpperCase(),
        resourceType: details.resourceType ?? 'other',
        documentOrigin: requestDocumentOrigin,
      })
      if (state.meta.size > MAX_NETWORK_HISTORY_PER_TAB) {
        const oldestKey = state.meta.keys().next().value
        if (oldestKey !== undefined) {
          state.meta.delete(oldestKey)
          if (!state.inflight.has(oldestKey)) this.requestToTab.delete(oldestKey)
        }
      }
      this.requestToTab.set(details.id, details.webContentsId)
    }
    if (details.resourceType !== undefined && !TRACKED_RESOURCE_TYPES.has(details.resourceType)) return
    if (hasEventStreamHeader(details.requestHeaders, 'accept')) return

    state.inflight.set(details.id, now)
    this.requestToTab.set(details.id, details.webContentsId)
    state.lastActivityAt = now
    this.rescheduleTabWaiters(details.webContentsId, now)
  }

  private handleResponseStarted(details: WebRequestResponseDetails): void {
    // `fetch()` 发起的 SSE 流通常发 `Accept: */*`，需按响应头 `Content-Type: text/event-stream` 剔除在途追踪
    if (!hasEventStreamHeader(details.responseHeaders, 'content-type')) return
    this.handleRequestEnd(details, false, true)
  }

  private handleRequestEnd(details: WebRequestEndDetails, isError = false, skipHistory = false): void {
    if (!skipHistory && this.settledListeners.size > 0) {
      for (const listener of [...this.settledListeners]) {
        try {
          listener(details, isError)
        } catch {
          // 隔离外部终态回调异常，不打断网络追踪
        }
      }
    }
    const tabId = typeof details.webContentsId === 'number' ? details.webContentsId : this.requestToTab.get(details.id)
    this.requestToTab.delete(details.id)
    if (tabId === undefined) return
    const state = this.tabs.get(tabId)
    if (state === undefined) return
    const now = this.clock.now()
    const meta = state.meta.get(details.id)
    state.meta.delete(details.id)
    if (!skipHistory && (meta !== undefined || (details.url !== undefined && details.url !== ''))) {
      const statusCode = typeof details.statusCode === 'number' ? details.statusCode : null
      const failed = isError || (statusCode !== null && statusCode >= 400)
      const startedAt = meta?.startedAt ?? now
      const entry: BufferedNetworkEntry = {
        method: meta?.method ?? (details.method ?? 'GET').toUpperCase(),
        url: meta?.url ?? redactNetworkUrl(details.url ?? ''),
        resourceType: meta?.resourceType ?? details.resourceType ?? 'other',
        statusCode,
        failed,
        ...(isError && typeof details.error === 'string' && details.error !== ''
          ? { error: details.error.slice(0, 160) }
          : {}),
        durationMs: Math.max(0, now - startedAt),
        startedAt,
        documentOrigin: meta?.documentOrigin ?? state.currentOrigin,
      }
      state.history.push(entry)
      if (state.history.length > MAX_NETWORK_HISTORY_PER_TAB) {
        state.history.splice(0, state.history.length - MAX_NETWORK_HISTORY_PER_TAB)
      }
    }
    if (state.inflight.delete(details.id)) {
      state.lastActivityAt = now
      this.rescheduleTabWaiters(tabId, now)
    }
  }

  private pruneStale(state: TabNetworkState, now: number): void {
    for (const [requestId, startedAt] of state.inflight) {
      if (now - startedAt > this.staleRequestMs) {
        state.inflight.delete(requestId)
        this.requestToTab.delete(requestId)
      }
    }
    for (const [requestId, meta] of state.meta) {
      if (now - meta.startedAt > this.staleRequestMs && !state.inflight.has(requestId)) {
        state.meta.delete(requestId)
        this.requestToTab.delete(requestId)
      }
    }
  }

  private evictIdleTabs(now: number): void {
    for (const [wcId, state] of this.tabs) {
      this.pruneStale(state, now)
      if (state.inflight.size === 0 && now - state.lastActivityAt > this.staleRequestMs) {
        for (const reqId of state.meta.keys()) {
          this.requestToTab.delete(reqId)
        }
        this.tabs.delete(wcId)
      }
    }
  }
}

/**
 * 匹配 `page_wait` 的 `until.url` 条件（决策 `0060`）：
 * - 不含 `*` 时走纯子串包含；
 * - 含 `*` 时按分段 `indexOf` 线性匹配（零回溯，防 ReDoS）；以协议或 `*` 开头时全串锚定，否则子串匹配。
 */
export function matchesWaitUrl(currentUrl: string, pattern: string): boolean {
  if (pattern === '') return true
  if (!pattern.includes('*')) return currentUrl.includes(pattern)
  const anchored = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(pattern) || pattern.startsWith('*')
  const segments = pattern.split('*')
  let pos = 0
  if (anchored) {
    const first = segments[0] ?? ''
    if (first !== '') {
      if (!currentUrl.startsWith(first)) return false
      pos = first.length
    }
    const lastIndex = segments.length - 1
    for (let i = 1; i < lastIndex; i += 1) {
      const seg = segments[i] ?? ''
      if (seg === '') continue
      const idx = currentUrl.indexOf(seg, pos)
      if (idx === -1) return false
      pos = idx + seg.length
    }
    const last = segments[lastIndex] ?? ''
    if (last !== '') {
      return currentUrl.length - last.length >= pos && currentUrl.endsWith(last)
    }
    return true
  }
  for (const seg of segments) {
    if (seg === '') continue
    const idx = currentUrl.indexOf(seg, pos)
    if (idx === -1) return false
    pos = idx + seg.length
  }
  return true
}
