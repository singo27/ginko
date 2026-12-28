/**
 * 界面整体缩放契约（`decisions/0039`）。
 *
 * 三单位域铁律：
 * - **UI 单位**：布局常量以 1x 定义，只在计划器出口乘一次 `uiScale` 得 DIP；
 * - **文档内 CSS px**：渲染器上报的度量 / 锚点 / `intrinsicSize` 进 main 时乘 `uiScale`；
 * - **DIP / 屏幕域**：`setBounds` / `getContentBounds` / `titleBarOverlay` 不再乘；
 *   `event.screenX/screenY` 属屏幕域，禁止一律乘 `uiScale`；
 * - **DIP → 文档内 CSS px**：overlay 视图被 `uiScale` 缩放，渲染前除以它（`OverlayProjection.uiScale`）。
 */

import type { DipDelta, PointDelta } from './geometry'

export const UI_SCALE_STEPS = [0.85, 0.9, 1, 1.1, 1.25, 1.5] as const

export type UiScale = (typeof UI_SCALE_STEPS)[number]

export const DEFAULT_UI_SCALE: UiScale = 1
export const MIN_UI_SCALE: UiScale = 0.85
export const MAX_UI_SCALE: UiScale = 1.5

/** 越界夹取到 [MIN, MAX]，四舍五入到两位小数，并吸附到最近的档位。 */
export function normalizeUiScale(value: unknown): UiScale {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  const clamped = Math.min(MAX_UI_SCALE, Math.max(MIN_UI_SCALE, Math.round(value * 100) / 100))
  let nearest: UiScale = 1
  let best = Number.POSITIVE_INFINITY
  for (const step of UI_SCALE_STEPS) {
    const distance = Math.abs(step - clamped)
    if (distance < best) {
      best = distance
      nearest = step
    }
  }
  return nearest
}

/** UI 单位 → DIP（只取整一次；调用方不得再 round）。 */
export function uiUnitToDip(uiUnits: number, scale: UiScale): number {
  return Math.round(uiUnits * scale)
}

/** 文档内 CSS px → DIP（入口唯一换算）。 */
export function cssPxToDip(cssPx: number, scale: UiScale): number {
  return Math.round(cssPx * scale)
}

/** 文档内 CSS px 位移 → DIP 位移（仅用于文档坐标差值；`screenX/screenY` 已属 DIP 域不得再乘）。 */
export function cssPxDeltaToDip(delta: PointDelta, scale: UiScale): DipDelta {
  return { x: cssPxToDip(delta.x, scale), y: cssPxToDip(delta.y, scale) }
}

/** 是否为合法档位。 */
export function isUiScale(value: unknown): value is UiScale {
  return typeof value === 'number' && (UI_SCALE_STEPS as readonly number[]).includes(value)
}
