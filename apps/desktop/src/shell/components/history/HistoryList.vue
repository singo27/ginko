<!-- 浏览历史共享列表：按天折叠 / 定高虚拟滚动 / 触底无限续载 / 跳转 / 逐条删除（气泡与设置分栏共用）。 -->
<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <div ref="scrollRef" class="min-h-0 flex-1 overflow-y-auto px-2 pb-2" @scroll="onScroll">
      <div v-if="entries.length > 0" class="relative w-full" :style="virtualSpacerStyle">
        <div class="w-full" :style="virtualWindowStyle">
          <template v-for="item in virtualWindow.visibleItems" :key="item.key">
            <button
              v-if="item.data.kind === 'day'"
              type="button"
              data-testid="history-day-header"
              class="flex h-8 w-full items-center gap-1.5 bg-card px-2 text-left text-2xs font-medium text-text-muted hover:text-text-primary"
              @click="toggleDay(item.data.key)"
            >
              <span class="inline-block w-3 text-center">{{ item.data.collapsed ? '▸' : '▾' }}</span>
              <span>{{ item.data.label }} · {{ item.data.count }} 条</span>
            </button>
            <div
              v-else
              class="group flex h-12 items-center gap-1 rounded hover:bg-well"
              @contextmenu.prevent.stop="openRowMenu(item.data.entry)"
            >
              <button
                data-testid="history-row"
                class="flex min-w-0 flex-1 flex-col items-start gap-0.5 px-2 py-1.5 text-left"
                @click="emit('open', item.data.entry, $event.metaKey || $event.ctrlKey)"
                @mousedown.middle.prevent
                @auxclick.middle.prevent="emit('open', item.data.entry, true)"
              >
                <span class="w-full truncate text-xs">{{ item.data.entry.title || item.data.entry.url }}</span>
                <span class="w-full truncate text-2xs text-text-muted">
                  {{ item.data.entry.url }} · {{ formatClock(item.data.entry.visitedAt) }}
                </span>
              </button>
              <button
                data-testid="history-remove"
                class="shrink-0 px-2 text-2xs text-danger opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
                title="删除这条历史"
                @click="emit('remove', item.data.entry.id)"
              >
                删除
              </button>
            </div>
          </template>
        </div>
      </div>

      <div v-if="entries.length === 0" data-testid="history-empty" class="py-8 text-center text-xs text-text-muted">
        <p>{{ emptyTitle }}</p>
        <p v-if="emptyHint !== ''" class="mt-1 text-2xs">{{ emptyHint }}</p>
      </div>

      <div ref="sentinelRef" class="py-2 text-center">
        <button
          v-if="loadError"
          type="button"
          data-testid="history-retry"
          class="text-2xs text-danger hover:underline"
          @click="emit('loadMore')"
        >
          加载失败，点击重试
        </button>
        <button
          v-else-if="hasMore"
          type="button"
          data-testid="history-load-more"
          class="text-2xs text-accent hover:underline disabled:opacity-50"
          :disabled="loading"
          @click="emit('loadMore')"
        >
          {{ loading ? '加载中…' : '加载更多' }}
        </button>
        <span v-else-if="entries.length > 0" class="text-2xs text-text-muted">已显示全部历史</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { formatClock } from '../../format'
import { flattenHistoryRows, groupHistoryByDay, type FlattenedHistoryRow, type HistoryEntry } from '../../history-view'
import { useShellStore } from '../../store'
import { computeVirtualWindow, type VirtualItem } from '../../virtual-list'

const props = withDefaults(
  defineProps<{
    entries: HistoryEntry[]
    surface?: 'manager' | 'popover'
    hasMore?: boolean
    loading?: boolean
    loadError?: boolean
    searching?: boolean
    resetKey?: string | null
    emptyTitle?: string
    emptyHint?: string
  }>(),
  {
    surface: 'manager',
    hasMore: false,
    loading: false,
    loadError: false,
    searching: false,
    resetKey: null,
    emptyTitle: '暂无浏览历史。',
    emptyHint: '',
  },
)

const emit = defineEmits<{
  open: [entry: HistoryEntry, background: boolean]
  remove: [entryId: number]
  loadMore: []
}>()

const store = useShellStore()

function openRowMenu(entry: HistoryEntry): void {
  void store.shellUi('history_showMenu', {
    entryId: entry.id,
    url: entry.url,
    title: entry.title,
    surface: props.surface,
  })
}

const scrollRef = ref<HTMLElement | null>(null)
const sentinelRef = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportHeight = ref(400)
const collapsedDays = ref<Set<string>>(new Set())

let resizeObserver: ResizeObserver | null = null
let intersectionObserver: IntersectionObserver | null = null

const groups = computed(() => groupHistoryByDay(props.entries))
const flattenedRows = computed(() => flattenHistoryRows(groups.value, collapsedDays.value, props.searching))

const virtualItems = computed<Array<VirtualItem<FlattenedHistoryRow>>>(() =>
  flattenedRows.value.map((row) => ({
    key: row.kind === 'day' ? `day:${row.key}` : `entry:${row.entry.id}`,
    height: row.height,
    data: row,
  })),
)

const virtualWindow = computed(() => computeVirtualWindow(virtualItems.value, scrollTop.value, viewportHeight.value, 8))

const virtualSpacerStyle = computed(() => ({
  height: `${virtualWindow.value.totalHeight}px`,
}))

const virtualWindowStyle = computed(() => ({
  transform: `translateY(${virtualWindow.value.offsetY}px)`,
}))

function toggleDay(dayKey: string): void {
  if (props.searching) return
  const next = new Set(collapsedDays.value)
  if (next.has(dayKey)) next.delete(dayKey)
  else next.add(dayKey)
  collapsedDays.value = next
}

function onScroll(): void {
  const el = scrollRef.value
  if (el !== null) scrollTop.value = el.scrollTop
}

function measureViewport(): void {
  const el = scrollRef.value
  if (el === null) return
  if (el.clientHeight > 0) viewportHeight.value = el.clientHeight
}

function maybeTriggerLoadMore(isIntersecting: boolean): void {
  if (!isIntersecting) return
  if (!props.hasMore || props.loading || props.loadError) return
  emit('loadMore')
}

watch(
  () => props.resetKey,
  () => {
    collapsedDays.value = new Set()
    scrollTop.value = 0
    if (scrollRef.value !== null) scrollRef.value.scrollTop = 0
  },
)

onMounted(() => {
  measureViewport()
  if (typeof ResizeObserver !== 'undefined' && scrollRef.value !== null) {
    resizeObserver = new ResizeObserver(measureViewport)
    resizeObserver.observe(scrollRef.value)
  }
  if (typeof IntersectionObserver !== 'undefined' && sentinelRef.value !== null && scrollRef.value !== null) {
    intersectionObserver = new IntersectionObserver(
      (records) => {
        for (const rec of records) maybeTriggerLoadMore(rec.isIntersecting)
      },
      { root: scrollRef.value, rootMargin: '0px 0px 240px 0px' },
    )
    intersectionObserver.observe(sentinelRef.value)
  }
  void nextTick(measureViewport)
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  intersectionObserver?.disconnect()
})
</script>
