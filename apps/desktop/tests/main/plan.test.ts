import { describe, expect, it } from 'vitest'
import type { SurfaceSpec } from '@ginko/desktop-contracts'
import { intersectArea, planWindowViews, overlayPlaneBounds } from '../../src/main/window-runtime/plan'
import { normalizeSurfaceRequest } from '../../src/main/surface-model'

const bounds = { x: 0, y: 0, width: 1280, height: 800 }
const content = { x: 224, y: 82, width: 1056, height: 718 }

function spec(request: Parameters<typeof normalizeSurfaceRequest>[0], id = 's1'): SurfaceSpec {
  return { ...normalizeSurfaceRequest(request), surfaceId: id, windowId: 'w1', openedAt: 0 }
}

describe('planWindowViews', () => {
  it('无浮层无通知时五槽位：chrome 全窗、page=contentRect、overlay/notice 不可见', () => {
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [],
      noticeCount: 0,
      focus: [],
      generation: 1,
    })
    expect(plan.layers[0]?.slot).toBe('chrome')
    expect(plan.layers[0]?.rect).toEqual(bounds)
    expect(plan.layers[1]?.visible).toBe(true)
    expect(plan.layers[1]?.rect).toEqual(content)
    expect(plan.layers[3]?.visible).toBe(false)
    expect(plan.layers[4]?.visible).toBe(false)
    expect(plan.overlay.catcher).toBeNull()
    expect(plan.pageVisibility.occludedRatio).toBe(0)
    expect(plan.focusOwner).toBe('page')
  })

  it('借出中焦点栈仍停在 page 时，焦点强制回到 shield（键盘收回通道可达）', () => {
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: true,
      mirroring: false,
      surfaces: [],
      noticeCount: 0,
      focus: ['page'],
      generation: 1,
    })
    expect(plan.focusOwner).toBe('shield')
    // 地址栏（chrome）与模态浮层仍是合法焦点，不被劫持
    const chrome = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: true,
      mirroring: false,
      surfaces: [],
      noticeCount: 0,
      focus: ['chrome'],
      generation: 2,
    })
    expect(chrome.focusOwner).toBe('chrome')
  })

  it('app 模式隐藏 page 槽位', () => {
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'app', route: 'settings:pairing' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [],
      noticeCount: 0,
      focus: [],
      generation: 1,
    })
    expect(plan.pageVisibility.visible).toBe(false)
    expect(plan.layers[1]?.visible).toBe(false)
    expect(plan.focusOwner).toBe('chrome')
  })

  it('锚定气泡 catcher 只覆盖 contentRect，不铺满整窗', () => {
    const surface = spec({
      band: 'float',
      geometry: { kind: 'anchored', anchor: { x: 900, y: 40, width: 28, height: 28 } },
      content: { key: 'popover:bookmarks' },
    })
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [surface],
      noticeCount: 0,
      focus: [],
      generation: 1,
    })
    expect(plan.overlay.catcher).toEqual(content)
    expect(plan.overlay.rect).not.toEqual(bounds)
    expect(plan.overlay.rect?.y).toBeGreaterThanOrEqual(content.y)
    const chromeClickable = (plan.overlay.rect?.y ?? 0) >= content.y || (plan.overlay.catcher?.y ?? 0) >= content.y
    expect(chromeClickable).toBe(true)
  })

  it('锚定气泡锚在 chrome 带（书签栏可见）时下移到内容区顶，卡片不被浮层视图截断', () => {
    const withBar = { x: 280, y: 138, width: 2280, height: 1255 }
    const wideBounds = { x: 0, y: 0, width: 2560, height: 1392 }
    const surface = spec({
      band: 'float',
      geometry: { kind: 'anchored', anchor: { x: 2481, y: 60, width: 33, height: 33 } },
      content: { key: 'popover:bookmarks' },
    })
    const plan = planWindowViews({
      bounds: wideBounds,
      contentRect: withBar,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1.25,
      lendingActive: false,
      mirroring: false,
      surfaces: [surface],
      noticeCount: 0,
      focus: [],
      generation: 1,
    })
    const rect = plan.overlay.surfaceRects[surface.surfaceId]
    expect(rect).toBeDefined()
    expect(rect?.y).toBe(withBar.y)
    expect(rect?.x).toBe(2064)
    expect(rect?.width).toBe(450)
    // 浮层视图从内容区顶开始，卡片完整落在视图内（修复前 overlay.y=138 而卡片 y=101，上半被裁掉）
    expect(plan.overlay.rect?.y).toBe(withBar.y)
    expect(rect?.y).toBeGreaterThanOrEqual(plan.overlay.rect?.y ?? 0)
    expect((rect?.y ?? 0) + (rect?.height ?? 0)).toBeLessThanOrEqual(
      (plan.overlay.rect?.y ?? 0) + (plan.overlay.rect?.height ?? 0),
    )
  })

  it('模态铺满窗口且 pageVisibility.modalBlocked', () => {
    const surface = spec({ band: 'modal', content: { key: 'identity-switcher' } })
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [surface],
      noticeCount: 0,
      focus: [{ surface: surface.surfaceId }],
      generation: 1,
    })
    expect(plan.overlay.rect).toEqual(bounds)
    expect(plan.pageVisibility.modalBlocked).toBe(true)
    expect(plan.pageVisibility.occludedRatio).toBeGreaterThan(0.5)
    expect(plan.focusOwner).toEqual({ surface: 's1' })
  })

  it('借出激活时 shield 与 page 同矩形，焦点默认 shield', () => {
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: true,
      mirroring: false,
      surfaces: [],
      noticeCount: 0,
      focus: [],
      generation: 1,
    })
    expect(plan.layers[2]?.visible).toBe(true)
    expect(plan.layers[2]?.rect).toEqual(content)
    expect(plan.focusOwner).toBe('shield')
  })

  it('遮挡比例等于 overlay 与 contentRect 的交集面积比', () => {
    const surface = spec({
      band: 'float',
      geometry: { kind: 'floating', size: { width: 400, height: 400 }, origin: { x: 224, y: 82 } },
      content: { key: 'inbox' },
    })
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [surface],
      noticeCount: 0,
      focus: [],
      generation: 1,
    })
    const overlay = plan.overlay.rect
    expect(overlay).not.toBeNull()
    if (overlay === null) return
    const expected = intersectArea(content, overlay) / (content.width * content.height)
    expect(plan.pageVisibility.occludedRatio).toBeCloseTo(expected, 5)
  })

  it('布局未就绪时 page 槽位不可见、矩形为空，不抢跑默认内容矩形', () => {
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: false,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [],
      noticeCount: 0,
      focus: [],
      generation: 1,
    })
    expect(plan.layers[1]?.visible).toBe(false)
    expect(plan.layers[1]?.rect).toEqual({ x: 0, y: 0, width: 0, height: 0 })
    expect(plan.pageVisibility.visible).toBe(false)
    expect(plan.focusOwner).toBe('chrome')
  })

  it('uiScale 在计划器出口乘一次：通知区高度与浮层默认尺寸等比', () => {
    const base = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [],
      noticeCount: 2,
      focus: [],
      generation: 1,
    })
    const scaled = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1.5,
      lendingActive: false,
      mirroring: false,
      surfaces: [],
      noticeCount: 2,
      focus: [],
      generation: 2,
    })
    expect(scaled.notice.rect?.height).toBe(Math.round((base.notice.rect?.height ?? 0) * 1.5))
    expect(scaled.layers[1]?.rect).toEqual(content)
  })

  it('noticeCount>0 时合并入 overlay 槽位可见且 plan.notice 给出精确区域', () => {
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [],
      noticeCount: 2,
      focus: [],
      generation: 1,
    })
    expect(plan.notice.visible).toBe(true)
    const overlayLayer = plan.layers.find((layer) => layer.slot === 'overlay')
    expect(overlayLayer?.visible).toBe(true)
    expect(overlayLayer?.rect).toEqual(plan.notice.rect)
    expect((plan.notice.rect?.height ?? 0) > 0).toBe(true)
  })

  it('右上非模态 find 默认落点 310×40、无 catcher、不遮挡左侧与下方网页', () => {
    const findSurface = spec(
      {
        band: 'float',
        geometry: { kind: 'floating', dock: 'top-right', size: { width: 310, height: 40 } },
        content: { key: 'find' },
        dismissal: { esc: true, outside: 'none', closeButton: true },
      },
      's-find',
    )
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [findSurface],
      noticeCount: 0,
      focus: [{ surface: 's-find' }],
      generation: 1,
    })
    const rect = plan.overlay.surfaceRects['s-find']
    expect(rect).toEqual({
      x: content.x + content.width - 12 - 310,
      y: content.y + 10,
      width: 310,
      height: 40,
    })
    expect(plan.overlay.catcher).toBeNull()
    expect(plan.overlay.rect).toEqual(rect)
    expect(plan.focusOwner).toEqual({ surface: 's-find' })
  })

  it('find 与 inbox 同开于 top-right 停靠区时 inbox 自动下移 8px、不重叠且共处紧凑 hull', () => {
    const findSurface = spec(
      {
        band: 'float',
        geometry: { kind: 'floating', dock: 'top-right', size: { width: 310, height: 40 } },
        content: { key: 'find' },
      },
      's-find',
    )
    const inboxSurface = spec(
      {
        band: 'float',
        geometry: { kind: 'floating', dock: 'top-right' },
        content: { key: 'inbox' },
      },
      's-inbox',
    )
    // 无论打开顺序（先 inbox 再 find 或先 find 再 inbox），结果一致且零重叠
    for (const ordered of [
      [inboxSurface, findSurface],
      [findSurface, inboxSurface],
    ]) {
      const plan = planWindowViews({
        bounds,
        contentRect: content,
        contentMode: { kind: 'browse' },
        layoutReady: true,
        uiScale: 1,
        lendingActive: false,
        mirroring: false,
        surfaces: ordered,
        noticeCount: 0,
        focus: [],
        generation: 1,
      })
      const fRect = plan.overlay.surfaceRects['s-find']
      const iRect = plan.overlay.surfaceRects['s-inbox']
      expect(fRect).toBeDefined()
      expect(iRect).toBeDefined()
      expect(fRect?.y).toBe(content.y + 10)
      expect(fRect?.height).toBe(40)
      expect(iRect?.y).toBe((fRect?.y ?? 0) + (fRect?.height ?? 0) + 8)
      expect(intersectArea(fRect!, iRect!)).toBe(0)
      expect(plan.overlay.catcher).toBeNull()
      expect(plan.overlay.rect?.width).toBe(iRect?.width)
      expect(plan.overlay.rect?.x).toBe(iRect?.x)
      expect(plan.overlay.rect?.y).toBe(fRect?.y)
    }
  })
  it('布局过渡视口桥接期间暂停 page 与 shield 槽位，不干扰 chrome / overlay / notice', () => {
    const findSurface = spec(
      {
        band: 'float',
        geometry: { kind: 'floating', dock: 'top-right', size: { width: 310, height: 40 } },
        content: { key: 'find' },
      },
      's-find',
    )
    const bridging = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: true,
      mirroring: false,
      viewportBridging: true,
      surfaces: [findSurface],
      noticeCount: 1,
      focus: [],
      generation: 1,
    })
    expect(bridging.layers[0]?.visible).toBe(true)
    expect(bridging.layers[1]?.visible).toBe(false)
    expect(bridging.layers[2]?.visible).toBe(false)
    expect(bridging.pageVisibility.visible).toBe(false)
    expect(bridging.layers[3]?.visible).toBe(true)
    expect(bridging.notice.visible).toBe(true)
    expect(bridging.focusOwner).toBe('chrome')

    const resumed = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      viewportBridging: false,
      surfaces: [findSurface],
      noticeCount: 1,
      focus: [],
      generation: 2,
    })
    expect(resumed.layers[1]?.visible).toBe(true)
    expect(resumed.layers[1]?.rect).toEqual(content)
    expect(resumed.pageVisibility.visible).toBe(true)
  })

  it('pkg:<id> 应用路由激活 plugin 槽位、隐藏 page、焦点落 plugin，且支持点外关闭浮层 catcher 与过渡桥接', () => {
    const popover = spec({
      band: 'float',
      geometry: { kind: 'anchored', anchor: { x: 900, y: 40, width: 28, height: 28 } },
      content: { key: 'popover:bookmarks' },
    })
    const pluginPlan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'app', route: 'pkg:alpha' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [popover],
      noticeCount: 0,
      focus: [],
      generation: 1,
    })
    const pageLayer = pluginPlan.layers.find((l) => l.slot === 'page')
    const pluginLayer = pluginPlan.layers.find((l) => l.slot === 'plugin')
    expect(pageLayer?.visible).toBe(false)
    expect(pluginPlan.pageVisibility.visible).toBe(false)
    expect(pluginLayer?.visible).toBe(true)
    expect(pluginLayer?.rect).toEqual(content)
    expect(pluginPlan.focusOwner).toBe('plugin')
    expect(pluginPlan.overlay.catcher).toEqual(content)

    const bridgingPlan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'app', route: 'pkg:alpha' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      viewportBridging: true,
      surfaces: [],
      noticeCount: 0,
      focus: [],
      generation: 2,
    })
    expect(bridgingPlan.layers.find((l) => l.slot === 'plugin')?.visible).toBe(false)
    expect(bridgingPlan.focusOwner).toBe('chrome')
  })

  it('无 catcher 且声明 allowChromeOverlap 的紧凑浮层（地址栏自动补全）紧贴输入壳下方且不被书签栏/page 遮挡', () => {
    const withBookmarkBar = { x: 224, y: 116, width: 1056, height: 684 }
    const omniboxSurface = spec(
      {
        band: 'float',
        geometry: {
          kind: 'floating',
          origin: { x: 340, y: 88 },
          size: { width: 640, height: 240 },
          allowChromeOverlap: true,
        },
        dismissal: { esc: true, outside: 'none', closeButton: false },
        content: {
          key: 'omnibox',
          props: {
            sessionId: 'ses_1',
            activeIndex: 0,
            items: [
              {
                id: 'action-search:test',
                kind: 'action-search',
                title: 'test',
                subtitle: '搜索',
                query: 'test',
                rawInput: 'test',
              },
            ],
          },
        },
      },
      's-omnibox',
    )
    const plan = planWindowViews({
      bounds,
      contentRect: withBookmarkBar,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [omniboxSurface],
      noticeCount: 0,
      focus: ['chrome'],
      generation: 1,
    })
    const rect = plan.overlay.surfaceRects['s-omnibox']
    expect(rect).toEqual({ x: 340, y: 88, width: 640, height: 240 })
    expect(plan.overlay.catcher).toBeNull()
    expect(plan.overlay.rect).toEqual(rect)
    expect(plan.layers.find((l) => l.slot === 'overlay')?.visible).toBe(true)
    expect(plan.focusOwner).toBe('chrome')

    // 窗口较矮时收缩高度而非上移盖住地址栏
    const shortPlan = planWindowViews({
      bounds: { x: 0, y: 0, width: 1280, height: 260 },
      contentRect: { x: 224, y: 116, width: 1056, height: 144 },
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [omniboxSurface],
      noticeCount: 0,
      focus: ['chrome'],
      generation: 2,
    })
    const shortRect = shortPlan.overlay.surfaceRects['s-omnibox']
    expect(shortRect?.y).toBe(88)
    expect(shortRect?.height).toBe(260 - 88 - 8)
  })
})

describe('overlayPlaneBounds', () => {
  it('无浮层返回 null', () => {
    expect(overlayPlaneBounds([], bounds, content)).toBeNull()
  })

  it('锚定气泡不铺满整窗', () => {
    const surface = spec({
      band: 'float',
      geometry: { kind: 'anchored', anchor: { x: 10, y: 10, width: 10, height: 10 } },
      content: { key: 'popover:history' },
    })
    const rect = overlayPlaneBounds([surface], bounds, content)
    expect(rect).not.toEqual(bounds)
    expect(rect?.width).toBeLessThan(bounds.width)
  })

  it('W4：critical 模态在场时挂起 notice 槽位（notice.visible = false、rect = null）', () => {
    const critical = spec({
      band: 'critical',
      plane: 'modal',
      modality: 'window',
      geometry: { kind: 'full' },
      content: { key: 'decision' },
    })
    const plan = planWindowViews({
      bounds,
      contentRect: content,
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [critical],
      noticeCount: 2,
      expandedNoticeCount: 1,
      focus: ['page'],
      generation: 1,
    })
    expect(plan.notice.visible).toBe(false)
    expect(plan.notice.rect).toBeNull()
    expect(plan.layers.some((layer) => layer.slot === ('notice' as never))).toBe(false)
  })
})
