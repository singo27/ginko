/**
 * 窗口视图模式（`0055`）：`kind: 'data'` 零启动拒绝，已启动则保留 data kind 供壳层映射看板。
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import { STARTED_PACKAGES_SETTING_KEY } from '../../src/main/bedrock/api'
import { setViewMode } from '../../src/main/plugins/window-ui/chrome'

function makeCtx(started: unknown) {
  const state = {
    viewMode: { kind: 'browse' as const },
    record: { focus: ['page'] as Array<'page' | 'chrome'> },
  }
  const ctx = {
    windowManager: {
      requireWindow: () => state,
      surfaces: { list: () => [], close: () => null },
      applyPlan: () => undefined,
      broadcast: () => undefined,
    },
    core: {
      store: {
        getSetting: (key: string) => (key === STARTED_PACKAGES_SETTING_KEY ? started : undefined),
      },
    },
  }
  return { ctx: ctx as unknown as Context, state }
}

describe('chrome.setViewMode kind:data（0055）', () => {
  it('零启动拒绝打开看板', async () => {
    const { ctx, state } = makeCtx([])
    await expect(setViewMode(ctx, 'win-1', { kind: 'data', panel: 'overview' })).rejects.toMatchObject({
      name: 'GinkoError',
      code: 'INVALID_INPUT',
      message: '没有已启动的平台包，无法打开看板',
    })
    expect(state.viewMode).toEqual({ kind: 'browse' })
  })

  it('已启动则接受 kind:data 并记下 panel，切回 browse 时基焦点恢复为 page（防地址栏抢焦闪烁）', async () => {
    const { ctx, state } = makeCtx(['alpha'])
    await expect(setViewMode(ctx, 'win-1', { kind: 'data', panel: 'coverage' })).resolves.toEqual({ ok: true })
    expect(state.viewMode).toEqual({ kind: 'data', panel: 'coverage' })
    expect(state.record.focus[0]).toBe('chrome')

    await expect(setViewMode(ctx, 'win-1', { kind: 'settings', section: 'passwords' })).resolves.toEqual({ ok: true })
    expect(state.record.focus[0]).toBe('chrome')

    await expect(setViewMode(ctx, 'win-1', { kind: 'browse' })).resolves.toEqual({ ok: true })
    expect(state.viewMode).toEqual({ kind: 'browse' })
    expect(state.record.focus[0]).toBe('page')
  })

  it('ui_setContent route=data 同样受零启动约束', async () => {
    const { ctx } = makeCtx([])
    await expect(setViewMode(ctx, 'win-1', { kind: 'data', panel: 'overview' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })
})
