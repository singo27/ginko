<!-- 后台标签只读镜像覆盖层（browser-shell §1.2 / §2.5）：只读画面，点击即接管。 -->
<template>
  <div v-if="mirroringTabId" data-testid="mirror-overlay" class="absolute inset-0 z-40 flex flex-col bg-surface-deep">
    <div class="flex h-[32px] shrink-0 items-center gap-2 border-b border-border-subtle bg-card px-3 text-xs">
      <span class="text-text-secondary">只读镜像</span>
      <span class="flex-1" />
      <button class="shell-nav-btn" data-testid="mirror-close" @click="stopMirrorFor">关闭</button>
    </div>
    <div class="relative min-h-0 flex-1">
      <canvas
        v-show="mirrorFrame !== null"
        ref="canvasRef"
        data-testid="mirror-image"
        class="absolute left-0 top-0 h-full w-full cursor-pointer object-contain"
        aria-label="后台标签只读镜像"
        @click="takeOverAgentTab(mirroringTabId)"
      />
      <p v-if="mirrorFrame === null" class="p-6 text-center text-xs text-text-muted">等待画面…</p>
      <p
        class="shell-mirror-hint pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 rounded px-3 py-1 text-2xs text-text-secondary"
      >
        点击画面即可接管
      </p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import type { MirrorFrame } from '@ginko/desktop-contracts'
import { useTabs } from '../../composables/useTabs'

const { mirroringTabId, mirrorFrame, stopMirrorFor, takeOverAgentTab } = useTabs()
const canvasRef = ref<HTMLCanvasElement | null>(null)
let drawSeq = 0

function drawToCanvas(source: ImageBitmap | HTMLImageElement, width: number, height: number): void {
  const canvas = canvasRef.value
  if (canvas === null || width <= 0 || height <= 0) return
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
  const ctx = canvas.getContext('2d', { alpha: false })
  ctx?.drawImage(source, 0, 0, width, height)
}

async function renderFrame(frame: MirrorFrame): Promise<void> {
  const seq = ++drawSeq
  if (frame.bytes !== undefined && frame.bytes.byteLength > 0) {
    const copy = new Uint8Array(frame.bytes.byteLength)
    copy.set(frame.bytes)
    const blob = new Blob([copy], { type: frame.mimeType ?? 'image/jpeg' })
    const bitmap = await createImageBitmap(blob)
    if (seq !== drawSeq) {
      bitmap.close()
      return
    }
    drawToCanvas(bitmap, bitmap.width, bitmap.height)
    bitmap.close()
    return
  }
  if (typeof frame.dataUrl === 'string' && frame.dataUrl !== '') {
    const img = new Image()
    img.onload = () => {
      if (seq !== drawSeq) return
      drawToCanvas(img, img.naturalWidth || frame.width, img.naturalHeight || frame.height)
    }
    img.src = frame.dataUrl
  }
}

watch(
  [mirrorFrame, canvasRef],
  ([frame, canvas]) => {
    if (frame === null) {
      drawSeq += 1
      return
    }
    if (canvas !== null) {
      void renderFrame(frame).catch(() => undefined)
    }
  },
  { flush: 'post' },
)

onBeforeUnmount(() => {
  drawSeq += 1
})
</script>
