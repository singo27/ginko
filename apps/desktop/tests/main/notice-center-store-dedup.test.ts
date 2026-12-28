/**
 * 壳层 store 轻量 `notices` 与 `overlay-surfaces` 增量出站帧落态测试（2 渲染器合并，零 EventHub）。
 */
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { useShellStore } from '../../src/shell/store'

describe('useShellStore applyOutbound 轻量 notices / overlay-surfaces 增量帧', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('notices 帧直接更新 overlay 渲染器的提示列表、主题与 noticeRect', () => {
    const store = useShellStore()

    store.applyOutbound({
      t: 'notices',
      effectiveTheme: 'light',
      uiScale: 1.25,
      overlayRect: { x: 900, y: 700, width: 320, height: 100 },
      noticeRect: { x: 900, y: 700, width: 320, height: 100 },
      notices: [{ noticeId: 'notice_1', severity: 'info', message: '合并提示', at: 1_001, ttlMs: 6_000 }],
    })
    expect(store.connected).toBe(true)
    expect(store.ui.theme).toBe('light')
    expect(store.overlayUiScale).toBe(1.25)
    expect(store.noticeRect).toEqual({ x: 900, y: 700, width: 320, height: 100 })
    expect(store.notices).toHaveLength(1)
    expect(store.notices[0]?.message).toBe('合并提示')

    store.applyOutbound({
      t: 'notices',
      effectiveTheme: 'dark',
      uiScale: 1,
      overlayRect: { x: 0, y: 0, width: 0, height: 0 },
      noticeRect: null,
      notices: [],
    })
    expect(store.notices).toEqual([])
    expect(store.noticeRect).toBeNull()
    expect(store.ui.theme).toBe('dark')
  })

  it('overlay-surfaces 帧原地更新浮层与结构共享，不改动 notices 与 chrome snapshot', () => {
    const store = useShellStore()
    store.applyOutbound({
      t: 'notices',
      effectiveTheme: 'dark',
      uiScale: 1,
      overlayRect: { x: 900, y: 700, width: 320, height: 100 },
      noticeRect: { x: 900, y: 700, width: 320, height: 100 },
      notices: [{ noticeId: 'notice_keep', severity: 'success', message: '保留提示', at: 1_001, ttlMs: 6_000 }],
    })
    store.applyOutbound({
      t: 'overlay-surfaces',
      overlayRect: { x: 100, y: 80, width: 500, height: 300 },
      catcher: null,
      noticeRect: { x: 900, y: 700, width: 320, height: 100 },
      surfaces: [
        {
          surfaceId: 'surf_omni',
          windowId: 'win_1',
          slot: 'overlay',
          plane: 'float',
          band: 'float',
          modality: 'none',
          geometry: { kind: 'floating', origin: { x: 100, y: 80 }, size: { width: 500, height: 120 } },
          content: { key: 'omnibox', props: { sessionId: 'ses_1', activeIndex: 0, items: [] } },
          dismissal: { esc: true, outside: 'none', closeButton: false },
          trust: 'trusted',
          restore: 'drop',
          openedAt: 1_002,
        },
      ],
    })
    expect(store.ui.surfaces).toHaveLength(1)
    expect(store.ui.surfaces[0]?.surfaceId).toBe('surf_omni')
    expect(store.notices).toHaveLength(1)
    expect(store.snapshot).toBeNull()
  })
})
