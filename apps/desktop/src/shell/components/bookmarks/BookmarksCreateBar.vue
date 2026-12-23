<!-- 书签管理器行内新建表单（新建文件夹 / 添加网址书签）。 -->
<template>
  <form
    v-if="creatingKind === 'folder'"
    class="mb-3 flex flex-wrap items-center gap-2 rounded-[var(--radius-item)] border border-accent/40 bg-well/60 px-3 py-2"
    @submit.prevent="submitFolder"
    @keydown.esc.stop="$emit('cancel')"
  >
    <span class="shrink-0 rounded bg-card px-1.5 py-0.5 text-2xs text-text-muted">位置：{{ targetLabel }}</span>
    <input
      ref="folderInput"
      v-model="folderTitle"
      data-testid="bookmarks-new-folder-title"
      class="shell-field !mb-0 !h-7 min-w-[180px] flex-1 !text-xs"
      placeholder="输入新文件夹名称，回车创建"
    />
    <button type="submit" class="shell-btn-primary !h-7 shrink-0" :disabled="busy || folderTitle.trim() === ''">
      创建
    </button>
    <button type="button" class="shell-btn !h-7 shrink-0" @click="$emit('cancel')">取消</button>
  </form>

  <form
    v-else-if="creatingKind === 'url'"
    class="mb-3 flex flex-wrap items-center gap-2 rounded-[var(--radius-item)] border border-accent/40 bg-well/60 px-3 py-2"
    @submit.prevent="submitBookmark"
    @keydown.esc.stop="$emit('cancel')"
  >
    <span class="shrink-0 rounded bg-card px-1.5 py-0.5 text-2xs text-text-muted">位置：{{ targetLabel }}</span>
    <input
      ref="urlInput"
      v-model="bookmarkUrl"
      data-testid="bookmarks-new-bookmark-url"
      class="shell-field !mb-0 !h-7 min-w-[200px] flex-1 !text-xs"
      placeholder="网址，如 https://example.com"
    />
    <input
      v-model="bookmarkTitle"
      data-testid="bookmarks-new-bookmark-title"
      class="shell-field !mb-0 !h-7 w-44 !text-xs"
      placeholder="标题（留空则用网址）"
    />
    <button type="submit" class="shell-btn-primary !h-7 shrink-0" :disabled="busy || bookmarkUrl.trim() === ''">
      添加
    </button>
    <button type="button" class="shell-btn !h-7 shrink-0" @click="$emit('cancel')">取消</button>
  </form>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'

const props = defineProps<{
  creatingKind: 'folder' | 'url' | null
  targetLabel: string
  focusToken: number
  busy: boolean
}>()

const emit = defineEmits<{
  'create-folder': [title: string]
  'create-bookmark': [payload: { url: string; title: string }]
  cancel: []
}>()

const folderTitle = ref('')
const bookmarkUrl = ref('')
const bookmarkTitle = ref('')
const folderInput = ref<HTMLInputElement | null>(null)
const urlInput = ref<HTMLInputElement | null>(null)

watch(
  () => [props.creatingKind, props.focusToken] as const,
  async ([kind]) => {
    if (kind === null) {
      folderTitle.value = ''
      bookmarkUrl.value = ''
      bookmarkTitle.value = ''
      return
    }
    await nextTick()
    if (kind === 'folder') folderInput.value?.focus()
    else urlInput.value?.focus()
  },
  { immediate: true },
)

function submitFolder(): void {
  const title = folderTitle.value.trim()
  if (title === '') return
  emit('create-folder', title)
  folderTitle.value = ''
}

function submitBookmark(): void {
  const url = bookmarkUrl.value.trim()
  if (url === '') return
  emit('create-bookmark', { url, title: bookmarkTitle.value.trim() })
}
</script>
