/**
 * 浮层栈单测：几何策略 / hull 仲裁 / 度量与拖拽。
 */
import { describe, expect, it } from 'vitest'
import { ManualClock, GinkoError } from '@ginko/browser-core'
import {
  NOTICE_ITEM_EXPANDED_HEIGHT_PX,
  NOTICE_ITEM_GAP_PX,
  NOTICE_ITEM_HEIGHT_PX,
  NOTICE_REGION_INSET_PX,
  NOTICE_REGION_WIDTH_PX,
} from '@ginko/desktop-contracts'
import {
  SurfaceManager,
  noticeRegionBounds,
  normalizeSurfaceRequest,
  overlayPlaneBounds,
} from '../../src/main/surface-model'

function makeManager(clock: ManualClock) {
  let seq = 0
  const changes: string[] = []
  const manager = new SurfaceManager({
    clock,
    newId: () => `surf_${String((seq += 1)).padStart(26, '0')}`,
    onChanged: (windowId) => changes.push(windowId),
  })
  return { manager, changes }
}

describe('normalizeSurfaceRequest', () => {
  it('模态补齐 plane / modality / full 几何与默认关闭策略', () => {
    const normalized = normalizeSurfaceRequest({
      band: 'modal',
      content: { key: 'identity-switcher' },
    })
    expect(normalized.plane).toBe('modal')
    expect(normalized.slot).toBe('overlay')
    expect(normalized.modality).toBe('window')
    expect(normalized.geometry).toEqual({ kind: 'full' })
    expect(normalized.dismissal.esc).toBe(true)
    expect(normalized.restore).toBe('reload')
  })

  it('plane / modality 由 band 推导，调用方无法覆盖', () => {
    const modal = normalizeSurfaceRequest({ band: 'modal', content: { key: 'decision' } })
    expect(modal.plane).toBe('modal')
    expect(modal.modality).toBe('window')
    const float = normalizeSurfaceRequest({ band: 'float', content: { key: 'inbox' } })
    expect(float.plane).toBe('float')
    expect(float.modality).toBe('none')
    expect(float.geometry.kind).toBe('floating')
  })

  it('拒绝 inline / 未知内容键 / float full 几何', () => {
    expect(() => normalizeSurfaceRequest({ band: 'inline', content: { key: 'inbox' } })).toThrow()
    expect(() =>
      normalizeSurfaceRequest({ band: 'modal', content: { key: 'not-a-surface' } as unknown as never }),
    ).toThrow()
    expect(() =>
      normalizeSurfaceRequest({ band: 'modal', content: { key: 'identity-exposure' } as unknown as never }),
    ).toThrow()
    expect(() =>
      normalizeSurfaceRequest({ band: 'float', geometry: { kind: 'full' }, content: { key: 'inbox' } }),
    ).toThrow()
  })

  it('锚定气泡默认点外关闭，矩形浮层默认不点外关闭', () => {
    const anchored = normalizeSurfaceRequest({
      band: 'float',
      geometry: { kind: 'anchored', anchor: { x: 0, y: 0, width: 10, height: 10 } },
      content: { key: 'popover:bookmarks' },
    })
    expect(anchored.dismissal.outside).toBe('close')
    const rect = normalizeSurfaceRequest({ band: 'float', geometry: { kind: 'floating' }, content: { key: 'inbox' } })
    expect(rect.dismissal.outside).toBe('none')
    expect(rect.restore).toBe('drop')
  })

  it('校验并归一化 package-install 模态浮层 props', () => {
    const normalized = normalizeSurfaceRequest({
      band: 'modal',
      content: {
        key: 'package-install',
        props: { packageId: ' demo-pkg ', version: ' 1.2.0 ' },
      },
    })
    expect(normalized.plane).toBe('modal')
    expect(normalized.modality).toBe('window')
    expect(normalized.geometry).toEqual({ kind: 'full' })
    expect(normalized.content).toEqual({
      key: 'package-install',
      props: { packageId: 'demo-pkg', version: '1.2.0' },
    })
    expect(() =>
      normalizeSurfaceRequest({
        band: 'modal',
        content: { key: 'package-install', props: { packageId: '   ' } },
      }),
    ).toThrow(GinkoError)
  })
})

describe('overlayPlaneBounds', () => {
  const bounds = { x: 0, y: 0, width: 1280, height: 800 }
  const content = { x: 224, y: 82, width: 1056, height: 718 }

  it('无浮层时返回 null（视图 0×0）', () => {
    expect(overlayPlaneBounds([], bounds, content)).toBeNull()
  })

  it('存在模态时铺满窗口（遮罩 + 命中拦截）', () => {
    const surface = {
      ...normalizeSurfaceRequest({ band: 'modal', content: { key: 'decision' } }),
      surfaceId: 's1',
      windowId: 'w1',
      openedAt: 0,
    }
    expect(overlayPlaneBounds([surface], bounds, content)).toEqual(bounds)
  })

  it('floating 浮层按尺寸收缩并夹取到窗口内', () => {
    const spec = {
      ...normalizeSurfaceRequest({
        band: 'float',
        geometry: { kind: 'floating', size: { width: 432, height: 472 }, origin: { x: 1200, y: 1200 } },
        content: { key: 'inbox' },
      }),
      surfaceId: 's2',
      windowId: 'w1',
      openedAt: 0,
    }
    const rect = overlayPlaneBounds([spec], bounds, content)
    expect(rect).not.toBeNull()
    expect(rect?.width).toBeLessThanOrEqual(432)
    expect((rect?.x ?? 0) + (rect?.width ?? 0)).toBeLessThanOrEqual(bounds.width)
  })
})

describe('noticeRegionBounds', () => {
  it('按条数与展开态增高并夹在右下角', () => {
    expect(noticeRegionBounds({ x: 0, y: 0, width: 1280, height: 800 }, 0)).toBeNull()
    const one = noticeRegionBounds({ x: 0, y: 0, width: 1280, height: 800 }, 1)
    const three = noticeRegionBounds({ x: 0, y: 0, width: 1280, height: 800 }, 3)
    const threeWithOneExpanded = noticeRegionBounds({ x: 0, y: 0, width: 1280, height: 800 }, 3, 1, 1)
    expect(one?.width).toBe(NOTICE_REGION_WIDTH_PX)
    expect(three?.height).toBeGreaterThan(one?.height ?? 0)
    expect((three?.x ?? 0) + (three?.width ?? 0)).toBe(1264)
    expect(one?.height).toBe(NOTICE_REGION_INSET_PX * 2 + NOTICE_ITEM_HEIGHT_PX)
    expect(three?.height).toBe(NOTICE_REGION_INSET_PX * 2 + 3 * NOTICE_ITEM_HEIGHT_PX + 2 * NOTICE_ITEM_GAP_PX)
    expect(threeWithOneExpanded?.height).toBe(
      NOTICE_REGION_INSET_PX * 2 + 2 * NOTICE_ITEM_HEIGHT_PX + NOTICE_ITEM_EXPANDED_HEIGHT_PX + 2 * NOTICE_ITEM_GAP_PX,
    )

    // 0.9x 缩放下不因逐项 round 少算 1–2px 裁切顶部；极矮窗口 1.5x 夹取不越界
    const scaled09 = noticeRegionBounds({ x: 0, y: 0, width: 1280, height: 800 }, 3, 0.9, 1)
    const totalUi09 =
      NOTICE_REGION_INSET_PX * 2 + 2 * NOTICE_ITEM_HEIGHT_PX + NOTICE_ITEM_EXPANDED_HEIGHT_PX + 2 * NOTICE_ITEM_GAP_PX
    expect(scaled09?.height).toBeGreaterThanOrEqual(Math.ceil(totalUi09 * 0.9))

    const tightBounds = { x: 0, y: 0, width: 400, height: 220 }
    const scaled15 = noticeRegionBounds(tightBounds, 3, 1.5, Number.NaN)
    expect(scaled15).not.toBeNull()
    expect((scaled15?.y ?? 0) + (scaled15?.height ?? 0)).toBeLessThanOrEqual(tightBounds.height)
    expect(scaled15?.y).toBeGreaterThanOrEqual(0)
  })
})

describe('SurfaceManager 栈行为', () => {
  it('同内容键 float 视为 toggle 替换，不相交的新 float 被拒绝', () => {
    const clock = new ManualClock(1000)
    const { manager } = makeManager(clock)
    manager.open('w1', { band: 'float', content: { key: 'popover:bookmarks' } })
    expect(() => manager.open('w1', { band: 'float', content: { key: 'inbox' } })).toThrow(GinkoError)
    manager.open('w1', { band: 'float', content: { key: 'popover:bookmarks' } })
    expect(manager.list('w1')).toHaveLength(1)
  })

  it('同停靠区（dock: top-right）且无 catcher 的轻浮层（如 find + inbox）允许共存', () => {
    const clock = new ManualClock(1000)
    const { manager } = makeManager(clock)
    manager.open('w1', {
      band: 'float',
      geometry: { kind: 'floating', dock: 'top-right' },
      content: { key: 'inbox' },
    })
    manager.open('w1', {
      band: 'float',
      geometry: { kind: 'floating', dock: 'top-right', size: { width: 310, height: 40 } },
      content: { key: 'find' },
    })
    expect(manager.list('w1').map((s) => s.content.key)).toEqual(['inbox', 'find'])
  })

  it('同一内容键的模态不叠放', () => {
    const clock = new ManualClock(1000)
    const { manager } = makeManager(clock)
    manager.open('w1', { band: 'modal', content: { key: 'identity-switcher' } })
    manager.open('w1', { band: 'modal', content: { key: 'identity-switcher' } })
    expect(manager.list('w1')).toHaveLength(1)
  })

  it('模态可以压在另一个模态之上（不同内容键）', () => {
    const clock = new ManualClock(1000)
    const { manager } = makeManager(clock)
    manager.open('w1', { band: 'modal', content: { key: 'identity-switcher' } })
    manager.open('w1', { band: 'modal', content: { key: 'decision' } })
    expect(manager.list('w1')).toHaveLength(2)
  })

  it('reportMetrics / move 更新内在尺寸与 origin（存在 solved rect 时从当前 rect 起算防瞬移）', () => {
    const clock = new ManualClock(1000)
    const { manager } = makeManager(clock)
    const surface = manager.open('w1', { band: 'float', geometry: { kind: 'floating' }, content: { key: 'inbox' } })
    manager.reportMetrics('w1', surface.surfaceId, { width: 400, height: 360 })
    manager.applySolvedRects('w1', { [surface.surfaceId]: { x: 832, y: 72, width: 432, height: 360 } })
    manager.move('w1', surface.surfaceId, { x: 10, y: -4 })
    const next = manager.list('w1')[0]
    expect(next?.intrinsicSize).toEqual({ width: 400, height: 360 })
    expect(next?.geometry.kind === 'floating' ? next.geometry.origin : undefined).toEqual({ x: 842, y: 68 })
  })

  it('closeDisjointFloats 仅关闭不相交轻浮层，保留同停靠区共存浮层', () => {
    const clock = new ManualClock(1000)
    const { manager } = makeManager(clock)
    manager.open('w1', {
      band: 'float',
      geometry: { kind: 'floating', dock: 'top-right' },
      content: { key: 'inbox' },
    })
    manager.open('w1', {
      band: 'float',
      geometry: { kind: 'floating', dock: 'top-right', size: { width: 310, height: 40 } },
      content: { key: 'find' },
    })
    const popoverReq = {
      band: 'float' as const,
      geometry: { kind: 'anchored' as const, anchor: { x: 10, y: 10, width: 24, height: 24 } },
      content: { key: 'popover:agent-tabs' as const },
    }
    manager.closeDisjointFloats('w1', popoverReq)
    manager.open('w1', popoverReq)
    expect(manager.list('w1').map((s) => s.content.key)).toEqual(['popover:agent-tabs'])
  })
})
