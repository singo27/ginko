/**
 * 内置本地页 URL（`127.0.0.1:<随机端口>/{start,error,proxy-blocked,crash}` 与离线降级 `data:text/html`）
 * 持久化归一与跨重启自愈。
 *
 * 为什么必须独立归一：
 * - `startStartPageServer` 每次进程启动监听新的随机端口，临时端口 URL 与降级 `data:text/html` 错误页
 *   绝不能落盘到 `session_tabs_state`、`recently_closed` 或 `sessions.last_active_tab_url`；
 * - 发生主帧加载失败时，持久化记录必须保留原始可重试的 `http(s)` 目标网址；
 * - 若历史 `browser.db` 已遗留旧随机端口的 `/start?session=ses_...` 或错误/崩溃页，
 *   读端须按 Ginko 独有参数签名识别并洗回可恢复外链或 `about:blank`，同时绝不误伤用户自己的本地开发服务。
 */
import type { SessionTabRuntimeDeps } from './types'

export type InternalUrlPredicateDeps = Pick<SessionTabRuntimeDeps, 'isStartPageUrl' | 'isInternalPageUrl'>

export function isAnyInternalUrl(deps: InternalUrlPredicateDeps | undefined, url: string): boolean {
  return deps?.isStartPageUrl?.(url) === true || deps?.isInternalPageUrl?.(url) === true
}

export function isEphemeralDataOrNonHttpUrl(url: string): boolean {
  const trimmed = url.trim()
  if (trimmed === '' || trimmed === 'about:blank') return false
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) return false
  return !/^https?:\/\//i.test(trimmed)
}

export function isRecoverableExternalHttpUrl(
  rawUrl: string | null | undefined,
  deps?: InternalUrlPredicateDeps,
): rawUrl is string {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return false
  const trimmed = rawUrl.trim()
  try {
    const target = new URL(trimmed)
    if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.host === '') return false
    if (isAnyInternalUrl(deps, trimmed)) return false
    if (matchStaleInternalPageUrl(trimmed, deps).matched) return false
    return true
  } catch {
    return false
  }
}

function parseRecoverableQueryTarget(parsed: URL, deps?: InternalUrlPredicateDeps): string | null {
  const rawTarget = parsed.searchParams.get('url')
  return isRecoverableExternalHttpUrl(rawTarget, deps) ? rawTarget.trim() : null
}

/**
 * 识别上次进程遗留的 `http://127.0.0.1:<port>` 内置页 URL（仅匹配 Ginko 独有查询参数签名，不误伤用户本地服务）。
 */
export function matchStaleInternalPageUrl(
  url: string,
  deps?: InternalUrlPredicateDeps,
): { matched: true; recovered: string | null } | { matched: false } {
  // 快速短路：99.9% 常规外链不是 http://127.0.0.1:<port>，免除每次构造 WHATWG URL 实例开销。
  if (!url.startsWith('http://127.0.0.1:') && !/^http:\/\/127\.0\.0\.1:/i.test(url)) {
    return { matched: false }
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { matched: false }
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.port === '') {
    return { matched: false }
  }
  if (parsed.pathname === '/start') {
    const session = parsed.searchParams.get('session')
    if (session !== null && session.startsWith('ses_')) {
      return { matched: true, recovered: null }
    }
    return { matched: false }
  }
  if (parsed.pathname === '/error' && parsed.searchParams.has('code') && parsed.searchParams.has('url')) {
    return { matched: true, recovered: parseRecoverableQueryTarget(parsed, deps) }
  }
  if (parsed.pathname === '/proxy-blocked' && parsed.searchParams.has('url')) {
    return { matched: true, recovered: parseRecoverableQueryTarget(parsed, deps) }
  }
  if (parsed.pathname === '/crash' && parsed.searchParams.has('reason') && parsed.searchParams.has('url')) {
    return { matched: true, recovered: parseRecoverableQueryTarget(parsed, deps) }
  }
  return { matched: false }
}

/** 从当前进程托管的内置错误/崩溃/阻断页 URL 提取可恢复的原始外部目标地址；起始页返回 `null`。 */
export function recoverableUrlForInternalPage(
  deps: InternalUrlPredicateDeps,
  url: string,
  fallbackRetryUrl?: string | null,
): string | null {
  if (deps.isStartPageUrl?.(url) === true) return null
  if (isEphemeralDataOrNonHttpUrl(url)) {
    return isRecoverableExternalHttpUrl(fallbackRetryUrl, deps) ? fallbackRetryUrl.trim() : null
  }
  if (deps.isInternalPageUrl?.(url) !== true) return null
  try {
    return (
      parseRecoverableQueryTarget(new URL(url), deps) ??
      (isRecoverableExternalHttpUrl(fallbackRetryUrl, deps) ? fallbackRetryUrl.trim() : null)
    )
  } catch {
    return isRecoverableExternalHttpUrl(fallbackRetryUrl, deps) ? fallbackRetryUrl.trim() : null
  }
}

/** 写端归一：任何本地临时端口内置页或 `data:text/html` 降级错误页均不得落库，保留可恢复外链或回落 `about:blank`。 */
export function persistedUrlForTab(
  deps: InternalUrlPredicateDeps | undefined,
  url: string,
  fallbackRetryUrl?: string | null,
): string {
  const trimmed = url.trim()
  if (trimmed === '' || trimmed === 'about:blank') return 'about:blank'
  if (isEphemeralDataOrNonHttpUrl(trimmed)) {
    return isRecoverableExternalHttpUrl(fallbackRetryUrl, deps) ? fallbackRetryUrl.trim() : 'about:blank'
  }
  if (deps !== undefined && isAnyInternalUrl(deps, trimmed)) {
    return recoverableUrlForInternalPage(deps, trimmed, fallbackRetryUrl) ?? 'about:blank'
  }
  const stale = matchStaleInternalPageUrl(trimmed, deps)
  if (stale.matched) {
    return (
      stale.recovered ??
      (isRecoverableExternalHttpUrl(fallbackRetryUrl, deps) ? fallbackRetryUrl.trim() : 'about:blank')
    )
  }
  return trimmed
}

/** 读端自愈：恢复历史标签或 `last_active_tab_url` 时清洗任意旧随机端口内置页与非 http(s) 残留。 */
export function sanitizeRestoredTabUrl(url: string, deps?: InternalUrlPredicateDeps): string {
  return persistedUrlForTab(deps, url)
}
