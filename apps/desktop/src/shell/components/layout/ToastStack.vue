<!--
  notice 平面内的提示栈（一次性提示 / Flash Notice，`decisions/0056`）：
  - 固定宽度与两档确定高度（折叠 68px / 展开 160px），与 main 的 `noticeRegionBounds` 共用 contracts 常量；
  - 折叠态固定两行显示（无 detail 时 message 两行截断；有 detail 时各一行），实际溢出时显示「更多」；
  - 点击「更多」原地展开完整文案并暂停 TTL，点击「收起」恢复倒计时，右上角 × 关闭。
-->
<template>
  <div
    ref="stackRef"
    class="pointer-events-none flex h-full w-full flex-col justify-end"
    :style="stackStyle"
    aria-live="polite"
    data-testid="notice-stack"
  >
    <div
      v-for="notice in notices"
      :key="notice.noticeId"
      class="shell-notice-card pointer-events-auto flex w-full shrink-0 flex-col text-left text-xs"
      :style="itemStyle(notice)"
      :class="severityClass(notice.severity)"
      :role="notice.severity === 'error' || notice.severity === 'warning' ? 'alert' : 'status'"
      :data-testid="`notice-${notice.severity}`"
      :data-expanded="notice.expanded === true ? 'true' : 'false'"
    >
      <template v-if="notice.expanded === true">
        <div class="mb-1 flex shrink-0 items-center justify-between gap-1.5">
          <div class="flex min-w-0 items-center gap-1.5">
            <span
              v-if="notice.untrusted === true"
              class="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning-ink"
              title="文案含网页派生内容"
            >
              不可信
            </span>
            <span
              v-if="(notice.repeatCount ?? 1) > 1"
              class="shrink-0 rounded bg-well px-1.5 py-0.5 text-2xs font-medium tabular-nums text-text-secondary"
            >
              ×{{ notice.repeatCount }}
            </span>
          </div>
          <button
            type="button"
            class="shell-notice-close"
            title="关闭"
            aria-label="关闭通知"
            data-testid="notice-dismiss"
            @click="dismiss(notice.noticeId)"
          >
            ×
          </button>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto pr-0.5 select-text" tabindex="0">
          <p class="whitespace-pre-wrap break-words font-medium leading-[18px] text-text-primary">
            {{ notice.message }}
          </p>
          <p
            v-if="notice.detail !== undefined && notice.detail !== ''"
            class="mt-1 whitespace-pre-wrap break-words text-2xs leading-4 text-text-muted"
          >
            {{ notice.detail }}
          </p>
        </div>
        <div class="mt-1 flex shrink-0 items-center justify-end">
          <button
            type="button"
            class="shell-notice-more"
            aria-expanded="true"
            data-testid="notice-toggle-expand"
            @click="toggleExpand(notice.noticeId, false)"
          >
            收起
          </button>
        </div>
      </template>

      <template v-else>
        <div class="relative flex min-h-0 flex-1 items-start gap-1.5">
          <div class="flex min-w-0 flex-1 flex-col justify-center self-stretch">
            <p
              :ref="(el) => setTextRef(messageRefs, notice.noticeId, el)"
              class="break-words font-medium leading-[18px] text-text-primary"
              :class="
                notice.detail !== undefined && notice.detail !== '' ? 'truncate' : 'whitespace-pre-wrap line-clamp-2'
              "
            >
              <span
                v-if="notice.untrusted === true"
                class="mr-1 inline-block rounded bg-warning/15 px-1 py-0.5 align-baseline text-2xs font-medium leading-none text-warning-ink"
                title="文案含网页派生内容"
              >
                不可信
              </span>
              {{ notice.message }}
            </p>
            <p
              v-if="notice.detail !== undefined && notice.detail !== ''"
              :ref="(el) => setTextRef(detailRefs, notice.noticeId, el)"
              class="mt-0.5 truncate text-2xs leading-4 text-text-muted"
            >
              {{ notice.detail }}
            </p>
          </div>
          <div class="flex shrink-0 flex-col items-end justify-between self-stretch">
            <div class="flex items-center gap-1">
              <span
                v-if="(notice.repeatCount ?? 1) > 1"
                class="rounded bg-well px-1 py-0.5 text-2xs font-medium leading-none tabular-nums text-text-secondary"
              >
                ×{{ notice.repeatCount }}
              </span>
              <button
                type="button"
                class="shell-notice-close"
                title="关闭"
                aria-label="关闭通知"
                data-testid="notice-dismiss"
                @click="dismiss(notice.noticeId)"
              >
                ×
              </button>
            </div>
            <button
              v-if="isOverflowing(notice.noticeId)"
              type="button"
              class="shell-notice-more"
              aria-expanded="false"
              data-testid="notice-toggle-expand"
              @click="toggleExpand(notice.noticeId, true)"
            >
              更多
            </button>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  NOTICE_ITEM_EXPANDED_HEIGHT_PX,
  NOTICE_ITEM_GAP_PX,
  NOTICE_ITEM_HEIGHT_PX,
  NOTICE_REGION_INSET_PX,
  type NoticeSeverity,
  type NoticeSpec,
} from '@ginko/desktop-contracts'
import { useShellStore } from '../../store'

const store = useShellStore()
const notices = computed(() => store.notices)
const stackRef = ref<HTMLElement | null>(null)
const messageRefs = new Map<string, HTMLElement>()
const detailRefs = new Map<string, HTMLElement>()
const overflowingIds = ref<ReadonlySet<string>>(new Set())
let resizeObserver: ResizeObserver | null = null
let disposed = false

/** 与 main 的 `noticeRegionBounds` 共用同一组常量（条目高度 / 间距 / 内边距）。 */
const stackStyle = computed(() => ({
  gap: `${NOTICE_ITEM_GAP_PX}px`,
  padding: `${NOTICE_REGION_INSET_PX}px`,
}))

function itemStyle(notice: NoticeSpec): { height: string } {
  const height = notice.expanded === true ? NOTICE_ITEM_EXPANDED_HEIGHT_PX : NOTICE_ITEM_HEIGHT_PX
  return { height: `${height}px` }
}

function setTextRef(map: Map<string, HTMLElement>, noticeId: string, el: unknown): void {
  if (el instanceof HTMLElement) map.set(noticeId, el)
  else map.delete(noticeId)
}

function hasTextOverflow(el: HTMLElement | undefined): boolean {
  if (el === undefined) return false
  return el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1
}

function measureOverflow(): void {
  const next = new Set<string>()
  for (const notice of notices.value) {
    if (notice.expanded === true) {
      if (overflowingIds.value.has(notice.noticeId)) next.add(notice.noticeId)
      continue
    }
    if (hasTextOverflow(messageRefs.get(notice.noticeId)) || hasTextOverflow(detailRefs.get(notice.noticeId))) {
      next.add(notice.noticeId)
    }
  }
  const prev = overflowingIds.value
  if (next.size === prev.size && [...next].every((id) => prev.has(id))) return
  overflowingIds.value = next
}

function isOverflowing(noticeId: string): boolean {
  return overflowingIds.value.has(noticeId)
}

function severityClass(severity: NoticeSeverity): string {
  if (severity === 'error') return 'shell-notice-error'
  if (severity === 'warning') return 'shell-notice-warning'
  if (severity === 'success') return 'shell-notice-success'
  return 'shell-notice-info'
}

function dismiss(noticeId: string): void {
  store.dismissNotice(noticeId)
}

function toggleExpand(noticeId: string, expanded: boolean): void {
  store.setNoticeExpanded(noticeId, expanded)
}

onMounted(() => {
  void nextTick(measureOverflow)
  window.addEventListener('resize', measureOverflow)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(measureOverflow)
    if (stackRef.value !== null) resizeObserver.observe(stackRef.value)
  }
  void document.fonts?.ready.then(() => {
    if (!disposed) measureOverflow()
  })
})

onBeforeUnmount(() => {
  disposed = true
  window.removeEventListener('resize', measureOverflow)
  resizeObserver?.disconnect()
  resizeObserver = null
  messageRefs.clear()
  detailRefs.clear()
})

watch(
  notices,
  () => {
    void nextTick(measureOverflow)
  },
  { deep: true, flush: 'post' },
)
</script>
