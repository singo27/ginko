/**
 * 高速像素遮罩与离主线程 PNG/Base64 编码通道（见 `docs/design/02-control/control-plane.md` §8）：
 * - 遮罩阶段使用 `Uint32Array.fill` 按行整段涂黑（走底层 SIMD memset，替代双层逐字节 JS 循环）；
 * - PNG 压缩（Sub 滤波 + `zlib.deflateSync(level: 1)`）与 base64 转换迁入常驻 `worker_threads` 线程，
 *   避免高分屏截图与侧栏过渡抓拍阻塞 Electron 主线程；
 * - 自包含 inline worker 脚本（适配单文件 `dist/electron/main.cjs` 打包与 `assertSelfContainedBundles()`）；
 * - 线程异常退出自动清理重建，`unref()` 防止阻塞进程退出。
 */
import { Worker } from 'node:worker_threads'
import { deflateSync } from 'node:zlib'

export type MaskRect = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type EncodePngInput = {
  readonly bitmap: Uint8Array
  readonly width: number
  readonly height: number
  readonly rects?: readonly MaskRect[]
  readonly rectScale?: number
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

/** 将 BGRA 原始位图编码为标准 RGBA 8-bit PNG（Sub 滤波 + zlib level 1 极速压缩）。 */
export function encodeBgraToPngBuffer(bitmap: Uint8Array, width: number, height: number): Buffer {
  const stride = width * 4
  const scanlines = Buffer.allocUnsafe(height * (stride + 1))
  for (let y = 0; y < height; y += 1) {
    const srcRow = y * stride
    const dstRow = y * (stride + 1)
    scanlines[dstRow] = 1 // PNG Sub filter：对平色 UI 与纯黑遮罩块压缩率与速度均显著优于 None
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
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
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

/** 同步降级编码入口（worker 不可用或单测直调时使用）。 */
export function maskAndEncodePngBase64Sync(input: EncodePngInput): string | null {
  const rects = input.rects ?? []
  if (rects.length > 0) {
    if (!maskBgraBitmapInPlace(input.bitmap, input.width, input.height, rects, input.rectScale ?? 1)) {
      return null
    }
  } else if (
    !Number.isInteger(input.width) ||
    !Number.isInteger(input.height) ||
    input.width <= 0 ||
    input.height <= 0 ||
    input.bitmap.byteLength !== input.width * input.height * 4
  ) {
    return null
  }
  return encodeBgraToPngBuffer(input.bitmap, input.width, input.height).toString('base64')
}

const INLINE_IMAGE_WORKER_SOURCE = `
'use strict';
const { parentPort } = require('node:worker_threads');
const { deflateSync } = require('node:zlib');

const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const BLACK_U32 = IS_LE ? 0xff000000 : 0x000000ff;
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(typeBytes, data) {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i += 1) c = CRC_TABLE[(c ^ typeBytes[i]) & 0xff] ^ (c >>> 8);
  for (let i = 0; i < data.length; i += 1) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  if (data.length > 0) out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8), data), 8 + data.length);
  return out;
}
function maskInPlace(bitmap, width, height, rects, rectScale) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return false;
  if (bitmap.byteLength !== width * height * 4) return false;
  if (!rects || rects.length === 0) return true;
  const scale = Number.isFinite(rectScale) && rectScale > 0 ? rectScale : 1;
  const pixels = bitmap.byteOffset % 4 === 0 ? new Uint32Array(bitmap.buffer, bitmap.byteOffset, width * height) : null;
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i];
    const x0 = Math.max(0, Math.floor(rect.x * scale));
    const y0 = Math.max(0, Math.floor(rect.y * scale));
    const x1 = Math.min(width, Math.ceil((rect.x + rect.width) * scale));
    const y1 = Math.min(height, Math.ceil((rect.y + rect.height) * scale));
    if (x0 >= x1 || y0 >= y1) continue;
    if (pixels !== null) {
      for (let y = y0; y < y1; y += 1) {
        const row = y * width;
        pixels.fill(BLACK_U32, row + x0, row + x1);
      }
    } else {
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const off = (y * width + x) * 4;
          bitmap[off] = 0; bitmap[off + 1] = 0; bitmap[off + 2] = 0; bitmap[off + 3] = 255;
        }
      }
    }
  }
  return true;
}
function encodePng(bitmap, width, height) {
  const stride = width * 4;
  const scanlines = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const srcRow = y * stride;
    const dstRow = y * (stride + 1);
    scanlines[dstRow] = 1;
    let prevR = 0, prevG = 0, prevB = 0, prevA = 0;
    let dst = dstRow + 1;
    for (let x = 0; x < stride; x += 4) {
      const b = bitmap[srcRow + x];
      const g = bitmap[srcRow + x + 1];
      const r = bitmap[srcRow + x + 2];
      const a = bitmap[srcRow + x + 3];
      scanlines[dst] = (r - prevR) & 0xff;
      scanlines[dst + 1] = (g - prevG) & 0xff;
      scanlines[dst + 2] = (b - prevB) & 0xff;
      scanlines[dst + 3] = (a - prevA) & 0xff;
      prevR = r; prevG = g; prevB = b; prevA = a;
      dst += 4;
    }
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const compressed = deflateSync(scanlines, { level: 1 });
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))]);
}
parentPort.on('message', (msg) => {
  try {
    const bitmap = new Uint8Array(msg.buffer);
    if (!maskInPlace(bitmap, msg.width, msg.height, msg.rects, msg.rectScale)) {
      parentPort.postMessage({ id: msg.id, ok: false, error: 'invalid_bitmap' });
      return;
    }
    const base64 = encodePng(bitmap, msg.width, msg.height).toString('base64');
    parentPort.postMessage({ id: msg.id, ok: true, base64 });
  } catch (error) {
    parentPort.postMessage({ id: msg.id, ok: false, error: error && error.message ? error.message : String(error) });
  }
});
`

type PendingJob = {
  resolve: (base64: string) => void
  reject: (error: Error) => void
}

let sharedWorker: Worker | null = null
let nextJobId = 1
const pendingJobs = new Map<number, PendingJob>()

function failAllPending(reason: string): void {
  const err = new Error(reason)
  for (const job of pendingJobs.values()) job.reject(err)
  pendingJobs.clear()
}

function ensureImageWorker(): Worker {
  if (sharedWorker !== null) return sharedWorker
  const worker = new Worker(INLINE_IMAGE_WORKER_SOURCE, { eval: true })
  worker.unref()
  worker.on('message', (msg: { id?: number; ok?: boolean; base64?: string; error?: string }) => {
    const id = msg?.id
    if (typeof id !== 'number') return
    const job = pendingJobs.get(id)
    if (job === undefined) return
    pendingJobs.delete(id)
    if (msg.ok === true && typeof msg.base64 === 'string') {
      job.resolve(msg.base64)
    } else {
      job.reject(new Error(msg.error ?? 'image_worker_encode_failed'))
    }
  })
  worker.on('error', (error: unknown) => {
    if (sharedWorker !== worker) return
    sharedWorker = null
    failAllPending(error instanceof Error ? error.message : String(error))
  })
  worker.on('exit', (code) => {
    if (sharedWorker !== worker) return
    sharedWorker = null
    if (pendingJobs.size > 0) {
      failAllPending(`image_worker_exited_${code}`)
    }
  })
  sharedWorker = worker
  return worker
}

/**
 * 离主线程执行 BGRA 敏感遮罩 + PNG 编码 + base64 转换；
 * 发送前拷贝一份独立 `ArrayBuffer` 移交工作线程，保证 `input.bitmap` 永不被 detach，
 * worker 崩溃时调用方可安全降级 `maskAndEncodePngBase64Sync(input)`（BR-IMG1 / I20 fail-closed）。
 */
export async function maskAndEncodePngBase64OffThread(input: EncodePngInput): Promise<string> {
  if (
    !Number.isInteger(input.width) ||
    !Number.isInteger(input.height) ||
    input.width <= 0 ||
    input.height <= 0 ||
    input.bitmap.byteLength !== input.width * input.height * 4
  ) {
    throw new Error('invalid_bitmap_dimensions')
  }
  const worker = ensureImageWorker()
  const id = nextJobId++
  const copy = new Uint8Array(input.bitmap.byteLength)
  copy.set(input.bitmap)
  const transferBuffer = copy.buffer
  return new Promise<string>((resolve, reject) => {
    pendingJobs.set(id, { resolve, reject })
    try {
      worker.postMessage(
        {
          id,
          buffer: transferBuffer,
          width: input.width,
          height: input.height,
          rects: input.rects ?? [],
          rectScale: input.rectScale ?? 1,
        },
        [transferBuffer],
      )
    } catch (error) {
      pendingJobs.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/** 释放常驻图像编码工作线程（退出/单测清理用）。 */
export async function disposeImageCodecWorker(): Promise<void> {
  const worker = sharedWorker
  sharedWorker = null
  failAllPending('image_worker_disposed')
  if (worker !== null) {
    await worker.terminate().catch(() => undefined)
  }
}
