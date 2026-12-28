/**
 * 多签名订阅源插件商店服务门面（`decisions/0064`、`security.md` S8、`0033` §2）。
 *
 * 维护多订阅源配置、分源 ETag/缓存、同信任域橱窗解锁、分域 CRL 与按 `packageId` 串行队列；
 * 单源拉取与订阅源管理见 `store-refresh.ts`，合并水合见 `store-state.ts`，安装/预览见 `store-install.ts`。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import {
  DEFAULT_PACKAGE_REGISTRY_URL,
  DEFAULT_PACKAGE_STORE_WEB_URL,
  type InstalledPackageView,
  type PackageFeedAddInput,
  type PackageFeedAddOutput,
  type PackageFeedConfig,
  type PackageFeedListOutput,
  type PackageFeedRemoveInput,
  type PackageFeedRemoveOutput,
  type PackageFeedResetOfficialOutput,
  type PackageFeedRuntimeStatus,
  type PackageFeedUpdateInput,
  type PackageFeedUpdateOutput,
  type PackageInstallPreview,
  type PackageStoreState,
  type StoreCatalog,
} from '@ginko/desktop-contracts'
import { orderFeedsForMerge, type FeedCatalogSnapshot, type ScopedRevokedEntry } from './feed-merge'
import type { FeedSafeStoragePort } from './feed-tokens'
import { loadConfiguredFeeds } from './feeds'
import type { PackageRuntime } from './runtime'
import { packagesRoot } from './start'
import {
  assertValidIdAndOptionalVersion,
  createKeyedSerializer,
  mapStoreError,
  trimTrailingSlash,
  type StoreFetchFn,
  type StoreFetchOptions,
} from './store-helpers'
import {
  installOrUpgradeFromStore,
  previewStoreInstall,
  rollbackInstalledPackage,
  uninstallInstalledPackage,
  type StoreActionEnv,
} from './store-install'
import * as feedOps from './store-refresh'
import * as storeState from './store-state'
import { resolvePackageTrustRoots, type PackageTrustRoots } from './trust-roots'

export type { StoreFetchFn } from './store-helpers'

export type PackageStoreConfig = {
  registryUrl?: string
  webStoreUrl?: string
  isPackaged?: boolean
  trustRoots?: PackageTrustRoots
  fetchImpl?: StoreFetchFn
  safeStorage?: FeedSafeStoragePort
  crossOriginRedirectPolicy?: StoreFetchOptions['crossOriginRedirectPolicy']
  autoCheck?: boolean
  companionHost?: StoreActionEnv['companionHost']
  onCatalogRefreshed?: (catalog: StoreCatalog) => Promise<void>
}

export class PackageStoreService {
  private readonly ctx: Context
  private readonly runtime: PackageRuntime
  private readonly config: PackageStoreConfig
  private readonly defaultRegistryUrl: string
  private readonly webStoreUrl: string
  private readonly officialTrustRoots: PackageTrustRoots
  private readonly fetchImpl: StoreFetchFn
  private readonly serialized = createKeyedSerializer()
  private readonly feedSnapshots = new Map<string, FeedCatalogSnapshot>()
  private readonly feedStatuses = new Map<string, PackageFeedRuntimeStatus>()
  private readonly installedFeedByPackage = new Map<string, string>()

  private scopedRevoked: readonly ScopedRevokedEntry[] = []
  private state: PackageStoreState

  constructor(ctx: Context, runtime: PackageRuntime, config: PackageStoreConfig = {}) {
    this.ctx = ctx
    this.runtime = runtime
    this.config = config
    this.defaultRegistryUrl = trimTrailingSlash(
      config.registryUrl ?? process.env['GINKO_PACKAGE_REGISTRY_URL'] ?? DEFAULT_PACKAGE_REGISTRY_URL,
    )
    this.webStoreUrl = trimTrailingSlash(
      config.webStoreUrl ?? process.env['GINKO_PACKAGE_STORE_WEB_URL'] ?? DEFAULT_PACKAGE_STORE_WEB_URL,
    )
    this.officialTrustRoots = resolvePackageTrustRoots({
      isPackaged: config.isPackaged ?? true,
      ...(config.trustRoots === undefined ? {} : { configTrustRoots: config.trustRoots }),
    })
    this.fetchImpl = config.fetchImpl ?? ((url, init) => fetch(url, init))
    const feeds = this.readFeeds()
    this.state = {
      status: 'idle',
      registryUrl: feedOps.officialPublicUrlFor(feeds, this.defaultRegistryUrl),
      webStoreUrl: this.webStoreUrl,
      feeds,
      feedStatuses: [],
      updateCount: 0,
    }
  }

  getState(): PackageStoreState {
    const feeds = this.readFeeds()
    return {
      ...this.state,
      registryUrl: feedOps.officialPublicUrlFor(feeds, this.defaultRegistryUrl),
      feeds,
      feedStatuses: [...this.feedStatuses.values()],
    }
  }

  listFeeds(): PackageFeedListOutput {
    return { feeds: this.readFeeds(), statuses: [...this.feedStatuses.values()] }
  }

  async addFeed(input: PackageFeedAddInput): Promise<PackageFeedAddOutput> {
    const { feeds, feed } = await feedOps.addStoreFeed(this.feedEnv(), input)
    this.syncFeedsIntoState(feeds)
    return { feed }
  }

  async updateFeed(input: PackageFeedUpdateInput): Promise<PackageFeedUpdateOutput> {
    const { feeds, feed } = await feedOps.updateStoreFeed(this.feedEnv(), input, this.feedSnapshots)
    await this.rebuildMergedStateFromSnapshots(feeds)
    return { feed }
  }

  async removeFeed(input: PackageFeedRemoveInput): Promise<PackageFeedRemoveOutput> {
    const feeds = feedOps.removeStoreFeed(this.feedEnv(), input.feedId, this.feedSnapshots, this.feedStatuses)
    await this.rebuildMergedStateFromSnapshots(feeds)
    return { ok: true }
  }

  async resetOfficialFeed(): Promise<PackageFeedResetOfficialOutput> {
    const { feeds, feed } = feedOps.resetOfficialStoreFeed(this.feedEnv(), this.feedSnapshots)
    this.syncFeedsIntoState(feeds)
    return { feed }
  }

  /** 返回指定已安装包来源订阅源 URL（未记录时回退当前官方公开源 URL）；绝不返回任何访问令牌。 */
  resolvePackageFeedUrl(packageId: string): string {
    const feeds = this.readFeeds()
    const feedId =
      this.installedFeedByPackage.get(packageId) ?? feedOps.readInstalledFeedIdSync(packagesRoot(this.ctx), packageId)
    if (feedId !== undefined) {
      const matched = feeds.find((f) => f.id === feedId)
      if (matched !== undefined) return trimTrailingSlash(matched.url)
    }
    return feedOps.officialPublicUrlFor(feeds, this.defaultRegistryUrl)
  }

  async hydrateCache(): Promise<void> {
    const res = await storeState.hydrateStoreCacheState({
      ctx: this.ctx,
      feeds: this.readFeeds(),
      defaultRegistryUrl: this.defaultRegistryUrl,
      webStoreUrl: this.webStoreUrl,
      feedSnapshots: this.feedSnapshots,
      feedStatuses: this.feedStatuses,
      installedFeedByPackage: this.installedFeedByPackage,
    })
    this.scopedRevoked = res.scopedRevoked
    this.state = res.state ?? { ...this.state, updateCount: res.updateCount }
  }

  refresh(feedId?: string, options: { force?: boolean } = {}): Promise<PackageStoreState> {
    return this.refreshCatalog({ ...options, ...(feedId === undefined ? {} : { feedId }) })
  }

  async refreshCatalog(options: { force?: boolean; feedId?: string } = {}): Promise<PackageStoreState> {
    const feeds = this.readFeeds()
    const orderedFeeds = orderFeedsForMerge(feeds)
    const targetFeeds =
      options.feedId !== undefined
        ? orderedFeeds.filter((f) => f.id === options.feedId)
        : orderedFeeds.filter((f) => f.enabled)
    if (options.feedId !== undefined && targetFeeds.length === 0) {
      throw new GinkoError('NOT_FOUND', `未找到订阅源：${options.feedId}`)
    }
    this.state = {
      ...this.state,
      status: 'loading',
      registryUrl: feedOps.officialPublicUrlFor(feeds, this.defaultRegistryUrl),
      feeds,
      errorMessage: undefined,
    }

    const errors = await feedOps.refreshFeedsBatch(
      {
        ctx: this.ctx,
        fetchImpl: this.fetchImpl,
        officialTrustRoots: this.officialTrustRoots,
        ...(this.config.safeStorage === undefined ? {} : { safeStorage: this.config.safeStorage }),
        ...(this.config.crossOriginRedirectPolicy === undefined
          ? {}
          : { crossOriginRedirectPolicy: this.config.crossOriginRedirectPolicy }),
      },
      targetFeeds,
      this.feedSnapshots,
      this.feedStatuses,
      options.force === true,
      mapStoreError,
    )
    if (errors.length === targetFeeds.length && errors.length > 0) {
      this.state = {
        ...this.state,
        status: 'error',
        registryUrl: feedOps.officialPublicUrlFor(feeds, this.defaultRegistryUrl),
        feeds,
        feedStatuses: [...this.feedStatuses.values()],
        errorMessage: errors[0]!.message,
      }
      throw errors[0]!
    }
    return this.finalizeMergedState(orderedFeeds)
  }

  async previewInstall(packageId: string, version?: string): Promise<PackageInstallPreview> {
    assertValidIdAndOptionalVersion(packageId, version)
    return previewStoreInstall(this.actionEnv(), await this.ensureCatalog(), packageId, version)
  }

  async installOrUpgrade(
    packageId: string,
    version: string | undefined,
    options: { expectedDirSha256?: string; mode: 'install' | 'upgrade'; isCurrentlyStarted: boolean },
  ): Promise<{ installed: InstalledPackageView; upgradedFrom?: string }> {
    assertValidIdAndOptionalVersion(packageId, version)
    return this.serialized(packageId, async () =>
      installOrUpgradeFromStore(this.actionEnv(), await this.ensureCatalog(), packageId, version, options),
    )
  }

  async rollback(
    packageId: string,
    targetVersion: string,
    options: { isCurrentlyStarted: boolean },
  ): Promise<{ installed: InstalledPackageView; previousVersion?: string }> {
    assertValidIdAndOptionalVersion(packageId, targetVersion)
    return this.serialized(packageId, () =>
      rollbackInstalledPackage(this.actionEnv(), packageId, targetVersion, options),
    )
  }

  async uninstall(packageId: string): Promise<{ ok: true }> {
    assertValidIdAndOptionalVersion(packageId, undefined)
    return this.serialized(packageId, async () => {
      const result = await uninstallInstalledPackage(this.actionEnv(), packageId)
      this.installedFeedByPackage.delete(packageId)
      return result
    })
  }

  private async finalizeMergedState(orderedFeeds: readonly PackageFeedConfig[]): Promise<PackageStoreState> {
    const res = await storeState.buildAndPersistMergedStoreState({
      ctx: this.ctx,
      orderedFeeds,
      defaultRegistryUrl: this.defaultRegistryUrl,
      webStoreUrl: this.webStoreUrl,
      feedSnapshots: this.feedSnapshots,
      feedStatuses: this.feedStatuses,
      installedFeedByPackage: this.installedFeedByPackage,
      ...(this.config.onCatalogRefreshed === undefined ? {} : { onCatalogRefreshed: this.config.onCatalogRefreshed }),
    })
    this.scopedRevoked = res.scopedRevoked
    this.state = res.state
    return this.state
  }

  private async rebuildMergedStateFromSnapshots(feeds: readonly PackageFeedConfig[]): Promise<void> {
    if (this.feedSnapshots.size === 0) {
      this.scopedRevoked = []
      this.state = storeState.clearMergedStoreCatalog(this.state, feeds, this.defaultRegistryUrl, this.feedStatuses)
      return
    }
    await this.finalizeMergedState(orderFeedsForMerge(feeds))
  }

  private syncFeedsIntoState(feeds: readonly PackageFeedConfig[]): void {
    this.state = {
      ...this.state,
      registryUrl: feedOps.officialPublicUrlFor(feeds, this.defaultRegistryUrl),
      feeds,
      feedStatuses: [...this.feedStatuses.values()],
    }
  }

  private feedEnv(): feedOps.StoreFeedEnv {
    return {
      ctx: this.ctx,
      defaultRegistryUrl: this.defaultRegistryUrl,
      officialTrustRoots: this.officialTrustRoots,
      ...(this.config.safeStorage === undefined ? {} : { safeStorage: this.config.safeStorage }),
    }
  }

  private readFeeds(): PackageFeedConfig[] {
    return loadConfiguredFeeds(this.ctx, this.defaultRegistryUrl, this.officialTrustRoots)
  }

  private actionEnv(): StoreActionEnv {
    const feeds = this.readFeeds()
    return {
      ctx: this.ctx,
      runtime: this.runtime,
      ...(this.config.companionHost === undefined ? {} : { companionHost: this.config.companionHost }),
      registryUrl: feedOps.officialPublicUrlFor(feeds, this.defaultRegistryUrl),
      trustRoots: this.officialTrustRoots,
      fetchImpl: this.fetchImpl,
      ...(this.config.crossOriginRedirectPolicy === undefined
        ? {}
        : { crossOriginRedirectPolicy: this.config.crossOriginRedirectPolicy }),
      ...(this.scopedRevoked.length === 0 ? {} : { scopedRevoked: this.scopedRevoked }),
      resolveFeedContext: (feedId) => feedOps.resolveStoreFeedContext(this.feedEnv(), feedId),
      refreshUpdateCount: (root) => this.refreshUpdateCount(root),
    }
  }

  private async ensureCatalog(): Promise<StoreCatalog> {
    if (this.state.catalog !== undefined) return this.state.catalog
    const next = await this.refreshCatalog()
    if (next.catalog === undefined) {
      throw new GinkoError('PACKAGE_INVALID', '插件商店目录不可用，请检查网络后重试', {
        packageCode: 'STORE_UNAVAILABLE',
      })
    }
    return next.catalog
  }

  private async refreshUpdateCount(root: string): Promise<InstalledPackageView[]> {
    const installed = await storeState.scanAndTrackInstalledPackages(
      root,
      this.ctx.core.appVersion,
      this.installedFeedByPackage,
      this.state.catalog,
      this.scopedRevoked,
    )
    this.state = { ...this.state, updateCount: installed.filter((pkg) => pkg.hasUpdate).length }
    return installed
  }
}
