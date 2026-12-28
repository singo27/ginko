/**
 * 人的地址栏导航、缩放、跨身份粘贴决定与页内查找条。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { SURFACE_DEFAULT_FIND_SIZE, type DecisionResolution } from '@ginko/desktop-contracts'
import { originOf } from '../../bedrock/api'
import { setBaseFocus } from '../../window-focus'
import { requireActiveSessionId, windowRuntime } from './tab-commands'

async function applyPasteDecision(
  ctx: Context,
  windowId: string,
  url: string,
  fromSessionId: string,
  actionId: string | null,
): Promise<void> {
  if (actionId === null || actionId === 'cancel') return
  const windows = ctx.windowManager
  if (actionId === 'switch') {
    await windows.switchSession(windowId, fromSessionId)
    windowRuntime(ctx, windows.requireWindow(windowId)).navigateActive(url)
    windows.broadcast(windowId)
    return
  }
  if (actionId === 'new-window') {
    const existingWindowId = windows.windowIdShowingSession(fromSessionId)
    if (existingWindowId !== null) {
      windows.windows.get(existingWindowId)?.host.focus()
      ctx.core.runHuman('tab_open', { sessionId: fromSessionId, url, activate: true }, existingWindowId)
      windows.broadcast(existingWindowId)
      return
    }
    const targetWindowId = await windows.createWindow(fromSessionId)
    windowRuntime(ctx, windows.requireWindow(targetWindowId)).navigateActive(url)
    windows.broadcast(targetWindowId)
    return
  }
  if (actionId === 'current') {
    windowRuntime(ctx, windows.requireWindow(windowId)).navigateActive(url)
    windows.broadcast(windowId)
  }
}

export function bindHumanNavigation(ctx: Context): void {
  const windows = ctx.windowManager
  const host = ctx.sessionHost
  ctx.capabilities.bind('nav_go', async (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const raw = input.input.trim()
    if (raw === '') throw new GinkoError('INVALID_INPUT', '地址栏输入为空')
    const resolution = host.clipboard.resolvePaste(
      { url: raw, toSessionId: requireActiveSessionId(state) },
      ctx.core.clock.now(),
    )
    if (resolution.action === 'confirm') {
      const fromSessionId = resolution.fromSessionId
      const fromName = ctx.core.store.getSession(fromSessionId)?.name ?? '另一身份'
      const toName = ctx.core.store.getSession(requireActiveSessionId(state))?.name ?? '当前身份'
      const origin = originOf(raw)
      const decisionId = windows.openDecision(
        invocation.windowId,
        {
          band: 'modal',
          content: { key: 'decision' },
          decision: {
            kind: 'security',
            title: '跨身份粘贴',
            message: `该链接刚从「${fromName}」复制，当前窗口是「${toName}」。要在哪里打开？`,
            detail: '跨身份打开会把该链接带入另一个登录环境，请确认目标身份。',
            actions: [
              { id: 'new-window', label: '新窗口以原身份打开', tone: 'primary', isDefault: true },
              { id: 'switch', label: '本窗口切回原身份打开', tone: 'default' },
              { id: 'current', label: '在当前身份打开', tone: 'default' },
              { id: 'cancel', label: '取消', tone: 'default' },
            ],
          },
        },
        (resolved: DecisionResolution) =>
          applyPasteDecision(ctx, invocation.windowId, raw, fromSessionId, resolved.actionId),
        {
          capability: 'nav_go',
          tier: 'act',
          ...(origin !== null ? { paramsRedacted: { origin } } : {}),
        },
      )
      return { kind: 'confirm-paste' as const, fromSessionId, url: raw, decisionId }
    }
    const result = windowRuntime(ctx, state).navigateActive(raw)
    if (state.viewMode.kind === 'browse') {
      setBaseFocus(state, state.host?.shieldTab ? 'shield' : 'page')
    }
    windows.broadcast(invocation.windowId)
    return result.kind === 'url'
      ? { kind: 'navigated' as const, url: result.url }
      : { kind: 'search' as const, url: result.url }
  })
  ctx.capabilities.bind('nav_back', async (_input, invocation) => {
    windowRuntime(ctx, windows.requireWindow(invocation.windowId)).goBack()
    return { ok: true }
  })
  ctx.capabilities.bind('nav_forward', async (_input, invocation) => {
    windowRuntime(ctx, windows.requireWindow(invocation.windowId)).goForward()
    return { ok: true }
  })
  ctx.capabilities.bind('nav_reload', async (input, invocation) => {
    windowRuntime(ctx, windows.requireWindow(invocation.windowId)).reload(input.ignoreCache === true)
    return { ok: true }
  })
  ctx.capabilities.bind('nav_stop', async (_input, invocation) => {
    windowRuntime(ctx, windows.requireWindow(invocation.windowId)).stop()
    return { ok: true }
  })
  ctx.capabilities.bind('nav_home', async (_input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const sessionId = requireActiveSessionId(state)
    const runtime = windowRuntime(ctx, state)
    const entry = runtime.getActiveEntry()
    if (entry === null) throw new GinkoError('NOT_FOUND', '当前窗口没有激活标签')
    const homeUrl = ctx.projection.getPreferences().homeUrl
    const target = homeUrl !== '' ? homeUrl : (ctx.get('startPage')?.urlForSession(sessionId) ?? 'about:blank')
    runtime.navigateEntry(entry, target)
    windows.broadcast(invocation.windowId)
    return { url: target }
  })
  ctx.capabilities.bind('nav_zoom', async (input, invocation) => {
    const zoomFactor = windowRuntime(ctx, windows.requireWindow(invocation.windowId)).setZoom(input.action)
    windows.broadcast(invocation.windowId)
    return { zoomFactor }
  })
  ctx.capabilities.bind('find_start', async (input, invocation) => {
    const state = windows.requireWindow(invocation.windowId)
    const result = windowRuntime(ctx, state).find('start', input.query)
    // 关闭点外即关的锚定气泡，再挂载右上非模态悬浮查找（0056 零视口抖动；与同停靠区 inbox 共存）。
    windows.closeOutsideSurfaces(invocation.windowId)
    const scale = state.uiScale
    const hasFindSurface = windows.surfaces.list(invocation.windowId).some((item) => item.content.key === 'find')
    if (!hasFindSurface) {
      windows.surfaces.open(invocation.windowId, {
        band: 'float',
        geometry: {
          kind: 'floating',
          dock: 'top-right',
          size: {
            width: Math.round(SURFACE_DEFAULT_FIND_SIZE.width * scale),
            height: Math.round(SURFACE_DEFAULT_FIND_SIZE.height * scale),
          },
        },
        content: { key: 'find' },
        dismissal: { esc: true, outside: 'none', closeButton: true },
      })
    }
    windows.broadcast(invocation.windowId)
    return result
  })
  ctx.capabilities.bind('find_update', async (input, invocation) => {
    const result = windowRuntime(ctx, windows.requireWindow(invocation.windowId)).find('update', input.query)
    windows.broadcast(invocation.windowId)
    return result
  })
  ctx.capabilities.bind('find_next', async (input, invocation) => {
    const result = windowRuntime(ctx, windows.requireWindow(invocation.windowId)).find(input.forward ? 'next' : 'prev')
    windows.broadcast(invocation.windowId)
    return result
  })
  ctx.capabilities.bind('find_stop', async (_input, invocation) => {
    const result = windowRuntime(ctx, windows.requireWindow(invocation.windowId)).find('stop')
    for (const surface of windows.surfaces.list(invocation.windowId)) {
      if (surface.content.key === 'find') windows.surfaces.close(invocation.windowId, surface.surfaceId)
    }
    windows.broadcast(invocation.windowId)
    return result
  })
}
