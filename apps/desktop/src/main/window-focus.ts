/** 窗口焦点栈、Esc 路由与 WindowRecord 同步（window-and-surface §8.1）。 */
import type {
  FocusOwner,
  SurfaceSpec,
  WindowContentMode,
  WindowLifecycle,
  WindowRecord,
} from '@ginko/desktop-contracts'
import type { ViewBinding, WindowState } from './bedrock/types'

export type WindowFocusHost = {
  windows: Map<string, WindowState>
  viewBindings: Map<number, ViewBinding>
  surfaces: { list(windowId: string): SurfaceSpec[]; close(windowId: string, surfaceId: string): SurfaceSpec | null }
  decisions: { get(id: string): { cancelable: boolean } | null }
  sessionRuntime?: { get(sessionId: string): { getActiveEntry(): { tabId: string } | null } | null }
  activeTabIdOf?: (windowId: string) => string | null
  contentModeOf(state: WindowState): WindowContentMode
  applyPlan(windowId: string): void
  releaseDecisionOnSurfaceClose(decisionId: string): void
}

export function createWindowRecord(
  windowId: string,
  bounds: { x: number; y: number; width: number; height: number },
): WindowRecord {
  return {
    windowId,
    kind: 'browser',
    sessionId: null,
    lifecycle: 'creating',
    generation: 1,
    bounds,
    content: { kind: 'browse' },
    focus: ['page'],
    surfaces: [],
    lastActiveTabId: null,
  }
}

export function baseFocusOf(focus: FocusOwner[]): 'page' | 'plugin' | 'shield' | 'chrome' {
  for (const owner of focus) {
    if (owner === 'page' || owner === 'plugin' || owner === 'shield' || owner === 'chrome') return owner
  }
  return 'page'
}

export function setBaseFocus(state: WindowState, owner: 'page' | 'plugin' | 'shield' | 'chrome'): void {
  const surfaces = state.record.focus.filter((item) => typeof item === 'object')
  state.record.focus = [owner, ...surfaces]
}

export function takesKeyboardFocus(surface: SurfaceSpec): boolean {
  // 密码候选下拉、右上角保存轻气泡与地址栏自动补全都属于伴随输入的被动浮层，不得抢夺输入键焦。
  if (
    surface.content.key === 'password-autofill' ||
    surface.content.key === 'password-save' ||
    surface.content.key === 'omnibox'
  ) {
    return false
  }
  return surface.modality === 'window' || surface.geometry.kind === 'floating'
}

function activeTabIdOf(host: WindowFocusHost, state: WindowState): string | null {
  if (host.activeTabIdOf !== undefined) return host.activeTabIdOf(state.host.windowId)
  if (state.sessionId === null) return null
  return host.sessionRuntime?.get(state.sessionId)?.getActiveEntry()?.tabId ?? null
}

export function isWindowReadyForReveal(host: WindowFocusHost, state: WindowState): boolean {
  if (state.host.isClosed) return false
  if (state.contentRect === null) return false
  for (const binding of host.viewBindings.values()) {
    if (binding.windowId === state.host.windowId && binding.viewKind === 'chrome' && binding.hello) return true
  }
  return false
}

function deriveLifecycle(host: WindowFocusHost, state: WindowState): WindowLifecycle {
  if (state.host.isClosed) return 'closed'
  if (state.host.window.isVisible()) return 'visible'
  if (state.hiddenByClose && isWindowReadyForReveal(host, state)) return 'hidden'
  if (isWindowReadyForReveal(host, state)) return 'ready'
  return 'creating'
}

export function markWindowReady(host: WindowFocusHost, windowId: string): void {
  const state = host.windows.get(windowId)
  if (state === undefined || state.host.isClosed) return
  if (!isWindowReadyForReveal(host, state)) return
  if (state.record.lifecycle !== 'ready' && state.record.lifecycle !== 'visible') {
    state.record.lifecycle = 'ready'
    state.host.noteLifecycle('ready')
  }
  state.host.maybeReveal()
  syncWindowRecord(host, state)
}

export function syncWindowRecord(host: WindowFocusHost, state: WindowState): void {
  const windowId = state.host.windowId
  const surfaces = host.surfaces.list(windowId)
  const bounds = state.host.window.getContentBounds()
  const liveIds = new Set(surfaces.map((surface) => surface.surfaceId))
  const autoIds = new Set(surfaces.filter(takesKeyboardFocus).map((surface) => surface.surfaceId))
  const kept = state.record.focus.filter((owner) => typeof owner !== 'object' || liveIds.has(owner.surface))
  const existing = new Set(
    kept.filter((owner): owner is { surface: string } => typeof owner === 'object').map((owner) => owner.surface),
  )
  const next = [...kept]
  for (const surface of surfaces) {
    if (!autoIds.has(surface.surfaceId) || existing.has(surface.surfaceId)) continue
    next.push({ surface: surface.surfaceId })
  }
  if (!next.some((owner) => owner === 'page' || owner === 'plugin' || owner === 'shield' || owner === 'chrome')) {
    next.unshift(baseFocusOf(state.record.focus))
  }
  if (state.host.window.isVisible() && state.pendingFullscreenHide !== true) state.hiddenByClose = false
  state.record.sessionId = state.sessionId
  state.record.lifecycle = deriveLifecycle(host, state)
  state.host.noteLifecycle(state.record.lifecycle)
  state.record.generation = state.viewGeneration ?? state.record.generation
  state.record.bounds = { x: 0, y: 0, width: bounds.width, height: bounds.height }
  state.record.content = host.contentModeOf(state)
  state.record.focus = next
  state.record.surfaces = surfaces.map((surface) => surface.surfaceId)
  state.record.lastActiveTabId = activeTabIdOf(host, state)
}

export function handleViewFocus(
  host: WindowFocusHost,
  windowId: string,
  source: 'chrome' | 'overlay' | 'page' | 'plugin' | 'shield',
): void {
  const state = host.windows.get(windowId)
  if (state === undefined) return
  if (source === 'chrome' || source === 'page' || source === 'plugin' || source === 'shield') {
    setBaseFocus(state, source)
    return
  }
  const list = host.surfaces.list(windowId)
  const top = list[list.length - 1]
  if (top === undefined || top.geometry.kind !== 'anchored') return
  const already = state.record.focus.some((owner) => typeof owner === 'object' && owner.surface === top.surfaceId)
  if (already) return
  state.record.focus = [...state.record.focus, { surface: top.surfaceId }]
  host.applyPlan(windowId)
}

export function closeTopEscapableSurface(host: WindowFocusHost, windowId: string): boolean {
  const surfaces = host.surfaces.list(windowId)
  const top = surfaces[surfaces.length - 1]
  if (top === undefined || top.dismissal.esc === false) return false
  if (top.decisionId !== undefined) {
    const decision = host.decisions.get(top.decisionId)
    if (decision !== null && decision.cancelable === false) return false
  }
  const removed = host.surfaces.close(windowId, top.surfaceId)
  if (removed?.decisionId !== undefined) host.releaseDecisionOnSurfaceClose(removed.decisionId)
  return removed !== null
}

export type GuestInput = Record<'type' | 'key', string> &
  Partial<Record<'alt' | 'control' | 'meta' | 'isComposing', boolean>>

export function isEscapableEscape(input: GuestInput): boolean {
  if (input.type !== 'keyDown' || input.key !== 'Escape') return false
  if (input.alt === true || input.control === true || input.meta === true) return false
  return input.isComposing !== true
}
