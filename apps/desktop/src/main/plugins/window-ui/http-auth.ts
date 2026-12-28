/**
 * HTTP Basic / Digest / Proxy 认证弹窗插件接线（`window-ui`）。
 *
 * 监听 Electron `app.on('login')`，将未借出人类标签的 401/407 质询转给 Layer 4 `http-auth` 浮层，
 * 并绑定 `ui_submitHttpAuth`（`human-only`）回填或取消凭据。
 */
import {
  app,
  type AuthInfo,
  type AuthenticationResponseDetails,
  type Event as ElectronEvent,
  type WebContents,
} from 'electron'
import type { Context } from '../../bedrock/api'
import { runSystemEventFrame } from '../../event/cause'
import { HttpAuthManager, type HttpAuthTarget } from '../../http-auth'

function resolveLoginTarget(ctx: Context, webContentsId: number): HttpAuthTarget | null {
  for (const runtime of ctx.sessionHost.sessionRuntime.allRuntimes()) {
    for (const entry of runtime.list()) {
      let target: WebContents
      try {
        target = runtime.webContentsFor(entry.tabId)
      } catch {
        continue
      }
      if (target.id !== webContentsId) continue
      return {
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        windowId: ctx.windowManager.windowIdShowingSession(entry.sessionId),
        owner: entry.owner,
        controlled: ctx.sessionHost.isControlledWebContents(webContentsId),
      }
    }
  }
  return null
}

function markTabNeedsHumanLogin(ctx: Context, tabId: string): void {
  const found = ctx.sessionHost.sessionRuntime.findTab(tabId)
  if (found === null) return
  ctx.sessionHost.sessionRuntime.get(found.sessionId)?.markNeedsHuman(tabId, 'login')
}

export function bindHttpAuth(ctx: Context): void {
  const windows = ctx.windowManager
  const manager = new HttpAuthManager({
    clock: ctx.core.clock,
    resolveTarget: (webContentsId) => resolveLoginTarget(ctx, webContentsId),
    resolveProxyCredential: (sessionId, host, port) => {
      try {
        const session = ctx.sessionHost.sessions.get(sessionId)
        return ctx.proxyResolver.lookupProxyCredential(session, host, port)
      } catch {
        return null
      }
    },
    openSurface: (windowId, props) =>
      windows.surfaces.open(windowId, {
        band: 'modal',
        content: { key: 'http-auth', props },
        trust: 'untrusted',
        restore: 'reload',
        dismissal: { esc: true, outside: 'none', closeButton: true },
      }),
    closeSurface: (windowId, surfaceId) => {
      windows.surfaces.close(windowId, surfaceId)
    },
    markNeedsHuman: (tabId) => markTabNeedsHumanLogin(ctx, tabId),
    onAudit: (event) => ctx.core.onAudit(event),
  })

  ctx.effect(() => {
    const offSurfaceClose = windows.surfaces.onDidClose((surface) => {
      if (surface.content.key === 'http-auth') manager.onSurfaceClosed(surface.surfaceId)
    })
    const onLogin = (
      event: ElectronEvent,
      webContents: WebContents,
      details: AuthenticationResponseDetails,
      authInfo: AuthInfo,
      callback: (username?: string, password?: string) => void,
    ): void => {
      event.preventDefault()
      runSystemEventFrame('http-auth', {}, () => {
        manager.handleLogin({
          webContentsId: webContents.id,
          url: details.url,
          authInfo: {
            isProxy: authInfo.isProxy,
            scheme: authInfo.scheme,
            host: authInfo.host,
            port: authInfo.port,
            realm: authInfo.realm,
          },
          callback,
          onWebContentsDestroyed: (listener) => {
            if (typeof webContents.once !== 'function') return () => {}
            webContents.once('destroyed', listener)
            return () => {
              if (typeof webContents.removeListener === 'function') {
                webContents.removeListener('destroyed', listener)
              }
            }
          },
        })
      })
    }
    const appWithEvents = app as unknown as {
      on?: (event: string, listener: typeof onLogin) => void
      removeListener?: (event: string, listener: typeof onLogin) => void
    }
    const wiredAppLogin = typeof appWithEvents?.on === 'function'
    if (wiredAppLogin) appWithEvents.on?.('login', onLogin)
    return () => {
      offSurfaceClose()
      if (wiredAppLogin) appWithEvents.removeListener?.('login', onLogin)
      manager.dispose()
    }
  }, 'window-ui:http-auth')

  ctx.on('ginko:window/session-switched', (windowId, sessionId) => {
    manager.onWindowSessionSwitched(windowId, sessionId ?? null)
  })
  ctx.on('ginko:tab/changed', (sessionId) => {
    for (const tab of ctx.sessionHost.tabs.listBySession(sessionId)) {
      const controlled = tab.owner !== 'human' || tab.lend?.status === 'active' || tab.lend?.status === 'reclaiming'
      if (controlled) {
        manager.invalidateTab(tab.tabId, 'controlled_tab')
      }
    }
  })
  ctx.on('ginko:proxy/profiles-changed', () => {
    manager.resetAutoProxyAuth()
  })
  ctx.on('ginko:window/closed', (windowId) => {
    manager.onWindowClosed(windowId)
  })
  ctx.on('ginko:app/before-quit', () => {
    manager.dispose()
  })

  ctx.capabilities.bind('ui_submitHttpAuth', async (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    manager.submit(invocation.windowId, input)
    return { ok: true }
  })
}
