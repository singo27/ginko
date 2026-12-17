/** 壳层展示格式化（时间 / 字节数）：纯函数，无业务口径。 */

/** 本地时间字符串（`zh-CN`，24 小时制）。 */
export function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false })
}

/** 字节数 → 可读单位（与拆分前一致：0 B / 1 位小数起）。 */
export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index] ?? 'B'}`
}

/** 只显示本地时间（HH:mm:ss），供已按日期分组的历史列表使用。 */
export function formatClock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false })
}
