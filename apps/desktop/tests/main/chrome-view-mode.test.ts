/**
 * 窗口视图模式：未启动包拒绝打开 `workspace`，已启动包进入 `plugin` 基焦点，切回 `browse` 恢复 `page` 基焦点。
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import { setViewMode } from '../../src/main/plugins/window-ui/chrome'

function makeCtx(started: string[]) {
  const state = {
    viewMode: { kind: 'browse' as const },
    record: { focus: ['page'] as Array<'page' | 'chrome' | 'plugin'> },
  }
  const ctx = {
    windowManager: {
      requireWindow: () => state,
      isPackageStarted: (id: string) => started.includes(id),
      surfaces: { list: () => [], close: () => null },
      applyPlan: () => undefined,
      broadcast: () => undefined,
    },
    core: {
      store: {
        getSetting: () => undefined,
      },
    },
  }
  return { ctx: ctx as unknown as Context, state }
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

  it('已启动则接受 workspace 并切基焦点至 plugin，切回 browse 时基焦点恢复为 page', async () => {
    const { ctx, state } = makeCtx(['alpha'])
    await expect(
      setViewMode(ctx, 'win-1', { kind: 'workspace', packageId: 'alpha', panel: 'overview' }),
    ).resolves.toEqual({
      ok: true,
    })
    expect(state.viewMode).toEqual({ kind: 'workspace', packageId: 'alpha', panel: 'overview' })
    expect(state.record.focus[0]).toBe('plugin')

    await expect(setViewMode(ctx, 'win-1', { kind: 'settings', section: 'passwords' })).resolves.toEqual({ ok: true })
    expect(state.record.focus[0]).toBe('chrome')

    await expect(setViewMode(ctx, 'win-1', { kind: 'browse' })).resolves.toEqual({ ok: true })
    expect(state.viewMode).toEqual({ kind: 'browse' })
    expect(state.record.focus[0]).toBe('page')
  })

  it('非法包名被拒绝', async () => {
    const { ctx } = makeCtx(['alpha'])
    await expect(setViewMode(ctx, 'win-1', { kind: 'workspace', packageId: '../evil' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })
})
