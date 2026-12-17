/**
 * 站点图标（Favicon）光栅尺寸拦截与 `nativeImage` 归一化（防解压缩炸弹 + 静态 PNG 规整）。
 */
import { nativeImage } from 'electron'
import {
  detectRasterImageMime,
  FAVICON_MAX_DATA_URL_CHARS,
  FAVICON_MAX_DIMENSION,
  FAVICON_TARGET_PX,
  isSafeRasterImageDimensions,
  sanitizeFaviconDataUrl,
  type AllowedFaviconMime,
} from '@ginko/browser-core'

export type FaviconRasterizer = (bytes: Uint8Array, detectedMime: AllowedFaviconMime) => string | null

function getNativeImage(): typeof nativeImage | null {
  try {
    return typeof nativeImage?.createFromBuffer === 'function' ? nativeImage : null
  } catch {
    return null
  }
}

/**
 * 将经过文件头尺寸校验的光栅图标归一化为 ≤ 32px 静态 PNG data URL。
 * 仅当 `nativeImage` 无法解码且格式为 ICO 时允许回退原始字节（其目录表已限制 ≤ 256×256）。
 */
export function defaultRasterizeFavicon(bytes: Uint8Array, detectedMime: AllowedFaviconMime): string | null {
  if (!isSafeRasterImageDimensions(bytes, detectedMime)) return null
  const api = getNativeImage()
  if (api !== null) {
    try {
      const img = api.createFromBuffer(Buffer.from(bytes))
      if (!img.isEmpty()) {
        const size = img.getSize()
        if (size.width < 1 || size.height < 1 || Math.max(size.width, size.height) > FAVICON_MAX_DIMENSION) {
          return null
        }
        const longest = Math.max(size.width, size.height)
        const scaled =
          longest > FAVICON_TARGET_PX
            ? img.resize(size.width >= size.height ? { width: FAVICON_TARGET_PX } : { height: FAVICON_TARGET_PX })
            : img
        const png = scaled.toPNG()
        if (png.length > 0) {
          const sanitized = sanitizeFaviconDataUrl(
            `data:image/png;base64,${png.toString('base64')}`,
            FAVICON_MAX_DATA_URL_CHARS,
          )
          if (sanitized !== null) return sanitized
        }
      }
    } catch {
      // 个别平台 nativeImage 无法直接解 .ico，下方仅对 ICO 放行原始光栅。
    }
  }
  if (detectedMime === 'image/x-icon' || detectedMime === 'image/vnd.microsoft.icon') {
    return sanitizeFaviconDataUrl(
      `data:${detectedMime};base64,${Buffer.from(bytes).toString('base64')}`,
      FAVICON_MAX_DATA_URL_CHARS,
    )
  }
  return null
}

/**
 * 校验并规整 `data:image/*;base64,...`（用于页面内联图标与 Chrome HTML ICON 导入）：
 * 先执行魔数与尺寸上限校验，再经 `nativeImage` 转为静态 PNG（无 `nativeImage` 的纯 Node 单测仅拒收动态 GIF）。
 */
export function rasterizeFaviconDataUrl(rawDataUrl: string, rasterize?: FaviconRasterizer): string | null {
  const sanitized = sanitizeFaviconDataUrl(rawDataUrl, FAVICON_MAX_DATA_URL_CHARS)
  if (sanitized === null) return null
  const comma = sanitized.indexOf(',')
  if (comma < 0) return null
  const bytes = Buffer.from(sanitized.slice(comma + 1), 'base64')
  const detectedMime = detectRasterImageMime(bytes)
  if (detectedMime === null || !isSafeRasterImageDimensions(bytes, detectedMime)) return null

  const hasNativeImage = getNativeImage() !== null
  if (rasterize !== undefined || hasNativeImage) {
    const out = (rasterize ?? defaultRasterizeFavicon)(bytes, detectedMime)
    return sanitizeFaviconDataUrl(out, FAVICON_MAX_DATA_URL_CHARS)
  }
  // 无 Electron 解码器的纯 Node 环境下拒收无法静态化的 GIF，其余格式已通过尺寸校验。
  return detectedMime === 'image/gif' ? null : sanitized
}
