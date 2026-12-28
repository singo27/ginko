/**
 * 受控只读通道：`page_snapshot` / `page_read` / `page_screenshot` + 敏感矩形像素遮罩。
 *
 * 纪律（`I12` / `S1` / `I20`）：
 * - 三条只读能力全部走隔离世界探针或 `capturePage()`，绝不附加 CDP；
 * - 未借出的人的标签读取必须记只读审计并触发 3 秒「已被读取」轻提示。
 */
import { nativeImage, type NativeImage } from 'electron'
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { maskAndEncodePngBase64OffThread, maskBgraBitmapInPlace, type MaskRect } from '../../../adapters/image-codec'
import { safeOrigin } from '../../bedrock/api'
import { markReadIfPeeking, requireClientMayReadTab } from './page-nav-wait'

function sensitiveRectsMatch(before: readonly MaskRect[], after: readonly MaskRect[], tolerancePx = 1): boolean {
  if (before.length !== after.length) return false
  for (let i = 0; i < before.length; i += 1) {
    const a = before[i]!
    const b = after[i]!
    if (
      Math.abs(a.x - b.x) > tolerancePx ||
      Math.abs(a.y - b.y) > tolerancePx ||
      Math.abs(a.width - b.width) > tolerancePx ||
      Math.abs(a.height - b.height) > tolerancePx
    ) {
      return false
    }
  }
  return true
}

function mergeSensitiveRectsUnion(before: readonly MaskRect[], after: readonly MaskRect[]): MaskRect[] {
  const out: MaskRect[] = []
  for (let i = 0; i < before.length; i += 1) {
    const a = before[i]!
    const b = after[i]
    if (b === undefined) {
      out.push(a)
      continue
    }
    const minX = Math.min(a.x, b.x)
    const minY = Math.min(a.y, b.y)
    const maxX = Math.max(a.x + a.width, b.x + b.width)
    const maxY = Math.max(a.y + a.height, b.y + b.height)
    out.push({ x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) })
  }
  return out
}

function maskSensitiveRectsFallback(
  image: NativeImage,
  rects: readonly MaskRect[],
  zoomFactor = 1,
): NativeImage | null {
  try {
    const size = image.getSize()
    const scale = image.getScaleFactors()[0] ?? 1
    const safeZoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
    const rectScale = scale * safeZoom
    const pixelWidth = Math.round(size.width * scale)
    const pixelHeight = Math.round(size.height * scale)
    const bitmap = image.toBitmap({ scaleFactor: scale })
    if (!maskBgraBitmapInPlace(bitmap, pixelWidth, pixelHeight, rects, rectScale)) return null
    return nativeImage.createFromBitmap(bitmap, { width: pixelWidth, height: pixelHeight, scaleFactor: scale })
  } catch {
    return null
  }
}

async function encodeScreenshotBase64(
  image: NativeImage,
  rects: readonly MaskRect[],
  maskRequired: boolean,
  zoomFactor: number,
): Promise<string> {
  const size = image.getSize()
  const scale = image.getScaleFactors()[0] ?? 1
  const safeZoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
  const rectScale = scale * safeZoom
  const pixelWidth = Math.round(size.width * scale)
  const pixelHeight = Math.round(size.height * scale)
  const bitmap = image.toBitmap({ scaleFactor: scale })
  const validBitmap = pixelWidth > 0 && pixelHeight > 0 && bitmap.length === pixelWidth * pixelHeight * 4

  if (!validBitmap) {
    if (maskRequired && rects.length > 0) {
      throw new GinkoError('SCREENSHOT_UNAVAILABLE', '截图遮罩失败，拒绝返回未遮罩图像')
    }
    return image.toPNG().toString('base64')
  }

  try {
    return await maskAndEncodePngBase64OffThread({
      bitmap,
      width: pixelWidth,
      height: pixelHeight,
      rects: maskRequired ? rects : [],
      rectScale,
    })
  } catch {
    // worker 异常时安全降级到主线程，仍严格遵守 I20 fail-closed：遮罩失败绝不返回未遮罩图像。
    if (maskRequired && rects.length > 0) {
      const maskedImage = maskSensitiveRectsFallback(image, rects, zoomFactor)
      if (maskedImage === null) {
        throw new GinkoError('SCREENSHOT_UNAVAILABLE', '截图遮罩失败，拒绝返回未遮罩图像')
      }
      return maskedImage.toPNG().toString('base64')
    }
    return image.toPNG().toString('base64')
  }
}

export function bindPageRead(ctx: Context): void {
  const host = ctx.sessionHost
  ctx.capabilities.bind('page_snapshot', async (input, invocation) => {
    requireClientMayReadTab(ctx, invocation.clientId, input.tabId)
    const found = host.findTab(input.tabId)
    if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${input.tabId}`)
    host.noteAgentAction(input.tabId, '读取页面结构')
    await found.runtime.ensureTabHydratedReady?.(input.tabId)
    const snapshotOptions =
      input.mode !== undefined ||
      input.sinceSnapshotId !== undefined ||
      input.rootRef !== undefined ||
      input.maxDepth !== undefined
        ? {
            ...(input.mode !== undefined ? { mode: input.mode } : {}),
            ...(input.sinceSnapshotId !== undefined ? { sinceSnapshotId: input.sinceSnapshotId } : {}),
            ...(input.rootRef !== undefined ? { rootRef: input.rootRef } : {}),
            ...(input.maxDepth !== undefined ? { maxDepth: input.maxDepth } : {}),
          }
        : undefined
    const snapshot = await host.tabGuard.probe.snapshot(found.runtime.webContentsFor(input.tabId), snapshotOptions)
    markReadIfPeeking(ctx, input.tabId, invocation.clientId, found.windowId, 'page_snapshot_read', {
      origin: snapshot.origin,
      sessionId: found.sessionId,
    })
    return {
      untrusted: true as const,
      origin: snapshot.origin,
      url: snapshot.url,
      docGen: snapshot.docGen,
      title: snapshot.title,
      ...(snapshot.snapshotId !== undefined ? { snapshotId: snapshot.snapshotId } : {}),
      nodes: snapshot.nodes,
      ...(snapshot.frames !== undefined ? { frames: snapshot.frames } : {}),
      truncated: snapshot.truncated,
      ...(snapshot.truncatedChildren !== undefined ? { truncatedChildren: snapshot.truncatedChildren } : {}),
      omitted: snapshot.omitted,
      ...(snapshot.diff !== undefined ? { diff: snapshot.diff } : {}),
      ...(snapshot.diffFallbackReason !== undefined ? { diffFallbackReason: snapshot.diffFallbackReason } : {}),
    }
  })

  ctx.capabilities.bind('page_read', async (input, invocation) => {
    requireClientMayReadTab(ctx, invocation.clientId, input.tabId)
    const found = host.findTab(input.tabId)
    if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${input.tabId}`)
    host.noteAgentAction(input.tabId, '读取页面正文')
    await found.runtime.ensureTabHydratedReady?.(input.tabId)
    const webContents = found.runtime.webContentsFor(input.tabId)
    const result = await host.tabGuard.probe.read(webContents, {
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
    })
    markReadIfPeeking(ctx, input.tabId, invocation.clientId, found.windowId, 'page_read', {
      origin: result.origin,
      sessionId: found.sessionId,
    })
    return {
      untrusted: true as const,
      origin: result.origin,
      url: result.url,
      title: result.title,
      mode: result.mode,
      content: result.content,
      ...(result.headings !== undefined ? { headings: result.headings } : {}),
      ...(result.frames !== undefined ? { frames: result.frames } : {}),
      truncated: result.truncated,
      omittedChars: result.omittedChars,
    }
  })

  ctx.capabilities.bind('page_screenshot', async (input, invocation) => {
    if (invocation.clientId !== 'human' && input.maskSensitive === false) {
      throw new GinkoError('GRANT_DENIED', '外部客户端截图强制开启敏感元素遮罩（I20 / S1）', {
        tabId: input.tabId,
      })
    }
    const maskSensitive = invocation.clientId !== 'human' ? true : input.maskSensitive !== false
    requireClientMayReadTab(ctx, invocation.clientId, input.tabId)
    const found = host.findTab(input.tabId)
    if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${input.tabId}`)
    if (found.runtime.isTabHydrated?.(input.tabId) === false) {
      throw new GinkoError('SCREENSHOT_UNAVAILABLE', '标签处于后台未水合或已休眠回收态，无法截图')
    }
    host.noteAgentAction(input.tabId, '截取页面图像')
    const wokeFromIdle = found.runtime.ensureTabPainting?.(input.tabId) === true
    const webContents = found.runtime.webContentsFor(input.tabId)
    if (wokeFromIdle) {
      await new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          webContents.removeListener('paint', done)
          resolve()
        }
        const timer = setTimeout(done, 60)
        timer.unref?.()
        webContents.once('paint', done)
      })
    }
    let sensitiveRects: Array<{ x: number; y: number; width: number; height: number }> = []
    let image: NativeImage | null = null
    let zoomFactor = 1
    const maxCaptureAttempts = maskSensitive ? 2 : 1
    for (let attempt = 1; attempt <= maxCaptureAttempts; attempt += 1) {
      const urlBefore = webContents.getURL()
      zoomFactor = typeof webContents.getZoomFactor === 'function' ? webContents.getZoomFactor() : 1
      if (maskSensitive) {
        try {
          const sensitive = await host.tabGuard.probe.sensitiveRects(webContents)
          sensitiveRects = sensitive.rects
        } catch (error) {
          if (error instanceof GinkoError && error.code === 'SCREENSHOT_UNAVAILABLE') throw error
          throw new GinkoError('SCREENSHOT_UNAVAILABLE', '截图遮罩管线失败，拒绝返回未遮罩图像', {
            reason: 'mask_failed',
          })
        }
      }
      const captured = await capturePageWithSurfaceRetry(webContents)
      if (captured.isEmpty()) throw new GinkoError('SCREENSHOT_UNAVAILABLE', '截图为空白（标签未渲染 / 不可见）')
      if (maskSensitive && webContents.getURL() !== urlBefore) {
        throw new GinkoError('SCREENSHOT_UNAVAILABLE', '截图期间页面已跳转，拒绝返回可能未对齐遮罩的图像', {
          reason: 'navigation_during_capture',
        })
      }
      if (maskSensitive) {
        const zoomAfter = typeof webContents.getZoomFactor === 'function' ? webContents.getZoomFactor() : 1
        if (Math.abs(zoomAfter - zoomFactor) > 1e-4) {
          if (attempt < maxCaptureAttempts) continue
          throw new GinkoError('SCREENSHOT_UNAVAILABLE', '截图期间页面缩放倍率发生变化，拒绝返回可能未对齐遮罩的图像', {
            reason: 'zoom_changed_during_capture',
          })
        }
        let postRects: Array<{ x: number; y: number; width: number; height: number }>
        try {
          const post = await host.tabGuard.probe.sensitiveRects(webContents)
          postRects = post.rects
        } catch (error) {
          if (error instanceof GinkoError && error.code === 'SCREENSHOT_UNAVAILABLE') throw error
          throw new GinkoError('SCREENSHOT_UNAVAILABLE', '截图后二次敏感矩形校验失败，拒绝返回未对齐图像', {
            reason: 'mask_post_check_failed',
          })
        }
        if (!sensitiveRectsMatch(sensitiveRects, postRects)) {
          if (attempt < maxCaptureAttempts) continue
          throw new GinkoError('SCREENSHOT_UNAVAILABLE', '截图期间敏感元素位置发生移动，拒绝返回可能漏遮的图像', {
            reason: 'sensitive_rects_shifted',
          })
        }
        sensitiveRects = mergeSensitiveRectsUnion(sensitiveRects, postRects)
      }
      image = captured
      break
    }
    if (image === null) {
      throw new GinkoError('SCREENSHOT_UNAVAILABLE', '截图失败')
    }
    const maskedCount = maskSensitive ? sensitiveRects.length : 0
    const base64 = await encodeScreenshotBase64(image, sensitiveRects, maskSensitive, zoomFactor)
    const size = image.getSize()
    markReadIfPeeking(ctx, input.tabId, invocation.clientId, found.windowId, 'page_screenshot_read')
    return {
      untrusted: true as const,
      origin: safeOrigin(webContents.getURL()) ?? '',
      mimeType: 'image/png' as const,
      base64,
      width: size.width,
      height: size.height,
      masked: maskedCount > 0,
      maskedCount,
    }
  })

  ctx.capabilities.bind('page_console', async (input, invocation) => {
    requireClientMayReadTab(ctx, invocation.clientId, input.tabId)
    const found = host.findTab(input.tabId)
    if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${input.tabId}`)
    host.noteAgentAction(input.tabId, '读取控制台日志')
    if (found.runtime.isTabHydrated?.(input.tabId) === false) {
      const origin = safeOrigin(found.entry.url) ?? ''
      markReadIfPeeking(ctx, input.tabId, invocation.clientId, found.windowId, 'page_console_read', {
        origin,
        sessionId: found.sessionId,
      })
      return {
        untrusted: true as const,
        origin,
        entries: [],
        totalBuffered: 0,
        truncated: false,
      }
    }
    const webContents = found.runtime.webContentsFor(input.tabId)
    const origin = safeOrigin(webContents.getURL()) ?? ''
    const result = host.tabGuard.listConsoleMessages(webContents.id, {
      ...(input.levels !== undefined ? { levels: input.levels } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.sinceTs !== undefined ? { sinceTs: input.sinceTs } : {}),
      expectedOrigin: origin,
    })
    markReadIfPeeking(ctx, input.tabId, invocation.clientId, found.windowId, 'page_console_read', {
      origin,
      sessionId: found.sessionId,
    })
    return {
      untrusted: true as const,
      origin,
      entries: result.entries,
      totalBuffered: result.totalBuffered,
      truncated: result.truncated,
    }
  })

  ctx.capabilities.bind('page_network', async (input, invocation) => {
    requireClientMayReadTab(ctx, invocation.clientId, input.tabId)
    const found = host.findTab(input.tabId)
    if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${input.tabId}`)
    host.noteAgentAction(input.tabId, '读取网络请求摘要')
    if (found.runtime.isTabHydrated?.(input.tabId) === false) {
      const origin = safeOrigin(found.entry.url) ?? ''
      markReadIfPeeking(ctx, input.tabId, invocation.clientId, found.windowId, 'page_network_read', {
        origin,
        sessionId: found.sessionId,
      })
      return {
        untrusted: true as const,
        origin,
        entries: [],
        totalBuffered: 0,
        truncated: false,
      }
    }
    const webContents = found.runtime.webContentsFor(input.tabId)
    host.tabGuard.trackSession((webContents as unknown as { session?: { webRequest?: object } }).session as never)
    const origin = safeOrigin(webContents.getURL()) ?? ''
    const result = host.tabGuard.networkTracker.listRecentRequests(webContents.id, {
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.sinceTs !== undefined ? { sinceTs: input.sinceTs } : {}),
      ...(input.slowThresholdMs !== undefined ? { slowThresholdMs: input.slowThresholdMs } : {}),
      expectedOrigin: origin,
    })
    markReadIfPeeking(ctx, input.tabId, invocation.clientId, found.windowId, 'page_network_read', {
      origin,
      sessionId: found.sessionId,
    })
    return {
      untrusted: true as const,
      origin,
      entries: result.entries,
      totalBuffered: result.totalBuffered,
      truncated: result.truncated,
    }
  })
}

async function capturePageWithSurfaceRetry(webContents: Electron.WebContents): Promise<Electron.NativeImage> {
  const maxAttempts = 4
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await webContents.capturePage()
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (attempt >= maxAttempts || !/display surface not available/i.test(msg)) throw error
      if (typeof webContents.invalidate === 'function') webContents.invalidate()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100)
        timer.unref?.()
      })
    }
  }
}
