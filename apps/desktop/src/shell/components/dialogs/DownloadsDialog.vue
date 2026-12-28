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
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { DownloadSummary, OverlayAnchorRect, SurfaceSpec } from '@ginko/desktop-contracts'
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

// 浮层是独立渲染器：打开时拉取一次明细，并随 `store.downloadsRevision` 响应刷新；
// 仅在存在进行中下载时启动 800ms 进度轮询，空闲态零轮询。
const downloads = ref<DownloadSummary[]>([])
let refreshTimer: ReturnType<typeof setInterval> | null = null
let unmounted = false
let loadSeq = 0

const shouldPoll = computed(
  () =>
    store.activeSession !== null &&
    (store.hasActiveDownloads || downloads.value.some((item) => item.state === 'progressing')),
)

function syncPollTimer(active: boolean): void {
  if (active && !unmounted) {
    if (refreshTimer === null) {
      refreshTimer = setInterval(() => {
        void loadDownloads()
      }, 800)
    }
    return
  }
  if (refreshTimer !== null) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
}

async function loadDownloads(): Promise<void> {
  // 没有活跃身份时不发注定失败的请求（会在提示栈里堆积错误）。
  if (store.activeSession === null) {
    downloads.value = []
    return
  }
  const seq = ++loadSeq
  const result = await store.invoke('download_list', {})
  if (unmounted || seq !== loadSeq) return
  if (result !== null) downloads.value = result.downloads
}

watch(
  shouldPoll,
  (active) => {
    syncPollTimer(active)
  },
  { immediate: true },
)

watch(
  () => [store.downloadsRevision, store.activeSession?.id ?? null] as const,
  () => {
    void loadDownloads()
  },
)

onMounted(() => {
  void loadDownloads()
})

onBeforeUnmount(() => {
  unmounted = true
  syncPollTimer(false)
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
