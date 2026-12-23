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

type PreparedVirtualLayout = {
  length: number
  first: unknown
  last: unknown
  firstHeight: number
  lastHeight: number
  tops: Float64Array
  heights: Float64Array
  totalHeight: number
}

const layoutCache = new WeakMap<readonly VirtualItem<unknown>[], PreparedVirtualLayout>()

function getPreparedLayout<T>(items: readonly VirtualItem<T>[]): PreparedVirtualLayout {
  const len = items.length
  const first = items[0]
  const last = items[len - 1]
  const firstHeight = first?.height ?? 0
  const lastHeight = last?.height ?? 0
  const keyRef = items as unknown as readonly VirtualItem<unknown>[]
  const cached = layoutCache.get(keyRef)
  if (
    cached !== undefined &&
    cached.length === len &&
    cached.first === first &&
    cached.last === last &&
    cached.firstHeight === firstHeight &&
    cached.lastHeight === lastHeight
  ) {
    return cached
  }

  const tops = new Float64Array(len)
  const heights = new Float64Array(len)
  let totalHeight = 0
  for (let i = 0; i < len; i += 1) {
    const rawH = items[i]?.height ?? 0
    const h = rawH > 0 ? rawH : 0
    tops[i] = totalHeight
    heights[i] = h
    totalHeight += h
  }

  const built: PreparedVirtualLayout = {
    length: len,
    first,
    last,
    firstHeight,
    lastHeight,
    tops,
    heights,
    totalHeight,
  }
  if (len >= 32) {
    layoutCache.set(keyRef, built)
  }
  return built
}

/** 二分查找第一个底部超过 `scrollTop` 的条目索引。 */
function findStartIndex(tops: Float64Array, heights: Float64Array, scrollTop: number): number {
  let low = 0
  let high = tops.length - 1
  let result = tops.length
  while (low <= high) {
    const mid = (low + high) >> 1
    const bottom = tops[mid]! + heights[mid]!
    if (bottom > scrollTop) {
      result = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return result
}

/** 二分查找第一个顶部 `>= limitY` 的条目索引（替代长视口下的线性步进）。 */
function findEndIndex(tops: Float64Array, startFrom: number, limitY: number): number {
  let low = startFrom
  let high = tops.length - 1
  let result = tops.length
  while (low <= high) {
    const mid = (low + high) >> 1
    if (tops[mid]! >= limitY) {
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

  const { tops, heights, totalHeight } = getPreparedLayout(items)
  const rawStart = findStartIndex(tops, heights, safeScrollTop)
  const startIndex = Math.max(0, Math.min(items.length - 1, rawStart) - safeOverscan)
  const limitY = safeScrollTop + safeViewport
  const rawEnd = rawStart < items.length ? findEndIndex(tops, rawStart, limitY) : items.length
  const endIndex = Math.min(items.length, rawEnd + safeOverscan)
  const offsetY = tops[startIndex] ?? 0

  const visibleItems = new Array<PositionedVirtualItem<T>>(Math.max(0, endIndex - startIndex))
  let outIdx = 0
  for (let i = startIndex; i < endIndex; i += 1) {
    const item = items[i]
    if (item === undefined) continue
    visibleItems[outIdx++] = {
      ...item,
      index: i,
      top: tops[i] ?? 0,
    }
  }
  if (outIdx < visibleItems.length) visibleItems.length = outIdx

  return { totalHeight, offsetY, startIndex, endIndex, visibleItems }
}
