<!-- 分栏：平台包管理、官方多源订阅与插件商店（`decisions/0032`、`0064`、`docs/design/03-packages/packages.md`）。 -->
<template>
  <div class="flex flex-col gap-6" data-testid="package-manager">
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
              <span v-if="storeUpdateCount > 0" class="shell-badge shell-badge-warning ml-1">
                {{ storeUpdateCount }}
              </span>
            </button>
          </div>
        </div>

        <div class="flex items-center gap-2">
          <button
            type="button"
            data-testid="packages-refresh-store"
            class="shell-btn shell-btn-sm"
            :disabled="storeRefreshing"
            @click="refreshStore(true)"
          >
            {{ storeRefreshing ? '检查中…' : '检查更新' }}
          </button>
          <button
            type="button"
            data-testid="packages-open-web-store"
            class="shell-btn shell-btn-sm"
            @click="openWebStore"
          >
            网页版商店 ↗
          </button>
        </div>
      </div>

      <!-- 页签 1：已安装 -->
      <template v-if="activeTab === 'installed'">
        <div v-if="installedPackages.length === 0" class="shell-settings-empty">
          <p class="shell-settings-label">尚未安装平台包</p>
          <button
            type="button"
            data-testid="packages-go-store"
            class="shell-btn-accent shell-btn-sm mt-1"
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
              <span :class="cn('shell-item-badge', pkg.badgeClass)">
                {{ pkg.shortBadge }}
              </span>
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="shell-settings-label">{{ pkg.name }}</span>
                  <span class="shell-badge shell-badge-muted shell-badge-code">
                    {{ pkg.version }}
                  </span>
                  <span
                    :class="
                      cn(
                        'shell-badge',
                        packageRuntimeState(pkg.id) === 'running'
                          ? 'shell-badge-success'
                          : packageRuntimeState(pkg.id) === 'degraded'
                            ? 'shell-badge-warning'
                            : 'shell-badge-muted',
                      )
                    "
                  >
                    <span class="shell-badge-dot" />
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
                    class="shell-badge shell-badge-warning"
                  >
                    可升级 {{ pkg.latestCompatibleVersion }}
                  </span>
                </div>
                <p class="shell-settings-hint">{{ pkg.description }}</p>
                <div
                  v-if="pkg.author || (pkg.feedId && pkg.feedId !== OFFICIAL_PUBLIC_FEED_ID)"
                  class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-text-muted"
                >
                  <span v-if="pkg.feedId && pkg.feedId !== OFFICIAL_PUBLIC_FEED_ID">
                    来源：{{ feedDisplayName(pkg.feedId) }}
                  </span>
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
                </div>
              </div>
            </div>

            <div class="flex shrink-0 flex-wrap items-center gap-2">
              <button
                v-if="pkg.hasUpdate && pkg.latestCompatibleVersion"
                type="button"
                :data-testid="`package-upgrade-${pkg.id}`"
                class="shell-btn-warning shell-btn-sm"
                :disabled="pendingPackageId !== null || previewLoading"
                @click="openInstallPreview(pkg.id, pkg.latestCompatibleVersion)"
              >
                升级
              </button>
              <button
                v-if="previousLocalVersion(pkg) !== null"
                type="button"
                :data-testid="`package-rollback-${pkg.id}`"
                class="shell-btn shell-btn-sm"
                :disabled="pendingPackageId !== null"
                :title="`回退至本地版本 ${previousLocalVersion(pkg)}`"
                @click="rollbackPackage(pkg, previousLocalVersion(pkg)!)"
              >
                回退 {{ previousLocalVersion(pkg) }}
              </button>
              <button
                v-if="isPackageStarted(pkg.id)"
                type="button"
                class="shell-btn shell-btn-sm"
                @click="openPackagePage(pkg.id)"
              >
                工作台
              </button>
              <button
                type="button"
                :data-testid="`package-toggle-${pkg.id}`"
                :class="cn(isPackageStarted(pkg.id) ? 'shell-btn' : 'shell-btn-accent', 'shell-btn-sm shrink-0')"
                :disabled="pendingPackageId !== null"
                @click="togglePackage(pkg)"
              >
                {{ isPackageStarted(pkg.id) ? '停止' : '启动' }}
              </button>
              <button
                type="button"
                :data-testid="`package-uninstall-${pkg.id}`"
                class="shell-btn-danger shell-btn-sm"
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
            placeholder="搜索名称、作者或简介"
            class="shell-field shell-field-sm min-w-[200px] flex-1"
          />
          <div class="flex flex-wrap items-center gap-1">
            <button
              v-for="cat in categoryFilters"
              :key="cat.id"
              type="button"
              :class="cn('shell-filter-chip', selectedCategory === cat.id && 'active')"
              @click="selectedCategory = cat.id"
            >
              {{ cat.label }}
            </button>
          </div>
        </div>

        <div
          v-if="packageStore?.status === 'error' && packageStore.errorMessage"
          class="shell-settings-notice shell-settings-notice-danger"
        >
          {{ packageStore.errorMessage }}
        </div>

        <div v-if="filteredCatalog.length === 0" class="shell-settings-empty text-xs text-text-muted">
          {{ storeRefreshing ? '正在刷新目录…' : '暂无匹配插件' }}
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
              <span :class="cn('shell-item-badge mt-0.5', packageAccentBadgeClass(item.display.accent))">
                {{ item.display.shortBadge }}
              </span>
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="shell-settings-label">{{ item.display.name }}</span>
                  <span v-if="!item.display.comingSoon" class="shell-badge shell-badge-muted shell-badge-code">
                    v{{ item.latest }}
                  </span>
                  <span
                    v-if="isPrivateShowcaseEntry(item)"
                    data-testid="store-showcase-badge"
                    class="shell-badge shell-badge-accent"
                  >
                    私有橱窗
                  </span>
                  <span
                    v-else-if="item.access === 'private'"
                    data-testid="store-private-unlocked-badge"
                    class="shell-badge shell-badge-success"
                  >
                    私有源已解锁
                  </span>
                  <span
                    v-if="!item.display.comingSoon && !isPrivateShowcaseEntry(item) && findInstalled(item.id)"
                    class="shell-badge shell-badge-success"
                  >
                    已装 {{ findInstalled(item.id)?.activeVersion }}
                  </span>
                </div>

                <p class="shell-settings-hint">{{ item.display.description }}</p>

                <div
                  v-if="item.author || (item.feedId && item.feedId !== OFFICIAL_PUBLIC_FEED_ID)"
                  data-testid="store-package-author"
                  class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-text-muted"
                >
                  <span v-if="item.feedId && item.feedId !== OFFICIAL_PUBLIC_FEED_ID">
                    来源：{{ feedDisplayName(item.feedId) }}
                  </span>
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
                </div>

                <div
                  v-if="isPrivateShowcaseEntry(item)"
                  data-testid="store-showcase-guidance"
                  class="shell-settings-banner shell-settings-banner-info mt-2 flex-col items-start gap-0.5 text-2xs text-text-secondary"
                >
                  <div>需配置私有源后安装</div>
                  <div v-if="contactInfo(item.author?.contact)" class="text-text-muted">
                    联系作者：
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
                  <span v-for="portal in item.display.portals" :key="portal.url" class="shell-badge shell-badge-muted">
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
                class="shell-btn shell-btn-sm"
                disabled
              >
                敬请期待
              </button>
              <button
                v-else-if="isPrivateShowcaseEntry(item)"
                type="button"
                :data-testid="`store-configure-feed-${item.id}`"
                class="shell-btn-accent shell-btn-sm"
                @click="openPrivateFeedSetup"
              >
                配置私有源
              </button>
              <button
                v-else-if="findInstalled(item.id)?.hasUpdate"
                type="button"
                :data-testid="`store-upgrade-${item.id}`"
                class="shell-btn-warning shell-btn-sm"
                :disabled="pendingPackageId !== null || previewLoading"
                @click="openInstallPreview(item.id, findInstalled(item.id)?.latestCompatibleVersion)"
              >
                升级
              </button>
              <button v-else-if="findInstalled(item.id)" type="button" class="shell-btn shell-btn-sm" disabled>
                已是最新
              </button>
              <button
                v-else
                type="button"
                :data-testid="`store-install-${item.id}`"
                class="shell-btn-accent shell-btn-sm"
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
  feedsPanelRef.value?.openCreateForm()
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
