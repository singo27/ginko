/**
 * 浮层几何换算：main 求解并下发的是 DIP，而浮层文档被 `uiScale` 缩放，
 * 文档内 CSS px = DIP / uiScale（`docs/design/01-browser/window-and-surface.md` §4.5 三单位域）。
 *
 * 少了这一步，缩放不为 1 时气泡会按缩放倍数向右下漂移并整体放大；窗口越大漂得越远，
 * 最大化时直接被窗口右缘裁掉。
 */
import type { ViewportRect } from '@ginko/desktop-contracts'

export type CssBox = { left: number; top: number; width: number; height: number }

/** 把相对 `overlayRect` 的 DIP 矩形换算成浮层文档内 CSS px。 */
export function surfaceCssBox(rect: ViewportRect, overlay: ViewportRect, uiScale: number): CssBox {
  const scale = Number.isFinite(uiScale) && uiScale > 0 ? uiScale : 1
  return {
    left: Math.round((rect.x - overlay.x) / scale),
    top: Math.round((rect.y - overlay.y) / scale),
    width: Math.round(rect.width / scale),
    height: Math.round(rect.height / scale),
  }
}
