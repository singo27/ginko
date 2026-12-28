<!--
  右上非模态悬浮查找胶囊（Layer 4 `find`，`decisions/0056`）：
  - 浮于视口右上角（310×40、rx=10、bg-card + 1px border-strong + --shadow-popover），无 catcher；
  - 打开时不挤压 PageViewport（0 像素抖动），胶囊外网页仍可直接滚轮滚动与点击；
  - 若悬浮收件箱同开，由 planWindowViews 自动将收件箱下移 8px 共处紧凑右上 hull。
-->
<template>
  <div data-testid="find-floating" class="shell-floating-find">
    <input
      ref="findInput"
      v-model="findQuery"
      data-testid="find-input"
      class="min-w-0 flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-muted"
      placeholder="页内查找"
      @input="onFindInput"
      @keydown.enter="onImeSafeEnter($event, (e) => void onFindEnter(e.shiftKey))"
      @keydown.esc="onImeSafeEscape($event, () => void stopFind())"
    />
    <span v-if="findHint !== ''" data-testid="find-count" class="shrink-0 pr-1 text-2xs tabular-nums text-text-muted">
      {{ findHint }}
    </span>
    <div class="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        class="shell-nav-btn !h-6 !w-6"
        title="上一处（Shift+Enter）"
        aria-label="上一处"
        @click="onFindEnter(true)"
      >
        ↑
      </button>
      <button
        type="button"
        class="shell-nav-btn !h-6 !w-6"
        title="下一处（Enter）"
        aria-label="下一处"
        @click="onFindEnter(false)"
      >
        ↓
      </button>
      <button
        type="button"
        data-testid="find-close"
        class="shell-nav-btn !h-6 !w-6"
        title="关闭（Esc）"
        aria-label="关闭查找"
        @click="stopFind"
      >
        ×
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, watch } from 'vue'
import type { SurfaceSpec } from '@ginko/desktop-contracts'
import { onImeSafeEnter, onImeSafeEscape } from '../../ime'
import { useNavigation } from '../../composables/useNavigation'

defineProps<{ surface: SurfaceSpec }>()

const { find, findInput, findQuery, onFindInput, onFindEnter, stopFind } = useNavigation()

const findHint = computed(() => {
  if (find.value.query.trim() === '') return ''
  if (find.value.matches === 0) return '无匹配'
  return `${find.value.activeMatchOrdinal} / ${find.value.matches}`
})

// 外部（如 find_start 带初始词）更新 query 时同步输入框，同时避免打断用户连续键入。
watch(
  () => find.value.query,
  (query) => {
    if (document.activeElement !== findInput.value && query !== findQuery.value) {
      findQuery.value = query
    }
  },
)

onMounted(() => {
  findQuery.value = find.value.query
  void nextTick(() => {
    findInput.value?.focus()
    findInput.value?.select()
  })
})
</script>
