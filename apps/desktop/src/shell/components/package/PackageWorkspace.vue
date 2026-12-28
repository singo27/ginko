<!--
  平台包独立工作台视口承载占位：
  - 占满整张 `main-card`（零冗余宿主 52px 页头）；
  - 职责与 `PageViewport.vue` 同构：仅测量视口矩形同步上报 `layout_reportViewport`，
    真正的插件 UI 由原生 `PluginWebContentsView`（Layer 1，`ginko-pkg://<id>/`）同心圆角盖在本占位之上；
  - 侧栏展开/收起过渡期间临时承载 1:1 左上贴合的插件视口快照桥接。
-->
<template>
  <main
    v-if="activePackage !== null"
    data-testid="package-standalone-page"
    class="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-card"
  >
    <div ref="root" class="shell-page-viewport">
      <img
        v-if="store.ui.viewportSnapshotUrl !== null"
        :src="store.ui.viewportSnapshotUrl"
        alt=""
        aria-hidden="true"
        draggable="false"
        class="shell-viewport-bridge-img"
      />
    </div>
  </main>
</template>

<script setup lang="ts">
import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import type { ViewportRect } from '@ginko/desktop-contracts'
import { usePackages } from '../../composables/usePackages'
import { useShellStore } from '../../store'

const store = useShellStore()
const { activePackage } = usePackages()
const root = ref<HTMLElement | null>(null)

let observer: ResizeObserver | null = null
let raf = 0
let active = false

function measure(): ViewportRect | null {
  const element = root.value
  if (element === null) return null
  const rect = element.getBoundingClientRect()
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

function currentScaleEpoch(): number | undefined {
  const winEpoch = (window as Window & { __ginkoScaleEpoch?: unknown }).__ginkoScaleEpoch
  const snapEpoch = store.snapshot?.window.scaleEpoch
  const a = typeof winEpoch === 'number' && Number.isFinite(winEpoch) ? Math.trunc(winEpoch) : -1
  const b = typeof snapEpoch === 'number' && Number.isFinite(snapEpoch) ? Math.trunc(snapEpoch) : -1
  const max = Math.max(a, b)
  return max >= 0 ? max : undefined
}

function report(): void {
  if (!active || store.ui.sidebarBridging) return
  const rect = measure()
  if (rect === null) return
  const scaleEpoch = currentScaleEpoch()
  void store.shellUi('layout_reportViewport', { rect, ...(scaleEpoch !== undefined ? { scaleEpoch } : {}) })
}

function scheduleReport(): void {
  if (!active || store.ui.sidebarBridging) return
  cancelAnimationFrame(raf)
  raf = requestAnimationFrame(report)
}

function attachMeasurer(): void {
  active = true
  store.registerViewportMeasurer(measure)
  report()
  observer?.disconnect()
  observer = new ResizeObserver(scheduleReport)
  if (root.value !== null) observer.observe(root.value)
  window.addEventListener('resize', scheduleReport)
}

function detachMeasurer(): void {
  if (!active && observer === null) return
  active = false
  store.abortSidebarBridge()
  store.registerViewportMeasurer(null, measure)
  observer?.disconnect()
  observer = null
  window.removeEventListener('resize', scheduleReport)
  cancelAnimationFrame(raf)
}

watch(
  () => root.value,
  (el) => {
    if (!active) return
    observer?.disconnect()
    if (el !== null) {
      observer = new ResizeObserver(scheduleReport)
      observer.observe(el)
      report()
    }
  },
)

watch(
  () => [store.ui.rightView, store.ui.activePackageId] as const,
  ([rightView, pkgId], [prevView, prevPkg]) => {
    if (!store.ui.sidebarBridging && store.ui.viewportSnapshotUrl === null) return
    if (rightView !== 'package' || rightView !== prevView || pkgId !== prevPkg) {
      store.abortSidebarBridge()
    }
  },
)

onMounted(attachMeasurer)
onActivated(attachMeasurer)
onDeactivated(detachMeasurer)
onBeforeUnmount(detachMeasurer)
</script>
