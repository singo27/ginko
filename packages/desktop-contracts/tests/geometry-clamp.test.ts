/** 窗口几何恢复：离屏 / 负坐标收敛到可见工作区。 */
import { describe, expect, it } from 'vitest'
import { clampRectToWorkAreas, parseWindowGeometryJson } from '../src/geometry'

const primary = { x: 0, y: 0, width: 1440, height: 900 }
const second = { x: 1440, y: 0, width: 1920, height: 1080 }

describe('clampRectToWorkAreas', () => {
  it('完全离屏（外接屏拔掉后的负坐标）移回主屏并居中', () => {
    const clamped = clampRectToWorkAreas({ x: -3000, y: -2000, width: 1200, height: 800 }, [primary])
    expect(clamped.x).toBeGreaterThanOrEqual(0)
    expect(clamped.y).toBeGreaterThanOrEqual(0)
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(primary.width)
    expect(clamped.y + clamped.height).toBeLessThanOrEqual(primary.height)
    expect(clamped).toMatchObject({ width: 1200, height: 800 })
  })

  it('第二屏上的可见窗口保持原位', () => {
    const rect = { x: 1600, y: 100, width: 1000, height: 700 }
    expect(clampRectToWorkAreas(rect, [primary, second])).toEqual(rect)
  })

  it('窗口大于工作区时收敛到工作区尺寸', () => {
    const clamped = clampRectToWorkAreas({ x: 0, y: 0, width: 3000, height: 2000 }, [primary])
    expect(clamped).toMatchObject({ width: 1440, height: 900 })
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(primary.width)
  })

  it('只露出一条边（小于 120×80）也按离屏处理', () => {
    const clamped = clampRectToWorkAreas({ x: -1190, y: 0, width: 1200, height: 800 }, [primary])
    expect(clamped.x).toBeGreaterThanOrEqual(0)
  })
})

describe('parseWindowGeometryJson', () => {
  it('解析 bounds 与最大化 / 全屏扩展字段', () => {
    expect(parseWindowGeometryJson(JSON.stringify({ x: 10, y: 20, width: 1200, height: 800 }))).toEqual({
      x: 10,
      y: 20,
      width: 1200,
      height: 800,
    })
    expect(parseWindowGeometryJson(JSON.stringify({ x: 0, y: 0, width: 1440, height: 900, maximized: true }))).toEqual({
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
      maximized: true,
    })
    expect(parseWindowGeometryJson(JSON.stringify({ x: 0, y: 0, width: 1440, height: 900, fullScreen: true }))).toEqual(
      { x: 0, y: 0, width: 1440, height: 900, fullScreen: true },
    )
  })

  it('非法 JSON / 过小尺寸 / 缺字段返回 null', () => {
    expect(parseWindowGeometryJson('not-json')).toBeNull()
    expect(parseWindowGeometryJson(JSON.stringify({ x: 0, y: 0, width: 320, height: 200 }))).toBeNull()
    expect(parseWindowGeometryJson(JSON.stringify({ x: 0, y: 0, width: 1200 }))).toBeNull()
    expect(parseWindowGeometryJson(JSON.stringify({ x: 0, y: 0, width: 1200, height: 800, maximized: 'yes' }))).toEqual(
      { x: 0, y: 0, width: 1200, height: 800 },
    )
  })
})
