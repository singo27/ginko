<!--
  按身份隔离的静态书签栏（默认关闭，`decisions/0056` 主卡片内唯一可选布局行）：
  高度 30px（px-3 pb-1），共享 card 底面、底 1px border-subtle 分割线；只渲染 toolbar 根一级，文件夹走 main 原生递归菜单。
-->
<template>
  <nav
    v-if="preferences.bookmarkBarVisible"
    ref="barRef"
    data-testid="bookmark-bar"
    class="shell-bookmark-scroll flex h-[30px] shrink-0 items-center gap-1 overflow-x-auto border-b border-border-subtle bg-card px-3 pb-1"
    @wheel="onWheelScroll"
  >
    <template v-for="node in globalToolbarNodes" :key="node.bookmarkId">
      <button
        v-if="node.kind === 'url'"
        class="flex h-6 max-w-[200px] shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-xs text-text-secondary transition-colors hover:bg-well hover:text-text-primary"
        :title="`${node.url ?? ''}（全局 · Cmd/Ctrl+点击后台打开）`"
        data-testid="bookmark-bar-global-item"
        @click="openBarBookmark(node, $event)"
      >
        <span class="inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
          <SiteFavicon :src="faviconForUrl(node.url)" fallback="globe" />
        </span>
        <span class="truncate">{{ node.title }}</span>
      </button>
      <button
        v-else
        class="flex h-6 max-w-[200px] shrink-0 items-center gap-1 rounded-[6px] px-2 text-xs text-text-secondary transition-colors hover:bg-well hover:text-text-primary"
        :title="`${node.title}（全局文件夹）`"
        data-testid="bookmark-bar-global-folder"
        @click="openFolderMenu(node, $event)"
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          class="shrink-0 text-text-muted"
          aria-hidden="true"
        >
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
        <span class="truncate">{{ node.title }}</span>
        <span class="text-text-muted">▾</span>
      </button>
    </template>

    <span
      v-if="globalToolbarNodes.length > 0 && sessionToolbarNodes.length > 0"
      data-testid="bookmark-bar-separator"
      class="mx-1 h-3.5 w-px shrink-0 bg-border-subtle"
      aria-hidden="true"
    />

    <template v-if="sessionToolbarNodes.length > 0">
      <span
        v-if="activeSession !== null"
        data-testid="bookmark-bar-session-dot"
        :class="cn('shell-identity-dot mx-0.5 h-1.5 w-1.5 shrink-0 rounded-full', identityClass(activeSession.color))"
        :title="`当前身份专属：${activeSession.name}`"
        aria-hidden="true"
      />
      <template v-for="node in sessionToolbarNodes" :key="node.bookmarkId">
        <button
          v-if="node.kind === 'url'"
          class="flex h-6 max-w-[200px] shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-xs text-text-secondary transition-colors hover:bg-well hover:text-text-primary"
          :title="`${node.url ?? ''}（Cmd/Ctrl+点击后台打开）`"
          data-testid="bookmark-bar-session-item"
          @click="openBarBookmark(node, $event)"
        >
          <span class="inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
            <SiteFavicon :src="faviconForUrl(node.url)" fallback="globe" />
          </span>
          <span class="truncate">{{ node.title }}</span>
        </button>
        <button
          v-else
          class="flex h-6 max-w-[200px] shrink-0 items-center gap-1 rounded-[6px] px-2 text-xs text-text-secondary transition-colors hover:bg-well hover:text-text-primary"
          :title="node.title"
          data-testid="bookmark-bar-session-folder"
          @click="openFolderMenu(node, $event)"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            class="shrink-0 text-text-muted"
            aria-hidden="true"
          >
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <span class="truncate">{{ node.title }}</span>
          <span class="text-text-muted">▾</span>
        </button>
      </template>
    </template>

    <span v-if="globalToolbarNodes.length === 0 && sessionToolbarNodes.length === 0" class="text-xs text-text-muted">
      暂无书签
    </span>
    <button
      v-if="overflowing"
      data-testid="bookmark-overflow"
      class="ml-auto flex h-6 shrink-0 items-center rounded-[6px] px-2 text-xs text-text-secondary hover:bg-well hover:text-text-primary"
      title="更多书签（打开书签管理器）"
      @click="openManager"
    >
      »
    </button>
  </nav>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { BookmarkNodeView } from '@ginko/contracts'
import { cn } from '../../cn'
import { identityClass } from '../../identity'
import { useNavigation } from '../../composables/useNavigation'
import { useRecords } from '../../composables/useRecords'
import { useShellStore } from '../../store'
import SiteFavicon from './SiteFavicon.vue'

const store = useShellStore()
const activeSession = computed(() => store.activeSession)
const { preferences, openBookmark } = useNavigation()
const { globalBookmarkNodes, sessionBookmarkNodes, faviconForUrl, loadBookmarkTree } = useRecords()
const barRef = ref<HTMLElement | null>(null)
const overflowing = ref(false)
let observer: ResizeObserver | null = null

const globalToolbarNodes = computed(() =>
  globalBookmarkNodes.value
    .filter((node) => node.root === 'toolbar' && node.parentId === '')
    .sort((left, right) => left.position - right.position),
)

const sessionToolbarNodes = computed(() =>
  sessionBookmarkNodes.value
    .filter((node) => node.root === 'toolbar' && node.parentId === '')
    .sort((left, right) => left.position - right.position),
)

const toolbarNodes = computed(() => [...globalToolbarNodes.value, ...sessionToolbarNodes.value])

function onWheelScroll(event: WheelEvent): void {
  const element = barRef.value
  if (element === null || element.scrollWidth <= element.clientWidth) return
  if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
    event.preventDefault()
    element.scrollLeft += event.deltaY
  }
}

function openBarBookmark(node: BookmarkNodeView, event: MouseEvent): void {
  const url = node.url ?? ''
  if (url === '') return
  // Cmd/Ctrl+点击 = 后台新标签，与网页链接的行为一致。
  if (event.metaKey || event.ctrlKey) {
    void store.invoke('tab.open', { url, activate: false })
    return
  }
  openBookmark(url)
}

function measure(): void {
  const element = barRef.value
  if (element === null) return
  overflowing.value = element.scrollWidth > element.clientWidth + 1
}

function openFolderMenu(node: BookmarkNodeView, event: MouseEvent): void {
  const target = event.currentTarget as HTMLElement | null
  const rect = target?.getBoundingClientRect()
  void store.invoke('bookmark.openFolderMenu', {
    bookmarkId: node.bookmarkId,
    x: rect !== undefined ? Math.round(rect.left) : Math.round(event.clientX),
    y: rect !== undefined ? Math.round(rect.bottom + 2) : Math.round(event.clientY),
  })
}

function openManager(): void {
  void store.openPersonalDataSection('bookmarks')
}

onMounted(() => {
  void loadBookmarkTree()
  observer = new ResizeObserver(measure)
  if (barRef.value !== null) observer.observe(barRef.value)
  void nextTick(measure)
})

onBeforeUnmount(() => {
  observer?.disconnect()
})

watch(
  () => activeSession.value?.id ?? null,
  () => {
    void loadBookmarkTree()
  },
)

watch(
  () => store.snapshot?.window.bookmarksRevision ?? 0,
  () => {
    if (preferences.value.bookmarkBarVisible) {
      void loadBookmarkTree()
      void nextTick(measure)
    }
  },
)

watch(
  () => preferences.value.bookmarkBarVisible,
  (visible) => {
    if (visible) {
      void loadBookmarkTree()
      void nextTick(measure)
    }
  },
)

watch(toolbarNodes, () => {
  void nextTick(measure)
})
</script>
