/**
 * 视图计划器：纯函数求解五槽位矩形、catcher、遮挡度与焦点归属。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §4。
 *
 * 不读 Electron、不读时间、不写状态。
 */
import {
  NOTICE_ITEM_EXPANDED_HEIGHT_PX,
  NOTICE_ITEM_GAP_PX,
  NOTICE_ITEM_HEIGHT_PX,
  NOTICE_REGION_INSET_PX,
  NOTICE_REGION_MAX_HEIGHT_PX,
  NOTICE_REGION_WIDTH_PX,
  SURFACE_DEFAULT_FLOAT_SIZE,
  SURFACE_DEFAULT_POPOVER_SIZE,
  SURFACE_DOCK_RIGHT_OFFSET_PX,
  SURFACE_DOCK_STACK_GAP_PX,
  SURFACE_DOCK_TOP_OFFSET_PX,
  SURFACE_SAFE_INSET_PX,
  PACKAGE_ID_PATTERN,
  type FocusOwner,
  type SurfaceSpec,
  type ViewPlan,
  type ViewportRect,
  type WindowContentMode,
} from '@ginko/desktop-contracts'

const NOTICE_REGION_MIN_WIDTH = 240
export const DEVTOOLS_SPLIT_GAP_PX = 6
export const DEVTOOLS_MIN_WIDTH_PX = 240
export const DEVTOOLS_MIN_HEIGHT_PX = 160
const PAGE_MIN_WIDTH_WITH_DEVTOOLS_PX = 280
const PAGE_MIN_HEIGHT_WITH_DEVTOOLS_PX = 180
const EMPTY: ViewportRect = { x: 0, y: 0, width: 0, height: 0 }

/** 纯函数求解停靠 DevTools 与 page 的共享 `contentRect` 切分（DIP），供计划器与投影复用。 */
export function solveDockedDevToolsLayout(
  contentRect: ViewportRect,
  devtools: { open: boolean; dock: 'right' | 'bottom'; sizePx: number } | undefined,
): { pageRect: ViewportRect; devtoolsRect: ViewportRect; appliedSizePx: number } {
  if (devtools === undefined || !devtools.open) {
    return { pageRect: contentRect, devtoolsRect: EMPTY, appliedSizePx: 0 }
  }
  const gap = DEVTOOLS_SPLIT_GAP_PX
  if (devtools.dock === 'right' && contentRect.width > DEVTOOLS_MIN_WIDTH_PX + gap + 120) {
    const maxDevtoolsW = Math.max(DEVTOOLS_MIN_WIDTH_PX, contentRect.width - PAGE_MIN_WIDTH_WITH_DEVTOOLS_PX - gap)
    const devtoolsW = Math.max(DEVTOOLS_MIN_WIDTH_PX, Math.min(Math.round(devtools.sizePx), maxDevtoolsW))
    const pageW = Math.max(120, contentRect.width - devtoolsW - gap)
    const actualDevtoolsW = Math.max(0, contentRect.width - pageW - gap)
    return {
      pageRect: { x: contentRect.x, y: contentRect.y, width: pageW, height: contentRect.height },
      devtoolsRect: {
        x: contentRect.x + pageW + gap,
        y: contentRect.y,
        width: actualDevtoolsW,
        height: contentRect.height,
      },
      appliedSizePx: actualDevtoolsW,
    }
  }
  if (devtools.dock === 'bottom' && contentRect.height > DEVTOOLS_MIN_HEIGHT_PX + gap + 120) {
    const maxDevtoolsH = Math.max(DEVTOOLS_MIN_HEIGHT_PX, contentRect.height - PAGE_MIN_HEIGHT_WITH_DEVTOOLS_PX - gap)
    const devtoolsH = Math.max(DEVTOOLS_MIN_HEIGHT_PX, Math.min(Math.round(devtools.sizePx), maxDevtoolsH))
    const pageH = Math.max(120, contentRect.height - devtoolsH - gap)
    const actualDevtoolsH = Math.max(0, contentRect.height - pageH - gap)
    return {
      pageRect: { x: contentRect.x, y: contentRect.y, width: contentRect.width, height: pageH },
      devtoolsRect: {
        x: contentRect.x,
        y: contentRect.y + pageH + gap,
        width: contentRect.width,
        height: actualDevtoolsH,
      },
      appliedSizePx: actualDevtoolsH,
    }
  }
  return { pageRect: contentRect, devtoolsRect: EMPTY, appliedSizePx: 0 }
}

export type PlanWindowViewsInput = {
  bounds: ViewportRect
  contentRect: ViewportRect
  contentMode: WindowContentMode
  /** 壳层已上报内容矩形（布局就绪）；未就绪时 page 槽位不得抢跑。 */
  layoutReady: boolean
  /** 界面整体缩放；所有 UI 单位常量在此乘一次（`decisions/0039`）。 */
  uiScale: number
  lendingActive: boolean
  mirroring: boolean
  /** 侧栏展开/收起等布局过渡期：由壳层快照桥接视觉，主进程暂停 `page` 槽位避免逐帧 reflow。 */
  viewportBridging?: boolean
  /** 窗内停靠开发者工具状态（缺省或 `open: false` 时 `page` 占满 `contentRect`）。 */
  devtools?: { open: boolean; dock: 'right' | 'bottom'; sizePx: number }
  surfaces: readonly SurfaceSpec[]
  noticeCount: number
  /** 当前处于展开态的通知条数（缺省 0）。 */
  expandedNoticeCount?: number
  focus: FocusOwner[]
  generation: number
}

export function clampRect(rect: ViewportRect, bounds: ViewportRect): ViewportRect {
  const width = Math.max(0, Math.min(Math.round(rect.width), bounds.width))
  const height = Math.max(0, Math.min(Math.round(rect.height), bounds.height))
  return {
    x: Math.max(0, Math.min(Math.round(rect.x), bounds.width - width)),
    y: Math.max(0, Math.min(Math.round(rect.y), bounds.height - height)),
    width,
    height,
  }
}

export function unionRect(a: ViewportRect, b: ViewportRect): ViewportRect {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  }
}

export function intersectArea(a: ViewportRect, b: ViewportRect): number {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const width = Math.min(a.x + a.width, b.x + b.width) - x
  const height = Math.min(a.y + a.height, b.y + b.height) - y
  if (width <= 0 || height <= 0) return 0
  return width * height
}

export function noticeRegionBounds(
  bounds: ViewportRect,
  count: number,
  scale = 1,
  expandedCount = 0,
): ViewportRect | null {
  if (count <= 0) return null
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1
  const safeExpanded = Number.isFinite(expandedCount) ? Math.floor(expandedCount) : 0
  const clampedExpanded = Math.max(0, Math.min(count, safeExpanded))
  const collapsed = count - clampedExpanded
  const margin = Math.ceil(NOTICE_REGION_INSET_PX * 2 * safeScale)
  const rawUiHeight =
    NOTICE_REGION_INSET_PX * 2 +
    collapsed * NOTICE_ITEM_HEIGHT_PX +
    clampedExpanded * NOTICE_ITEM_EXPANDED_HEIGHT_PX +
    (count - 1) * NOTICE_ITEM_GAP_PX
  const totalUiHeight = Math.min(NOTICE_REGION_MAX_HEIGHT_PX, Math.max(NOTICE_ITEM_HEIGHT_PX, rawUiHeight))
  // 先按 UI 单位求和取上限，再在出口统一 ceil，防止 uiScale=0.9 逐项舍入少算 1–2px 裁切顶边。
  const height = Math.ceil(totalUiHeight * safeScale)
  const width = Math.min(
    Math.ceil(NOTICE_REGION_WIDTH_PX * safeScale),
    Math.max(Math.ceil(NOTICE_REGION_MIN_WIDTH * safeScale), bounds.width - margin),
  )
  return clampRect(
    {
      x: Math.max(0, bounds.width - width - margin),
      y: Math.max(0, bounds.height - height - margin),
      width,
      height,
    },
    bounds,
  )
}

function px(value: number, scale: number): number {
  return Math.round(value * scale)
}

function fullWindow(bounds: ViewportRect): ViewportRect {
  return { x: 0, y: 0, width: bounds.width, height: bounds.height }
}

function defaultSizeFor(surface: SurfaceSpec, scale: number): { width: number; height: number } {
  // intrinsicSize / 显式 size 已由 surface-model 在入口转成 DIP，不再乘。
  if (surface.intrinsicSize !== undefined) return surface.intrinsicSize
  if (surface.geometry.kind === 'floating' && surface.geometry.size !== undefined) return surface.geometry.size
  const base = surface.geometry.kind === 'anchored' ? SURFACE_DEFAULT_POPOVER_SIZE : SURFACE_DEFAULT_FLOAT_SIZE
  return { width: px(base.width, scale), height: px(base.height, scale) }
}

function solveAnchored(
  surface: SurfaceSpec,
  bounds: ViewportRect,
  contentRect: ViewportRect,
  scale: number,
): ViewportRect {
  const geometry = surface.geometry
  const anchor = geometry.kind === 'anchored' ? geometry.anchor : { x: 0, y: 0, width: 0, height: 0 }
  const size = defaultSizeFor(surface, scale)
  const inset = px(SURFACE_SAFE_INSET_PX, scale)
  const width = Math.min(size.width, Math.max(px(240, scale), bounds.width - inset * 2))
  const alignedLeft = anchor.x + anchor.width - width
  const x = Math.max(inset, Math.min(Math.max(inset, bounds.width - width - inset), Math.round(alignedLeft)))
  const gap = px(6, scale)
  // 锚点常在地址栏/书签栏（chrome 带）里，但浮层视图是矩形且 catcher 只覆盖内容区：
  // 卡片顶边必须落在 contentRect.y 以下，否则会被浮层视图裁掉上半，或让 hull 伸进 chrome 带吞点击。
  const floorY = contentRect.height > 0 ? contentRect.y : inset
  const belowTop = Math.max(floorY, Math.round(anchor.y + anchor.height + gap))
  const spaceBelow = bounds.height - belowTop - inset
  const spaceAbove = Math.round(anchor.y - gap - inset)
  const minHeight = px(160, scale)
  const fitsAbove = anchor.y - gap - minHeight >= floorY
  if (spaceBelow < px(180, scale) && spaceAbove > spaceBelow && fitsAbove) {
    const height = Math.min(size.height, Math.max(minHeight, spaceAbove))
    const y = Math.max(floorY, Math.round(anchor.y - gap - height))
    return clampRect({ x, y, width, height }, bounds)
  }
  const height = Math.min(size.height, Math.max(minHeight, spaceBelow))
  return clampRect({ x, y: belowTop, width, height }, bounds)
}

function solveFloating(
  surface: SurfaceSpec,
  bounds: ViewportRect,
  contentRect: ViewportRect,
  scale: number,
  dockTopY?: number,
): ViewportRect {
  const size = defaultSizeFor(surface, scale)
  const floating = surface.geometry.kind === 'floating' ? surface.geometry : undefined
  const origin = floating?.origin
  const allowChromeOverlap =
    floating?.allowChromeOverlap === true && surface.dismissal.outside === 'none' && origin !== undefined
  if (allowChromeOverlap) {
    const inset = px(SURFACE_SAFE_INSET_PX, scale)
    const maxW = Math.max(0, bounds.width - inset * 2)
    const width = Math.min(size.width, maxW)
    const x = Math.max(inset, Math.min(Math.max(inset, bounds.width - width - inset), Math.round(origin.x)))
    const y = Math.max(0, Math.min(Math.round(origin.y), bounds.height))
    const height = Math.min(size.height, Math.max(0, bounds.height - y - inset))
    return clampRect({ x, y, width, height }, bounds)
  }
  const region = contentRect.width > 0 && contentRect.height > 0 ? contentRect : bounds
  const minW = Math.min(size.width, px(280, scale))
  const minH = Math.min(size.height, px(200, scale))
  const width = Math.min(size.width, Math.max(minW, region.width - px(16, scale)))
  const height = Math.min(size.height, Math.max(minH, region.height - px(24, scale)))
  const rightMargin = floating?.dock === 'top-right' ? px(SURFACE_DOCK_RIGHT_OFFSET_PX, scale) : px(16, scale)
  const x = origin?.x ?? region.x + region.width - width - rightMargin
  const defaultY =
    dockTopY ??
    (floating?.dock === 'top-right'
      ? region.y + px(SURFACE_DOCK_TOP_OFFSET_PX, scale)
      : Math.max(region.y, px(44, scale)))
  const rawY = origin?.y ?? defaultY
  const floorY = contentRect.height > 0 ? contentRect.y : 0
  const maxAvailableHeight = Math.max(0, bounds.height - floorY)
  const clampedHeight = contentRect.height > 0 ? Math.min(height, maxAvailableHeight) : height
  const maxY = Math.max(floorY, bounds.height - clampedHeight)
  const y = Math.max(floorY, Math.min(Math.round(rawY), maxY))
  return clampRect({ x, y, width, height: clampedHeight }, bounds)
}

export function solveSurfaceRect(
  surface: SurfaceSpec,
  bounds: ViewportRect,
  contentRect: ViewportRect,
  scale = 1,
): ViewportRect {
  if (surface.modality === 'window' || surface.geometry.kind === 'full') return fullWindow(bounds)
  if (surface.geometry.kind === 'anchored') return solveAnchored(surface, bounds, contentRect, scale)
  return solveFloating(surface, bounds, contentRect, scale)
}

/**
 * 批量求解窗口浮层矩形：同一 `dock: 'top-right'` 且未手拖的轻浮层按默认高度由矮到高垂直顺延（间隔 8px），
 * 避免查找胶囊与悬浮收件箱重叠，并保持纯几何求解（零 `content.key` 分支）。
 */
function solveAllSurfaceRects(
  surfaces: readonly SurfaceSpec[],
  bounds: ViewportRect,
  contentRect: ViewportRect,
  scale: number,
): Record<string, ViewportRect> {
  const rects: Record<string, ViewportRect> = {}
  const region = contentRect.width > 0 && contentRect.height > 0 ? contentRect : bounds
  const dockedTopRight = surfaces
    .filter(
      (surface) =>
        surface.modality !== 'window' &&
        surface.geometry.kind === 'floating' &&
        surface.geometry.dock === 'top-right' &&
        surface.geometry.origin === undefined,
    )
    .sort((a, b) => defaultSizeFor(a, scale).height - defaultSizeFor(b, scale).height || a.openedAt - b.openedAt)
  let cursorY = region.y + px(SURFACE_DOCK_TOP_OFFSET_PX, scale)
  const gap = px(SURFACE_DOCK_STACK_GAP_PX, scale)
  for (const surface of dockedTopRight) {
    const rect = solveFloating(surface, bounds, contentRect, scale, cursorY)
    rects[surface.surfaceId] = rect
    cursorY = rect.y + rect.height + gap
  }
  for (const surface of surfaces) {
    if (rects[surface.surfaceId] !== undefined) continue
    rects[surface.surfaceId] = solveSurfaceRect(surface, bounds, contentRect, scale)
  }
  return rects
}

/**
 * 浮层平面 hull：模态铺满；否则为全部卡片矩形 ∪ catcher。
 * catcher 仅在 `dismissal.outside === 'close'` 时存在，且只覆盖 contentRect。
 */
export function overlayPlaneBounds(
  surfaces: readonly SurfaceSpec[],
  bounds: ViewportRect,
  contentRect?: ViewportRect,
  scale = 1,
): ViewportRect | null {
  const content = contentRect ?? bounds
  const overlaySurfaces = surfaces.filter((surface) => surface.slot === 'overlay' || surface.band !== 'inline')
  if (overlaySurfaces.length === 0) return null
  if (
    overlaySurfaces.some(
      (surface) => surface.modality === 'window' || surface.band === 'modal' || surface.band === 'critical',
    )
  ) {
    return fullWindow(bounds)
  }
  const solved = solveAllSurfaceRects(overlaySurfaces, bounds, content, scale)
  let hull: ViewportRect | null = null
  for (const surface of overlaySurfaces) {
    const rect = surface.rect ?? solved[surface.surfaceId]
    if (rect === undefined) continue
    hull = hull === null ? rect : unionRect(hull, rect)
  }
  if (overlaySurfaces.some((surface) => surface.dismissal.outside === 'close')) {
    const catcher = content.width > 0 && content.height > 0 ? content : bounds
    hull = hull === null ? catcher : unionRect(hull, catcher)
  }
  return hull
}

export function planWindowViews(input: PlanWindowViewsInput): ViewPlan {
  const {
    bounds,
    contentRect,
    contentMode,
    layoutReady,
    uiScale,
    lendingActive,
    mirroring,
    viewportBridging = false,
    devtools,
    surfaces,
    noticeCount,
    expandedNoticeCount = 0,
    focus,
    generation,
  } = input
  const scale = Number.isFinite(uiScale) && uiScale > 0 ? uiScale : 1
  const pageVisible = contentMode.kind === 'browse' && !mirroring && !viewportBridging && layoutReady
  const rawPluginId =
    contentMode.kind === 'app' && typeof contentMode.route === 'string' && contentMode.route.startsWith('pkg:')
      ? contentMode.route.slice('pkg:'.length)
      : null
  const activePluginId = rawPluginId !== null && PACKAGE_ID_PATTERN.test(rawPluginId) ? rawPluginId : null
  const pluginVisible = activePluginId !== null && !viewportBridging && layoutReady
  const pluginRect: ViewportRect = pluginVisible ? contentRect : EMPTY
  const devtoolsVisible = pageVisible && !lendingActive && devtools?.open === true
  const split = devtoolsVisible
    ? solveDockedDevToolsLayout(contentRect, devtools)
    : { pageRect: pageVisible ? contentRect : EMPTY, devtoolsRect: EMPTY, appliedSizePx: 0 }
  const pageRect: ViewportRect = split.pageRect
  const devtoolsRect: ViewportRect = split.devtoolsRect
  const effectiveDevtoolsVisible = devtoolsVisible && devtoolsRect.width > 0 && devtoolsRect.height > 0
  const modalBlocked = surfaces.some(
    (surface) => surface.modality === 'window' || surface.band === 'modal' || surface.band === 'critical',
  )
  const surfaceRects = solveAllSurfaceRects(surfaces, bounds, contentRect, scale)
  const overlaySurfaces = surfaces.filter((surface) => surface.band !== 'inline')
  const hasModal = overlaySurfaces.some(
    (surface) => surface.modality === 'window' || surface.band === 'modal' || surface.band === 'critical',
  )
  const needsCatcher =
    !hasModal && overlaySurfaces.some((surface) => surface.dismissal.outside === 'close' && surface.band === 'float')
  const catcher = needsCatcher && (pageVisible || pluginVisible) ? contentRect : hasModal ? fullWindow(bounds) : null
  let surfaceOverlayRect: ViewportRect | null = hasModal ? fullWindow(bounds) : null
  if (!hasModal && overlaySurfaces.length > 0) {
    for (const surface of overlaySurfaces) {
      const rect = surfaceRects[surface.surfaceId]
      if (rect === undefined) continue
      surfaceOverlayRect = surfaceOverlayRect === null ? rect : unionRect(surfaceOverlayRect, rect)
    }
    if (catcher !== null) {
      surfaceOverlayRect = surfaceOverlayRect === null ? catcher : unionRect(surfaceOverlayRect, catcher)
    }
    const allAllowChromeOverlap =
      catcher === null &&
      overlaySurfaces.length > 0 &&
      overlaySurfaces.every(
        (surface) =>
          surface.geometry.kind === 'floating' &&
          surface.geometry.allowChromeOverlap === true &&
          surface.dismissal.outside === 'none',
      )
    // 非模态 hull 不得伸进 chrome 带：WebContentsView 是矩形，点外 catcher 只覆盖 contentRect。
    // 仅无 catcher 且显式声明 allowChromeOverlap 的紧凑浮层允许紧贴输入壳下方。
    if (!allAllowChromeOverlap && surfaceOverlayRect !== null && surfaceOverlayRect.y < contentRect.y) {
      const delta = contentRect.y - surfaceOverlayRect.y
      surfaceOverlayRect = {
        ...surfaceOverlayRect,
        y: contentRect.y,
        height: Math.max(0, surfaceOverlayRect.height - delta),
      }
    }
  }
  const hasCritical = surfaces.some((surface) => surface.band === 'critical')
  const noticeRect = hasCritical ? null : noticeRegionBounds(bounds, noticeCount, scale, expandedNoticeCount)
  // 双渲染器合并：notices 渲染在 overlay 内；无模态时取浮层 hull 与通知区的最小包围盒。
  const overlayRect: ViewportRect | null = hasModal
    ? fullWindow(bounds)
    : surfaceOverlayRect !== null && noticeRect !== null
      ? unionRect(surfaceOverlayRect, noticeRect)
      : (surfaceOverlayRect ?? noticeRect)
  const occludedRatio =
    pageVisible && surfaceOverlayRect !== null && pageRect.width * pageRect.height > 0
      ? Math.min(1, intersectArea(pageRect, surfaceOverlayRect) / (pageRect.width * pageRect.height))
      : 0
  const derivedFocus: FocusOwner =
    lendingActive && pageVisible ? 'shield' : pageVisible ? 'page' : pluginVisible ? 'plugin' : 'chrome'
  const rawTopFocus = focus[focus.length - 1]
  // 非借出 / 页面不可见时不得滞留陈旧的 'shield' 焦点（BR-SH4）。
  const topFocus = rawTopFocus === 'shield' && (!lendingActive || !pageVisible) ? undefined : rawTopFocus
  // 借出 / 客户端可见时，人侧键盘焦点必须留在 shield：页面焦点会让人的按键直接进 Agent 页面，
  // 且 keydown 收回通道永远不可达。chrome（地址栏）与模态浮层仍是合法焦点。
  const focusOwner =
    lendingActive && pageVisible && (topFocus === undefined || topFocus === 'page')
      ? 'shield'
      : (topFocus ?? derivedFocus)
  return {
    layers: [
      { slot: 'chrome', rect: fullWindow(bounds), visible: true },
      { slot: 'page', rect: pageRect, visible: pageVisible },
      { slot: 'shield', rect: pageVisible ? pageRect : EMPTY, visible: lendingActive && pageVisible },
      { slot: 'overlay', rect: overlayRect ?? EMPTY, visible: overlayRect !== null },
      { slot: 'devtools', rect: devtoolsRect, visible: effectiveDevtoolsVisible },
      { slot: 'plugin', rect: pluginRect, visible: pluginVisible },
    ],
    overlay: {
      rect: overlayRect,
      catcher,
      order: overlaySurfaces.map((surface) => surface.surfaceId),
      surfaceRects,
    },
    notice: { rect: noticeRect, visible: noticeRect !== null },
    pageVisibility: { visible: pageVisible, occludedRatio, modalBlocked },
    focusOwner,
    generation,
  }
}
