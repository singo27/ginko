/**
 * 后台标签只读镜像与「在此处理」。
 * 真实 Electron 图像通过 `image-codec` 工作线程离主线程完成降采样与 JPEG 编码（同窗口单槽最新帧合并）；
 * 精简单测桩（无 `toBitmap`）自动走轻量 `resize + toJPEG` 回退。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { MirrorFrame } from '@ginko/desktop-contracts'
import type { NativeImage } from 'electron'
import { encodeMirrorFrameOffThread } from '../../../adapters/image-codec'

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

export type MirrorFrameQueue = {
  push(ctx: Context, mirrors: Map<string, string>, sessionId: string, tabId: string, image: NativeImage): void
  dispose(): void
}

type PendingMirrorItem = {
  ctx: Context
  mirrors: Map<string, string>
  sessionId: string
  tabId: string
  image: NativeImage
}

function isChromeReady(ctx: Context, windowId: string): boolean {
  for (const binding of ctx.windowManager.viewBindings.values()) {
    if (binding.windowId === windowId && binding.viewKind === 'chrome' && binding.hello) {
      return true
    }
  }
  return false
}

export function createMirrorFrameQueue(): MirrorFrameQueue {
  const pendingMirrorFrames = new Map<string, PendingMirrorItem>()
  const scheduledMirrorWindows = new Set<string>()
  const encodingWindows = new Set<string>()
  let disposed = false

  const emitMirrorFrame = (
    item: PendingMirrorItem,
    windowId: string,
    payload: { bytes: Uint8Array; width: number; height: number; mimeType: 'image/jpeg' | 'image/png' },
  ): void => {
    if (disposed) return
    const { ctx, mirrors, sessionId, tabId } = item
    if (ctx.windowManager.windowIdShowingSession(sessionId) !== windowId || mirrors.get(windowId) !== tabId) return
    const state = ctx.windowManager.windows.get(windowId)
    if (state === undefined || state.host.isClosed) return
    if (!isChromeReady(ctx, state.host.windowId)) return
    const frame: MirrorFrame = {
      tabId,
      bytes: payload.bytes,
      mimeType: payload.mimeType,
      width: payload.width,
      height: payload.height,
      at: ctx.core.clock.now(),
    }
    state.host.sendOutbound('chrome', { t: 'latest', channel: 'mirror', frame }, state.host.generationOf('chrome'))
  }

  const scheduleNext = (windowId: string): void => {
    if (disposed || scheduledMirrorWindows.has(windowId) || encodingWindows.has(windowId)) return
    if (!pendingMirrorFrames.has(windowId)) return
    scheduledMirrorWindows.add(windowId)
    setImmediate(() => flushMirrorWindow(windowId))
  }

  const flushMirrorWindow = (windowId: string): void => {
    scheduledMirrorWindows.delete(windowId)
    if (disposed || encodingWindows.has(windowId)) return
    const item = pendingMirrorFrames.get(windowId)
    pendingMirrorFrames.delete(windowId)
    if (item === undefined) return
    const { ctx, mirrors, sessionId, tabId, image } = item
    if (ctx.windowManager.windowIdShowingSession(sessionId) !== windowId || mirrors.get(windowId) !== tabId) return
    const state = ctx.windowManager.windows.get(windowId)
    if (state === undefined || state.host.isClosed) return
    if (!isChromeReady(ctx, state.host.windowId)) return

    try {
      const original = image.getSize()
      if (original.width <= 0 || original.height <= 0) return
      const maxWidth = 960

      if (typeof (image as { toBitmap?: unknown }).toBitmap === 'function') {
        const scaleFactor =
          typeof (image as { getScaleFactors?: unknown }).getScaleFactors === 'function'
            ? (image.getScaleFactors()[0] ?? 1)
            : 1
        const pixelWidth = Math.round(original.width * scaleFactor)
        const pixelHeight = Math.round(original.height * scaleFactor)
        const bitmap = image.toBitmap({ scaleFactor })
        if (pixelWidth > 0 && pixelHeight > 0 && bitmap.byteLength === pixelWidth * pixelHeight * 4) {
          encodingWindows.add(windowId)
          void encodeMirrorFrameOffThread({
            bitmap,
            width: pixelWidth,
            height: pixelHeight,
            maxWidth,
            quality: 78,
          })
            .then((encoded) => {
              emitMirrorFrame(item, windowId, encoded)
            })
            .catch(() => {
              // 离线程失败静默丢帧，不阻塞主线程
            })
            .finally(() => {
              encodingWindows.delete(windowId)
              scheduleNext(windowId)
            })
          return
        }
      }

      const scale = original.width > maxWidth ? maxWidth / original.width : 1
      let encoded = image
      if (scale < 1) {
        encoded = image.resize({
          width: Math.max(1, Math.round(original.width * scale)),
          height: Math.max(1, Math.round(original.height * scale)),
          quality: 'better',
        })
      }
      const size = encoded.getSize()
      const jpeg = encoded.toJPEG(55)
      const bytes = new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength)
      emitMirrorFrame(item, windowId, {
        bytes,
        width: size.width,
        height: size.height,
        mimeType: 'image/jpeg',
      })
    } catch {
      // 窗口或图像在编码期释放时静默丢帧
    }
  }

  return {
    push(ctx, mirrors, sessionId, tabId, image) {
      if (disposed) return
      const windowId = ctx.windowManager.windowIdShowingSession(sessionId)
      if (windowId === null || mirrors.get(windowId) !== tabId) return
      pendingMirrorFrames.set(windowId, { ctx, mirrors, sessionId, tabId, image })
      scheduleNext(windowId)
    },
    dispose() {
      disposed = true
      pendingMirrorFrames.clear()
      scheduledMirrorWindows.clear()
      encodingWindows.clear()
    },
  }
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
