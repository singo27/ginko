/**
 * 书签栏原生文件夹菜单图标解析：
 * - URL 书签优先使用当前身份 `site_favicons` 缓存（规整为 16×16，高分屏附带 2x 表征）；
 * - 未命中缓存的 URL 回退为线性地球模板图；子文件夹使用线性文件夹模板图；
 * - macOS 下回退图标设为 `templateImage`，自动适配系统深/浅色原生菜单。
 */
import { nativeImage, type NativeImage } from 'electron'
import { deflateSync } from 'node:zlib'
import { sanitizeFaviconDataUrl, tryNormalizeOrigin } from '@ginko/browser-core'

const MENU_ICON_PX = 16
const MENU_ICON_2X_PX = 32
const MENU_ICON_CACHE_MAX = 200
const decodedMenuIconCache = new Map<string, NativeImage>()

function getCachedMenuIcon(key: string): NativeImage | undefined {
  const hit = decodedMenuIconCache.get(key)
  if (hit === undefined) return undefined
  decodedMenuIconCache.delete(key)
  decodedMenuIconCache.set(key, hit)
  return hit
}

function putCachedMenuIcon(key: string, image: NativeImage): void {
  if (decodedMenuIconCache.has(key)) decodedMenuIconCache.delete(key)
  decodedMenuIconCache.set(key, image)
  if (decodedMenuIconCache.size > MENU_ICON_CACHE_MAX) {
    const oldestKey = decodedMenuIconCache.keys().next().value
    if (oldestKey !== undefined) decodedMenuIconCache.delete(oldestKey)
  }
}

export type MenuNativeImageApi = Pick<typeof nativeImage, 'createFromBuffer' | 'createFromDataURL'> &
  Partial<Pick<typeof nativeImage, 'createEmpty'>>

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const lengthBuf = Buffer.alloc(4)
  lengthBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBytes, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lengthBuf, typeBytes, data, crcBuf])
}

/** 将 RGBA 像素缓冲区编码为标准 PNG（0 外部依赖，规避不同平台 BGRA/RGBA 字节序差异）。 */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value
}

/** 点到线段的最短距离（用于抗锯齿线性图标绘制）。 */
function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1
  const dy = y2 - y1
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) return Math.hypot(px - x1, py - y1)
  const t = clamp01(((px - x1) * dx + (py - y1) * dy) / lenSq)
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

function renderMonochromeIconPng(
  size: number,
  coverageAt: (u: number, v: number) => number,
  isTemplate: boolean,
): Buffer {
  const rgba = new Uint8Array(size * size * 4)
  // macOS 模板图用纯黑（系统按深浅色自动反色）；Windows / Linux 用中性灰，深浅色菜单皆清晰。
  const channel = isTemplate ? 0 : 122
  const samples = 2
  const invSamples = 1 / (samples * samples)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let sum = 0
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const u = ((x + (sx + 0.5) / samples) / size) * 24
          const v = ((y + (sy + 0.5) / samples) / size) * 24
          sum += coverageAt(u, v)
        }
      }
      const alpha = Math.round(clamp01(sum * invSamples) * 255)
      const offset = (y * size + x) * 4
      rgba[offset] = channel
      rgba[offset + 1] = channel
      rgba[offset + 2] = channel
      rgba[offset + 3] = alpha
    }
  }
  return encodeRgbaPng(size, size, rgba)
}

function strokeCoverage(distance: number, halfWidth: number): number {
  return clamp01(halfWidth + 0.55 - distance)
}

/** 24×24 坐标系下的线性文件夹轮廓（与壳层 SVG 文件夹同构）。 */
function folderCoverage(u: number, v: number): number {
  const half = 0.95
  const segments: ReadonlyArray<readonly [number, number, number, number]> = [
    [3, 5.5, 9, 5.5],
    [9, 5.5, 11, 8],
    [11, 8, 21, 8],
    [21, 8, 21, 18.5],
    [21, 18.5, 3, 18.5],
    [3, 18.5, 3, 5.5],
  ]
  let minD = Number.POSITIVE_INFINITY
  for (const [x1, y1, x2, y2] of segments) {
    const d = distToSegment(u, v, x1, y1, x2, y2)
    if (d < minD) minD = d
  }
  return strokeCoverage(minD, half)
}

/** 24×24 坐标系下的线性地球轮廓（与 `SiteFavicon.vue` fallback 同构）。 */
function globeCoverage(u: number, v: number): number {
  const half = 0.85
  const dx = u - 12
  const dy = v - 12
  const r = Math.hypot(dx, dy)
  const outer = Math.abs(r - 9)
  const inside = r <= 9.2
  const equator = inside ? Math.abs(dy) : Number.POSITIVE_INFINITY
  // 经线椭圆 (dx / 4.3)^2 + (dy / 9)^2 = 1 的近似距离
  const rx = 4.3
  const ry = 9
  const norm = Math.hypot(dx / rx, dy / ry)
  const meridian = norm === 0 ? rx : Math.abs(norm - 1) / Math.hypot(dx / (rx * rx), dy / (ry * ry))
  return strokeCoverage(Math.min(outer, equator, meridian), half)
}

function createTemplateMenuImage(
  coverageAt: (u: number, v: number) => number,
  imageApi: MenuNativeImageApi,
): NativeImage | undefined {
  const isMac = process.platform === 'darwin'
  const png1x = renderMonochromeIconPng(MENU_ICON_PX, coverageAt, isMac)
  const png2x = renderMonochromeIconPng(MENU_ICON_2X_PX, coverageAt, isMac)
  try {
    let icon: NativeImage
    if (typeof imageApi.createEmpty === 'function') {
      icon = imageApi.createEmpty()
      icon.addRepresentation({ scaleFactor: 1, width: MENU_ICON_PX, height: MENU_ICON_PX, buffer: png1x })
      icon.addRepresentation({ scaleFactor: 2, width: MENU_ICON_2X_PX, height: MENU_ICON_2X_PX, buffer: png2x })
    } else {
      icon = imageApi.createFromBuffer(png1x)
    }
    if (icon.isEmpty()) return undefined
    if (isMac && typeof icon.setTemplateImage === 'function') icon.setTemplateImage(true)
    return icon
  } catch {
    return undefined
  }
}

let cachedFolderIcon: NativeImage | undefined
let cachedGlobeIcon: NativeImage | undefined

function defaultImageApi(): MenuNativeImageApi | null {
  if (typeof nativeImage?.createFromDataURL !== 'function' || typeof nativeImage?.createFromBuffer !== 'function') {
    return null
  }
  return nativeImage
}

function resizeKeepingAspect(
  image: NativeImage,
  size: { width: number; height: number },
  targetPx: number,
): NativeImage {
  return image.resize(
    size.width >= size.height ? { width: targetPx, quality: 'best' } : { height: targetPx, quality: 'best' },
  )
}

/** 将 `site_favicons` 中的光栅 data URL 转为 16×16 原生菜单图标（保留宽高比并附带 LRU 缓存）。 */
export function buildMenuIconFromDataUrl(
  dataUrl: string,
  imageApi: MenuNativeImageApi,
  useCache = false,
): NativeImage | undefined {
  const sanitized = sanitizeFaviconDataUrl(dataUrl)
  if (sanitized === null) return undefined
  if (useCache) {
    const cached = getCachedMenuIcon(sanitized)
    if (cached !== undefined) return cached
  }
  try {
    const raw = imageApi.createFromDataURL(sanitized)
    if (raw.isEmpty()) return undefined
    const size = raw.getSize()
    if (typeof imageApi.createEmpty === 'function' && Math.max(size.width, size.height) >= MENU_ICON_2X_PX - 8) {
      const scaled1x = resizeKeepingAspect(raw, size, MENU_ICON_PX)
      const scaled2x = resizeKeepingAspect(raw, size, MENU_ICON_2X_PX)
      const size1x = scaled1x.getSize()
      const size2x = scaled2x.getSize()
      const png1x = scaled1x.toPNG()
      const png2x = scaled2x.toPNG()
      if (png1x.length > 0 && png2x.length > 0) {
        const multi = imageApi.createEmpty()
        multi.addRepresentation({ scaleFactor: 1, width: size1x.width, height: size1x.height, buffer: png1x })
        multi.addRepresentation({ scaleFactor: 2, width: size2x.width, height: size2x.height, buffer: png2x })
        if (!multi.isEmpty()) {
          if (useCache) putCachedMenuIcon(sanitized, multi)
          return multi
        }
      }
    }
    const resized =
      Math.max(size.width, size.height) === MENU_ICON_PX ? raw : resizeKeepingAspect(raw, size, MENU_ICON_PX)
    if (resized.isEmpty()) return undefined
    if (useCache) putCachedMenuIcon(sanitized, resized)
    return resized
  } catch {
    return undefined
  }
}

export type BookmarkMenuIconResolver = {
  folderIcon(): NativeImage | undefined
  urlIcon(url: string | null): NativeImage | undefined
}

/** 为一次书签文件夹菜单弹出创建图标解析器（按 origin 缓存转换结果，避免重复解码）。 */
export function createBookmarkMenuIconResolver(
  favicons: Readonly<Record<string, string>>,
  injectedApi?: MenuNativeImageApi,
): BookmarkMenuIconResolver {
  const api = injectedApi ?? defaultImageApi()
  if (api === null) {
    return { folderIcon: () => undefined, urlIcon: () => undefined }
  }
  const useSharedCache = injectedApi === undefined
  let localFolder: NativeImage | undefined
  let localGlobe: NativeImage | undefined
  const byOrigin = new Map<string, NativeImage | null>()

  const getFolderIcon = (): NativeImage | undefined => {
    if (useSharedCache) {
      if (cachedFolderIcon !== undefined) return cachedFolderIcon
      const created = createTemplateMenuImage(folderCoverage, api)
      if (created !== undefined) cachedFolderIcon = created
      return created
    }
    if (localFolder !== undefined) return localFolder
    const created = createTemplateMenuImage(folderCoverage, api)
    if (created !== undefined) localFolder = created
    return created
  }

  const getGlobeIcon = (): NativeImage | undefined => {
    if (useSharedCache) {
      if (cachedGlobeIcon !== undefined) return cachedGlobeIcon
      const created = createTemplateMenuImage(globeCoverage, api)
      if (created !== undefined) cachedGlobeIcon = created
      return created
    }
    if (localGlobe !== undefined) return localGlobe
    const created = createTemplateMenuImage(globeCoverage, api)
    if (created !== undefined) localGlobe = created
    return created
  }

  return {
    folderIcon: getFolderIcon,
    urlIcon: (url) => {
      const origin = url === null ? null : tryNormalizeOrigin(url)
      if (origin === null) return getGlobeIcon()
      if (!byOrigin.has(origin)) {
        const dataUrl = favicons[origin]
        byOrigin.set(
          origin,
          dataUrl === undefined ? null : (buildMenuIconFromDataUrl(dataUrl, api, useSharedCache) ?? null),
        )
      }
      return byOrigin.get(origin) ?? getGlobeIcon()
    },
  }
}
