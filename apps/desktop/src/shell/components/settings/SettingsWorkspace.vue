<!--
  态 2：独立设置工作区（browser-shell §1.1、`decisions/0046`）：
  位于整窗贯通顶栏 `TopBar` 下方（点击上方任意标签或按 Esc 即可返回浏览）；
  采用「52px 轻页头（按分栏作用域按需显露当前身份胶囊） + 192px 精简二级侧导 + 沉底画布左对齐卡片流」。
  个人数据三栏（浏览历史 / 书签管理器 / 下载内容）走全宽无页头布局，复用既有列表与书签树。
-->
<template>
  <div data-testid="settings-page" class="flex h-full min-h-0 flex-1 flex-col bg-card">
    <!-- 顶部 52px 页头（与地址栏底线 y=100 严丝合缝） -->
    <header
      class="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-border-subtle bg-card px-4 md:px-5"
    >
      <div class="flex min-w-0 items-center gap-2.5">
        <button type="button" class="shell-btn-ghost shrink-0" title="返回浏览 (Esc)" @click="returnToBrowser">
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m15 18-6-6 6-6" />
          </svg>
          <span>返回浏览</span>
        </button>
        <span class="h-4 w-px shrink-0 bg-border-subtle" aria-hidden="true" />
        <h1 class="truncate text-base font-semibold text-text-primary">
          {{ currentMeta.label }}
        </h1>
      </div>

      <div class="flex shrink-0 items-center gap-2">
        <span
          v-if="ui.settingsSection === 'bookmarks'"
          class="hidden text-2xs text-text-muted md:inline"
          data-testid="bookmarks-global-hint"
        >
          支持全局共享 + 当前身份隔离
        </span>
        <span
          v-else-if="ui.settingsSection === 'passwords'"
          class="hidden text-2xs text-text-muted md:inline"
          data-testid="passwords-global-hint"
        >
          支持全局共享 + 当前身份隔离
        </span>
        <span
          v-if="(currentMeta.scope === 'identity' || currentMeta.scope === 'dual') && activeSession !== null"
          data-testid="settings-scope-badge"
          :class="
            cn('shell-scope-badge shell-scope-badge-identity hidden sm:inline-flex', identityClass(activeSession.color))
          "
          :title="
            currentMeta.scope === 'dual'
              ? '当前分栏同时管理全局（跨身份共享）与当前身份专属数据'
              : '当前分栏仅作用于此身份'
          "
        >
          <span :class="cn('shell-identity-dot h-2 w-2 rounded-full', identityClass(activeSession.color))" />
          <span class="max-w-[180px] truncate">
            {{ currentMeta.scope === 'dual' ? `全局 + ${activeSession.name}` : activeSession.name }}
          </span>
        </span>
        <InboxCapsule />
      </div>
    </header>

    <!-- 下方主体：192px 精简二级侧导 + 沉底内容画布 -->
    <div class="flex min-h-0 flex-1 flex-col md:flex-row">
      <aside
        class="shell-settings-rail shrink-0 border-b border-border-subtle md:w-[192px] md:overflow-y-auto md:border-b-0 md:border-r"
      >
        <nav
          aria-label="设置分栏导航"
          class="shell-tabstrip-scroll flex items-center gap-1 overflow-x-auto px-3 py-2 md:flex-col md:items-stretch md:gap-3.5 md:overflow-visible md:px-2.5 md:py-3.5"
        >
          <template v-for="(group, groupIndex) in navGroups" :key="group.title">
            <div v-if="group.separated && groupIndex > 0" class="shell-settings-nav-divider hidden md:block" />
            <div class="flex shrink-0 items-center gap-1 md:flex-col md:items-stretch md:gap-0.5">
              <div class="hidden px-2.5 pb-1 text-2xs font-medium tracking-wide text-text-muted/80 md:block">
                {{ group.title }}
              </div>
              <button
                v-for="item in group.items"
                :key="item.id"
                :data-testid="item.testId"
                :aria-current="ui.settingsSection === item.id ? 'page' : undefined"
                :class="cn('shell-settings-nav-item shrink-0', ui.settingsSection === item.id && 'active')"
                @click="openSettings(item.id)"
              >
                <!-- 连接 / 配对 -->
                <svg
                  v-if="item.id === 'pairing'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                  <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                </svg>
                <!-- 平台包 -->
                <svg
                  v-else-if="item.id === 'packages'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path
                    d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"
                  />
                  <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
                  <line x1="12" y1="22.08" x2="12" y2="12" />
                </svg>
                <!-- 身份与网络 -->
                <svg
                  v-else-if="item.id === 'identities'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                  <circle cx="9" cy="7" r="4" />
                  <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                  <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                </svg>
                <!-- 外观与搜索 -->
                <svg
                  v-else-if="item.id === 'appearance'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2" />
                  <path d="M12 20v2" />
                  <path d="m4.93 4.93 1.41 1.41" />
                  <path d="m17.66 17.66 1.41 1.41" />
                  <path d="M2 12h2" />
                  <path d="M20 12h2" />
                  <path d="m6.34 17.66-1.41 1.41" />
                  <path d="m19.07 4.93-1.41 1.41" />
                </svg>
                <!-- Chrome 迁移 -->
                <svg
                  v-else-if="item.id === 'migration'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
                <!-- 动作记录（安全审计） -->
                <svg
                  v-else-if="item.id === 'records'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <circle cx="12" cy="12" r="10" />
                  <polyline points="12 6 12 12 16 14" />
                </svg>
                <!-- 浏览历史 -->
                <svg
                  v-else-if="item.id === 'history'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path d="M3 12a9 9 0 1 0 3-6.7" />
                  <path d="M3 4v5h5" />
                  <path d="M12 8v5l3 2" />
                </svg>
                <!-- 书签管理器 -->
                <svg
                  v-else-if="item.id === 'bookmarks'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                </svg>
                <!-- 密码管理 -->
                <svg
                  v-else-if="item.id === 'passwords'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <circle cx="7.5" cy="15.5" r="5.5" />
                  <path d="m21 2-9.6 9.6" />
                  <path d="m15.5 7.5 3 3L22 7l-3-3" />
                </svg>
                <!-- 下载内容 -->
                <svg
                  v-else-if="item.id === 'downloads'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path d="M12 3v12" />
                  <path d="m7 10 5 5 5-5" />
                  <path d="M5 21h14" />
                </svg>
                <!-- 系统与托盘 -->
                <svg
                  v-else-if="item.id === 'system'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <rect x="2" y="3" width="20" height="14" rx="2" />
                  <path d="M8 21h8" />
                  <path d="M12 17v4" />
                </svg>
                <!-- 关于 -->
                <svg
                  v-else-if="item.id === 'about'"
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="16" x2="12" y2="12" />
                  <line x1="12" y1="8" x2="12.01" y2="8" />
                </svg>
                <!-- 诊断与日志 -->
                <svg
                  v-else
                  class="shell-settings-nav-icon shrink-0 text-text-muted"
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <polyline points="4 17 10 11 4 5" />
                  <line x1="12" y1="19" x2="20" y2="19" />
                </svg>

                <span class="min-w-0 flex-1 truncate text-left">{{ item.label }}</span>

                <span
                  v-if="item.badge !== null"
                  :class="
                    cn(
                      'rounded-full px-1.5 py-0.5 text-2xs leading-none font-semibold tabular-nums',
                      item.badgeTone === 'warning' && 'bg-warning/15 text-warning-ink',
                      item.badgeTone === 'success' && 'bg-success/15 text-success',
                      item.badgeTone === 'neutral' && 'bg-well text-text-muted',
                    )
                  "
                >
                  {{ item.badge }}
                </span>
              </button>
            </div>
          </template>
        </nav>
      </aside>

      <!-- 右侧内容画布（常规设置适度收窄保证阅读动线，个人数据 / 时间线与日志全宽自适应） -->
      <main :class="mainClass">
        <div :class="contentClass">
          <HistoryWorkspace v-if="ui.settingsSection === 'history'" />
          <BookmarksWorkspace v-else-if="ui.settingsSection === 'bookmarks'" />
          <PasswordsWorkspace v-else-if="ui.settingsSection === 'passwords'" />
          <DownloadsWorkspace v-else-if="ui.settingsSection === 'downloads'" />
          <PackagesSection v-else-if="ui.settingsSection === 'packages'" />
          <PairingSection v-else-if="ui.settingsSection === 'pairing'" />
          <IdentitiesSection v-else-if="ui.settingsSection === 'identities'" />
          <AppearanceSection v-else-if="ui.settingsSection === 'appearance'" />
          <RecordsSection v-else-if="ui.settingsSection === 'records'" />
          <MigrationSection v-else-if="ui.settingsSection === 'migration'" />
          <SystemSection v-else-if="ui.settingsSection === 'system'" />
          <AboutSection v-else-if="ui.settingsSection === 'about'" />
          <DiagnosticsSection v-else />
        </div>
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { cn } from '../../cn'
import { identityClass } from '../../identity'
import { useInbox } from '../../composables/useInbox'
import { useNavigation } from '../../composables/useNavigation'
import { usePackages } from '../../composables/usePackages'
import { usePairing } from '../../composables/usePairing'
import { useShellStore, type SettingsSection } from '../../store'
import BookmarksWorkspace from '../bookmarks/BookmarksWorkspace.vue'
import DownloadsWorkspace from '../downloads/DownloadsWorkspace.vue'
import HistoryWorkspace from '../history/HistoryWorkspace.vue'
import InboxCapsule from '../layout/InboxCapsule.vue'
import PasswordsWorkspace from '../passwords/PasswordsWorkspace.vue'
import AboutSection from './sections/AboutSection.vue'
import AppearanceSection from './sections/AppearanceSection.vue'
import DiagnosticsSection from './sections/DiagnosticsSection.vue'
import IdentitiesSection from './sections/IdentitiesSection.vue'
import MigrationSection from './sections/MigrationSection.vue'
import PackagesSection from './sections/PackagesSection.vue'
import PairingSection from './sections/PairingSection.vue'
import RecordsSection from './sections/RecordsSection.vue'
import SystemSection from './sections/SystemSection.vue'

type SectionMeta = {
  id: SettingsSection
  testId: string
  label: string
  wide: boolean
  /** 分栏作用域：global 全应用、identity 仅当前身份、dual 支持全局共享 + 当前身份隔离。 */
  scope: 'global' | 'identity' | 'dual'
  /** 全宽无页头分栏（个人数据三栏）：内容区自己滚动，工具栏由面板承担。 */
  fullBleed?: boolean
}

type NavItemView = SectionMeta & {
  badge: string | null
  badgeTone: 'warning' | 'success' | 'neutral'
}

const SECTION_META: Record<SettingsSection, SectionMeta> = {
  pairing: {
    id: 'pairing',
    testId: 'settings-tab-pairing',
    label: 'Agent 配对与授权',
    wide: false,
    scope: 'global',
  },
  packages: {
    id: 'packages',
    testId: 'settings-tab-packages',
    label: '平台包',
    wide: false,
    scope: 'global',
  },
  identities: {
    id: 'identities',
    testId: 'settings-tab-identities',
    label: '身份与网络',
    wide: false,
    scope: 'global',
  },
  appearance: {
    id: 'appearance',
    testId: 'settings-tab-appearance',
    label: '外观与搜索',
    wide: false,
    scope: 'global',
  },
  history: {
    id: 'history',
    testId: 'settings-tab-history',
    label: '浏览历史',
    wide: false,
    scope: 'identity',
    fullBleed: true,
  },
  bookmarks: {
    id: 'bookmarks',
    testId: 'settings-tab-bookmarks',
    label: '书签管理器',
    wide: false,
    scope: 'dual',
    fullBleed: true,
  },
  passwords: {
    id: 'passwords',
    testId: 'settings-tab-passwords',
    label: '密码',
    wide: false,
    scope: 'dual',
    fullBleed: true,
  },
  downloads: {
    id: 'downloads',
    testId: 'settings-tab-downloads',
    label: '下载内容',
    wide: false,
    scope: 'identity',
    fullBleed: true,
  },
  migration: {
    id: 'migration',
    testId: 'settings-tab-migration',
    label: '从 Chrome 迁移',
    wide: false,
    scope: 'identity',
  },
  records: {
    id: 'records',
    testId: 'timeline-button',
    label: '动作记录',
    wide: true,
    fullBleed: true,
    scope: 'global',
  },
  diagnostics: {
    id: 'diagnostics',
    testId: 'settings-tab-diagnostics',
    label: '诊断与日志',
    wide: true,
    fullBleed: true,
    scope: 'global',
  },
  system: {
    id: 'system',
    testId: 'settings-tab-system',
    label: '系统与托盘',
    wide: false,
    scope: 'global',
  },
  about: {
    id: 'about',
    testId: 'settings-tab-about',
    label: '关于',
    wide: false,
    scope: 'global',
  },
}

const store = useShellStore()
const ui = computed(() => store.ui)
const sessions = computed(() => store.sessions)
const activeSession = computed(() => store.activeSession)
const { openSettings } = useNavigation()
const { startedPackages, storeUpdateCount, returnToBrowser } = usePackages()
const { pairings, ensureLoaded: ensurePairingLoaded } = usePairing()
const { inboxCount } = useInbox()

const activePairingsCount = computed(() => pairings.value.filter((item) => item.revokedAt === null).length)

const currentMeta = computed(() => SECTION_META[ui.value.settingsSection] ?? SECTION_META.pairing)

const mainClass = computed(() =>
  cn(
    'min-w-0 flex-1',
    currentMeta.value.fullBleed === true ? 'overflow-hidden bg-card' : 'shell-settings-canvas overflow-y-auto',
  ),
)

const contentClass = computed(() =>
  currentMeta.value.fullBleed === true
    ? 'flex h-full min-h-0 flex-col'
    : cn(
        'mx-auto flex w-full flex-col gap-6 px-6 py-6 md:px-8',
        currentMeta.value.wide ? 'max-w-[1080px]' : 'max-w-[780px]',
      ),
)

function toNavItem(id: SettingsSection): NavItemView {
  const meta = SECTION_META[id]
  if (id === 'pairing') {
    if (inboxCount.value > 0) {
      return { ...meta, badge: String(inboxCount.value), badgeTone: 'warning' }
    }
    if (activePairingsCount.value > 0) {
      return { ...meta, badge: String(activePairingsCount.value), badgeTone: 'neutral' }
    }
    return { ...meta, badge: null, badgeTone: 'neutral' }
  }
  if (id === 'packages') {
    if (storeUpdateCount.value > 0) {
      return { ...meta, badge: `${storeUpdateCount.value} 更新`, badgeTone: 'warning' }
    }
    return startedPackages.value.length > 0
      ? { ...meta, badge: String(startedPackages.value.length), badgeTone: 'success' }
      : { ...meta, badge: null, badgeTone: 'neutral' }
  }
  if (id === 'identities') {
    return sessions.value.length > 0
      ? { ...meta, badge: String(sessions.value.length), badgeTone: 'neutral' }
      : { ...meta, badge: null, badgeTone: 'neutral' }
  }
  return { ...meta, badge: null, badgeTone: 'neutral' }
}

const navGroups = computed(() => [
  {
    title: '连接与扩展',
    separated: false,
    items: [toNavItem('pairing'), toNavItem('packages')],
  },
  {
    title: '身份与浏览',
    separated: false,
    items: [toNavItem('identities'), toNavItem('appearance'), toNavItem('migration')],
  },
  {
    title: '个人数据',
    separated: true,
    items: [toNavItem('history'), toNavItem('bookmarks'), toNavItem('passwords'), toNavItem('downloads')],
  },
  {
    title: '审计与排障',
    separated: true,
    items: [toNavItem('records'), toNavItem('diagnostics')],
  },
  {
    title: '系统',
    separated: true,
    items: [toNavItem('system'), toNavItem('about')],
  },
])

onMounted(() => {
  void ensurePairingLoaded()
})
</script>
