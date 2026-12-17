import { describe, expect, it } from 'vitest'
import { surfaceCssBox } from '../../src/shell/overlay-geometry'

describe('浮层 DIP→CSS 换算', () => {
  const overlay = { x: 280, y: 138, width: 2280, height: 1255 }

  it('uiScale=1 时只做相对 overlayRect 的平移', () => {
    expect(surfaceCssBox({ x: 2064, y: 138, width: 450, height: 525 }, overlay, 1)).toEqual({
      left: 1784,
      top: 0,
      width: 450,
      height: 525,
    })
  })

  it('uiScale≠1 时位置与尺寸都除以缩放（最大化 + 125% 不再溢出右缘）', () => {
    // 实时复现值：main 求解 rect.x=2064 / width=450，浮层文档被 1.25 放大。
    expect(surfaceCssBox({ x: 2064, y: 138, width: 450, height: 525 }, overlay, 1.25)).toEqual({
      left: 1427,
      top: 0,
      width: 360,
      height: 420,
    })
    // 还原到 DIP：280 + 1427*1.25 = 2064，右缘 2064+450=2514 < 2560。
    expect(Math.round(overlay.x + 1427 * 1.25)).toBe(2064)
  })

  it('非法缩放按 1 处理', () => {
    expect(surfaceCssBox({ x: 10, y: 10, width: 20, height: 30 }, { x: 0, y: 0, width: 2, height: 2 }, 0)).toEqual({
      left: 10,
      top: 10,
      width: 20,
      height: 30,
    })
  })
})
