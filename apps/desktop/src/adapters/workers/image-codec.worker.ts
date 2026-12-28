/**
 * 离主线程图像遮罩、OSR 镜像降采样与 PNG 编码 `worker_threads` 独立入口
 * （经 Vite 编译为 `dist/electron/image-codec-worker.cjs`）。
 */
import { parentPort } from 'node:worker_threads'
import { downscaleBgraBitmap, encodeBgraToPngBuffer, maskBgraBitmapInPlace, type MaskRect } from './image-codec-core.ts'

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
  kind: 'mirror-png-bytes'
  buffer: ArrayBuffer
  width: number
  height: number
  maxWidth: number
}

const port = parentPort
if (port !== null) {
  port.on('message', (msg: EncodePngMsg | EncodeMirrorMsg) => {
    try {
      const bitmap = new Uint8Array(msg.buffer)
      if (msg.kind === 'mirror-png-bytes') {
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
        const png = encodeBgraToPngBuffer(scaled.bitmap, scaled.width, scaled.height)
        const out = new Uint8Array(png.byteLength)
        out.set(png)
        port.postMessage({ id: msg.id, ok: true, buffer: out.buffer, width: scaled.width, height: scaled.height }, [
          out.buffer,
        ])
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
