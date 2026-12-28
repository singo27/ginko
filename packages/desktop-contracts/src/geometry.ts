/**
 * 壳层 ↔ main 共用的几何类型（纯数据，零依赖）。
 *
 * 单独成文件是为了打断 `protocol.ts ↔ surface.ts` 的类型循环：
 * 两组矩形既被协议快照使用，也被浮层几何使用。
 */

/** 主内容承载矩形（窗口内容坐标系）。 */
export type ViewportRect = { x: number; y: number; width: number; height: number }

/** 尺寸（渲染器只报内在尺寸，不报最终坐标）。 */
export type Size = { width: number; height: number }

/** 拖拽增量（通用二维位移）。 */
export type PointDelta = { x: number; y: number }

/**
 * DIP / 屏幕域拖拽增量（`decisions/0039` 三单位域契约）：
 * 运行时形状保持 `{ x, y }` 与 `PointDelta` 兼容，在类型层显式标明该增量已处于 DIP / 屏幕域
 * （如 `event.screenX/screenY` 差值），进入 `main` 的 `ui_moveSurface` 后严禁再乘 `uiScale`。
 */
export type DipDelta = PointDelta & { readonly __unit?: 'dip' }

/** 构造 DIP / 屏幕域增量（零运行时开销，仅收紧类型域）。 */
export function asDipDelta(x: number, y: number): DipDelta {
  return { x, y }
}

/** 壳层按钮锚点矩形（窗口内容坐标系，供浮层锚定 / flip / 视口夹取）。 */
export type OverlayAnchorRect = { x: number; y: number; width: number; height: number }

/** 屏幕工作区 / 窗口矩形（纯数据，避免 contracts 依赖 Electron 的 Display 类型）。 */
export type WorkAreaRect = { x: number; y: number; width: number; height: number }

/**
 * 恢复窗口几何前的屏幕可见性收敛：完全落在所有显示器之外（拔掉外接屏 / 负坐标）
 * 时把窗口移回主屏并收敛到工作区大小，避免「App 启动了但窗口看不见」。
 * 部分可见的多屏窗口保持原坐标，只收敛到目标工作区内。
 */
export function clampRectToWorkAreas(
  rect: WorkAreaRect,
  workAreas: readonly WorkAreaRect[],
  minSize: { width: number; height: number } = { width: 640, height: 480 },
): WorkAreaRect {
  const validAreas = workAreas.filter(
    (area) =>
      Number.isFinite(area.x) &&
      Number.isFinite(area.y) &&
      Number.isFinite(area.width) &&
      Number.isFinite(area.height) &&
      area.width > 0 &&
      area.height > 0,
  )
  if (validAreas.length === 0) return rect
  const minWidth = Number.isFinite(minSize.width) && minSize.width > 0 ? minSize.width : 640
  const minHeight = Number.isFinite(minSize.height) && minSize.height > 0 ? minSize.height : 480
  const safeWidth = Number.isFinite(rect.width) ? rect.width : minWidth
  const safeHeight = Number.isFinite(rect.height) ? rect.height : minHeight
  const width = Math.max(minWidth, safeWidth)
  const height = Math.max(minHeight, safeHeight)
  const hasFiniteOrigin = Number.isFinite(rect.x) && Number.isFinite(rect.y)
  let best: { area: WorkAreaRect; overlap: number } | null = null
  if (hasFiniteOrigin) {
    for (const area of validAreas) {
      const overlapX = Math.min(rect.x + width, area.x + area.width) - Math.max(rect.x, area.x)
      const overlapY = Math.min(rect.y + height, area.y + area.height) - Math.max(rect.y, area.y)
      if (overlapX <= 0 || overlapY <= 0) continue
      // 至少露出 120×80 才算「看得见」，否则按离屏处理。
      if (overlapX < 120 || overlapY < 80) continue
      const overlap = overlapX * overlapY
      if (best === null || overlap > best.overlap) best = { area, overlap }
    }
  }
  const area = best?.area ?? validAreas[0]!
  const clampedWidth = Math.min(width, area.width)
  const clampedHeight = Math.min(height, area.height)
  const desiredX = best === null ? area.x + Math.round((area.width - clampedWidth) / 2) : rect.x
  const desiredY = best === null ? area.y + Math.round((area.height - clampedHeight) / 2) : rect.y
  const maxX = area.x + area.width - clampedWidth
  const maxY = area.y + area.height - clampedHeight
  return {
    x: Math.min(Math.max(desiredX, area.x), maxX),
    y: Math.min(Math.max(desiredY, area.y), maxY),
    width: clampedWidth,
    height: clampedHeight,
  }
}

/** `window_sessions.geometry_json` 的持久化形状（bounds + 窗口状态）。 */
export type PersistedWindowGeometry = WorkAreaRect & { maximized?: boolean; fullScreen?: boolean }

/**
 * 解析 `window_sessions.geometry_json`；非法或明显不合理的几何返回 null（退回默认窗口尺寸）。
 * 最大化 / 全屏是可选扩展字段：旧记录缺省按普通窗口恢复。
 */
export function parseWindowGeometryJson(json: string): PersistedWindowGeometry | null {
  try {
    const value = JSON.parse(json) as Partial<PersistedWindowGeometry>
    if (
      typeof value.x === 'number' &&
      typeof value.y === 'number' &&
      typeof value.width === 'number' &&
      typeof value.height === 'number' &&
      Number.isFinite(value.x) &&
      Number.isFinite(value.y) &&
      Number.isFinite(value.width) &&
      Number.isFinite(value.height) &&
      value.width >= 640 &&
      value.height >= 480
    ) {
      return {
        x: value.x,
        y: value.y,
        width: value.width,
        height: value.height,
        ...(value.maximized === true ? { maximized: true } : {}),
        ...(value.fullScreen === true ? { fullScreen: true } : {}),
      }
    }
  } catch {
    // 非法 JSON 按无记录处理
  }
  return null
}
