/**
 * 离主线程图像遮罩、OSR 镜像降采样与 JPEG/PNG 编码 `worker_threads` 独立入口
 * （经 Vite 编译为 `dist/electron/image-codec-worker.cjs`）。
 */
import { parentPort } from 'node:worker_threads'
import {
  DEFAULT_MIRROR_JPEG_QUALITY,
  downscaleBgraBitmap,
  encodeBgraToJpegBuffer,
  encodeBgraToPngBuffer,
  maskBgraBitmapInPlace,
  type MaskRect,
} from './image-codec-core.ts'

type EncodePngMsg = {
  id: number
  kind?: 'mask-png-base64'
  buffer: ArrayBuffer
  width: number
  height: number
  rects: readonly MaskRect[]
  rectScale: number
}

type EncodeMirrorMsg = {
  id: number
  kind: 'mirror-jpeg-bytes' | 'mirror-png-bytes'
  buffer: ArrayBuffer
  width: number
  height: number
  maxWidth: number
  quality?: number
}

function toTransferableArrayBuffer(buf: Buffer): ArrayBuffer {
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength && buf.buffer instanceof ArrayBuffer) {
    return buf.buffer
  }
  const copy = new Uint8Array(buf.byteLength)
  copy.set(buf)
  return copy.buffer
}

function isMirrorMsg(msg: EncodePngMsg | EncodeMirrorMsg): msg is EncodeMirrorMsg {
  return msg.kind === 'mirror-jpeg-bytes' || msg.kind === 'mirror-png-bytes'
}

const port = parentPort
if (port !== null) {
  port.on('message', (msg: EncodePngMsg | EncodeMirrorMsg) => {
    try {
      const bitmap = new Uint8Array(msg.buffer)
      if (isMirrorMsg(msg)) {
        if (
          !Number.isInteger(msg.width) ||
          !Number.isInteger(msg.height) ||
          msg.width <= 0 ||
          msg.height <= 0 ||
          bitmap.byteLength !== msg.width * msg.height * 4
        ) {
          port.postMessage({ id: msg.id, ok: false, error: 'invalid_bitmap' })
          return
        }
        const scaled = downscaleBgraBitmap(bitmap, msg.width, msg.height, msg.maxWidth)
        const encoded = encodeBgraToJpegBuffer(
          scaled.bitmap,
          scaled.width,
          scaled.height,
          msg.quality ?? DEFAULT_MIRROR_JPEG_QUALITY,
          true,
        )
        const transferBuf = toTransferableArrayBuffer(encoded)
        port.postMessage(
          {
            id: msg.id,
            ok: true,
            buffer: transferBuf,
            width: scaled.width,
            height: scaled.height,
            mimeType: 'image/jpeg',
          },
          [transferBuf],
        )
        return
      }
      if (!maskBgraBitmapInPlace(bitmap, msg.width, msg.height, msg.rects, msg.rectScale)) {
        port.postMessage({ id: msg.id, ok: false, error: 'invalid_bitmap' })
        return
      }
      const base64 = encodeBgraToPngBuffer(bitmap, msg.width, msg.height).toString('base64')
      port.postMessage({ id: msg.id, ok: true, base64 })
    } catch (error) {
      port.postMessage({
        id: msg.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })
}
