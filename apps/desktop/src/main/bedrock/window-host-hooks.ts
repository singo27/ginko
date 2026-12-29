/**
 * `WindowHost` 实例装配与首屏显窗超时兜底（从 `window-lifecycle-ops.ts` 拆出，零循环依赖）。
 */
import { app, clipboard } from 'electron'
import { BOOT_REVEAL_DEADLINE_DEV_MS, BOOT_REVEAL_DEADLINE_MS } from '@ginko/browser-core'
import { APP_DISPLAY_NAME } from '@ginko/desktop-contracts'
import type { Context } from './container'
import { WindowHost } from '../../adapters/electron/window-host'
import { logRecord } from '../diagnostics'
import { closeTopEscapableSurface, handleViewFocus, markWindowReady } from '../window-focus'
import { readSpellcheckPreference } from './tab-summary'
import {
  buildPluginHostHooks,
  dropTransientSurfaces,
  handleWindowClosed,
  handleWindowCloseRequest,
} from './window-close-ops'
import type { CreateWindowOptions, WindowManagerService } from './types-host'
import { schedulePersistWindowState } from './window-manager-broadcast'

export function createManagedWindowHost(
  wm: WindowManagerService,
  ctx: Context,
  options: CreateWindowOptions,
): WindowHost {
  const projection = typeof ctx.get === 'function' ? ctx.get('projection') : ctx.projection
  return new WindowHost({
    shellEntry: options.entry ?? ctx.core.paths.shellEntry,
    preloadPath: ctx.core.paths.preloadPath,
    title: ctx.core.isDev === true ? `${APP_DISPLAY_NAME} Dev` : APP_DISPLAY_NAME,
    ...(ctx.core.isDev === true ? { titlePrefix: '[DEV] ' } : {}),
    initialTheme: wm.effectiveTheme,
    spellcheck: readSpellcheckPreference(
      projection?.getPreferences?.() ?? ctx.core?.store?.getSetting?.('preferences'),
    ),
    ...(options.bounds !== undefined ? { initialBounds: options.bounds } : {}),
    ...(ctx.core.paths.shieldPreloadPath !== undefined ? { shieldPreloadPath: ctx.core.paths.shieldPreloadPath } : {}),
    ...buildPluginHostHooks(wm, ctx),
    onClosed: (windowId) => handleWindowClosed(wm, ctx, windowId),
    onCloseRequested: (windowId) => handleWindowCloseRequest(wm, ctx, windowId),
    onRendererGone: (windowId) => {
      for (const otherId of wm.windows.keys()) {
        if (otherId === windowId) continue
        wm.notices.raise(otherId, {
          severity: 'error',
          message: '窗口渲染进程异常退出；请重启应用（会话与标签状态已持久化）',
          dedupeKey: `renderer-gone:${windowId}`,
        })
      }
    },
    onRevealed: (windowId) => {
      const timer = wm.revealDeadlineTimers.get(windowId)
      if (timer !== undefined) clearTimeout(timer)
      wm.revealDeadlineTimers.delete(windowId)
      ctx.core.logger?.write(
        logRecord({ level: 'info', subsystem: 'app.boot', event: 'window.revealed', msg: '窗口已显窗' }, { windowId }),
      )
    },
    onPlaneCrashed: (windowId, plane) => {
      if (plane === 'overlay') dropTransientSurfaces(wm, windowId)
    },
    onGeometryChanged: (windowId) => {
      wm.applyPlan(windowId)
      schedulePersistWindowState(wm, ctx, windowId)
    },
    onWindowStateChanged: (windowId) => {
      wm.applyPlan(windowId)
      wm.broadcast(windowId)
      schedulePersistWindowState(wm, ctx, windowId)
    },
    onEscapeKey: (windowId, source) => {
      if (source === 'overlay') return false
      const hadFind = wm.surfaces.list(windowId).some((surface) => surface.content.key === 'find')
      const closed = closeTopEscapableSurface(wm, windowId)
      if (closed && hadFind && !wm.surfaces.list(windowId).some((surface) => surface.content.key === 'find')) {
        const sid = wm.windows.get(windowId)?.sessionId
        if (sid !== null && sid !== undefined) {
          ctx.sessionHost.sessionRuntime.get(sid)?.find('stop')
          wm.broadcast(windowId)
        }
      }
      return closed
    },
    onCopyShortcut: (windowId) => {
      const sid = wm.windows.get(windowId)?.sessionId
      if (sid === null || sid === undefined) return
      setTimeout(() => {
        void Promise.resolve(clipboard.readText())
          .then((raw) => {
            const text = raw.trim()
            if (/^https?:\/\//i.test(text)) {
              ctx.sessionHost.clipboard.registerCopiedUrl({ url: text, fromSessionId: sid })
            }
          })
          .catch(() => {
            // 剪贴板不可用时忽略
          })
      }, 40).unref?.()
    },
    onDevToolsShortcut: (windowId) => {
      ctx.core.runHuman('devtools_toggle', {}, windowId)
    },
    onDevToolsClosed: (windowId) => {
      const current = wm.windows.get(windowId)
      if (current === undefined || current.devTools.openTabId === null) return
      current.devTools.openTabId = null
      wm.broadcast(windowId)
    },
    onViewFocus: (windowId, source) => handleViewFocus(wm, windowId, source),
    onViewCreated: (windowId, viewKind, webContents, generation) => {
      wm.viewBindings.set(webContents.id, { windowId, viewKind, generation, hello: false })
    },
    onViewGeneration: (windowId, viewKind, generation) => {
      for (const [id, binding] of wm.viewBindings) {
        if (binding.windowId === windowId && binding.viewKind === viewKind) {
          wm.viewBindings.set(id, { ...binding, generation, hello: false })
        }
      }
      const current = wm.windows.get(windowId)
      if (current !== undefined) current.viewGeneration = (current.viewGeneration ?? 1) + 1
      markWindowReady(wm, windowId)
    },
  })
}

export function armWindowRevealDeadline(wm: WindowManagerService, ctx: Context, windowHost: WindowHost): void {
  const deadlineMs = app.isPackaged ? BOOT_REVEAL_DEADLINE_MS : BOOT_REVEAL_DEADLINE_DEV_MS
  const deadlineTimer = setTimeout(() => {
    wm.revealDeadlineTimers.delete(windowHost.windowId)
    if (windowHost.isClosed || windowHost.window.isVisible()) return
    windowHost.revealForced('deadline')
    ctx.core.logger?.write(
      logRecord(
        {
          level: 'warn',
          subsystem: 'app.boot',
          event: 'boot.degraded',
          msg: '首屏显窗超时，已强制显窗',
          data: { deadlineMs },
        },
        { windowId: windowHost.windowId },
      ),
    )
    ctx.core.onWarning('首屏显窗超时，已强制显窗', { windowId: windowHost.windowId, deadlineMs })
    wm.notices.raise(windowHost.windowId, {
      severity: 'warning',
      message: '首帧渲染较慢，窗口已先行显示；若内容仍未出现请稍候',
    })
    wm.broadcast(windowHost.windowId)
  }, deadlineMs)
  deadlineTimer.unref?.()
  wm.revealDeadlineTimers.set(windowHost.windowId, deadlineTimer)
}
