<!-- 下载内容（设置 › 个人数据）：当前身份下载记录（搜索 / 打开 / 显示 / 取消 / 重新下载 / 复制路径 / 清空记录）。 -->
<template>
  <div data-testid="downloads-workspace" class="flex min-h-0 flex-1 flex-col bg-card">
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-card px-4 py-2 text-xs">
      <span class="text-2xs text-text-secondary">
        {{
          searching
            ? `搜索「${query.trim()}」· 匹配 ${filtered.length} / ${store.downloads.length} 条`
            : `共 ${store.downloads.length} 条下载记录`
        }}
      </span>
      <span class="flex-1" />
      <input
        v-model="query"
        data-testid="downloads-search-input"
        class="shell-field !mb-0 !h-7 !w-56"
        placeholder="搜索文件名、网址或站点"
      />
      <button
        class="shell-btn-danger !h-7"
        data-testid="downloads-clear"
        :disabled="store.downloads.length === 0"
        title="只清空记录，不删除已下载的文件"
        @click="clearAll"
      >
        清空记录
      </button>
    </div>

    <div class="flex min-h-0 flex-1 flex-col px-2 py-2">
      <DownloadsList :downloads="filtered" :empty-title="emptyTitle" :empty-hint="emptyHint" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { filterDownloads } from '../../downloads-view'
import { useShellStore } from '../../store'
import DownloadsList from './DownloadsList.vue'

const store = useShellStore()
const query = ref('')
const searching = computed(() => query.value.trim() !== '')
const filtered = computed(() => filterDownloads(store.downloads, query.value))

const emptyTitle = computed(() => (searching.value ? '没有匹配的下载。' : '暂无下载记录。'))
const emptyHint = computed(() => (searching.value ? '换个关键词试试。' : ''))

async function clearAll(): Promise<void> {
  const result = await store.invoke('download_clear', {})
  if (result !== null) store.pushNotice('info', `已清空 ${result.deletedCount} 条下载记录（文件保留）`)
}
</script>
