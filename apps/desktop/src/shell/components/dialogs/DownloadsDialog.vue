<!-- 下载记录锚定气泡（Layer 4 Popover：复用共享下载列表，页脚跳转设置 › 下载内容）。 -->
<template>
  <PopoverSurface
    :surface-id="surface.surfaceId"
    :anchor="anchor"
    :width="400"
    :preferred-max-height="460"
    @close="closeOverlayPanel('downloads')"
  >
    <div data-testid="downloads-popover" class="flex min-h-0 flex-1 flex-col">
      <div class="mb-2 flex items-center justify-between">
        <span class="text-xs font-semibold">
          下载 · {{ activeSession?.name ?? '' }}
          <span v-if="downloads.length > 0" class="ml-1 font-normal text-text-muted">{{ downloads.length }}</span>
        </span>
        <button class="shell-nav-btn" title="关闭（Esc）" @click="closeOverlayPanel('downloads')">×</button>
      </div>
      <DownloadsList :downloads="downloads" @refresh="loadDownloads" />
      <div class="mt-2 flex items-center justify-between border-t border-border-subtle pt-2 text-2xs">
        <button
          v-if="downloads.length > 0"
          data-testid="downloads-clear"
          class="text-text-muted hover:text-danger"
          title="只清空记录，不删除已下载的文件"
          @click="clearAll"
        >
          清空记录
        </button>
        <span v-else />
        <button data-testid="downloads-open-page" class="text-accent hover:underline" @click="openAllDownloads">
          全部下载 →
        </button>
      </div>
    </div>
  </PopoverSurface>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { DownloadSummary, OverlayAnchorRect, SurfaceSpec } from '@ginko/contracts'
import { useRecords } from '../../composables/useRecords'
import { useShellStore } from '../../store'
import DownloadsList from '../downloads/DownloadsList.vue'
import PopoverSurface from '../overlay/PopoverSurface.vue'

const props = defineProps<{ surface: SurfaceSpec }>()
const anchor = computed<OverlayAnchorRect>(() =>
  props.surface.geometry.kind === 'anchored' ? props.surface.geometry.anchor : { x: 0, y: 0, width: 0, height: 0 },
)

const store = useShellStore()
const activeSession = computed(() => store.activeSession)
const { closeOverlayPanel } = useRecords()

// 浮层是独立渲染器，拿不到 chrome 快照里的下载明细：打开时按需拉取，并短轮询进度。
const downloads = ref<DownloadSummary[]>([])
let refreshTimer: ReturnType<typeof setInterval> | null = null

async function loadDownloads(): Promise<void> {
  // 没有活跃身份时不要每秒发一次注定失败的请求（会在提示栈里堆积错误）。
  if (store.activeSession === null) return
  const result = await store.invoke('download_list', {})
  if (result !== null) downloads.value = result.downloads
}

onMounted(() => {
  void loadDownloads()
  refreshTimer = setInterval(() => {
    void loadDownloads()
  }, 800)
})

onBeforeUnmount(() => {
  if (refreshTimer !== null) clearInterval(refreshTimer)
})

async function openAllDownloads(): Promise<void> {
  await store.openPersonalDataSection('downloads')
}

async function clearAll(): Promise<void> {
  const result = await store.invoke('download_clear', {})
  if (result !== null) store.pushNotice('info', `已清空 ${result.deletedCount} 条下载记录（文件保留）`)
  await loadDownloads()
}
</script>
