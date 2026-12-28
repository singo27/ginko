/**
 * `WindowHost` 视图几何 diff、缩放、圆角与沙箱探测纯辅助。
 */
import * as electron from 'electron'
import type { WebContentsView } from 'electron'
import type { ViewportRect } from '@ginko/desktop-contracts'

/** 主卡片 `rounded-[12px]` 减去 `1px` 描边的同心圆角（`decisions/0056`）。 */
export const VIEWPORT_CONCENTRIC_RADIUS_PX = 11

export type AppliedViewState = {
  rect: ViewportRect | null
  visible: boolean
}

function isElectronAppPackaged(): boolean {
  try {
    if (!('app' in electron)) return false
    return (electron as { app?: { isPackaged?: boolean } }).app?.isPackaged === true
  } catch {
    return false
  }
}

export function isSilentTestWindowMode(): boolean {
  if (isElectronAppPackaged()) return false
  return process.env.GINKO_SELF_TEST === '1' || process.env.GINKO_BENCH === '1'
}

export function emptyRect(): ViewportRect {
  return { x: 0, y: 0, width: 0, height: 0 }
}

export function sameRect(a: ViewportRect | null | undefined, b: ViewportRect): boolean {
  return a !== null && a !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** 读取 Chromium 真实 WebPreferences.sandbox（类型定义未暴露 getLastWebPreferences）。 */
export function readSandboxFlag(contents: Electron.WebContents): boolean {
  const reader = contents as Electron.WebContents & {
    getLastWebPreferences?: () => { sandbox?: boolean }
  }
  return reader.getLastWebPreferences?.()?.sandbox === true
}

export function applyViewZoom(view: WebContentsView | null, scale: number): void {
  if (view === null || view.webContents.isDestroyed()) return
  try {
    view.webContents.setZoomFactor(scale)
  } catch {
    // 视图正在销毁时忽略
  }
}

export function applyViewportRadius(view: WebContentsView | null, scale: number): void {
  if (view === null || typeof view.setBorderRadius !== 'function') return
  try {
    if (view.webContents.isDestroyed()) return
    view.setBorderRadius(Math.max(0, Math.round(VIEWPORT_CONCENTRIC_RADIUS_PX * scale)))
  } catch {
    // 视图已销毁时忽略
  }
}

export function applyBoundsLayer(
  appliedViewState: WeakMap<WebContentsView, AppliedViewState>,
  view: WebContentsView | null,
  rect: ViewportRect,
  dormantWhenEmpty = false,
): void {
  if (view === null) return
  try {
    if (view.webContents.isDestroyed()) return
    const prev = appliedViewState.get(view)
    const nextVisible = rect.width > 0 && rect.height > 0
    if (prev !== undefined && sameRect(prev.rect, rect) && prev.visible === nextVisible) return
    view.setBounds(rect)
    if (dormantWhenEmpty && prev?.visible !== nextVisible) {
      if (nextVisible) {
        view.webContents.setBackgroundThrottling?.(false)
        if (typeof view.setVisible === 'function') view.setVisible(true)
      } else {
        if (typeof view.setVisible === 'function') view.setVisible(false)
        view.webContents.setBackgroundThrottling?.(true)
      }
    }
    appliedViewState.set(view, { rect: { ...rect }, visible: nextVisible })
  } catch {
    // 已销毁
  }
}

/**
 * 网页 / 拦截层专用 diff 执行器：隐藏时用 `setVisible(false)` 保留上次有效矩形，
 * 避免把网页 resize 到 `0×0` 触发额外重排与图表/布局破坏；显示时先落定新矩形再 `setVisible(true)`。
 */
export function applyVisibilityLayer(
  appliedViewState: WeakMap<WebContentsView, AppliedViewState>,
  view: WebContentsView | null,
  layer: { rect: ViewportRect; visible: boolean } | undefined,
  throttleWhenHidden = false,
): void {
  if (view === null || layer === undefined) return
  try {
    if (view.webContents.isDestroyed()) return
    const prev = appliedViewState.get(view)
    if (!layer.visible) {
      if (prev?.visible === false) return
      if (typeof view.setVisible === 'function') {
        view.setVisible(false)
        appliedViewState.set(view, { rect: prev?.rect ?? null, visible: false })
      } else {
        const empty = emptyRect()
        view.setBounds(empty)
        appliedViewState.set(view, { rect: empty, visible: false })
      }
      if (throttleWhenHidden) view.webContents.setBackgroundThrottling?.(true)
      return
    }
    if (!sameRect(prev?.rect, layer.rect)) {
      view.setBounds(layer.rect)
    }
    if (prev?.visible !== true) {
      if (throttleWhenHidden) view.webContents.setBackgroundThrottling?.(false)
      if (typeof view.setVisible === 'function') view.setVisible(true)
    }
    appliedViewState.set(view, { rect: { ...layer.rect }, visible: true })
  } catch {
    // 已销毁
  }
}
