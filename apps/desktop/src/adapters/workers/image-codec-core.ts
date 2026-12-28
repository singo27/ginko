/**
 * BGRA 敏感矩形遮罩、快速降采样、PNG 编码与 OSR 镜像 JPEG 编码共享核心（零 Electron / workspace 运行时依赖）：
 * 由主线程降级路径与 `image-codec.worker.ts` 共同复用。
 */
import { deflateSync } from 'node:zlib'
import jpeg from 'jpeg-js'

export type MaskRect = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1
/** Electron `NativeImage.toBitmap()` 为 BGRA 布局：[0, 0, 0, 255] 对应不透明纯黑。 */
const OPAQUE_BLACK_U32 = IS_LITTLE_ENDIAN ? 0xff000000 : 0x000000ff

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < typeBytes.length; i += 1) {
    c = CRC32_TABLE[(c ^ typeBytes[i]!) & 0xff]! ^ (c >>> 8)
  }
  for (let i = 0; i < data.length; i += 1) {
    c = CRC32_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length)
  chunk.writeUInt32BE(data.length, 0)
  chunk.write(type, 4, 4, 'ascii')
  if (data.length > 0) chunk.set(data, 8)
  const crc = crc32(chunk.subarray(4, 8), data)
  chunk.writeUInt32BE(crc, 8 + data.length)
  return chunk
}

/**
 * 原地对 BGRA 位图执行敏感矩形纯黑遮罩（`I20`）：
 * 4 字节对齐时走 `Uint32Array.fill` 整行批量填充；维度或长度非法返回 `false`（fail-closed）。
 */
export function maskBgraBitmapInPlace(
  bitmap: Uint8Array,
  width: number,
  height: number,
  rects: readonly MaskRect[],
  rectScale = 1,
): boolean {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return false
  if (bitmap.byteLength !== width * height * 4) return false
  if (rects.length === 0) return true
  const scale = Number.isFinite(rectScale) && rectScale > 0 ? rectScale : 1
  const aligned = bitmap.byteOffset % 4 === 0
  const pixels = aligned ? new Uint32Array(bitmap.buffer, bitmap.byteOffset, width * height) : null

  for (const rect of rects) {
    const x0 = Math.max(0, Math.floor(rect.x * scale))
    const y0 = Math.max(0, Math.floor(rect.y * scale))
    const x1 = Math.min(width, Math.ceil((rect.x + rect.width) * scale))
    const y1 = Math.min(height, Math.ceil((rect.y + rect.height) * scale))
    if (x0 >= x1 || y0 >= y1) continue
    if (pixels !== null) {
      for (let y = y0; y < y1; y += 1) {
        const rowOffset = y * width
        pixels.fill(OPAQUE_BLACK_U32, rowOffset + x0, rowOffset + x1)
      }
    } else {
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const offset = (y * width + x) * 4
          bitmap[offset] = 0
          bitmap[offset + 1] = 0
          bitmap[offset + 2] = 0
          bitmap[offset + 3] = 255
        }
      }
    }
  }
  return true
}

/** 将 BGRA 位图按目标最大宽度等比快速降采样（离主线程用于 OSR 镜像编码）。 */
export function downscaleBgraBitmap(
  bitmap: Uint8Array,
  width: number,
  height: number,
  maxWidth: number,
): { bitmap: Uint8Array; width: number; height: number } {
  if (maxWidth <= 0 || width <= maxWidth) {
    return { bitmap, width, height }
  }
  const scale = maxWidth / width
  const dstW = Math.max(1, Math.round(width * scale))
  const dstH = Math.max(1, Math.round(height * scale))
  const out = new Uint8Array(dstW * dstH * 4)
  const xRatio = width / dstW
  const yRatio = height / dstH
  for (let dy = 0; dy < dstH; dy += 1) {
    const sy = Math.min(height - 1, Math.floor((dy + 0.5) * yRatio))
    const srcRow = sy * width * 4
    const dstRow = dy * dstW * 4
    for (let dx = 0; dx < dstW; dx += 1) {
      const sx = Math.min(width - 1, Math.floor((dx + 0.5) * xRatio))
      const s = srcRow + sx * 4
      const d = dstRow + dx * 4
      out[d] = bitmap[s]!
      out[d + 1] = bitmap[s + 1]!
      out[d + 2] = bitmap[s + 2]!
      out[d + 3] = bitmap[s + 3]!
    }
  }
  return { bitmap: out, width: dstW, height: dstH }
}

/** 将 BGRA 原始位图编码为标准 RGBA 8-bit PNG（Sub 滤波 + zlib level 1 极速压缩）。 */
export function encodeBgraToPngBuffer(bitmap: Uint8Array, width: number, height: number): Buffer {
  const stride = width * 4
  const scanlines = Buffer.allocUnsafe(height * (stride + 1))
  for (let y = 0; y < height; y += 1) {
    const srcRow = y * stride
    const dstRow = y * (stride + 1)
    scanlines[dstRow] = 1
    let prevR = 0
    let prevG = 0
    let prevB = 0
    let prevA = 0
    let dst = dstRow + 1
    for (let x = 0; x < stride; x += 4) {
      const b = bitmap[srcRow + x]!
      const g = bitmap[srcRow + x + 1]!
      const r = bitmap[srcRow + x + 2]!
      const a = bitmap[srcRow + x + 3]!
      scanlines[dst] = (r - prevR) & 0xff
      scanlines[dst + 1] = (g - prevG) & 0xff
      scanlines[dst + 2] = (b - prevB) & 0xff
      scanlines[dst + 3] = (a - prevA) & 0xff
      prevR = r
      prevG = g
      prevB = b
      prevA = a
      dst += 4
    }
  }
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const compressed = deflateSync(scanlines, { level: 1 })
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

export const DEFAULT_MIRROR_JPEG_QUALITY = 78

/**
 * 将 BGRA 原始位图编码为标准 JPEG（用于 OSR 后台镜像流，压缩率远高于 PNG 且不阻塞主线程）。
 * `mutateInPlace = true` 时直接在调用方独占缓冲区原地交换 B/R 通道，避免额外整帧内存拷贝。
 */
export function encodeBgraToJpegBuffer(
  bitmap: Uint8Array,
  width: number,
  height: number,
  quality = DEFAULT_MIRROR_JPEG_QUALITY,
  mutateInPlace = false,
): Buffer {
  const byteLength = width * height * 4
  const clampedQuality = Math.max(
    1,
    Math.min(100, Math.round(Number.isFinite(quality) ? quality : DEFAULT_MIRROR_JPEG_QUALITY)),
  )
  let rgba: Uint8Array
  if (mutateInPlace) {
    rgba = bitmap
    for (let i = 0; i < byteLength; i += 4) {
      const b = rgba[i]!
      rgba[i] = rgba[i + 2]!
      rgba[i + 2] = b
    }
  } else {
    rgba = Buffer.allocUnsafe(byteLength)
    for (let i = 0; i < byteLength; i += 4) {
      rgba[i] = bitmap[i + 2]!
      rgba[i + 1] = bitmap[i + 1]!
      rgba[i + 2] = bitmap[i]!
      rgba[i + 3] = bitmap[i + 3]!
    }
  }
  const encoded = jpeg.encode({ data: rgba, width, height }, clampedQuality)
  return Buffer.isBuffer(encoded.data) ? encoded.data : Buffer.from(encoded.data)
}
