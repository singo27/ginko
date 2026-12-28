/**
 * 广播去抖与单投影通知单测：
 * - `broadcast()` 合并清理未触发的 `snapshotTimers`，避免同步后再次重复广播；
 * - `broadcastSession()` 走 16ms 去抖合并高频标签事件；
 * - `broadcastNotice()` 只投递单份 `NoticeProjection`（零 `notice.show`/`notice.hide` 双 IPC）。
 */
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import type { Outbound } from '@ginko/desktop-contracts'
import {
  broadcast,
  broadcastNotice,
  broadcastSession,
  scheduleBroadcast,
} from '../../src/main/bedrock/window-manager-broadcast'
import type { WindowManagerService, WindowState } from '../../src/main/bedrock/types-host'

function createFakeBroadcastEnv() {
  const sent: Array<{ viewKind: string; outbound: Outbound }> = []
  const state = {
    sessionId: 'ses_1',
    uiScale: 1,
    host: {
      windowId: 'win_1',
      isClosed: false,
      generationOf: () => 1,
      sendOutbound: (viewKind: string, outbound: Outbound) => {
        sent.push({ viewKind, outbound })
      },
      getSurfacePlaneBounds: () => ({ x: 900, y: 700, width: 300, height: 84 }),
      cachedPluginPackageIds: () => [],
    },
  } as unknown as WindowState

  const wm = {
    windows: new Map([['win_1', state]]),
    viewBindings: new Map([
      [1, { windowId: 'win_1', viewKind: 'chrome', generation: 1, hello: true }],
      [2, { windowId: 'win_1', viewKind: 'overlay', generation: 1, hello: true }],
    ]),
    snapshotTimers: new Map<string, NodeJS.Timeout>(),
    effectiveTheme: 'light' as const,
    notices: { count: () => 1, list: () => [{ noticeId: 'n1', severity: 'info', message: 'ok', at: 1, ttlMs: 6000 }] },
    applyPlan: vi.fn(() => ({
      layers: [],
      overlay: { rect: null, catcher: null, order: [], surfaceRects: {} },
      notice: { rect: { x: 900, y: 700, width: 300, height: 84 }, visible: true },
    })),
    windowIdShowingSession: (sid: string) => (sid === 'ses_1' ? 'win_1' : null),
    broadcast: vi.fn((winId: string) => broadcast(wm, ctx, winId)),
    scheduleBroadcast: vi.fn((winId: string) => scheduleBroadcast(wm, winId)),
  } as unknown as WindowManagerService

  const ctx = {
    core: { quitting: false },
    projection: {
      buildSnapshot: vi.fn(() => ({
        sessions: [{ id: 'ses_1', color: 'teal' }],
        window: { surfaces: [], decisions: [] },
      })),
      buildChromeProjection: vi.fn(() => ({ viewKind: 'chrome', revision: 1 })),
      buildOverlayProjection: vi.fn(() => ({ viewKind: 'overlay', revision: 1, notices: [], noticeRect: null })),
    },
  } as unknown as Context

  return { wm, ctx, sent }
}

describe('window-manager-broadcast 去抖合并与单通道通知', () => {
  it('同步 broadcast() 立即清理已排队的 snapshotTimer，消除 16ms 后的重复广播', async () => {
    vi.useFakeTimers()
    try {
      const { wm, ctx } = createFakeBroadcastEnv()
      scheduleBroadcast(wm, 'win_1')
      expect(wm.snapshotTimers.has('win_1')).toBe(true)

      broadcast(wm, ctx, 'win_1')
      expect(wm.snapshotTimers.has('win_1')).toBe(false)
      expect(ctx.projection.buildSnapshot).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(50)
      // 定时器已清理，不会再触发第二次整帧构建
      expect(ctx.projection.buildSnapshot).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('broadcastSession() 对同 tick 高频标签更新走 16ms 去抖合并', async () => {
    vi.useFakeTimers()
    try {
      const { wm, ctx } = createFakeBroadcastEnv()
      broadcastSession(wm, 'ses_1')
      broadcastSession(wm, 'ses_1')
      broadcastSession(wm, 'ses_1')

      // 同 tick 内不触发同步整帧广播
      expect(ctx.projection.buildSnapshot).toHaveBeenCalledTimes(0)
      expect(wm.snapshotTimers.has('win_1')).toBe(true)

      await vi.advanceTimersByTimeAsync(20)
      expect(ctx.projection.buildSnapshot).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('broadcastNotice() 仅向 overlay 视图投递轻量 notices 帧（零 buildSnapshot、零冗余 IPC）', () => {
    const { wm, ctx, sent } = createFakeBroadcastEnv()
    broadcastNotice(wm, ctx, 'win_1')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.viewKind).toBe('overlay')
    expect(sent[0]?.outbound.t).toBe('notices')
    expect(ctx.projection.buildSnapshot).not.toHaveBeenCalled()
  })
})
