/**
 * 标签借出 / 镜像 / 在此处理（Tier A，12 条能力）。
 */
import type { Context, Plugin } from '@ginko/cordis'
import type { CommandName } from '@ginko/contracts'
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
  handleNeedsHuman,
  onMirroredTabChanged,
  onWindowClosed,
  pushMirrorFrame,
  startMirror,
  stopMirror,
} from './mirror'

export const TAB_LENDING_CAPABILITIES = [
  'tab.lend',
  'tab.requestLend',
  'lend.listRequests',
  'tab.approveLend',
  'tab.rejectLend',
  'tab.reclaim',
  'tab.release',
  'tab.takeOver',
  'tab.startMirror',
  'tab.stopMirror',
  'needsHuman.list',
  'needsHuman.handle',
] as const satisfies readonly CommandName[]

export const tabLendingPlugin: Plugin = {
  name: 'tab-lending',
  inject: ['core', 'capabilities', 'sessionHost', 'windowManager', 'writeGateSource'],
  apply(ctx: Context) {
    const mirrors = new Map<string, string>()
    const tracker = createClientLendTracker()
    ctx.windowManager.useMirrorStateResolver((windowId) => mirrors.get(windowId) ?? null)
    ctx.effect(
      () => () => {
        for (const windowId of [...mirrors.keys()]) onWindowClosed(ctx, mirrors, windowId)
        disposeClientLendTracker(tracker)
      },
      'tab-lending.mirrors',
    )

    ctx.on('ginko:tab/mirror-frame', (sessionId, tabId, image) => {
      pushMirrorFrame(ctx, mirrors, sessionId, tabId, image)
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

    ctx.capabilities.bind('tab.lend', (input, inv) => lendTabDirectly(ctx, inv.clientId, inv.windowId, input, tracker))
    ctx.capabilities.bind('tab.requestLend', (input, inv) => requestLend(ctx, inv.clientId, inv.windowId, input))
    ctx.capabilities.bind('lend.listRequests', () => ctx.sessionHost.listLendRequests())
    ctx.capabilities.bind('tab.approveLend', (input, inv) => approveLend(ctx, inv.windowId, input.tabId))
    ctx.capabilities.bind('tab.rejectLend', (input, inv) => rejectLend(ctx, inv.windowId, input.tabId))
    ctx.capabilities.bind('tab.reclaim', (input, inv) => {
      clearLendTtlTimer(tracker, input.tabId)
      return ctx.sessionHost.reclaimTab(inv.windowId, input.tabId, 'menu')
    })
    ctx.capabilities.bind('tab.release', (input, inv) => {
      clearLendTtlTimer(tracker, input.tabId)
      return releaseLend(ctx, inv.clientId, inv.windowId, input.tabId)
    })
    ctx.capabilities.bind('tab.takeOver', (input, inv) => ctx.sessionHost.takeOverTab(inv.windowId, input.tabId))
    ctx.capabilities.bind('tab.startMirror', (input, inv) => startMirror(ctx, mirrors, inv.windowId, input.tabId))
    ctx.capabilities.bind('tab.stopMirror', (_input, inv) => stopMirror(ctx, mirrors, inv.windowId))
    ctx.capabilities.bind('needsHuman.list', () => ctx.sessionHost.listNeedsHuman())
    ctx.capabilities.bind('needsHuman.handle', (input, inv) => handleNeedsHuman(ctx, inv.windowId, input.tabId))
  },
}
