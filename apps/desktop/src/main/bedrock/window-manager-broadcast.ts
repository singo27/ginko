/**
 * 窗口计划 / 握手 / 节流广播（从 `window-manager.ts` 拆出以守 400 行上限）。
 */
import type { Context } from '@ginko/cordis'
import {
  PACKAGE_ID_PATTERN,
  isValidPackageId,
  normalizeStartedPackageIds,
  parseWindowContentJson,
  type HelloPayload,
  type Outbound,
  type ViewKind,
  type ViewPlan,
} from '@ginko/desktop-contracts'
import { buildPluginHostState } from '../../adapters/electron/plugin-ipc'
import type { EventHub } from '../event/hub'
import { buildHandshakeOutbounds } from '../event/handshake'
import { logRecord } from '../diagnostics'
import { markWindowReady, setBaseFocus, syncWindowRecord } from '../window-focus'
import { planWindowViews } from '../window-runtime/plan'
import {
  SNAPSHOT_DEBOUNCE_MS,
  STARTED_PACKAGES_SETTING_KEY,
  WINDOW_PERSIST_DEBOUNCE_MS,
  isSettingsSection,
} from './tab-summary'
import type { WindowManagerService, WindowState } from './types-host'

/** 记录已向隐藏空态 overlay / 空态 notice 投递过的干净签名；签名未变且仍为空态时跳过冗余 IPC。 */
const lastIdleOverlaySignature = new WeakMap<WindowState, string>()
const lastIdleNoticeSignature = new WeakMap<WindowState, string>()
const lastPersistedWindowSignature = new WeakMap<WindowState, string>()

function readyViewsOf(
  wm: WindowManagerService,
  windowId: string,
): { chrome: boolean; overlay: boolean; notice: boolean } {
  let chrome = false
  let overlay = false
  let notice = false
  for (const binding of wm.viewBindings.values()) {
    if (binding.windowId !== windowId || !binding.hello) continue
    if (binding.viewKind === 'chrome') chrome = true
    else if (binding.viewKind === 'overlay') overlay = true
    else if (binding.viewKind === 'notice') notice = true
    if (chrome && overlay && notice) break
  }
  return { chrome, overlay, notice }
}

function hasHelloView(wm: WindowManagerService, windowId: string, viewKind: ViewKind): boolean {
  for (const binding of wm.viewBindings.values()) {
    if (binding.windowId === windowId && binding.viewKind === viewKind && binding.hello) return true
  }
  return false
}

export function buildProjection(ctx: Context, state: WindowState, viewKind: ViewKind) {
  if (viewKind === 'overlay') return ctx.projection.buildOverlayProjection(state)
  if (viewKind === 'notice') return ctx.projection.buildNoticeProjection(state)
  return ctx.projection.buildChromeProjection(state)
}

export function sendToView(wm: WindowManagerService, state: WindowState, viewKind: ViewKind, outbound: Outbound): void {
  const generation = state.host.generationOf(viewKind)
  if (!hasHelloView(wm, state.host.windowId, viewKind)) return
  state.host.sendOutbound(viewKind, outbound, generation)
}

/** 窗口获焦时投递 `window.focused` 域事件（经 EventHub 合并批处理后派发至该窗 chrome）。 */
export function emitWindowFocused(wm: WindowManagerService, ctx: Context, windowId: string): void {
  const state = wm.windows.get(windowId)
  if (state === undefined || state.host.isClosed) return
  ctx.core.events.enqueue({
    type: 'window.focused',
    stream: `window:${windowId}`,
    scope: { windowId, ...(state.sessionId !== null ? { sessionId: state.sessionId } : {}) },
    class: 'signal',
    coalesceKey: `window.focused:${windowId}`,
    payload: { windowId, sessionId: state.sessionId },
  })
}

/** 绑定 WindowManager 跨插件生命周期订阅（删会话/导航取代决定、事件平面向窗口派发与停机清理）。 */
export function wireWindowManagerEvents(wm: WindowManagerService, ctx: Context, events: EventHub): void {
  ctx.on('ginko:packages/changed', (startedIds) => pruneStoppedPluginViews(wm, startedIds))
  ctx.on('ginko:session/will-delete', (sessionId) => {
    wm.decisions.supersedeByScope({ sessionId }, 'session_deleted')
  })
  ctx.on('ginko:tab/did-navigate', (_sessionId, tabId, _url, _title, isTopLevel) => {
    if (isTopLevel) wm.decisions.supersedeByScope({ tabId }, 'tab_navigated')
  })
  const unsubscribe = events.subscribe('*', (envelope) => {
    if (envelope.type !== 'window.focused') return
    const windowId = envelope.scope.windowId
    if (windowId === undefined) return
    const state = wm.windows.get(windowId)
    if (state !== undefined && !state.host.isClosed) {
      sendToView(wm, state, 'chrome', { t: 'event', event: envelope })
    }
  })
  ctx.effect(() => () => {
    unsubscribe()
    events.dispose()
  })
}

export function handleHello(
  wm: WindowManagerService,
  ctx: Context,
  webContentsId: number,
  payload?: HelloPayload,
): void {
  if (ctx.core?.quitting === true) return
  const binding = wm.viewBindings.get(webContentsId)
  if (binding === undefined) return
  const state = wm.windows.get(binding.windowId)
  if (state === undefined) return
  if (state.host.generationOf(binding.viewKind) !== binding.generation) return
  // shell-renderers R4 / §2：preload 注入的 viewKind 为权威，hello 里的值只作一致性断言。
  if (payload !== undefined && payload.viewKind !== binding.viewKind) {
    ctx.core.logger?.write(
      logRecord({
        level: 'warn',
        subsystem: 'window.runtime',
        event: 'view.hello-viewkind-mismatch',
        msg: '渲染器 hello 的 viewKind 与绑定不一致，已拒绝握手',
        data: { expected: binding.viewKind, received: payload.viewKind },
      }),
    )
    return
  }
  binding.hello = true
  wm.viewBindings.set(webContentsId, binding)
  if (binding.viewKind === 'overlay') lastIdleOverlaySignature.delete(state)
  if (binding.viewKind === 'notice') lastIdleNoticeSignature.delete(state)
  const projection = buildProjection(ctx, state, binding.viewKind)
  const stream = `window:${binding.windowId}` as const
  const afterSeq = typeof payload?.afterSeq === 'number' ? payload.afterSeq : undefined
  for (const outbound of buildHandshakeOutbounds(ctx.core.events, projection, stream, afterSeq)) {
    sendToView(wm, state, binding.viewKind, outbound)
  }
  ctx.core.logger?.write(
    logRecord(
      {
        level: 'info',
        subsystem: 'window.runtime',
        event: 'view.hello',
        msg: '渲染器握手',
        data: { viewKind: binding.viewKind, generation: binding.generation },
      },
      { windowId: binding.windowId },
    ),
  )
  markWindowReady(wm, binding.windowId)
}

export function applyPlan(wm: WindowManagerService, windowId: string): ViewPlan | null {
  const state = wm.windows.get(windowId)
  if (state === undefined || state.host.isClosed) return null
  const bounds = state.host.window.getContentBounds()
  const contentRect = state.contentRect ?? wm.defaultContentRect(state)
  const surfaces = wm.surfaces.list(windowId)
  state.planGeneration += 1
  syncWindowRecord(wm, state)
  const activeTabId = wm.windowActiveTarget(windowId).tabId ?? null
  const dt = state.devTools
  const dockedDevTools =
    dt !== undefined && dt.openTabId !== null && dt.openTabId === activeTabId && dt.dock !== 'detach'
      ? { open: true, dock: dt.dock, sizePx: dt.sizePx }
      : undefined
  const contentMode = wm.contentModeOf(state)
  const rawPluginId =
    contentMode.kind === 'app' && typeof contentMode.route === 'string' && contentMode.route.startsWith('pkg:')
      ? contentMode.route.slice('pkg:'.length)
      : null
  state.host.setActivePlugin?.(rawPluginId !== null && PACKAGE_ID_PATTERN.test(rawPluginId) ? rawPluginId : null)
  const plan = planWindowViews({
    bounds: { x: 0, y: 0, width: bounds.width, height: bounds.height },
    contentRect,
    contentMode,
    layoutReady: state.contentRect !== null,
    uiScale: state.uiScale,
    lendingActive: state.host.shieldTab !== null,
    mirroring: wm.mirroringTabId(windowId) !== null,
    viewportBridging: state.viewportBridging,
    ...(dockedDevTools !== undefined ? { devtools: dockedDevTools } : {}),
    surfaces,
    noticeCount: wm.notices.count(windowId),
    expandedNoticeCount: wm.notices.expandedCount(windowId),
    focus: state.record.focus,
    generation: state.planGeneration,
  })
  wm.surfaces.applySolvedRects(windowId, plan.overlay.surfaceRects)
  state.host.applyViewPlan(plan)
  return plan
}

export function broadcast(wm: WindowManagerService, ctx: Context, windowId: string): void {
  if (ctx.core?.quitting === true) return
  // 同步广播已覆盖最新状态：清除待执行的 16ms 去抖定时器，消除重复整帧构建与 IPC。
  const pendingTimer = wm.snapshotTimers?.get(windowId)
  if (pendingTimer !== undefined) {
    clearTimeout(pendingTimer)
    wm.snapshotTimers?.delete(windowId)
  }
  const state = wm.windows.get(windowId)
  if (!state || state.host.isClosed) return
  const plan = wm.applyPlan(windowId)
  const { chrome: chromeReady, overlay: overlayReady, notice: noticeReady } = readyViewsOf(wm, windowId)
  const cachedPlugins = state.host.cachedPluginPackageIds?.() ?? []
  if (chromeReady || overlayReady || cachedPlugins.length > 0) {
    const snapshot = ctx.projection.buildSnapshot(state)
    if (chromeReady) {
      state.host.sendOutbound(
        'chrome',
        { t: 'projection', projection: ctx.projection.buildChromeProjection(state, snapshot) },
        state.host.generationOf('chrome'),
      )
    }
    if (overlayReady) {
      const overlayVisible = plan?.layers.find((layer) => layer.slot === 'overlay')?.visible ?? true
      const overlayEmpty =
        !overlayVisible && snapshot.window.surfaces.length === 0 && snapshot.window.decisions.length === 0
      const activeColor = snapshot.sessions.find((item) => item.id === state.sessionId)?.color ?? ''
      const idleSig = `${state.host.generationOf('overlay')}|${wm.effectiveTheme}|${state.sessionId ?? ''}|${activeColor}|${state.uiScale}`
      if (!overlayEmpty || lastIdleOverlaySignature.get(state) !== idleSig) {
        if (overlayEmpty) lastIdleOverlaySignature.set(state, idleSig)
        else lastIdleOverlaySignature.delete(state)
        state.host.sendOutbound(
          'overlay',
          { t: 'projection', projection: ctx.projection.buildOverlayProjection(state, { snapshot, plan }) },
          state.host.generationOf('overlay'),
        )
      }
    }
    for (const packageId of cachedPlugins) {
      state.host.sendPluginState?.(packageId, buildPluginHostState(snapshot, packageId))
    }
  }
  if (noticeReady) {
    const noticeCount = wm.notices.count(windowId)
    const idleNoticeSig = `${state.host.generationOf('notice')}|${wm.effectiveTheme}`
    if (noticeCount > 0 || lastIdleNoticeSignature.get(state) !== idleNoticeSig) {
      if (noticeCount === 0) lastIdleNoticeSignature.set(state, idleNoticeSig)
      else lastIdleNoticeSignature.delete(state)
      state.host.sendOutbound(
        'notice',
        { t: 'projection', projection: ctx.projection.buildNoticeProjection(state) },
        state.host.generationOf('notice'),
      )
    }
  }
}

export function broadcastNotice(wm: WindowManagerService, ctx: Context, windowId: string): void {
  if (ctx.core?.quitting === true) return
  const state = wm.windows.get(windowId)
  if (!state || state.host.isClosed) return
  wm.applyPlan(windowId)
  const noticeCount = wm.notices.count(windowId)
  const idleNoticeSig = `${state.host.generationOf('notice')}|${wm.effectiveTheme}`
  if (noticeCount === 0) lastIdleNoticeSignature.set(state, idleNoticeSig)
  else lastIdleNoticeSignature.delete(state)
  sendToView(wm, state, 'notice', { t: 'projection', projection: buildProjection(ctx, state, 'notice') })
}

export function scheduleBroadcast(wm: WindowManagerService, windowId: string): void {
  if (wm.snapshotTimers.has(windowId)) return
  const timer = setTimeout(() => {
    wm.snapshotTimers.delete(windowId)
    wm.broadcast(windowId)
  }, SNAPSHOT_DEBOUNCE_MS)
  timer.unref?.()
  wm.snapshotTimers.set(windowId, timer)
}

export function scheduleBroadcastAll(wm: WindowManagerService): void {
  for (const windowId of wm.windows.keys()) wm.scheduleBroadcast(windowId)
}

/**
 * 同步向所有窗口广播（同时合并清理已排队的去抖定时器）：
 * 保留同步语义供切身份 / 收回控制权 / 决定变更 / 自测断言等要求同 tick 生效的路径使用。
 */
export function broadcastAll(wm: WindowManagerService): void {
  for (const windowId of wm.windows.keys()) wm.broadcast(windowId)
}

/** 会话级增量更新（高频标签标题 / 加载 / URL 变化）统一走 16ms 去抖合并，避免同 tick 反复整帧广播。 */
export function broadcastSession(wm: WindowManagerService, sessionId: string): void {
  const windowId = wm.windowIdShowingSession(sessionId)
  if (windowId !== null) wm.scheduleBroadcast(windowId)
  else scheduleBroadcastAll(wm)
}

export function persistWindowState(wm: WindowManagerService, ctx: Context, windowId: string): void {
  const state = wm.windows.get(windowId)
  if (!state || state.sessionId === null) return
  try {
    const runtime = ctx.sessionHost.sessionRuntime.get(state.sessionId)
    const activeTabId = runtime?.getActiveEntry()?.tabId ?? null
    const geometryJson = JSON.stringify({
      ...state.host.getNormalGeometry(),
      maximized: state.host.window.isMaximized(),
      fullScreen: state.host.window.isFullScreen(),
    })
    const contentJson = JSON.stringify(state.viewMode)
    const sig = `${state.sessionId}\0${activeTabId ?? ''}\0${geometryJson}\0${contentJson}`
    if (lastPersistedWindowSignature.get(state) === sig) return
    ctx.core.store.upsertWindowSession({
      windowId,
      sessionId: state.sessionId,
      activeTabId,
      geometryJson,
      contentJson,
      updatedAt: ctx.core.clock.now(),
    })
    lastPersistedWindowSignature.set(state, sig)
  } catch (error) {
    ctx.core.onWarning('窗口恢复记录写入失败', {
      windowId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export function schedulePersistWindowState(wm: WindowManagerService, ctx: Context, windowId: string): void {
  if (ctx.core?.quitting === true) return
  const pending = wm.windowPersistTimers.get(windowId)
  if (pending) clearTimeout(pending)
  const timer = setTimeout(() => {
    wm.windowPersistTimers.delete(windowId)
    persistWindowState(wm, ctx, windowId)
  }, WINDOW_PERSIST_DEBOUNCE_MS)
  timer.unref?.()
  wm.windowPersistTimers.set(windowId, timer)
}

export function pruneStoppedPluginViews(wm: WindowManagerService, startedPackageIds: readonly string[]): void {
  const startedSet = new Set(startedPackageIds)
  for (const state of wm.windows.values()) {
    state.host.pruneStoppedPlugins?.(startedSet)
  }
  for (const [wcId, binding] of [...wm.pluginViewBindings.entries()]) {
    if (!startedSet.has(binding.packageId)) wm.pluginViewBindings.delete(wcId)
  }
}

export function persistAllWindowStates(wm: WindowManagerService, ctx: Context): void {
  for (const [windowId, state] of [...wm.windows.entries()]) {
    const timer = wm.windowPersistTimers.get(windowId)
    if (timer) clearTimeout(timer)
    wm.windowPersistTimers.delete(windowId)
    lastPersistedWindowSignature.delete(state)
    persistWindowState(wm, ctx, windowId)
  }
}

/** 重启恢复窗口内容模式 / 路由（不合法或未启动插件工作台回退普通浏览态）。 */
export function restoreWindowContent(
  wm: WindowManagerService,
  ctx: Context,
  state: WindowState,
  contentJson: string | null | undefined,
): void {
  const parsed = parseWindowContentJson(contentJson)
  if (parsed.kind === 'browse') return
  if (parsed.kind === 'settings') {
    if (!isSettingsSection(parsed.section)) return
    state.viewMode = parsed
    setBaseFocus(state, 'chrome')
    return
  }
  if (parsed.kind === 'workspace') {
    if (!isValidPackageId(parsed.packageId) || !wm.isPackageStarted(parsed.packageId)) return
    state.viewMode = parsed
    setBaseFocus(state, 'plugin')
    return
  }
  if (parsed.kind === 'data') {
    const started = normalizeStartedPackageIds(ctx.core.store.getSetting(STARTED_PACKAGES_SETTING_KEY))
    if (started.length === 0) return
    state.viewMode = parsed
    setBaseFocus(state, 'chrome')
    return
  }
  if (parsed.kind === 'app') {
    state.viewMode = parsed
    setBaseFocus(state, 'chrome')
  }
}
