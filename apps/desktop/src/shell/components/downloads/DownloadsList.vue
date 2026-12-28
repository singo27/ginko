<!-- 下载记录共享列表：状态 / 进度 / 打开 / 显示 / 取消 / 重新下载 / 复制路径（气泡与设置分栏共用）。 -->
<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div
        v-for="row in rows"
        :key="row.id"
        data-testid="download-row"
        class="flex items-start gap-2 rounded px-2 py-2 hover:bg-well"
        @contextmenu.prevent.stop="openRowMenu(row.id)"
      >
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5">
            <span class="truncate text-xs" :title="row.fileName">{{ row.fileName }}</span>
            <span class="shrink-0 rounded px-1 text-2xs" :class="TONE_CLASS[row.view.tone]">
              {{ row.view.stateLabel }}
            </span>
          </div>
          <div class="mt-0.5 flex items-center gap-2 text-2xs text-text-muted">
            <span>{{ row.view.sizeLabel }}</span>
            <span v-if="row.view.progressPercent !== null">{{ row.view.progressPercent }}%</span>
            <span v-if="row.host !== ''" class="truncate" :title="row.url">{{ row.host }}</span>
          </div>
          <progress
            v-if="row.view.progressPercent !== null"
            class="shell-progress mt-1"
            :value="row.receivedBytes"
            :max="row.totalBytes"
          />
          <div v-if="row.view.canRetry" class="mt-0.5">
            <button
              data-testid="download-retry"
              class="text-2xs text-accent hover:underline"
              :title="'重新下载：' + row.url"
              @click="retry(row.id)"
            >
              重新下载
            </button>
          </div>
        </div>
        <div class="flex shrink-0 flex-col items-end gap-1">
          <div class="flex items-center gap-2">
            <button
              v-if="row.view.canOpen"
              data-testid="download-open"
              class="text-2xs text-accent hover:underline"
              @click="invoke('download_open', { downloadId: row.id })"
            >
              打开
            </button>
            <button
              v-if="row.view.canReveal"
              data-testid="download-reveal"
              class="text-2xs text-text-muted hover:text-text-primary"
              @click="invoke('download_showInFolder', { downloadId: row.id })"
            >
              显示
            </button>
            <button
              v-if="row.view.canCancel"
              data-testid="download-cancel"
              class="text-2xs text-danger hover:underline"
              @click="cancel(row.id)"
            >
              取消
            </button>
          </div>
          <button
            v-if="row.view.canReveal && row.savePath"
            data-testid="download-copy-path"
            class="text-2xs text-text-muted hover:text-text-primary"
            :title="row.savePath"
            @click="copyPath(row.savePath)"
          >
            复制路径
          </button>
        </div>
      </div>
      <div v-if="rows.length === 0" data-testid="downloads-empty" class="py-8 text-center text-xs text-text-muted">
        <p>{{ emptyTitle }}</p>
        <p v-if="emptyHint !== ''" class="mt-1 text-2xs">{{ emptyHint }}</p>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { CommandName, DownloadSummary } from '@ginko/desktop-contracts'
import { describeDownload, downloadHostLabel, type DownloadTone } from '../../downloads-view'
import { useShellStore } from '../../store'

const props = withDefaults(
  defineProps<{
    downloads: DownloadSummary[]
    emptyTitle?: string
    emptyHint?: string
  }>(),
  {
    emptyTitle: '暂无下载记录。',
    emptyHint: '',
  },
)

const emit = defineEmits<{ refresh: [] }>()

const store = useShellStore()

const rows = computed(() =>
  props.downloads.map((download) => ({
    ...download,
    view: describeDownload(download),
    host: downloadHostLabel(download.url),
  })),
)

const TONE_CLASS: Record<DownloadTone, string> = {
  active: 'bg-accent/15 text-accent',
  success: 'bg-success/15 text-success',
  muted: 'bg-well text-text-muted',
  danger: 'bg-danger/15 text-danger',
}

async function invoke<C extends CommandName>(
  channel: C,
  payload: Parameters<typeof store.invoke<C>>[1],
): Promise<void> {
  await store.invoke(channel, payload)
}

async function cancel(downloadId: string): Promise<void> {
  await store.invoke('download_cancel', { downloadId })
  emit('refresh')
}

async function retry(downloadId: string): Promise<void> {
  await store.invoke('download_retry', { downloadId })
  emit('refresh')
}

function openRowMenu(downloadId: string): void {
  void store.shellUi('download_showMenu', { downloadId })
}

async function copyPath(path: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(path)
    store.pushNotice('info', '已复制文件路径')
  } catch {
    store.pushNotice('error', '复制失败，请手动选择路径')
  }
}
</script>
