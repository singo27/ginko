<!--
  主内容承载占位：只负责测量矩形并上报 main（browser-shell §1.2 的唯一几何来源）。
  真正的网页是原生 WebContentsView，盖在本占位之上；侧栏展开/收起过渡期间临时承载
  1:1 左上贴合的网页快照，结束后交回原生视图并仅触发一次 resize。
-->
<template>
  <div ref="root" class="shell-page-viewport">
    <img
      v-if="store.ui.viewportSnapshotUrl !== null"
      :src="store.ui.viewportSnapshotUrl"
      alt=""
      aria-hidden="true"
      draggable="false"
      class="shell-viewport-bridge-img"
    />
    <div
      v-if="dockedDevTools !== null"
      data-testid="devtools-split-handle"
      role="separator"
      :aria-orientation="dockedDevTools.dock === 'right' ? 'vertical' : 'horizontal'"
      :title="dockedDevTools.dock === 'right' ? '拖动调整开发者工具宽度' : '拖动调整开发者工具高度'"
      :class="
        dockedDevTools.dock === 'right'
          ? 'absolute inset-y-0 z-10 w-[6px] cursor-col-resize bg-border-subtle/70 transition-colors hover:bg-accent/60'
          : 'absolute inset-x-0 z-10 h-[6px] cursor-row-resize bg-border-subtle/70 transition-colors hover:bg-accent/60'
      "
      :style="splitHandleStyle"
      @pointerdown.prevent="startSplitDrag"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ViewportRect } from '@ginko/desktop-contracts'
import { useShellStore } from '../../store'

const DEVTOOLS_SPLIT_GAP_PX = 6
const DEVTOOLS_MIN_RIGHT_PX = 240
const DEVTOOLS_MIN_BOTTOM_PX = 160
const DEVTOOLS_MAX_SIZE_PX = 1600

const store = useShellStore()
const root = ref<HTMLElement | null>(null)
let observer: ResizeObserver | null = null
let raf = 0
let dragRaf = 0
let dragPendingSize: number | null = null
let dragLastSentSize: number | null = null
let cleanupDrag: (() => void) | null = null

const uiScale = computed(() => {
  const raw = store.snapshot?.app.preferences.uiScale ?? 1
  return Number.isFinite(raw) && raw > 0 ? raw : 1
})

const dockedDevTools = computed(() => {
  const dt = store.snapshot?.window.devTools
  if (dt === undefined || !dt.open || dt.dock === 'detach') return null
  if (store.ui.rightView !== 'session' || store.snapshot?.window.mirroringTabId !== null) return null
  if (store.ui.sidebarBridging || store.ui.viewportSnapshotUrl !== null) return null
  const applied = dt.appliedSizePx ?? dt.sizePx
  if (applied <= 0) return null
  return { ...dt, appliedSizePx: applied }
})

const splitHandleStyle = computed(() => {
  const dt = dockedDevTools.value
  if (dt === null) return {}
  const scale = uiScale.value
  const offsetCss = dt.appliedSizePx / scale
  const gapCss = DEVTOOLS_SPLIT_GAP_PX / scale
  if (dt.dock === 'right') {
    return { right: `${offsetCss}px`, width: `${gapCss}px` }
  }
  return { bottom: `${offsetCss}px`, height: `${gapCss}px` }
})

function flushSplitResize(commit = false): void {
  dragRaf = 0
  const next = dragPendingSize ?? (commit ? dragLastSentSize : null)
  dragPendingSize = null
  if (next === null) return
  dragLastSentSize = commit ? null : next
  void store.shellUi('devtools_resize', { sizePx: next, ...(commit ? { commit: true } : {}) })
}

function startSplitDrag(event: PointerEvent): void {
  const dt = dockedDevTools.value
  const el = root.value
  if (dt === null || el === null) return
  cleanupDrag?.()
  dragLastSentSize = null
  const dock = dt.dock
  const handle = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  const pointerId = event.pointerId
  try {
    handle?.setPointerCapture(pointerId)
  } catch {
    // 某些模拟事件无有效 pointerId，回退 window 监听
  }
  const onMove = (moveEvent: PointerEvent) => {
    const scale = uiScale.value
    const rect = el.getBoundingClientRect()
    const rawCss =
      dock === 'right'
        ? rect.right - moveEvent.clientX - DEVTOOLS_SPLIT_GAP_PX / (2 * scale)
        : rect.bottom - moveEvent.clientY - DEVTOOLS_SPLIT_GAP_PX / (2 * scale)
    const minDip = dock === 'bottom' ? DEVTOOLS_MIN_BOTTOM_PX : DEVTOOLS_MIN_RIGHT_PX
    dragPendingSize = Math.max(minDip, Math.min(DEVTOOLS_MAX_SIZE_PX, Math.round(rawCss * scale)))
    if (dragRaf === 0) dragRaf = requestAnimationFrame(() => flushSplitResize(false))
  }
  const finish = () => {
    cleanupDrag = null
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', finish)
    window.removeEventListener('pointercancel', finish)
    window.removeEventListener('blur', finish)
    try {
      if (handle?.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
    } catch {
      // 忽略释放失败
    }
    if (dragRaf !== 0) {
      cancelAnimationFrame(dragRaf)
      dragRaf = 0
    }
    flushSplitResize(true)
  }
  cleanupDrag = finish
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', finish)
  window.addEventListener('pointercancel', finish)
  window.addEventListener('blur', finish)
}

function measure(): ViewportRect | null {
  const element = root.value
  if (element === null) return null
  const rect = element.getBoundingClientRect()
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

/** 仅信任主进程在 `setZoomFactor` 后注入的 `window.__ginkoScaleEpoch`（严禁混用同步投影的 `snapshot.window.scaleEpoch` 以防竞态）。 */
function currentScaleEpoch(): number {
  const winEpoch = (window as Window & { __ginkoScaleEpoch?: unknown }).__ginkoScaleEpoch
  return typeof winEpoch === 'number' && Number.isFinite(winEpoch) && winEpoch >= 0 ? Math.trunc(winEpoch) : 0
}

function report(): void {
  if (store.ui.sidebarBridging) return
  const rect = measure()
  if (rect === null) return
  void store.shellUi('layout_reportViewport', { rect, scaleEpoch: currentScaleEpoch() })
}

function scheduleReport(): void {
  if (store.ui.sidebarBridging) return
  cancelAnimationFrame(raf)
  raf = requestAnimationFrame(report)
}

watch(
  () =>
    [
      store.ui.rightView,
      store.activeTab?.tabId ?? null,
      (store.snapshot?.window.mirroringTabId ?? null) !== null,
    ] as const,
  ([rightView, tabId, mirroring], [prevView, prevTabId, prevMirroring]) => {
    if (!store.ui.sidebarBridging && store.ui.viewportSnapshotUrl === null) return
    if (
      rightView !== 'session' ||
      mirroring ||
      tabId !== prevTabId ||
      rightView !== prevView ||
      mirroring !== prevMirroring
    ) {
      store.abortSidebarBridge()
    }
  },
)

onMounted(() => {
  store.registerViewportMeasurer(measure)
  // 首帧必须同步测量并立即上报：等 rAF 会晚于 main 的显窗判定，造成首屏跳变。
  report()
  observer = new ResizeObserver(scheduleReport)
  if (root.value !== null) observer.observe(root.value)
  window.addEventListener('resize', scheduleReport)
})

onBeforeUnmount(() => {
  cleanupDrag?.()
  cancelAnimationFrame(dragRaf)
  store.abortSidebarBridge()
  store.registerViewportMeasurer(null, measure)
  observer?.disconnect()
  window.removeEventListener('resize', scheduleReport)
  cancelAnimationFrame(raf)
})
</script>
