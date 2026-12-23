/**
 * 会话严格隔离的地址栏自动补全（Omnibox）纯函数引擎。
 *
 * 安全红线：
 * - 任何跨身份（`sessionId !== activeSessionId`）的标签、书签或历史条目一律物理丢弃；
 * - `activeSessionId === null` 时仅返回基础搜索/网址动作，零跨会话数据泄漏。
 */
import type { BookmarkSummary, HistorySummary, TabSummary } from '@ginko/contracts'

const DANGEROUS_PROTOCOL_RE = /^(javascript|file|data|blob|chrome|view-source):/i
const DOMAIN_LIKE_RE = /^(?:localhost|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#].*)?$/

export type OmniboxSuggestion =
  | {
      id: string
      kind: 'action-url'
      title: string
      subtitle: string
      url: string
      rawInput: string
    }
  | {
      id: string
      kind: 'action-search'
      title: string
      subtitle: string
      query: string
      rawInput: string
    }
  | {
      id: string
      kind: 'tab'
      tabId: string
      sessionId: string
      title: string
      subtitle: string
      url: string
      faviconUrl?: string
    }
  | {
      id: string
      kind: 'bookmark'
      bookmarkId: string
      sessionId: string
      title: string
      subtitle: string
      url: string
      faviconUrl?: string
    }
  | {
      id: string
      kind: 'history'
      historyId: number
      sessionId: string
      title: string
      subtitle: string
      url: string
    }

export type BuildOmniboxSuggestionsInput = {
  query: string
  activeSessionId: string | null
  activeTabId?: string | null
  searchEngineName: string
  tabs: readonly TabSummary[]
  bookmarks: readonly BookmarkSummary[]
  bookmarkFavicons?: Readonly<Record<string, string>>
  history: readonly HistorySummary[]
  maxItems?: number
}

export function classifyOmniboxPrimaryAction(
  rawInput: string,
  searchEngineName: string,
): Extract<OmniboxSuggestion, { kind: 'action-url' | 'action-search' }> | null {
  const trimmed = rawInput.trim()
  if (trimmed === '' || DANGEROUS_PROTOCOL_RE.test(trimmed)) return null
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host !== '') {
        return {
          id: `action-url:${trimmed}`,
          kind: 'action-url',
          title: trimmed,
          subtitle: '访问网址',
          url: parsed.toString(),
          rawInput: trimmed,
        }
      }
    } catch {
      // 非完整 URL 走搜索兜底
    }
  }
  if (!/\s/.test(trimmed) && DOMAIN_LIKE_RE.test(trimmed)) {
    const scheme = /^localhost(?::|\/|$)|^\d{1,3}(?:\.\d{1,3}){3}(?::|\/|$)/i.test(trimmed) ? 'http://' : 'https://'
    return {
      id: `action-url:${trimmed}`,
      kind: 'action-url',
      title: trimmed,
      subtitle: '访问网址',
      url: `${scheme}${trimmed}`,
      rawInput: trimmed,
    }
  }
  return {
    id: `action-search:${trimmed}`,
    kind: 'action-search',
    title: trimmed,
    subtitle: `${searchEngineName} 搜索`,
    query: trimmed,
    rawInput: trimmed,
  }
}

function matchScore(needle: string, title: string, url: string): number {
  const lowerTitle = title.toLowerCase()
  const lowerUrl = url.toLowerCase()
  const strippedUrl = lowerUrl.replace(/^https?:\/\/(?:www\.)?/, '')
  if (strippedUrl.startsWith(needle)) return 100
  if (lowerTitle.startsWith(needle)) return 90
  if (strippedUrl.includes(needle)) return 75
  if (lowerTitle.includes(needle)) return 65
  if (lowerUrl.includes(needle)) return 50
  return 0
}

function faviconFromMap(url: string, favicons?: Readonly<Record<string, string>>): string | undefined {
  if (favicons === undefined) return undefined
  try {
    const parsed = new URL(url)
    return favicons[parsed.origin]
  } catch {
    return undefined
  }
}

function normalizeUrlKey(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '').toLowerCase()
}

export function buildOmniboxSuggestions(input: BuildOmniboxSuggestionsInput): OmniboxSuggestion[] {
  const primary = classifyOmniboxPrimaryAction(input.query, input.searchEngineName)
  if (primary === null) return []
  const maxItems = Math.max(1, input.maxItems ?? 9)
  const sessionId = input.activeSessionId
  if (sessionId === null || sessionId.trim() === '') {
    return [primary]
  }

  const needle = input.query.trim().toLowerCase()
  const out: OmniboxSuggestion[] = [primary]

  // 1. 当前激活会话的已打开标签（硬校验 tab.sessionId === sessionId）
  const matchedTabs = input.tabs
    .filter(
      (tab) =>
        tab.sessionId === sessionId &&
        tab.tabId !== input.activeTabId &&
        tab.url !== '' &&
        tab.url !== 'about:blank' &&
        /^https?:\/\//i.test(tab.url),
    )
    .map((tab) => ({ tab, score: matchScore(needle, tab.title, tab.url) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)

  for (const { tab } of matchedTabs) {
    if (out.length >= maxItems) return out
    out.push({
      id: `tab:${tab.tabId}`,
      kind: 'tab',
      tabId: tab.tabId,
      sessionId,
      title: tab.title.trim() === '' ? tab.url : tab.title,
      subtitle: tab.url,
      url: tab.url,
      ...(tab.faviconUrl !== undefined ? { faviconUrl: tab.faviconUrl } : {}),
    })
  }

  // 2. 当前激活会话的专属书签（硬校验 bookmark.scope === 'session' && bookmark.sessionId === sessionId）
  const seenUrls = new Set<string>()
  const matchedBookmarks = input.bookmarks
    .filter(
      (bookmark) =>
        bookmark.scope === 'session' &&
        bookmark.sessionId === sessionId &&
        bookmark.url !== '' &&
        /^https?:\/\//i.test(bookmark.url),
    )
    .map((bookmark) => ({ bookmark, score: matchScore(needle, bookmark.title, bookmark.url) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)

  let bookmarkCount = 0
  for (const { bookmark } of matchedBookmarks) {
    if (out.length >= maxItems || bookmarkCount >= 3) break
    const urlKey = normalizeUrlKey(bookmark.url)
    if (seenUrls.has(urlKey)) continue
    seenUrls.add(urlKey)
    bookmarkCount += 1
    const favicon = faviconFromMap(bookmark.url, input.bookmarkFavicons)
    out.push({
      id: `bookmark:${bookmark.bookmarkId}`,
      kind: 'bookmark',
      bookmarkId: bookmark.bookmarkId,
      sessionId,
      title: bookmark.title.trim() === '' ? bookmark.url : bookmark.title,
      subtitle: bookmark.url,
      url: bookmark.url,
      ...(favicon !== undefined ? { faviconUrl: favicon } : {}),
    })
  }

  // 3. 当前激活会话的浏览历史（与书签按规范化 URL 去重）
  const matchedHistory = [...input.history]
    .filter((entry) => entry.url !== '' && entry.url !== 'about:blank' && /^https?:\/\//i.test(entry.url))
    .sort((a, b) => b.visitedAt - a.visitedAt)
    .map((entry) => ({ entry, score: matchScore(needle, entry.title, entry.url) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.entry.visitedAt - a.entry.visitedAt)

  let historyCount = 0
  for (const { entry } of matchedHistory) {
    if (out.length >= maxItems || historyCount >= 3) break
    const urlKey = normalizeUrlKey(entry.url)
    if (seenUrls.has(urlKey)) continue
    seenUrls.add(urlKey)
    historyCount += 1
    out.push({
      id: `history:${entry.id}`,
      kind: 'history',
      historyId: entry.id,
      sessionId,
      title: entry.title.trim() === '' ? entry.url : entry.title,
      subtitle: entry.url,
      url: entry.url,
    })
  }

  return out
}
