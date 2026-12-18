/**
 * 内置本地页 URL（`127.0.0.1:<随机端口>/{start,error,proxy-blocked,crash}`）持久化归一与跨重启自愈。
 *
 * 为什么必须独立归一：
 * - `startStartPageServer` 每次进程启动监听新的随机端口，临时端口 URL 绝不能落盘到
 *   `session_tabs_state`、`recently_closed` 或 `sessions.last_active_tab_url`；
 * - 若历史 `browser.db` 已遗留旧随机端口的 `/start?session=ses_...` 或错误/崩溃页，
 *   读端须按 Ginko 独有参数签名识别并洗回可恢复外链或 `about:blank`，同时绝不误伤用户自己的本地开发服务。
 */
import type { SessionTabRuntimeDeps } from './types'

export type InternalUrlPredicateDeps = Pick<SessionTabRuntimeDeps, 'isStartPageUrl' | 'isInternalPageUrl'>

export function isAnyInternalUrl(deps: InternalUrlPredicateDeps | undefined, url: string): boolean {
  return deps?.isStartPageUrl?.(url) === true || deps?.isInternalPageUrl?.(url) === true
}

function parseRecoverableQueryTarget(parsed: URL, deps?: InternalUrlPredicateDeps): string | null {
  const rawTarget = parsed.searchParams.get('url')
  if (rawTarget === null || rawTarget === '') return null
  try {
    const target = new URL(rawTarget)
    if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.host === '') return null
    if (isAnyInternalUrl(deps, rawTarget)) return null
    if (matchStaleInternalPageUrl(rawTarget, deps).matched) return null
    return rawTarget
  } catch {
    return null
  }
}

/**
 * 识别上次进程遗留的 `http://127.0.0.1:<port>` 内置页 URL（仅匹配 Ginko 独有查询参数签名，不误伤用户本地服务）。
 */
export function matchStaleInternalPageUrl(
  url: string,
  deps?: InternalUrlPredicateDeps,
): { matched: true; recovered: string | null } | { matched: false } {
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
export function recoverableUrlForInternalPage(deps: InternalUrlPredicateDeps, url: string): string | null {
  if (deps.isStartPageUrl?.(url) === true) return null
  if (deps.isInternalPageUrl?.(url) !== true) return null
  try {
    return parseRecoverableQueryTarget(new URL(url), deps)
  } catch {
    return null
  }
}

/** 写端归一：任何当前或历史残留的本地临时端口内置页均不得以原始 URL 落库。 */
export function persistedUrlForTab(deps: InternalUrlPredicateDeps | undefined, url: string): string {
  const trimmed = url.trim()
  if (trimmed === '' || trimmed === 'about:blank') return 'about:blank'
  if (deps !== undefined && isAnyInternalUrl(deps, trimmed)) {
    return recoverableUrlForInternalPage(deps, trimmed) ?? 'about:blank'
  }
  const stale = matchStaleInternalPageUrl(trimmed, deps)
  if (stale.matched) return stale.recovered ?? 'about:blank'
  return trimmed
}

/** 读端自愈：恢复历史标签或 `last_active_tab_url` 时清洗任意旧随机端口内置页。 */
export function sanitizeRestoredTabUrl(url: string, deps?: InternalUrlPredicateDeps): string {
  return persistedUrlForTab(deps, url)
}
