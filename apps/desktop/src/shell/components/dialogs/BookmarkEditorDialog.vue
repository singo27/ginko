<!--
  书签栏 / 书签气泡就地编辑与新建锚定卡片（Layer 4 `popover:bookmark-editor`）：
  允许不离开当前网页直接修改书签/文件夹名称、网址、全局/身份作用域与所属文件夹，或新建书签与文件夹。
-->
<template>
  <PopoverSurface
    :surface-id="surface.surfaceId"
    :anchor="anchor"
    :width="348"
    :preferred-max-height="440"
    @close="close"
  >
    <div data-testid="bookmark-editor-popover" class="flex min-h-0 flex-1 flex-col gap-2.5 text-xs">
      <div class="flex items-center justify-between">
        <span class="font-semibold text-text-primary">{{ headerTitle }}</span>
        <button type="button" class="shell-nav-btn" title="关闭（Esc）" @click="close">×</button>
      </div>

      <label class="flex flex-col gap-1">
        <span class="text-2xs text-text-muted">{{ isFolderMode ? '文件夹名称' : '名称' }}</span>
        <input
          ref="titleInput"
          v-model="titleDraft"
          data-testid="bookmark-editor-title"
          class="shell-field !mb-0 !h-7 !text-xs"
          :placeholder="isFolderMode ? '输入文件夹名称' : '书签标题'"
          @keydown.enter="onImeSafeEnter($event, () => void submit())"
        />
      </label>

      <label v-if="!isFolderMode" class="flex flex-col gap-1">
        <span class="text-2xs text-text-muted">网址</span>
        <input
          ref="urlInput"
          v-model="urlDraft"
          data-testid="bookmark-editor-url"
          class="shell-field !mb-0 !h-7 !text-xs"
          placeholder="https://example.com"
          @keydown.enter="onImeSafeEnter($event, () => void submit())"
        />
      </label>

      <div class="flex flex-col gap-1">
        <span class="text-2xs text-text-muted">作用域</span>
        <div class="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            data-testid="bookmark-editor-scope-global"
            :class="
              cn(
                'h-7 rounded-[6px] border px-2 text-xs font-medium transition-colors',
                scopeDraft === 'global'
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-border-subtle bg-card text-text-secondary hover:bg-well',
              )
            "
            @click="switchScope('global')"
          >
            全局（所有身份）
          </button>
          <button
            type="button"
            data-testid="bookmark-editor-scope-session"
            :disabled="activeSession === null"
            :class="
              cn(
                'flex h-7 items-center justify-center gap-1.5 rounded-[6px] border px-2 text-xs font-medium transition-colors disabled:opacity-40',
                scopeDraft === 'session'
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-border-subtle bg-card text-text-secondary hover:bg-well',
              )
            "
            @click="switchScope('session')"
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
        <span class="text-2xs text-text-muted">所在位置</span>
        <select v-model="folderChoice" data-testid="bookmark-editor-folder" class="shell-field !mb-0 !h-7 !text-xs">
          <option v-for="option in folderOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>
      </label>

      <div v-if="errorMessage !== ''" class="text-2xs text-danger" data-testid="bookmark-editor-error">
        {{ errorMessage }}
      </div>

      <div class="mt-1 flex items-center justify-between gap-2">
        <button
          v-if="editorProps.mode === 'edit'"
          type="button"
          data-testid="bookmark-editor-delete"
          :class="cn('shell-btn !h-7', confirmDelete ? 'bg-danger/15 font-medium text-danger' : 'text-danger')"
          :disabled="busy"
          @click="handleDelete"
        >
          {{ confirmDelete ? '再点确认删除' : '删除' }}
        </button>
        <span v-else />

        <div class="flex items-center gap-2">
          <button type="button" class="shell-btn !h-7" :disabled="busy" @click="close">取消</button>
          <button
            type="button"
            data-testid="bookmark-editor-submit"
            class="shell-btn-primary !h-7"
            :disabled="busy || !canSubmit"
            @click="submit"
          >
            {{ editorProps.mode === 'edit' ? '保存' : editorProps.mode === 'create-folder' ? '创建' : '添加' }}
          </button>
        </div>
      </div>
    </div>
  </PopoverSurface>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type {
  BookmarkEditorProps,
  BookmarkNodeView,
  BookmarkScope,
  OverlayAnchorRect,
  SurfaceSpec,
} from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { identityClass } from '../../identity'
import { onImeSafeEnter } from '../../ime'
import { useRecords } from '../../composables/useRecords'
import { useShellStore } from '../../store'
import { isFolderSelfOrDescendant } from '../bookmarks/bookmark-drag'
import PopoverSurface from '../overlay/PopoverSurface.vue'

const props = defineProps<{ surface: SurfaceSpec }>()
const anchor = computed<OverlayAnchorRect>(() =>
  props.surface.geometry.kind === 'anchored' ? props.surface.geometry.anchor : { x: 0, y: 0, width: 0, height: 0 },
)

const store = useShellStore()
const activeSession = computed(() => store.activeSession)
const { globalBookmarkNodes, sessionBookmarkNodes, loadBookmarkTree, loadBookmarks } = useRecords()

const editorProps = computed<BookmarkEditorProps>(() => {
  if (props.surface.content.key === 'popover:bookmark-editor') {
    return props.surface.content.props
  }
  return { mode: 'create-url', scope: 'global', root: 'toolbar', parentId: '' }
})

const editingNode = computed<BookmarkNodeView | null>(() => {
  const current = editorProps.value
  if (current.mode !== 'edit') return null
  return (
    globalBookmarkNodes.value.find((item) => item.bookmarkId === current.bookmarkId) ??
    sessionBookmarkNodes.value.find((item) => item.bookmarkId === current.bookmarkId) ??
    null
  )
})

const isFolderMode = computed(() => {
  if (editorProps.value.mode === 'create-folder') return true
  if (editorProps.value.mode === 'edit') return editingNode.value?.kind === 'folder'
  return false
})

const headerTitle = computed(() => {
  if (editorProps.value.mode === 'create-folder') return '新建文件夹'
  if (editorProps.value.mode === 'create-url') return '添加书签'
  return editingNode.value?.kind === 'folder' ? '编辑文件夹' : '编辑书签'
})

const titleDraft = ref('')
const urlDraft = ref('')
const scopeDraft = ref<BookmarkScope>('global')
const folderChoice = ref('toolbar:')
const errorMessage = ref('')
const busy = ref(false)
const confirmDelete = ref(false)
const titleInput = ref<HTMLInputElement | null>(null)
const urlInput = ref<HTMLInputElement | null>(null)
let deleteTimer: ReturnType<typeof setTimeout> | null = null
let hydrated = false
let hydratedSpec: BookmarkEditorProps | null = null

const canSubmit = computed(() => {
  if (scopeDraft.value === 'session' && activeSession.value === null) return false
  if (isFolderMode.value) return titleDraft.value.trim() !== ''
  return urlDraft.value.trim() !== ''
})

const folderOptions = computed(() => {
  const nodes = scopeDraft.value === 'global' ? globalBookmarkNodes.value : sessionBookmarkNodes.value
  const editingFolderId =
    editorProps.value.mode === 'edit' && editingNode.value?.kind === 'folder' ? editingNode.value.bookmarkId : null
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
      if (editingFolderId !== null && isFolderSelfOrDescendant(editingFolderId, node.bookmarkId, nodes)) continue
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

function switchScope(next: BookmarkScope): void {
  if (scopeDraft.value === next) return
  scopeDraft.value = next
  const currentRoot = folderChoice.value.startsWith('other:') ? 'other:' : 'toolbar:'
  folderChoice.value = currentRoot
}

function hydrateFromProps(): boolean {
  errorMessage.value = ''
  confirmDelete.value = false
  const spec = editorProps.value
  if (spec.mode === 'edit') {
    const node = editingNode.value
    if (node === null) return false
    titleDraft.value = node.title
    urlDraft.value = node.url ?? ''
    scopeDraft.value = node.scope
    folderChoice.value = `${node.root}:${node.parentId}`
    hydrated = true
    return true
  }
  titleDraft.value = spec.initialTitle ?? ''
  urlDraft.value = spec.initialUrl ?? ''
  scopeDraft.value = spec.scope
  folderChoice.value = `${spec.root}:${spec.parentId}`
  hydrated = true
  return true
}

function parseFolderChoice(): { root: 'toolbar' | 'other'; parentId: string } {
  const colon = folderChoice.value.indexOf(':')
  const root = folderChoice.value.slice(0, colon) === 'other' ? 'other' : 'toolbar'
  const parentId = colon >= 0 ? folderChoice.value.slice(colon + 1) : ''
  return { root, parentId }
}

function normalizeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? candidate : null
  } catch {
    return null
  }
}

async function close(): Promise<void> {
  await store.closeSurface(props.surface.surfaceId)
}

async function submit(): Promise<void> {
  if (!canSubmit.value || busy.value) return
  errorMessage.value = ''
  const { root, parentId } = parseFolderChoice()
  const sessionId = activeSession.value?.id ?? null
  if (scopeDraft.value === 'session' && sessionId === null) return

  busy.value = true
  try {
    const spec = editorProps.value
    if (spec.mode === 'create-folder') {
      const title = titleDraft.value.trim()
      if (title === '') return
      const created = await store.invoke('bookmark_createFolder', {
        scope: scopeDraft.value,
        ...(scopeDraft.value === 'session' && sessionId !== null ? { sessionId } : {}),
        root,
        parentId,
        title,
      })
      if (created === null) {
        errorMessage.value = '创建文件夹失败'
        return
      }
      if (spec.position !== undefined) {
        await store.invoke('bookmark_move', {
          bookmarkId: created.node.bookmarkId,
          root,
          parentId,
          position: spec.position,
        })
      }
    } else if (spec.mode === 'create-url') {
      const normalizedUrl = normalizeHttpUrl(urlDraft.value)
      if (normalizedUrl === null) {
        errorMessage.value = '请输入有效的 http(s) 网址'
        return
      }
      const title = titleDraft.value.trim() || normalizedUrl
      const added = await store.invoke('bookmark_add', {
        scope: scopeDraft.value,
        ...(scopeDraft.value === 'session' && sessionId !== null ? { sessionId } : {}),
        root,
        parentId,
        title,
        url: normalizedUrl,
      })
      if (added === null) {
        errorMessage.value = '添加书签失败：仅支持 http(s) 网址'
        return
      }
      if (spec.position !== undefined) {
        await store.invoke('bookmark_move', {
          bookmarkId: added.bookmark.bookmarkId,
          root,
          parentId,
          position: spec.position,
        })
      }
    } else {
      const node = editingNode.value
      if (node === null) return
      let normalizedUrl: string | undefined
      if (node.kind === 'url') {
        const parsed = normalizeHttpUrl(urlDraft.value)
        if (parsed === null) {
          errorMessage.value = '请输入有效的 http(s) 网址'
          return
        }
        normalizedUrl = parsed
      }
      const nextTitle = titleDraft.value.trim() || (normalizedUrl ?? '')
      if (nextTitle === '') {
        errorMessage.value = '名称不能为空'
        return
      }
      const updatePayload: { bookmarkId: string; title?: string; url?: string } = {
        bookmarkId: node.bookmarkId,
        title: nextTitle,
        ...(normalizedUrl !== undefined ? { url: normalizedUrl } : {}),
      }
      const updated = await store.invoke('bookmark_update', updatePayload)
      if (updated === null) {
        errorMessage.value = '保存失败：请检查输入内容'
        return
      }
      if (node.scope !== scopeDraft.value || node.root !== root || node.parentId !== parentId) {
        const moved = await store.invoke('bookmark_move', {
          bookmarkId: node.bookmarkId,
          root,
          parentId,
          targetScope: scopeDraft.value,
          ...(scopeDraft.value === 'session' && sessionId !== null ? { targetSessionId: sessionId } : {}),
        })
        if (moved === null) {
          errorMessage.value = '移动位置失败'
          return
        }
      }
    }
    await Promise.all([loadBookmarkTree(), loadBookmarks()])
    await close()
  } finally {
    busy.value = false
  }
}

async function handleDelete(): Promise<void> {
  const node = editingNode.value
  if (node === null || busy.value) return
  if (!confirmDelete.value) {
    confirmDelete.value = true
    if (deleteTimer !== null) clearTimeout(deleteTimer)
    deleteTimer = setTimeout(() => {
      confirmDelete.value = false
      deleteTimer = null
    }, 3000)
    return
  }
  if (deleteTimer !== null) clearTimeout(deleteTimer)
  deleteTimer = null
  confirmDelete.value = false
  busy.value = true
  try {
    await store.invoke('bookmark_remove', { bookmarkId: node.bookmarkId })
    await Promise.all([loadBookmarkTree(), loadBookmarks()])
    await close()
  } finally {
    busy.value = false
  }
}

watch(
  [editorProps, () => editingNode.value?.bookmarkId ?? ''],
  ([nextSpec]) => {
    if (nextSpec !== hydratedSpec) {
      hydrated = false
      hydratedSpec = nextSpec
    }
    if (!hydrated) hydrateFromProps()
  },
  { immediate: true },
)

onMounted(async () => {
  await loadBookmarkTree()
  if (!hydrated) hydrateFromProps()
  await nextTick()
  if (editorProps.value.mode === 'create-url' && urlDraft.value === '') {
    urlInput.value?.focus()
  } else {
    titleInput.value?.focus()
    titleInput.value?.select()
  }
})

onBeforeUnmount(() => {
  if (deleteTimer !== null) clearTimeout(deleteTimer)
})
</script>
