/**
 * 壳层模块级 composable 状态重置注册表（供单测与会话清理统一复原瞬态缓存）。
 *
 * 纪律：仅在单测或显式生命周期复位时调用 `resetAllShellComposables()`，
 * 避免模块级 `ref` / `reactive` / 定时器跨测试用例泄漏。
 */

const resetters = new Set<() => void>()

/** 注册一个模块级 composable 重置函数；返回注销句柄。 */
export function registerShellComposableReset(resetFn: () => void): () => void {
  resetters.add(resetFn)
  return () => {
    resetters.delete(resetFn)
  }
}

/** 执行全部已注册的 composable 状态复位函数。 */
export function resetAllShellComposables(): void {
  for (const resetFn of resetters) {
    resetFn()
  }
}
