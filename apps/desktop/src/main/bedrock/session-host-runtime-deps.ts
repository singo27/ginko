/**
 * Bedrock `SessionHost` 运行态依赖接线与周期清理定时器（从 `session-host.ts` 拆出，零循环依赖）。
 */
import type { Context } from '@ginko/cordis'
import { tryNormalizeOrigin, type BrowserStore, type Clock } from '@ginko/browser-core'
import type { KeepaliveHost } from '../../adapters/electron/keepalive-host'
import type { SessionRuntimeHost } from '../session-runtime'
import { reapplyProxiesOf, requireElectronSessionOf, type SessionMountHost } from './session-host-mount'
import { readSpellcheckPreference } from './tab-summary'

export type SessionRuntimeWiringTarget = SessionMountHost & {
  readonly keepalive?: KeepaliveHost
  noteMirrorFrame(): void
  handleActiveTabChanged(windowId: string, tabId: string): void
}

export function buildSessionRuntimeHostDeps(
  host: SessionRuntimeWiringTarget,
  ctx: Context,
  deps: { store: BrowserStore; clock: Clock; probePreloadPath?: string },
): SessionRuntimeHost {
  return {
    store: deps.store,
    clock: deps.clock,
    sessions: host.sessions,
    tabs: host.tabs,
    clipboard: host.clipboard,
    getElectronSession: (sessionId) => requireElectronSessionOf(host, sessionId),
    webRtcProxyMode: (sessionId) => {
      try {
        return ctx.proxyResolver.resolve(host.sessions.get(sessionId)).config.mode
      } catch {
        return 'system'
      }
    },
    ...(host.keepalive !== undefined ? { keepalive: host.keepalive } : {}),
    ...(deps.probePreloadPath !== undefined ? { probePreloadPath: deps.probePreloadPath } : {}),
    startPageUrl: (sessionId) => ctx.get('startPage')?.urlForSession(sessionId) ?? null,
    isStartPageUrl: (url) => ctx.get('startPage')?.isStartPageUrl(url) ?? false,
    isInternalPageUrl: (url) => ctx.get('startPage')?.isInternalPageUrl(url) ?? false,
    isSessionProxyBlocked: (sessionId) => host.proxyBlocked.has(sessionId),
    errorPageUrl: (info) => ctx.get('startPage')?.errorPageUrl(info) ?? null,
    proxyBlockedPageUrl: (info) => ctx.get('startPage')?.proxyBlockedPageUrl(info) ?? null,
    crashPageUrl: (info) => ctx.get('startPage')?.crashPageUrl(info) ?? null,
    onChanged: (sessionId) => {
      ctx.emit('ginko:tab/changed', sessionId)
      ctx.windowManager.broadcastSession(sessionId)
    },
    openInOtherIdentity: (url, fromSessionId) => {
      ctx.emit('ginko:tab/open-in-other-identity', url, fromSessionId)
    },
    openUrlInNewTab: (sessionId, url, options) => {
      const windowId =
        ctx.windowManager.windowIdShowingSession(sessionId) ??
        ctx.windowManager.focusedWindowId() ??
        ctx.windowManager.listWindowIds()[0] ??
        ''
      ctx.core.runHuman('tab_open', { sessionId, url, activate: options?.activate !== false }, windowId)
    },
    invokeHumanCapability: (capabilityId, payload, windowId) => {
      ctx.core.runHuman(capabilityId, payload, windowId)
    },
    onInternalLink: (sessionId, action) => ctx.emit('ginko:tab/internal-link', sessionId, action),
    focusAddressBar: (sessionId) => {
      const windowId = ctx.windowManager.windowIdShowingSession(sessionId) ?? ctx.windowManager.focusedWindowId()
      if (windowId !== null) ctx.windowManager.sendUiCommand(windowId, { type: 'focus-address-bar' })
    },
    onNavigation: () => {},
    onDidNavigate: (sessionId, info) => {
      ctx.emit('ginko:tab/did-navigate', sessionId, info.tabId, info.url, info.title, info.isTopLevel)
    },
    onTitleUpdated: (sessionId, info) => {
      ctx.emit('ginko:tab/title-updated', sessionId, info.tabId, info.url, info.title)
    },
    onSiteFaviconUpdated: (sessionId, origin) => {
      if (deps.store.listBookmarkUrls(sessionId).some((url) => tryNormalizeOrigin(url) === origin)) {
        ctx.emit('ginko:bookmarks/changed', sessionId)
      }
    },
    onTabActivated: (sessionId, tabId) => {
      const windowId = ctx.windowManager.windowIdShowingSession(sessionId)
      if (windowId !== null) {
        ctx.emit('ginko:tab/activated', windowId, tabId)
        host.handleActiveTabChanged(windowId, tabId)
      }
    },
    onMirrorFrame: (sessionId, tabId, image) => {
      host.noteMirrorFrame()
      ctx.emit('ginko:tab/mirror-frame', sessionId, tabId, image)
    },
    onControlledTabReady: (tabId) => {
      try {
        void host.tabGuard.probe.setControlled(host.sessionRuntime.webContentsFor(tabId), true).catch(() => {})
      } catch {
        // 标签可能已关闭
      }
    },
    onConsoleMessage: (info) => host.tabGuard.recordConsoleMessage(info),
    onTabOriginChanged: (wcId, origin) => host.tabGuard.handleTabOriginChanged(wcId, origin),
    onTabWebContentsDisposed: (wcId) => host.tabGuard.clearTab(wcId),
    isTabDevToolsOpen: (tabId) => [...ctx.windowManager.windows.values()].some((w) => w.devTools?.openTabId === tabId),
    isTabDiscardSafe: (wc) =>
      (host.tabGuard.probe as { checkDiscardSafe?: (w: Electron.WebContents) => Promise<boolean> }).checkDiscardSafe?.(
        wc,
      ) ?? Promise.resolve(true),
    isTabBlockedFromDiscard: (tabId) => {
      if (host.leases.current(tabId) !== null) return true
      try {
        return host.tabs.get(tabId).lend !== undefined
      } catch {
        return true
      }
    },
    resolveSessionUserAgent: (sid) => {
      try {
        return host.sessions.get(sid).userAgent
      } catch {
        return undefined
      }
    },
    isSpellcheckEnabled: () => {
      const projection = typeof ctx.get === 'function' ? ctx.get('projection') : ctx.projection
      return readSpellcheckPreference(projection?.getPreferences?.() ?? ctx.core?.store?.getSetting?.('preferences'))
    },
    onAudit: (event) => host.onAuditFn(event),
  }
}

export function registerSessionHostLifecycle(host: SessionMountHost, ctx: Context): void {
  const proxyDispose = ctx.proxyResolver.onDidChange(() => {
    void reapplyProxiesOf(host, ctx)
  })
  const sweep = setInterval(() => {
    for (const lease of host.leases.sweepExpired()) {
      host.onAuditFn({ type: 'lease.expired', tabId: lease.tabId, holder: lease.holder })
    }
    const expired = host.tabs.expireSuspended()
    if (expired.length === 0) return
    for (const tab of expired) host.onAuditFn({ type: 'lend.expired', tabId: tab.tabId })
    ctx.windowManager.broadcastAll()
  }, 60_000)
  sweep.unref?.()
  ctx.effect(
    () => () => {
      proxyDispose()
      clearInterval(sweep)
    },
    'sessionHost.cleanup',
  )
}
