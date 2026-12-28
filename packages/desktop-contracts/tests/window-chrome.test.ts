/** 窗口 chrome 布局纯函数单测（对齐 v1 `window-options` / `titlebar-layout` 的用例）。 */
import { describe, expect, it } from 'vitest'
import {
  buildWindowChromeOptions,
  computeWindowControlsInset,
  DEFAULT_DARK_CHROME_PALETTE,
  MACOS_TRAFFIC_LIGHT_POSITION,
  titleBarOverlayHeight,
  WINDOW_CONTROLS_FALLBACK_WIDTH,
  WINDOW_TOP_ROW_HEIGHT,
  windowControlsSpacerWidth,
} from '../src/window-chrome'

describe('窗口 chrome 布局', () => {
  it('Win/Linux 无边框 + 系统窗口按钮 Overlay，高度按行高 - 1 补偿', () => {
    const palette = { color: '#141414', symbolColor: '#a3a3a3' }
    expect(WINDOW_TOP_ROW_HEIGHT).toBe(48)
    for (const platform of ['win32', 'linux'] as const) {
      expect(buildWindowChromeOptions(platform, palette)).toEqual({
        frame: false,
        titleBarStyle: 'hidden',
        titleBarOverlay: { height: 47, color: palette.color, symbolColor: palette.symbolColor },
      })
    }
    expect(titleBarOverlayHeight(48)).toBe(47)
    expect(titleBarOverlayHeight(47.6)).toBe(47)
    expect(titleBarOverlayHeight(0)).toBe(0)
    expect(titleBarOverlayHeight(Number.NaN)).toBe(0)
  })

  it('macOS 维持 hiddenInset 并定位红绿灯，不设置 frame / overlay', () => {
    expect(buildWindowChromeOptions('darwin')).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: MACOS_TRAFFIC_LIGHT_POSITION.x, y: MACOS_TRAFFIC_LIGHT_POSITION.y },
    })
    expect(buildWindowChromeOptions('darwin', DEFAULT_DARK_CHROME_PALETTE)).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 18 },
    })
  })

  it('WCO 右侧安全区按 viewport 与可用矩形精确计算并夹紧', () => {
    expect(computeWindowControlsInset(1280, { x: 0, width: 1142 })).toBe(138)
    expect(computeWindowControlsInset(1280, { x: 10, width: 1000 })).toBe(270)
    expect(computeWindowControlsInset(1280, { x: 1280, width: 0 })).toBe(0)
    expect(computeWindowControlsInset(0, { x: -20, width: 30 })).toBe(0)
    expect(computeWindowControlsInset(Number.NaN, { x: 0, width: 0 })).toBe(0)
  })

  it('安全区仅 Win/Linux 需要；API 不可用时回退 138px', () => {
    expect(windowControlsSpacerWidth('macos', 138)).toBeNull()
    expect(windowControlsSpacerWidth('darwin', null)).toBeNull()
    expect(windowControlsSpacerWidth('linux', null)).toBe(WINDOW_CONTROLS_FALLBACK_WIDTH)
    expect(windowControlsSpacerWidth('windows', null)).toBe(WINDOW_CONTROLS_FALLBACK_WIDTH)
    expect(windowControlsSpacerWidth('linux', 152)).toBe(152)
    expect(windowControlsSpacerWidth('win32', Number.NaN)).toBe(WINDOW_CONTROLS_FALLBACK_WIDTH)
  })
})
