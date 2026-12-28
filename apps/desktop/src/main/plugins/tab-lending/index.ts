/**
 * 标签借出 / 镜像 / 在此处理（Tier A，12 条能力）。
 */
import type { Context, Plugin } from '../../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import {
  approveLend,
  clearLendTtlTimer,
  createClientLendTracker,
  disposeClientLendTracker,
  lendTabDirectly,
  reclaimOnCrossOriginNavigation,
  rejectLend,
  releaseLend,
  requestLend,
  resumeClientLends,
  suspendClientLends,
} from './lend'
import {
  createMirrorFrameQueue,
  handleNeedsHuman,
  onMirroredTabChanged,
  onWindowClosed,
  startMirror,
  stopMirror,
} from './mirror'

export const TAB_LENDING_CAPABILITIES = [
  'tab_lend',
  'tab_requestLend',
  'lend_listRequests',
  'tab_approveLend',
  'tab_rejectLend',
  'tab_reclaim',
  'tab_release',
  'tab_takeOver',
  'tab_startMirror',
  'tab_stopMirror',
  'needsHuman_list',
  'needsHuman_handle',
] as const satisfies readonly CommandName[]

export const tabLendingPlugin: Plugin = {
  name: 'tab-lending',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager', 'writeGateSource'],
  apply(ctx: Context) {
    const mirrors = new Map<string, string>()
    const mirrorQueue = createMirrorFrameQueue()
    const tracker = createClientLendTracker()
    ctx.windowManager.useMirrorStateResolver((windowId) => mirrors.get(windowId) ?? null)
    ctx.effect(
      () => () => {
        mirrorQueue.dispose()
        for (const windowId of [...mirrors.keys()]) onWindowClosed(ctx, mirrors, windowId)
        disposeClientLendTracker(tracker)
      },
      'tab-lending.mirrors',
    )

    ctx.on('ginko:tab/mirror-frame', (sessionId, tabId, image) => {
      mirrorQueue.push(ctx, mirrors, sessionId, tabId, image)
    })
    ctx.on('ginko:window/closed', (windowId) => {
      onWindowClosed(ctx, mirrors, windowId)
    })
    ctx.on('ginko:tab/changed', (_sessionId, tabId) => {
      onMirroredTabChanged(ctx, mirrors)
      if (tabId !== undefined && !ctx.sessionHost.tabs.has(tabId)) clearLendTtlTimer(tracker, tabId)
    })
    ctx.on('ginko:tab/did-navigate', (sessionId, tabId, url, title, isTopLevel) => {
      void reclaimOnCrossOriginNavigation(ctx, sessionId, tabId, url, title, isTopLevel)
    })
    ctx.on('ginko:client/connected', (clientId) => {
      resumeClientLends(ctx, clientId, tracker)
    })
    ctx.on('ginko:client/disconnected', (clientId) => {
      suspendClientLends(ctx, clientId, tracker)
    })

    ctx.capabilities.bind('tab_lend', (input, inv) => lendTabDirectly(ctx, inv.clientId, inv.windowId, input, tracker))
    ctx.capabilities.bind('tab_requestLend', (input, inv) => requestLend(ctx, inv.clientId, inv.windowId, input))
    ctx.capabilities.bind('lend_listRequests', () => ctx.sessionHost.listLendRequests())
    ctx.capabilities.bind('tab_approveLend', (input, inv) => approveLend(ctx, inv.windowId, input.tabId))
    ctx.capabilities.bind('tab_rejectLend', (input, inv) => rejectLend(ctx, inv.windowId, input.tabId))
    ctx.capabilities.bind('tab_reclaim', (input, inv) => {
      clearLendTtlTimer(tracker, input.tabId)
      return ctx.sessionHost.reclaimTab(inv.windowId, input.tabId, 'menu')
    })
    ctx.capabilities.bind('tab_release', (input, inv) => {
      clearLendTtlTimer(tracker, input.tabId)
      return releaseLend(ctx, inv.clientId, inv.windowId, input.tabId)
    })
    ctx.capabilities.bind('tab_takeOver', (input, inv) => ctx.sessionHost.takeOverTab(inv.windowId, input.tabId))
    ctx.capabilities.bind('tab_startMirror', (input, inv) => startMirror(ctx, mirrors, inv.windowId, input.tabId))
    ctx.capabilities.bind('tab_stopMirror', (_input, inv) => stopMirror(ctx, mirrors, inv.windowId))
    ctx.capabilities.bind('needsHuman_list', () => ctx.sessionHost.listNeedsHuman())
    ctx.capabilities.bind('needsHuman_handle', (input, inv) => handleNeedsHuman(ctx, inv.windowId, input.tabId))
  },
}
