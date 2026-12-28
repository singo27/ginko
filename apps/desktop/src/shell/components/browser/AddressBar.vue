<!--
  地址栏（browser-shell §2.1、`decisions/0056`）：
  - 融于右侧主卡片顶部 52px（上 8 + 输入壳 36 + 下 8，共享 card 底面、书签栏关闭时带底 1px border-subtle 分割线）；
  - 左侧导航键（28×28 rx=6）：后退 / 前进 / 刷新（加载中变停止）/ 可选主页；
  - 中央输入壳（bg-well rx=10，聚焦切 bg-card + accent 边框与柔和外环）：可点协议锁/HTTP（直连站点权限）/ 主域名+路径 / 缩放胶囊 / ☆ 收藏；
  - 右侧全套 28×28 图标入口：Agent 受控与授权待确认（角标 + 慢呼吸环，活跃态强制显现，可选常驻）+ 下载 / 站点权限（滑块）/ 历史 / 书签（均支持设置与右键常驻管理）。
-->
<template>
  <div
    :class="
      cn(
        'relative z-20 flex h-[52px] shrink-0 items-center gap-2 bg-card px-3 py-2',
        !preferences.bookmarkBarVisible && 'border-b border-border-subtle',
      )
    "
  >
    <div class="flex shrink-0 items-center gap-0.5 text-text-secondary">
      <button
        class="shell-nav-btn"
        :disabled="!canGoBack"
        title="后退"
        aria-label="后退"
        @click="invoke('nav_back', {})"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="15 18 9 12 15 6" />
        </svg>
      </button>
      <button
        class="shell-nav-btn"
        :disabled="!canGoForward"
        title="前进"
        aria-label="前进"
        @click="invoke('nav_forward', {})"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="9 18 15 12 9 6" />
        </svg>
      </button>
      <button
        class="shell-nav-btn"
        :title="loading ? '停止加载' : '刷新'"
        :aria-label="loading ? '停止加载' : '刷新'"
        @click="loading ? invoke('nav_stop', {}) : invoke('nav_reload', {})"
      >
        <span v-if="loading" class="text-sm leading-none">×</span>
        <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="23 4 23 10 17 10" />
          <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
        </svg>
      </button>
      <button
        v-if="addressBarPins.home"
        data-testid="address-home-button"
        class="shell-nav-btn"
        aria-label="主页"
        :title="preferences.homeUrl ? `主页（${preferences.homeUrl}）` : '主页（内置起始页）'"
        @click="goHome"
        @contextmenu.prevent="openToolbarItemMenu('home', $event)"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M3 11l9-8 9 8" />
          <path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5" />
        </svg>
      </button>
    </div>

    <!-- 中央输入壳（bg-well rx=10，36px） -->
    <div
      ref="omniboxEl"
      :class="
        cn(
          'shell-omnibox relative flex min-w-[200px] flex-1 items-center gap-2 pl-[11px] pr-1.5',
          unsupportedProtocol && 'danger',
        )
      "
      @click="focusAddressIfNeeded"
      @contextmenu.prevent="openAddressContextMenu"
    >
      <span
        v-if="unsupportedProtocol"
        class="shrink-0 rounded bg-danger/15 px-1.5 py-0.5 text-2xs font-semibold text-danger"
        title="不支持该协议（只允许 http / https 与搜索）"
      >
        不支持
      </span>
      <button
        v-else-if="showScheme && secure"
        type="button"
        data-testid="address-scheme-button"
        draggable="true"
        class="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px] text-text-secondary transition-colors hover:bg-card hover:text-text-primary"
        :title="
          originGrantCount > 0
            ? `HTTPS 安全连接 · 站点权限（${originGrantCount} 项已允许；可拖入书签栏收藏）`
            : 'HTTPS 安全连接 · 点击管理站点权限（可拖入书签栏收藏）'
        "
        aria-label="HTTPS 安全连接与站点权限"
        @click.stop="openPermissions($event)"
        @contextmenu.stop
        @dragstart="onSchemeDragStart($event)"
        @dragend="onSchemeDragEnd"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="4" y="11" width="16" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </svg>
      </button>
      <button
        v-else-if="showScheme"
        type="button"
        data-testid="address-scheme-button"
        draggable="true"
        class="shrink-0 rounded-[6px] px-1 py-0.5 text-2xs font-medium text-text-muted transition-colors hover:bg-card hover:text-text-primary"
        :title="
          originGrantCount > 0
            ? `未加密 HTTP 连接 · 站点权限（${originGrantCount} 项已允许；可拖入书签栏收藏）`
            : '未加密 HTTP 连接 · 点击管理站点权限（可拖入书签栏收藏）'
        "
        aria-label="未加密 HTTP 连接与站点权限"
        @click.stop="openPermissions($event)"
        @contextmenu.stop
        @dragstart="onSchemeDragStart($event)"
        @dragend="onSchemeDragEnd"
      >
        HTTP
      </button>

      <!-- 非聚焦时按主域名 + 路径段分层显示，窄窗保主机名防误判 -->
      <div
        v-if="formattedUrl !== null && !addressFocused"
        class="flex min-w-0 flex-1 cursor-text items-center overflow-hidden whitespace-nowrap text-sm"
      >
        <span class="shrink-0 font-medium text-text-primary">{{ formattedUrl.host }}</span>
        <span v-if="formattedUrl.path !== ''" class="min-w-0 truncate text-text-muted">{{ formattedUrl.path }}</span>
      </div>

      <input
        ref="addressInput"
        v-model="addressValue"
        data-testid="address-input"
        role="combobox"
        aria-autocomplete="list"
        :aria-expanded="shouldShowOmnibox"
        aria-controls="omnibox-listbox"
        :class="
          cn(
            formattedUrl !== null && !addressFocused
              ? 'sr-only'
              : 'min-w-0 flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-muted',
          )
        "
        placeholder="搜索或输入网址"
        spellcheck="false"
        @input="onAddressInput"
        @keydown="onOmniboxKeydown"
        @focus="onAddressFocus"
        @blur="onAddressBlur"
      />

      <button
        v-if="zoomPercent !== 100"
        data-testid="page-zoom-capsule"
        class="h-[22px] shrink-0 rounded-full border border-border-subtle bg-card px-2 text-2xs font-medium tabular-nums text-text-secondary hover:border-border-strong hover:text-text-primary"
        :title="`网页缩放 ${zoomPercent}%，点击恢复 100%`"
        @click.stop="resetZoom"
        @contextmenu.stop
      >
        {{ zoomPercent }}%
      </button>

      <button
        data-testid="bookmark-star-button"
        :class="
          cn(
            'flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[6px] text-sm leading-none transition-colors hover:bg-card disabled:cursor-default disabled:opacity-35',
            activeTabBookmarked ? 'text-warning hover:opacity-85' : 'text-text-muted hover:text-text-primary',
          )
        "
        :disabled="!canBookmark"
        :title="
          canBookmark
            ? activeTabBookmarked
              ? '取消收藏当前页（Cmd/Ctrl+D）'
              : '收藏当前页到书签（Cmd/Ctrl+D）'
            : '先打开网页再收藏'
        "
        @click.stop="canBookmark && bookmarkCurrent($event)"
        @contextmenu.stop
      >
        {{ activeTabBookmarked ? '★' : '☆' }}
      </button>
    </div>

    <!-- 协作与授权图标组（Agent 受控状态 + 授权待确认；活跃态强制显现，支持常驻与右键切换） -->
    <div v-if="showCollabGroup" class="flex shrink-0 items-center gap-0.5 text-text-secondary">
      <button
        v-if="showAgentButton"
        type="button"
        data-testid="agent-tabs-button"
        :class="
          cn(
            'shell-nav-btn relative shrink-0',
            agentTabs.length > 0 &&
              (agentNeedsHumanCount > 0 ? 'shell-nav-btn-agent-warn' : 'shell-nav-btn-agent-active'),
            hasSurfaceKey(ui.surfaces, 'popover:agent-tabs') && 'active',
          )
        "
        :title="
          agentTabs.length > 0
            ? `当前会话有 ${agentTabs.length} 个 Agent 受控标签${agentNeedsHumanCount > 0 ? `（${agentNeedsHumanCount} 个需要处理）` : ''}，点击查看或接管`
            : 'Agent 受控状态（当前空闲）'
        "
        :aria-label="agentTabs.length > 0 ? `Agent 受控，${agentTabs.length} 个标签` : 'Agent 受控状态'"
        @click="openAgentTabsPopover($event)"
        @contextmenu.prevent="openToolbarItemMenu('agent', $event)"
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 4v4" />
          <path d="M9 4h6" />
          <rect x="4" y="8" width="16" height="12" rx="3" />
          <circle cx="9.5" cy="14" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="14.5" cy="14" r="1.1" fill="currentColor" stroke="none" />
        </svg>
        <span
          v-if="agentTabs.length > 0"
          data-testid="agent-tabs-badge"
          :class="
            cn('shell-icon-badge', agentNeedsHumanCount > 0 ? 'shell-icon-badge-warning' : 'shell-icon-badge-accent')
          "
        >
          {{ agentBadgeText }}
        </span>
      </button>

      <InboxCapsule :always-show="addressBarPins.inbox" @contextmenu="openToolbarItemMenu('inbox', $event)" />
    </div>

    <span
      v-if="showCollabGroup && showToolsGroup"
      class="mx-0.5 h-3.5 w-px shrink-0 bg-border-subtle"
      aria-hidden="true"
    />

    <!-- 右侧浏览工具气泡入口（下载按需 / 站点权限 / 历史 / 书签；支持设置常驻与右键切换） -->
    <div v-if="showToolsGroup" class="flex shrink-0 items-center gap-0.5 text-text-secondary">
      <button
        v-if="showDownloadsButton"
        data-testid="address-downloads-button"
        :class="cn('shell-nav-btn relative', hasSurfaceKey(ui.surfaces, 'popover:downloads') && 'active')"
        title="当前身份下载记录"
        aria-label="当前身份下载记录"
        @click="openOverlayPanel('downloads', $event)"
        @contextmenu.prevent="openToolbarItemMenu('downloads', $event)"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
        <span v-if="hasActiveDownload" class="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-accent" />
      </button>

      <button
        v-if="showPermissionsButton"
        data-testid="address-permissions-button"
        :class="cn('shell-nav-btn relative', hasSurfaceKey(ui.surfaces, 'popover:permissions') && 'active')"
        :title="originGrantCount > 0 ? `站点权限（${originGrantCount} 项已允许，点击管理）` : '站点权限'"
        aria-label="站点权限"
        @click="openPermissions($event)"
        @contextmenu.prevent="openToolbarItemMenu('permissions', $event)"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        >
          <line x1="4" y1="8" x2="10" y2="8" />
          <circle cx="13" cy="8" r="2.2" />
          <line x1="15.2" y1="8" x2="20" y2="8" />
          <line x1="4" y1="16" x2="8.8" y2="16" />
          <circle cx="11" cy="16" r="2.2" />
          <line x1="13.2" y1="16" x2="20" y2="16" />
        </svg>
        <span v-if="originGrantCount > 0" class="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-accent" />
      </button>

      <button
        v-if="showHistoryButton"
        data-testid="address-history-button"
        :class="cn('shell-nav-btn', hasSurfaceKey(ui.surfaces, 'popover:history') && 'active')"
        title="当前身份浏览历史"
        aria-label="当前身份浏览历史"
        @click="openOverlayPanel('history', $event)"
        @contextmenu.prevent="openToolbarItemMenu('history', $event)"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="9" />
          <polyline points="12 7 12 12 15.5 14" />
        </svg>
      </button>

      <button
        v-if="showBookmarksButton"
        data-testid="address-bookmarks-button"
        :class="cn('shell-nav-btn', hasSurfaceKey(ui.surfaces, 'popover:bookmarks') && 'active')"
        title="书签"
        aria-label="书签"
        @click="openOverlayPanel('bookmarks', $event)"
        @contextmenu.prevent="openToolbarItemMenu('bookmarks', $event)"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
        </svg>
      </button>

      <button
        v-if="showDevToolsButton"
        data-testid="address-devtools-button"
        :class="cn('shell-nav-btn', devToolsOpen && 'active')"
        :title="devToolsOpen ? '关闭开发者工具（F12；右键切换停靠位置）' : '打开开发者工具（F12；右键切换停靠位置）'"
        aria-label="开发者工具"
        @click="invoke('devtools_toggle', {})"
        @contextmenu.prevent="openToolbarItemMenu('devtools', $event)"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="8 7 3 12 8 17" />
          <polyline points="16 7 21 12 16 17" />
          <line x1="14" y1="4" x2="10" y2="20" />
        </svg>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { AddressBarPinKey, CommandName } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { useInbox } from '../../composables/useInbox'
import { useNavigation } from '../../composables/useNavigation'
import { useOmnibox } from '../../composables/useOmnibox'
import { usePermissions } from '../../composables/usePermissions'
import { anchorRectFromEvent, useRecords } from '../../composables/useRecords'
import { useTabs } from '../../composables/useTabs'
import { hasSurfaceKey, surfaceByKey } from '../../surfaces'
import { useShellStore } from '../../store'
import { setActiveShellDragPayload, writeExternalUrlDragData } from '../bookmarks/bookmark-drag'
import InboxCapsule from '../layout/InboxCapsule.vue'

const OMNIBOX_CHROME_HEIGHT_PX = 14
const OMNIBOX_ITEM_HEIGHT_PX = 44
const OMNIBOX_ITEM_GAP_PX = 2
const OMNIBOX_MAX_HEIGHT_PX = 432
const OMNIBOX_DROPDOWN_OFFSET_Y_PX = 6
const OMNIBOX_BLUR_CLOSE_DELAY_MS = 160

const store = useShellStore()
const ui = computed(() => store.ui)
const canGoBack = computed(() => store.canGoBack)
const canGoForward = computed(() => store.canGoForward)
const loading = computed(() => store.snapshot?.window.loading ?? false)
const addressFocused = ref(false)
const omniboxEl = ref<HTMLElement | null>(null)
const {
  addressInput,
  addressValue,
  unsupportedProtocol,
  selectAllOnFocus,
  secure,
  preferences,
  addressBarPins,
  goHome,
} = useNavigation()
const {
  isOpen: omniboxOpen,
  activeIndex: omniboxActiveIndex,
  suggestions: omniboxSuggestions,
  handleInput: onOmniboxInput,
  handleKeydown: onOmniboxKeydown,
  closeDropdown: closeOmniboxDropdown,
} = useOmnibox({ onResetAddress: resetAddressValue })
const { activeTabBookmarked, downloads, bookmarkCurrent, openOverlayPanel } = useRecords()
const { grants, load: loadPermissions, ensureLoaded: ensurePermissionsLoaded } = usePermissions()
const { agentTabs, agentNeedsHumanCount } = useTabs()
const { inboxCount } = useInbox()

async function openAgentTabsPopover(event: MouseEvent): Promise<void> {
  await store.openAnchoredPopover('agent-tabs', anchorRectFromEvent(event))
}

async function openToolbarItemMenu(itemKey: AddressBarPinKey, event: MouseEvent): Promise<void> {
  await store.openToolbarItemMenu(itemKey, anchorRectFromEvent(event))
}

const agentBadgeText = computed(() => (agentTabs.value.length > 99 ? '99+' : String(agentTabs.value.length)))
const showAgentButton = computed(() => agentTabs.value.length > 0 || addressBarPins.value.agent)
const showInboxButton = computed(() => inboxCount.value > 0 || addressBarPins.value.inbox)
const showCollabGroup = computed(() => showAgentButton.value || showInboxButton.value)
const showDownloadsButton = computed(() => downloads.value.length > 0 || addressBarPins.value.downloads)
const showPermissionsButton = computed(() => activeTabOrigin.value !== '' && addressBarPins.value.permissions)
const showHistoryButton = computed(() => addressBarPins.value.history)
const showBookmarksButton = computed(() => addressBarPins.value.bookmarks)
const devToolsOpen = computed(() => store.snapshot?.window.devTools?.open === true)
const showDevToolsButton = computed(() => devToolsOpen.value || addressBarPins.value.devtools)
const showToolsGroup = computed(
  () =>
    showDownloadsButton.value ||
    showPermissionsButton.value ||
    showHistoryButton.value ||
    showBookmarksButton.value ||
    showDevToolsButton.value,
)

const activeTabOrigin = computed(() => {
  const url = store.activeTab?.url ?? ''
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : ''
  } catch {
    return ''
  }
})
const originGrantCount = computed(
  () => grants.value.find((grant) => grant.origin === activeTabOrigin.value)?.permissions.length ?? 0,
)

const formattedUrl = computed(() => {
  const value = addressValue.value.trim()
  if (value === '' || unsupportedProtocol.value) return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const path = `${parsed.pathname === '/' && parsed.search === '' && parsed.hash === '' ? '' : parsed.pathname}${parsed.search}${parsed.hash}`
    return { host: parsed.host, path }
  } catch {
    return null
  }
})

const shouldShowOmnibox = computed(
  () => addressFocused.value && omniboxOpen.value && omniboxSuggestions.value.length > 0,
)
const activeSessionId = computed(() => store.activeSession?.id ?? store.snapshot?.window.activeSessionId ?? null)

let blurCloseTimer: ReturnType<typeof setTimeout> | null = null
let omniboxSyncSeq = 0
let omniboxOpeningInFlight = false
let activeOmniboxSurfaceId: string | null = null
let lastOmniboxSignature = ''

function clearBlurCloseTimer(): void {
  if (blurCloseTimer !== null) {
    clearTimeout(blurCloseTimer)
    blurCloseTimer = null
  }
}

function closeOmniboxSurface(): void {
  omniboxSyncSeq += 1
  lastOmniboxSignature = ''
  const targetId = activeOmniboxSurfaceId ?? surfaceByKey(store.ui.surfaces, 'omnibox')?.surfaceId ?? null
  activeOmniboxSurfaceId = null
  if (targetId !== null) {
    void store.shellUi('omnibox_close', { surfaceId: targetId })
  }
}

async function syncOmniboxSurface(): Promise<void> {
  if (!shouldShowOmnibox.value) {
    closeOmniboxSurface()
    return
  }
  const el = omniboxEl.value
  if (el === null) return
  const rect = el.getBoundingClientRect()
  const width = Math.round(rect.width)
  if (width <= 0) return
  const items = omniboxSuggestions.value
  const rawHeight =
    OMNIBOX_CHROME_HEIGHT_PX +
    items.length * OMNIBOX_ITEM_HEIGHT_PX +
    Math.max(0, items.length - 1) * OMNIBOX_ITEM_GAP_PX
  const height = Math.min(OMNIBOX_MAX_HEIGHT_PX, rawHeight)
  const originX = Math.round(rect.left)
  const originY = Math.round(rect.bottom + OMNIBOX_DROPDOWN_OFFSET_Y_PX)
  const sessionId = activeSessionId.value
  const activeIndex = omniboxActiveIndex.value
  const signature = `${sessionId ?? ''}|${activeIndex}|${originX},${originY},${width},${height}|${items
    .map((item) => `${item.id}:${item.title}:${item.subtitle}`)
    .join('\n')}`
  if (
    signature === lastOmniboxSignature &&
    (activeOmniboxSurfaceId !== null || hasSurfaceKey(store.ui.surfaces, 'omnibox'))
  ) {
    return
  }
  lastOmniboxSignature = signature
  const seq = ++omniboxSyncSeq
  omniboxOpeningInFlight = true
  try {
    const synced = await store.shellUi('omnibox_sync', {
      origin: { x: originX, y: originY },
      size: { width, height },
      props: {
        sessionId,
        activeIndex,
        items,
      },
    })
    const surfaceId = synced?.surfaceId ?? null
    if (seq !== omniboxSyncSeq) {
      if (!shouldShowOmnibox.value && surfaceId !== null) {
        void store.shellUi('omnibox_close', { surfaceId })
      }
      return
    }
    activeOmniboxSurfaceId = surfaceId
  } finally {
    if (seq === omniboxSyncSeq) {
      omniboxOpeningInFlight = false
    }
  }
}

function onWindowResize(): void {
  if (shouldShowOmnibox.value) void syncOmniboxSurface()
}

function onAddressInput(): void {
  onOmniboxInput()
}

function onAddressFocus(event: FocusEvent): void {
  clearBlurCloseTimer()
  addressFocused.value = true
  selectAllOnFocus(event)
}

function onAddressBlur(): void {
  clearBlurCloseTimer()
  if (!omniboxOpen.value || omniboxSuggestions.value.length === 0) {
    addressFocused.value = false
    closeOmniboxDropdown()
    return
  }
  // 延迟收起给跨视图点击 Layer 4 `omnibox` 浮层预留时间窗口（pointerdown 先于定时器到达）。
  blurCloseTimer = setTimeout(() => {
    blurCloseTimer = null
    addressFocused.value = false
    closeOmniboxDropdown()
  }, OMNIBOX_BLUR_CLOSE_DELAY_MS)
}

function focusAddressIfNeeded(): void {
  if (addressFocused.value) return
  addressFocused.value = true
  void nextTick(() => addressInput.value?.focus())
}

let capturedSelection: { start: number; end: number; wasFocused: boolean } | null = null

function openAddressContextMenu(): void {
  const input = addressInput.value
  const wasFocused = addressFocused.value && document.activeElement === input
  const start = wasFocused && input !== null ? (input.selectionStart ?? 0) : 0
  const end = wasFocused && input !== null ? (input.selectionEnd ?? 0) : 0
  capturedSelection = { start, end, wasFocused }
  const currentText = addressValue.value
  const selectedText = wasFocused && end > start ? currentText.slice(start, end) : ''
  const tabUrl = store.activeTab?.url ?? ''
  const activeUrl = tabUrl === 'about:blank' ? '' : tabUrl
  void store.shellUi('nav_showAddressMenu', {
    target: 'address',
    currentText,
    selectedText,
    activeUrl,
  })
}

function onSchemeDragStart(event: DragEvent): void {
  const tab = store.activeTab
  if (tab === null || tab === undefined) return
  writeExternalUrlDragData(event.dataTransfer, { url: tab.url, title: tab.title, tabId: tab.tabId })
}

function onSchemeDragEnd(): void {
  setActiveShellDragPayload(null)
}

async function openPermissions(event: MouseEvent): Promise<void> {
  await store.openPanel('permissions', anchorRectFromEvent(event))
}

const hasActiveDownload = computed(() => downloads.value.some((item) => item.state === 'progressing'))
const zoomPercent = computed(() => Math.round((store.activeTab?.zoomFactor ?? 1) * 100))

const showScheme = computed(() => {
  const url = store.activeTab?.url ?? ''
  if (url === '' || url === 'about:blank') return false
  const input = addressValue.value.trim()
  return input === '' || input === url
})
const canBookmark = computed(() => {
  const url = store.activeTab?.url ?? ''
  return url !== '' && url !== 'about:blank'
})

// Esc 放弃编辑并恢复当前页地址（Chrome 习惯）；不影响页面自身。
function resetAddressValue(): void {
  capturedSelection = null
  closeOmniboxDropdown()
  const url = store.activeTab?.url ?? ''
  addressValue.value = url === 'about:blank' ? '' : url
  addressInput.value?.blur()
}

async function resetZoom(): Promise<void> {
  await store.invoke('nav_zoom', { action: 'reset' })
}

async function invoke<C extends CommandName>(
  channel: C,
  payload: Parameters<typeof store.invoke<C>>[1],
): Promise<void> {
  await store.invoke(channel, payload)
}

// 地址栏内容跟随激活标签（about:blank 显示为空，允许直接输入）。
watch(
  () => store.activeTab,
  (tab) => {
    capturedSelection = null
    if (tab !== null && tab !== undefined) {
      addressValue.value = tab.url === 'about:blank' ? '' : tab.url
    }
  },
  { immediate: true },
)

// 菜单 / 快捷键聚焦地址栏（快照到达前可能已请求过焦点，挂载时补一次）。
watch(
  () => store.ui.addressBarFocusedAt,
  () => {
    addressFocused.value = true
    void nextTick(() => addressInput.value?.focus())
  },
)

watch(
  () => store.ui.pendingAddressBarCommand?.seq ?? 0,
  () => {
    const pending = store.ui.pendingAddressBarCommand
    if (pending === null) return
    store.ui.pendingAddressBarCommand = null
    const cmd = pending.command
    clearBlurCloseTimer()
    addressFocused.value = true
    void nextTick(() => {
      const input = addressInput.value
      if (input === null) return
      input.focus()
      if (cmd.action === 'select-all') {
        input.select()
        return
      }
      const current = addressValue.value
      const snap = capturedSelection
      capturedSelection = null
      if (cmd.action === 'cut') {
        if (snap !== null && snap.wasFocused && snap.end > snap.start) {
          addressValue.value = `${current.slice(0, snap.start)}${current.slice(snap.end)}`
          void nextTick(() => {
            input.setSelectionRange(snap.start, snap.start)
            onAddressInput()
          })
        }
        return
      }
      if (cmd.action === 'paste') {
        const inserted = cmd.text ?? ''
        if (snap !== null && snap.wasFocused) {
          const nextPos = snap.start + inserted.length
          addressValue.value = `${current.slice(0, snap.start)}${inserted}${current.slice(snap.end)}`
          void nextTick(() => {
            input.setSelectionRange(nextPos, nextPos)
            onAddressInput()
          })
        } else {
          addressValue.value = inserted
          void nextTick(() => {
            input.setSelectionRange(inserted.length, inserted.length)
            onAddressInput()
          })
        }
      }
    })
  },
)
onMounted(() => {
  void ensurePermissionsLoaded()
  window.addEventListener('resize', onWindowResize)
  if (store.ui.addressBarFocusedAt > 0) {
    addressFocused.value = true
    void nextTick(() => addressInput.value?.focus())
  }
})

onUnmounted(() => {
  clearBlurCloseTimer()
  window.removeEventListener('resize', onWindowResize)
  closeOmniboxSurface()
})

watch(
  [shouldShowOmnibox, omniboxSuggestions, omniboxActiveIndex, activeSessionId],
  () => {
    void syncOmniboxSurface()
  },
  { flush: 'post' },
)

// 主进程 Esc / 跨视图点选 / 互斥浮层关闭 Layer 4 `omnibox` 时，同步收起本地展开态。
watch(
  () => store.ui.omniboxClosedSeq,
  () => {
    if (omniboxOpeningInFlight) return
    activeOmniboxSurfaceId = null
    lastOmniboxSignature = ''
    if (omniboxOpen.value) closeOmniboxDropdown()
    if (typeof document !== 'undefined' && document.activeElement !== addressInput.value) {
      clearBlurCloseTimer()
      addressFocused.value = false
    }
  },
)
watch(
  () => hasSurfaceKey(store.ui.surfaces, 'omnibox'),
  (present, prev) => {
    if (prev === true && present === false && !omniboxOpeningInFlight) {
      activeOmniboxSurfaceId = null
      lastOmniboxSignature = ''
      if (omniboxOpen.value) closeOmniboxDropdown()
      if (typeof document !== 'undefined' && document.activeElement !== addressInput.value) {
        clearBlurCloseTimer()
        addressFocused.value = false
      }
    }
  },
)

// 切换身份后站点权限列表要跟着换人（同一份模块级 grants）。
watch(
  () => store.activeSession?.id,
  () => {
    void ensurePermissionsLoaded()
  },
)

// 站点权限决定卡被处理后刷新授权列表：图标标题的「已允许 N 项」不能停留在旧值。
watch(
  () => store.snapshot?.window.decisions.length ?? 0,
  (next, previous) => {
    if (next < previous) void loadPermissions()
  },
)
</script>
