<!-- 地址栏收藏小卡片（Layer 4 锚定 Popover：编辑标题、切换全局/当前身份、选文件夹、列出现有位置并移除）。 -->
<template>
  <PopoverSurface
    :surface-id="surface.surfaceId"
    :anchor="anchor"
    :width="340"
    :preferred-max-height="420"
    @close="closeOverlayPanel('bookmark-star')"
  >
    <div data-testid="bookmark-star-popover" class="flex min-h-0 flex-1 flex-col gap-2.5 text-xs">
      <div class="flex items-center justify-between">
        <span class="font-semibold text-text-primary">{{
          existingMatches.length > 0 ? '管理当前页书签' : '添加到书签'
        }}</span>
        <button class="shell-nav-btn" title="关闭（Esc）" @click="closeOverlayPanel('bookmark-star')">×</button>
      </div>

      <div v-if="existingMatches.length > 0" class="space-y-1 rounded-[8px] border border-border-subtle bg-well p-2">
        <div class="text-2xs font-medium text-text-muted">已收藏位置</div>
        <div
          v-for="item in existingMatches"
          :key="item.node.bookmarkId"
          data-testid="bookmark-star-existing"
          class="flex items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-card"
        >
          <div class="flex min-w-0 items-center gap-1.5">
            <span
              :class="
                cn(
                  'shrink-0 rounded px-1 py-0.5 text-2xs leading-none',
                  item.node.scope === 'global' ? 'bg-accent/15 text-accent' : 'bg-card text-text-secondary',
                )
              "
            >
              {{ item.node.scope === 'global' ? '全局' : (activeSession?.name ?? '当前身份') }}
            </span>
            <span class="truncate text-text-secondary">{{ item.location }}</span>
          </div>
          <button
            type="button"
            data-testid="bookmark-star-remove-existing"
            class="shrink-0 text-2xs text-danger hover:underline"
            @click="removeExisting(item.node.bookmarkId)"
          >
            移除
          </button>
        </div>
      </div>

      <label class="flex flex-col gap-1">
        <span class="text-2xs text-text-muted">名称</span>
        <input
          v-model="titleDraft"
          data-testid="bookmark-star-title"
          class="shell-field !mb-0 !h-7 !text-xs"
          placeholder="书签标题"
          @keydown.enter="onImeSafeEnter($event, () => void save())"
        />
      </label>

      <div class="flex flex-col gap-1">
        <span class="text-2xs text-text-muted">作用域</span>
        <div class="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            data-testid="bookmark-star-scope-global"
            :class="
              cn(
                'h-7 rounded-[6px] border px-2 text-xs font-medium transition-colors',
                scope === 'global'
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-border-subtle bg-card text-text-secondary hover:bg-well',
              )
            "
            @click="chooseScope('global')"
          >
            全局（所有身份）
          </button>
          <button
            type="button"
            data-testid="bookmark-star-scope-session"
            :disabled="activeSession === null"
            :class="
              cn(
                'flex h-7 items-center justify-center gap-1.5 rounded-[6px] border px-2 text-xs font-medium transition-colors disabled:opacity-40',
                scope === 'session'
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-border-subtle bg-card text-text-secondary hover:bg-well',
              )
            "
            @click="chooseScope('session')"
          >
            <span
              v-if="activeSession !== null"
              :class="cn('shell-identity-dot h-1.5 w-1.5 shrink-0 rounded-full', identityClass(activeSession.color))"
            />
            <span class="truncate">{{ activeSession?.name ?? '当前身份' }}</span>
          </button>
        </div>
      </div>

      <label class="flex flex-col gap-1">
        <span class="text-2xs text-text-muted">文件夹</span>
        <select v-model="folderChoice" data-testid="bookmark-star-folder" class="shell-field !mb-0 !h-7 !text-xs">
          <option v-for="option in folderOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>
      </label>

      <div class="mt-1 flex items-center justify-end gap-2">
        <button type="button" class="shell-btn !h-7" @click="closeOverlayPanel('bookmark-star')">取消</button>
        <button
          type="button"
          data-testid="bookmark-star-save"
          class="shell-btn-primary !h-7"
          :disabled="saving || !canSave"
          @click="save"
        >
          保存
        </button>
      </div>
    </div>
  </PopoverSurface>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { BookmarkNodeView, BookmarkScope, OverlayAnchorRect, SurfaceSpec } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { identityClass } from '../../identity'
import { onImeSafeEnter } from '../../ime'
import { useRecords } from '../../composables/useRecords'
import { useShellStore } from '../../store'
import PopoverSurface from '../overlay/PopoverSurface.vue'

const props = defineProps<{ surface: SurfaceSpec }>()
const anchor = computed<OverlayAnchorRect>(() =>
  props.surface.geometry.kind === 'anchored' ? props.surface.geometry.anchor : { x: 0, y: 0, width: 0, height: 0 },
)

const store = useShellStore()
const activeTab = computed(() => store.activeTab)
const activeSession = computed(() => store.activeSession)
const {
  globalBookmarkNodes,
  sessionBookmarkNodes,
  loadBookmarkTree,
  saveBookmarkFromStar,
  removeBookmark,
  closeOverlayPanel,
} = useRecords()

const scope = ref<BookmarkScope>(store.defaultBookmarkScope)
const titleDraft = ref('')
const folderChoice = ref('toolbar:')
const saving = ref(false)

const canSave = computed(() => {
  const url = activeTab.value?.url ?? ''
  return url !== '' && url !== 'about:blank' && (scope.value === 'global' || activeSession.value !== null)
})

function folderLocation(node: BookmarkNodeView, byId: ReadonlyMap<string, BookmarkNodeView>): string {
  const parts: string[] = []
  let cursor = node.parentId
  const seen = new Set<string>()
  while (cursor !== '' && !seen.has(cursor)) {
    seen.add(cursor)
    const parent = byId.get(cursor)
    if (parent === undefined) break
    parts.unshift(parent.title)
    cursor = parent.parentId
  }
  const rootLabel = node.root === 'toolbar' ? '书签栏' : '其他书签'
  return [rootLabel, ...parts].join(' / ')
}

const existingMatches = computed(() => {
  const url = activeTab.value?.url ?? ''
  if (url === '') return []
  const globalById = new Map(globalBookmarkNodes.value.map((node) => [node.bookmarkId, node]))
  const sessionById = new Map(sessionBookmarkNodes.value.map((node) => [node.bookmarkId, node]))
  const matches: Array<{ node: BookmarkNodeView; location: string }> = []
  for (const node of globalBookmarkNodes.value) {
    if (node.kind === 'url' && node.url === url) {
      matches.push({ node, location: folderLocation(node, globalById) })
    }
  }
  for (const node of sessionBookmarkNodes.value) {
    if (node.kind === 'url' && node.url === url) {
      matches.push({ node, location: folderLocation(node, sessionById) })
    }
  }
  return matches
})

const folderOptions = computed(() => {
  const nodes = scope.value === 'global' ? globalBookmarkNodes.value : sessionBookmarkNodes.value
  const options: Array<{ value: string; label: string }> = [
    { value: 'toolbar:', label: '书签栏' },
    { value: 'other:', label: '其他书签' },
  ]
  const visited = new Set<string>()
  const walk = (root: 'toolbar' | 'other', parentId: string, depth: number): void => {
    if (depth >= 16) return
    const prefix = `${root === 'toolbar' ? '书签栏' : '其他书签'} / ${'  '.repeat(depth)}`
    for (const node of nodes
      .filter((item) => item.root === root && item.parentId === parentId && item.kind === 'folder')
      .sort((a, b) => a.position - b.position)) {
      if (visited.has(node.bookmarkId)) continue
      visited.add(node.bookmarkId)
      options.push({ value: `${root}:${node.bookmarkId}`, label: `${prefix}${node.title}` })
      walk(root, node.bookmarkId, depth + 1)
      visited.delete(node.bookmarkId)
    }
  }
  walk('toolbar', '', 0)
  walk('other', '', 0)
  return options
})

async function chooseScope(next: BookmarkScope): Promise<void> {
  scope.value = next
  folderChoice.value = 'toolbar:'
  await store.invoke('settings_update', { patch: { defaultBookmarkScope: next } })
}

async function removeExisting(bookmarkId: string): Promise<void> {
  await removeBookmark(bookmarkId)
}

async function save(): Promise<void> {
  const tab = activeTab.value
  if (tab === null || !canSave.value) return
  saving.value = true
  try {
    const colon = folderChoice.value.indexOf(':')
    const root = folderChoice.value.slice(0, colon) === 'other' ? 'other' : 'toolbar'
    const parentId = colon >= 0 ? folderChoice.value.slice(colon + 1) : ''
    const ok = await saveBookmarkFromStar({
      scope: scope.value,
      title: titleDraft.value.trim() === '' ? tab.title : titleDraft.value.trim(),
      url: tab.url,
      root,
      parentId,
    })
    if (ok) await closeOverlayPanel('bookmark-star')
  } finally {
    saving.value = false
  }
}

watch(
  () => activeTab.value?.url ?? '',
  () => {
    titleDraft.value = activeTab.value?.title ?? ''
  },
  { immediate: true },
)

onMounted(() => {
  titleDraft.value = activeTab.value?.title ?? ''
  scope.value = store.defaultBookmarkScope
  void loadBookmarkTree()
})
</script>
