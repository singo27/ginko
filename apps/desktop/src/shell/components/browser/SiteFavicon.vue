<!-- 站点图标（光栅 data:image/*；缺失或解码失败时按场景回退为线性地球或 7px 身份色点）。 -->
<template>
  <img
    v-if="validSrc !== null"
    :src="validSrc"
    alt=""
    draggable="false"
    class="shell-site-favicon"
    @error="broken = true"
  />
  <span v-else-if="fallback === 'dot'" class="shell-tab-dot" />
  <svg
    v-else
    width="13"
    height="13"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    class="shrink-0 text-text-muted"
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="10" />
    <line x1="2" y1="12" x2="22" y2="12" />
    <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
  </svg>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    src?: string | null
    fallback?: 'globe' | 'dot'
  }>(),
  {
    src: null,
    fallback: 'globe',
  },
)

const broken = ref(false)

watch(
  () => props.src,
  () => {
    broken.value = false
  },
)

const RASTER_DATA_URL_PREFIX = /^data:image\/(?:png|jpeg|webp|gif|x-icon|vnd\.microsoft\.icon|bmp);base64,/i

const validSrc = computed(() => {
  if (broken.value) return null
  const value = props.src
  return typeof value === 'string' && RASTER_DATA_URL_PREFIX.test(value) ? value : null
})
</script>
