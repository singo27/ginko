/**
 * 窗口记录、视图计划与焦点归属（纯类型 + 常量）。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §3–§4 / §8。
 */
import type { ViewKind } from './events'
import type { ViewportRect } from './geometry'

export type { ViewKind }

/** 窗口种类：本期只有浏览器窗口。 */
export type WindowKind = 'browser' | 'panel'

/** 窗口生命周期。 */
export type WindowLifecycle = 'creating' | 'ready' | 'visible' | 'hidden' | 'closing' | 'closed'

/**
 * 窗口从失焦到获焦后的首次 `pointerdown` 宽限：只提示、不收回（`decisions/0042`）。
 * 每个激活周期只消费一次；`keydown` 永不豁免。
 */
export const ACTIVATION_GRACE_MS = 400

/**
 * 内容模式：main 只解释 `mode`（是否显示原生网页），`route` 对 main 不透明。
 * 旧的 `workspace` / `settings` / `theatre` 仍由 `WindowViewModeView` 承载，壳层映射到本类型。
 */
export type WindowContentMode = { kind: 'browse' } | { kind: 'app'; route: string | null }

/** 焦点归属（栈顶）。`notice` 永不入栈。 */
export type FocusOwner = 'page' | 'plugin' | 'shield' | { surface: string } | 'chrome' | 'notice'

/** 开发者工具停靠模式：右侧停靠 / 底部停靠 / 独立窗口。 */
export type DevToolsDockMode = 'right' | 'bottom' | 'detach'

/** 单窗口开发者工具状态视图（main 权威）。 */
export type DevToolsStateView = {
  open: boolean
  dock: DevToolsDockMode
  /** 停靠态下的目标面板像素尺寸（DIP：right 为宽度，bottom 为高度；detach 时保留上次停靠值）。 */
  sizePx: number
  /** 经 `planWindowViews` 夹取后实际生效的停靠像素尺寸（DIP）；未停靠或窗口过窄隐藏时为 `0`。 */
  appliedSizePx?: number
  tabId: string | null
}

/** 原生槽位（`devtools` 仅在浏览模式停靠打开时按需启用；`plugin` 承载已启动包的独立工作台视图）。 */
export type ViewSlot = 'chrome' | 'page' | 'plugin' | 'devtools' | 'shield' | 'overlay' | 'notice'

export type ViewLayerPlan = {
  slot: ViewSlot
  rect: ViewportRect
  visible: boolean
}

export type PageVisibility = {
  visible: boolean
  /** 页面矩形被 overlay hull 遮挡的面积比，范围 [0, 1]。 */
  occludedRatio: number
  modalBlocked: boolean
}

/** 纯函数 `planWindowViews` 的输出：五槽位矩形 + catcher + 焦点。 */
export type ViewPlan = {
  layers: ViewLayerPlan[]
  overlay: {
    rect: ViewportRect | null
    catcher: ViewportRect | null
    order: string[]
    surfaceRects: Record<string, ViewportRect>
  }
  notice: { rect: ViewportRect | null; visible: boolean }
  pageVisibility: PageVisibility
  focusOwner: FocusOwner
  generation: number
}

/** 窗口记录（main 权威；纯数据，不含 Electron 句柄）。 */
export type WindowRecord = {
  windowId: string
  kind: WindowKind
  sessionId: string | null
  lifecycle: WindowLifecycle
  generation: number
  bounds: ViewportRect
  content: WindowContentMode
  focus: FocusOwner[]
  surfaces: string[]
  lastActiveTabId: string | null
}

/** preload `additionalArguments` 注入视图种类的前缀。 */
export const VIEW_KIND_ARG_PREFIX = '--ginko-view-kind='

export function parseViewKindArg(argv: readonly string[]): ViewKind {
  const prefix = VIEW_KIND_ARG_PREFIX
  for (const arg of argv) {
    if (!arg.startsWith(prefix)) continue
    const value = arg.slice(prefix.length)
    if (value === 'overlay' || value === 'notice' || value === 'chrome') return value
  }
  return 'chrome'
}
