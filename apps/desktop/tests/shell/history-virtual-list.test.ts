import { describe, expect, it } from 'vitest'
import { computeVirtualWindow } from '../../src/shell/virtual-list'
import {
  DAY_HEADER_HEIGHT,
  HISTORY_ROW_HEIGHT,
  flattenHistoryRows,
  groupHistoryByDay,
  type HistoryEntry,
} from '../../src/shell/history-view'

function makeEntries(count: number, baseTs = 1_765_400_000_000): HistoryEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: count - idx,
    url: `https://example.com/${idx}`,
    title: `页面 ${idx}`,
    visitedAt: baseTs - idx * 60_000,
  }))
}

describe('virtual-list：computeVirtualWindow', () => {
  it('空列表返回零高度与空可见项', () => {
    expect(computeVirtualWindow([], 0, 400)).toEqual({
      totalHeight: 0,
      offsetY: 0,
      startIndex: 0,
      endIndex: 0,
      visibleItems: [],
    })
  })

  it('按 scrollTop 与 viewportHeight 精确切分窗口并应用 overscan', () => {
    const items = Array.from({ length: 1000 }, (_, i) => ({
      key: `k:${i}`,
      height: 48,
      data: i,
    }))
    const win = computeVirtualWindow(items, 48 * 100, 480, 4)
    expect(win.totalHeight).toBe(48_000)
    expect(win.startIndex).toBe(96)
    expect(win.endIndex).toBe(114)
    expect(win.offsetY).toBe(96 * 48)
    expect(win.visibleItems[0]?.data).toBe(96)
    expect(win.visibleItems[win.visibleItems.length - 1]?.data).toBe(113)
  })
})

describe('history-view：flattenHistoryRows 按天折叠与搜索展开', () => {
  it('折叠某一天时仅保留该天日期头且隐藏其下条目，搜索态强制展开', () => {
    const day1 = new Date('2026-12-08T12:00:00Z').getTime()
    const day2 = new Date('2026-12-07T12:00:00Z').getTime()
    const entries: HistoryEntry[] = [
      ...makeEntries(2, day1),
      ...makeEntries(3, day2).map((e, i) => ({ ...e, id: 100 + i })),
    ]
    const groups = groupHistoryByDay(entries)
    expect(groups).toHaveLength(2)

    const collapsedDays = new Set<string>([groups[0]!.key])
    const collapsedRows = flattenHistoryRows(groups, collapsedDays, false)
    expect(collapsedRows).toHaveLength(1 + 1 + 3)
    expect(collapsedRows[0]).toMatchObject({
      kind: 'day',
      collapsed: true,
      count: 2,
      height: DAY_HEADER_HEIGHT,
    })
    expect(collapsedRows[1]).toMatchObject({
      kind: 'day',
      collapsed: false,
      count: 3,
      height: DAY_HEADER_HEIGHT,
    })
    expect(collapsedRows[2]).toMatchObject({
      kind: 'entry',
      height: HISTORY_ROW_HEIGHT,
    })

    // 搜索态自动展开
    const expandedInSearch = flattenHistoryRows(groups, collapsedDays, true)
    expect(expandedInSearch).toHaveLength(1 + 2 + 1 + 3)
    expect(expandedInSearch[0]).toMatchObject({ kind: 'day', collapsed: false })
  })
})
