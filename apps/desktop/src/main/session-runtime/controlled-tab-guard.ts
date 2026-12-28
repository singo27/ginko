/**
 * 受控标签守卫：每标签 CDP、写端点闸门拦截、两段式收回结清、隔离世界探针。
 *
 * 权威出处：`docs/design/01-browser/tab-model.md` §3.3 / §8、
 * `docs/design/02-control/control-plane.md`。
 */
import type { WebContents } from 'electron'
import { GinkoError, NETWORK_IDLE_QUIET_MS, RECLAIM_NETSETTLE_MS, SESSION_LOCK_WAIT_MS } from '@ginko/browser-core'
import type { Clock } from '@ginko/browser-core'
import type { CommandOutput, PageConsoleEntry, PageConsoleLevel, PageWaitUntil } from '@ginko/desktop-contracts'
import type { GateRequestDetails } from '@ginko/control-plane'
import { CdpSession } from '../../adapters/electron/cdp-session'
import { ProbeBridge } from '../../adapters/electron/probe-bridge'
import {
  matchesWaitUrl,
  NetworkActivityTracker,
  redactNetworkUrl,
  type WebRequestSessionLike,
} from './network-activity-tracker'

export type ControlledTabGuardDeps = {
  clock: Clock
  onDetach: (tabId: string, reason: string) => void
  onAudit: (event: { type: string; [key: string]: unknown }) => void
  onFileChooser: (tabId: string) => void
  onGatedRequest: (tabId: string, details: GateRequestDetails) => Promise<'continue' | 'hold'>
  /** 测试注入用：覆盖 `page_wait` 轮询休眠实现（注入时同步使用 `clock.now()` 计超时）。 */
  sleep?: (ms: number) => Promise<void>
  /** 测试注入用：覆盖 `page_wait` 轮询间隔（默认 80ms）。 */
  pollIntervalMs?: number
}

const DEFAULT_WAIT_POLL_MS = 80
const MAX_CONSOLE_ENTRIES_PER_TAB = 200
const MAX_CONSOLE_TABS = 256
const MAX_CONSOLE_MESSAGE_CHARS = 1_000
const MAX_CONSOLE_PRE_REDACT_CHARS = 4_096

const CONSOLE_LEVEL_MAP: readonly PageConsoleLevel[] = ['verbose', 'info', 'warning', 'error']

type BufferedConsoleEntry = PageConsoleEntry & {
  documentOrigin: string
}

/** 控制台消息脱敏（守 S1/I20）：先脱敏再截断，覆盖 Bearer/Basic/PAT/JWT/Cookie/JSON/驼峰键与 URL 凭据。 */
export function redactConsoleText(raw: string): string {
  const capped = raw.length > MAX_CONSOLE_PRE_REDACT_CHARS ? raw.slice(0, MAX_CONSOLE_PRE_REDACT_CHARS) : raw
  const redacted = capped
    .replace(/(\bhttps?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/\bginko_pat_[A-Za-z0-9_-]{6,}/gi, '[REDACTED]')
    .replace(/\b(?:sk|pk|ghp|gho|xoxb|xoxp|github_pat)[-_][A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]')
    .replace(/\b(set-cookie|cookie|authorization)\s*:\s*[^\r\n;]+/gi, '$1: [REDACTED]')
    .replace(
      /(["']?)([A-Za-z0-9_-]{0,24}(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|credential|session[_-]?id|sessionid|authorization|private[_-]?key|csrf|xsrf)[A-Za-z0-9_-]{0,24})\1(\s*[:=]\s*)(?:"[^"\r\n]{1,512}"|'[^'\r\n]{1,512}'|[^\s"',;}\])]{2,512})/gi,
      '$1$2$1$3[REDACTED]',
    )
    .replace(
      /([?&])([A-Za-z0-9_-]{0,24}(?:token|key|secret|pass|password|pwd|auth|code|session|sid|ticket|sig|signature|jwt|cookie|credential|access|refresh)[A-Za-z0-9_-]{0,24})=([^&\s"'`]+)/gi,
      '$1$2=[REDACTED]',
    )
  return redacted.length > MAX_CONSOLE_MESSAGE_CHARS ? `${redacted.slice(0, MAX_CONSOLE_MESSAGE_CHARS)}…` : redacted
}

/** 受控标签的 CDP / 探针 / 页内查询。 */
export class ControlledTabGuard {
  private readonly cdpSessions = new Map<string, CdpSession>()
  private readonly consoleBuffers = new Map<number, BufferedConsoleEntry[]>()
  readonly probe: ProbeBridge
  readonly networkTracker: NetworkActivityTracker
  private readonly deps: ControlledTabGuardDeps
  private disposed = false

  constructor(deps: ControlledTabGuardDeps) {
    this.deps = deps
    this.probe = new ProbeBridge({ clock: deps.clock })
    this.networkTracker = new NetworkActivityTracker({ clock: deps.clock })
  }

  /** 为分区幂等挂载非阻塞 `webRequest` 网络活动追踪（绝不触碰 `onBeforeRequest`）。 */
  trackSession(session: WebRequestSessionLike | null | undefined): boolean {
    return this.networkTracker.attachSession(session)
  }

  /** 会话删除时解除该分区 `webRequest` 非阻塞监听，避免强引用残留。 */
  untrackSession(session: WebRequestSessionLike | null | undefined): void {
    this.networkTracker.detachSession(session)
  }

  isCdpAttached(tabId: string): boolean {
    return this.cdpSessions.get(tabId)?.isAttached === true
  }

  cdp(tabId: string): CdpSession | undefined {
    return this.cdpSessions.get(tabId)
  }

  async ensureCdp(tabId: string, webContents: WebContents, controlled = false): Promise<CdpSession> {
    const wireGuards = (target: CdpSession): void => {
      target.enableControlledGuards((type, detail) => {
        this.deps.onAudit({ type, tabId, detail })
        if (type === 'file_chooser') this.deps.onFileChooser(tabId)
      })
    }
    const existing = this.cdpSessions.get(tabId)
    if (existing !== undefined && existing.isAttached) {
      if (existing.isDraining) {
        if (existing.pendingWriteCount > 0) {
          throw new GinkoError('TAB_BUSY', '标签挂起写请求正在结清中，暂不可重新附加受控会话', { tabId })
        }
        this.disposeTab(tabId)
      } else {
        if (controlled) wireGuards(existing)
        return existing
      }
    }
    const session = new CdpSession(webContents, {
      onDetach: (reason) => {
        this.cdpSessions.delete(tabId)
        this.deps.onDetach(tabId, reason)
      },
    })
    session.attach()
    if (controlled) wireGuards(session)
    this.cdpSessions.set(tabId, session)
    return session
  }

  async enableWriteGate(tabId: string): Promise<void> {
    // fail-closed（control-plane.md §6）：闸门挂不上就不得交出控制权，绝不静默吞错。
    const session = this.cdpSessions.get(tabId)
    if (session === undefined) {
      throw new GinkoError('STAGE_UNAVAILABLE', '写端点闸门挂载失败：标签未附加 CDP', { tabId })
    }
    try {
      await session.enableRequestInterception((details) => this.deps.onGatedRequest(tabId, details))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.onAudit({ type: 'write_gate_enable_failed', tabId, message })
      throw new GinkoError('STAGE_UNAVAILABLE', '写端点闸门挂载失败，已拒绝交出标签控制权', {
        tabId,
        reason: 'fetch_enable_failed',
      })
    }
  }

  disposeTab(tabId: string): void {
    const cdp = this.cdpSessions.get(tabId)
    if (cdp === undefined) return
    void cdp.detach()
    this.cdpSessions.delete(tabId)
  }

  async waitForPendingWrites(cdp: CdpSession): Promise<boolean> {
    return cdp.settlePendingWrites(RECLAIM_NETSETTLE_MS)
  }

  async findInPage(webContents: WebContents, query: string): Promise<{ matches: number; activeMatchOrdinal: number }> {
    const trimmed = query.trim()
    if (trimmed === '') return { matches: 0, activeMatchOrdinal: 0 }
    const { matches } = await this.probe.findText(webContents, trimmed)
    return { matches, activeMatchOrdinal: matches > 0 ? 1 : 0 }
  }

  async waitUntil(
    webContents: WebContents,
    until: PageWaitUntil,
    timeoutMs?: number,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true }> {
    const conditions = activeWaitConditions(until)
    if (conditions.length === 0) {
      throw new GinkoError(
        'INVALID_INPUT',
        'page_wait 需要至少一项等待条件（text / textGone / selector / selectorGone / refGone / url / load）',
      )
    }
    if (this.disposed) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签守卫已释放，page_wait 中止')
    }
    if (webContents.isDestroyed()) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，page_wait 中止')
    }
    const signal = options?.signal
    if (signal?.aborted) {
      throw new GinkoError('STAGE_UNAVAILABLE', 'page_wait 已取消')
    }
    const sessionTracked =
      until.load === 'networkidle'
        ? this.networkTracker.attachSession((webContents as unknown as { session?: WebRequestSessionLike }).session)
        : false

    const cap = SESSION_LOCK_WAIT_MS
    const budget =
      timeoutMs === undefined || !Number.isFinite(timeoutMs) ? cap : Math.max(1, Math.min(Math.floor(timeoutMs), cap))
    const sleepFn = this.deps.sleep ?? sleep
    const pollMs = Math.max(1, this.deps.pollIntervalMs ?? DEFAULT_WAIT_POLL_MS)
    const nowFn = (): number => (this.deps.sleep !== undefined ? this.deps.clock.now() : Date.now())
    const deadline = nowFn() + budget

    const sleepWithSignal = (ms: number): Promise<void> => {
      if (signal === undefined) return sleepFn(ms)
      if (signal.aborted) return Promise.resolve()
      return new Promise<void>((resolve) => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          signal.removeEventListener('abort', finish)
          resolve()
        }
        signal.addEventListener('abort', finish, { once: true })
        void sleepFn(ms).then(finish, finish)
      })
    }

    for (;;) {
      if (this.disposed) {
        throw new GinkoError('STAGE_UNAVAILABLE', '标签守卫已释放，page_wait 中止')
      }
      if (signal?.aborted) {
        throw new GinkoError('STAGE_UNAVAILABLE', 'page_wait 已取消')
      }
      if (webContents.isDestroyed()) {
        throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，page_wait 中止')
      }
      const remainingBeforeCheck = Math.max(1, deadline - nowFn())
      const outcome = await this.conditionMet(
        webContents,
        until,
        sessionTracked,
        sleepWithSignal,
        nowFn,
        remainingBeforeCheck,
        signal,
      )
      if (outcome.matched) {
        return { ok: true }
      }
      if (this.disposed) {
        throw new GinkoError('STAGE_UNAVAILABLE', '标签守卫已释放，page_wait 中止')
      }
      if (signal?.aborted) {
        throw new GinkoError('STAGE_UNAVAILABLE', 'page_wait 已取消')
      }
      const remaining = deadline - nowFn()
      if (remaining <= 0) break
      if (this.deps.sleep === undefined && outcome.eventDrivenAwaited) {
        continue
      }
      await sleepWithSignal(Math.min(pollMs, remaining))
    }
    throw new GinkoError('WAIT_TIMEOUT', 'page_wait 等待条件超时', { timeoutMs: budget, conditions })
  }

  async evaluate(webContents: WebContents, expression: string): Promise<CommandOutput<'page_evaluate'>> {
    const result: unknown = await webContents.executeJavaScript(expression)
    const origin = originOf(webContents.getURL()) ?? ''
    return { untrusted: true, origin, result }
  }

  /** 记录页面控制台消息到有界环形缓冲（零 CDP，自动脱敏并按顶层 origin 打标）。 */
  recordConsoleMessage(info: {
    webContentsId: number
    level: number
    message: string
    line: number
    sourceId: string
    origin?: string
  }): void {
    if (this.disposed) return
    let buf = this.consoleBuffers.get(info.webContentsId)
    if (buf === undefined) {
      if (this.consoleBuffers.size >= MAX_CONSOLE_TABS) {
        const oldestKey = this.consoleBuffers.keys().next().value
        if (oldestKey !== undefined) this.consoleBuffers.delete(oldestKey)
      }
      buf = []
      this.consoleBuffers.set(info.webContentsId, buf)
    }
    const level: PageConsoleLevel = CONSOLE_LEVEL_MAP[info.level] ?? 'info'
    const source = info.sourceId !== '' ? redactNetworkUrl(info.sourceId) : undefined
    const entry: BufferedConsoleEntry = {
      level,
      message: redactConsoleText(info.message),
      ...(source !== undefined ? { source } : {}),
      ...(typeof info.line === 'number' && info.line > 0 ? { line: info.line } : {}),
      at: this.deps.clock.now(),
      documentOrigin: info.origin ?? '',
    }
    buf.push(entry)
    if (buf.length > MAX_CONSOLE_ENTRIES_PER_TAB) {
      buf.splice(0, buf.length - MAX_CONSOLE_ENTRIES_PER_TAB)
    }
  }

  /** 读取标签近期控制台消息（零 CDP，已脱敏；传入 `expectedOrigin` 时严格隔离跨站点历史）。 */
  listConsoleMessages(
    webContentsId: number,
    filter: { levels?: readonly PageConsoleLevel[]; limit?: number; sinceTs?: number; expectedOrigin?: string } = {},
  ): { entries: PageConsoleEntry[]; totalBuffered: number; truncated: boolean } {
    const buf = this.consoleBuffers.get(webContentsId)
    if (buf === undefined || buf.length === 0) {
      return { entries: [], totalBuffered: 0, truncated: false }
    }
    const levelSet = filter.levels !== undefined && filter.levels.length > 0 ? new Set(filter.levels) : null
    const sinceTs = filter.sinceTs ?? 0
    const limit = Math.max(1, Math.min(MAX_CONSOLE_ENTRIES_PER_TAB, Math.floor(filter.limit ?? 50)))
    const scoped =
      filter.expectedOrigin !== undefined ? buf.filter((entry) => entry.documentOrigin === filter.expectedOrigin) : buf
    const matched = scoped.filter((entry) => {
      if (sinceTs > 0 && entry.at < sinceTs) return false
      if (levelSet !== null && !levelSet.has(entry.level)) return false
      return true
    })
    const truncated = matched.length > limit
    const slice = truncated ? matched.slice(matched.length - limit) : matched
    const entries: PageConsoleEntry[] = slice.map(({ documentOrigin: _origin, ...rest }) => rest)
    return { entries, totalBuffered: scoped.length, truncated }
  }

  /** 顶层跨域导航时清空旧站点的控制台与网络缓冲，防 Grant 跨站点越权。 */
  handleTabOriginChanged(webContentsId: number, nextOrigin: string): void {
    const buf = this.consoleBuffers.get(webContentsId)
    if (buf !== undefined) {
      const kept = buf.filter((entry) => entry.documentOrigin === nextOrigin)
      if (kept.length === 0) this.consoleBuffers.delete(webContentsId)
      else this.consoleBuffers.set(webContentsId, kept)
    }
    this.networkTracker.setTabOrigin(webContentsId, nextOrigin)
  }

  /** 标签关闭、休眠销毁或删除会话时清理该 WebContents 的观测缓冲。 */
  clearTab(webContentsId: number): void {
    this.consoleBuffers.delete(webContentsId)
    this.networkTracker.clearTab(webContentsId)
  }

  dispose(): void {
    this.disposed = true
    for (const tabId of [...this.cdpSessions.keys()]) this.disposeTab(tabId)
    this.consoleBuffers.clear()
    this.networkTracker.clear()
    this.probe.dispose()
  }

  private async conditionMet(
    webContents: WebContents,
    until: PageWaitUntil,
    sessionTracked: boolean,
    sleepFn: (ms: number) => Promise<void>,
    nowFn: () => number,
    remainingMs: number,
    signal?: AbortSignal,
  ): Promise<{ matched: boolean; eventDrivenAwaited: boolean }> {
    let eventDrivenAwaited = false
    if (this.disposed) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签守卫已释放，page_wait 中止')
    }
    if (signal?.aborted) {
      throw new GinkoError('STAGE_UNAVAILABLE', 'page_wait 已取消')
    }
    if (webContents.isDestroyed()) {
      throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，page_wait 中止')
    }
    if (until.url !== undefined && until.url !== '') {
      if (!matchesWaitUrl(webContents.getURL(), until.url)) return { matched: false, eventDrivenAwaited }
    }
    if (until.load === 'complete' || until.load === 'networkidle') {
      if (webContents.isLoading()) return { matched: false, eventDrivenAwaited }
      if (until.load === 'networkidle') {
        if (sessionTracked) {
          if (!this.networkTracker.isIdle(webContents.id, NETWORK_IDLE_QUIET_MS)) {
            // 生产真实时钟下直接走事件驱动精准静默等待，免去 80ms 周期轮询抖动；注入虚拟 sleep 时保持步进兼容
            if (this.deps.sleep !== undefined) return { matched: false, eventDrivenAwaited: false }
            const idleWaitStart = nowFn()
            const becameIdle = await this.networkTracker.waitForIdle(
              webContents.id,
              NETWORK_IDLE_QUIET_MS,
              Math.min(remainingMs, NETWORK_IDLE_QUIET_MS + 250),
              signal,
            )
            if (nowFn() - idleWaitStart >= 5) {
              eventDrivenAwaited = true
            }
            if (!becameIdle || webContents.isDestroyed() || webContents.isLoading()) {
              return { matched: false, eventDrivenAwaited }
            }
          }
        } else {
          const quietWait = Math.min(NETWORK_IDLE_QUIET_MS, Math.max(1, remainingMs))
          await sleepFn(quietWait)
          if (this.disposed) {
            throw new GinkoError('STAGE_UNAVAILABLE', '标签守卫已释放，page_wait 中止')
          }
          if (signal?.aborted) {
            throw new GinkoError('STAGE_UNAVAILABLE', 'page_wait 已取消')
          }
          if (webContents.isDestroyed()) {
            throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，page_wait 中止')
          }
          if (webContents.isLoading() || quietWait < NETWORK_IDLE_QUIET_MS) {
            return { matched: false, eventDrivenAwaited: true }
          }
        }
      }
    }
    const hasText = until.text !== undefined && until.text !== ''
    const hasTextGone = until.textGone !== undefined && until.textGone !== ''
    const hasSelector = until.selector !== undefined && until.selector !== ''
    const hasSelectorGone = until.selectorGone !== undefined && until.selectorGone !== ''
    const hasRefGone = until.refGone !== undefined && until.refGone !== ''
    if (hasText || hasTextGone || hasSelector || hasSelectorGone || hasRefGone) {
      try {
        const useEventObserver = this.deps.sleep === undefined && remainingMs > 25
        const observeMs = useEventObserver ? Math.min(200, Math.max(15, remainingMs - 10)) : undefined
        const probeWaitStart = nowFn()
        const result = await this.probe.waitCheck(
          webContents,
          {
            ...(hasText ? { text: until.text } : {}),
            ...(hasTextGone ? { textGone: until.textGone } : {}),
            ...(hasSelector ? { selector: until.selector } : {}),
            ...(hasSelectorGone ? { selectorGone: until.selectorGone } : {}),
            ...(hasRefGone ? { refGone: until.refGone } : {}),
          },
          {
            timeoutMs: Math.max(1, remainingMs),
            ...(observeMs !== undefined ? { observeMs } : {}),
          },
        )
        if (observeMs !== undefined && nowFn() - probeWaitStart >= 5) {
          eventDrivenAwaited = true
        }
        if (!result.matched) return { matched: false, eventDrivenAwaited }
      } catch {
        if (this.disposed) {
          throw new GinkoError('STAGE_UNAVAILABLE', '标签守卫已释放，page_wait 中止')
        }
        if (webContents.isDestroyed()) {
          throw new GinkoError('STAGE_UNAVAILABLE', '标签已销毁，page_wait 中止')
        }
        return { matched: false, eventDrivenAwaited }
      }
    }
    return { matched: true, eventDrivenAwaited }
  }
}

function activeWaitConditions(until: PageWaitUntil): string[] {
  const keys: string[] = []
  if (until.text !== undefined && until.text !== '') keys.push('text')
  if (until.textGone !== undefined && until.textGone !== '') keys.push('textGone')
  if (until.selector !== undefined && until.selector !== '') keys.push('selector')
  if (until.selectorGone !== undefined && until.selectorGone !== '') keys.push('selectorGone')
  if (until.refGone !== undefined && until.refGone !== '') keys.push('refGone')
  if (until.url !== undefined && until.url !== '') keys.push('url')
  if (until.load !== undefined) keys.push('load')
  return keys
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function originOf(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}
