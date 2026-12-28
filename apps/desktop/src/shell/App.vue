<!--
  壳层主界面（Layer 0，0056 纯中性灰底 + 唯一悬浮圆角主卡片骨架）：
  - 整窗透出纯中性 `bg-canvas`，取消通栏分割线，靠 OUTER=10 / GUTTER=10 分层；
  - 顶部 48px 去品牌同轴顶栏（layout/TopBar）：macOS 红绿灯 / Win·Linux WCO 三键与 32px 标签光学中线 y=24 对齐；
  - 下方左右分栏（px-2.5 pb-2.5 gap-2.5）：
    - 左侧透明三段栏（layout/Sidebar，展开 208px / 收齐 52px）：已启动平台行 / 会话列表 / 底栏设置胶囊 + 折叠圆钮；
    - 右侧唯一圆角主卡片（bg-card border border-border-subtle rounded-[12px] overflow-hidden）：
      1) 会话浏览态：browser/BrowserWorkspace；
      2) 平台独立页：package/PackageWorkspace（含看板）；
      3) 设置独立页：settings/SettingsWorkspace（含个人数据分栏）；
  - 全部锚定 Popover、非模态收件箱、悬浮查找与模态对话框渲染在独立透明视图 `OverlayApp.vue`（Layer 4）。
-->
<template>
  <div
    ref="rootEl"
    :class="cn('shell-root flex h-full flex-col text-text-primary', rootClass)"
    @pointerdown="onChromePointerDown"
  >
    <!-- Win/Linux 无边框窗口：顶边 4px 命中带（系统 CSD 负责缩放，这里只隔离拖拽手势） -->
    <div v-if="platform !== 'macos'" class="window-titlebar-resizer" />

    <!-- ── 顶部 48px 去品牌同轴顶栏（红绿灯 / 标签条 / WCO 系统按钮让位） ── -->
    <TopBar :controls-inset="controlsInset" />

    <!-- ── 下方左右工作区（OUTER=10 左/右/底，GUTTER=10） ──────────────────── -->
    <div class="flex min-h-0 flex-1 gap-2.5 px-2.5 pb-2.5">
      <!-- 左侧透明三段栏（208px / 52px） -->
      <Sidebar />

      <!-- 右侧唯一悬浮主卡片（rx=12，1px border-subtle，overflow-hidden，Mac 悬浮影） -->
      <div
        data-testid="main-card"
        class="shell-main-card flex min-w-0 flex-1 flex-col overflow-hidden rounded-[12px] border border-border-subtle bg-card"
      >
        <ErrorBoundaryFallback
          v-if="workspaceError !== null"
          title="工作区视图渲染异常"
          :message="workspaceError"
          primary-label="重试"
          :secondary-label="ui.rightView !== 'session' ? '返回浏览' : ''"
          @retry="retryWorkspace"
          @secondary="resetToSessionView"
        />
        <template v-else>
          <KeepAlive>
            <PackageWorkspace
              v-if="ui.rightView === 'package' && activePackage !== null"
              :key="`pkg-${workspaceResetKey}`"
            />
          </KeepAlive>
          <SettingsWorkspace v-if="ui.rightView === 'settings'" :key="`settings-${workspaceResetKey}`" />
          <BrowserWorkspace
            v-else-if="ui.rightView !== 'package' || activePackage === null"
            :key="`browser-${workspaceResetKey}`"
          />
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onErrorCaptured, ref, watch } from 'vue'
import { normalizeShellTransparency } from '@ginko/desktop-contracts'
import { getBridge } from './bridge'
import { useInbox } from './composables/useInbox'
import { useNavigation } from './composables/useNavigation'
import { usePackages } from './composables/usePackages'
import { useShellKeyboard } from './composables/useShellKeyboard'
import { useWindowChrome } from './composables/useWindowChrome'
import { cn } from './cn'
import { identityClass } from './identity'
import { useShellStore } from './store'
import BrowserWorkspace from './components/browser/BrowserWorkspace.vue'
import ErrorBoundaryFallback from './components/layout/ErrorBoundaryFallback.vue'
import Sidebar from './components/layout/Sidebar.vue'
import TopBar from './components/layout/TopBar.vue'
import PackageWorkspace from './components/package/PackageWorkspace.vue'
import SettingsWorkspace from './components/settings/SettingsWorkspace.vue'

const store = useShellStore()
const ui = computed(() => store.ui)
const activeSession = computed(() => store.activeSession)
const platform = computed(() => store.platform)

const rootEl = ref<HTMLElement | null>(null)
const workspaceError = ref<string | null>(null)
const workspaceResetKey = ref(0)

const { controlsInset } = useWindowChrome(rootEl)
const { activePackage } = usePackages()
const { openFind } = useNavigation()
const { ensureLoaded: ensureInboxLoaded } = useInbox()

const shellTransparency = computed(() => normalizeShellTransparency(store.snapshot?.app.preferences.shellTransparency))

/** 根容器类：主题 + 平台原生毛玻璃态与透明度档位 + 当前身份色（只经类名切换，不写内联 style）。 */
const rootClass = computed(() =>
  cn(
    ui.value.theme === 'light' && 'theme-light',
    platform.value === 'macos' &&
      shellTransparency.value !== 'opaque' && ['shell-vibrancy', `shell-vibrancy-${shellTransparency.value}`],
    identityClass(activeSession.value?.color ?? 'crimson'),
  ),
)

function reportBoundaryError(event: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error ? error.stack?.split('\n').slice(1, 4).join('\n') : undefined
  try {
    void getBridge()
      .invoke('shell_reportError', {
        level: 'error',
        event,
        message: message.slice(0, 500),
        ...(stack !== undefined && stack !== '' ? { stack: stack.slice(0, 1_500) } : {}),
      })
      .catch(() => {})
  } catch {
    // 单测或桥未就绪时静默
  }
}

onErrorCaptured((error, _instance, info) => {
  reportBoundaryError(`vue-boundary-chrome-${String(info)}`, error)
  workspaceError.value = (error instanceof Error ? error.message : String(error)).slice(0, 240)
  return false
})

function retryWorkspace(): void {
  workspaceError.value = null
  workspaceResetKey.value += 1
}

function resetToSessionView(): void {
  workspaceError.value = null
  workspaceResetKey.value += 1
  void store.selectSessionView()
}

watch(
  () => [ui.value.rightView, ui.value.activePackageId] as const,
  () => {
    if (workspaceError.value !== null) {
      workspaceError.value = null
    }
  },
)

function chromeOwnsKeyboard(): boolean {
  const owner = store.focusOwner
  return owner === 'chrome' || owner === 'page' || owner === 'shield'
}

useShellKeyboard((event) => {
  if (!chromeOwnsKeyboard()) return
  const meta = event.metaKey || event.ctrlKey
  if (event.key === 'Escape') {
    if (ui.value.surfaces.length > 0) return
    if (ui.value.rightView !== 'session') void store.selectSessionView()
  }
  if (meta && event.key.toLowerCase() === 'f') {
    event.preventDefault()
    openFind()
  }
  if (meta && event.key.toLowerCase() === 'g') {
    event.preventDefault()
    if (store.find.open) void store.invoke('find_next', { forward: !event.shiftKey })
  }
  if (meta && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    void store.toggleCommandPalette()
  }
})

function onChromePointerDown(): void {
  if (ui.value.surfaces.some((surface) => surface.dismissal.outside === 'close')) {
    void store.reportPointerDown('chrome')
  }
}

void ensureInboxLoaded()

// 上次进程非正常退出：恢复完窗口后给一次轻提示，解释为什么看到的是旧标签栈。
let crashNoticeShown = false
watch(
  () => store.snapshot?.app.lastRunClean,
  (clean) => {
    if (crashNoticeShown || clean !== false) return
    crashNoticeShown = true
    store.pushNotice('info', '上次未正常退出，已恢复上次的窗口与标签')
  },
  { immediate: true },
)
</script>
