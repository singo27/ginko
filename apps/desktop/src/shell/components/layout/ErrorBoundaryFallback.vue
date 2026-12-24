<!--
  局部渲染错误边界兜底卡片（供 App.vue 主工作区与 OverlayApp.vue 浮层共用）：
  - 隔离单个工作区或浮层的渲染异常，保证顶栏、侧栏与其他浮层保持可用；
  - 严格遵循 UI 样式纪律（无局部样式块、仅语义 token + cn()）。
-->
<template>
  <div
    role="alert"
    data-testid="error-boundary-fallback"
    :class="
      cn(
        'flex w-full items-center justify-center bg-card text-text-primary',
        compact ? 'rounded-[12px] border border-border-strong p-5' : 'h-full flex-1 p-6',
      )
    "
  >
    <div
      :class="cn('flex flex-col items-center text-center', compact ? 'max-w-[320px] gap-2.5' : 'max-w-[400px] gap-3')"
    >
      <div
        class="flex h-10 w-10 items-center justify-center rounded-full border border-danger/30 bg-danger/10 text-danger"
        aria-hidden="true"
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      </div>
      <div class="space-y-1">
        <h2 class="text-sm font-semibold text-text-primary">{{ title }}</h2>
        <p class="text-xs leading-5 text-text-secondary">
          {{ description }}
        </p>
        <p
          v-if="message !== ''"
          data-testid="error-boundary-message"
          class="max-h-20 overflow-y-auto rounded-[8px] border border-border-subtle bg-well px-2.5 py-1.5 font-mono text-2xs text-text-muted break-words"
        >
          {{ message }}
        </p>
      </div>
      <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
        <button type="button" data-testid="error-boundary-retry" class="shell-btn-primary" @click="emit('retry')">
          {{ primaryLabel }}
        </button>
        <button
          v-if="secondaryLabel !== ''"
          type="button"
          data-testid="error-boundary-secondary"
          class="shell-btn"
          @click="emit('secondary')"
        >
          {{ secondaryLabel }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { cn } from '../../cn'

withDefaults(
  defineProps<{
    title?: string
    description?: string
    message?: string
    primaryLabel?: string
    secondaryLabel?: string
    compact?: boolean
  }>(),
  {
    title: '当前视图渲染异常',
    description: '局部界面发生意外错误，已记录诊断信息；其余窗口功能仍可正常使用。',
    message: '',
    primaryLabel: '重新加载视图',
    secondaryLabel: '',
    compact: false,
  },
)

const emit = defineEmits<{
  retry: []
  secondary: []
}>()
</script>
