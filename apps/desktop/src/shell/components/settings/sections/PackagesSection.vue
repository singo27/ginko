<!-- 分栏：平台包管理、多签名订阅源与插件商店（`decisions/0032`、`0064`、`specs/0033`）。 -->
<template>
  <div class="flex flex-col gap-4" data-testid="package-manager">
    <section class="shell-settings-card">
      <div class="shell-settings-card-header flex-wrap gap-3">
        <div class="flex items-center gap-2.5">
          <div class="shell-segmented" role="tablist" aria-label="平台包视图切换">
            <button
              type="button"
              role="tab"
              data-testid="packages-tab-installed"
              :aria-selected="activeTab === 'installed'"
              :class="cn('shell-segmented-item', activeTab === 'installed' && 'active')"
              @click="activeTab = 'installed'"
            >
              已安装
              <span class="ml-1 font-mono text-2xs opacity-75">{{ installedPackages.length }}</span>
            </button>
            <button
              type="button"
              role="tab"
              data-testid="packages-tab-store"
              :aria-selected="activeTab === 'store'"
              :class="cn('shell-segmented-item', activeTab === 'store' && 'active')"
              @click="switchToStoreTab"
            >
              插件商店
              <span
                v-if="storeUpdateCount > 0"
                class="ml-1 rounded-full bg-warning/20 px-1.5 py-0.5 text-2xs font-semibold text-warning-ink"
              >
                {{ storeUpdateCount }}
              </span>
            </button>
          </div>
        </div>

        <div class="flex items-center gap-2">
          <button
            type="button"
            data-testid="packages-refresh-store"
            class="shell-btn !h-[28px]"
            :disabled="storeRefreshing"
            @click="refreshStore(true)"
          >
            {{ storeRefreshing ? '检查中…' : '检查更新' }}
          </button>
          <button type="button" data-testid="packages-open-web-store" class="shell-btn !h-[28px]" @click="openWebStore">
            网页版商店 ↗
          </button>
        </div>
      </div>

      <!-- 页签 1：已安装 -->
      <template v-if="activeTab === 'installed'">
        <div v-if="installedPackages.length === 0" class="shell-settings-row flex-col items-start gap-2.5 py-6">
          <p class="text-sm font-medium text-text-primary">尚未安装任何平台包</p>
          <p class="text-xs text-text-secondary">
            Ginko 底座默认纯净无内置插件；按需从插件商店安装签名平台包，站点改版时只需独立更新插件。
          </p>
          <button
            type="button"
            data-testid="packages-go-store"
            class="shell-btn mt-1 !border-accent !text-accent"
            @click="switchToStoreTab"
          >
            浏览插件商店
          </button>
        </div>

        <div v-else>
          <div
            v-for="pkg in installedPackages"
            :key="pkg.id"
            data-testid="package-row"
            :data-package-id="pkg.id"
            class="shell-settings-row flex-wrap gap-3"
          >
            <div class="flex min-w-0 flex-1 items-center gap-3">
              <span
                :class="
                  cn(
                    'package-badge flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-bold',
                    pkg.badgeClass,
                  )
                "
              >
                {{ pkg.shortBadge }}
              </span>
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-sm font-medium text-text-primary">{{ pkg.name }}</span>
                  <span class="rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-text-muted">
                    {{ pkg.version }}
                  </span>
                  <span
                    v-if="isCustomKeyTrust(pkg.trustMode)"
                    data-testid="package-custom-source-badge"
                    class="rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning-ink"
                  >
                    自定义源
                  </span>
                  <span
                    v-else-if="pkg.feedId && pkg.feedId !== OFFICIAL_PUBLIC_FEED_ID"
                    class="rounded-full bg-well px-2 py-0.5 text-2xs text-text-secondary"
                  >
                    来源：{{ feedDisplayName(pkg.feedId) }}
                  </span>
                  <span
                    :class="
                      cn(
                        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium',
                        packageRuntimeState(pkg.id) === 'running'
                          ? 'bg-success/15 text-success'
                          : packageRuntimeState(pkg.id) === 'degraded'
                            ? 'bg-warning/15 text-warning-ink'
                            : 'bg-well text-text-muted',
                      )
                    "
                  >
                    <span
                      :class="
                        cn(
                          'h-1.5 w-1.5 rounded-full',
                          packageRuntimeState(pkg.id) === 'running'
                            ? 'bg-success'
                            : packageRuntimeState(pkg.id) === 'degraded'
                              ? 'bg-warning'
                              : 'bg-text-muted',
                        )
                      "
                    />
                    {{
                      packageRuntimeState(pkg.id) === 'running'
                        ? '已启动'
                        : packageRuntimeState(pkg.id) === 'degraded'
                          ? '未挂载'
                          : '未启动'
                    }}
                  </span>
                  <span
                    v-if="pkg.hasUpdate && pkg.latestCompatibleVersion"
                    data-testid="package-update-badge"
                    class="rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning-ink"
                  >
                    可升级至 {{ pkg.latestCompatibleVersion }}
                  </span>
                </div>
                <p class="mt-0.5 text-xs text-text-secondary">{{ pkg.description }}</p>
                <div
                  v-if="pkg.author || isCustomKeyTrust(pkg.trustMode)"
                  class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-text-muted"
                >
                  <span v-if="pkg.author" data-testid="installed-package-author">
                    作者：
                    <a
                      v-if="safeAuthorUrl(pkg.author.url)?.isHttp"
                      :href="safeAuthorUrl(pkg.author.url)?.href"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="text-accent hover:underline"
                      @click.prevent="openExternalUrl(safeAuthorUrl(pkg.author.url)!.href)"
                    >
                      {{ pkg.author.name }}
                    </a>
                    <a
                      v-else-if="safeAuthorUrl(pkg.author.url)"
                      :href="safeAuthorUrl(pkg.author.url)?.href"
                      class="text-accent hover:underline"
                    >
                      {{ pkg.author.name }}
                    </a>
                    <span v-else>{{ pkg.author.name }}</span>
                    <template v-if="contactInfo(pkg.author.contact)">
                      · 联系：
                      <a
                        v-if="contactInfo(pkg.author.contact)?.href && contactInfo(pkg.author.contact)?.isHttp"
                        :href="contactInfo(pkg.author.contact)!.href!"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-accent hover:underline"
                        @click.prevent="openExternalUrl(contactInfo(pkg.author.contact)!.href!)"
                      >
                        {{ contactInfo(pkg.author.contact)!.text }}
                      </a>
                      <a
                        v-else-if="contactInfo(pkg.author.contact)?.href"
                        :href="contactInfo(pkg.author.contact)!.href!"
                        class="text-accent hover:underline"
                      >
                        {{ contactInfo(pkg.author.contact)!.text }}
                      </a>
                      <span v-else>{{ contactInfo(pkg.author.contact)!.text }}</span>
                    </template>
                  </span>
                  <span v-if="isCustomKeyTrust(pkg.trustMode) && pkg.feedId" class="text-warning-ink">
                    源：{{ feedDisplayName(pkg.feedId) }}
                  </span>
                </div>
              </div>
            </div>

            <div class="flex shrink-0 flex-wrap items-center gap-2">
              <button
                v-if="pkg.hasUpdate && pkg.latestCompatibleVersion"
                type="button"
                :data-testid="`package-upgrade-${pkg.id}`"
                class="shell-btn !h-[30px] !border-warning !text-warning-ink"
                :disabled="pendingPackageId !== null || previewLoading"
                @click="openInstallPreview(pkg.id, pkg.latestCompatibleVersion)"
              >
                升级
              </button>
              <button
                v-if="previousLocalVersion(pkg) !== null"
                type="button"
                :data-testid="`package-rollback-${pkg.id}`"
                class="shell-btn !h-[30px]"
                :disabled="pendingPackageId !== null"
                :title="`离线回退至上一本地版本 ${previousLocalVersion(pkg)}`"
                @click="rollbackPackage(pkg, previousLocalVersion(pkg)!)"
              >
                回退 {{ previousLocalVersion(pkg) }}
              </button>
              <button
                v-if="isPackageStarted(pkg.id)"
                type="button"
                class="shell-btn !h-[30px]"
                @click="openPackagePage(pkg.id)"
              >
                工作台
              </button>
              <button
                type="button"
                :data-testid="`package-toggle-${pkg.id}`"
                :class="
                  cn(
                    'shell-btn !h-[30px] shrink-0 font-medium',
                    !isPackageStarted(pkg.id) && '!border-accent !text-accent',
                  )
                "
                :disabled="pendingPackageId !== null"
                @click="togglePackage(pkg)"
              >
                {{ isPackageStarted(pkg.id) ? '停止' : '启动' }}
              </button>
              <button
                type="button"
                :data-testid="`package-uninstall-${pkg.id}`"
                class="shell-btn !h-[30px] text-text-muted hover:!text-danger"
                :disabled="pendingPackageId !== null"
                @click="uninstallPackage(pkg)"
              >
                卸载
              </button>
            </div>
          </div>
        </div>
      </template>

      <!-- 页签 2：插件商店 -->
      <template v-else>
        <div class="shell-settings-row flex-wrap gap-2">
          <input
            v-model="searchQuery"
            type="search"
            data-testid="store-search-input"
            placeholder="搜索平台包名称、作者、分类或简介…"
            class="shell-input h-8 min-w-[200px] flex-1"
          />
          <div class="flex flex-wrap items-center gap-1">
            <button
              v-for="cat in categoryFilters"
              :key="cat.id"
              type="button"
              :class="
                cn(
                  'rounded-md px-2.5 py-1 text-2xs font-medium transition-colors',
                  selectedCategory === cat.id
                    ? 'bg-accent/15 text-accent'
                    : 'bg-well text-text-secondary hover:text-text-primary',
                )
              "
              @click="selectedCategory = cat.id"
            >
              {{ cat.label }}
            </button>
          </div>
        </div>

        <div
          v-if="packageStore?.status === 'error' && packageStore.errorMessage"
          class="shell-settings-row text-xs text-danger"
        >
          {{ packageStore.errorMessage }}
        </div>

        <div v-if="filteredCatalog.length === 0" class="shell-settings-row py-6 text-xs text-text-muted">
          {{
            storeRefreshing
              ? '正在从已启用订阅源拉取并验签目录…'
              : '暂无匹配的插件，可点击右上角「检查更新」或在下方配置订阅源。'
          }}
        </div>

        <div v-else>
          <div
            v-for="item in filteredCatalog"
            :key="item.id"
            data-testid="store-package-row"
            :data-package-id="item.id"
            class="shell-settings-row flex-wrap gap-3"
          >
            <div class="flex min-w-0 flex-1 items-start gap-3">
              <span
                :class="
                  cn(
                    'package-badge mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-xs font-bold',
                    packageAccentBadgeClass(item.display.accent),
                  )
                "
              >
                {{ item.display.shortBadge }}
              </span>
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-sm font-medium text-text-primary">{{ item.display.name }}</span>
                  <span
                    v-if="!item.display.comingSoon"
                    class="rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-text-muted"
                  >
                    v{{ item.latest }}
                  </span>
                  <span
                    v-if="isPrivateShowcaseEntry(item)"
                    data-testid="store-showcase-badge"
                    class="rounded-full bg-accent/15 px-2 py-0.5 text-2xs font-medium text-accent"
                  >
                    私有橱窗
                  </span>
                  <span
                    v-else-if="item.access === 'private'"
                    data-testid="store-private-unlocked-badge"
                    class="rounded-full bg-success/15 px-2 py-0.5 text-2xs font-medium text-success"
                  >
                    私有源已解锁
                  </span>
                  <span
                    v-if="isCustomKeyTrust(item.trustMode)"
                    data-testid="store-custom-source-badge"
                    class="rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning-ink"
                  >
                    自定义源
                  </span>
                  <span
                    v-else-if="item.feedId && item.feedId !== OFFICIAL_PUBLIC_FEED_ID"
                    class="rounded-full bg-well px-2 py-0.5 text-2xs text-text-secondary"
                  >
                    来源：{{ feedDisplayName(item.feedId) }}
                  </span>
                  <span
                    v-if="!item.display.comingSoon && !isPrivateShowcaseEntry(item) && findInstalled(item.id)"
                    class="rounded-full bg-success/15 px-2 py-0.5 text-2xs font-medium text-success"
                  >
                    已装 {{ findInstalled(item.id)?.activeVersion }}
                  </span>
                </div>

                <p class="mt-0.5 text-xs text-text-secondary">{{ item.display.description }}</p>

                <div
                  v-if="item.author || (isCustomKeyTrust(item.trustMode) && item.feedId)"
                  data-testid="store-package-author"
                  class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-text-muted"
                >
                  <span v-if="item.author">
                    作者：
                    <a
                      v-if="safeAuthorUrl(item.author.url)?.isHttp"
                      :href="safeAuthorUrl(item.author.url)?.href"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="text-accent hover:underline"
                      @click.prevent="openExternalUrl(safeAuthorUrl(item.author.url)!.href)"
                    >
                      {{ item.author.name }}
                    </a>
                    <a
                      v-else-if="safeAuthorUrl(item.author.url)"
                      :href="safeAuthorUrl(item.author.url)?.href"
                      class="text-accent hover:underline"
                    >
                      {{ item.author.name }}
                    </a>
                    <span v-else>{{ item.author.name }}</span>
                    <template v-if="contactInfo(item.author.contact)">
                      · 联系：
                      <a
                        v-if="contactInfo(item.author.contact)?.href && contactInfo(item.author.contact)?.isHttp"
                        :href="contactInfo(item.author.contact)!.href!"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-accent hover:underline"
                        @click.prevent="openExternalUrl(contactInfo(item.author.contact)!.href!)"
                      >
                        {{ contactInfo(item.author.contact)!.text }}
                      </a>
                      <a
                        v-else-if="contactInfo(item.author.contact)?.href"
                        :href="contactInfo(item.author.contact)!.href!"
                        class="text-accent hover:underline"
                      >
                        {{ contactInfo(item.author.contact)!.text }}
                      </a>
                      <span v-else>{{ contactInfo(item.author.contact)!.text }}</span>
                    </template>
                  </span>
                  <span v-if="isCustomKeyTrust(item.trustMode) && item.feedId" class="text-warning-ink">
                    自定义源：{{ feedDisplayName(item.feedId) }}
                  </span>
                </div>

                <div
                  v-if="isPrivateShowcaseEntry(item)"
                  data-testid="store-showcase-guidance"
                  class="mt-2 rounded-lg border border-border-subtle bg-well/70 px-2.5 py-2 text-2xs text-text-secondary"
                >
                  <div>私有分发插件，公开目录不提供直接下载；请在下方「多签名订阅源」配置对应私有源后解锁安装。</div>
                  <div v-if="contactInfo(item.author?.contact)" class="mt-0.5 text-text-muted">
                    获取方式 / 联系作者：
                    <a
                      v-if="contactInfo(item.author?.contact)?.href && contactInfo(item.author?.contact)?.isHttp"
                      :href="contactInfo(item.author?.contact)!.href!"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="text-accent hover:underline"
                      @click.prevent="openExternalUrl(contactInfo(item.author?.contact)!.href!)"
                    >
                      {{ contactInfo(item.author?.contact)!.text }}
                    </a>
                    <a
                      v-else-if="contactInfo(item.author?.contact)?.href"
                      :href="contactInfo(item.author?.contact)!.href!"
                      class="text-accent hover:underline"
                    >
                      {{ contactInfo(item.author?.contact)!.text }}
                    </a>
                    <span v-else>{{ contactInfo(item.author?.contact)!.text }}</span>
                  </div>
                </div>

                <div v-if="item.display.portals.length > 0" class="mt-1.5 flex flex-wrap gap-1.5">
                  <span
                    v-for="portal in item.display.portals"
                    :key="portal.url"
                    class="rounded bg-well px-1.5 py-0.5 text-2xs text-text-muted"
                  >
                    {{ portal.name }}
                  </span>
                </div>
              </div>
            </div>

            <div class="flex shrink-0 items-center gap-2">
              <button
                v-if="item.display.comingSoon"
                type="button"
                :data-testid="`store-coming-soon-${item.id}`"
                class="shell-btn !h-[30px] text-text-muted"
                disabled
              >
                敬请期待
              </button>
              <button
                v-else-if="isPrivateShowcaseEntry(item)"
                type="button"
                :data-testid="`store-configure-feed-${item.id}`"
                class="shell-btn !h-[30px] !border-accent !text-accent"
                @click="openPrivateFeedSetup"
              >
                配置私有源
              </button>
              <button
                v-else-if="findInstalled(item.id)?.hasUpdate"
                type="button"
                :data-testid="`store-upgrade-${item.id}`"
                class="shell-btn !h-[30px] !border-warning !text-warning-ink"
                :disabled="pendingPackageId !== null || previewLoading"
                @click="openInstallPreview(item.id, findInstalled(item.id)?.latestCompatibleVersion)"
              >
                升级
              </button>
              <button v-else-if="findInstalled(item.id)" type="button" class="shell-btn !h-[30px]" disabled>
                已是最新
              </button>
              <button
                v-else
                type="button"
                :data-testid="`store-install-${item.id}`"
                class="shell-btn !h-[30px] !border-accent !text-accent font-medium"
                :disabled="pendingPackageId !== null || previewLoading"
                @click="openInstallPreview(item.id)"
              >
                安装
              </button>
            </div>
          </div>
        </div>
      </template>
    </section>

    <PackageFeedsPanel ref="feedsPanelRef" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import {
  OFFICIAL_PUBLIC_FEED_ID,
  packageAccentBadgeClass,
  type InstalledPackageView,
  type PackageCategory,
} from '@ginko/desktop-contracts'
import { cn } from '../../../cn'
import {
  isCustomKeyTrust,
  isPrivateShowcaseEntry,
  resolveAuthorContact,
  resolveFeedDisplayName,
  safeAuthorHref,
} from '../../../composables/packageDisplay'
import { usePackages } from '../../../composables/usePackages'
import PackageFeedsPanel from './PackageFeedsPanel.vue'

const {
  ui,
  installedPackages,
  packageStore,
  catalogPackages,
  feeds,
  storeUpdateCount,
  storeRefreshing,
  previewLoading,
  isPackageStarted,
  findInstalled,
  packageRuntimeState,
  loadFeeds,
  togglePackage,
  refreshStore,
  openInstallPreview,
  rollbackPackage,
  uninstallPackage,
  openExternalUrl,
  openWebStore,
  openPackagePage,
  pendingPackageId,
} = usePackages()

const feedsPanelRef = ref<InstanceType<typeof PackageFeedsPanel> | null>(null)
const activeTab = ref<'installed' | 'store'>('installed')
const searchQuery = ref('')
const selectedCategory = ref<'all' | PackageCategory>('all')

const categoryFilters: ReadonlyArray<{ id: 'all' | PackageCategory; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'ecommerce', label: '电商' },
  { id: 'social', label: '社交' },
  { id: 'marketing', label: '营销' },
  { id: 'analytics', label: '分析' },
  { id: 'tools', label: '工具' },
]

const filteredCatalog = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  return catalogPackages.value.filter((item) => {
    if (selectedCategory.value !== 'all' && item.display.category !== selectedCategory.value) return false
    if (q === '') return true
    return (
      item.id.toLowerCase().includes(q) ||
      item.display.name.toLowerCase().includes(q) ||
      item.display.description.toLowerCase().includes(q) ||
      (item.author?.name.toLowerCase().includes(q) ?? false) ||
      (item.author?.id.toLowerCase().includes(q) ?? false)
    )
  })
})

function feedDisplayName(feedId: string | undefined): string {
  return resolveFeedDisplayName(feedId, feeds.value) ?? feedId ?? ''
}

function safeAuthorUrl(rawUrl: string | undefined) {
  return safeAuthorHref(rawUrl)
}

function contactInfo(rawContact: string | undefined) {
  return resolveAuthorContact(rawContact)
}

function previousLocalVersion(pkg: InstalledPackageView): string | null {
  return pkg.availableLocalVersions.find((ver) => ver !== pkg.activeVersion) ?? null
}

function switchToStoreTab(): void {
  activeTab.value = 'store'
  if (catalogPackages.value.length === 0 && !storeRefreshing.value) {
    void refreshStore(false)
  }
}

function openPrivateFeedSetup(): void {
  feedsPanelRef.value?.openCreateForm('official')
}

watch(
  () => ui.value.pendingPackageInstall,
  (pending) => {
    if (pending === null) return
    activeTab.value = 'store'
    void openInstallPreview(pending.packageId, pending.version)
  },
  { immediate: true },
)

onMounted(() => {
  void loadFeeds(false)
  if (packageStore.value?.status === 'idle' && installedPackages.value.length === 0) {
    void refreshStore(false)
  }
})
</script>
