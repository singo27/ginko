/**
 * HTTP Basic / Digest / Proxy 认证质询管理器（main 权威，纯 TS，可单测）。
 *
 * 纪律：
 * - 仅未借出的人类可见标签 ① 弹 Layer 4 `http-auth` 模态；受控标签（②③ / 借出 ①）一律拒绝并记审计；
 * - 每个 challenge 的 `callback` 严格 CAS 调用一次（提交 / 取消 / Esc / 关标签 / 关窗 / 退出全覆盖）；
 * - 凭据绝不进入快照、浮层 props 或审计日志；`realm` 经控制字符清洗与长度截断防欺骗（W9）。
 */
import { createHash } from 'node:crypto'
import { GinkoError, newId, type Clock } from '@ginko/browser-core'
import type { HttpAuthPromptProps, SurfaceSpec } from '@ginko/desktop-contracts'

const MAX_REALM_CHARS = 200
const MAX_URL_DISPLAY_CHARS = 240
const MAX_QUEUE_PER_WINDOW = 32
const RETRY_WINDOW_MS = 30_000
const MAX_AUTO_PROXY_AUTH_ENTRIES = 256

export type HttpAuthInfo = {
  isProxy: boolean
  scheme: string
  host: string
  port: number
  realm: string
}

export type HttpAuthTarget = {
  tabId: string
  sessionId: string
  windowId: string | null
  owner: 'human' | { clientId: string }
  controlled: boolean
}

export type HttpAuthLoginInput = {
  webContentsId: number
  url: string
  authInfo: HttpAuthInfo
  callback: (username?: string, password?: string) => void
  onWebContentsDestroyed?: (listener: () => void) => () => void
}

export type HttpAuthSubmitInput = {
  challengeId: string
  action: 'submit' | 'cancel'
  username?: string
  password?: string
}

export type HttpAuthManagerOptions = {
  clock: Clock
  resolveTarget: (webContentsId: number) => HttpAuthTarget | null
  resolveProxyCredential?: (
    sessionId: string,
    host: string,
    port: number,
  ) => { username: string; password: string } | null
  openSurface: (windowId: string, props: HttpAuthPromptProps) => SurfaceSpec
  closeSurface: (windowId: string, surfaceId: string) => void
  markNeedsHuman?: (tabId: string, reason: 'login') => void
  onAudit?: (event: { type: string; [key: string]: unknown }) => void
}

type PendingChallenge = {
  challengeId: string
  windowId: string
  sessionId: string
  tabId: string
  webContentsId: number
  scopeKey: string
  props: HttpAuthPromptProps
  callback: (username?: string, password?: string) => void
  surfaceId: string | null
  settled: boolean
  offDestroyed?: () => void
}

function sanitizeRealm(raw: string): string {
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    out += code <= 0x1f || code === 0x7f ? ' ' : raw[index]!
  }
  const cleaned = out.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= MAX_REALM_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_REALM_CHARS)}…`
}

function formatHostPort(host: string, port: number, scheme: string): string {
  const defaultPort = (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80)
  const quotedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return port > 0 && !defaultPort ? `${quotedHost}:${port}` : quotedHost
}

function resolveOrigin(url: string, authInfo: HttpAuthInfo): string {
  if (authInfo.isProxy) {
    return formatHostPort(authInfo.host, authInfo.port, '')
  }
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin
    }
  } catch {
    // 非法 URL 时回退 authInfo.host:port
  }
  return formatHostPort(authInfo.host, authInfo.port, '')
}

function sanitizeDisplayUrl(url: string, fallback: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const display = `${parsed.origin}${parsed.pathname}`
      return display.length <= MAX_URL_DISPLAY_CHARS ? display : `${display.slice(0, MAX_URL_DISPLAY_CHARS)}…`
    }
  } catch {
    // 回退到来源描述
  }
  return fallback
}

function normalizeHostForScope(host: string): string {
  const trimmed = host.trim().toLowerCase()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function challengeScopeKey(webContentsId: number, authInfo: HttpAuthInfo): string {
  return `${webContentsId}|${authInfo.isProxy ? 'proxy' : 'site'}|${normalizeHostForScope(authInfo.host)}|${authInfo.port}`
}

function proxyCredentialFingerprint(cred: { username: string; password: string }): string {
  return createHash('sha256').update(cred.username).update('\0').update(cred.password).digest('hex').slice(0, 16)
}

function safeInvokeCallback(
  callback: (username?: string, password?: string) => void,
  username?: string,
  password?: string,
): void {
  try {
    if (username !== undefined) callback(username, password ?? '')
    else callback()
  } catch {
    // webContents 已销毁时底层 callback 可能抛错，静默吞掉防崩主进程
  }
}

export class HttpAuthManager {
  private readonly options: HttpAuthManagerOptions
  private readonly byId = new Map<string, PendingChallenge>()
  private readonly bySurfaceId = new Map<string, string>()
  private readonly activeByWindow = new Map<string, PendingChallenge>()
  private readonly queuesByWindow = new Map<string, PendingChallenge[]>()
  private readonly closingSurfaces = new Set<string>()
  private readonly recentSubmissions = new Map<string, { count: number; at: number }>()
  private readonly recentAutoProxyAuth = new Map<string, { count: number; at: number }>()
  private disposed = false

  constructor(options: HttpAuthManagerOptions) {
    this.options = options
  }

  handleLogin(input: HttpAuthLoginInput): void {
    if (this.disposed) {
      safeInvokeCallback(input.callback)
      return
    }
    const target = this.options.resolveTarget(input.webContentsId)
    if (target === null) {
      safeInvokeCallback(input.callback)
      return
    }
    // 407 / 本机 SOCKS5 回环代理认证：若该会话配置了匹配 host:port 的凭据且重试次数未超上限，优先自动回填（人标签与受控标签均生效）。
    if (input.authInfo.isProxy && this.options.resolveProxyCredential !== undefined) {
      const normalizedHost = normalizeHostForScope(input.authInfo.host)
      const cred = this.options.resolveProxyCredential(target.sessionId, normalizedHost, input.authInfo.port)
      if (cred !== null) {
        const now = this.options.clock.now()
        this.pruneExpiredAutoProxyAuth(now)
        const autoKey = `${challengeScopeKey(input.webContentsId, input.authInfo)}|${proxyCredentialFingerprint(cred)}`
        const prev = this.recentAutoProxyAuth.get(autoKey)
        const count = prev !== undefined && now - prev.at <= RETRY_WINDOW_MS ? prev.count : 0
        if (count < 2) {
          if (!this.recentAutoProxyAuth.has(autoKey) && this.recentAutoProxyAuth.size >= MAX_AUTO_PROXY_AUTH_ENTRIES) {
            const oldestKey = this.recentAutoProxyAuth.keys().next().value
            if (oldestKey !== undefined) this.recentAutoProxyAuth.delete(oldestKey)
          }
          this.recentAutoProxyAuth.set(autoKey, { count: count + 1, at: now })
          safeInvokeCallback(input.callback, cred.username, cred.password)
          this.options.onAudit?.({
            type: 'http_proxy_auth_auto',
            tabId: target.tabId,
            host: normalizedHost,
            port: input.authInfo.port,
            attempt: count + 1,
          })
          return
        }
      }
    }
    if (target.controlled) {
      safeInvokeCallback(input.callback)
      this.options.onAudit?.({
        type: 'http_auth_denied',
        tabId: target.tabId,
        host: input.authInfo.host,
        port: input.authInfo.port,
        isProxy: input.authInfo.isProxy,
        reason: 'controlled_tab',
      })
      if (target.owner !== 'human') {
        this.options.markNeedsHuman?.(target.tabId, 'login')
      }
      return
    }
    const windowId = target.windowId
    if (windowId === null) {
      safeInvokeCallback(input.callback)
      this.options.onAudit?.({
        type: 'http_auth_denied',
        tabId: target.tabId,
        host: input.authInfo.host,
        port: input.authInfo.port,
        isProxy: input.authInfo.isProxy,
        reason: 'no_visible_window',
      })
      return
    }

    const queue = this.queuesByWindow.get(windowId) ?? []
    if (queue.length >= MAX_QUEUE_PER_WINDOW) {
      safeInvokeCallback(input.callback)
      this.options.onAudit?.({
        type: 'http_auth_denied',
        tabId: target.tabId,
        host: input.authInfo.host,
        port: input.authInfo.port,
        isProxy: input.authInfo.isProxy,
        reason: 'queue_full',
      })
      return
    }

    const scopeKey = challengeScopeKey(input.webContentsId, input.authInfo)
    const attempt = this.readRecentAttempt(scopeKey)
    const origin = resolveOrigin(input.url, input.authInfo)
    const challengeId = newId('auth')
    const props: HttpAuthPromptProps = {
      challengeId,
      url: sanitizeDisplayUrl(input.url, origin),
      origin,
      host: input.authInfo.host,
      port: input.authInfo.port,
      scheme: input.authInfo.scheme,
      realm: sanitizeRealm(input.authInfo.realm),
      isProxy: input.authInfo.isProxy,
      attempt,
      insecure: !input.authInfo.isProxy && /^http:/i.test(input.url),
    }

    const challenge: PendingChallenge = {
      challengeId,
      windowId,
      sessionId: target.sessionId,
      tabId: target.tabId,
      webContentsId: input.webContentsId,
      scopeKey,
      props,
      callback: input.callback,
      surfaceId: null,
      settled: false,
    }
    if (input.onWebContentsDestroyed !== undefined) {
      challenge.offDestroyed = input.onWebContentsDestroyed(() => {
        this.cancelForWebContents(input.webContentsId, 'webcontents_destroyed')
      })
    }

    this.byId.set(challengeId, challenge)
    queue.push(challenge)
    this.queuesByWindow.set(windowId, queue)
    this.pumpWindow(windowId)
  }

  submit(windowId: string, input: HttpAuthSubmitInput): void {
    const challenge = this.byId.get(input.challengeId)
    if (challenge === undefined || challenge.settled) {
      throw new GinkoError('NOT_FOUND', `认证请求不存在或已处理：${input.challengeId}`)
    }
    if (challenge.windowId !== windowId) {
      throw new GinkoError('INVALID_INPUT', '该认证请求属于另一窗口')
    }
    if (input.action === 'submit') {
      this.noteSubmission(challenge.scopeKey)
      this.settle(challenge, 'submit', 'user_submit', {
        username: input.username ?? '',
        password: input.password ?? '',
      })
      return
    }
    this.recentSubmissions.delete(challenge.scopeKey)
    this.settle(challenge, 'cancel', 'user_cancel', undefined, false)
    this.cancelQueuedByScope(windowId, challenge.scopeKey, 'user_cancel')
  }

  onSurfaceClosed(surfaceId: string): void {
    if (this.closingSurfaces.has(surfaceId)) return
    const challengeId = this.bySurfaceId.get(surfaceId)
    if (challengeId === undefined) return
    const challenge = this.byId.get(challengeId)
    if (challenge === undefined || challenge.settled) return
    challenge.surfaceId = null
    this.bySurfaceId.delete(surfaceId)
    this.recentSubmissions.delete(challenge.scopeKey)
    this.settle(challenge, 'cancel', 'surface_closed', undefined, false)
    this.cancelQueuedByScope(challenge.windowId, challenge.scopeKey, 'surface_closed')
  }

  /** 标签被借出 / 接管或进入受控态时，立即取消该标签上的活跃与排队认证质询（BR-AUTH1）。 */
  invalidateTab(tabId: string, reason = 'controlled_tab'): void {
    const affectedWindows = new Set<string>()
    for (const challenge of [...this.byId.values()]) {
      if (challenge.tabId !== tabId || challenge.settled) continue
      affectedWindows.add(challenge.windowId)
      this.recentSubmissions.delete(challenge.scopeKey)
      this.settle(challenge, 'cancel', reason, undefined, false)
    }
    for (const windowId of affectedWindows) this.pumpWindow(windowId)
  }

  /** 窗口切换身份时，取消原身份留在该窗口上的活跃与排队认证质询（BR-AUTH1）。 */
  onWindowSessionSwitched(windowId: string, nextSessionId: string | null): void {
    const active = this.activeByWindow.get(windowId)
    const queued = [...(this.queuesByWindow.get(windowId) ?? [])]
    if (active !== undefined && active.sessionId !== nextSessionId) {
      this.recentSubmissions.delete(active.scopeKey)
      this.settle(active, 'cancel', 'session_switched', undefined, false)
    }
    for (const item of queued) {
      if (item.sessionId !== nextSessionId && !item.settled) {
        this.recentSubmissions.delete(item.scopeKey)
        this.settle(item, 'cancel', 'session_switched', undefined, false)
      }
    }
    this.pumpWindow(windowId)
  }

  onWindowClosed(windowId: string): void {
    const active = this.activeByWindow.get(windowId)
    const queued = [...(this.queuesByWindow.get(windowId) ?? [])]
    this.activeByWindow.delete(windowId)
    this.queuesByWindow.delete(windowId)
    if (active !== undefined) {
      active.surfaceId = null
      this.settle(active, 'cancel', 'window_closed', undefined, false)
    }
    for (const item of queued) {
      item.surfaceId = null
      this.settle(item, 'cancel', 'window_closed', undefined, false)
    }
  }

  /** 代理配置或凭据更新后立即重置自动回填计数，防止修正密码后仍被旧失败窗口拦截。 */
  resetAutoProxyAuth(): void {
    this.recentAutoProxyAuth.clear()
  }

  dispose(): void {
    this.disposed = true
    const all = [...this.byId.values()]
    this.activeByWindow.clear()
    this.queuesByWindow.clear()
    this.bySurfaceId.clear()
    this.recentSubmissions.clear()
    this.recentAutoProxyAuth.clear()
    for (const challenge of all) {
      challenge.surfaceId = null
      this.settle(challenge, 'cancel', 'app_dispose', undefined, false)
    }
    this.byId.clear()
  }

  private readRecentAttempt(scopeKey: string): number {
    const now = this.options.clock.now()
    for (const [key, entry] of this.recentSubmissions) {
      if (now - entry.at > RETRY_WINDOW_MS) this.recentSubmissions.delete(key)
    }
    return this.recentSubmissions.get(scopeKey)?.count ?? 0
  }

  private noteSubmission(scopeKey: string): void {
    const now = this.options.clock.now()
    const prev = this.recentSubmissions.get(scopeKey)
    const count = prev !== undefined && now - prev.at <= RETRY_WINDOW_MS ? prev.count + 1 : 1
    this.recentSubmissions.set(scopeKey, { count, at: now })
  }

  private pruneExpiredAutoProxyAuth(now: number): void {
    for (const [key, entry] of this.recentAutoProxyAuth) {
      if (now - entry.at > RETRY_WINDOW_MS) this.recentAutoProxyAuth.delete(key)
    }
  }

  private cancelForWebContents(webContentsId: number, reason: string): void {
    const prefix = `${webContentsId}|`
    for (const key of this.recentAutoProxyAuth.keys()) {
      if (key.startsWith(prefix)) this.recentAutoProxyAuth.delete(key)
    }
    const affectedWindows = new Set<string>()
    for (const challenge of [...this.byId.values()]) {
      if (challenge.webContentsId !== webContentsId || challenge.settled) continue
      affectedWindows.add(challenge.windowId)
      this.recentSubmissions.delete(challenge.scopeKey)
      this.settle(challenge, 'cancel', reason, undefined, false)
    }
    for (const windowId of affectedWindows) this.pumpWindow(windowId)
  }

  private cancelQueuedByScope(windowId: string, scopeKey: string, reason: string): void {
    const queue = this.queuesByWindow.get(windowId)
    if (queue === undefined || queue.length === 0) return
    const matching = queue.filter((item) => item.scopeKey === scopeKey && !item.settled)
    for (const item of matching) {
      this.settle(item, 'cancel', reason, undefined, false)
    }
    this.pumpWindow(windowId)
  }

  private pumpWindow(windowId: string): void {
    if (this.disposed || this.activeByWindow.has(windowId)) return
    const queue = this.queuesByWindow.get(windowId)
    if (queue === undefined || queue.length === 0) {
      this.queuesByWindow.delete(windowId)
      return
    }
    const next = queue.shift()
    if (queue.length === 0) this.queuesByWindow.delete(windowId)
    if (next === undefined || next.settled) {
      this.pumpWindow(windowId)
      return
    }
    // BR-AUTH1：出队弹窗前复核实时目标态，若标签已进入受控态或窗口已切走身份则立即取消。
    const currentTarget = this.options.resolveTarget(next.webContentsId)
    if (currentTarget === null) {
      this.settle(next, 'cancel', 'target_lost')
      return
    }
    if (currentTarget.controlled) {
      if (currentTarget.owner !== 'human') {
        this.options.markNeedsHuman?.(currentTarget.tabId, 'login')
      }
      this.settle(next, 'cancel', 'controlled_tab')
      return
    }
    if (currentTarget.windowId !== windowId || currentTarget.sessionId !== next.sessionId) {
      this.settle(next, 'cancel', 'session_switched')
      return
    }
    this.activeByWindow.set(windowId, next)
    try {
      const surface = this.options.openSurface(windowId, next.props)
      next.surfaceId = surface.surfaceId
      this.bySurfaceId.set(surface.surfaceId, next.challengeId)
    } catch {
      this.settle(next, 'cancel', 'surface_open_failed')
    }
  }

  private settle(
    challenge: PendingChallenge,
    mode: 'submit' | 'cancel',
    reason: string,
    credentials?: { username: string; password: string },
    pumpNext = true,
  ): void {
    if (challenge.settled) return
    challenge.settled = true
    challenge.offDestroyed?.()
    challenge.offDestroyed = undefined

    this.byId.delete(challenge.challengeId)
    if (this.activeByWindow.get(challenge.windowId) === challenge) {
      this.activeByWindow.delete(challenge.windowId)
    }
    const queue = this.queuesByWindow.get(challenge.windowId)
    if (queue !== undefined) {
      const index = queue.indexOf(challenge)
      if (index >= 0) queue.splice(index, 1)
      if (queue.length === 0) this.queuesByWindow.delete(challenge.windowId)
    }

    const surfaceId = challenge.surfaceId
    challenge.surfaceId = null
    if (surfaceId !== null) {
      this.bySurfaceId.delete(surfaceId)
      this.closingSurfaces.add(surfaceId)
      try {
        this.options.closeSurface(challenge.windowId, surfaceId)
      } catch {
        // 窗口已关或浮层已消失时忽略
      } finally {
        this.closingSurfaces.delete(surfaceId)
      }
    }

    if (mode === 'submit') {
      safeInvokeCallback(challenge.callback, credentials?.username ?? '', credentials?.password ?? '')
      this.options.onAudit?.({
        type: 'http_auth_submitted',
        tabId: challenge.tabId,
        host: challenge.props.host,
        port: challenge.props.port,
        isProxy: challenge.props.isProxy,
      })
    } else {
      safeInvokeCallback(challenge.callback)
      this.options.onAudit?.({
        type: 'http_auth_cancelled',
        tabId: challenge.tabId,
        host: challenge.props.host,
        port: challenge.props.port,
        isProxy: challenge.props.isProxy,
        reason,
      })
    }

    if (pumpNext) this.pumpWindow(challenge.windowId)
  }
}
