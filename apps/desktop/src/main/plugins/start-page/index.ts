/**
 * Tier B `start-page`：本地起始页 / 错误页 HTTP 服务，处理 `ginko://` 内部跳转。
 */
import type { Context, Plugin } from '../../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import { startStartPageServer } from '../../../adapters/electron/start-page'
import { runSystemEventFrame } from '../../event/cause'

export const START_PAGE_CAPABILITIES: readonly CommandName[] = []

export const startPagePlugin: Plugin = {
  name: 'start-page',
  inject: ['core', 'windowManager'],
  provide: ['startPage'],
  async apply(ctx: Context) {
    ctx.on('ginko:tab/internal-link', (sessionId, action) => {
      const windowId = ctx.windowManager.windowIdShowingSession(sessionId)
      if (windowId === null) return
      const uiCommand =
        action === 'migration'
          ? ({ type: 'open-migration' } as const)
          : action === 'pairing'
            ? ({ type: 'open-settings', section: 'pairing' } as const)
            : action === 'identities'
              ? ({ type: 'open-settings', section: 'identities' } as const)
              : action === 'diagnostics'
                ? ({ type: 'open-settings', section: 'diagnostics' } as const)
                : action === 'system'
                  ? ({ type: 'open-settings', section: 'system' } as const)
                  : action === 'settings'
                    ? ({ type: 'open-settings' } as const)
                    : null
      if (uiCommand !== null) ctx.windowManager.sendUiCommand(windowId, uiCommand)
    })

    await ctx.effect(async () => {
      const server = await startStartPageServer({
        store: ctx.core.store,
        clock: ctx.core.clock,
        onSearchEngineChange: async (sessionId, template) => {
          const windowId =
            ctx.windowManager.windowIdShowingSession(sessionId) ?? ctx.windowManager.focusedWindowId() ?? ''
          await runSystemEventFrame('start-page.search-engine', { sessionId }, () =>
            ctx.core.controlGate.execute({
              caller: { kind: 'human', windowId, viewKind: 'chrome' },
              capabilityId: 'settings_update',
              rawInput: { patch: { searchEngineTemplate: template } },
            }),
          )
        },
      })
      ctx.provide('startPage', server)
      return () => server.close()
    }, 'startPage.server')
  },
}
