<!--
  地址栏自动补全下拉浮层（Layer 4 `omnibox`）：
  - 运行于 overlayView（位于 page/plugin/devtools/shield 之上），彻底避免被原生网页视图遮挡；
  - 伴随地址栏输入的被动浮层：不夺键盘焦点、实色 bg-card 不透底、严格隔离当前身份。
-->
<template>
  <div
    id="omnibox-listbox"
    data-testid="omnibox-dropdown"
    role="listbox"
    aria-label="当前身份地址栏建议"
    class="shell-popover-card !bg-card !p-0 flex h-full w-full flex-col overflow-hidden text-xs text-text-primary"
    @pointerdown.prevent
  >
    <div ref="listEl" class="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
      <button
        v-for="(item, index) in visibleItems"
        :key="item.id"
        type="button"
        role="option"
        :aria-selected="index === highlightedIndex"
        data-testid="omnibox-suggestion"
        :data-suggestion-kind="item.kind"
        :class="
          cn(
            'flex h-[44px] w-full items-center gap-2.5 rounded-[var(--radius-item)] px-2.5 text-left transition-colors',
            index === highlightedIndex ? 'bg-well text-text-primary' : 'hover:bg-well/60',
          )
        "
        @pointerdown.prevent="selectItem(item)"
        @click.prevent="selectItem(item)"
      >
        <span class="flex h-4 w-4 shrink-0 items-center justify-center text-text-muted" aria-hidden="true">
          <SiteFavicon
            v-if="item.kind === 'tab' || item.kind === 'bookmark'"
            :src="item.faviconUrl ?? null"
            fallback="globe"
          />
          <svg
            v-else-if="item.kind === 'history'"
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          >
            <circle cx="12" cy="12" r="9" />
            <polyline points="12 7 12 12 15.5 14" />
          </svg>
          <svg
            v-else-if="item.kind === 'action-url'"
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          >
            <circle cx="12" cy="12" r="10" />
            <line x1="2" y1="12" x2="22" y2="12" />
            <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
          </svg>
          <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
        </span>

        <div class="min-w-0 flex-1 leading-tight">
          <div class="truncate text-xs font-medium text-text-primary">{{ item.title }}</div>
          <div class="mt-0.5 truncate text-2xs text-text-muted">{{ item.subtitle }}</div>
        </div>

        <span
          :class="
            cn(
              'shrink-0 rounded px-1.5 py-0.5 text-2xs font-medium',
              item.kind === 'tab' || item.kind === 'action-url' || item.kind === 'action-search'
                ? 'bg-accent/15 text-accent'
                : 'bg-well text-text-muted',
            )
          "
        >
          {{ omniboxKindBadge(item.kind) }}
        </span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { OmniboxDropdownProps, OmniboxSuggestionItem, SurfaceSpec } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { useShellStore } from '../../store'
import SiteFavicon from '../browser/SiteFavicon.vue'

const props = defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()
const listEl = ref<HTMLElement | null>(null)
const selecting = ref(false)

const omniboxProps = computed<OmniboxDropdownProps>(() => {
  if (props.surface.content.key === 'omnibox') return props.surface.content.props
  return { sessionId: null, activeIndex: 0, items: [] }
})

const activeSessionId = computed(
  () => store.activeSession?.id ?? store.snapshot?.window.activeSessionId ?? omniboxProps.value.sessionId,
)

/** 纵深隔离防御：渲染前二次过滤跨身份候选，杜绝投影切换瞬间串味。 */
const visibleItems = computed<OmniboxSuggestionItem[]>(() => {
  const sid = activeSessionId.value
  return omniboxProps.value.items.filter((item) => {
    if (item.kind === 'tab' || item.kind === 'bookmark' || item.kind === 'history') {
      return sid !== null && item.sessionId === sid
    }
    return true
  })
})

const highlightedIndex = computed(() => {
  const count = visibleItems.value.length
  if (count === 0) return -1
  const raw = omniboxProps.value.activeIndex
  return raw >= 0 && raw < count ? raw : 0
})

function omniboxKindBadge(kind: OmniboxSuggestionItem['kind']): string {
  switch (kind) {
    case 'tab':
      return '切换标签'
    case 'bookmark':
      return '书签'
    case 'history':
      return '历史'
    case 'action-url':
      return '访问'
    case 'action-search':
      return '搜索'
  }
}

async function selectItem(item: OmniboxSuggestionItem): Promise<void> {
  if (selecting.value) return
  selecting.value = true
  try {
    const currentSessionId = activeSessionId.value
    await store.closeSurface(props.surface.surfaceId)
    if (item.kind === 'tab') {
      if (currentSessionId === null || item.sessionId !== currentSessionId) return
      await store.invoke('tab_activate', { tabId: item.tabId, sessionId: item.sessionId })
      return
    }
    if (item.kind === 'bookmark' || item.kind === 'history') {
      if (currentSessionId === null || item.sessionId !== currentSessionId) return
      await store.invoke('nav_go', { input: item.url })
      return
    }
    await store.invoke('nav_go', { input: item.rawInput })
  } finally {
    selecting.value = false
  }
}

watch(
  () => highlightedIndex.value,
  (index) => {
    if (index < 0) return
    void nextTick(() => {
      const options = listEl.value?.querySelectorAll<HTMLElement>('[data-testid="omnibox-suggestion"]')
      options?.[index]?.scrollIntoView({ block: 'nearest' })
    })
  },
)
</script>
