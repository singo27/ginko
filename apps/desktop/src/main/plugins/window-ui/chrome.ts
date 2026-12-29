/**
 * 窗口几何 / 视图模式 / 通知 / 新建关闭窗口。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { isValidPackageId, type WindowViewModeView } from '@ginko/desktop-contracts'
import { isSettingsSection, offsetGeometry } from '../../bedrock/api'
import { logRecord } from '../../diagnostics'
import { routeDesktopNotification, routeInboxUpgrade, routeNotice } from '../../notice-router'
import { markWindowReady, setBaseFocus } from '../../window-focus'

const VIEWPORT_BRIDGE_CAPTURE_TIMEOUT_MS = 80
const VIEWPORT_BRIDGE_MAX_HOLD_MS = 450

function clearViewportBridgeTimer(timers: Map<string, NodeJS.Timeout>, windowId: string): void {
  const timer = timers.get(windowId)
  if (timer !== undefined) {
    clearTimeout(timer)
    timers.delete(windowId)
  }
}

export async function setViewMode(
  ctx: Context,
  windowId: string,
  mode: WindowViewModeView,
  viewportBridgeTimers?: Map<string, NodeJS.Timeout>,
): Promise<{ ok: true }> {
  const windows = ctx.windowManager
  const state = windows.requireWindow(windowId)
  if (mode.kind === 'theatre') {
    throw new GinkoError('INVALID_INPUT', '沉浸模式（theatre）尚未实现')
  }
  if (mode.kind === 'workspace') {
    if (!isValidPackageId(mode.packageId)) {
      throw new GinkoError('INVALID_INPUT', `未知平台包：${mode.packageId}`)
    }
    if (!windows.isPackageStarted(mode.packageId)) {
      throw new GinkoError('INVALID_INPUT', `平台包未启动：${mode.packageId}`)
    }
    if (mode.panel !== undefined && (typeof mode.panel !== 'string' || mode.panel.length > 64)) {
      throw new GinkoError('INVALID_INPUT', `非法插件子路由：${String(mode.panel)}`)
    }
  }
  if (mode.kind === 'settings') {
    if (!isSettingsSection(mode.section)) {
      throw new GinkoError('INVALID_INPUT', `未知设置分栏：${String(mode.section)}`)
    }
    if (viewportBridgeTimers !== undefined) clearViewportBridgeTimer(viewportBridgeTimers, windowId)
    state.viewportBridging = false
    for (const surface of windows.surfaces.list(windowId)) {
      if (surface.band === 'float' || surface.band === 'inline') {
        windows.surfaces.close(windowId, surface.surfaceId)
      }
    }
    windows.surfaces.open?.(windowId, {
      band: 'modal',
      content: { key: 'settings', props: { section: mode.section } },
      dismissal: { esc: true, outside: 'close', closeButton: true },
    })
    windows.applyPlan(windowId)
    windows.broadcast(windowId)
    return { ok: true }
  }
  if (viewportBridgeTimers !== undefined) clearViewportBridgeTimer(viewportBridgeTimers, windowId)
  state.viewportBridging = false
  state.viewMode = mode
  if (mode.kind === 'workspace') {
    setBaseFocus(state, 'plugin')
  } else if (mode.kind !== 'browse') {
    setBaseFocus(state, 'chrome')
  } else {
    setBaseFocus(state, state.host?.shieldTab ? 'shield' : 'page')
  }
  for (const surface of windows.surfaces.list(windowId)) {
    if (
      (mode.kind !== 'browse' && (surface.band === 'float' || surface.band === 'inline')) ||
      surface.content.key === 'settings'
    ) {
      windows.surfaces.close(windowId, surface.surfaceId)
    }
  }
  windows.applyPlan(windowId)
  windows.broadcast(windowId)
  windows.schedulePersistWindowState?.(windowId)
  return { ok: true }
}

export function bindChrome(ctx: Context): void {
  const windows = ctx.windowManager
  const viewportBridgeTimers = new Map<string, NodeJS.Timeout>()
  ctx.effect(() => () => {
    for (const timer of viewportBridgeTimers.values()) clearTimeout(timer)
    viewportBridgeTimers.clear()
  })
  ctx.shellUi.handle('layout_reportViewport', async (input, invocation) => {
    const windowId = invocation.windowId
    const state = windows.windows.get(windowId)
    if (!state) return { ok: true }
    if (input.transition === 'capture') {
      const canBridge =
        state.contentRect !== null &&
        ((state.viewMode.kind === 'browse' && windows.mirroringTabId(windowId) === null) ||
          state.viewMode.kind === 'workspace')
      const snapshotDataUrl = canBridge
        ? await state.host.capturePageSnapshot(VIEWPORT_BRIDGE_CAPTURE_TIMEOUT_MS)
        : null
      return { ok: true, snapshotDataUrl }
    }
    if (input.transition === 'hold') {
      clearViewportBridgeTimer(viewportBridgeTimers, windowId)
      state.viewportBridging = true
      const timer = setTimeout(() => {
        viewportBridgeTimers.delete(windowId)
        const current = windows.windows.get(windowId)
        if (current === undefined || !current.viewportBridging) return
        current.viewportBridging = false
        windows.applyPlan(windowId)
      }, VIEWPORT_BRIDGE_MAX_HOLD_MS)
      timer.unref?.()
      viewportBridgeTimers.set(windowId, timer)
      windows.applyPlan(windowId)
      return { ok: true }
    }
    if (input.transition === 'commit') {
      clearViewportBridgeTimer(viewportBridgeTimers, windowId)
      state.viewportBridging = false
      if (input.rect.width <= 0 || input.rect.height <= 0) {
        windows.applyPlan(windowId)
        return { ok: true }
      }
    }
    // 消除 uiScale 切换竞态：缩放挂起期间必须携带最新 scaleEpoch，拒绝缺失、非有限或陈旧的 CSS 度量。
    if (
      state.pendingUiScale !== null &&
      (typeof input.scaleEpoch !== 'number' ||
        !Number.isFinite(input.scaleEpoch) ||
        input.scaleEpoch < (state.scaleEpoch ?? 0))
    ) {
      return { ok: true }
    }
    const rect = input.rect
    if (
      rect === null ||
      rect === undefined ||
      !Number.isFinite(rect.x) ||
      !Number.isFinite(rect.y) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height)
    ) {
      throw new GinkoError('INVALID_INPUT', '视口矩形包含非有限数值')
    }
    const firstFrame = state.contentRect === null
    const scale = state.pendingUiScale ?? state.uiScale
    state.contentRect = {
      x: Math.round(rect.x * scale),
      y: Math.round(rect.y * scale),
      width: Math.max(0, Math.round(rect.width * scale)),
      height: Math.max(0, Math.round(rect.height * scale)),
    }
    if (state.pendingUiScale !== null) {
      state.uiScale = state.pendingUiScale
      state.pendingUiScale = null
      const timer = windows.uiScaleTimers.get(windowId)
      if (timer !== undefined) clearTimeout(timer)
      windows.uiScaleTimers.delete(windowId)
    }
    windows.applyPlan(windowId)
    markWindowReady(windows, windowId)
    if (firstFrame) {
      ctx.core.logger?.write(
        logRecord(
          {
            level: 'info',
            subsystem: 'app.boot',
            event: 'first-frame',
            msg: '首帧布局度量',
            data: { width: state.contentRect.width, height: state.contentRect.height },
          },
          { windowId },
        ),
      )
    }
    return { ok: true }
  })
  ctx.shellUi.handle('layout_updateWindowControls', async (input, invocation) => {
    if (typeof input.color !== 'string' || typeof input.symbolColor !== 'string') {
      throw new GinkoError('INVALID_INPUT', 'updateWindowControls 参数不完整')
    }
    windows.windows.get(invocation.windowId)?.host.updateWindowControls(input)
    return { ok: true }
  })
  ctx.shellUi.handle('window_control', async (input, invocation) => {
    const action = input.action
    if (action !== 'minimize' && action !== 'toggleMaximize' && action !== 'close') {
      throw new GinkoError('INVALID_INPUT', `未知窗口控制动作：${String(action)}`)
    }
    const state = windows.windows.get(invocation.windowId)
    if (state === undefined) return { ok: true, maximized: false }
    const maximized = state.host.performWindowControl?.(action) ?? false
    if (action === 'toggleMaximize') windows.broadcast(invocation.windowId)
    return { ok: true, maximized }
  })
  ctx.capabilities.bind('ui_setViewMode', (input, invocation) =>
    setViewMode(ctx, invocation.windowId, input.mode, viewportBridgeTimers),
  )
  ctx.capabilities.bind('ui_setContent', (input, invocation) => {
    const content = input.content
    if (content.kind === 'browse')
      return setViewMode(ctx, invocation.windowId, { kind: 'browse' }, viewportBridgeTimers)
    const route = content.route
    if (route === 'settings' || route?.startsWith('settings:')) {
      const section = route === 'settings' ? 'pairing' : route.slice('settings:'.length)
      return setViewMode(
        ctx,
        invocation.windowId,
        {
          kind: 'settings',
          section: isSettingsSection(section) ? section : 'pairing',
        },
        viewportBridgeTimers,
      )
    }
    if (route === 'theatre') throw new GinkoError('INVALID_INPUT', '沉浸模式（theatre）尚未实现')
    if (typeof route === 'string' && route.startsWith('pkg:')) {
      return setViewMode(
        ctx,
        invocation.windowId,
        { kind: 'workspace', packageId: route.slice('pkg:'.length) },
        viewportBridgeTimers,
      )
    }
    throw new GinkoError('INVALID_INPUT', `未知应用路由：${String(route)}`)
  })
  ctx.capabilities.bind('decision_listPending', () => {
    const summaries = windows.decisions.listPendingSummaries()
    const decisions = []
    for (const summary of summaries) {
      if (summary.kind !== 'decision') continue
      const record = windows.decisions.get(summary.id)
      if (record === null || record.state !== 'pending' || record.presentation !== null) continue
      const view = windows.decisions.viewOf(summary.id)
      if (view !== null) decisions.push(view)
    }
    return { decisions }
  })
  ctx.capabilities.bind('notice_raise', async (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    const severity = input.severity
    const message = input.message
    if (severity !== 'info' && severity !== 'success' && severity !== 'warning' && severity !== 'error') {
      throw new GinkoError('INVALID_INPUT', '未知提示等级')
    }
    if (typeof message !== 'string' || message.trim() === '' || message.length > 500) {
      throw new GinkoError('INVALID_INPUT', '提示文案必须为 1–500 字符')
    }
    const targetWindowId = windows.routeNoticeWindow(invocation.windowId)
    const target = windows.windows.get(targetWindowId)
    const criticalPresent = windows.surfaces.list(targetWindowId).some((surface) => surface.band === 'critical')
    const route = routeNotice({
      windowFocused: target?.host.window.isFocused() === true,
      windowVisible: target?.host.window.isVisible() === true,
      requiresDecision: false,
      criticalPresent,
      persistent: input.ttlMs === 0,
    })
    if (route === 'os') {
      try {
        routeDesktopNotification()
      } catch {
        // os 投递面未实现：回退 notice 槽位
      }
    } else if (route === 'inbox') {
      try {
        routeInboxUpgrade()
      } catch {
        // 收件箱升级未实现：回退 notice 槽位
      }
    }
    const detail = typeof input.detail === 'string' ? input.detail.trim().slice(0, 500) : ''
    const notice = windows.notices.raise(targetWindowId, {
      severity,
      message,
      ...(detail !== '' ? { detail } : {}),
      ...(typeof input.ttlMs === 'number' ? { ttlMs: input.ttlMs } : {}),
      ...(typeof input.dedupeKey === 'string' ? { dedupeKey: input.dedupeKey } : {}),
      ...(input.untrusted === true ? { untrusted: true } : {}),
    })
    return { noticeId: notice.noticeId }
  })
  ctx.capabilities.bind('notice_dismiss', (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    windows.notices.dismiss(invocation.windowId, input.noticeId)
    return { ok: true }
  })
  ctx.capabilities.bind('notice_setExpanded', (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    windows.notices.setExpanded(invocation.windowId, input.noticeId, input.expanded)
    return { ok: true }
  })
  ctx.capabilities.bind('app_newWindow', async (input) => {
    ctx.sessionHost.sessions.get(input.sessionId)
    const existingWindowId = windows.windowIdShowingSession(input.sessionId)
    if (existingWindowId !== null) {
      const existingState = windows.windows.get(existingWindowId)
      if (existingState?.hiddenByClose === true) windows.showWindow(existingWindowId)
      else {
        existingState?.host.focus()
        windows.broadcast(existingWindowId)
      }
      return { windowId: existingWindowId }
    }
    const focusedWindowId = windows.focusedWindowId()
    const focusedState = focusedWindowId !== null ? windows.windows.get(focusedWindowId) : undefined
    const bounds = focusedState !== undefined ? offsetGeometry(focusedState.host.getGeometry()) : undefined
    const windowId = await windows.createWindow(input.sessionId, bounds !== undefined ? { bounds } : {})
    return { windowId }
  })
  ctx.capabilities.bind('app_closeWindow', async (_input, invocation) => {
    windows.windows.get(invocation.windowId)?.host.close()
    return { ok: true }
  })
}
