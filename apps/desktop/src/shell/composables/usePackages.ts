/**
 * 平台包工作台与官方托管插件商店交互逻辑（`decisions/0032`、`0064`）。
 *
 * 所有状态只读 main 投影（`installedPackages` / `packageStore` / `startedPackageIds` / `packageGraphs`），
 * 全部变更均走 `human-only` 注册表能力。
 */
import { computed, ref } from 'vue'
import type { DataPanelId, InstalledPackageView, PackageInstallPreview, StorePackageEntry } from '@ginko/contracts'
import { useShellStore, type PackageId } from '../store'

/** 设置页启停/安装/卸载防连点锁（null = 空闲）。 */
const pendingPackageId = ref<string | null>(null)
const storeRefreshing = ref(false)
const activePreview = ref<PackageInstallPreview | null>(null)
const previewLoading = ref(false)

export function usePackages() {
  const store = useShellStore()
  const ui = computed(() => store.ui)
  const installedPackages = computed(() => store.installedPackages)
  const packageStore = computed(() => store.packageStore)
  const catalogPackages = computed<readonly StorePackageEntry[]>(() => store.packageStore?.catalog?.packages ?? [])
  const storeUpdateCount = computed(() => store.packageStore?.updateCount ?? 0)
  const startedPackageIds = computed(() => store.startedPackageIds)
  const mountedPackageIds = computed(() => new Set(store.packageGraphs.map((graph) => graph.id)))
  const degradedPackageIds = computed(() => startedPackageIds.value.filter((id) => !mountedPackageIds.value.has(id)))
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

  function packageRuntimeState(packageId: string): 'running' | 'degraded' | 'stopped' {
    if (!isPackageStarted(packageId)) return 'stopped'
    return mountedPackageIds.value.has(packageId) ? 'running' : 'degraded'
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

  async function refreshStore(force = false): Promise<void> {
    if (storeRefreshing.value) return
    storeRefreshing.value = true
    try {
      await store.refreshPackageStore(force)
    } finally {
      storeRefreshing.value = false
    }
  }

  async function openInstallPreview(packageId: string, version?: string): Promise<void> {
    previewLoading.value = true
    try {
      const res = await store.previewPackageInstall(packageId, version)
      if (res !== null) activePreview.value = res.preview
    } finally {
      previewLoading.value = false
    }
  }

  function closeInstallPreview(): void {
    activePreview.value = null
    store.clearPendingPackageInstall()
  }

  async function confirmInstallPreview(): Promise<boolean> {
    const preview = activePreview.value
    if (preview === null || !preview.compatible || pendingPackageId.value !== null) return false
    pendingPackageId.value = preview.packageId
    try {
      const isUpgrade = preview.currentVersion !== undefined
      if (isUpgrade) {
        const res = await store.upgradePackage(preview.packageId, preview.targetVersion, preview.dirSha256)
        if (res === null) return false
        store.pushNotice('info', `已升级「${preview.display.name}」至 ${preview.targetVersion}（旧版保留可随时回退）`)
      } else {
        const res = await store.installPackage(preview.packageId, preview.targetVersion, preview.dirSha256)
        if (res === null) return false
        store.pushNotice('info', `已安装「${preview.display.name}」${preview.targetVersion}（请在已安装页按需启动）`)
      }
      closeInstallPreview()
      return true
    } finally {
      pendingPackageId.value = null
    }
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

  async function openWebStore(): Promise<void> {
    const url = store.packageStore?.webStoreUrl
    if (!url) return
    await store.selectSessionView()
    await store.invoke('tab_open', { url, activate: true })
  }

  async function openPackagePage(packageId: PackageId, panel?: DataPanelId): Promise<void> {
    await store.selectPackageView(packageId, panel)
  }

  async function returnToBrowser(): Promise<void> {
    await store.selectSessionView()
  }

  async function openPackagePortal(url: string): Promise<void> {
    await store.selectSessionView()
    await store.invoke('tab_open', { url, activate: true })
  }

  return {
    ui,
    pendingPackageId,
    storeRefreshing,
    activePreview,
    previewLoading,
    installedPackages,
    packageStore,
    catalogPackages,
    storeUpdateCount,
    startedPackageIds,
    startedPackages,
    activePackage,
    mountedPackageIds,
    degradedPackageIds,
    isPackageStarted,
    findInstalled,
    packageRuntimeState,
    togglePackage,
    refreshStore,
    openInstallPreview,
    closeInstallPreview,
    confirmInstallPreview,
    rollbackPackage,
    uninstallPackage,
    openWebStore,
    openPackagePage,
    returnToBrowser,
    openPackagePortal,
  }
}
