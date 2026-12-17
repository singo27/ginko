import { describe, expect, it } from 'vitest'
import {
  detectRasterImageMime,
  FAVICON_MAX_DATA_URL_CHARS,
  isPrivateOrLoopbackHost,
  isSafeFaviconFetchUrl,
  isSafeRasterImageDimensions,
  parseRasterImageDimensions,
  sanitizeFaviconDataUrl,
  selectFaviconCandidates,
} from '../src/index'

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
const VALID_ICO_16X16 = Uint8Array.from([
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0,
])
const VALID_BMP_1X1 = Uint8Array.from([
  0x42, 0x4d, 26, 0, 0, 0, 0, 0, 0, 0, 26, 0, 0, 0, 40, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0,
])
const VALID_WEBP_VP8L_1X1 = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0x05, 0x00, 0x00,
  0x00, 0x2f, 0x00, 0x00, 0x00, 0x00,
])
const VALID_JPEG_1X1 = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
])
const PNG_BOMB_16384 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x40,
  0x00, 0x00, 0x00, 0x40, 0x00, 0x08, 0x06, 0x00, 0x00, 0x00,
])

describe('detectRasterImageMime', () => {
  it('按魔数识别 PNG / ICO / JPEG / GIF / WebP / BMP', () => {
    expect(detectRasterImageMime(Buffer.from(PNG_1X1_BASE64, 'base64'))).toBe('image/png')
    expect(detectRasterImageMime(Uint8Array.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]))).toBe('image/x-icon')
    expect(detectRasterImageMime(Uint8Array.from([0x00, 0x00, 0x02, 0x00, 0x01, 0x00]))).toBe('image/x-icon')
    expect(detectRasterImageMime(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(detectRasterImageMime(Buffer.from('GIF89a\x01\x00', 'ascii'))).toBe('image/gif')
    expect(detectRasterImageMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'ascii'))).toBe('image/webp')
    expect(detectRasterImageMime(VALID_BMP_1X1)).toBe('image/bmp')
  })

  it('拒收 SVG / HTML / 过短字节（含伪造 BMP 短头）', () => {
    expect(detectRasterImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull()
    expect(detectRasterImageMime(Buffer.from('<!doctype html><html></html>'))).toBeNull()
    expect(detectRasterImageMime(Uint8Array.from([0x89, 0x50, 0x4e]))).toBeNull()
    expect(detectRasterImageMime(Buffer.from('BM\x00\x00\x00\x00', 'ascii'))).toBeNull()
  })
})

describe('parseRasterImageDimensions & isSafeRasterImageDimensions', () => {
  it('解析 PNG / ICO / GIF / BMP / WebP / JPEG 宽高并拦截解压缩炸弹', () => {
    expect(parseRasterImageDimensions(Buffer.from(PNG_1X1_BASE64, 'base64'), 'image/png')).toEqual({
      width: 1,
      height: 1,
    })
    expect(parseRasterImageDimensions(VALID_ICO_16X16, 'image/x-icon')).toEqual({ width: 16, height: 16 })
    expect(
      parseRasterImageDimensions(
        Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x04, 0x00, 0x08, 0x00]),
        'image/gif',
      ),
    ).toEqual({ width: 4, height: 8 })
    expect(parseRasterImageDimensions(VALID_BMP_1X1, 'image/bmp')).toEqual({ width: 1, height: 1 })
    expect(parseRasterImageDimensions(VALID_WEBP_VP8L_1X1, 'image/webp')).toEqual({ width: 1, height: 1 })
    expect(parseRasterImageDimensions(VALID_JPEG_1X1, 'image/jpeg')).toEqual({ width: 1, height: 1 })

    expect(parseRasterImageDimensions(PNG_BOMB_16384, 'image/png')).toEqual({ width: 16384, height: 16384 })
    expect(isSafeRasterImageDimensions(PNG_BOMB_16384, 'image/png')).toBe(false)
  })
})

describe('sanitizeFaviconDataUrl', () => {
  it('保留合法光栅图，清洗空白并归一化小写 MIME', () => {
    const dirty = `  data:IMAGE/PNG;base64,${PNG_1X1_BASE64.slice(0, 16)}\n  ${PNG_1X1_BASE64.slice(16)}  `
    expect(sanitizeFaviconDataUrl(dirty)).toBe(`data:image/png;base64,${PNG_1X1_BASE64}`)

    const ico = `data:image/vnd.microsoft.icon;base64,${Buffer.from(VALID_ICO_16X16).toString('base64')}`
    expect(sanitizeFaviconDataUrl(ico)).toMatch(/^data:image\/x-icon;base64,/)
  })

  it('拒收 SVG、伪装 MIME、畸形内部等号 base64、解压缩炸弹与超限长度', () => {
    const svg = `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`
    expect(sanitizeFaviconDataUrl(svg)).toBeNull()

    const fakePng = `data:image/png;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}`
    expect(sanitizeFaviconDataUrl(fakePng)).toBeNull()

    expect(sanitizeFaviconDataUrl(`data:image/png;base64,${PNG_1X1_BASE64.slice(0, 16)}=AAAA`)).toBeNull()
    expect(sanitizeFaviconDataUrl(`data:image/png;base64,${Buffer.from(PNG_BOMB_16384).toString('base64')}`)).toBeNull()
    expect(sanitizeFaviconDataUrl('data:image/png;base64,not*valid!')).toBeNull()
    expect(sanitizeFaviconDataUrl('https://example.com/favicon.png')).toBeNull()
    expect(sanitizeFaviconDataUrl(`data:image/png;base64,${PNG_1X1_BASE64}`, 32)).toBeNull()

    const huge = `data:image/png;base64,${'A'.repeat(FAVICON_MAX_DATA_URL_CHARS)}`
    expect(sanitizeFaviconDataUrl(huge)).toBeNull()
  })
})

describe('isPrivateOrLoopbackHost & isSafeFaviconFetchUrl', () => {
  it('识别回环与私网地址，并阻断公网页面的 SSRF 与 https→http 降级', () => {
    expect(isPrivateOrLoopbackHost('127.0.0.1')).toBe(true)
    expect(isPrivateOrLoopbackHost('localhost')).toBe(true)
    expect(isPrivateOrLoopbackHost('::1')).toBe(true)
    expect(isPrivateOrLoopbackHost('169.254.169.254')).toBe(true)
    expect(isPrivateOrLoopbackHost('192.168.1.10')).toBe(true)
    expect(isPrivateOrLoopbackHost('10.0.0.1')).toBe(true)
    expect(isPrivateOrLoopbackHost('cdn.example.com')).toBe(false)

    expect(isSafeFaviconFetchUrl('http://127.0.0.1:47821/mcp', 'https://evil.example')).toBe(false)
    expect(isSafeFaviconFetchUrl('http://169.254.169.254/latest/meta-data/', 'https://evil.example')).toBe(false)
    expect(isSafeFaviconFetchUrl('http://[::1]:8080/favicon.ico', 'https://evil.example')).toBe(false)
    expect(isSafeFaviconFetchUrl('http://cdn.example/icon.png', 'https://app.example')).toBe(false)
    expect(isSafeFaviconFetchUrl('https://cdn.example/icon.png', 'https://app.example')).toBe(true)
    expect(isSafeFaviconFetchUrl('http://localhost:3000/favicon.ico', 'http://localhost:3000')).toBe(true)
  })
})

describe('selectFaviconCandidates', () => {
  it('跳过 svg 与非法协议，按 data > 光栅后缀 > 其他排序并兜底追加 /favicon.ico（上限 4 条）', () => {
    const candidates = selectFaviconCandidates(
      [
        'javascript:alert(1)',
        'file:///etc/passwd',
        'http://127.0.0.1:47821/mcp',
        'http://169.254.169.254/icon.png',
        'http://cdn.example/downgrade.png',
        'https://cdn.example/logo.svg?v=1',
        'https://cdn.example/logo.SVGZ',
        'https://cdn.example/icon',
        'https://cdn.example/favicon-32.png',
        'https://cdn.example/favicon-32.png',
        `data:image/png;base64,${PNG_1X1_BASE64}`,
      ],
      'https://app.example',
    )
    expect(candidates).toEqual([
      `data:image/png;base64,${PNG_1X1_BASE64}`,
      'https://cdn.example/favicon-32.png',
      'https://cdn.example/icon',
      'https://app.example/favicon.ico',
    ])
  })

  it('超过 4 条时截断，且不重复追加 /favicon.ico', () => {
    const candidates = selectFaviconCandidates(
      [
        'https://app.example/a.png',
        'https://app.example/b.png',
        'https://app.example/c.webp',
        'https://app.example/d.ico',
        'https://app.example/e.png',
      ],
      'https://app.example',
    )
    expect(candidates).toHaveLength(4)
  })
})
