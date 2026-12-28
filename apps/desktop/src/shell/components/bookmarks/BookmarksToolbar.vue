<!-- 书签管理器顶部工具栏：双作用域分段切换（支持拖拽投递）+ 搜索框 + 新建按钮 + 更多操作菜单。 -->
<template>
  <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-card px-4 py-2 text-xs">
    <div
      class="flex shrink-0 items-center rounded-[var(--radius-sm)] bg-well p-0.5"
      role="tablist"
      aria-label="书签作用域"
    >
      <button
        type="button"
        role="tab"
        :aria-selected="activeScope === 'global'"
        data-testid="bookmarks-scope-global"
        :class="
          cn(
            'flex items-center gap-1.5 rounded-[var(--radius-sm)] px-2.5 py-1 text-xs transition-colors',
            activeScope === 'global'
              ? 'bg-card font-medium text-text-primary shadow-xs'
              : 'text-text-secondary hover:text-text-primary',
            dropTargetKey === 'scope:global' && 'ring-1 ring-accent bg-accent/10 text-accent',
          )
        "
        @click="$emit('switch-scope', 'global')"
        @dragover.prevent="$emit('set-drop-target', 'scope:global')"
        @dragleave="$emit('clear-drop-target', 'scope:global')"
        @drop.stop.prevent="$emit('drop-to-root', 'global', 'toolbar', $event)"
      >
        <span>全局书签</span>
        <span class="text-2xs text-text-muted">{{ globalCount }}</span>
      </button>

      <button
        v-if="activeSession !== null"
        type="button"
        role="tab"
        :aria-selected="activeScope === 'session'"
        data-testid="bookmarks-scope-session"
        :class="
          cn(
            'flex items-center gap-1.5 rounded-[var(--radius-sm)] px-2.5 py-1 text-xs transition-colors',
            activeScope === 'session'
              ? 'bg-card font-medium text-text-primary shadow-xs'
              : 'text-text-secondary hover:text-text-primary',
            dropTargetKey === 'scope:session' && 'ring-1 ring-accent bg-accent/10 text-accent',
          )
        "
        @click="$emit('switch-scope', 'session')"
        @dragover.prevent="$emit('set-drop-target', 'scope:session')"
        @dragleave="$emit('clear-drop-target', 'scope:session')"
        @drop.stop.prevent="$emit('drop-to-root', 'session', 'toolbar', $event)"
      >
        <span :class="cn('shell-identity-dot h-1.5 w-1.5 shrink-0 rounded-full', identityClass(activeSession.color))" />
        <span class="max-w-[120px] truncate">{{ activeSession.name }}</span>
        <span class="text-2xs text-text-muted">{{ sessionCount }}</span>
      </button>
    </div>

    <div class="relative min-w-[180px] max-w-[320px] flex-1">
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-text-muted"
        aria-hidden="true"
      >
        <circle cx="11" cy="11" r="8" />
        <path d="m21 21-4.3-4.3" />
      </svg>
      <input
        :value="query"
        data-testid="bookmarks-manager-search"
        class="shell-field !mb-0 !h-7 !w-full !pr-7 !pl-8 !text-xs"
        placeholder="搜索全部书签标题或网址"
        @input="$emit('update:query', ($event.target as HTMLInputElement).value)"
      />
      <button
        v-if="query !== ''"
        type="button"
        class="absolute top-1/2 right-1.5 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-text-muted hover:bg-well hover:text-text-primary"
        aria-label="清除搜索"
        @click="$emit('update:query', '')"
      >
        <svg
          width="11"
          height="11"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          aria-hidden="true"
        >
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    </div>

    <span class="flex-1" />

    <button
      type="button"
      class="shell-btn !h-7 shrink-0 gap-1"
      data-testid="bookmarks-new-bookmark"
      :disabled="busy"
      @click.stop="$emit('open-create', 'url')"
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2.2"
        aria-hidden="true"
      >
        <path d="M12 5v14M5 12h14" />
      </svg>
      <span>添加书签</span>
    </button>

    <button
      type="button"
      class="shell-btn !h-7 shrink-0 gap-1"
      data-testid="bookmarks-new-folder"
      :disabled="busy"
      @click.stop="$emit('open-create', 'folder')"
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path d="M12 10v6M9 13h6M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
      </svg>
      <span>新建文件夹</span>
    </button>

    <div class="relative shrink-0" @click.stop>
      <button
        type="button"
        :class="cn('shell-nav-btn', moreMenuOpen && 'active')"
        data-testid="bookmarks-more-menu"
        aria-label="更多操作"
        :aria-expanded="moreMenuOpen"
        :disabled="busy"
        @click="$emit('toggle-more-menu')"
      >
        <svg
          width="14"
          height="14"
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
      <div
        v-if="moreMenuOpen"
        class="shell-dropdown-menu absolute top-full right-0 z-30 mt-1 w-40 p-1 text-xs"
        role="menu"
      >
        <button
          type="button"
          class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
          role="menuitem"
          @click="$emit('expand-all')"
        >
          展开全部文件夹
        </button>
        <button
          type="button"
          class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
          role="menuitem"
          @click="$emit('collapse-all')"
        >
          收起全部文件夹
        </button>
        <div class="my-1 border-t border-border-subtle" role="separator" />
        <button
          type="button"
          class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
          data-testid="bookmarks-import"
          role="menuitem"
          :disabled="busy"
          @click="$emit('import-html')"
        >
          导入 HTML…
        </button>
        <button
          type="button"
          class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
          data-testid="bookmarks-export"
          role="menuitem"
          :disabled="busy"
          @click="$emit('export-html')"
        >
          导出 HTML…
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { BookmarkScope, SessionSummary } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { identityClass } from '../../identity'
import type { BookmarkRootKind } from './bookmarks-outline'

defineProps<{
  activeScope: BookmarkScope
  activeSession: SessionSummary | null
  globalCount: number
  sessionCount: number
  query: string
  busy: boolean
  moreMenuOpen: boolean
  dropTargetKey: string | null
}>()

defineEmits<{
  'switch-scope': [scope: BookmarkScope]
  'update:query': [value: string]
  'open-create': [kind: 'folder' | 'url']
  'toggle-more-menu': []
  'expand-all': []
  'collapse-all': []
  'import-html': []
  'export-html': []
  'set-drop-target': [key: string]
  'clear-drop-target': [key: string]
  'drop-to-root': [scope: BookmarkScope, root: BookmarkRootKind, event: DragEvent]
}>()
</script>
