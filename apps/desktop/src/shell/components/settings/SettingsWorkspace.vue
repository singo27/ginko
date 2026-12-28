<!--
  Layer 4 设置中心弹窗内主体（1200 × 820 固定弹窗收口，Option A/B 居中静谧骨架）：
  - 左侧 224px 静谧侧导：顶部实时「搜索设置」输入框 + 4 组留白分段导航 + 克制中性激活胶囊；
  - 全 13 栏右上角同坐标固定悬浮 32×32 圆形关闭钮，切换分栏零跳动；
  - 卡片设置类 7 栏采用无顶栏 680px 居中阅读列（主标题与可选身份作用域自然融于首行）；
  - 个人数据/审计工作区 6 栏保持全宽与 60px 轻页头（承载双作用域提示、身份胶囊与收件箱），共用同一套细线语义底子。
-->
<template>
  <div data-testid="settings-page" class="relative flex h-full min-h-0 flex-1 flex-col bg-settings-canvas md:flex-row">
    <!-- 全 13 栏同坐标悬浮圆形关闭按钮 -->
    <button
      type="button"
      class="shell-settings-close-btn"
      data-testid="settings-close"
      title="关闭设置（Esc）"
      aria-label="关闭设置"
      @click="closeModal"
    >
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
        <path d="M18 6 6 18" />
        <path d="m6 6 12 12" />
      </svg>
    </button>

    <!-- 左侧 224px 通高静谧侧导 -->
    <aside
      class="shell-settings-rail shell-tabstrip-scroll shrink-0 border-b border-border-subtle md:flex md:w-[224px] md:flex-col md:overflow-y-auto md:border-b-0 md:border-r"
    >
      <!-- 顶部设置搜索框 -->
      <div class="shrink-0 px-3 pt-3.5 pb-2">
        <div class="shell-settings-search-wrap">
          <svg
            class="shell-settings-search-icon"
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
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            v-model="searchQuery"
            type="search"
            class="shell-settings-search"
            data-testid="settings-search-input"
            placeholder="搜索设置"
            aria-label="搜索设置"
            @keydown.enter="onImeSafeEnter($event, selectFirstSearchMatch)"
            @keydown.esc="onSearchEscape"
          />
          <button
            v-if="searchQuery.trim() !== ''"
            type="button"
            class="shell-settings-search-clear"
            data-testid="settings-search-clear"
            aria-label="清空搜索"
            title="清空搜索"
            @click="searchQuery = ''"
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
      </div>

      <nav
        aria-label="设置分栏导航"
        class="shell-tabstrip-scroll flex items-center gap-1 overflow-x-auto px-3 py-2 md:flex-col md:items-stretch md:gap-3.5 md:overflow-visible md:px-3 md:pt-2 md:pb-5"
      >
        <div
          v-if="filteredNavGroups.length === 0"
          data-testid="settings-search-empty"
          class="shell-settings-search-empty"
        >
          未找到匹配的设置项
        </div>
        <template v-else>
          <div
            v-for="group in filteredNavGroups"
            :key="group.title"
            role="group"
            :aria-label="group.title"
            class="flex shrink-0 items-center gap-1 md:flex-col md:items-stretch md:gap-0.5"
          >
            <button
              v-for="item in group.items"
              :key="item.id"
              :data-testid="item.testId"
              :aria-current="activeSection === item.id ? 'page' : undefined"
              :class="cn('shell-settings-nav-item shrink-0', activeSection === item.id && 'active')"
              @click="openSettings(item.id)"
            >
              <!-- 连接 / 配对 -->
              <svg
                v-if="item.id === 'pairing'"
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
              </svg>
              <!-- 平台包 -->
              <svg
                v-else-if="item.id === 'packages'"
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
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
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                <path d="M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
              <!-- 外观与搜索 -->
              <svg
                v-else-if="item.id === 'appearance'"
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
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
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
              <!-- 动作记录（安全审计） -->
              <svg
                v-else-if="item.id === 'records'"
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
              <!-- 浏览历史 -->
              <svg
                v-else-if="item.id === 'history'"
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M3 12a9 9 0 1 0 3-6.7" />
                <path d="M3 4v5h5" />
                <path d="M12 8v5l3 2" />
              </svg>
              <!-- 书签管理器 -->
              <svg
                v-else-if="item.id === 'bookmarks'"
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
              </svg>
              <!-- 密码管理 -->
              <svg
                v-else-if="item.id === 'passwords'"
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <circle cx="7.5" cy="15.5" r="5.5" />
                <path d="m21 2-9.6 9.6" />
                <path d="m15.5 7.5 3 3L22 7l-3-3" />
              </svg>
              <!-- 下载内容 -->
              <svg
                v-else-if="item.id === 'downloads'"
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M12 3v12" />
                <path d="m7 10 5 5 5-5" />
                <path d="M5 21h14" />
              </svg>
              <!-- 常规与系统 -->
              <svg
                v-else-if="item.id === 'system'"
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <rect x="2" y="3" width="20" height="14" rx="2" />
                <path d="M8 21h8" />
                <path d="M12 17v4" />
              </svg>
              <!-- 关于 -->
              <svg
                v-else-if="item.id === 'about'"
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="16" x2="12" y2="12" />
                <line x1="12" y1="8" x2="12.01" y2="8" />
              </svg>
              <!-- 诊断与日志 -->
              <svg
                v-else
                class="shell-settings-nav-icon shrink-0"
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <polyline points="4 17 10 11 4 5" />
                <line x1="12" y1="19" x2="20" y2="19" />
              </svg>

              <span class="min-w-0 flex-1 truncate text-left">{{ item.label }}</span>

              <span
                v-if="item.badge !== null"
                :class="
                  cn(
                    'shell-badge',
                    item.badgeTone === 'warning' && 'shell-badge-warning',
                    item.badgeTone === 'success' && 'shell-badge-success',
                    item.badgeTone === 'neutral' && 'shell-badge-muted',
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

    <!-- 右侧内容区：工作区型用轻顶条，卡片型去顶栏走 680px 居中阅读列 -->
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <header v-if="isWorkspaceSection" class="shell-settings-workspace-header">
        <div class="flex min-w-0 items-center gap-3">
          <h1 class="truncate text-lg font-semibold text-text-primary">
            {{ currentMeta.label }}
          </h1>
          <span
            v-if="activeSection === 'bookmarks'"
            class="hidden text-2xs text-text-muted md:inline"
            data-testid="bookmarks-global-hint"
          >
            全局共享 + 当前身份隔离
          </span>
          <span
            v-else-if="activeSection === 'passwords'"
            class="hidden text-2xs text-text-muted md:inline"
            data-testid="passwords-global-hint"
          >
            全局共享 + 当前身份隔离
          </span>
        </div>

        <div class="flex shrink-0 items-center gap-2">
          <span
            v-if="(currentMeta.scope === 'identity' || currentMeta.scope === 'dual') && activeSession !== null"
            data-testid="settings-scope-badge"
            :class="
              cn(
                'shell-scope-badge shell-scope-badge-identity hidden sm:inline-flex',
                identityClass(activeSession.color),
              )
            "
            :title="currentMeta.scope === 'dual' ? '管理全局与当前身份数据' : '当前分栏仅作用于此身份'"
          >
            <span :class="cn('shell-identity-dot h-2 w-2 rounded-full', identityClass(activeSession.color))" />
            <span class="max-w-[180px] truncate">
              {{ currentMeta.scope === 'dual' ? `全局 + ${activeSession.name}` : activeSession.name }}
            </span>
          </span>
          <InboxCapsule />
        </div>
      </header>

      <main :class="mainClass">
        <div :class="contentClass">
          <!-- 卡片型设置页：无边框居中大标题 + 可选身份作用域与收件箱胶囊 -->
          <header v-if="!isWorkspaceSection" class="shell-settings-page-header">
            <h1 class="truncate text-xl font-semibold text-text-primary">
              {{ currentMeta.label }}
            </h1>

            <div class="flex shrink-0 items-center gap-2">
              <span
                v-if="(currentMeta.scope === 'identity' || currentMeta.scope === 'dual') && activeSession !== null"
                data-testid="settings-scope-badge"
                :class="
                  cn('shell-scope-badge shell-scope-badge-identity inline-flex', identityClass(activeSession.color))
                "
                :title="currentMeta.scope === 'dual' ? '管理全局与当前身份数据' : '当前分栏仅作用于此身份'"
              >
                <span :class="cn('shell-identity-dot h-2 w-2 rounded-full', identityClass(activeSession.color))" />
                <span class="max-w-[180px] truncate">
                  {{ currentMeta.scope === 'dual' ? `全局 + ${activeSession.name}` : activeSession.name }}
                </span>
              </span>
              <InboxCapsule />
            </div>
          </header>

          <HistoryWorkspace v-if="activeSection === 'history'" />
          <BookmarksWorkspace v-else-if="activeSection === 'bookmarks'" />
          <PasswordsWorkspace v-else-if="activeSection === 'passwords'" />
          <DownloadsWorkspace v-else-if="activeSection === 'downloads'" />
          <PackagesSection v-else-if="activeSection === 'packages'" />
          <PairingSection v-else-if="activeSection === 'pairing'" />
          <IdentitiesSection v-else-if="activeSection === 'identities'" />
          <AppearanceSection v-else-if="activeSection === 'appearance'" />
          <RecordsSection v-else-if="activeSection === 'records'" />
          <MigrationSection v-else-if="activeSection === 'migration'" />
          <SystemSection v-else-if="activeSection === 'system'" />
          <AboutSection v-else-if="activeSection === 'about'" />
          <DiagnosticsSection v-else />
        </div>
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { cn } from '../../cn'
import { identityClass } from '../../identity'
import { onImeSafeEnter } from '../../ime'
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
  /** 侧栏实时搜索关键词（覆盖中英文常用设置项）。 */
  keywords: ReadonlyArray<string>
  /** 分栏作用域：global 全应用、identity 仅当前身份、dual 支持全局共享 + 当前身份隔离。 */
  scope: 'global' | 'identity' | 'dual'
  /** 工作区型分栏（个人数据 / 审计排障）：自带吸顶工具栏与独立滚动容器。 */
  workspace?: boolean
}

type NavItemView = SectionMeta & {
  badge: string | null
  badgeTone: 'warning' | 'success' | 'neutral'
}

const props = defineProps<{
  sectionOverride?: SettingsSection
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const SECTION_META: Record<SettingsSection, SectionMeta> = {
  pairing: {
    id: 'pairing',
    testId: 'settings-tab-pairing',
    label: 'Agent 配对与授权',
    keywords: ['agent', 'mcp', '配对', '授权', '凭据', '技能', 'skills', '收件箱', '权限'],
    scope: 'global',
  },
  packages: {
    id: 'packages',
    testId: 'settings-tab-packages',
    label: '平台包',
    keywords: ['插件', '扩展', '商店', '订阅源', 'package', 'store', '更新'],
    scope: 'global',
  },
  identities: {
    id: 'identities',
    testId: 'settings-tab-identities',
    label: '身份与网络',
    keywords: [
      '身份',
      '会话',
      '代理',
      'proxy',
      'socks',
      '网络',
      'ua',
      'user-agent',
      '隐私',
      'webrtc',
      '站点数据',
      '权限',
    ],
    scope: 'global',
  },
  appearance: {
    id: 'appearance',
    testId: 'settings-tab-appearance',
    label: '外观与搜索',
    keywords: [
      '主题',
      '深色',
      '浅色',
      '暗黑',
      '透明度',
      '毛玻璃',
      '缩放',
      '书签栏',
      '拼写检查',
      '搜索引擎',
      '主页',
      '地址栏',
      'theme',
    ],
    scope: 'global',
  },
  history: {
    id: 'history',
    testId: 'settings-tab-history',
    label: '浏览历史',
    keywords: ['历史', '记录', '网页', 'history'],
    scope: 'identity',
    workspace: true,
  },
  bookmarks: {
    id: 'bookmarks',
    testId: 'settings-tab-bookmarks',
    label: '书签管理器',
    keywords: ['书签', '收藏', '文件夹', '导入', '导出', 'bookmarks'],
    scope: 'dual',
    workspace: true,
  },
  passwords: {
    id: 'passwords',
    testId: 'settings-tab-passwords',
    label: '密码',
    keywords: ['密码', '账号', '钥匙串', '自动填充', 'csv', 'passwords'],
    scope: 'dual',
    workspace: true,
  },
  downloads: {
    id: 'downloads',
    testId: 'settings-tab-downloads',
    label: '下载内容',
    keywords: ['下载', '文件', 'downloads'],
    scope: 'identity',
    workspace: true,
  },
  migration: {
    id: 'migration',
    testId: 'settings-tab-migration',
    label: '从 Chrome 迁移',
    keywords: ['chrome', '迁移', '导入', '浏览器'],
    scope: 'identity',
  },
  records: {
    id: 'records',
    testId: 'timeline-button',
    label: '动作记录',
    keywords: ['审计', '动作', '记录', '时间线', 'audit', 'records'],
    workspace: true,
    scope: 'global',
  },
  diagnostics: {
    id: 'diagnostics',
    testId: 'settings-tab-diagnostics',
    label: '诊断与日志',
    keywords: ['诊断', '日志', '排障', '错误', 'logs', 'diagnostics'],
    workspace: true,
    scope: 'global',
  },
  system: {
    id: 'system',
    testId: 'settings-tab-system',
    label: '常规与系统',
    keywords: ['常规', '系统', '托盘', '默认浏览器', '关闭窗口', '退出', 'tray', 'system', 'default browser'],
    scope: 'global',
  },
  about: {
    id: 'about',
    testId: 'settings-tab-about',
    label: '关于',
    keywords: ['关于', '版本', '更新', '许可', 'electron', 'chromium', 'about'],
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

const searchQuery = ref('')
const activeSection = computed<SettingsSection>(() => props.sectionOverride ?? ui.value.settingsSection)
const activePairingsCount = computed(() => pairings.value.filter((item) => item.revokedAt === null).length)

const currentMeta = computed(() => SECTION_META[activeSection.value] ?? SECTION_META.pairing)
const isWorkspaceSection = computed(() => currentMeta.value.workspace === true)

const mainClass = computed(() =>
  cn('min-w-0 flex-1', isWorkspaceSection.value ? 'overflow-hidden bg-card' : 'shell-settings-canvas overflow-y-auto'),
)

const contentClass = computed(() =>
  isWorkspaceSection.value ? 'flex h-full min-h-0 flex-col' : 'shell-settings-column',
)

function closeModal(): void {
  if (props.sectionOverride !== undefined) {
    emit('close')
    return
  }
  emit('close')
  void returnToBrowser()
}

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
    title: '通用与身份',
    items: [toNavItem('identities'), toNavItem('appearance'), toNavItem('system')],
  },
  {
    title: 'AI 与扩展',
    items: [toNavItem('pairing'), toNavItem('packages')],
  },
  {
    title: '个人数据',
    items: [
      toNavItem('bookmarks'),
      toNavItem('passwords'),
      toNavItem('history'),
      toNavItem('downloads'),
      toNavItem('migration'),
    ],
  },
  {
    title: '审计与关于',
    items: [toNavItem('records'), toNavItem('diagnostics'), toNavItem('about')],
  },
])

const filteredNavGroups = computed(() => {
  const normalized = searchQuery.value.trim().toLowerCase()
  if (normalized === '') return navGroups.value
  return navGroups.value
    .map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          item.label.toLowerCase().includes(normalized) ||
          item.keywords.some((keyword) => keyword.toLowerCase().includes(normalized)),
      ),
    }))
    .filter((group) => group.items.length > 0)
})

function selectFirstSearchMatch(): void {
  const first = filteredNavGroups.value[0]?.items[0]
  if (first !== undefined) {
    void openSettings(first.id)
  }
}

function onSearchEscape(event: KeyboardEvent): void {
  if (searchQuery.value.trim() !== '') {
    event.stopPropagation()
    searchQuery.value = ''
  }
}

onMounted(() => {
  void ensurePairingLoaded()
})
</script>
