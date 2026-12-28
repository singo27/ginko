/**
 * 高速像素遮罩与离主线程 PNG/镜像帧编码通道（加载编译产物 `image-codec-worker.cjs`）。
 * 共享算法收口于 `./workers/image-codec-core.ts`，彻底消除内联字符串脚本副本。
 */
import { Worker } from 'node:worker_threads'
import {
  downscaleBgraBitmap,
  encodeBgraToPngBuffer,
  maskBgraBitmapInPlace,
  type MaskRect,
} from './workers/image-codec-core'
import { resolveWorkerScriptPath } from './workers/resolve-worker'

export { downscaleBgraBitmap, encodeBgraToPngBuffer, maskBgraBitmapInPlace, type MaskRect }

export type EncodePngInput = {
  readonly bitmap: Uint8Array
  readonly width: number
  readonly height: number
  readonly rects?: readonly MaskRect[]
  readonly rectScale?: number
}

export type EncodeMirrorInput = {
  readonly bitmap: Uint8Array
  readonly width: number
  readonly height: number
  readonly maxWidth?: number
}

export type EncodedMirrorFrame = {
  readonly bytes: Uint8Array
  readonly width: number
  readonly height: number
  readonly mimeType: 'image/png'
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

type PendingJob = {
  resolve: (msg: { base64?: string; buffer?: ArrayBuffer; width?: number; height?: number }) => void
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
  const workerPath = resolveWorkerScriptPath('image-codec-worker', 'image-codec.worker.ts')
  const worker = new Worker(workerPath)
  worker.unref()
  worker.on(
    'message',
    (msg: {
      id?: number
      ok?: boolean
      base64?: string
      buffer?: ArrayBuffer
      width?: number
      height?: number
      error?: string
    }) => {
      const id = msg?.id
      if (typeof id !== 'number') return
      const job = pendingJobs.get(id)
      if (job === undefined) return
      pendingJobs.delete(id)
      if (msg.ok === true) {
        job.resolve(msg)
      } else {
        job.reject(new Error(msg.error ?? 'image_worker_encode_failed'))
      }
    },
  )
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
  const res = await new Promise<{ base64?: string }>((resolve, reject) => {
    pendingJobs.set(id, { resolve, reject })
    try {
      worker.postMessage(
        {
          id,
          kind: 'mask-png-base64',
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
  if (typeof res.base64 !== 'string') throw new Error('image_worker_missing_base64')
  return res.base64
}

/**
 * 离主线程执行 OSR 镜像帧等比降采样与 PNG 编码，主线程零图像压缩开销。
 */
export async function encodeMirrorFrameOffThread(input: EncodeMirrorInput): Promise<EncodedMirrorFrame> {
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
  const res = await new Promise<{ buffer?: ArrayBuffer; width?: number; height?: number }>((resolve, reject) => {
    pendingJobs.set(id, { resolve, reject })
    try {
      worker.postMessage(
        {
          id,
          kind: 'mirror-png-bytes',
          buffer: transferBuffer,
          width: input.width,
          height: input.height,
          maxWidth: input.maxWidth ?? 960,
        },
        [transferBuffer],
      )
    } catch (error) {
      pendingJobs.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
  if (!(res.buffer instanceof ArrayBuffer) || typeof res.width !== 'number' || typeof res.height !== 'number') {
    throw new Error('image_worker_missing_mirror_frame')
  }
  return {
    bytes: new Uint8Array(res.buffer),
    width: res.width,
    height: res.height,
    mimeType: 'image/png',
  }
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
