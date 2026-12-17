/**
 * 站点图标（Favicon）安全校验、魔数识别与候选链接筛选（纯 TypeScript，零 Electron 依赖）。
 *
 * 纪律（security.md S2）：
 * - 外部页面图标属不可信输入，**严禁** `image/svg+xml` 与任意未校验 URL；
 * - 只放行魔数与声明一致的光栅图像（PNG / JPEG / WebP / GIF / ICO / BMP），并限制字节/字符长度。
 */
import { FAVICON_MAX_DATA_URL_CHARS, FAVICON_MAX_DIMENSION, MAX_PAGE_URL_CHARS } from './limits'
import { isAllowedNavigationUrl } from './url'

export type AllowedFaviconMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'
  | 'image/x-icon'
  | 'image/vnd.microsoft.icon'
  | 'image/bmp'

const DATA_IMAGE_PATTERN =
  /^data:(image\/(?:png|jpeg|webp|gif|x-icon|vnd\.microsoft\.icon|bmp));base64,([A-Za-z0-9+/=\s]+)$/i
const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

const RASTER_EXT_PATTERN = /\.(?:png|webp|ico|jpg|jpeg|gif|bmp)$/i
const SVG_EXT_PATTERN = /\.svgz?$/i
const MAX_CANDIDATES = 4
const MAX_RAW_FAVICON_URLS = 32
const MAX_ICO_DIRECTORY_ENTRIES = 64

/** 按文件头魔数识别光栅图像 MIME；SVG / HTML / 文本或未知格式一律返回 null。 */
export function detectRasterImageMime(bytes: Uint8Array): AllowedFaviconMime | null {
  if (bytes.length < 4) return null
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  // ICO (00 00 01 00) / CUR (00 00 02 00)
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && (bytes[2] === 0x01 || bytes[2] === 0x02) && bytes[3] === 0x00) {
    return 'image/x-icon'
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  // BMP: BM + 至少 26 字节头
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp'
  }
  return null
}

/** 从光栅图像二进制头解析像素宽高；无法识别或截断时返回 null。 */
export function parseRasterImageDimensions(
  bytes: Uint8Array,
  mime: AllowedFaviconMime,
): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let width = 0
  let height = 0

  if (mime === 'image/png') {
    if (bytes.length < 24 || bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
      return null
    }
    width = view.getUint32(16, false)
    height = view.getUint32(20, false)
  } else if (mime === 'image/gif') {
    if (bytes.length < 10) return null
    width = view.getUint16(6, true)
    height = view.getUint16(8, true)
  } else if (mime === 'image/bmp') {
    if (bytes.length < 26) return null
    const dibSize = view.getUint32(14, true)
    if (dibSize === 12) {
      width = view.getUint16(18, true)
      height = view.getUint16(20, true)
    } else if (dibSize >= 40) {
      width = view.getInt32(18, true)
      height = Math.abs(view.getInt32(22, true))
    } else {
      return null
    }
  } else if (mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon') {
    if (bytes.length < 22) return null
    const count = view.getUint16(4, true)
    if (count < 1 || count > MAX_ICO_DIRECTORY_ENTRIES) return null
    const available = Math.min(count, Math.floor((bytes.length - 6) / 16))
    if (available < 1) return null
    for (let index = 0; index < available; index += 1) {
      const offset = 6 + index * 16
      const entryW = bytes[offset] === 0 ? 256 : (bytes[offset] ?? 0)
      const entryH = bytes[offset + 1] === 0 ? 256 : (bytes[offset + 1] ?? 0)
      if (entryW > width) width = entryW
      if (entryH > height) height = entryH
    }
  } else if (mime === 'image/webp') {
    if (bytes.length < 25) return null
    const chunk = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0)
    if (chunk === 'VP8X') {
      if (bytes.length < 30) return null
      width = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16))
      height = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16))
    } else if (chunk === 'VP8L') {
      if (bytes[20] !== 0x2f) return null
      const bits = view.getUint32(21, true)
      width = (bits & 0x3fff) + 1
      height = ((bits >> 14) & 0x3fff) + 1
    } else if (chunk === 'VP8 ') {
      if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null
      width = view.getUint16(26, true) & 0x3fff
      height = view.getUint16(28, true) & 0x3fff
    } else {
      return null
    }
  } else if (mime === 'image/jpeg') {
    let pos = 2
    while (pos + 1 < bytes.length) {
      if (bytes[pos] !== 0xff) return null
      while (pos < bytes.length && bytes[pos] === 0xff) pos += 1
      if (pos >= bytes.length) return null
      const marker = bytes[pos] ?? 0
      pos += 1
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        if (marker === 0xd9 || marker === 0xda) break
        continue
      }
      if (pos + 1 >= bytes.length) return null
      const segLen = view.getUint16(pos, false)
      if (segLen < 2 || pos + segLen > bytes.length) return null
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof) {
        if (pos + 6 >= bytes.length) return null
        height = view.getUint16(pos + 3, false)
        width = view.getUint16(pos + 5, false)
        break
      }
      pos += segLen
    }
  }

  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return null
  return { width, height }
}

/** 校验光栅图像声明尺寸在安全范围内（防解压缩炸弹）。 */
export function isSafeRasterImageDimensions(
  bytes: Uint8Array,
  mime: AllowedFaviconMime,
  maxDimension = FAVICON_MAX_DIMENSION,
): boolean {
  const dims = parseRasterImageDimensions(bytes, mime)
  return dims !== null && dims.width <= maxDimension && dims.height <= maxDimension
}

function isMimeCompatible(declared: string, detected: AllowedFaviconMime): boolean {
  if (declared === detected) return true
  if (
    (declared === 'image/x-icon' || declared === 'image/vnd.microsoft.icon') &&
    (detected === 'image/x-icon' || detected === 'image/vnd.microsoft.icon')
  ) {
    return true
  }
  return false
}

/**
 * 清洗并校验 `data:image/*;base64,...`：
 * - 拒收 SVG、非 base64、超长字符串及魔数不符的数据；
 * - 返回规范化小写 MIME、去除空白字符的 `data:` URL。
 */
export function sanitizeFaviconDataUrl(
  raw: string | null | undefined,
  maxChars = FAVICON_MAX_DATA_URL_CHARS,
): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > maxChars * 2) return null
  const match = DATA_IMAGE_PATTERN.exec(trimmed)
  if (match === null) return null
  const declaredMime = (match[1] ?? '').toLowerCase()
  const cleanBase64 = (match[2] ?? '').replace(/\s+/g, '')
  if (cleanBase64 === '' || cleanBase64.length % 4 !== 0 || !STRICT_BASE64_PATTERN.test(cleanBase64)) return null
  const bytes = Buffer.from(cleanBase64, 'base64')
  if (bytes.length === 0) return null
  const detectedMime = detectRasterImageMime(bytes)
  if (detectedMime === null || !isMimeCompatible(declaredMime, detectedMime)) return null
  if (!isSafeRasterImageDimensions(bytes, detectedMime)) return null
  const canonical = `data:${detectedMime};base64,${bytes.toString('base64')}`
  return canonical.length <= maxChars ? canonical : null
}

function parseIpv4Bytes(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const value = Number(part)
    if (value < 0 || value > 255) return null
    nums.push(value)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function isPrivateIpv4Bytes(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  // 多播 224.0.0.0/4 与保留/广播 240.0.0.0/4（含 255.255.255.255）
  if (a >= 224) return true
  return false
}

function parseIntegerOrHexIpv4(host: string): [number, number, number, number] | null {
  let num: number
  if (/^\d+$/.test(host)) {
    num = Number(host)
  } else if (/^0x[0-9a-f]+$/.test(host)) {
    num = Number.parseInt(host.slice(2), 16)
  } else {
    return null
  }
  if (!Number.isSafeInteger(num) || num < 0 || num > 0xffff_ffff) return null
  return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff]
}

/** 解析 IPv6 字面量（含 `::` 压缩与末尾嵌套 IPv4）为 8 个 16-bit 组；非法返回 null。 */
function parseIpv6Groups(raw: string): number[] | null {
  const host = raw.split('%', 1)[0] ?? raw
  if (host === '' || !host.includes(':')) return null
  const halves = host.split('::')
  if (halves.length > 2) return null

  const parseHalf = (part: string, allowIpv4Tail: boolean): number[] | null => {
    if (part === '') return []
    const tokens = part.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!
      if (allowIpv4Tail && i === tokens.length - 1 && token.includes('.')) {
        const v4 = parseIpv4Bytes(token)
        if (v4 === null) return null
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
        continue
      }
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null
      out.push(Number.parseInt(token, 16))
    }
    return out
  }

  if (halves.length === 1) {
    const groups = parseHalf(halves[0]!, true)
    return groups !== null && groups.length === 8 ? groups : null
  }
  const left = parseHalf(halves[0]!, false)
  const right = parseHalf(halves[1]!, true)
  if (left === null || right === null) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function isPrivateOrNonGlobalIpv6(g: readonly number[]): boolean {
  const g0 = g[0]!
  const g1 = g[1]!
  const g2 = g[2]!
  const g3 = g[3]!
  const g4 = g[4]!
  const g5 = g[5]!
  const g6 = g[6]!
  const g7 = g[7]!
  // 未指定 ::、回环 ::1 及已弃用的 IPv4-compatible ::/96（含 [::127.0.0.1] / [::7f00:1]）
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true
  // IPv4-mapped ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIpv4Bytes([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff])
  }
  // NAT64 64:ff9b::/96 与本地 NAT64 64:ff9b:1::/48
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 1)) {
    return true
  }
  // Unique Local fc00::/7、Link-Local fe80::/10、Site-Local fec0::/10、Multicast ff00::/8
  if ((g0 & 0xfe00) === 0xfc00) return true
  if ((g0 & 0xffc0) === 0xfe80) return true
  if ((g0 & 0xffc0) === 0xfec0) return true
  if ((g0 & 0xff00) === 0xff00) return true
  return false
}

/** 判断主机名是否为本机回环、私网、多播、广播或链路本地地址（防公网页面 SSRF）。 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (host === '') return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const ipv4 = parseIpv4Bytes(host)
  if (ipv4 !== null) return isPrivateIpv4Bytes(ipv4)
  const intV4 = parseIntegerOrHexIpv4(host)
  if (intV4 !== null) return isPrivateIpv4Bytes(intV4)
  if (host.includes(':')) {
    const groups = parseIpv6Groups(host)
    if (groups === null) return true
    return isPrivateOrNonGlobalIpv6(groups)
  }
  return false
}

/** 校验远程 Favicon 拉取目标：禁回环/私网 SSRF（除非源页面本身为本地），禁 https → http 降级。 */
export function isSafeFaviconFetchUrl(candidateUrl: string, pageOrigin: string): boolean {
  if (!isAllowedNavigationUrl(candidateUrl)) return false
  let candidate: URL
  let page: URL
  try {
    candidate = new URL(candidateUrl)
    page = new URL(pageOrigin)
  } catch {
    return false
  }
  if (page.protocol === 'https:' && candidate.protocol !== 'https:') return false
  if (isPrivateOrLoopbackHost(candidate.hostname) && !isPrivateOrLoopbackHost(page.hostname)) return false
  return true
}

function pathnameOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname
  } catch {
    return ''
  }
}

function priorityOf(candidate: string): number {
  if (candidate.startsWith('data:')) return 0
  const path = pathnameOf(candidate)
  if (RASTER_EXT_PATTERN.test(path)) return 1
  return 2
}

/**
 * 从页面上报的 favicon 列表中筛选安全的候选地址：
 * - 跳过 `.svg` / `.svgz`、超长 URL 与非 http(s)/合法 data URL；
 * - 按 data > 明确光栅后缀 > 其他路径排序，末尾兜底补 `${pageOrigin}/favicon.ico`；
 * - 去重并最多保留 4 个候选。
 */
export function selectFaviconCandidates(rawUrls: readonly string[], pageOrigin: string): string[] {
  const seen = new Set<string>()
  const picked: string[] = []

  const add = (candidate: string): void => {
    if (seen.has(candidate)) return
    seen.add(candidate)
    picked.push(candidate)
  }

  for (const raw of rawUrls.slice(0, MAX_RAW_FAVICON_URLS)) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.length > MAX_PAGE_URL_CHARS) continue
    if (trimmed.toLowerCase().startsWith('data:')) {
      const sanitized = sanitizeFaviconDataUrl(trimmed)
      if (sanitized !== null) add(sanitized)
      continue
    }
    if (!isSafeFaviconFetchUrl(trimmed, pageOrigin)) continue
    if (SVG_EXT_PATTERN.test(pathnameOf(trimmed))) continue
    add(trimmed)
  }

  picked.sort((left, right) => priorityOf(left) - priorityOf(right))

  const fallback = `${pageOrigin}/favicon.ico`
  if (isSafeFaviconFetchUrl(fallback, pageOrigin) && !seen.has(fallback) && picked.length < MAX_CANDIDATES) {
    picked.push(fallback)
  }

  return picked.slice(0, MAX_CANDIDATES)
}
