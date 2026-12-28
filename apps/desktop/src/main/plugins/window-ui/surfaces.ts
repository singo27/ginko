/**
 * 浮层 / 指针 / 决定：几何按 uiScale 换算，点外关闭与 catcher 收回同 tick。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { PointDelta, Size, SurfaceRequest } from '@ginko/desktop-contracts'

function scaleSurfaceRequest(request: SurfaceRequest, scale: number): SurfaceRequest {
  const geometry = request.geometry
  if (geometry === undefined || scale === 1) return request
  if (geometry.kind === 'anchored') {
    return {
      ...request,
      geometry: {
        kind: 'anchored',
        anchor: {
          x: Math.round(geometry.anchor.x * scale),
          y: Math.round(geometry.anchor.y * scale),
          width: Math.round(geometry.anchor.width * scale),
          height: Math.round(geometry.anchor.height * scale),
        },
      },
    }
  }
  if (geometry.kind !== 'floating') return request
  return {
    ...request,
    geometry: {
      kind: 'floating',
      ...(geometry.dock !== undefined ? { dock: geometry.dock } : {}),
      ...(geometry.allowChromeOverlap === true ? { allowChromeOverlap: true } : {}),
      ...(geometry.size !== undefined
        ? { size: { width: Math.round(geometry.size.width * scale), height: Math.round(geometry.size.height * scale) } }
        : {}),
      ...(geometry.origin !== undefined
        ? { origin: { x: Math.round(geometry.origin.x * scale), y: Math.round(geometry.origin.y * scale) } }
        : {}),
    },
  }
}

export function bindSurfaces(ctx: Context): void {
  const windows = ctx.windowManager
  ctx.capabilities.bind('ui_openSurface', async (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    const request = input.surface
    if (request?.decisionId !== undefined) {
      throw new GinkoError('INVALID_INPUT', '需要人做决定的浮层只能由 main 发起')
    }
    if (request?.content?.key === 'http-auth') {
      throw new GinkoError('INVALID_INPUT', 'HTTP 认证浮层只能由 main 发起')
    }
    if (request?.content?.key === 'password-save' || request?.content?.key === 'password-autofill') {
      throw new GinkoError('INVALID_INPUT', '密码保存与自动填充浮层只能由 main 发起')
    }
    if (request === undefined || request.band === undefined || request.content?.key === undefined) {
      throw new GinkoError('INVALID_INPUT', '浮层请求缺少 band / content.key')
    }
    const scale = windows.windows.get(invocation.windowId)?.uiScale ?? 1
    const scaled = scaleSurfaceRequest(request, scale)
    if (scaled.band === 'float' && scaled.parentId === undefined) {
      windows.surfaces.closeDisjointFloats(invocation.windowId, scaled)
    }
    const surface = windows.surfaces.open(invocation.windowId, scaled)
    return { surfaceId: surface.surfaceId }
  })
  ctx.capabilities.bind('ui_closeSurface', async (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    const removed = windows.surfaces.close(invocation.windowId, input.surfaceId)
    if (removed?.decisionId !== undefined) windows.releaseDecisionOnSurfaceClose(removed.decisionId)
    return { ok: true }
  })
  ctx.shellUi.handle('ui_reportSurfaceMetrics', async (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const scale = state.uiScale
    const size: Size = input.intrinsicSize
    if (
      size === null ||
      size === undefined ||
      !Number.isFinite(size.width) ||
      !Number.isFinite(size.height) ||
      size.width < 0 ||
      size.height < 0
    ) {
      throw new GinkoError('INVALID_INPUT', '浮层尺寸必须为非负有限数值')
    }
    windows.surfaces.reportMetricsQuiet(invocation.windowId, input.surfaceId, {
      width: Math.round(size.width * scale),
      height: Math.round(size.height * scale),
    })
    windows.broadcastOverlaySurfaces(invocation.windowId)
    return { ok: true }
  })
  ctx.shellUi.handle('ui_moveSurface', async (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    const delta: PointDelta = input.delta
    if (delta === null || delta === undefined || !Number.isFinite(delta.x) || !Number.isFinite(delta.y)) {
      throw new GinkoError('INVALID_INPUT', '浮层拖拽位移必须为有限数值')
    }
    windows.surfaces.moveQuiet(invocation.windowId, input.surfaceId, delta)
    windows.broadcastOverlaySurfaces(invocation.windowId)
    return { ok: true }
  })
  ctx.shellUi.handle('ui_pointerDown', async (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    windows.closeOutsideSurfaces(invocation.windowId)
    if (input.region === 'catcher') {
      const shieldTab = windows.windows.get(invocation.windowId)?.host.shieldTab
      if (shieldTab !== null && shieldTab !== undefined) {
        ctx.sessionHost.handleShieldInput(invocation.windowId, 'pointerdown', Date.now())
      }
    }
    windows.applyPlan(invocation.windowId)
    windows.broadcast(invocation.windowId)
    return { ok: true }
  })
  ctx.shellUi.handle('omnibox_sync', async (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    if (
      input.origin === null ||
      input.origin === undefined ||
      input.size === null ||
      input.size === undefined ||
      !Number.isFinite(input.origin.x) ||
      !Number.isFinite(input.origin.y) ||
      !Number.isFinite(input.size.width) ||
      !Number.isFinite(input.size.height) ||
      input.size.width < 0 ||
      input.size.height < 0
    ) {
      throw new GinkoError('INVALID_INPUT', 'omnibox 几何参数包含非有限或非法数值')
    }
    const scale = state.uiScale
    const { surface, closedDisjoint } = windows.surfaces.upsertOmniboxQuiet(invocation.windowId, {
      origin: { x: Math.round(input.origin.x * scale), y: Math.round(input.origin.y * scale) },
      size: { width: Math.round(input.size.width * scale), height: Math.round(input.size.height * scale) },
      props: input.props,
    })
    if (closedDisjoint) {
      windows.broadcast(invocation.windowId)
    } else {
      windows.broadcastOverlaySurfaces(invocation.windowId)
    }
    return { ok: true, surfaceId: surface.surfaceId }
  })
  ctx.shellUi.handle('omnibox_close', async (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    const removed = windows.surfaces.closeOmniboxQuiet(invocation.windowId, input.surfaceId)
    if (removed !== null) {
      windows.broadcastOverlaySurfaces(invocation.windowId)
    }
    return { ok: true }
  })
  ctx.capabilities.bind('ui_resolveDecision', async (input, invocation) => {
    windows.requireWindow(invocation.windowId)
    const record = windows.decisions.get(input.decisionId)
    if (record === null) throw new GinkoError('NOT_FOUND', `决定不存在：${input.decisionId}`)
    if (record.presentation !== null && record.presentation.windowId !== invocation.windowId) {
      throw new GinkoError('INVALID_INPUT', '该决定正在另一窗口呈现')
    }
    windows.decisions.resolve(input.decisionId, input.actionId, input.reason)
    return { ok: true }
  })
}
