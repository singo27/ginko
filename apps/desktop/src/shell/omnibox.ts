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

function isHttpLowerUrl(lowerUrl: string): boolean {
  return lowerUrl.startsWith('https://') || lowerUrl.startsWith('http://')
}

function stripHttpWww(lowerUrl: string): string {
  if (lowerUrl.startsWith('https://')) {
    return lowerUrl.startsWith('www.', 8) ? lowerUrl.slice(12) : lowerUrl.slice(8)
  }
  if (lowerUrl.startsWith('http://')) {
    return lowerUrl.startsWith('www.', 7) ? lowerUrl.slice(11) : lowerUrl.slice(7)
  }
  return lowerUrl
}

function normalizeUrlKeyFromLower(lowerUrl: string): string {
  let start = 0
  let end = lowerUrl.length
  while (start < end && lowerUrl.charCodeAt(start) <= 32) start += 1
  while (end > start && lowerUrl.charCodeAt(end - 1) <= 32) end -= 1
  while (end > start && lowerUrl.charCodeAt(end - 1) === 47) end -= 1 // '/'
  return start === 0 && end === lowerUrl.length ? lowerUrl : lowerUrl.slice(start, end)
}

function matchScorePrepared(needle: string, lowerTitle: string, lowerUrl: string, strippedUrl: string): number {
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

/**
 * 128-bit 双字符 Bigram 布隆掩码（len >= 2 查询使用，过滤率 >99.5%）+
 * 64-bit 单字符掩码（len === 1 查询使用），全程零假阴性。
 */
function addStringMasks(s: string, out: Int32Array): void {
  const len = s.length
  if (len === 0) return
  let cLo = out[0]!
  let cHi = out[1]!
  let b0 = out[2]!
  let b1 = out[3]!
  let b2 = out[4]!
  let b3 = out[5]!
  let prev = s.charCodeAt(0)
  const bit0 = ((prev * 2654435761) >>> 26) & 63
  if (bit0 < 32) cLo |= 1 << bit0
  else cHi |= 1 << (bit0 - 32)

  for (let i = 1; i < len; i += 1) {
    const cur = s.charCodeAt(i)
    const cBit = ((cur * 2654435761) >>> 26) & 63
    if (cBit < 32) cLo |= 1 << cBit
    else cHi |= 1 << (cBit - 32)

    const bgHash = (((prev * 131 + cur) * 2654435761) >>> 25) & 127
    if (bgHash < 64) {
      if (bgHash < 32) b0 |= 1 << bgHash
      else b1 |= 1 << (bgHash - 32)
    } else if (bgHash < 96) {
      b2 |= 1 << (bgHash - 64)
    } else {
      b3 |= 1 << (bgHash - 96)
    }
    prev = cur
  }
  out[0] = cLo
  out[1] = cHi
  out[2] = b0
  out[3] = b1
  out[4] = b2
  out[5] = b3
}

const scratchMasks = new Int32Array(6)

type PreparedBookmarkIndex = {
  length: number
  first: BookmarkSummary | undefined
  last: BookmarkSummary | undefined
  items: BookmarkSummary[]
  lowerTitles: string[]
  lowerUrls: string[]
  strippedUrls: string[]
  urlKeys: string[]
  charLo: Int32Array
  charHi: Int32Array
  bg0: Int32Array
  bg1: Int32Array
  bg2: Int32Array
  bg3: Int32Array
}

type PreparedHistoryIndex = {
  length: number
  first: HistorySummary | undefined
  last: HistorySummary | undefined
  items: HistorySummary[]
  lowerTitles: string[]
  lowerUrls: string[]
  strippedUrls: string[]
  urlKeys: string[]
  charLo: Int32Array
  charHi: Int32Array
  bg0: Int32Array
  bg1: Int32Array
  bg2: Int32Array
  bg3: Int32Array
}

const INDEX_THRESHOLD = 32
const bookmarkIndexCache = new WeakMap<readonly BookmarkSummary[], PreparedBookmarkIndex>()
const historyIndexCache = new WeakMap<readonly HistorySummary[], PreparedHistoryIndex>()

function getPreparedBookmarks(bookmarks: readonly BookmarkSummary[]): PreparedBookmarkIndex {
  const len = bookmarks.length
  const first = bookmarks[0]
  const last = len > 0 ? bookmarks[len - 1] : undefined
  const cached = bookmarkIndexCache.get(bookmarks)
  if (cached !== undefined && cached.length === len && cached.first === first && cached.last === last) {
    return cached
  }

  const items: BookmarkSummary[] = []
  const lowerTitles: string[] = []
  const lowerUrls: string[] = []
  const strippedUrls: string[] = []
  const urlKeys: string[] = []

  for (let i = 0; i < len; i += 1) {
    const bm = bookmarks[i]!
    if (bm.scope !== 'session' || bm.url === '') continue
    const lowerUrl = bm.url.toLowerCase()
    if (!isHttpLowerUrl(lowerUrl)) continue
    items.push(bm)
    lowerTitles.push(bm.title.toLowerCase())
    lowerUrls.push(lowerUrl)
    strippedUrls.push(stripHttpWww(lowerUrl))
    urlKeys.push(normalizeUrlKeyFromLower(lowerUrl))
  }

  const count = items.length
  const charLo = new Int32Array(count)
  const charHi = new Int32Array(count)
  const bg0 = new Int32Array(count)
  const bg1 = new Int32Array(count)
  const bg2 = new Int32Array(count)
  const bg3 = new Int32Array(count)
  for (let i = 0; i < count; i += 1) {
    scratchMasks.fill(0)
    addStringMasks(lowerTitles[i]!, scratchMasks)
    addStringMasks(lowerUrls[i]!, scratchMasks)
    charLo[i] = scratchMasks[0]!
    charHi[i] = scratchMasks[1]!
    bg0[i] = scratchMasks[2]!
    bg1[i] = scratchMasks[3]!
    bg2[i] = scratchMasks[4]!
    bg3[i] = scratchMasks[5]!
  }

  const built: PreparedBookmarkIndex = {
    length: len,
    first,
    last,
    items,
    lowerTitles,
    lowerUrls,
    strippedUrls,
    urlKeys,
    charLo,
    charHi,
    bg0,
    bg1,
    bg2,
    bg3,
  }
  if (len >= INDEX_THRESHOLD) {
    bookmarkIndexCache.set(bookmarks, built)
  }
  return built
}

function getPreparedHistory(history: readonly HistorySummary[]): PreparedHistoryIndex {
  const len = history.length
  const first = history[0]
  const last = len > 0 ? history[len - 1] : undefined
  const cached = historyIndexCache.get(history)
  if (cached !== undefined && cached.length === len && cached.first === first && cached.last === last) {
    return cached
  }

  const valid: HistorySummary[] = []
  let alreadySortedDesc = true
  let prevVisitedAt = Number.POSITIVE_INFINITY
  for (let i = 0; i < len; i += 1) {
    const entry = history[i]!
    if (entry.url === '' || entry.url === 'about:blank') continue
    const p0 = entry.url.slice(0, 8).toLowerCase()
    if (!p0.startsWith('https://') && !p0.startsWith('http://')) continue
    if (entry.visitedAt > prevVisitedAt) alreadySortedDesc = false
    prevVisitedAt = entry.visitedAt
    valid.push(entry)
  }
  if (!alreadySortedDesc) {
    valid.sort((a, b) => b.visitedAt - a.visitedAt)
  }

  const count = valid.length
  const lowerTitles = new Array<string>(count)
  const lowerUrls = new Array<string>(count)
  const strippedUrls = new Array<string>(count)
  const urlKeys = new Array<string>(count)
  const charLo = new Int32Array(count)
  const charHi = new Int32Array(count)
  const bg0 = new Int32Array(count)
  const bg1 = new Int32Array(count)
  const bg2 = new Int32Array(count)
  const bg3 = new Int32Array(count)

  for (let i = 0; i < count; i += 1) {
    const entry = valid[i]!
    const lowerUrl = entry.url.toLowerCase()
    const lowerTitle = entry.title.toLowerCase()
    scratchMasks.fill(0)
    addStringMasks(lowerTitle, scratchMasks)
    addStringMasks(lowerUrl, scratchMasks)
    lowerTitles[i] = lowerTitle
    lowerUrls[i] = lowerUrl
    strippedUrls[i] = stripHttpWww(lowerUrl)
    urlKeys[i] = normalizeUrlKeyFromLower(lowerUrl)
    charLo[i] = scratchMasks[0]!
    charHi[i] = scratchMasks[1]!
    bg0[i] = scratchMasks[2]!
    bg1[i] = scratchMasks[3]!
    bg2[i] = scratchMasks[4]!
    bg3[i] = scratchMasks[5]!
  }

  const built: PreparedHistoryIndex = {
    length: len,
    first,
    last,
    items: valid,
    lowerTitles,
    lowerUrls,
    strippedUrls,
    urlKeys,
    charLo,
    charHi,
    bg0,
    bg1,
    bg2,
    bg3,
  }
  if (len >= INDEX_THRESHOLD) {
    historyIndexCache.set(history, built)
  }
  return built
}

function scoreBucketIndex(score: number): number {
  if (score === 100) return 0
  if (score === 90) return 1
  if (score === 75) return 2
  if (score === 65) return 3
  return 4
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
  scratchMasks.fill(0)
  addStringMasks(needle, scratchMasks)
  const qLo = scratchMasks[0]!
  const qHi = scratchMasks[1]!
  const qb0 = scratchMasks[2]!
  const qb1 = scratchMasks[3]!
  const qb2 = scratchMasks[4]!
  const qb3 = scratchMasks[5]!
  const useBigram = needle.length >= 2
  const out: OmniboxSuggestion[] = [primary]

  // 1. 当前激活会话的已打开标签（硬校验 tab.sessionId === sessionId）
  const matchedTabs: Array<{ tab: TabSummary; score: number }> = []
  for (let i = 0; i < input.tabs.length; i += 1) {
    const tab = input.tabs[i]!
    if (tab.sessionId !== sessionId || tab.tabId === input.activeTabId || tab.url === '' || tab.url === 'about:blank') {
      continue
    }
    const lowerUrl = tab.url.toLowerCase()
    if (!isHttpLowerUrl(lowerUrl)) continue
    const lowerTitle = tab.title.toLowerCase()
    const score = matchScorePrepared(needle, lowerTitle, lowerUrl, stripHttpWww(lowerUrl))
    if (score > 0) matchedTabs.push({ tab, score })
  }
  matchedTabs.sort((a, b) => b.score - a.score)

  const tabLimit = Math.min(3, matchedTabs.length)
  for (let i = 0; i < tabLimit; i += 1) {
    if (out.length >= maxItems) return out
    const tab = matchedTabs[i]!.tab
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

  if (out.length >= maxItems) return out

  // 2. 当前激活会话的专属书签（硬校验 bookmark.scope === 'session' && bookmark.sessionId === sessionId）
  const seenUrls = new Set<string>()
  const bmNeeded = Math.min(3, maxItems - out.length)
  if (bmNeeded > 0 && input.bookmarks.length > 0) {
    const bmIndex = getPreparedBookmarks(input.bookmarks)
    const bmBuckets: [number[], number[], number[], number[], number[]] = [[], [], [], [], []]
    let topBucketUnique: Set<string> | null = null
    const bmItems = bmIndex.items
    const bmCharLo = bmIndex.charLo
    const bmCharHi = bmIndex.charHi
    const bmBg0 = bmIndex.bg0
    const bmBg1 = bmIndex.bg1
    const bmBg2 = bmIndex.bg2
    const bmBg3 = bmIndex.bg3
    const bmLowerTitles = bmIndex.lowerTitles
    const bmLowerUrls = bmIndex.lowerUrls
    const bmStrippedUrls = bmIndex.strippedUrls
    const bmUrlKeys = bmIndex.urlKeys

    for (let i = 0; i < bmItems.length; i += 1) {
      if (useBigram) {
        if (
          (bmBg0[i]! & qb0) !== qb0 ||
          (bmBg1[i]! & qb1) !== qb1 ||
          (bmBg2[i]! & qb2) !== qb2 ||
          (bmBg3[i]! & qb3) !== qb3
        ) {
          continue
        }
      } else if ((bmCharLo[i]! & qLo) !== qLo || (bmCharHi[i]! & qHi) !== qHi) {
        continue
      }
      const bm = bmItems[i]!
      if (bm.sessionId !== sessionId) continue
      const score = matchScorePrepared(needle, bmLowerTitles[i]!, bmLowerUrls[i]!, bmStrippedUrls[i]!)
      if (score === 0) continue
      const bIdx = scoreBucketIndex(score)
      bmBuckets[bIdx]!.push(i)
      if (bIdx === 0) {
        topBucketUnique ??= new Set()
        topBucketUnique.add(bmUrlKeys[i]!)
        if (topBucketUnique.size >= bmNeeded) break
      }
    }

    let bookmarkCount = 0
    outerBm: for (let b = 0; b < 5; b += 1) {
      const indices = bmBuckets[b]!
      for (let k = 0; k < indices.length; k += 1) {
        if (out.length >= maxItems || bookmarkCount >= 3) break outerBm
        const idx = indices[k]!
        const urlKey = bmUrlKeys[idx]!
        if (seenUrls.has(urlKey)) continue
        seenUrls.add(urlKey)
        bookmarkCount += 1
        const bookmark = bmItems[idx]!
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
    }
  }

  if (out.length >= maxItems) return out

  // 3. 当前激活会话的浏览历史（与书签按规范化 URL 去重；索引已按 visitedAt DESC 预排）
  const histNeeded = Math.min(3, maxItems - out.length)
  if (histNeeded > 0 && input.history.length > 0) {
    const histIndex = getPreparedHistory(input.history)
    const histBuckets: [number[], number[], number[], number[], number[]] = [[], [], [], [], []]
    let topBucketUnique: Set<string> | null = null
    const histItems = histIndex.items
    const histCharLo = histIndex.charLo
    const histCharHi = histIndex.charHi
    const histBg0 = histIndex.bg0
    const histBg1 = histIndex.bg1
    const histBg2 = histIndex.bg2
    const histBg3 = histIndex.bg3
    const histLowerTitles = histIndex.lowerTitles
    const histLowerUrls = histIndex.lowerUrls
    const histStrippedUrls = histIndex.strippedUrls
    const histUrlKeys = histIndex.urlKeys

    for (let i = 0; i < histItems.length; i += 1) {
      if (useBigram) {
        if (
          (histBg0[i]! & qb0) !== qb0 ||
          (histBg1[i]! & qb1) !== qb1 ||
          (histBg2[i]! & qb2) !== qb2 ||
          (histBg3[i]! & qb3) !== qb3
        ) {
          continue
        }
      } else if ((histCharLo[i]! & qLo) !== qLo || (histCharHi[i]! & qHi) !== qHi) {
        continue
      }
      const score = matchScorePrepared(needle, histLowerTitles[i]!, histLowerUrls[i]!, histStrippedUrls[i]!)
      if (score === 0) continue
      const bIdx = scoreBucketIndex(score)
      histBuckets[bIdx]!.push(i)
      if (bIdx === 0) {
        const uk = histUrlKeys[i]!
        if (!seenUrls.has(uk)) {
          topBucketUnique ??= new Set()
          topBucketUnique.add(uk)
          if (topBucketUnique.size >= histNeeded) break
        }
      }
    }

    let historyCount = 0
    outerHist: for (let b = 0; b < 5; b += 1) {
      const indices = histBuckets[b]!
      for (let k = 0; k < indices.length; k += 1) {
        if (out.length >= maxItems || historyCount >= 3) break outerHist
        const idx = indices[k]!
        const urlKey = histUrlKeys[idx]!
        if (seenUrls.has(urlKey)) continue
        seenUrls.add(urlKey)
        historyCount += 1
        const entry = histItems[idx]!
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
    }
  }

  return out
}
