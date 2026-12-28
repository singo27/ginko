/**
 * 窗口关闭 / 托盘隐藏 / 空闲退出：从 lifecycle 拆出以守 400 行上限（规格 `0010`）。
 */
import { app, dialog } from 'electron'
import { GinkoError } from '@ginko/browser-core'
import {
  WINDOW_TOP_ROW_HEIGHT,
  decideWindowClose,
  normalizeCloseBehavior,
  type CloseBehavior,
  type CloseDisposition,
  type ViewportRect,
  type WindowContentMode,
} from '@ginko/desktop-contracts'
import type { Context } from '@ginko/cordis'
import { ensurePluginPartitionSession, resolvePluginUiRoot } from '../../adapters/electron/plugin-protocol'
import { buildPluginHostState } from '../../adapters/electron/plugin-ipc'
import type { WindowHostOptions } from '../../adapters/electron/window-host'
import { hasSurvivingBackgroundWork } from '../background-work'
import { logRecord, toErrorSummary } from '../diagnostics'
import { syncWindowRecord } from '../window-focus'
import { offsetGeometry } from './tab-summary'
import type { WindowManagerService, WindowState } from './types-host'
import { isWindowOsVisible, shouldQuitWhenIdle } from './window-close-policy'

export { isWindowOsVisible, shouldQuitWhenIdle } from './window-close-policy'
export type { QuitWhenIdleInput } from './window-close-policy'

const pendingQuitConfirm = new Set<string>()

export function visibleWindowCount(wm: WindowManagerService): number {
  let count = 0
  for (const state of wm.windows.values()) {
    if (!state.host.isClosed && isWindowOsVisible(state.host.window)) count += 1
  }
  return count
}

export function pickMostRecentWindowId(wm: WindowManagerService): string | null {
  const ids = [...wm.windows.keys()]
  if (ids.length === 0) return null
  for (const windowId of ids) {
    if (wm.windows.get(windowId)?.host.window.isFocused() === true) return windowId
  }
  const hidden = ids.filter((id) => wm.windows.get(id)?.hiddenByClose === true)
  return hidden.at(-1) ?? ids.at(-1) ?? null
}

function currentCloseBehavior(ctx: Context): CloseBehavior {
  return normalizeCloseBehavior(ctx.projection.getPreferences().closeBehavior)
}

export function handleWindowCloseRequest(wm: WindowManagerService, ctx: Context, windowId: string): boolean {
  // 自测 / 基准禁止关窗拦截与原生确认框（规格 `0010` §2.6 / §4.10）。
  if (process.env.GINKO_SELF_TEST === '1' || process.env.GINKO_BENCH === '1') return false
  const state = wm.windows.get(windowId)
  if (state === undefined || state.host.isClosed) return false
  const disposition: CloseDisposition = decideWindowClose({
    behavior: currentCloseBehavior(ctx),
    quitting: ctx.core.quitting,
    trayAvailable: wm.trayAvailable,
    windowVisible: isWindowOsVisible(state.host.window),
    visibleWindowCount: visibleWindowCount(wm),
    hasBackgroundWork: hasSurvivingBackgroundWork(ctx.sessionHost.tabs.list()),
  })
  if (disposition === 'allow') return false
  if (disposition === 'hide') {
    hideWindowToTray(wm, ctx, windowId)
    return true
  }
  if (pendingQuitConfirm.has(windowId)) return true
  pendingQuitConfirm.add(windowId)
  void confirmBackgroundQuit(ctx).finally(() => pendingQuitConfirm.delete(windowId))
  return true
}

async function confirmBackgroundQuit(ctx: Context): Promise<void> {
  try {
    const result = await dialog.showMessageBox({
      type: 'question',
      buttons: ['取消', '退出应用'],
      defaultId: 0,
      cancelId: 0,
      title: '退出 Ginko',
      message: '仍有后台任务在运行',
      detail: '关闭窗口将结束后台任务。确定要退出应用吗？',
      noLink: true,
    })
    if (result.response === 1) app.quit()
  } catch (error) {
    ctx.core.logger?.write(
      logRecord({
        level: 'error',
        subsystem: 'window.runtime',
        event: 'window.quit-confirm-failed',
        msg: '退出确认框失败，已保持窗口',
        err: toErrorSummary(error),
      }),
    )
  }
}

export function hideWindowToTray(wm: WindowManagerService, ctx: Context, windowId: string): void {
  const state = wm.windows.get(windowId)
  if (state === undefined || state.host.isClosed) return
  state.hiddenByClose = true
  // macOS 全屏窗口直接 hide() 会残留黑屏空 Space：先退全屏再隐藏，过渡期间不得被 syncWindowRecord 清空 hiddenByClose（BR-WM2）。
  if (process.platform === 'darwin' && state.host.window.isFullScreen()) {
    state.pendingFullscreenHide = true
    state.host.window.once('leave-full-screen', () => {
      state.pendingFullscreenHide = false
      if (!state.host.isClosed && state.hiddenByClose) {
        state.host.window.hide()
        syncWindowRecord(wm, state)
        wm.broadcast(windowId)
      }
    })
    state.host.window.setFullScreen(false)
  } else {
    state.pendingFullscreenHide = false
    state.host.window.hide()
  }
  syncWindowRecord(wm, state)
  wm.broadcast(windowId)
  ctx.core.logger?.write(
    logRecord(
      { level: 'info', subsystem: 'window.runtime', event: 'window.hidden-to-tray', msg: '窗口已隐藏到托盘' },
      { windowId },
    ),
  )
}

export function showWindow(wm: WindowManagerService, ctx: Context, windowId: string): void {
  const state = wm.windows.get(windowId)
  if (state === undefined || state.host.isClosed) return
  if (state.host.window.isMinimized()) state.host.window.restore()
  state.pendingFullscreenHide = false
  state.hiddenByClose = false
  state.host.window.show()
  if (process.platform === 'darwin' && typeof app?.focus === 'function') app.focus({ steal: true })
  state.host.focus()
  syncWindowRecord(wm, state)
  wm.broadcast(windowId)
  ctx.core.logger?.write(
    logRecord(
      { level: 'info', subsystem: 'window.runtime', event: 'window.restored-from-tray', msg: '已从托盘恢复窗口' },
      { windowId },
    ),
  )
}

export function showAllWindows(wm: WindowManagerService, ctx: Context): void {
  for (const windowId of wm.windows.keys()) showWindow(wm, ctx, windowId)
}

export function showMostRecentWindow(wm: WindowManagerService, ctx: Context): void {
  const windowId = pickMostRecentWindowId(wm)
  if (windowId !== null) showWindow(wm, ctx, windowId)
}

export function handleWindowClosed(wm: WindowManagerService, ctx: Context, windowId: string): void {
  const state = wm.windows.get(windowId)
  if (!state) return
  for (const bag of [wm.snapshotTimers, wm.windowPersistTimers, wm.revealDeadlineTimers, wm.uiScaleTimers]) {
    const timer = bag.get(windowId)
    if (timer) clearTimeout(timer)
    bag.delete(windowId)
  }
  if (!ctx.core.quitting) {
    try {
      ctx.core.store.deleteWindowSession(windowId)
    } catch {
      // 清理失败不阻塞关窗
    }
  }
  try {
    state.host.detachShield()
    ctx.sessionHost.sessionRuntime.releaseWindowViews(wm.boundHost(state), state.sessionId)
    if (state.sessionId !== null) {
      ctx.sessionHost.sessionRuntime.silenceSession(state.sessionId)
      ctx.sessionHost.sessionRuntime.persistSession(state.sessionId)
    }
  } catch {
    // 关窗异常不阻塞
  }
  wm.windows.delete(windowId)
  for (const [id, binding] of [...wm.viewBindings]) {
    if (binding.windowId === windowId) wm.viewBindings.delete(id)
  }
  for (const [id, binding] of [...wm.pluginViewBindings]) {
    if (binding.windowId === windowId) wm.pluginViewBindings.delete(id)
  }
  wm.surfaces.closeWindow(windowId)
  wm.decisions.onWindowClosed(windowId)
  wm.notices.clear(windowId)
  ctx.emit('ginko:window/closed', windowId)
  wm.maybeQuitWhenIdle()
}

export function maybeQuitWhenIdle(wm: WindowManagerService, ctx: Context): void {
  if (
    !shouldQuitWhenIdle({
      quitting: ctx.core.quitting,
      selfTest: process.env.GINKO_SELF_TEST === '1',
      windowCount: wm.windows.size,
      closeBehavior: currentCloseBehavior(ctx),
      trayAvailable: wm.trayAvailable,
      isDarwin: process.platform === 'darwin',
      hasBackgroundWork: hasSurvivingBackgroundWork(ctx.sessionHost.tabs.list()),
    })
  ) {
    return
  }
  app.quit()
}

export function dropTransientSurfaces(wm: WindowManagerService, windowId: string): void {
  const dropped: string[] = []
  for (const surface of wm.surfaces.list(windowId)) {
    if (surface.restore !== 'drop') continue
    try {
      wm.surfaces.close(windowId, surface.surfaceId, 'overlay_crash')
      if (surface.decisionId !== undefined) dropped.push(surface.decisionId)
    } catch {
      // 不可取消的决定保留
    }
  }
  wm.decisions.onOverlayCrashed(windowId, dropped)
}

export function buildPluginHostHooks(wm: WindowManagerService, ctx: Context): Partial<WindowHostOptions> {
  return {
    ...(ctx.core.paths.pluginPreloadPath !== undefined ? { pluginPreloadPath: ctx.core.paths.pluginPreloadPath } : {}),
    preparePluginSession: (packageId) => {
      ensurePluginPartitionSession(packageId, (pkgId) =>
        resolvePluginUiRoot(pkgId, {
          userDataDir: ctx.core.paths.userDataDir,
          isPackaged: ctx.core.isPackaged !== false,
          ...(typeof ctx.core.paths.appPath === 'string' ? { appPath: ctx.core.paths.appPath } : {}),
        }),
      )
    },
    onPluginViewCreated: (windowId, packageId, webContents) => {
      wm.pluginViewBindings.set(webContents.id, { windowId, packageId })
      webContents.on('did-finish-load', () => {
        const state = wm.windows.get(windowId)
        if (state === undefined || state.host.isClosed || webContents.isDestroyed()) return
        const snapshot = ctx.projection.buildSnapshot(state)
        state.host.sendPluginState?.(packageId, buildPluginHostState(snapshot, packageId))
      })
    },
    onPluginViewDisposed: (_windowId, _packageId, webContentsId) => {
      wm.pluginViewBindings.delete(webContentsId)
    },
  }
}

export function contentModeOf(state: WindowState): WindowContentMode {
  if (state.viewMode.kind === 'browse') return { kind: 'browse' }
  if (state.viewMode.kind === 'workspace') return { kind: 'app', route: `pkg:${state.viewMode.packageId}` }
  if (state.viewMode.kind === 'settings') return { kind: 'app', route: `settings:${state.viewMode.section}` }
  if (state.viewMode.kind === 'data') return { kind: 'app', route: 'data' }
  return { kind: 'app', route: state.viewMode.kind }
}

export function defaultContentRect(state: WindowState): ViewportRect {
  const bounds = state.host.window.getContentBounds()
  const top = Math.round(WINDOW_TOP_ROW_HEIGHT * state.uiScale)
  return { x: 0, y: top, width: Math.max(0, bounds.width), height: Math.max(0, bounds.height - top) }
}

export function offsetNewWindowGeometry(wm: WindowManagerService): ReturnType<typeof offsetGeometry> | undefined {
  const focused = wm.focusedWindowId()
  const state = focused !== null ? wm.windows.get(focused) : undefined
  return state !== undefined ? offsetGeometry(state.host.getGeometry()) : undefined
}

export function requireWindow(wm: WindowManagerService, windowId: string): WindowState {
  const state = wm.windows.get(windowId)
  if (!state) throw new GinkoError('NOT_FOUND', `窗口不存在：${windowId}`)
  return state
}
