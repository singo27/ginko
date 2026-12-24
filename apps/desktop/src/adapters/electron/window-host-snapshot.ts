/**
 * `WindowHost` 视口过渡位图快照捕获（80ms 预算 + 离线程 PNG 圆角遮罩编码 / JPEG 回退）。
 */
import type { WebContentsView } from 'electron'
import { maskAndEncodePngBase64OffThread } from '../image-codec'

/**
 * 捕获当前可见网页/插件视口位图（PNG/JPEG Data URL），用于侧栏展开/收起过渡桥接。
 * 超时、无可见页面或捕获为空时返回 `null`，由壳层自动回退实时缩放。
 */
export async function captureViewSnapshot(view: WebContentsView | null, timeoutMs = 80): Promise<string | null> {
  if (view === null || view.webContents.isDestroyed()) return null
  const contents = view.webContents
  const budget = Math.max(16, Math.min(250, Math.round(timeoutMs)))
  const deadline = Date.now() + budget
  let timer: NodeJS.Timeout | undefined
  let encodeTimer: NodeJS.Timeout | undefined
  try {
    const image = await Promise.race([
      contents.capturePage(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budget)
        timer.unref?.()
      }),
    ])
    if (image === null || image.isEmpty()) return null
    const size = image.getSize()
    const scale = image.getScaleFactors()[0] ?? 1
    const pixelWidth = Math.round(size.width * scale)
    const pixelHeight = Math.round(size.height * scale)
    const bitmap = image.toBitmap({ scaleFactor: scale })
    if (pixelWidth > 0 && pixelHeight > 0 && bitmap.length === pixelWidth * pixelHeight * 4) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return null
      const base64 = await Promise.race([
        maskAndEncodePngBase64OffThread({ bitmap, width: pixelWidth, height: pixelHeight }),
        new Promise<null>((resolve) => {
          encodeTimer = setTimeout(() => resolve(null), remaining)
          encodeTimer.unref?.()
        }),
      ])
      return base64 !== null && base64.length > 0 ? `data:image/png;base64,${base64}` : null
    }
    const jpeg = image.toJPEG(92)
    if (jpeg.length === 0) return null
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (encodeTimer !== undefined) clearTimeout(encodeTimer)
  }
}
