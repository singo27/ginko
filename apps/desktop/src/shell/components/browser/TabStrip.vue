<!--
  标签栏（browser-shell §1.1、`decisions/0056`）：
  - 嵌入 48px 顶栏，单标签 144→96 × 32、rx=8、gap=6、13px（text-xs）；固定标签 36×32；
  - 取消顶部 2px 身份色横线，改左侧 16px 单槽复用（7px 身份色点 / 12px 旋转加载弧 / Agent 虚线微环）；
  - 激活态（仅浏览态）亮 bg-card + 1px border-subtle + font-semibold；非激活态 bg-control（hover bg-control-hover）；
  - 关闭 × 激活态常驻、非激活态 hover 且宽 ≥112px 时浮现；滚动区左右 16px canvas 渐隐提示；
  - 右侧硬保留 ≥44px 固定拖拽留白区 + Win/Linux WCO 安全区。
-->
<template>
  <nav class="tabstrip app-drag-region flex h-full min-w-0 flex-1 items-center">
    <div class="relative flex h-full min-w-0 items-center overflow-hidden">
      <div
        ref="scrollEl"
        data-testid="tabstrip-scroll"
        role="tablist"
        aria-label="标签栏"
        class="shell-tabstrip-scroll flex h-full min-w-0 items-center gap-1.5 overflow-x-auto"
        @wheel="onWheelScroll"
        @scroll="updateScrollFades"
      >
        <div
          v-for="(tab, index) in tabs"
          :key="tab.tabId"
          :ref="(el) => setTabElement(tab.tabId, el)"
          data-testid="tab"
          role="tab"
          :aria-selected="isBrowseView && tab.active"
          :tabindex="tab.active ? 0 : -1"
          :class="
            cn(
              'shell-tab app-no-drag flex h-8 shrink cursor-pointer items-center text-xs',
              tab.pinned
                ? 'w-9 min-w-[36px] shrink-0 justify-center px-0'
                : 'w-[144px] min-w-[96px] max-w-[144px] gap-1.5 pl-2.5 pr-1.5',
              isBrowseView && tab.active && 'active',
            )
          "
          draggable="true"
          :title="tab.title ? `${tab.title}\n${tab.url}` : tab.url"
          @click="activateTab(tab.tabId)"
          @mousedown.middle.prevent="tab.pinned ? undefined : closeTab(tab.tabId)"
          @keydown="onTabKeydown($event, tab.tabId, index)"
          @dragstart="onDragStart(tab.tabId)"
          @dragover.prevent
          @drop="onDropOnTab(index)"
          @contextmenu.prevent="openTabMenu(tab.tabId)"
        >
          <!-- 左侧 16px 单槽复用：加载旋转弧 / Agent 虚线微环 / 7px 身份色点 -->
          <span class="relative inline-flex h-4 w-4 shrink-0 items-center justify-center">
            <span v-if="tab.loading" class="shell-tab-spinner" />
            <span
              v-else-if="tab.lendStatus === 'active'"
              data-testid="tab-agent-badge"
              class="shell-tab-agent-ring"
              title="Agent 正在操作此标签（悬停右侧可收回）"
            >
              <span class="shell-tab-dot" />
            </span>
            <span
              v-else-if="tab.lendStatus === 'requested'"
              class="h-2 w-2 rounded-full bg-warning"
              title="Agent 申请借用"
            />
            <SiteFavicon v-else :src="tab.faviconUrl" fallback="dot" />
          </span>

          <template v-if="!tab.pinned">
            <span class="min-w-0 flex-1 truncate text-left">{{ tab.title }}</span>

            <button
              v-if="tab.muted"
              class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-muted hover:bg-well hover:text-text-primary"
              title="取消静音"
              data-testid="tab-mute-toggle"
              @click.stop="toggleMute(tab.tabId)"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M11 5L6 9H2v6h4l5 4z" />
                <line x1="23" y1="9" x2="17" y2="15" />
                <line x1="17" y1="9" x2="23" y2="15" />
              </svg>
            </button>

            <span
              v-if="tab.lastReadBy && readHintClock - tab.lastReadBy.at < READ_TAB_HINT_MS"
              data-testid="tab-read-hint"
              class="shrink-0 rounded bg-well px-1 text-2xs font-medium text-warning-ink"
              :title="`已被 ${tab.lastReadBy.clientName} 读取`"
            >
              已读
            </span>

            <button
              v-if="(isBrowseView && tab.active) || !compactInactiveClose"
              data-testid="tab-close-button"
              class="shell-tab-close shrink-0"
              title="关闭标签"
              aria-label="关闭标签"
              @click.stop="closeTab(tab.tabId)"
            >
              <svg
                width="11"
                height="11"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.2"
                stroke-linecap="round"
              >
                <line x1="6" y1="6" x2="18" y2="18" />
                <line x1="18" y1="6" x2="6" y2="18" />
              </svg>
            </button>
          </template>
        </div>
      </div>

      <!-- 横向滚动左右 16px canvas 渐隐提示 -->
      <div
        v-if="canScrollLeft"
        class="shell-tabstrip-fade-left pointer-events-none absolute inset-y-0 left-0 w-4"
        aria-hidden="true"
      />
      <div
        v-if="canScrollRight"
        class="shell-tabstrip-fade-right pointer-events-none absolute inset-y-0 right-0 w-4"
        aria-hidden="true"
      />
    </div>

    <button
      data-testid="new-tab-button"
      class="app-no-drag ml-1 flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] text-base leading-none text-text-secondary transition-colors hover:bg-control-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-35"
      :disabled="atTabCapacity"
      aria-label="新建标签"
      :title="atTabCapacity ? `当前身份可见标签已达上限（${maxVisibleTabsPerSession}）` : '新建标签（Cmd/Ctrl+T）'"
      @click="newTab"
    >
      +
    </button>

    <!-- 无边框窗口固定拖拽留白区：即便开满 50 个标签也始终保底 ≥44px 拖拽带 -->
    <div data-testid="tabstrip-drag-spacer" class="app-drag-region h-full min-w-[44px] flex-1" />

    <div
      v-if="controlsInset !== null"
      data-testid="window-controls-spacer"
      class="app-no-drag window-controls-spacer"
      :style="{ width: `${controlsInset}px` }"
    />
  </nav>
</template>

<script setup lang="ts">
import { type ComponentPublicInstance, computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { cn } from '../../cn'
import { READ_TAB_HINT_MS, useTabs } from '../../composables/useTabs'
import { useShellStore } from '../../store'
import SiteFavicon from './SiteFavicon.vue'

const store = useShellStore()
const isBrowseView = computed(() => store.ui.rightView === 'session')
const { controlsInset } = defineProps<{ controlsInset: number | null }>()
const {
  tabs,
  activeTab,
  maxVisibleTabsPerSession,
  atTabCapacity,
  readHintClock,
  activateTab,
  closeTab,
  newTab,
  onDragStart,
  onDropOnTab,
  openTabMenu,
} = useTabs()

const scrollEl = ref<HTMLElement | null>(null)
const canScrollLeft = ref(false)
const canScrollRight = ref(false)
const compactInactiveClose = ref(false)
let resizeObserver: ResizeObserver | null = null

async function toggleMute(tabId: string): Promise<void> {
  await store.invoke('tab.toggleMute', { tabId })
}

const tabEls = new Map<string, HTMLElement>()

function setTabElement(tabId: string, el: Element | ComponentPublicInstance | null): void {
  if (el instanceof HTMLElement) tabEls.set(tabId, el)
  else tabEls.delete(tabId)
}

function updateScrollFades(): void {
  const el = scrollEl.value
  if (el === null) return
  canScrollLeft.value = el.scrollLeft > 2
  canScrollRight.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
  const firstUnpinned = tabs.value.find((item) => !item.pinned)
  if (firstUnpinned !== undefined) {
    const tabEl = tabEls.get(firstUnpinned.tabId)
    if (tabEl !== undefined) {
      compactInactiveClose.value = tabEl.getBoundingClientRect().width < 112
    }
  } else {
    compactInactiveClose.value = false
  }
}

/** 标签条的键盘可达性：Tab 进入、方向键换标签、Enter/Space 激活。 */
async function onTabKeydown(event: KeyboardEvent, tabId: string, index: number): Promise<void> {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    await activateTab(tabId)
    return
  }
  const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
  if (delta === 0) return
  event.preventDefault()
  const list = tabs.value
  const next = list[(index + delta + list.length) % list.length]
  if (next === undefined) return
  await activateTab(next.tabId)
  await nextTick()
  tabEls.get(next.tabId)?.focus()
}

function onWheelScroll(event: WheelEvent): void {
  const container = scrollEl.value
  if (container === null) return
  if (container.scrollWidth <= container.clientWidth) return
  if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
    event.preventDefault()
    container.scrollLeft += event.deltaY
    updateScrollFades()
  }
}

onMounted(() => {
  resizeObserver = new ResizeObserver(updateScrollFades)
  if (scrollEl.value !== null) resizeObserver.observe(scrollEl.value)
  void nextTick(updateScrollFades)
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
})

watch(
  () => tabs.value.length,
  async () => {
    await nextTick()
    updateScrollFades()
  },
)

watch(
  () => activeTab.value?.tabId,
  async (tabId) => {
    if (tabId === undefined) return
    await nextTick()
    tabEls.get(tabId)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    updateScrollFades()
  },
)
</script>
