<!-- 浏览历史（设置 › 个人数据）：当前身份历史（搜索 / 日期分组 / 跳转 / 逐条删除 / 加载更多 / 清空）。 -->
<template>
  <div data-testid="history-workspace" class="flex min-h-0 flex-1 flex-col bg-card">
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-card px-4 py-2 text-xs">
      <span class="text-2xs text-text-secondary">
        {{
          searching
            ? `搜索「${historyQuery.trim()}」· 匹配 ${historyEntries.length} 条`
            : `共 ${historyEntries.length} 条${historyHasMore ? '+' : ''}浏览记录`
        }}
      </span>
      <span class="flex-1" />
      <input
        v-model="historyQuery"
        data-testid="history-search-input"
        class="shell-field !mb-0 !h-7 !w-56"
        placeholder="搜索网址或标题"
        @input="onQueryInput"
      />
      <button
        class="shell-btn-danger !h-7"
        data-testid="history-clear"
        :disabled="!searching && historyEntries.length === 0"
        @click="requestClearHistory"
      >
        {{ confirmClear ? '再点一次确认' : '清空历史' }}
      </button>
    </div>

    <HistoryList
      class="min-h-0 flex-1"
      :entries="historyEntries"
      :has-more="historyHasMore"
      :loading="historyLoading"
      :load-error="historyLoadError"
      :searching="searching"
      :reset-key="store.activeSession?.id ?? null"
      :empty-title="emptyTitle"
      :empty-hint="emptyHint"
      @open="openEntry"
      @remove="removeEntry"
      @load-more="loadMoreHistory"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { HistoryEntry } from '../../history-view'
import { useRecords } from '../../composables/useRecords'
import { useShellStore } from '../../store'
import HistoryList from './HistoryList.vue'

const store = useShellStore()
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

function openEntry(entry: HistoryEntry, background: boolean): void {
  openHistoryEntry(entry.url, { background })
}

function removeEntry(entryId: number): void {
  void removeHistoryEntry(entryId)
}

// 身份切换后旧身份的历史不能继续留在页面上：清空查询与列表并重载。
watch(
  () => store.activeSession?.id,
  () => {
    historyQuery.value = ''
    historyEntries.value = []
    historyHasMore.value = false
    confirmClear.value = false
    void loadHistory()
  },
)

watch(
  () => store.ui.historyReloadToken,
  () => {
    void loadHistory()
  },
)

onMounted(() => {
  void loadHistory()
})

onBeforeUnmount(() => {
  if (searchTimer !== null) clearTimeout(searchTimer)
  if (confirmTimer !== null) clearTimeout(confirmTimer)
})
</script>
