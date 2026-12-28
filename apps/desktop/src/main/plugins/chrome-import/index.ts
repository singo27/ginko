/**
 * Tier B `chrome-import`：从 Chrome 导入书签 / 历史（2 条能力）。
 */
import type { BrowserWindow } from 'electron'
import type { Context, Plugin } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { CommandName } from '@ginko/desktop-contracts'

export const CHROME_IMPORT_CAPABILITIES: readonly CommandName[] = [
  'migrate_chromeBookmarks',
  'migrate_chromeHistory',
  'migrate_chromePasswords',
]

function requireActiveSessionId(ctx: Context, windowId: string): string {
  const state = ctx.windowManager.requireWindow(windowId)
  if (state.sessionId === null) throw new GinkoError('INVALID_INPUT', '当前窗口没有活跃身份')
  return state.sessionId
}

export const chromeImportPlugin: Plugin = {
  name: 'chrome-import',
  inject: ['core', 'capabilities', 'windowManager'],
  apply(ctx: Context) {
    ctx.capabilities.bind('migrate_chromeBookmarks', async (input, inv) => {
      const state = ctx.windowManager.requireWindow(inv.windowId)
      const scope = input.scope ?? 'global'
      const sessionId = scope === 'global' ? null : (input.sessionId ?? requireActiveSessionId(ctx, inv.windowId))
      const result = await ctx.core.chromeImporter.importBookmarks(
        state.host.window as unknown as BrowserWindow,
        sessionId,
        input.mode,
        scope,
      )
      if (result.ok) ctx.emit('ginko:bookmarks/changed', sessionId)
      else ctx.windowManager.broadcast(inv.windowId)
      return result
    })
    ctx.capabilities.bind('migrate_chromeHistory', async (_input, inv) => {
      const state = ctx.windowManager.requireWindow(inv.windowId)
      const sessionId = requireActiveSessionId(ctx, inv.windowId)
      const result = await ctx.core.chromeImporter.importHistory(
        state.host.window as unknown as BrowserWindow,
        sessionId,
      )
      ctx.windowManager.broadcast(inv.windowId)
      return result
    })
    ctx.capabilities.bind('migrate_chromePasswords', async (input, inv) => {
      const state = ctx.windowManager.requireWindow(inv.windowId)
      const scope = input.scope ?? 'global'
      const mode = input.mode ?? 'direct'
      const target =
        scope === 'global'
          ? ({ scope: 'global' } as const)
          : ({ scope: 'session', sessionId: input.sessionId ?? requireActiveSessionId(ctx, inv.windowId) } as const)
      const result = await ctx.core.chromeImporter.importPasswords(
        state.host.window as unknown as BrowserWindow,
        ctx.core.passwords,
        target,
        mode,
      )
      ctx.windowManager.broadcast(inv.windowId)
      return result
    })
  },
}
