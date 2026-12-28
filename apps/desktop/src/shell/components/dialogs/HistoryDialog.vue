<!-- 浏览历史锚定气泡（Layer 4 Popover：复用共享历史列表，页脚跳转设置 › 浏览历史）。 -->
<template>
  <PopoverSurface
    :surface-id="surface.surfaceId"
    :anchor="anchor"
    :width="400"
    :preferred-max-height="460"
    @close="closeOverlayPanel('history')"
  >
    <div data-testid="history-popover" class="flex min-h-0 flex-1 flex-col">
      <div class="mb-2 flex items-center justify-between">
        <span class="text-xs font-semibold">浏览历史 · {{ activeSession?.name ?? '' }}</span>
        <button class="shell-nav-btn" title="关闭（Esc）" @click="closeOverlayPanel('history')">×</button>
      </div>
      <input
        v-model="historyQuery"
        data-testid="history-search-input"
        class="shell-field !mb-2 !h-7 !text-xs"
        placeholder="搜索历史"
        @input="onQueryInput"
      />
      <HistoryList
        class="min-h-0 flex-1"
        surface="popover"
        :entries="historyEntries"
        :has-more="historyHasMore"
        :loading="historyLoading"
        :load-error="historyLoadError"
        :searching="searching"
        :reset-key="activeSession?.id ?? null"
        :empty-title="emptyTitle"
        :empty-hint="emptyHint"
        @open="openEntry"
        @remove="removeEntry"
        @load-more="loadMoreHistory"
      />
      <div class="mt-2 flex items-center justify-between border-t border-border-subtle pt-2 text-2xs">
        <button
          data-testid="history-clear"
          class="hover:underline"
          :class="confirmClear ? 'font-semibold text-danger' : 'text-danger/80'"
          @click="requestClearHistory"
        >
          {{ confirmClear ? '再点一次确认' : '清空历史' }}
        </button>
        <button data-testid="history-open-page" class="text-accent hover:underline" @click="openAllHistory">
          全部历史 →
        </button>
      </div>
    </div>
  </PopoverSurface>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { OverlayAnchorRect, SurfaceSpec } from '@ginko/desktop-contracts'
import type { HistoryEntry } from '../../history-view'
import { useRecords } from '../../composables/useRecords'
import { useShellStore } from '../../store'
import HistoryList from '../history/HistoryList.vue'
import PopoverSurface from '../overlay/PopoverSurface.vue'

const props = defineProps<{ surface: SurfaceSpec }>()
const anchor = computed<OverlayAnchorRect>(() =>
  props.surface.geometry.kind === 'anchored' ? props.surface.geometry.anchor : { x: 0, y: 0, width: 0, height: 0 },
)

const store = useShellStore()
const activeSession = computed(() => store.activeSession)
const {
  historyQuery,
  historyEntries,
  historyHasMore,
  historyLoading,
  historyLoadError,
  loadHistory,
  loadMoreHistory,
  removeHistoryEntry,
  openHistoryEntry,
  clearCurrentHistory,
  closeOverlayPanel,
} = useRecords()

const searching = computed(() => historyQuery.value.trim() !== '')
const emptyTitle = computed(() => (searching.value ? '没有匹配的浏览历史。' : '暂无浏览历史。'))
const emptyHint = computed(() => (searching.value ? '换个关键词试试。' : ''))

// 每敲一个键都同步跑一次全表扫描会阻塞主进程；150ms 去抖足够跟手（请求序号已在 composable 内处理）。
let searchTimer: ReturnType<typeof setTimeout> | null = null
function onQueryInput(): void {
  if (searchTimer !== null) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchTimer = null
    void loadHistory()
  }, 150)
}

function openEntry(entry: HistoryEntry, background: boolean): void {
  openHistoryEntry(entry.url, { background })
}

function removeEntry(entryId: number): void {
  void removeHistoryEntry(entryId)
}

async function openAllHistory(): Promise<void> {
  await store.openPersonalDataSection('history')
}

// 一键不可撤销的清空必须二次确认：第一次点变文案，3 秒内再点才执行。
const confirmClear = ref(false)
let confirmTimer: ReturnType<typeof setTimeout> | null = null

function requestClearHistory(): void {
  if (!confirmClear.value) {
    confirmClear.value = true
    if (confirmTimer !== null) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => {
      confirmClear.value = false
      confirmTimer = null
    }, 3000)
    return
  }
  if (confirmTimer !== null) clearTimeout(confirmTimer)
  confirmTimer = null
  confirmClear.value = false
  void clearCurrentHistory()
}

onMounted(() => {
  void loadHistory()
})

watch(
  () => store.ui.historyReloadToken,
  () => {
    void loadHistory()
  },
)

onBeforeUnmount(() => {
  if (searchTimer !== null) clearTimeout(searchTimer)
  if (confirmTimer !== null) clearTimeout(confirmTimer)
})
</script>
