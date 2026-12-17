/**
 * 定高 / 已知高度列表的纯函数虚拟窗口计算（零 DOM 依赖，便于纯单测）。
 */

export type VirtualItem<T> = {
  key: string
  height: number
  data: T
}

export type PositionedVirtualItem<T> = VirtualItem<T> & {
  index: number
  top: number
}

export type VirtualWindowResult<T> = {
  totalHeight: number
  offsetY: number
  startIndex: number
  endIndex: number
  visibleItems: Array<PositionedVirtualItem<T>>
}

/** 二分查找第一个底部超过 `scrollTop` 的条目索引。 */
function findStartIndex(tops: readonly number[], heights: readonly number[], scrollTop: number): number {
  let low = 0
  let high = tops.length - 1
  let result = tops.length
  while (low <= high) {
    const mid = (low + high) >> 1
    const bottom = (tops[mid] ?? 0) + (heights[mid] ?? 0)
    if (bottom > scrollTop) {
      result = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return result
}

export function computeVirtualWindow<T>(
  items: readonly VirtualItem<T>[],
  scrollTop: number,
  viewportHeight: number,
  overscan = 8,
): VirtualWindowResult<T> {
  if (items.length === 0) {
    return { totalHeight: 0, offsetY: 0, startIndex: 0, endIndex: 0, visibleItems: [] }
  }
  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0)
  const safeViewport = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 400)
  const safeOverscan = Math.max(0, overscan)

  const tops: number[] = new Array(items.length)
  const heights: number[] = new Array(items.length)
  let totalHeight = 0
  for (let i = 0; i < items.length; i += 1) {
    const h = Math.max(0, items[i]?.height ?? 0)
    tops[i] = totalHeight
    heights[i] = h
    totalHeight += h
  }

  const rawStart = findStartIndex(tops, heights, safeScrollTop)
  const startIndex = Math.max(0, Math.min(items.length - 1, rawStart) - safeOverscan)
  const limitY = safeScrollTop + safeViewport
  let rawEnd = rawStart
  while (rawEnd < items.length && (tops[rawEnd] ?? 0) < limitY) {
    rawEnd += 1
  }
  const endIndex = Math.min(items.length, rawEnd + safeOverscan)
  const offsetY = tops[startIndex] ?? 0

  const visibleItems: Array<PositionedVirtualItem<T>> = []
  for (let i = startIndex; i < endIndex; i += 1) {
    const item = items[i]
    if (item === undefined) continue
    visibleItems.push({
      ...item,
      index: i,
      top: tops[i] ?? 0,
    })
  }

  return { totalHeight, offsetY, startIndex, endIndex, visibleItems }
}
