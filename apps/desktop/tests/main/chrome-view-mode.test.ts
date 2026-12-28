/**
 * 窗口视图模式：未启动包拒绝打开 `workspace`，已启动包进入 `plugin` 基焦点，切回 `browse` 恢复 `page` 基焦点。
 */
import { describe, expect, it } from 'vitest'
import type { SurfaceRequest, SurfaceSpec } from '@ginko/desktop-contracts'
import type { Context } from '../../src/main/bedrock/api'
import { setViewMode } from '../../src/main/plugins/window-ui/chrome'

function makeCtx(started: string[]) {
  const state = {
    viewMode: { kind: 'browse' as const },
    record: { focus: ['page'] as Array<'page' | 'chrome' | 'plugin'> },
  }
  const opened: SurfaceSpec[] = []
  let seq = 0
  const ctx = {
    windowManager: {
      requireWindow: () => state,
      isPackageStarted: (id: string) => started.includes(id),
      surfaces: {
        list: () => [...opened],
        open: (windowId: string, request: SurfaceRequest) => {
          const existing = opened.find((item) => item.content.key === request.content.key)
          if (existing !== undefined) {
            existing.content = request.content
            return existing
          }
          seq += 1
          const spec = {
            surfaceId: `surf_${seq}`,
            windowId,
            slot: 'overlay',
            plane: request.band === 'float' ? 'float' : 'modal',
            band: request.band,
            modality: request.band === 'modal' || request.band === 'critical' ? 'window' : 'none',
            geometry: request.geometry ?? { kind: 'full' },
            content: request.content,
            dismissal: { esc: true, outside: 'close', closeButton: true },
            trust: 'trusted',
            restore: 'reload',
            openedAt: seq,
          } as SurfaceSpec
          opened.push(spec)
          return spec
        },
        close: (_windowId: string, surfaceId: string) => {
          const idx = opened.findIndex((item) => item.surfaceId === surfaceId)
          if (idx < 0) return null
          return opened.splice(idx, 1)[0] ?? null
        },
      },
      applyPlan: () => undefined,
      broadcast: () => undefined,
    },
    core: {
      store: {
        getSetting: () => undefined,
      },
    },
  }
  return { ctx: ctx as unknown as Context, state, opened }
}

describe('chrome.setViewMode（workspace / settings / browse）', () => {
  it('未启动平台包拒绝打开 workspace', async () => {
    const { ctx, state } = makeCtx([])
    await expect(setViewMode(ctx, 'win-1', { kind: 'workspace', packageId: 'alpha' })).rejects.toMatchObject({
      name: 'GinkoError',
      code: 'INVALID_INPUT',
      message: '平台包未启动：alpha',
    })
    expect(state.viewMode).toEqual({ kind: 'browse' })
  })

  it('已启动则接受 workspace 并切基焦点至 plugin；打开 settings 保持底层视图并以 Layer 4 弹窗承载；切回 browse 关闭弹窗并恢复 page 基焦点', async () => {
    const { ctx, state, opened } = makeCtx(['alpha'])
    await expect(
      setViewMode(ctx, 'win-1', { kind: 'workspace', packageId: 'alpha', panel: 'overview' }),
    ).resolves.toEqual({
      ok: true,
    })
    expect(state.viewMode).toEqual({ kind: 'workspace', packageId: 'alpha', panel: 'overview' })
    expect(state.record.focus[0]).toBe('plugin')

    await expect(setViewMode(ctx, 'win-1', { kind: 'settings', section: 'passwords' })).resolves.toEqual({ ok: true })
    expect(state.viewMode).toEqual({ kind: 'workspace', packageId: 'alpha', panel: 'overview' })
    expect(state.record.focus[0]).toBe('plugin')
    expect(opened).toHaveLength(1)
    expect(opened[0]?.band).toBe('modal')
    expect(opened[0]?.content).toEqual({ key: 'settings', props: { section: 'passwords' } })

    await expect(setViewMode(ctx, 'win-1', { kind: 'browse' })).resolves.toEqual({ ok: true })
    expect(state.viewMode).toEqual({ kind: 'browse' })
    expect(state.record.focus[0]).toBe('page')
    expect(opened).toHaveLength(0)
  })

  it('非法包名被拒绝', async () => {
    const { ctx } = makeCtx(['alpha'])
    await expect(setViewMode(ctx, 'win-1', { kind: 'workspace', packageId: '../evil' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })
})
