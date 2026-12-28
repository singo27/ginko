<!-- 书签大纲单个根分区（书签栏 / 其他书签）：头部展开收起、右键菜单、快捷添加、三区拖拽投递与子行渲染。 -->
<template>
  <section class="overflow-visible rounded-[var(--radius-item)] border border-border-subtle bg-card">
    <div
      :class="
        cn(
          'group flex items-center gap-2 px-3 py-2 transition-colors',
          rootExpanded && section.rows.length > 0 && 'border-b border-border-subtle',
          dropTargetKey === sectionRootKey ? 'bg-accent/10 ring-1 ring-accent' : 'bg-well/40 hover:bg-well/70',
        )
      "
      @contextmenu.prevent.stop="$emit('root-context-menu', section.root)"
      @dragover.prevent="$emit('set-drop-target', sectionRootKey)"
      @dragleave="$emit('clear-drop-target', sectionRootKey)"
      @drop.stop.prevent="$emit('drop-to-root', activeScope, section.root, $event)"
    >
      <button
        type="button"
        class="flex min-w-0 flex-1 items-center gap-2 text-left"
        :data-testid="
          activeScope === 'global' ? `bookmarks-global-root-${section.root}` : `bookmarks-root-${section.root}`
        "
        @click="$emit('toggle-root', section.root)"
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          :class="cn('shrink-0 text-text-muted transition-transform duration-150', rootExpanded && 'rotate-90')"
          aria-hidden="true"
        >
          <path d="m9 18 6-6-6-6" />
        </svg>
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          class="shrink-0 text-text-secondary"
          aria-hidden="true"
        >
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
        <span class="font-semibold text-text-primary">{{ section.label }}</span>
        <span class="text-2xs text-text-muted">{{ section.directCount }} 项</span>
      </button>

      <div
        class="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
      >
        <button
          type="button"
          class="rounded-[var(--radius-sm)] px-1.5 py-0.5 text-2xs text-text-secondary hover:bg-card hover:text-text-primary"
          @click.stop="$emit('open-create-at', 'url', { scope: activeScope, root: section.root, folderId: '' })"
        >
          + 书签
        </button>
        <button
          type="button"
          class="rounded-[var(--radius-sm)] px-1.5 py-0.5 text-2xs text-text-secondary hover:bg-card hover:text-text-primary"
          @click.stop="$emit('open-create-at', 'folder', { scope: activeScope, root: section.root, folderId: '' })"
        >
          + 文件夹
        </button>
      </div>
    </div>

    <div v-if="rootExpanded" class="divide-y divide-border-subtle">
      <template v-if="section.rows.length > 0">
        <template v-for="row in section.rows" :key="row.key">
          <div
            v-if="row.kind === 'empty'"
            :class="
              cn(
                'py-1.5 pr-3 text-2xs text-text-muted transition-colors',
                outlineIndentClass(row.depth),
                dropTargetKey === folderKey(row.folderId) && 'bg-accent/10 text-accent',
              )
            "
            @dragover.prevent="$emit('set-drop-target', folderKey(row.folderId))"
            @dragleave="$emit('clear-drop-target', folderKey(row.folderId))"
            @drop.stop.prevent="$emit('drop-to-folder', activeScope, section.root, row.folderId, $event)"
          >
            <span class="pl-5">空文件夹（可拖拽书签至此）</span>
          </div>
          <BookmarksRowItem
            v-else
            mode="outline"
            :node="row.node"
            :depth="row.depth"
            :expanded="expandedKeys.has(folderKey(row.node.bookmarkId))"
            :dragging="dragId === row.node.bookmarkId"
            :drop-placement="rowDropState?.bookmarkId === row.node.bookmarkId ? rowDropState.placement : null"
            :highlighted="highlightedId === row.node.bookmarkId"
            :editing="editingId === row.node.bookmarkId"
            :menu-open="rowMenuId === row.node.bookmarkId"
            :confirm-remove="confirmRemoveId === row.node.bookmarkId"
            :item-count="itemCounts.get(row.node.bookmarkId) ?? 0"
            :favicon-src="faviconForUrl(row.node.url)"
            :active-session="activeSession"
            @open-url="(url, bg) => $emit('open-url', url, bg)"
            @open-background="$emit('open-background', $event)"
            @open-folder-background="$emit('open-folder-background', $event)"
            @copy-url="$emit('copy-url', $event)"
            @toggle-folder="$emit('toggle-folder', $event)"
            @toggle-menu="$emit('toggle-menu', $event)"
            @context-menu="$emit('context-menu', $event)"
            @create-inside="
              (kind, folder) =>
                $emit('open-create-at', kind, { scope: folder.scope, root: folder.root, folderId: folder.bookmarkId })
            "
            @start-edit="$emit('start-edit', $event)"
            @save-edit="(node, draft) => $emit('save-edit', node, draft)"
            @cancel-edit="$emit('cancel-edit')"
            @move-other-scope="$emit('move-other-scope', $event)"
            @remove="$emit('remove', $event)"
            @drag-start="(node, ev) => $emit('drag-start', node, ev)"
            @drag-over="(node, ev) => $emit('drag-over', node, ev)"
            @drag-leave="(id) => $emit('clear-drop-target', folderKey(id))"
            @drop-row="(node, ev) => $emit('drop-row', node, ev)"
            @drag-end="$emit('drag-end')"
          />
        </template>
      </template>
      <div
        v-else
        class="px-4 py-4 text-center text-2xs text-text-muted"
        @contextmenu.prevent.stop="$emit('root-context-menu', section.root)"
        @dragover.prevent="$emit('set-drop-target', sectionRootKey)"
        @dragleave="$emit('clear-drop-target', sectionRootKey)"
        @drop.stop.prevent="$emit('drop-to-root', activeScope, section.root, $event)"
      >
        此区域暂无书签，可右键添加、点击上方「添加书签」或拖拽条目至此。
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { BookmarkNodeView, BookmarkScope, SessionSummary } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import BookmarksRowItem from './BookmarksRowItem.vue'
import {
  folderKey,
  outlineIndentClass,
  rootKey,
  type BookmarkRootKind,
  type CreateTarget,
  type OutlineSection,
} from './bookmarks-outline'
import type { OutlineRowDropState } from './useBookmarksDragDrop'

const props = defineProps<{
  activeScope: BookmarkScope
  section: OutlineSection
  expandedKeys: ReadonlySet<string>
  dragId: string | null
  dropTargetKey: string | null
  rowDropState: OutlineRowDropState | null
  highlightedId: string | null
  editingId: string | null
  rowMenuId: string | null
  confirmRemoveId: string | null
  itemCounts: ReadonlyMap<string, number>
  faviconForUrl: (url: string | null | undefined) => string | null
  activeSession: SessionSummary | null
}>()

defineEmits<{
  'toggle-root': [root: BookmarkRootKind]
  'root-context-menu': [root: BookmarkRootKind]
  'toggle-folder': [folder: BookmarkNodeView]
  'open-create-at': [kind: 'folder' | 'url', target: CreateTarget]
  'open-url': [url: string, background: boolean]
  'open-background': [node: BookmarkNodeView]
  'open-folder-background': [node: BookmarkNodeView]
  'copy-url': [node: BookmarkNodeView]
  'toggle-menu': [bookmarkId: string]
  'context-menu': [node: BookmarkNodeView]
  'start-edit': [node: BookmarkNodeView]
  'save-edit': [node: BookmarkNodeView, payload: { title: string; url: string }]
  'cancel-edit': []
  'move-other-scope': [node: BookmarkNodeView]
  remove: [node: BookmarkNodeView]
  'set-drop-target': [key: string]
  'clear-drop-target': [key: string]
  'drop-to-root': [scope: BookmarkScope, root: BookmarkRootKind, event: DragEvent]
  'drop-to-folder': [scope: BookmarkScope, root: BookmarkRootKind, folderId: string, event: DragEvent]
  'drag-start': [node: BookmarkNodeView, event: DragEvent]
  'drag-over': [node: BookmarkNodeView, event: DragEvent]
  'drop-row': [node: BookmarkNodeView, event: DragEvent]
  'drag-end': []
}>()

const sectionRootKey = computed(() => rootKey(props.activeScope, props.section.root))
const rootExpanded = computed(() => props.expandedKeys.has(sectionRootKey.value))
</script>
