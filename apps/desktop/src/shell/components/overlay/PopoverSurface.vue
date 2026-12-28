<!--
  Layer 4 锚定气泡原语（Popover）：
  - 几何由 main 求解并经 OverlayApp 定位；本组件只渲染卡片内容；
  - 点外关闭由 overlay catcher → `ui_pointerDown` 统一处理。
-->
<template>
  <div class="h-full w-full" data-testid="popover-backdrop">
    <div class="shell-popover-card h-full w-full" data-testid="popover-surface">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import { watch } from 'vue'
import type { OverlayAnchorRect } from '@ginko/desktop-contracts'
import { useShellStore } from '../../store'

const props = withDefaults(
  defineProps<{
    surfaceId?: string
    anchor: OverlayAnchorRect
    width?: number
    preferredMaxHeight?: number
  }>(),
  {
    surfaceId: '',
    width: 360,
    preferredMaxHeight: 420,
  },
)

defineEmits<{ close: [] }>()

const store = useShellStore()

watch(
  () => [props.surfaceId, props.width, props.preferredMaxHeight, store.overlayUiScale] as const,
  ([surfaceId, width, height]) => {
    if (surfaceId === '') return
    void store.shellUi('ui_reportSurfaceMetrics', {
      surfaceId,
      intrinsicSize: { width, height },
    })
  },
  { immediate: true },
)
</script>
