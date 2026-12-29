/**
 * 窗口外壳（标题栏 / 窗口控制按钮）的布局纯函数与常量。
 *
 * 权威出处：`docs/design/01-browser/browser-shell.md` §1.1（窗口 chrome）。
 * - macOS：`hiddenInset` 保留红绿灯并对齐顶栏光学中线 `y = 24`，系统菜单栏由 OS 提供；
 * - Linux：纯无边框（`frame: false`）+ 壳层自绘三键（位于 Layer 0 `chrome`，彻底消除原生 WCO 压过 Layer 4 模态层、遮罩补丁与 GTK 风格割裂）；
 * - Windows：无边框窗口 + 系统绘制 `titleBarOverlay`（保留 Win11 Snap Layout，高度按 `h - 1` 边框补偿，WCO 右侧安全区回退 `138px`）。
 */

import { THEME_CHROME_PALETTE } from './theme'

/** 壳层顶部行高（48px：上 8 + 标签 32 + 下 8，光学中线 y = 24）。 */
export const WINDOW_TOP_ROW_HEIGHT = 48

/** macOS `hiddenInset` 红绿灯定位（光学居中对齐 48px 顶栏中线 y = 24）。 */
export const MACOS_TRAFFIC_LIGHT_POSITION = Object.freeze({ x: 16, y: 18 })

/** WCO Geometry API 不可用时的右侧安全区降级宽度（3 × 46px 系统按钮）。 */
export const WINDOW_CONTROLS_FALLBACK_WIDTH = 138

/** 壳层自绘窗口控制按钮动作（最小化 / 最大化切换 / 关闭）。 */
export type WindowControlAction = 'minimize' | 'toggleMaximize' | 'close'

/** 系统窗口按钮 Overlay 的配色（与壳层 `--color-canvas` / `--color-text-secondary` 对齐）。 */
export type WindowChromePalette = {
  color: string
  symbolColor: string
}

/** 壳层上报给 main 的窗口 chrome 参数（主题同步用）。 */
/** 壳层只报主题配色；Overlay 高度由 main 单点按 `uiScale` 计算（`decisions/0039`）。 */
export type WindowControlsPayload = WindowChromePalette

/** 主进程创建窗口时的兜底色（复用深色主题调色板；壳层挂载后会按当前主题回传校正）。 */
export const DEFAULT_DARK_CHROME_PALETTE: WindowChromePalette = THEME_CHROME_PALETTE.dark

/** `BaseWindow` 构造选项的 chrome 切片。 */
export type WindowChromeOptions =
  | { titleBarStyle: 'hiddenInset'; trafficLightPosition: { x: number; y: number } }
  | { frame: false }
  | {
      frame: false
      titleBarStyle: 'hidden'
      titleBarOverlay: { height: number; color: string; symbolColor: string }
    }

/** VS Code `windowImpl.updateWindowControls` 的边框补偿：交给 overlay 的高度 = 行高 - 1。 */
export function titleBarOverlayHeight(topRowHeight: number = WINDOW_TOP_ROW_HEIGHT): number {
  const height = Number.isFinite(topRowHeight) ? Math.max(0, Math.round(topRowHeight)) : 0
  return Math.max(0, height - 1)
}

/** 计算 WCO 右侧系统按钮占用的宽度：viewport - 可用标题栏右边界。 */
export function computeWindowControlsInset(viewportWidth: number, rect: { x: number; width: number }): number {
  const viewport = Number.isFinite(viewportWidth) ? Math.max(0, viewportWidth) : 0
  const x = Number.isFinite(rect.x) ? rect.x : 0
  const width = Number.isFinite(rect.width) ? Math.max(0, rect.width) : 0
  return Math.min(viewport, Math.max(0, Math.ceil(viewport - x - width)))
}

/** 壳层是否为 macOS（快照用 `macos`，主进程用 `darwin`）。 */
export function isMacPlatform(platform: string): boolean {
  return platform === 'macos' || platform === 'darwin'
}

/** 是否由壳层自绘右上窗口控制三键（Linux 纯无边框窗口，避免原生 WCO 覆盖 Layer 4 模态层）。 */
export function usesCustomWindowControls(platform: string): boolean {
  return platform === 'linux'
}

/** 是否使用系统原生 `titleBarOverlay` 窗口控制按钮（Windows）。 */
export function usesTitleBarOverlay(platform: string): boolean {
  return !isMacPlatform(platform) && !usesCustomWindowControls(platform)
}

/**
 * 右侧系统按钮安全区宽度：仅使用原生 `titleBarOverlay` 的平台（Windows）需要留白；
 * macOS 红绿灯在左侧、Linux 由壳层直接渲染三键，均返回 `null`。
 * `measuredInset === null` 表示 WCO Geometry API 不可用，安全降级为 138px。
 */
export function windowControlsSpacerWidth(platform: string, measuredInset: number | null): number | null {
  if (!usesTitleBarOverlay(platform)) return null
  if (measuredInset === null) return WINDOW_CONTROLS_FALLBACK_WIDTH
  return Number.isFinite(measuredInset) ? Math.max(0, Math.ceil(measuredInset)) : WINDOW_CONTROLS_FALLBACK_WIDTH
}

/**
 * 主进程 `BaseWindow` 的 chrome 选项：
 * - macOS：维持 `hiddenInset`（红绿灯保留，系统菜单栏由 OS 提供）；
 * - Linux：纯无边框 `frame: false`（不启用原生 `titleBarOverlay`，窗口三键由壳层 Layer 0 渲染）；
 * - Windows：无边框 + 系统窗口按钮 Overlay（保留 Snap Layout，快捷键仍由应用菜单提供）。
 */
export function buildWindowChromeOptions(
  /** 平台标识（`process.platform` 的字符串值；本包不依赖 `@types/node`，故用 `string`）。 */
  platform: string,
  palette: WindowChromePalette = DEFAULT_DARK_CHROME_PALETTE,
): WindowChromeOptions {
  if (platform === 'darwin') {
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: MACOS_TRAFFIC_LIGHT_POSITION.x, y: MACOS_TRAFFIC_LIGHT_POSITION.y },
    }
  }
  if (usesCustomWindowControls(platform)) {
    return { frame: false }
  }
  return {
    frame: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      height: titleBarOverlayHeight(),
      color: palette.color,
      symbolColor: palette.symbolColor,
    },
  }
}
