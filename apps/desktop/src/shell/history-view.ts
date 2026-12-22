/** 浏览历史展示口径（纯函数）：条目类型与按本地日期分组。设置分栏与气泡共用。 */
import type { HistorySummary } from '@ginko/contracts'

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

/** 按本地日期（`zh-CN` 年/月/日）分组，保持输入顺序（新的在前）；相邻同一天才并入一组。 */
export function groupHistoryByDay(entries: HistoryEntry[]): HistoryDayGroup[] {
  const groups: HistoryDayGroup[] = []
  let currentKey = ''
  for (const entry of entries) {
    const key = new Date(entry.visitedAt).toLocaleDateString('zh-CN', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    })
    if (key !== currentKey) {
      groups.push({ key, entries: [] })
      currentKey = key
    }
    groups[groups.length - 1]?.entries.push(entry)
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
  const rows: FlattenedHistoryRow[] = []
  for (const group of groups) {
    const collapsed = !forceExpandAll && collapsedDays.has(group.key)
    rows.push({
      kind: 'day',
      key: group.key,
      label: group.key,
      count: group.entries.length,
      collapsed,
      height: DAY_HEADER_HEIGHT,
    })
    if (!collapsed) {
      for (const entry of group.entries) {
        rows.push({
          kind: 'entry',
          entry,
          height: HISTORY_ROW_HEIGHT,
        })
      }
    }
  }
  return rows
}
