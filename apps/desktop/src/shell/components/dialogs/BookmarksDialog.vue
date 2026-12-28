<!-- 书签锚定气泡（Layer 4 Popover：按当前身份过滤搜索 / 跳转 / 删除，底下网页保持实时可见）。 -->
<template>
  <PopoverSurface
    :surface-id="surface.surfaceId"
    :anchor="anchor"
    :width="380"
    :preferred-max-height="440"
    @close="closeOverlayPanel('bookmarks')"
  >
    <div data-testid="bookmarks-popover" class="flex min-h-0 flex-1 flex-col">
      <div class="mb-2 flex items-center justify-between">
        <span class="text-xs font-semibold">书签 · {{ activeSession?.name ?? '' }}</span>
        <button class="shell-nav-btn" title="关闭（Esc）" @click="closeOverlayPanel('bookmarks')">×</button>
      </div>
      <input
        v-model="filterQuery"
        data-testid="bookmarks-search-input"
        class="shell-field !mb-2 !h-7 !text-xs"
        placeholder="搜索书签"
      />
      <div class="min-h-0 flex-1 overflow-y-auto">
        <template v-if="filteredGlobalBookmarks.length > 0">
          <div class="px-2 pb-1 pt-1 text-2xs font-medium text-text-muted">全局书签（所有身份共享）</div>
          <div
            v-for="bookmark in filteredGlobalBookmarks"
            :key="bookmark.bookmarkId"
            data-testid="bookmark-popover-item"
            class="group flex items-center gap-2 rounded px-2 py-1.5 hover:bg-well"
            @contextmenu.prevent.stop="openItemContextMenu(bookmark.bookmarkId, $event)"
          >
            <span class="inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
              <SiteFavicon :src="faviconForUrl(bookmark.url)" fallback="globe" />
            </span>
            <button
              class="min-w-0 flex-1 text-left"
              @click="openHistoryEntry(bookmark.url, { background: $event.metaKey || $event.ctrlKey })"
              @mousedown.middle.prevent
              @auxclick.middle.prevent="openHistoryEntry(bookmark.url, { background: true })"
            >
              <span class="block truncate text-xs">{{ bookmark.title }}</span>
              <span class="block truncate text-2xs text-text-muted">{{ bookmark.url }}</span>
            </button>
            <button
              class="shrink-0 text-2xs text-danger opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
              @click="removeBookmark(bookmark.bookmarkId)"
            >
              删除
            </button>
          </div>
        </template>

        <template v-if="filteredSessionBookmarks.length > 0">
          <div class="px-2 pb-1 pt-2 text-2xs font-medium text-text-muted">
            当前身份 · {{ activeSession?.name ?? '' }}
          </div>
          <div
            v-for="bookmark in filteredSessionBookmarks"
            :key="bookmark.bookmarkId"
            data-testid="bookmark-popover-item"
            class="group flex items-center gap-2 rounded px-2 py-1.5 hover:bg-well"
            @contextmenu.prevent.stop="openItemContextMenu(bookmark.bookmarkId, $event)"
          >
            <span class="inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
              <SiteFavicon :src="faviconForUrl(bookmark.url)" fallback="globe" />
            </span>
            <button
              class="min-w-0 flex-1 text-left"
              @click="openHistoryEntry(bookmark.url, { background: $event.metaKey || $event.ctrlKey })"
              @mousedown.middle.prevent
              @auxclick.middle.prevent="openHistoryEntry(bookmark.url, { background: true })"
            >
              <span class="block truncate text-xs">{{ bookmark.title }}</span>
              <span class="block truncate text-2xs text-text-muted">{{ bookmark.url }}</span>
            </button>
            <button
              class="shrink-0 text-2xs text-danger opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
              @click="removeBookmark(bookmark.bookmarkId)"
            >
              删除
            </button>
          </div>
        </template>

        <p
          v-if="filteredGlobalBookmarks.length === 0 && filteredSessionBookmarks.length === 0"
          class="py-6 text-center text-xs text-text-muted"
        >
          {{ bookmarks.length === 0 ? '暂无书签' : '无匹配书签' }}
        </p>
      </div>
      <div class="mt-2 flex items-center justify-between border-t border-border-subtle pt-2 text-2xs">
        <span class="text-text-muted">{{ bookmarks.length }} 条</span>
        <button class="text-accent hover:underline" data-testid="open-bookmarks-manager" @click="openManager">
          书签管理 →
        </button>
      </div>
    </div>
  </PopoverSurface>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { OverlayAnchorRect, SurfaceSpec } from '@ginko/desktop-contracts'
import { anchorRectFromEvent, useRecords } from '../../composables/useRecords'
import { useShellStore } from '../../store'
import SiteFavicon from '../browser/SiteFavicon.vue'
import PopoverSurface from '../overlay/PopoverSurface.vue'

const props = defineProps<{ surface: SurfaceSpec }>()
const anchor = computed<OverlayAnchorRect>(() =>
  props.surface.geometry.kind === 'anchored' ? props.surface.geometry.anchor : { x: 0, y: 0, width: 0, height: 0 },
)

const store = useShellStore()
const activeSession = computed(() => store.activeSession)
const filterQuery = ref('')
const {
  bookmarks,
  globalBookmarks,
  sessionBookmarks,
  faviconForUrl,
  loadBookmarks,
  openHistoryEntry,
  removeBookmark,
  closeOverlayPanel,
} = useRecords()

async function openManager(): Promise<void> {
  await store.openPersonalDataSection('bookmarks')
}

function openItemContextMenu(bookmarkId: string, event: MouseEvent): void {
  const anchor = anchorRectFromEvent(event)
  void store.shellUi('bookmark_showMenu', {
    surface: 'popover',
    target: 'node',
    bookmarkId,
    ...(anchor !== undefined ? { anchor } : {}),
  })
}

function filterList<T extends { title: string; url: string }>(items: readonly T[]): T[] {
  const query = filterQuery.value.trim().toLowerCase()
  if (query === '') return [...items]
  return items.filter((item) => item.title.toLowerCase().includes(query) || item.url.toLowerCase().includes(query))
}

const filteredGlobalBookmarks = computed(() => filterList(globalBookmarks.value))
const filteredSessionBookmarks = computed(() => filterList(sessionBookmarks.value))

watch([() => store.bookmarksRevision, () => activeSession.value?.id], () => {
  void loadBookmarks()
})

onMounted(() => {
  void loadBookmarks()
})
</script>
