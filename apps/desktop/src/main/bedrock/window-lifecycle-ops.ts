/**
 * 窗口生命周期：启动恢复、创建、激活身份、持久化与关窗。
 */
import { app, clipboard, screen } from 'electron'
import {
  BOOT_REVEAL_DEADLINE_DEV_MS,
  BOOT_REVEAL_DEADLINE_MS,
  pickIdentityColor,
  type Session,
} from '@ginko/browser-core'
import { APP_DISPLAY_NAME, clampRectToWorkAreas, normalizeUiScale, parseWindowGeometryJson } from '@ginko/contracts'
import type { Context } from '@ginko/cordis'
import { WindowHost } from '../../adapters/electron/window-host'
import { logRecord } from '../diagnostics'
import {
  buildPluginHostHooks,
  dropTransientSurfaces,
  handleWindowClosed,
  handleWindowCloseRequest,
} from './window-close-ops'

export {
  contentModeOf,
  defaultContentRect,
  dropTransientSurfaces,
  handleWindowClosed,
  maybeQuitWhenIdle,
  offsetNewWindowGeometry,
  requireWindow,
} from './window-close-ops'
import {
  closeTopEscapableSurface,
  createWindowRecord,
  handleViewFocus,
  isWindowReadyForReveal,
  markWindowReady,
} from '../window-focus'
import { MAX_RESTORED_WINDOWS, readStoredDevToolsPrefs } from './tab-summary'
import type { CreateWindowOptions, WindowManagerService, WindowState } from './types-host'
import { restoreSessionTabs } from './window-session-restore'
import {
  emitWindowFocused,
  persistAllWindowStates,
  persistWindowState,
  restoreWindowContent,
  schedulePersistWindowState,
} from './window-manager-broadcast'

export { persistAllWindowStates, persistWindowState, schedulePersistWindowState }

const activationGenerations = new WeakMap<WindowState, number>()
const pendingSessionOwners = new WeakMap<WindowManagerService, Map<string, string>>()

function pendingOwnersOf(wm: WindowManagerService): Map<string, string> {
  let map = pendingSessionOwners.get(wm)
  if (map === undefined) pendingSessionOwners.set(wm, (map = new Map()))
  return map
}

function findWindowClaimingSession(
  wm: WindowManagerService,
  sessionId: string,
  excludeWindowId?: string,
): { windowId: string; state: WindowState } | null {
  for (const [otherId, otherState] of wm.windows) {
    if (otherId !== excludeWindowId && !otherState.host.isClosed && otherState.sessionId === sessionId) {
      return { windowId: otherId, state: otherState }
    }
  }
  const pendingOwnerId = pendingOwnersOf(wm).get(sessionId)
  const pendingState =
    pendingOwnerId !== undefined && pendingOwnerId !== excludeWindowId ? wm.windows.get(pendingOwnerId) : undefined
  return pendingState !== undefined && !pendingState.host.isClosed
    ? { windowId: pendingOwnerId!, state: pendingState }
    : null
}

function focusOrShowExistingWindow(wm: WindowManagerService, windowId: string, state: WindowState): void {
  if (state.hiddenByClose) wm.showWindow(windowId)
  else {
    state.host.focus()
    wm.broadcast(windowId)
  }
}

export function pickInitialSessionId(ctx: Context): string {
  const sessions = ctx.core.store.listSessions()
  const mostRecent = [...sessions].sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0]
  if (mostRecent) return mostRecent.id
  return '__pending-default-session__'
}

export async function ensureDefaultSession(ctx: Context): Promise<Session> {
  return ctx.sessionHost.createSessionInternal({
    name: '默认',
    color: pickIdentityColor(ctx.core.store.listSessions().map((session) => session.color)),
  })
}

export async function startWindows(wm: WindowManagerService, ctx: Context): Promise<void> {
  const persisted = ctx.core.store.listWindowSessions()
  const sessionsById = new Map(ctx.core.store.listSessions().map((session) => [session.id, session]))
  for (const record of persisted) ctx.core.store.deleteWindowSession(record.windowId)
  let restored = 0
  for (const record of persisted) {
    if (restored >= MAX_RESTORED_WINDOWS) break
    if (!sessionsById.has(record.sessionId)) continue
    const parsed = parseWindowGeometryJson(record.geometryJson)
    const bounds =
      parsed === null
        ? null
        : clampRectToWorkAreas(
            parsed,
            [
              screen.getPrimaryDisplay(),
              ...screen.getAllDisplays().filter((display) => display.id !== screen.getPrimaryDisplay().id),
            ].map((display) => display.workArea),
          )
    try {
      const windowId = await wm.createWindow(record.sessionId, bounds !== null ? { bounds } : {})
      const created = wm.windows.get(windowId)
      if (created !== undefined) {
        if (parsed?.fullScreen === true) created.host.window.setFullScreen(true)
        else if (parsed?.maximized === true) created.host.window.maximize()
        restoreWindowContent(wm, ctx, created, record.contentJson)
        if (created.viewMode.kind !== 'browse') wm.broadcast(windowId)
      }
      restored += 1
    } catch (error) {
      ctx.core.onWarning('窗口恢复失败，退回新窗口', {
        windowId: record.windowId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (restored === 0) await wm.createWindow(pickInitialSessionId(ctx))
  else wm.persistAllWindowStates()
}

export async function createWindow(
  wm: WindowManagerService,
  ctx: Context,
  sessionId?: string,
  options: CreateWindowOptions = {},
): Promise<string> {
  let resolvedSessionId = sessionId
  if (resolvedSessionId === undefined || resolvedSessionId === '__pending-default-session__') {
    const sorted = ctx.core.store.listSessions().sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    const unshown = sorted.find((candidate) => findWindowClaimingSession(wm, candidate.id) === null)
    const existing = unshown ?? sorted[0]
    resolvedSessionId = existing?.id ?? (await ensureDefaultSession(ctx)).id
  }
  // BR-WM1：1-to-1 窗口-会话独占；若目标会话已由另一窗口持有或正在激活，直接聚焦该窗口而非双绑。
  const existingOwner = findWindowClaimingSession(wm, resolvedSessionId)
  if (existingOwner !== null) {
    focusOrShowExistingWindow(wm, existingOwner.windowId, existingOwner.state)
    return existingOwner.windowId
  }
  const windowHost = new WindowHost({
    shellEntry: options.entry ?? ctx.core.paths.shellEntry,
    preloadPath: ctx.core.paths.preloadPath,
    title: ctx.core.isDev === true ? `${APP_DISPLAY_NAME} Dev` : APP_DISPLAY_NAME,
    ...(ctx.core.isDev === true ? { titlePrefix: '[DEV] ' } : {}),
    initialTheme: wm.effectiveTheme,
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
      ctx.core.runHuman('devtools.toggle', {}, windowId)
    },
    onDevToolsClosed: (windowId) => {
      const current = wm.windows.get(windowId)
      if (current === undefined || current.devTools.openTabId === null) return
      current.devTools.openTabId = null
      wm.broadcast(windowId)
    },
    onViewFocus: (windowId, source) => handleViewFocus(wm, windowId, source),
    onWindowFocus: (windowId) => emitWindowFocused(wm, ctx, windowId),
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
  const geometry = windowHost.getGeometry()
  const state: WindowState = {
    host: windowHost,
    sessionId: null,
    viewMode: { kind: 'browse' },
    contentRect: null,
    uiScale: normalizeUiScale(ctx.core.store.getSetting('ui.scale')),
    pendingUiScale: null,
    planGeneration: 1,
    viewGeneration: 1,
    record: createWindowRecord(windowHost.windowId, {
      x: geometry.x,
      y: geometry.y,
      width: geometry.width,
      height: geometry.height,
    }),
    revisions: { chrome: 0, overlay: 0, notice: 0 },
    hiddenByClose: false,
    viewportBridging: false,
    devTools: readStoredDevToolsPrefs(ctx.core.store.getSetting('devtools.prefs')),
  }
  windowHost.applyUiScale(state.uiScale)
  wm.windows.set(windowHost.windowId, state)
  ctx.core.logger?.write(
    logRecord(
      {
        level: 'info',
        subsystem: 'app.boot',
        event: 'window.created',
        msg: '窗口创建',
        data: { sessionId: resolvedSessionId },
      },
      { windowId: windowHost.windowId },
    ),
  )
  windowHost.setRevealGate(() => isWindowReadyForReveal(wm, state))
  await wm.activateSession(state, resolvedSessionId)
  wm.applyPlan(windowHost.windowId)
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
  windowHost.reveal()
  wm.broadcast(windowHost.windowId)
  persistWindowState(wm, ctx, windowHost.windowId)
  ctx.emit('ginko:window/created', windowHost.windowId)
  return windowHost.windowId
}

function isWindowClosed(state: WindowState): boolean {
  return state.host.isClosed === true
}

export async function activateSession(
  wm: WindowManagerService,
  ctx: Context,
  state: WindowState,
  sessionId: string,
): Promise<void> {
  if (isWindowClosed(state) || !wm.windows.has(state.host.windowId)) return
  const host = ctx.sessionHost
  const session = host.sessions.get(sessionId)
  const gen = (activationGenerations.get(state) ?? 0) + 1
  activationGenerations.set(state, gen)
  const pendingOwners = pendingOwnersOf(wm)
  for (const [claimedSession, ownerWinId] of [...pendingOwners.entries()]) {
    if (ownerWinId === state.host.windowId) pendingOwners.delete(claimedSession)
  }
  pendingOwners.set(sessionId, state.host.windowId)
  try {
    await host.ensurePartition(session)
  } finally {
    if (pendingOwners.get(sessionId) === state.host.windowId) pendingOwners.delete(sessionId)
  }
  // BR-WM1：等待分区挂载期间若窗口已关闭或被更新的切换覆盖，必须中止提交，绝不回写陈旧会话。
  if (activationGenerations.get(state) !== gen) return
  if (isWindowClosed(state) || !wm.windows.has(state.host.windowId)) return
  // 再次强制 1-to-1 独占：若并发路径下仍有其他窗口绑定该 sessionId，先解除其绑定。
  for (const [otherId, otherState] of wm.windows) {
    if (otherId !== state.host.windowId && otherState.sessionId === sessionId) {
      otherState.host.detachShield?.()
      host.sessionRuntime.releaseWindowViews(wm.boundHost(otherState), sessionId)
      host.sessionRuntime.silenceSession(sessionId)
      otherState.sessionId = null
      wm.broadcast(otherId)
    }
  }
  if (state.sessionId !== null && state.sessionId !== sessionId) {
    host.sessionRuntime.releaseWindowViews(wm.boundHost(state), state.sessionId)
    host.sessionRuntime.silenceSession(state.sessionId)
  }
  state.sessionId = sessionId
  host.sessions.touch(sessionId)
  const runtime = host.sessionRuntime.ensure(sessionId)
  const lastUrl = ctx.core.store.getSessionLastActiveTabUrl(sessionId)
  let candidates = runtime.listForSession(sessionId)
  let targetTabId: string | null = null
  if (candidates.length === 0) {
    const restored = restoreSessionTabs(wm, ctx, state, runtime, sessionId, lastUrl)
    candidates = restored.candidates
    targetTabId = restored.targetTabId
  }
  const target = candidates.find((candidate) => candidate.tabId === targetTabId) ?? candidates[candidates.length - 1]
  if (target) runtime.activateTab(target.tabId)
  host.sessionRuntime.acquireActiveView(sessionId, wm.boundHost(state))
  wm.broadcast(state.host.windowId)
  persistWindowState(wm, ctx, state.host.windowId)
  ctx.emit('ginko:window/session-switched', state.host.windowId, sessionId)
}

export async function switchSession(
  wm: WindowManagerService,
  ctx: Context,
  windowId: string,
  sessionId: string,
): Promise<{ ok: true }> {
  const state = wm.requireWindow(windowId)
  ctx.sessionHost.sessions.get(sessionId)
  const existingOwner = findWindowClaimingSession(wm, sessionId, windowId)
  if (existingOwner !== null) {
    focusOrShowExistingWindow(wm, existingOwner.windowId, existingOwner.state)
    return { ok: true }
  }
  if (state.sessionId === sessionId) return { ok: true }
  await wm.activateSession(state, sessionId)
  wm.broadcastAll()
  return { ok: true }
}
