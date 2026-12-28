/**
 * `WindowManager` 决定绑定、错误路由与窗口查询辅助（从 `window-manager.ts` 拆出，零循环依赖）。
 */
import type { BrowserWindow } from 'electron'
import type { Context } from '@ginko/cordis'
import type { DecisionInput, DecisionResolution, SurfaceRequest } from '@ginko/desktop-contracts'
import type { AuditTier, WindowActiveTarget } from '@ginko/control-plane'
import type { BoundWindowHost } from '../session-runtime'
import type { WindowManagerService, WindowState } from './types-host'

export function openDecisionOf(
  wm: WindowManagerService,
  windowId: string,
  request: SurfaceRequest & { decision: DecisionInput },
  continuation: (resolution: DecisionResolution) => Promise<void> | void,
  audit?: { capability: string; tier: AuditTier; paramsRedacted?: Record<string, unknown> },
): string {
  const decision = wm.decisions.create(
    { ...request.decision, scope: { ...(request.decision.scope ?? {}), windowId } },
    continuation,
    audit,
  )
  const surface = wm.surfaces.open(windowId, {
    band: request.band,
    content: request.content,
    ...(request.trust !== undefined ? { trust: request.trust } : {}),
    ...(request.geometry !== undefined ? { geometry: request.geometry } : {}),
    decisionId: decision.decisionId,
    restore: 'reload',
  })
  wm.decisions.bindPresentation(decision.decisionId, windowId, surface.surfaceId)
  return decision.decisionId
}

export function closeDecisionSurfaceOf(wm: WindowManagerService, decisionId: string): void {
  for (const windowId of wm.windows.keys()) {
    for (const surface of wm.surfaces.list(windowId)) {
      if (surface.decisionId !== decisionId) continue
      wm.surfaces.close(windowId, surface.surfaceId)
    }
  }
}

export function releaseDecisionOnSurfaceCloseOf(wm: WindowManagerService, decisionId: string): void {
  const record = wm.decisions.get(decisionId)
  if (record === null || record.state !== 'pending') return
  if (record.kind === 'ui') {
    try {
      wm.decisions.cancel(decisionId, 'surface_closed')
    } catch {
      wm.decisions.unbindPresentation(decisionId)
    }
    return
  }
  wm.decisions.unbindPresentation(decisionId)
}

export function closeOutsideSurfacesOf(wm: WindowManagerService, windowId: string): void {
  for (const surface of wm.surfaces.list(windowId)) {
    if (surface.dismissal.outside !== 'close') continue
    wm.surfaces.close(windowId, surface.surfaceId)
    if (surface.decisionId !== undefined) releaseDecisionOnSurfaceCloseOf(wm, surface.decisionId)
  }
}

export function focusedWindowIdOf(wm: WindowManagerService): string | null {
  for (const [windowId, state] of wm.windows) {
    if (state.host.window.isFocused()) return windowId
  }
  return wm.windows.keys().next().value ?? null
}

export function windowIdShowingSessionOf(wm: WindowManagerService, sessionId: string): string | null {
  for (const [windowId, state] of wm.windows) {
    if (state.sessionId === sessionId) return windowId
  }
  return null
}

export function windowIdForShieldWebContentsOf(wm: WindowManagerService, webContentsId: number): string | null {
  for (const [windowId, state] of wm.windows) {
    if (state.host.shieldWebContents?.id === webContentsId) return windowId
  }
  return null
}

export function routeNoticeWindowOf(wm: WindowManagerService, windowId: string): string {
  if (wm.windows.has(windowId)) return windowId
  return focusedWindowIdOf(wm) ?? windowId
}

export function reportWindowErrorOf(
  wm: WindowManagerService,
  ctx: Context,
  windowId: string | null,
  error: unknown,
): void {
  const message = error instanceof Error ? error.message : String(error)
  const rawTarget = windowId ?? focusedWindowIdOf(wm)
  if (rawTarget !== null) {
    wm.notices.raise(routeNoticeWindowOf(wm, rawTarget), { severity: 'error', message, untrusted: true })
  }
  ctx.core.onAudit({ type: 'error_reported', message })
}

export function windowActiveTargetOf(wm: WindowManagerService, ctx: Context, windowId: string): WindowActiveTarget {
  const state = wm.windows.get(windowId)
  if (state === undefined || state.sessionId === null) return {}
  const activeTabId = ctx.sessionHost.sessionRuntime.get(state.sessionId)?.getActiveEntry()?.tabId
  return { sessionId: state.sessionId, ...(activeTabId !== undefined ? { tabId: activeTabId } : {}) }
}

export function boundHostOf(state: WindowState): BoundWindowHost {
  return {
    windowId: state.host.windowId,
    attachPage: (view) => state.host.attachPage(view),
    detachPage: () => state.host.detachPage(),
    setTitle: (sessionName, title) => state.host.setTitle(sessionName, title),
    popupWindow: () => state.host.window as unknown as BrowserWindow,
  }
}
