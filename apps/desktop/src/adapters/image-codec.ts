/**
 * 高速像素遮罩与离主线程 PNG/镜像帧 JPEG 编码通道（加载编译产物 `image-codec-worker.cjs`）。
 * 共享算法收口于 `./workers/image-codec-core.ts`，彻底消除内联字符串脚本副本。
 */
import { Worker } from 'node:worker_threads'
import {
  DEFAULT_MIRROR_JPEG_QUALITY,
  downscaleBgraBitmap,
  encodeBgraToJpegBuffer,
  encodeBgraToPngBuffer,
  maskBgraBitmapInPlace,
  type MaskRect,
} from './workers/image-codec-core'
import { resolveWorkerScriptPath } from './workers/resolve-worker'

export {
  DEFAULT_MIRROR_JPEG_QUALITY,
  downscaleBgraBitmap,
  encodeBgraToJpegBuffer,
  encodeBgraToPngBuffer,
  maskBgraBitmapInPlace,
  type MaskRect,
}

export const DEFAULT_IMAGE_CODEC_TIMEOUT_MS = 10_000

export type EncodePngInput = {
  readonly bitmap: Uint8Array
  readonly width: number
  readonly height: number
  readonly rects?: readonly MaskRect[]
  readonly rectScale?: number
  readonly timeoutMs?: number
}

export type EncodeMirrorInput = {
  readonly bitmap: Uint8Array
  readonly width: number
  readonly height: number
  readonly maxWidth?: number
  readonly quality?: number
  readonly timeoutMs?: number
  /** 为 true 时若 `bitmap` 独占底层 `ArrayBuffer`，零拷贝直接 transfer 至工作线程（默认 true）。 */
  readonly transferBitmap?: boolean
}

export type EncodedMirrorFrame = {
  readonly bytes: Uint8Array
  readonly width: number
  readonly height: number
  readonly mimeType: 'image/jpeg'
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

type WorkerJobReply = {
  base64?: string
  buffer?: ArrayBuffer
  width?: number
  height?: number
  mimeType?: 'image/jpeg'
}

type PendingJob = {
  resolve: (msg: WorkerJobReply) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

let sharedWorker: Worker | null = null
let nextJobId = 1
const pendingJobs = new Map<number, PendingJob>()

function failAllPending(reason: string): void {
  const err = new Error(reason)
  for (const job of pendingJobs.values()) {
    clearTimeout(job.timer)
    job.reject(err)
  }
  pendingJobs.clear()
}

function resetHungWorker(target: Worker, reason: string): void {
  if (sharedWorker === target) {
    sharedWorker = null
  }
  failAllPending(reason)
  void target.terminate().catch(() => undefined)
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
      mimeType?: 'image/jpeg'
      error?: string
    }) => {
      const id = msg?.id
      if (typeof id !== 'number') return
      const job = pendingJobs.get(id)
      if (job === undefined) return
      clearTimeout(job.timer)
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

function postWorkerJob(
  worker: Worker,
  payload: Record<string, unknown>,
  transferList: ArrayBuffer[],
  timeoutMs = DEFAULT_IMAGE_CODEC_TIMEOUT_MS,
): Promise<WorkerJobReply> {
  const id = nextJobId++
  const effectiveTimeout = Math.max(
    50,
    Math.floor(Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_IMAGE_CODEC_TIMEOUT_MS),
  )
  return new Promise<WorkerJobReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pendingJobs.has(id)) return
      resetHungWorker(worker, 'image_worker_timeout')
    }, effectiveTimeout)
    timer.unref?.()
    pendingJobs.set(id, { resolve, reject, timer })
    try {
      worker.postMessage({ id, ...payload }, transferList)
    } catch (error) {
      clearTimeout(timer)
      pendingJobs.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

function resolveTransferBuffer(bitmap: Uint8Array, allowZeroCopyTransfer: boolean): ArrayBuffer {
  if (
    allowZeroCopyTransfer &&
    bitmap.byteOffset === 0 &&
    bitmap.byteLength === bitmap.buffer.byteLength &&
    bitmap.buffer instanceof ArrayBuffer
  ) {
    return bitmap.buffer
  }
  const copy = new Uint8Array(bitmap.byteLength)
  copy.set(bitmap)
  return copy.buffer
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
  const transferBuffer = resolveTransferBuffer(input.bitmap, false)
  const res = await postWorkerJob(
    worker,
    {
      kind: 'mask-png-base64',
      buffer: transferBuffer,
      width: input.width,
      height: input.height,
      rects: input.rects ?? [],
      rectScale: input.rectScale ?? 1,
    },
    [transferBuffer],
    input.timeoutMs,
  )
  if (typeof res.base64 !== 'string') throw new Error('image_worker_missing_base64')
  return res.base64
}

function isTransferCloneError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'DataCloneError' || /detach|transfer/i.test(error.message)
}

/**
 * 离主线程执行 OSR 镜像帧等比降采样与 JPEG 编码，主线程零图像压缩与冗余全分辨率拷贝开销。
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
  const allowZeroCopy = input.transferBitmap !== false
  const transferBuffer = resolveTransferBuffer(input.bitmap, allowZeroCopy)
  const payload = {
    kind: 'mirror-jpeg-bytes' as const,
    width: input.width,
    height: input.height,
    maxWidth: input.maxWidth ?? 960,
    quality: input.quality ?? DEFAULT_MIRROR_JPEG_QUALITY,
  }
  let res: WorkerJobReply
  try {
    res = await postWorkerJob(worker, { ...payload, buffer: transferBuffer }, [transferBuffer], input.timeoutMs)
  } catch (error) {
    // 某些 Electron/Node 原生外部 ArrayBuffer 不可 detach，零拷贝失败时自动回退到独立拷贝再 transfer，避免静默丢帧。
    if (allowZeroCopy && transferBuffer === input.bitmap.buffer && isTransferCloneError(error)) {
      const copied = resolveTransferBuffer(input.bitmap, false)
      res = await postWorkerJob(ensureImageWorker(), { ...payload, buffer: copied }, [copied], input.timeoutMs)
    } else {
      throw error
    }
  }
  if (!(res.buffer instanceof ArrayBuffer) || typeof res.width !== 'number' || typeof res.height !== 'number') {
    throw new Error('image_worker_missing_mirror_frame')
  }
  return {
    bytes: new Uint8Array(res.buffer),
    width: res.width,
    height: res.height,
    mimeType: 'image/jpeg',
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
