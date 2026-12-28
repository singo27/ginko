/** 浏览历史展示口径（纯函数）：条目类型与按本地日期分组。设置分栏与气泡共用。 */
import type { HistorySummary } from '@ginko/desktop-contracts'

/**
 * 历史条目视图（与 `history_search` 输出同构）。
 *
 * 类型从 `useRecords` 抽到这里，让纯展示组件只依赖纯函数模块，不反向依赖 composable。
 */
export type HistoryEntry = HistorySummary

export type HistoryDayGroup = {
  key: string
  entries: HistoryEntry[]
}

const ZH_DAY_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
})

type CachedDaySpan = {
  startMs: number
  endMs: number
  key: string
}

const MAX_CACHED_DAY_SPANS = 1_024
const daySpanByStartMs = new Map<number, CachedDaySpan>()

function resolveLocalDaySpan(timestamp: number): CachedDaySpan {
  const d = new Date(timestamp)
  const year = d.getFullYear()
  const month = d.getMonth()
  const day = d.getDate()
  const startMs = new Date(year, month, day).getTime()
  const cached = daySpanByStartMs.get(startMs)
  if (cached !== undefined && timestamp >= cached.startMs && timestamp < cached.endMs) {
    return cached
  }
  const endMs = new Date(year, month, day + 1).getTime()
  const span: CachedDaySpan = {
    startMs,
    endMs,
    key: ZH_DAY_FORMATTER.format(d),
  }
  if (daySpanByStartMs.size >= MAX_CACHED_DAY_SPANS) {
    daySpanByStartMs.clear()
  }
  daySpanByStartMs.set(startMs, span)
  return span
}

/** 按本地日期（`zh-CN` 年/月/日）分组，保持输入顺序（新的在前）；相邻同一天才并入一组。 */
export function groupHistoryByDay(entries: HistoryEntry[]): HistoryDayGroup[] {
  if (entries.length === 0) return []
  const groups: HistoryDayGroup[] = []
  let activeSpan: CachedDaySpan | null = null
  let currentGroup: HistoryDayGroup | null = null

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    const ts = entry.visitedAt
    let key: string
    if (activeSpan !== null && ts >= activeSpan.startMs && ts < activeSpan.endMs) {
      key = activeSpan.key
    } else {
      activeSpan = resolveLocalDaySpan(ts)
      key = activeSpan.key
    }
    if (currentGroup === null || currentGroup.key !== key) {
      currentGroup = { key, entries: [entry] }
      groups.push(currentGroup)
    } else {
      currentGroup.entries.push(entry)
    }
  }
  return groups
}

export const DAY_HEADER_HEIGHT = 32
export const HISTORY_ROW_HEIGHT = 48

export type FlattenedHistoryRow =
  | {
      kind: 'day'
      key: string
      label: string
      count: number
      collapsed: boolean
      height: number
    }
  | {
      kind: 'entry'
      entry: HistoryEntry
      height: number
    }

/** 把按天分组的浏览历史展平为虚拟列表行（搜索态自动展开全部命中分组）。 */
export function flattenHistoryRows(
  groups: readonly HistoryDayGroup[],
  collapsedDays: ReadonlySet<string>,
  forceExpandAll = false,
): FlattenedHistoryRow[] {
  let totalRows = 0
  for (let g = 0; g < groups.length; g += 1) {
    const group = groups[g]!
    const collapsed = !forceExpandAll && collapsedDays.has(group.key)
    totalRows += collapsed ? 1 : 1 + group.entries.length
  }
  const rows = new Array<FlattenedHistoryRow>(totalRows)
  let offset = 0
  for (let g = 0; g < groups.length; g += 1) {
    const group = groups[g]!
    const entries = group.entries
    const collapsed = !forceExpandAll && collapsedDays.has(group.key)
    rows[offset++] = {
      kind: 'day',
      key: group.key,
      label: group.key,
      count: entries.length,
      collapsed,
      height: DAY_HEADER_HEIGHT,
    }
    if (!collapsed) {
      for (let e = 0; e < entries.length; e += 1) {
        rows[offset++] = {
          kind: 'entry',
          entry: entries[e]!,
          height: HISTORY_ROW_HEIGHT,
        }
      }
    }
  }
  return rows
}
