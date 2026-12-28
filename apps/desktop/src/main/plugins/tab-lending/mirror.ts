/**
 * 后台标签只读镜像与「在此处理」。
 */
import type { Context } from '@ginko/cordis'
import { GinkoError } from '@ginko/browser-core'
import type { MirrorFrame } from '@ginko/desktop-contracts'
import type { NativeImage } from 'electron'

function runtimeOfWindow(ctx: Context, windowId: string) {
  const state = ctx.windowManager.requireWindow(windowId)
  if (state.sessionId === null) {
    throw new GinkoError('INVALID_INPUT', '当前窗口没有活跃身份')
  }
  return ctx.sessionHost.sessionRuntime.ensure(state.sessionId)
}

function stopPreviousMirror(
  ctx: Context,
  mirrors: Map<string, string>,
  windowId: string,
  fallbackSessionId: string | null,
): boolean {
  const prevTabId = mirrors.get(windowId)
  if (prevTabId === undefined) return false
  mirrors.delete(windowId)
  const ownerSessionId = ctx.sessionHost.tabs.has(prevTabId)
    ? ctx.sessionHost.tabs.get(prevTabId).sessionId
    : fallbackSessionId
  if (ownerSessionId !== null) {
    const prevRuntime =
      ctx.sessionHost.sessionRuntime.get(ownerSessionId) ?? ctx.sessionHost.sessionRuntime.ensure(ownerSessionId)
    prevRuntime.stopMirror()
  }
  return true
}

export async function startMirror(
  ctx: Context,
  mirrors: Map<string, string>,
  windowId: string,
  tabId: string,
): Promise<{ ok: true }> {
  const state = ctx.windowManager.requireWindow(windowId)
  const runtime = runtimeOfWindow(ctx, windowId)
  stopPreviousMirror(ctx, mirrors, windowId, state.sessionId)
  runtime.startMirror(tabId)
  mirrors.set(windowId, tabId)
  ctx.windowManager.applyPlan(windowId)
  ctx.windowManager.broadcastAll()
  return { ok: true }
}

export async function stopMirror(ctx: Context, mirrors: Map<string, string>, windowId: string): Promise<{ ok: true }> {
  const state = ctx.windowManager.windows.get(windowId)
  if (!stopPreviousMirror(ctx, mirrors, windowId, state?.sessionId ?? null)) return { ok: true }
  if (state !== undefined) ctx.windowManager.applyPlan(windowId)
  ctx.windowManager.broadcastAll()
  return { ok: true }
}

const pendingMirrorFrames = new Map<
  string,
  {
    ctx: Context
    mirrors: Map<string, string>
    sessionId: string
    tabId: string
    image: NativeImage
  }
>()
const scheduledMirrorWindows = new Set<string>()

function flushMirrorWindow(windowId: string): void {
  scheduledMirrorWindows.delete(windowId)
  const item = pendingMirrorFrames.get(windowId)
  pendingMirrorFrames.delete(windowId)
  if (item === undefined) return
  const { ctx, mirrors, sessionId, tabId, image } = item
  if (ctx.windowManager.windowIdShowingSession(sessionId) !== windowId || mirrors.get(windowId) !== tabId) return
  const state = ctx.windowManager.windows.get(windowId)
  if (state === undefined || state.host.isClosed) return
  let chromeReady = false
  for (const binding of ctx.windowManager.viewBindings.values()) {
    if (binding.windowId === state.host.windowId && binding.viewKind === 'chrome' && binding.hello) {
      chromeReady = true
      break
    }
  }
  if (!chromeReady) return
  try {
    const original = image.getSize()
    if (original.width <= 0 || original.height <= 0) return
    const maxWidth = 960
    const scale = original.width > maxWidth ? maxWidth / original.width : 1
    let encoded = image
    if (scale < 1) {
      // 使用双线性快速降采样 `better` 替代多抽头卷积 `good`，避免 HiDPI 4MP 离屏帧阻塞主线程。
      encoded = image.resize({
        width: Math.max(1, Math.round(original.width * scale)),
        height: Math.max(1, Math.round(original.height * scale)),
        quality: 'better',
      })
    }
    const size = encoded.getSize()
    const jpeg = encoded.toJPEG(55)
    // 见 `docs/design/01-browser/tab-model.md` §5：取消 base64 字符串封装，经 Electron 结构化克隆二进制传递 Uint8Array。
    const bytes = new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength)
    const frame: MirrorFrame = {
      tabId,
      bytes,
      mimeType: 'image/jpeg',
      width: size.width,
      height: size.height,
      at: ctx.core.clock.now(),
    }
    state.host.sendOutbound('chrome', { t: 'latest', channel: 'mirror', frame }, state.host.generationOf('chrome'))
  } catch {
    // 窗口或图像在编码期释放时静默丢帧
  }
}

export function pushMirrorFrame(
  ctx: Context,
  mirrors: Map<string, string>,
  sessionId: string,
  tabId: string,
  image: NativeImage,
): void {
  const windowId = ctx.windowManager.windowIdShowingSession(sessionId)
  if (windowId === null || mirrors.get(windowId) !== tabId) return
  pendingMirrorFrames.set(windowId, { ctx, mirrors, sessionId, tabId, image })
  if (scheduledMirrorWindows.has(windowId)) return
  scheduledMirrorWindows.add(windowId)
  setImmediate(() => flushMirrorWindow(windowId))
}

export function onWindowClosed(ctx: Context, mirrors: Map<string, string>, windowId: string): void {
  if (!mirrors.has(windowId)) return
  const tabId = mirrors.get(windowId)
  mirrors.delete(windowId)
  if (tabId === undefined) return
  try {
    if (!ctx.sessionHost.tabs.has(tabId)) return
    const sessionId = ctx.sessionHost.tabs.get(tabId).sessionId
    ctx.sessionHost.sessionRuntime.get(sessionId)?.stopMirror()
  } catch {
    // 标签或运行态已销毁
  }
}

export function onMirroredTabChanged(ctx: Context, mirrors: Map<string, string>): void {
  for (const [windowId, mirroredTabId] of [...mirrors]) {
    const tab = ctx.sessionHost.tabs.has(mirroredTabId) ? ctx.sessionHost.tabs.get(mirroredTabId) : null
    const runtime = tab === null ? null : ctx.sessionHost.sessionRuntime.get(tab.sessionId)
    if (tab !== null && runtime?.mirroringTabId === mirroredTabId) continue
    mirrors.delete(windowId)
    ctx.windowManager.applyPlan(windowId)
  }
}

export async function handleNeedsHuman(ctx: Context, windowId: string, tabId: string): Promise<{ newTabId: string }> {
  const found = ctx.sessionHost.requireFoundTab(tabId)
  const showing = ctx.windowManager.windowIdShowingSession(found.sessionId) ?? (windowId === '' ? null : windowId)
  if (showing !== null && ctx.windowManager.windows.get(showing)?.sessionId !== found.sessionId) {
    await ctx.windowManager.switchSession(showing, found.sessionId)
  }
  const url = found.entry.url === '' ? 'about:blank' : found.entry.url
  const humanTab = found.runtime.openTab(found.sessionId, url)
  found.runtime.clearNeedsHuman(tabId)
  ctx.core.onAudit({ type: 'needs_human_handled', tabId, newTabId: humanTab.tabId })
  ctx.windowManager.broadcastAll()
  return { newTabId: humanTab.tabId }
}
