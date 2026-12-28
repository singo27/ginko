<!-- 书签或文件夹单行（搜索结果与可折叠大纲共用：整行原生右键菜单、中键后台打开、行内编辑、三区拖拽指示线与行尾操作菜单）。 -->
<template>
  <div
    :class="
      cn(
        mode === 'search'
          ? 'group relative flex items-center gap-2.5 px-3 py-2 transition-colors hover:bg-well/50'
          : 'group relative flex items-center gap-2 py-2 pr-3 transition-colors hover:bg-well/50',
        mode === 'outline' && outlineIndentClass(depth),
        mode === 'outline' && dragging && 'opacity-45',
        mode === 'outline' && dropPlacement === 'inside' && 'bg-accent/10 ring-1 ring-inset ring-accent',
        highlighted && 'bg-accent/15 ring-1 ring-inset ring-accent',
      )
    "
    :draggable="mode === 'outline' && !editing"
    :data-bookmark-id="node.bookmarkId"
    data-testid="bookmarks-row"
    @contextmenu.prevent.stop="!editing ? $emit('context-menu', node) : undefined"
    @dragstart="mode === 'outline' ? $emit('drag-start', node, $event) : undefined"
    @dragover.prevent="mode === 'outline' ? $emit('drag-over', node, $event) : undefined"
    @dragleave="mode === 'outline' ? $emit('drag-leave', node.bookmarkId) : undefined"
    @drop.stop.prevent="mode === 'outline' ? $emit('drop-row', node, $event) : undefined"
    @dragend="mode === 'outline' ? $emit('drag-end') : undefined"
  >
    <span
      v-if="mode === 'outline' && dropPlacement === 'before'"
      class="pointer-events-none absolute top-0 right-3 left-3 h-0.5 rounded-full bg-accent"
      aria-hidden="true"
    />
    <span
      v-if="mode === 'outline' && dropPlacement === 'after'"
      class="pointer-events-none absolute right-3 bottom-0 left-3 h-0.5 rounded-full bg-accent"
      aria-hidden="true"
    />

    <template v-if="editing">
      <form
        class="flex min-w-0 flex-1 flex-wrap items-center gap-2"
        @submit.prevent="submitEdit"
        @keydown.esc.stop="$emit('cancel-edit')"
      >
        <input
          ref="editTitleInput"
          v-model="draftTitle"
          class="shell-field !mb-0 !h-7 min-w-[140px] flex-1 !text-xs"
          data-testid="bookmarks-rename-input"
          placeholder="标题"
        />
        <input
          v-if="node.kind === 'url'"
          v-model="draftUrl"
          class="shell-field !mb-0 !h-7 min-w-[180px] flex-1 !text-xs"
          data-testid="bookmarks-edit-url-input"
          placeholder="https://..."
        />
        <button type="submit" class="shell-btn-primary !h-7 shrink-0">保存</button>
        <button type="button" class="shell-btn !h-7 shrink-0" @click="$emit('cancel-edit')">取消</button>
      </form>
    </template>

    <template v-else-if="mode === 'search'">
      <span class="flex h-4 w-4 shrink-0 items-center justify-center text-text-muted" aria-hidden="true">
        <svg
          v-if="node.kind === 'folder'"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
        >
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
        <SiteFavicon v-else :src="faviconSrc" fallback="globe" />
      </span>
      <button
        type="button"
        class="min-w-0 flex-1 truncate text-left font-medium text-text-primary hover:text-accent"
        @click="
          node.kind === 'folder'
            ? $emit('reveal-node', node)
            : $emit('open-url', node.url ?? '', $event.metaKey || $event.ctrlKey)
        "
        @mousedown.middle.prevent
        @auxclick.middle.prevent="
          node.kind === 'folder' ? $emit('open-folder-background', node) : $emit('open-background', node)
        "
      >
        {{ node.title }}
      </button>
      <span class="shrink-0 rounded bg-well px-1.5 py-0.5 text-2xs text-text-muted">
        {{ node.scope === 'global' ? '全局' : (activeSession?.name ?? '当前身份') }}
      </span>
      <span
        v-if="node.kind === 'url'"
        class="w-[38%] max-w-[380px] shrink-0 truncate text-left text-text-muted"
        :title="node.url ?? ''"
      >
        {{ node.url }}
      </span>
      <span v-else class="shrink-0 text-2xs text-text-muted">{{ itemCount }} 项</span>
    </template>

    <template v-else>
      <template v-if="node.kind === 'folder'">
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-2 text-left"
          :data-testid="`bookmarks-folder-${node.bookmarkId}`"
          @click="$emit('toggle-folder', node)"
          @mousedown.middle.prevent
          @auxclick.middle.prevent="$emit('open-folder-background', node)"
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            :class="cn('shrink-0 text-text-muted transition-transform duration-150', expanded && 'rotate-90')"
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
            :class="cn('shrink-0', expanded ? 'text-accent' : 'text-text-muted')"
            aria-hidden="true"
          >
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <span class="min-w-0 flex-1 truncate font-medium text-text-primary">{{ node.title }}</span>
        </button>
        <span class="shrink-0 text-2xs text-text-muted">{{ itemCount }} 项</span>
      </template>

      <template v-else>
        <span class="w-[11px] shrink-0" aria-hidden="true" />
        <span class="flex h-4 w-4 shrink-0 items-center justify-center text-text-muted" aria-hidden="true">
          <SiteFavicon :src="faviconSrc" fallback="globe" />
        </span>
        <button
          type="button"
          class="min-w-0 flex-1 truncate text-left font-medium text-text-primary hover:text-accent"
          @click="$emit('open-url', node.url ?? '', $event.metaKey || $event.ctrlKey)"
          @mousedown.middle.prevent
          @auxclick.middle.prevent="$emit('open-background', node)"
        >
          {{ node.title }}
        </button>
        <span class="w-[42%] max-w-[420px] shrink-0 truncate text-left text-text-muted" :title="node.url ?? ''">
          {{ node.url }}
        </span>
      </template>
    </template>

    <div v-if="!editing" class="relative shrink-0" @click.stop>
      <button
        type="button"
        :class="
          cn(
            'flex h-6 w-6 items-center justify-center rounded-[var(--radius-sm)] transition-colors',
            menuOpen
              ? 'bg-well text-text-primary'
              : 'text-text-muted/55 hover:bg-well hover:text-text-primary group-hover:text-text-secondary',
          )
        "
        :aria-label="`操作 ${node.title}`"
        :aria-expanded="menuOpen"
        @click="$emit('toggle-menu', node.bookmarkId)"
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <circle cx="12" cy="5" r="1.5" fill="currentColor" />
          <circle cx="12" cy="12" r="1.5" fill="currentColor" />
          <circle cx="12" cy="19" r="1.5" fill="currentColor" />
        </svg>
      </button>

      <div v-if="menuOpen" class="shell-dropdown-menu absolute top-full right-0 z-30 mt-1 w-44 p-1 text-xs" role="menu">
        <template v-if="mode === 'outline' && node.kind === 'folder'">
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
            role="menuitem"
            @click="$emit('create-inside', 'url', node)"
          >
            在此添加书签
          </button>
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
            role="menuitem"
            @click="$emit('create-inside', 'folder', node)"
          >
            在此新建子文件夹
          </button>
          <div class="my-1 border-t border-border-subtle" role="separator" />
        </template>
        <template v-else-if="node.kind === 'url'">
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
            role="menuitem"
            @click="$emit('open-background', node)"
          >
            后台新标签打开
          </button>
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
            role="menuitem"
            @click="$emit('copy-url', node)"
          >
            复制链接地址
          </button>
        </template>
        <button
          v-if="mode === 'search'"
          type="button"
          class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
          role="menuitem"
          @click="$emit('reveal-node', node)"
        >
          {{ node.kind === 'folder' ? '定位到此文件夹' : '在所在文件夹中显示' }}
        </button>
        <button
          type="button"
          class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
          role="menuitem"
          @click="$emit('start-edit', node)"
        >
          {{ node.kind === 'folder' ? '重命名' : '编辑' }}
        </button>
        <button
          v-if="activeSession !== null"
          type="button"
          class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
          role="menuitem"
          @click="$emit('move-other-scope', node)"
        >
          {{ node.scope === 'global' ? `移到「${activeSession.name}」` : '移到「全局书签」' }}
        </button>
        <button
          type="button"
          :class="
            cn(
              'flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left transition-colors',
              confirmRemove ? 'bg-danger/15 font-medium text-danger' : 'text-danger hover:bg-danger/10',
            )
          "
          role="menuitem"
          @click="$emit('remove', node)"
        >
          {{ confirmRemove ? '再点确认删除' : '删除' }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import type { BookmarkNodeView, SessionSummary } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import SiteFavicon from '../browser/SiteFavicon.vue'
import type { BookmarkDropPlacement } from './bookmark-drag'
import { outlineIndentClass } from './bookmarks-outline'

const props = withDefaults(
  defineProps<{
    node: BookmarkNodeView
    mode: 'search' | 'outline'
    depth?: number
    expanded?: boolean
    dragging?: boolean
    dropPlacement?: BookmarkDropPlacement | null
    highlighted?: boolean
    editing: boolean
    menuOpen: boolean
    confirmRemove: boolean
    itemCount: number
    faviconSrc: string | null
    activeSession: SessionSummary | null
  }>(),
  {
    depth: 0,
    expanded: false,
    dragging: false,
    dropPlacement: null,
    highlighted: false,
  },
)

const emit = defineEmits<{
  'open-url': [url: string, background: boolean]
  'open-background': [node: BookmarkNodeView]
  'open-folder-background': [node: BookmarkNodeView]
  'copy-url': [node: BookmarkNodeView]
  'reveal-node': [node: BookmarkNodeView]
  'toggle-folder': [node: BookmarkNodeView]
  'toggle-menu': [bookmarkId: string]
  'context-menu': [node: BookmarkNodeView]
  'create-inside': [kind: 'folder' | 'url', folder: BookmarkNodeView]
  'start-edit': [node: BookmarkNodeView]
  'save-edit': [node: BookmarkNodeView, payload: { title: string; url: string }]
  'cancel-edit': []
  'move-other-scope': [node: BookmarkNodeView]
  remove: [node: BookmarkNodeView]
  'drag-start': [node: BookmarkNodeView, event: DragEvent]
  'drag-over': [node: BookmarkNodeView, event: DragEvent]
  'drag-leave': [bookmarkId: string]
  'drop-row': [node: BookmarkNodeView, event: DragEvent]
  'drag-end': []
}>()

const draftTitle = ref('')
const draftUrl = ref('')
const editTitleInput = ref<HTMLInputElement | null>(null)

watch(
  () => props.editing,
  async (isEditing) => {
    if (!isEditing) return
    draftTitle.value = props.node.title
    draftUrl.value = props.node.url ?? ''
    await nextTick()
    editTitleInput.value?.focus()
    editTitleInput.value?.select()
  },
  { immediate: true },
)

function submitEdit(): void {
  emit('save-edit', props.node, { title: draftTitle.value, url: draftUrl.value })
}
</script>
