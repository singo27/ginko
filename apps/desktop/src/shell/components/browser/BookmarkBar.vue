<!--
  按身份隔离的静态书签栏（默认关闭，`decisions/0056` 主卡片内唯一可选布局行）：
  高度 30px（px-3 pb-1），共享 card 底面、底 1px border-subtle 分割线；
  支持：左键跳转 / 文件夹原生递归菜单、中键后台打开（文件夹中键后台打开全部）、原生右键菜单（含就地气泡编辑）、
  同区左右拖拽排序、拖入文件夹、跨全局/当前身份拖拽迁移，以及从标签栏/地址栏直接拖入收藏。
-->
<template>
  <nav
    v-if="preferences.bookmarkBarVisible"
    ref="barRef"
    data-testid="bookmark-bar"
    class="shell-bookmark-scroll flex h-[30px] shrink-0 items-center gap-1 overflow-x-auto border-b border-border-subtle bg-card px-3 pb-1"
    @wheel="onWheelScroll"
    @contextmenu.prevent="openBlankMenu($event)"
    @dragover.prevent="onBarBackgroundDragOver($event)"
    @dragleave="onBarDragLeave($event)"
    @drop.prevent="onBarBackgroundDrop($event)"
  >
    <template v-for="node in globalToolbarNodes" :key="node.bookmarkId">
      <button
        :class="barItemClass(node)"
        :title="
          node.kind === 'url'
            ? `${node.url ?? ''}（全局 · 中键或 Cmd/Ctrl+点击后台打开）`
            : `${node.title}（全局文件夹 · 中键后台打开全部）`
        "
        :data-testid="node.kind === 'url' ? 'bookmark-bar-global-item' : 'bookmark-bar-global-folder'"
        draggable="true"
        @click="node.kind === 'url' ? openBarBookmark(node, $event) : openFolderMenu(node, $event)"
        @mousedown.middle.prevent
        @auxclick.middle.prevent="node.kind === 'url' ? openMiddleUrl(node) : openMiddleFolder(node)"
        @contextmenu.prevent.stop="openNodeMenu(node, $event)"
        @dragstart="onItemDragStart(node, $event)"
        @dragover.prevent.stop="onItemDragOver(node, $event)"
        @drop.prevent.stop="onItemDrop(node, $event)"
        @dragend="resetDragState"
      >
        <span
          v-if="
            dropIndicator?.kind === 'node' &&
            dropIndicator.bookmarkId === node.bookmarkId &&
            dropIndicator.placement === 'before'
          "
          class="pointer-events-none absolute top-1 bottom-1 -left-0.5 w-0.5 rounded-full bg-accent"
          aria-hidden="true"
        />
        <span
          v-if="node.kind === 'url'"
          class="inline-flex h-4 w-4 shrink-0 items-center justify-center"
          aria-hidden="true"
        >
          <SiteFavicon :src="faviconForUrl(node.url)" fallback="globe" />
        </span>
        <svg
          v-else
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
        <span v-if="node.kind === 'folder'" class="text-text-muted">▾</span>
        <span
          v-if="
            dropIndicator?.kind === 'node' &&
            dropIndicator.bookmarkId === node.bookmarkId &&
            dropIndicator.placement === 'after'
          "
          class="pointer-events-none absolute top-1 bottom-1 -right-0.5 w-0.5 rounded-full bg-accent"
          aria-hidden="true"
        />
      </button>
    </template>

    <!-- 拖拽激活且全局区为空时的显式投递区 -->
    <div
      v-if="dragActive && globalToolbarNodes.length === 0"
      data-testid="bookmark-bar-drop-global"
      :class="
        cn(
          'flex h-6 shrink-0 items-center rounded-[6px] border border-dashed px-2 text-2xs transition-colors',
          dropIndicator?.kind === 'zone' && dropIndicator.scope === 'global'
            ? 'border-accent bg-accent/10 text-accent'
            : 'border-border-subtle text-text-muted',
        )
      "
      @dragover.prevent.stop="setZoneDrop('global')"
      @drop.prevent.stop="dropToScopeEnd('global', $event)"
    >
      拖入全局书签
    </div>

    <span
      v-if="
        (globalToolbarNodes.length > 0 || dragActive) &&
        (sessionToolbarNodes.length > 0 || (dragActive && activeSession !== null))
      "
      ref="separatorRef"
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
          :class="barItemClass(node)"
          :title="
            node.kind === 'url'
              ? `${node.url ?? ''}（中键或 Cmd/Ctrl+点击后台打开）`
              : `${node.title}（中键后台打开全部）`
          "
          :data-testid="node.kind === 'url' ? 'bookmark-bar-session-item' : 'bookmark-bar-session-folder'"
          draggable="true"
          @click="node.kind === 'url' ? openBarBookmark(node, $event) : openFolderMenu(node, $event)"
          @mousedown.middle.prevent
          @auxclick.middle.prevent="node.kind === 'url' ? openMiddleUrl(node) : openMiddleFolder(node)"
          @contextmenu.prevent.stop="openNodeMenu(node, $event)"
          @dragstart="onItemDragStart(node, $event)"
          @dragover.prevent.stop="onItemDragOver(node, $event)"
          @drop.prevent.stop="onItemDrop(node, $event)"
          @dragend="resetDragState"
        >
          <span
            v-if="
              dropIndicator?.kind === 'node' &&
              dropIndicator.bookmarkId === node.bookmarkId &&
              dropIndicator.placement === 'before'
            "
            class="pointer-events-none absolute top-1 bottom-1 -left-0.5 w-0.5 rounded-full bg-accent"
            aria-hidden="true"
          />
          <span
            v-if="node.kind === 'url'"
            class="inline-flex h-4 w-4 shrink-0 items-center justify-center"
            aria-hidden="true"
          >
            <SiteFavicon :src="faviconForUrl(node.url)" fallback="globe" />
          </span>
          <svg
            v-else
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
          <span v-if="node.kind === 'folder'" class="text-text-muted">▾</span>
          <span
            v-if="
              dropIndicator?.kind === 'node' &&
              dropIndicator.bookmarkId === node.bookmarkId &&
              dropIndicator.placement === 'after'
            "
            class="pointer-events-none absolute top-1 bottom-1 -right-0.5 w-0.5 rounded-full bg-accent"
            aria-hidden="true"
          />
        </button>
      </template>
    </template>

    <!-- 拖拽激活且当前身份区为空时的显式投递区 -->
    <div
      v-if="dragActive && activeSession !== null && sessionToolbarNodes.length === 0"
      data-testid="bookmark-bar-drop-session"
      :class="
        cn(
          'flex h-6 shrink-0 items-center gap-1.5 rounded-[6px] border border-dashed px-2 text-2xs transition-colors',
          dropIndicator?.kind === 'zone' && dropIndicator.scope === 'session'
            ? 'border-accent bg-accent/10 text-accent'
            : 'border-border-subtle text-text-muted',
        )
      "
      @dragover.prevent.stop="setZoneDrop('session')"
      @drop.prevent.stop="dropToScopeEnd('session', $event)"
    >
      <span :class="cn('shell-identity-dot h-1.5 w-1.5 shrink-0 rounded-full', identityClass(activeSession.color))" />
      <span class="max-w-[120px] truncate">拖入「{{ activeSession.name }}」</span>
    </div>

    <span
      v-if="!dragActive && globalToolbarNodes.length === 0 && sessionToolbarNodes.length === 0"
      class="text-xs text-text-muted"
    >
      暂无书签（右键添加，或将标签拖入此处）
    </span>
    <button
      v-if="overflowing"
      data-testid="bookmark-overflow"
      class="ml-auto flex h-6 shrink-0 items-center rounded-[6px] px-2 text-xs text-text-secondary hover:bg-well hover:text-text-primary"
      title="更多书签（打开书签管理器）"
      @click="openManager"
      @contextmenu.stop
    >
      »
    </button>
  </nav>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { BookmarkNodeView, BookmarkScope } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { identityClass } from '../../identity'
import { useNavigation } from '../../composables/useNavigation'
import { anchorRectFromEvent, useRecords } from '../../composables/useRecords'
import { useShellStore } from '../../store'
import {
  computeSiblingMovePosition,
  readBookmarkDragPayload,
  resolveHorizontalDropPlacement,
  setActiveShellDragPayload,
  writeBookmarkNodeDragData,
  type BookmarkDropPlacement,
} from '../bookmarks/bookmark-drag'
import SiteFavicon from './SiteFavicon.vue'

type BarDropIndicator =
  | { kind: 'node'; bookmarkId: string; placement: BookmarkDropPlacement }
  | { kind: 'zone'; scope: BookmarkScope }

const store = useShellStore()
const activeSession = computed(() => store.activeSession)
const { preferences, openBookmark } = useNavigation()
const { globalBookmarkNodes, sessionBookmarkNodes, faviconForUrl, loadBookmarkTree } = useRecords()
const barRef = ref<HTMLElement | null>(null)
const separatorRef = ref<HTMLElement | null>(null)
const overflowing = ref(false)
const draggingId = ref<string | null>(null)
const dragActive = ref(false)
const dropIndicator = ref<BarDropIndicator | null>(null)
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

function barItemClass(node: BookmarkNodeView): string {
  const isInsideTarget =
    dropIndicator.value?.kind === 'node' &&
    dropIndicator.value.bookmarkId === node.bookmarkId &&
    dropIndicator.value.placement === 'inside'
  return cn(
    'relative flex h-6 max-w-[200px] shrink-0 items-center rounded-[6px] px-2 text-xs text-text-secondary transition-colors hover:bg-well hover:text-text-primary',
    node.kind === 'url' ? 'gap-1.5' : 'gap-1',
    draggingId.value === node.bookmarkId && 'opacity-45',
    isInsideTarget && 'bg-accent/10 text-text-primary ring-1 ring-inset ring-accent',
  )
}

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
  if (event.metaKey || event.ctrlKey) {
    void store.invoke('tab_open', { url, activate: false })
    return
  }
  openBookmark(url)
}

function openMiddleUrl(node: BookmarkNodeView): void {
  const url = node.url ?? ''
  if (url !== '') void store.invoke('tab_open', { url, activate: false })
}

function openMiddleFolder(folder: BookmarkNodeView): void {
  const source = folder.scope === 'global' ? globalBookmarkNodes.value : sessionBookmarkNodes.value
  const urls = source
    .filter((item) => item.parentId === folder.bookmarkId && item.kind === 'url' && Boolean(item.url))
    .sort((a, b) => a.position - b.position)
    .map((item) => item.url!)
  for (const url of urls) {
    void store.invoke('tab_open', { url, activate: false })
  }
}

function openNodeMenu(node: BookmarkNodeView, event: MouseEvent): void {
  const anchor = anchorRectFromEvent(event)
  void store.shellUi('bookmark_showMenu', {
    surface: 'bar',
    target: 'node',
    bookmarkId: node.bookmarkId,
    ...(anchor !== undefined ? { anchor } : {}),
  })
}

function resolveScopeAtClientX(clientX: number): BookmarkScope {
  if (activeSession.value === null) return 'global'
  if (separatorRef.value !== null) {
    const sepRect = separatorRef.value.getBoundingClientRect()
    return clientX >= sepRect.left ? 'session' : 'global'
  }
  if (globalToolbarNodes.value.length === 0 && sessionToolbarNodes.value.length > 0) return 'session'
  if (sessionToolbarNodes.value.length === 0 && globalToolbarNodes.value.length > 0) return 'global'
  return store.defaultBookmarkScope
}

function openBlankMenu(event: MouseEvent): void {
  const scope = resolveScopeAtClientX(event.clientX)
  const barRect = barRef.value?.getBoundingClientRect()
  const anchor =
    barRect !== undefined
      ? {
          x: Math.round(event.clientX),
          y: Math.round(barRect.top),
          width: 4,
          height: Math.round(barRect.height),
        }
      : undefined
  void store.shellUi('bookmark_showMenu', {
    surface: 'bar',
    target: 'blank',
    scope,
    root: 'toolbar',
    ...(anchor !== undefined ? { anchor } : {}),
  })
}

function resetDragState(): void {
  draggingId.value = null
  dragActive.value = false
  dropIndicator.value = null
  setActiveShellDragPayload(null)
}

function onItemDragStart(node: BookmarkNodeView, event: DragEvent): void {
  draggingId.value = node.bookmarkId
  dragActive.value = true
  writeBookmarkNodeDragData(event.dataTransfer, node)
}

function onItemDragOver(target: BookmarkNodeView, event: DragEvent): void {
  dragActive.value = true
  const el = event.currentTarget as HTMLElement | null
  const rect = el?.getBoundingClientRect()
  const offsetX = rect !== undefined ? event.clientX - rect.left : 0
  const width = rect?.width ?? 80
  const allowInside = target.kind === 'folder' && draggingId.value !== target.bookmarkId
  const placement = resolveHorizontalDropPlacement(target.kind, offsetX, width, allowInside)
  dropIndicator.value = { kind: 'node', bookmarkId: target.bookmarkId, placement }
}

function setZoneDrop(scope: BookmarkScope): void {
  dragActive.value = true
  dropIndicator.value = { kind: 'zone', scope }
}

function onBarBackgroundDragOver(event: DragEvent): void {
  dragActive.value = true
  dropIndicator.value = { kind: 'zone', scope: resolveScopeAtClientX(event.clientX) }
}

function onBarDragLeave(event: DragEvent): void {
  const related = event.relatedTarget
  if (related instanceof Node && barRef.value?.contains(related)) return
  dropIndicator.value = null
  if (draggingId.value === null) dragActive.value = false
}

async function applyDropToTarget(
  event: DragEvent,
  options: {
    scope: BookmarkScope
    parentId: string
    siblings: readonly BookmarkNodeView[]
    targetNode?: BookmarkNodeView
    side?: 'before' | 'after'
  },
): Promise<void> {
  const payload = readBookmarkDragPayload(event.dataTransfer)
  resetDragState()
  if (payload === null) return
  const sessionId = activeSession.value?.id ?? null
  if (options.scope === 'session' && sessionId === null) return

  if (payload.kind === 'bookmark-node') {
    if (options.targetNode !== undefined && payload.bookmarkId === options.targetNode.bookmarkId) return
    if (options.parentId === payload.bookmarkId) return
    const position =
      options.targetNode !== undefined && options.side !== undefined
        ? computeSiblingMovePosition(options.siblings, payload.bookmarkId, options.targetNode.bookmarkId, options.side)
        : undefined
    if (options.targetNode !== undefined && options.side !== undefined && position === null) return
    await store.invoke('bookmark_move', {
      bookmarkId: payload.bookmarkId,
      parentId: options.parentId,
      root: 'toolbar',
      ...(position !== undefined && position !== null ? { position } : {}),
      targetScope: options.scope,
      ...(options.scope === 'session' && sessionId !== null ? { targetSessionId: sessionId } : {}),
    })
    return
  }

  const added = await store.invoke('bookmark_add', {
    scope: options.scope,
    ...(options.scope === 'session' && sessionId !== null ? { sessionId } : {}),
    root: 'toolbar',
    parentId: options.parentId,
    title: payload.title,
    url: payload.url,
  })
  if (added === null) return
  if (options.targetNode !== undefined && options.side !== undefined) {
    const position = computeSiblingMovePosition(options.siblings, null, options.targetNode.bookmarkId, options.side)
    if (position !== null && position < options.siblings.length) {
      await store.invoke('bookmark_move', {
        bookmarkId: added.bookmark.bookmarkId,
        parentId: options.parentId,
        root: 'toolbar',
        position,
      })
    }
  }
}

async function onItemDrop(target: BookmarkNodeView, event: DragEvent): Promise<void> {
  const el = event.currentTarget as HTMLElement | null
  const rect = el?.getBoundingClientRect()
  const offsetX = rect !== undefined ? event.clientX - rect.left : 0
  const width = rect?.width ?? 80
  const allowInside = target.kind === 'folder' && draggingId.value !== target.bookmarkId
  const placement = resolveHorizontalDropPlacement(target.kind, offsetX, width, allowInside)
  const siblings = target.scope === 'global' ? globalToolbarNodes.value : sessionToolbarNodes.value
  if (placement === 'inside' && target.kind === 'folder') {
    await applyDropToTarget(event, {
      scope: target.scope,
      parentId: target.bookmarkId,
      siblings: [],
    })
    return
  }
  await applyDropToTarget(event, {
    scope: target.scope,
    parentId: '',
    siblings,
    targetNode: target,
    side: placement === 'before' ? 'before' : 'after',
  })
}

async function dropToScopeEnd(scope: BookmarkScope, event: DragEvent): Promise<void> {
  const siblings = scope === 'global' ? globalToolbarNodes.value : sessionToolbarNodes.value
  await applyDropToTarget(event, { scope, parentId: '', siblings })
}

async function onBarBackgroundDrop(event: DragEvent): Promise<void> {
  const scope = resolveScopeAtClientX(event.clientX)
  await dropToScopeEnd(scope, event)
}

function measure(): void {
  const element = barRef.value
  if (element === null) return
  overflowing.value = element.scrollWidth > element.clientWidth + 1
}

function openFolderMenu(node: BookmarkNodeView, event: MouseEvent): void {
  const target = event.currentTarget as HTMLElement | null
  const rect = target?.getBoundingClientRect()
  void store.shellUi('bookmark_openFolderMenu', {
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
  window.addEventListener('dragend', resetDragState)
  void nextTick(measure)
})

onBeforeUnmount(() => {
  window.removeEventListener('dragend', resetDragState)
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
