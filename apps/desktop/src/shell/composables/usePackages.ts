/**
 * 平台包工作台、官方多源订阅与插件商店交互逻辑（`decisions/0032`、`0064`、`docs/design/03-packages/packages.md`）。
 *
 * 所有状态只读 main 投影（`installedPackages` / `packageStore` / `startedPackageIds` / `companionStates`），
 * 全部变更均走 `human-only` 注册表能力（含 `pkg_feed_*`）。
 * 安全约束：`authToken` 仅作一次性调用入参直传主进程 `safeStorage`，绝不落入响应式状态、日志或提示文案。
 */
import { computed, ref } from 'vue'
import {
  OFFICIAL_PUBLIC_FEED_ID,
  type DataPanelId,
  type InstalledPackageView,
  type PackageFeedAddInput,
  type PackageFeedConfig,
  type PackageFeedRuntimeStatus,
  type PackageFeedUpdateInput,
  type PackageStoreState,
  type StorePackageEntry,
} from '@ginko/desktop-contracts'
import { useShellStore, type PackageId } from '../store'
import { isBuiltinOfficialFeed, safeExternalHttpUrl } from './packageDisplay'
import { registerShellComposableReset } from './reset'

/** 设置页启停/安装/卸载防连点锁（null = 空闲）。 */
const pendingPackageId = ref<string | null>(null)
const storeRefreshing = ref(false)
const refreshingFeedId = ref<string | null>(null)
const previewLoading = ref(false)
const feedsLoading = ref(false)
const feedPending = ref(false)
const feedError = ref<string | null>(null)
const loadedFeeds = ref<PackageFeedConfig[] | null>(null)
const loadedFeedStatuses = ref<PackageFeedRuntimeStatus[] | null>(null)

registerShellComposableReset(() => {
  pendingPackageId.value = null
  storeRefreshing.value = false
  refreshingFeedId.value = null
  previewLoading.value = false
  feedsLoading.value = false
  feedPending.value = false
  feedError.value = null
  loadedFeeds.value = null
  loadedFeedStatuses.value = null
})

function upsertFeed(list: readonly PackageFeedConfig[], feed: PackageFeedConfig): PackageFeedConfig[] {
  const index = list.findIndex((item) => item.id === feed.id)
  if (index === -1) return [...list, feed]
  return list.map((item, idx) => (idx === index ? feed : item))
}

export function usePackages() {
  const store = useShellStore()
  const ui = computed(() => store.ui)
  const installedPackages = computed(() => store.installedPackages)
  const packageStore = computed(() => store.packageStore)
  const catalogPackages = computed<readonly StorePackageEntry[]>(() => store.packageStore?.catalog?.packages ?? [])
  const storeUpdateCount = computed(() => store.packageStore?.updateCount ?? 0)
  const feeds = computed<readonly PackageFeedConfig[]>(() => loadedFeeds.value ?? store.packageStore?.feeds ?? [])
  const feedStatuses = computed<readonly PackageFeedRuntimeStatus[]>(
    () => loadedFeedStatuses.value ?? store.packageStore?.feedStatuses ?? [],
  )
  const startedPackageIds = computed(() => store.startedPackageIds)
  const companionStates = computed(() => store.snapshot?.app.companionStates ?? [])
  const degradedPackageIds = computed(() =>
    startedPackageIds.value.filter(
      (id) => companionStates.value.find((item) => item.packageId === id)?.processState === 'degraded',
    ),
  )
  const mountedPackageIds = computed(
    () => new Set(startedPackageIds.value.filter((id) => !degradedPackageIds.value.includes(id))),
  )
  const startedPackages = computed(() =>
    installedPackages.value.filter((pkg) => startedPackageIds.value.includes(pkg.id)),
  )
  const activePackage = computed(() => startedPackages.value.find((pkg) => pkg.id === ui.value.activePackageId) ?? null)

  function isPackageStarted(packageId: string): boolean {
    return startedPackageIds.value.includes(packageId)
  }

  function findInstalled(packageId: string): InstalledPackageView | undefined {
    return installedPackages.value.find((pkg) => pkg.id === packageId)
  }

  function findFeed(feedId: string | undefined): PackageFeedConfig | undefined {
    if (feedId === undefined || feedId === '') return undefined
    return feeds.value.find((feed) => feed.id === feedId)
  }

  function findFeedStatus(feedId: string): PackageFeedRuntimeStatus | undefined {
    return feedStatuses.value.find((status) => status.feedId === feedId)
  }

  function packageRuntimeState(packageId: string): 'running' | 'degraded' | 'stopped' {
    if (!isPackageStarted(packageId)) return 'stopped'
    return mountedPackageIds.value.has(packageId) ? 'running' : 'degraded'
  }

  async function loadFeeds(notifyOnError = false): Promise<PackageFeedConfig[]> {
    if (feedsLoading.value) return [...feeds.value]
    feedsLoading.value = true
    try {
      const result = await store.invokeResult('pkg_feed_list', {})
      if (!result.ok) {
        feedError.value = result.error.message
        if (notifyOnError) store.pushNotice('error', result.error.message)
        return [...feeds.value]
      }
      loadedFeeds.value = [...result.data.feeds]
      if (result.data.statuses !== undefined) {
        loadedFeedStatuses.value = [...result.data.statuses]
      }
      feedError.value = null
      return result.data.feeds
    } finally {
      feedsLoading.value = false
    }
  }

  async function addFeed(input: PackageFeedAddInput): Promise<PackageFeedConfig | null> {
    if (feedPending.value) return null
    feedPending.value = true
    feedError.value = null
    try {
      const trimmedToken = input.authToken?.trim()
      const payload: PackageFeedAddInput = {
        ...(input.id !== undefined && input.id.trim() !== '' ? { id: input.id.trim() } : {}),
        name: input.name.trim(),
        url: input.url.trim(),
        trustMode: 'official',
        ...(trimmedToken !== undefined && trimmedToken !== '' ? { authToken: trimmedToken } : {}),
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      }
      const result = await store.invokeResult('pkg_feed_add', payload)
      if (!result.ok) {
        feedError.value = result.error.message
        store.pushNotice('error', result.error.message)
        return null
      }
      loadedFeeds.value = upsertFeed(feeds.value, result.data.feed)
      store.pushNotice('info', `已添加订阅源「${result.data.feed.name}」`)
      return result.data.feed
    } finally {
      feedPending.value = false
    }
  }

  async function updateFeed(
    feedId: string,
    patch: PackageFeedUpdateInput['patch'],
    options: { silentSuccess?: boolean } = {},
  ): Promise<PackageFeedConfig | null> {
    if (feedPending.value) return null
    feedPending.value = true
    feedError.value = null
    try {
      const cleanPatch: PackageFeedUpdateInput['patch'] = {}
      if (patch.name !== undefined) cleanPatch.name = patch.name.trim()
      if (patch.url !== undefined) cleanPatch.url = patch.url.trim()
      if (patch.enabled !== undefined) cleanPatch.enabled = patch.enabled
      if (patch.trustMode !== undefined) cleanPatch.trustMode = 'official'
      if (patch.authToken === null) {
        cleanPatch.authToken = null
      } else if (typeof patch.authToken === 'string' && patch.authToken.trim() !== '') {
        cleanPatch.authToken = patch.authToken.trim()
      }

      const result = await store.invokeResult('pkg_feed_update', { feedId, patch: cleanPatch })
      if (!result.ok) {
        feedError.value = result.error.message
        store.pushNotice('error', result.error.message)
        return null
      }
      loadedFeeds.value = upsertFeed(feeds.value, result.data.feed)
      if (!options.silentSuccess) {
        store.pushNotice('info', `已更新订阅源「${result.data.feed.name}」`)
      }
      return result.data.feed
    } finally {
      feedPending.value = false
    }
  }

  async function removeFeed(feedId: string): Promise<boolean> {
    if (feedPending.value) return false
    const existing = findFeed(feedId)
    if (feedId === OFFICIAL_PUBLIC_FEED_ID || (existing !== undefined && isBuiltinOfficialFeed(existing))) {
      return false
    }
    feedPending.value = true
    feedError.value = null
    try {
      const result = await store.invokeResult('pkg_feed_remove', { feedId })
      if (!result.ok) {
        feedError.value = result.error.message
        store.pushNotice('error', result.error.message)
        return false
      }
      loadedFeeds.value = feeds.value.filter((feed) => feed.id !== feedId)
      if (loadedFeedStatuses.value !== null) {
        loadedFeedStatuses.value = loadedFeedStatuses.value.filter((status) => status.feedId !== feedId)
      }
      store.pushNotice('info', `已移除订阅源「${existing?.name ?? feedId}」`)
      return true
    } finally {
      feedPending.value = false
    }
  }

  async function resetOfficialFeed(): Promise<PackageFeedConfig | null> {
    if (feedPending.value) return null
    feedPending.value = true
    feedError.value = null
    try {
      const result = await store.invokeResult('pkg_feed_reset_official', {})
      if (!result.ok) {
        feedError.value = result.error.message
        store.pushNotice('error', result.error.message)
        return null
      }
      loadedFeeds.value = upsertFeed(feeds.value, result.data.feed)
      store.pushNotice('info', '已重置官方公开源为默认地址')
      return result.data.feed
    } finally {
      feedPending.value = false
    }
  }

  async function togglePackage(pkg: InstalledPackageView): Promise<void> {
    if (pendingPackageId.value !== null) return
    pendingPackageId.value = pkg.id
    try {
      if (isPackageStarted(pkg.id)) {
        if (await store.stopPackage(pkg.id)) {
          store.pushNotice('info', `已停止「${pkg.name}」工作台（数据与会话绑定保留）`)
        }
      } else if (await store.startPackage(pkg.id)) {
        store.pushNotice('info', `已启动「${pkg.name}」，左上已显示工作台入口`)
      }
    } finally {
      pendingPackageId.value = null
    }
  }

  async function refreshStore(force = false, feedId?: string): Promise<PackageStoreState | null> {
    if (storeRefreshing.value) return null
    storeRefreshing.value = true
    refreshingFeedId.value = feedId ?? null
    try {
      const payload = feedId === undefined ? { force } : { force, feedId }
      let data: { store: PackageStoreState } | null = null
      if (force) {
        data = await store.invoke('pkg_store_refresh', payload)
      } else {
        const result = await store.invokeResult('pkg_store_refresh', payload)
        if (result.ok) data = result.data
      }
      if (data?.store.feeds !== undefined) {
        loadedFeeds.value = [...data.store.feeds]
      }
      if (data?.store.feedStatuses !== undefined) {
        loadedFeedStatuses.value = [...data.store.feedStatuses]
      }
      return data?.store ?? null
    } finally {
      storeRefreshing.value = false
      refreshingFeedId.value = null
    }
  }

  async function openInstallPreview(packageId: string, version?: string): Promise<void> {
    if (previewLoading.value) return
    previewLoading.value = true
    try {
      const res = await store.previewPackageInstall(packageId, version)
      if (res !== null) {
        await store.openSurface({
          band: 'modal',
          dismissal: { esc: true, outside: 'close', closeButton: true },
          content: {
            key: 'package-install',
            props: {
              packageId,
              ...(version === undefined ? {} : { version }),
              preview: res.preview,
            },
          },
        })
      }
      store.clearPendingPackageInstall()
    } finally {
      previewLoading.value = false
    }
  }

  async function closeInstallPreview(): Promise<void> {
    store.clearPendingPackageInstall()
    await store.closeSurfaceByKey('package-install')
  }

  async function rollbackPackage(pkg: InstalledPackageView, targetVersion: string): Promise<void> {
    if (pendingPackageId.value !== null) return
    pendingPackageId.value = pkg.id
    try {
      const res = await store.rollbackPackage(pkg.id, targetVersion)
      if (res !== null) {
        store.pushNotice('info', `已将「${pkg.name}」回退至 ${targetVersion}`)
      }
    } finally {
      pendingPackageId.value = null
    }
  }

  async function uninstallPackage(pkg: InstalledPackageView): Promise<void> {
    if (pendingPackageId.value !== null) return
    pendingPackageId.value = pkg.id
    try {
      if (await store.uninstallPackage(pkg.id)) {
        store.pushNotice('info', `已卸载「${pkg.name}」（历史业务数据与原件已保留）`)
      }
    } finally {
      pendingPackageId.value = null
    }
  }

  async function openExternalUrl(rawUrl: string): Promise<void> {
    const safeUrl = safeExternalHttpUrl(rawUrl)
    if (safeUrl === null) return
    await store.closeSettings()
    await store.selectSessionView()
    await store.invoke('tab_open', { url: safeUrl, activate: true })
  }

  async function openWebStore(): Promise<void> {
    const url = store.packageStore?.webStoreUrl
    if (!url) return
    await openExternalUrl(url)
  }

  async function openPackagePage(packageId: PackageId, panel?: DataPanelId): Promise<void> {
    await store.selectPackageView(packageId, panel)
  }

  async function returnToBrowser(): Promise<void> {
    if (store.ui.surfaces.some((surface) => surface.content.key === 'settings')) {
      await store.closeSettings()
      return
    }
    await store.selectSessionView()
  }

  async function openPackagePortal(url: string): Promise<void> {
    await openExternalUrl(url)
  }

  return {
    ui,
    pendingPackageId,
    storeRefreshing,
    refreshingFeedId,
    previewLoading,
    feedsLoading,
    feedPending,
    feedError,
    installedPackages,
    packageStore,
    catalogPackages,
    storeUpdateCount,
    feeds,
    feedStatuses,
    startedPackageIds,
    startedPackages,
    activePackage,
    mountedPackageIds,
    degradedPackageIds,
    isPackageStarted,
    findInstalled,
    findFeed,
    findFeedStatus,
    packageRuntimeState,
    loadFeeds,
    addFeed,
    updateFeed,
    removeFeed,
    resetOfficialFeed,
    togglePackage,
    refreshStore,
    openInstallPreview,
    closeInstallPreview,
    rollbackPackage,
    uninstallPackage,
    openExternalUrl,
    openWebStore,
    openPackagePage,
    returnToBrowser,
    openPackagePortal,
  }
}
