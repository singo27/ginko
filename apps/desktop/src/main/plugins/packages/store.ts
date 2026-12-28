/**
 * 官方插件商店服务门面（v0.6.0 合并模块：合并原 `store.ts`、`store-refresh.ts`、`store-state.ts`、`store-preview.ts`、`store-install.ts`、`store-helpers.ts`）。
 *
 * v0.6.0 安全硬化：
 * - 仅支持官方签名源（公开 + 私有分桶，`trustMode: 'official'`），移除第三方 `custom-key`；
 * - 预览（`previewInstall`）醒目披露 `hasCompanion`、`extendsPackage`、`hasNativeRuntimes`；
 * - 安装/升级（`installOrUpgrade`）强校验解包后真实 manifest 与预览目录摘要完全一致（堵死 preview/install 错配漏洞）；
 * - 升级（`mode === 'upgrade'`）严格拒绝版本降级（`compareSemver <= 0`），并在升级与回滚前强制校验无在途伴生任务；
 * - 自动代理下载验签 `nativeRuntimes`；版本切换/回滚/卸载时失效 `ginko-pkg://` UI 根目录缓存。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import {
  compareSemver,
  DEFAULT_PACKAGE_REGISTRY_URL,
  DEFAULT_PACKAGE_STORE_WEB_URL,
  diffPackageManifests,
  isAppVersionCompatible,
  isValidPackageId,
  OFFICIAL_PUBLIC_FEED_ID,
  PACKAGE_SEMVER_PATTERN,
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
  type PlatformPackageManifest,
  type StoreCatalog,
  type StorePackageEntry,
  type StoreVersionEntry,
} from '@ginko/desktop-contracts'
import { invalidatePluginUiRootCache } from '../../../adapters/electron/plugin-protocol'
import type { Context } from '../../bedrock/api'
import {
  applyFeedPatch,
  buildNewFeedConfig,
  CatalogValidationError,
  createDefaultOfficialPublicFeed,
  deleteFeedAuthToken,
  fetchWithTimeout,
  hasFeedAuthToken,
  isPrivateShowcaseEntry,
  loadConfiguredFeeds,
  mergeFeedCatalogs,
  normalizeFeedUrl,
  orderFeedsForMerge,
  parseStoreCatalog,
  readFeedAuthToken,
  saveConfiguredFeeds,
  trimTrailingSlash,
  writeFeedAuthToken,
  type FeedCatalogSnapshot,
  type FeedSafeStoragePort,
  type StoreFetchFn,
  type StoreFetchOptions,
} from './feeds'
import { ensureNativeRuntimesForPackage, removeNativeRuntimesForPackage } from './native-runtime'
import {
  activeRegistryEntryFor,
  activeVersionFor,
  assertPackageNotRevoked,
  lastCatalogSeqForFeed,
  listVersionDirectories,
  mutatePackageRegistry,
  PACKAGE_REGISTRY_FILE,
  PackageRegistryError,
  packagesRoot,
  readPackageRegistry,
  recordPackageHash,
  registryEntryFor,
  removePackageFromRegistry,
  scanInstalledPackages,
  setActivePackageVersion,
  startPackageFromDisk,
  toPackageLoadError,
  toRegistryError,
  type PackageRegistry,
  type PackageRuntime,
} from './registry'
import {
  isRecord,
  loadPackageDirectory,
  PackageArchiveError,
  PackageLoadError,
  PackageSignatureError,
  resolvePackageTrustRoots,
  unpackGpkgSafely,
  verifyCatalogSignature,
  verifyReleaseMetaSignature,
  type LoadedPackage,
  type PackageTrustRoots,
  type SignedReleaseMeta,
} from './verify-archive'

export type { StoreFetchFn } from './feeds'

export const CATALOG_CACHE_FILE = '.catalog-cache.json'
export const MAX_RETAINED_VERSIONS = 2

type CatalogCacheDisk = {
  version: 2
  etag?: string
  checkedAt: string
  catalog: StoreCatalog
  feeds?: Record<string, FeedCatalogSnapshot>
}

export type StoreCompanionPort = {
  getActiveTasksForPackage(packageId: string): Array<{ companionId: string; planId: string; entityRef: string }>
  assertNoActiveTasksForPackage(packageId: string, actionLabel?: string): void
  stopForPackage(packageId: string, options?: { remove?: boolean; checkActiveTasks?: boolean }): Promise<void>
}

export type PackageStoreConfig = {
  registryUrl?: string
  webStoreUrl?: string
  isPackaged?: boolean
  trustRoots?: PackageTrustRoots
  fetchImpl?: StoreFetchFn
  safeStorage?: FeedSafeStoragePort
  crossOriginRedirectPolicy?: StoreFetchOptions['crossOriginRedirectPolicy']
  autoCheck?: boolean
  companionHost?: StoreCompanionPort
  onCatalogRefreshed?: (catalog: StoreCatalog) => Promise<void>
}

export function startSilentCatalogCheckTimer(
  initialDelayMs: number,
  intervalMs: number,
  runCheck: () => void,
): () => void {
  let interval: NodeJS.Timeout | undefined
  const initialTimer = setTimeout(() => {
    runCheck()
    interval = setInterval(runCheck, intervalMs)
    interval.unref?.()
  }, initialDelayMs)
  initialTimer.unref?.()
  return () => {
    clearTimeout(initialTimer)
    if (interval !== undefined) clearInterval(interval)
  }
}

export function mapStoreError(error: unknown): GinkoError {
  if (error instanceof GinkoError) return error
  if (error instanceof PackageSignatureError) {
    return new GinkoError('PACKAGE_INVALID', error.message, { packageCode: error.code })
  }
  if (error instanceof PackageArchiveError) {
    const code =
      error.code === 'ARCHIVE_HASH_MISMATCH' || error.code === 'DIR_HASH_MISMATCH'
        ? 'PACKAGE_HASH_MISMATCH'
        : 'PACKAGE_INVALID'
    return new GinkoError(code, error.message, { packageCode: error.code })
  }
  if (error instanceof CatalogValidationError) {
    return new GinkoError('PACKAGE_INVALID', error.message, { packageCode: 'INVALID_CATALOG' })
  }
  if (error instanceof PackageLoadError) return toPackageLoadError(error)
  if (error instanceof PackageRegistryError) return toRegistryError(error)
  return new GinkoError('PACKAGE_INVALID', error instanceof Error ? error.message : String(error), {
    packageCode: 'STORE_ERROR',
  })
}

function createKeyedSerializer(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
  const locks = new Map<string, Promise<unknown>>()
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    locks.set(key, settled)
    void settled.finally(() => {
      if (locks.get(key) === settled) locks.delete(key)
    })
    return run
  }
}

function assertValidIdAndOptionalVersion(packageId: string, version: string | undefined): void {
  if (!isValidPackageId(packageId)) throw new GinkoError('INVALID_INPUT', `非法平台包 id：${packageId}`)
  if (version !== undefined && !PACKAGE_SEMVER_PATTERN.test(version)) {
    throw new GinkoError('INVALID_INPUT', `非法版本号：${version}`)
  }
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left)
  const b = new Set(right)
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

/** 校验解包后真实 manifest 与商店目录预览摘要完全一致（堵死 preview/install 错配）。 */
function assertUnpackedMatchesCatalogTarget(
  loaded: LoadedPackage,
  entry: StorePackageEntry,
  target: StoreVersionEntry,
): void {
  if (loaded.manifest.id !== entry.id || loaded.manifest.version !== target.version) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `解包清单身份（${loaded.manifest.id}@${loaded.manifest.version}）与预览版本（${entry.id}@${target.version}）不一致`,
      { packageCode: 'PREVIEW_MANIFEST_MISMATCH' },
    )
  }
  const expectedKind = entry.kind === 'domain' ? 'platform' : entry.kind
  if (loaded.manifest.kind !== expectedKind) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `解包清单类型（kind=${loaded.manifest.kind}）与预览类型（${entry.kind}）不一致`,
      { packageCode: 'PREVIEW_MANIFEST_MISMATCH' },
    )
  }
  if ((loaded.manifest.compatibility?.minAppVersion ?? undefined) !== (target.minAppVersion ?? undefined)) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `解包清单兼容性要求（minAppVersion=${loaded.manifest.compatibility?.minAppVersion ?? 'none'}）与预览不一致`,
      { packageCode: 'PREVIEW_MANIFEST_MISMATCH' },
    )
  }
  if (!sameStringSet(loaded.manifest.origins, target.summary.origins)) {
    throw new GinkoError('PACKAGE_INVALID', `解包清单 origins 与预览权限摘要不一致（${entry.id}@${target.version}）`, {
      packageCode: 'PREVIEW_MANIFEST_MISMATCH',
    })
  }
  if (!sameStringSet(loaded.manifest.download?.allowedHosts ?? [], target.summary.downloadHosts)) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `解包清单 download.allowedHosts 与预览权限摘要不一致（${entry.id}@${target.version}）`,
      { packageCode: 'PREVIEW_MANIFEST_MISMATCH' },
    )
  }
  if (loaded.hasCompanion !== target.summary.hasCompanion) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `解包内容伴生进程声明（hasCompanion=${String(loaded.hasCompanion)}）与预览不一致`,
      { packageCode: 'PREVIEW_MANIFEST_MISMATCH' },
    )
  }
  if (loaded.manifest.extendsPackage !== target.summary.extendsPackage) {
    throw new GinkoError('PACKAGE_INVALID', `解包清单 extendsPackage 与预览不一致`, {
      packageCode: 'PREVIEW_MANIFEST_MISMATCH',
    })
  }
  const actualNative = (loaded.manifest.nativeRuntimes?.length ?? 0) > 0
  if (actualNative !== (target.summary.hasNativeRuntimes === true)) {
    throw new GinkoError('PACKAGE_INVALID', `解包清单 nativeRuntimes 声明与预览不一致`, {
      packageCode: 'PREVIEW_MANIFEST_MISMATCH',
    })
  }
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

  private state: PackageStoreState

  constructor(ctx: Context, runtime: PackageRuntime, config: PackageStoreConfig = {}) {
    this.ctx = ctx
    this.runtime = runtime
    this.config = config
    const isPackaged = this.isPackagedMode()
    const rawRegistryUrl =
      config.registryUrl ?? (!isPackaged ? process.env['GINKO_PACKAGE_REGISTRY_URL']?.trim() : undefined)
    const rawWebStoreUrl =
      config.webStoreUrl ?? (!isPackaged ? process.env['GINKO_PACKAGE_STORE_WEB_URL']?.trim() : undefined)
    this.defaultRegistryUrl = normalizeFeedUrl(
      rawRegistryUrl !== undefined && rawRegistryUrl !== '' ? rawRegistryUrl : DEFAULT_PACKAGE_REGISTRY_URL,
    )
    this.webStoreUrl = normalizeFeedUrl(
      rawWebStoreUrl !== undefined && rawWebStoreUrl !== '' ? rawWebStoreUrl : DEFAULT_PACKAGE_STORE_WEB_URL,
    )
    this.officialTrustRoots = resolvePackageTrustRoots({
      isPackaged,
      ...(config.trustRoots === undefined ? {} : { configTrustRoots: config.trustRoots }),
    })
    this.fetchImpl = config.fetchImpl ?? ((url, init) => fetch(url, init))
    const feeds = this.readFeeds()
    this.state = {
      status: 'idle',
      registryUrl: this.officialPublicUrlFor(feeds),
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
      registryUrl: this.officialPublicUrlFor(feeds),
      feeds,
      feedStatuses: [...this.feedStatuses.values()],
    }
  }

  listFeeds(): PackageFeedListOutput {
    return { feeds: this.readFeeds(), statuses: [...this.feedStatuses.values()] }
  }

  async addFeed(input: PackageFeedAddInput): Promise<PackageFeedAddOutput> {
    const existing = this.readFeeds()
    const created = buildNewFeedConfig(input, existing)
    if (input.authToken !== undefined && input.authToken.trim() !== '') {
      await writeFeedAuthToken(this.ctx, created.id, input.authToken, this.config.safeStorage)
    }
    saveConfiguredFeeds(this.ctx, [...existing, created])
    const feeds = this.readFeeds()
    const feed = feeds.find((f) => f.id === created.id) ?? {
      ...created,
      hasAuthToken: hasFeedAuthToken(this.ctx, created.id),
    }
    this.syncFeedsIntoState(feeds)
    return { feed }
  }

  async updateFeed(input: PackageFeedUpdateInput): Promise<PackageFeedUpdateOutput> {
    const existing = this.readFeeds()
    const index = existing.findIndex((f) => f.id === input.feedId)
    if (index === -1) throw new GinkoError('NOT_FOUND', `未找到订阅源：${input.feedId}`)
    const target = existing[index]!
    const updated = applyFeedPatch(target, input.patch)

    if (input.patch.authToken === null) {
      deleteFeedAuthToken(this.ctx, updated.id)
    } else if (typeof input.patch.authToken === 'string') {
      await writeFeedAuthToken(this.ctx, updated.id, input.patch.authToken, this.config.safeStorage)
    }

    saveConfiguredFeeds(
      this.ctx,
      existing.map((f, i) => (i === index ? updated : f)),
    )
    if (updated.url !== target.url) {
      if (updated.builtin !== true) this.feedSnapshots.delete(updated.id)
      else {
        const prevSnap = this.feedSnapshots.get(updated.id)
        if (prevSnap !== undefined) this.feedSnapshots.set(updated.id, { ...prevSnap, etag: undefined })
      }
    }
    const feeds = this.readFeeds()
    const feed = feeds.find((f) => f.id === updated.id) ?? {
      ...updated,
      hasAuthToken: hasFeedAuthToken(this.ctx, updated.id),
    }
    await this.rebuildMergedStateFromSnapshots(feeds)
    return { feed }
  }

  async removeFeed(input: PackageFeedRemoveInput): Promise<PackageFeedRemoveOutput> {
    if (input.feedId === OFFICIAL_PUBLIC_FEED_ID) {
      throw new GinkoError('INVALID_INPUT', '内置官方公开源不可删除')
    }
    const existing = this.readFeeds()
    if (!existing.some((f) => f.id === input.feedId)) {
      throw new GinkoError('NOT_FOUND', `未找到订阅源：${input.feedId}`)
    }
    deleteFeedAuthToken(this.ctx, input.feedId)
    saveConfiguredFeeds(
      this.ctx,
      existing.filter((f) => f.id !== input.feedId),
    )
    this.feedSnapshots.delete(input.feedId)
    this.feedStatuses.delete(input.feedId)
    await this.rebuildMergedStateFromSnapshots(this.readFeeds())
    return { ok: true }
  }

  async resetOfficialFeed(): Promise<PackageFeedResetOfficialOutput> {
    const existing = this.readFeeds()
    const resetOfficial = createDefaultOfficialPublicFeed(this.defaultRegistryUrl)
    deleteFeedAuthToken(this.ctx, OFFICIAL_PUBLIC_FEED_ID)
    saveConfiguredFeeds(this.ctx, [resetOfficial, ...existing.filter((f) => f.id !== OFFICIAL_PUBLIC_FEED_ID)])
    const prevSnap = this.feedSnapshots.get(OFFICIAL_PUBLIC_FEED_ID)
    if (prevSnap !== undefined) this.feedSnapshots.set(OFFICIAL_PUBLIC_FEED_ID, { ...prevSnap, etag: undefined })
    const feeds = this.readFeeds()
    const feed = feeds.find((f) => f.id === OFFICIAL_PUBLIC_FEED_ID) ?? { ...resetOfficial, hasAuthToken: false }
    this.syncFeedsIntoState(feeds)
    return { feed }
  }

  resolvePackageFeedUrl(packageId: string): string {
    const feeds = this.readFeeds()
    const feedId = this.installedFeedByPackage.get(packageId) ?? this.readInstalledFeedIdSync(packageId)
    if (feedId !== undefined) {
      const matched = feeds.find((f) => f.id === feedId)
      if (matched !== undefined) return trimTrailingSlash(matched.url)
    }
    return this.officialPublicUrlFor(feeds)
  }

  async hydrateCache(): Promise<void> {
    const root = packagesRoot(this.ctx)
    const feeds = this.readFeeds()
    const cached = await this.readCatalogCache(root)
    if (cached === undefined) {
      const installed = await this.scanAndTrackInstalled(root)
      this.state = { ...this.state, updateCount: installed.filter((p) => p.hasUpdate).length }
      return
    }
    const registry = await readPackageRegistry(root).catch(() => undefined)
    this.feedSnapshots.clear()
    for (const [feedId, snap] of Object.entries(cached.feeds ?? {})) {
      this.feedSnapshots.set(feedId, snap)
      this.feedStatuses.set(feedId, {
        feedId,
        status: 'ready',
        lastCheckedAt: snap.checkedAt,
        catalogSeq: snap.catalog.seq,
      })
    }
    const installed = await this.scanAndTrackInstalled(root, cached.catalog)
    this.state = {
      status: 'ready',
      registryUrl: this.officialPublicUrlFor(feeds),
      webStoreUrl: this.webStoreUrl,
      lastCheckedAt: cached.checkedAt,
      catalogSeq: cached.catalog.seq,
      ...(registry === undefined ? {} : { catalogSeqByFeed: registry.lastCatalogSeqByFeed }),
      feeds,
      feedStatuses: [...this.feedStatuses.values()],
      updateCount: installed.filter((pkg) => pkg.hasUpdate).length,
      catalog: cached.catalog,
    }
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
      registryUrl: this.officialPublicUrlFor(feeds),
      feeds,
      errorMessage: undefined,
    }

    const errors: GinkoError[] = []
    for (const feed of targetFeeds) {
      try {
        const res = await this.fetchAndVerifySingleFeed(feed, this.feedSnapshots.get(feed.id), options.force === true)
        this.feedSnapshots.set(feed.id, res.snapshot)
        this.feedStatuses.set(feed.id, res.status)
      } catch (error) {
        const mapped = mapStoreError(error)
        this.feedStatuses.set(feed.id, { feedId: feed.id, status: 'error', errorMessage: mapped.message })
        errors.push(mapped)
      }
    }
    if (errors.length === targetFeeds.length && errors.length > 0) {
      this.state = {
        ...this.state,
        status: 'error',
        registryUrl: this.officialPublicUrlFor(feeds),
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
    const catalog = await this.ensureCatalog()
    this.assertNotLockedShowcase(catalog, packageId)
    const { entry, target } = this.resolveStoreTarget(catalog, packageId, version)
    const feedCtx = await this.resolveFeedContext(entry.feedId)
    assertPackageNotRevoked(catalog, entry.id, target.version)
    if (entry.display.comingSoon === true) {
      throw new GinkoError('PACKAGE_INVALID', `平台包「${entry.display.name}」暂未开放安装，敬请期待`, {
        packageCode: 'PACKAGE_COMING_SOON',
      })
    }

    const root = packagesRoot(this.ctx)
    const registry = await readPackageRegistry(root)
    this.assertFeedOwnershipCompatible(registry, entry.id, feedCtx.feedId)

    const meta = await this.fetchVerifiedMeta(feedCtx, target)
    this.assertMetaMatchesTarget(meta, entry.id, target)

    const cached = await this.readCatalogCache(root)
    assertPackageNotRevoked(cached?.catalog, entry.id, target.version)

    const currentVersion = activeVersionFor(registry, entry.id)
    let prevLoaded: LoadedPackage | undefined
    if (currentVersion !== undefined) {
      const currentDir = join(root, `${entry.id}@${currentVersion}`)
      if (existsSync(currentDir)) {
        try {
          prevLoaded = await loadPackageDirectory(currentDir)
        } catch {
          prevLoaded = undefined
        }
      }
    }

    const syntheticNext: PlatformPackageManifest = {
      id: entry.id,
      version: target.version,
      sdk: 1,
      kind: entry.kind === 'extension' ? 'extension' : 'platform',
      origins: target.summary.origins,
      download: { allowedHosts: target.summary.downloadHosts },
      ...(target.summary.extendsPackage === undefined ? {} : { extendsPackage: target.summary.extendsPackage }),
    }
    const diff = diffPackageManifests(prevLoaded?.manifest, syntheticNext, {
      nextWriteActions: target.summary.writeActions,
      prevHasCompanion: prevLoaded?.hasCompanion === true,
      nextHasCompanion: target.summary.hasCompanion,
      prevHasNativeRuntimes: (prevLoaded?.manifest.nativeRuntimes?.length ?? 0) > 0,
      nextHasNativeRuntimes: target.summary.hasNativeRuntimes === true,
    })

    const appVersion = this.ctx.core.appVersion
    return {
      packageId: entry.id,
      kind: entry.kind,
      ...(currentVersion === undefined ? {} : { currentVersion }),
      targetVersion: target.version,
      feedId: feedCtx.feedId,
      trustMode: 'official',
      ...(entry.author === undefined ? {} : { author: entry.author }),
      ...(entry.access === undefined ? {} : { access: entry.access }),
      display: entry.display,
      changelog: target.changelog,
      publishedAt: target.publishedAt,
      sizeBytes: target.sizeBytes,
      compatible: isAppVersionCompatible(appVersion, target.minAppVersion),
      ...(target.minAppVersion === undefined ? {} : { minAppVersion: target.minAppVersion }),
      appVersion,
      archiveSha256: target.archiveSha256,
      dirSha256: target.dirSha256,
      hasCompanion: target.summary.hasCompanion,
      ...(target.summary.extendsPackage === undefined ? {} : { extendsPackage: target.summary.extendsPackage }),
      ...(target.summary.hasNativeRuntimes === true ? { hasNativeRuntimes: true } : {}),
      diff,
    }
  }

  async installOrUpgrade(
    packageId: string,
    version: string | undefined,
    options: { expectedDirSha256?: string; mode: 'install' | 'upgrade'; isCurrentlyStarted: boolean },
  ): Promise<{ installed: InstalledPackageView; upgradedFrom?: string }> {
    assertValidIdAndOptionalVersion(packageId, version)
    return this.serialized(packageId, async () => {
      const catalog = await this.ensureCatalog()
      this.assertNotLockedShowcase(catalog, packageId)
      const { entry, target } = this.resolveStoreTarget(catalog, packageId, version)
      const feedCtx = await this.resolveFeedContext(entry.feedId)
      assertPackageNotRevoked(catalog, entry.id, target.version)
      if (entry.display.comingSoon === true) {
        throw new GinkoError('PACKAGE_INVALID', `平台包「${entry.display.name}」暂未开放安装，敬请期待`, {
          packageCode: 'PACKAGE_COMING_SOON',
        })
      }
      const appVersion = this.ctx.core.appVersion
      if (!isAppVersionCompatible(appVersion, target.minAppVersion)) {
        throw new GinkoError(
          'PACKAGE_INVALID',
          `平台包 ${entry.id}@${target.version} 需要 Ginko >= ${target.minAppVersion ?? ''}（当前 ${appVersion}）`,
          { packageCode: 'APP_VERSION_INCOMPATIBLE' },
        )
      }

      const root = packagesRoot(this.ctx)
      await mkdir(root, { recursive: true })
      const registryBefore = await readPackageRegistry(root)
      this.assertFeedOwnershipCompatible(registryBefore, entry.id, feedCtx.feedId)

      const previousVersion = activeVersionFor(registryBefore, entry.id)
      // 安全防降级与活跃任务门禁：已装高版本时无论 install 还是 upgrade 均严禁降级；upgrade 模式亦禁覆写同版本
      if (previousVersion !== undefined) {
        const cmp = compareSemver(target.version, previousVersion)
        if (cmp < 0 || (options.mode === 'upgrade' && cmp === 0)) {
          throw new GinkoError(
            'PACKAGE_INVALID',
            `拒绝升级降级或覆盖同版本：当前 ${previousVersion}，目标 ${target.version}（回退请使用 pkg_rollback）`,
            {
              packageCode: 'UPGRADE_DOWNGRADE_BLOCKED',
              currentVersion: previousVersion,
              targetVersion: target.version,
            },
          )
        }
        if (cmp !== 0 || options.mode === 'upgrade') {
          const actionLabel = options.mode === 'upgrade' ? '升级' : '安装'
          this.config.companionHost?.assertNoActiveTasksForPackage(entry.id, actionLabel)
          const extendsHost =
            this.runtime.getRunning(entry.id)?.manifest.extendsPackage ?? target.summary.extendsPackage
          if (extendsHost !== undefined && this.runtime.getRunning(extendsHost) !== undefined) {
            this.config.companionHost?.assertNoActiveTasksForPackage(extendsHost, `${actionLabel}扩展包`)
          }
        }
      }

      const meta = await this.fetchVerifiedMeta(feedCtx, target)
      this.assertMetaMatchesTarget(meta, entry.id, target)
      if (options.expectedDirSha256 !== undefined && meta.dirSha256 !== options.expectedDirSha256) {
        throw new GinkoError('PACKAGE_HASH_MISMATCH', '目标版本哈希与预览确认时不一致，已中止安装', {
          packageCode: 'DIR_HASH_MISMATCH',
        })
      }

      const packageKey = `${entry.id}@${target.version}`
      const finalDir = join(root, packageKey)
      let loadedInstalled: LoadedPackage

      if (existsSync(finalDir)) {
        loadedInstalled = await loadPackageDirectory(finalDir, meta.dirSha256).catch((err: unknown) => {
          throw mapStoreError(err)
        })
        assertUnpackedMatchesCatalogTarget(loadedInstalled, entry, target)
        if (
          loadedInstalled.manifest.nativeRuntimes !== undefined &&
          loadedInstalled.manifest.nativeRuntimes.length > 0
        ) {
          await ensureNativeRuntimesForPackage({
            userDataDir: this.ctx.core.paths.userDataDir,
            loaded: loadedInstalled,
            registryUrl: feedCtx.registryUrl,
            fetchImpl: this.fetchImpl,
            fetchOptions: this.buildFetchOptions(feedCtx),
          })
        }
      } else {
        const artifactResp = await fetchWithTimeout(
          this.fetchImpl,
          `${feedCtx.registryUrl}/${target.artifactUrl}`,
          { Accept: 'application/octet-stream' },
          this.buildFetchOptions(feedCtx),
        )
        if (!artifactResp.ok) {
          throw new GinkoError('PACKAGE_INVALID', `下载平台包失败（HTTP ${artifactResp.status}）`, {
            packageCode: 'STORE_FETCH_FAILED',
          })
        }
        const archive = Buffer.from(await artifactResp.arrayBuffer())
        const tempDir = join(root, `.install-tmp-${packageKey}-${randomBytes(4).toString('hex')}`)
        const stagedPkgDir = join(tempDir, packageKey)
        try {
          await unpackGpkgSafely(archive, stagedPkgDir, {
            archiveSha256: meta.archiveSha256,
            dirSha256: meta.dirSha256,
          })
          const loadedStaged = await loadPackageDirectory(stagedPkgDir, meta.dirSha256)
          assertUnpackedMatchesCatalogTarget(loadedStaged, entry, target)
          // 先完成旁路原生运行时下载与验签，再原子 rename 包目录，避免失败残留半成品目录
          if (loadedStaged.manifest.nativeRuntimes !== undefined && loadedStaged.manifest.nativeRuntimes.length > 0) {
            await ensureNativeRuntimesForPackage({
              userDataDir: this.ctx.core.paths.userDataDir,
              loaded: loadedStaged,
              registryUrl: feedCtx.registryUrl,
              fetchImpl: this.fetchImpl,
              fetchOptions: this.buildFetchOptions(feedCtx),
            })
          }
          await rename(stagedPkgDir, finalDir)
          loadedInstalled = { ...loadedStaged, dir: finalDir }
        } catch (error) {
          throw mapStoreError(error)
        } finally {
          await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
        }
      }

      const nowIso = new Date(this.ctx.core.clock.now()).toISOString()
      const registryAfter = await recordPackageHash(root, registryBefore, packageKey, meta.dirSha256, nowIso, {
        source: 'official-store',
        keyId: meta.keyId,
        installedAt: nowIso,
        feedId: feedCtx.feedId,
        trustMode: 'official',
        setActive: true,
      })

      invalidatePluginUiRootCache(entry.id, this.ctx.core.paths.userDataDir)

      if (options.isCurrentlyStarted && previousVersion !== target.version) {
        try {
          await startPackageFromDisk(this.ctx, this.runtime, entry.id, target.version)
        } catch (error) {
          if (previousVersion !== undefined) {
            await setActivePackageVersion(root, registryAfter, entry.id, previousVersion).catch(() => undefined)
            invalidatePluginUiRootCache(entry.id, this.ctx.core.paths.userDataDir)
          }
          throw error
        }
      }

      await this.pruneOldVersions(root, registryAfter, entry.id, [
        target.version,
        ...(previousVersion === undefined ? [] : [previousVersion]),
      ])

      const installedList = await this.refreshUpdateCount(root)
      const installed = installedList.find((item) => item.id === entry.id)
      if (installed === undefined) {
        throw new GinkoError('PACKAGE_INVALID', `安装后未能加载平台包：${packageKey}`)
      }
      return {
        installed,
        ...(previousVersion === undefined ? {} : { upgradedFrom: previousVersion }),
      }
    })
  }

  async rollback(
    packageId: string,
    targetVersion: string,
    options: { isCurrentlyStarted: boolean },
  ): Promise<{ installed: InstalledPackageView; previousVersion?: string }> {
    assertValidIdAndOptionalVersion(packageId, targetVersion)
    return this.serialized(packageId, async () => {
      this.config.companionHost?.assertNoActiveTasksForPackage(packageId, '回滚')

      const root = packagesRoot(this.ctx)
      const cached = await this.readCatalogCache(root)
      assertPackageNotRevoked(cached?.catalog, packageId, targetVersion)

      const registry = await readPackageRegistry(root)
      const previousVersion = activeVersionFor(registry, packageId)
      const packageKey = `${packageId}@${targetVersion}`
      const targetDir = join(root, packageKey)
      if (!existsSync(targetDir)) throw new GinkoError('NOT_FOUND', `本机未保留历史版本：${packageKey}`)

      const regEntry = registryEntryFor(registry, packageKey)
      const isPackaged = this.isPackagedMode()
      if (isPackaged && (regEntry === undefined || regEntry.source !== 'official-store')) {
        throw new GinkoError('PACKAGE_INVALID', `生产打包态禁止回滚至未经官方商店验签的版本：${packageKey}`, {
          packageCode: 'UNSIGNED_LOCAL_BLOCKED',
          packageId,
          version: targetVersion,
        })
      }
      const loadedTarget = await loadPackageDirectory(targetDir, regEntry?.hash).catch((err: unknown) => {
        throw mapStoreError(err)
      })
      const extendsHost =
        this.runtime.getRunning(packageId)?.manifest.extendsPackage ?? loadedTarget.manifest.extendsPackage
      if (extendsHost !== undefined && this.runtime.getRunning(extendsHost) !== undefined) {
        this.config.companionHost?.assertNoActiveTasksForPackage(extendsHost, '回滚扩展包')
      }

      if (options.isCurrentlyStarted) {
        await startPackageFromDisk(this.ctx, this.runtime, packageId, targetVersion)
      }
      const latestRegistry = await readPackageRegistry(root)
      await setActivePackageVersion(root, latestRegistry, packageId, targetVersion)
      invalidatePluginUiRootCache(packageId, this.ctx.core.paths.userDataDir)

      const installedList = await this.refreshUpdateCount(root)
      const installed = installedList.find((item) => item.id === packageId)
      if (installed === undefined) {
        throw new GinkoError('PACKAGE_INVALID', `回滚后未能读取平台包：${packageKey}`)
      }
      return {
        installed,
        ...(previousVersion === undefined ? {} : { previousVersion }),
      }
    })
  }

  async uninstall(packageId: string): Promise<{ ok: true }> {
    assertValidIdAndOptionalVersion(packageId, undefined)
    return this.serialized(packageId, async () => {
      const root = packagesRoot(this.ctx)
      const dirs = await listVersionDirectories(root, packageId)
      const registry = await readPackageRegistry(root)
      if (dirs.length === 0 && activeVersionFor(registry, packageId) === undefined) {
        throw new GinkoError('NOT_FOUND', `未安装平台包：${packageId}`)
      }
      this.config.companionHost?.assertNoActiveTasksForPackage(packageId, '卸载')
      const runningExtHost = this.runtime.getRunning(packageId)?.manifest.extendsPackage
      if (runningExtHost !== undefined && this.runtime.getRunning(runningExtHost) !== undefined) {
        this.config.companionHost?.assertNoActiveTasksForPackage(runningExtHost, '卸载扩展包')
      }

      await this.config.companionHost?.stopForPackage(packageId, { remove: true })
      await this.runtime.stop(packageId)
      const removedKeys: string[] = []
      for (const entry of dirs) {
        await rm(join(root, entry.name), { recursive: true, force: true })
        removedKeys.push(entry.name)
      }
      await removeNativeRuntimesForPackage(this.ctx.core.paths.userDataDir, packageId)
      await removePackageFromRegistry(root, registry, packageId, removedKeys)
      invalidatePluginUiRootCache(packageId, this.ctx.core.paths.userDataDir)
      this.installedFeedByPackage.delete(packageId)
      await this.refreshUpdateCount(root)
      return { ok: true }
    })
  }

  // ── 私有辅助 ────────────────────────────────────────────────────────────

  private readFeeds(): PackageFeedConfig[] {
    return loadConfiguredFeeds(this.ctx, this.defaultRegistryUrl)
  }

  private officialPublicUrlFor(feeds: readonly PackageFeedConfig[]): string {
    return trimTrailingSlash(feeds.find((f) => f.id === OFFICIAL_PUBLIC_FEED_ID)?.url ?? this.defaultRegistryUrl)
  }

  private readInstalledFeedIdSync(packageId: string): string | undefined {
    try {
      const raw = JSON.parse(readFileSync(join(packagesRoot(this.ctx), PACKAGE_REGISTRY_FILE), 'utf8')) as {
        activeVersions?: Record<string, string>
        packages?: Record<string, { feedId?: string }>
      }
      const activeVer = raw.activeVersions?.[packageId]
      const feedId = activeVer !== undefined ? raw.packages?.[`${packageId}@${activeVer}`]?.feedId : undefined
      return typeof feedId === 'string' && feedId.trim() !== '' ? feedId : undefined
    } catch {
      return undefined
    }
  }

  private async resolveFeedContext(feedId?: string): Promise<{
    feedId: string
    registryUrl: string
    authToken?: string
  }> {
    const targetId = feedId ?? OFFICIAL_PUBLIC_FEED_ID
    const feeds = this.readFeeds()
    const feed = feeds.find((f) => f.id === targetId)
    if (feed === undefined) throw new GinkoError('NOT_FOUND', `包来源订阅源未配置：${targetId}`)
    const authToken = hasFeedAuthToken(this.ctx, feed.id)
      ? await readFeedAuthToken(this.ctx, feed.id, this.config.safeStorage)
      : undefined
    return {
      feedId: feed.id,
      registryUrl: trimTrailingSlash(feed.url),
      ...(authToken === undefined ? {} : { authToken }),
    }
  }

  private buildFetchOptions(feedCtx: { authToken?: string }): StoreFetchOptions {
    return {
      ...(feedCtx.authToken === undefined ? {} : { authToken: feedCtx.authToken }),
      ...(this.config.crossOriginRedirectPolicy === undefined
        ? {}
        : { crossOriginRedirectPolicy: this.config.crossOriginRedirectPolicy }),
    }
  }

  private async fetchVerifiedMeta(
    feedCtx: { registryUrl: string; authToken?: string },
    target: StoreVersionEntry,
  ): Promise<SignedReleaseMeta> {
    const resp = await fetchWithTimeout(
      this.fetchImpl,
      `${feedCtx.registryUrl}/${target.metaUrl}`,
      { Accept: 'application/json' },
      this.buildFetchOptions(feedCtx),
    )
    if (!resp.ok) {
      throw new GinkoError('PACKAGE_INVALID', `无法拉取版本签名元信息（HTTP ${resp.status}）`, {
        packageCode: 'SIGNATURE_MISSING',
      })
    }
    try {
      return verifyReleaseMetaSignature(JSON.parse(await resp.text()) as unknown, this.officialTrustRoots)
    } catch (error) {
      throw mapStoreError(error)
    }
  }

  private assertMetaMatchesTarget(meta: SignedReleaseMeta, packageId: string, target: StoreVersionEntry): void {
    if (
      meta.id !== packageId ||
      meta.version !== target.version ||
      meta.archiveSha256 !== target.archiveSha256 ||
      meta.dirSha256 !== target.dirSha256
    ) {
      throw new GinkoError('PACKAGE_HASH_MISMATCH', `版本元信息与商店目录不一致：${packageId}@${target.version}`, {
        packageCode: 'META_MISMATCH',
      })
    }
  }

  private assertNotLockedShowcase(catalog: StoreCatalog, packageId: string): void {
    const entry = catalog.packages.find((item) => item.id === packageId)
    if (entry !== undefined && isPrivateShowcaseEntry(entry)) {
      throw new GinkoError(
        'PACKAGE_INVALID',
        `平台包「${entry.display.name}」为私有橱窗展示包，请先配置对应的官方私有订阅源并刷新后再安装`,
        { packageCode: 'PRIVATE_SHOWCASE_LOCKED', packageId: entry.id },
      )
    }
  }

  private assertFeedOwnershipCompatible(registry: PackageRegistry, packageId: string, targetFeedId: string): void {
    const existing = activeRegistryEntryFor(registry, packageId)
    if (existing === undefined) return
    const installedFeedId =
      existing.feedId ?? (existing.source === 'official-store' ? OFFICIAL_PUBLIC_FEED_ID : undefined)
    if (installedFeedId !== undefined && installedFeedId !== targetFeedId) {
      throw new GinkoError(
        'PACKAGE_INVALID',
        `平台包 ${packageId} 已由订阅源「${installedFeedId}」安装，禁止由其它订阅源「${targetFeedId}」跨源覆盖（如需切换源，请先卸载）`,
        { packageCode: 'CROSS_FEED_OVERWRITE_BLOCKED', packageId, installedFeedId, targetFeedId },
      )
    }
  }

  private resolveStoreTarget(
    catalog: StoreCatalog,
    packageId: string,
    version: string | undefined,
  ): { entry: StorePackageEntry; target: StoreVersionEntry } {
    const entry = catalog.packages.find((item) => item.id === packageId)
    if (entry === undefined) throw new GinkoError('NOT_FOUND', `插件商店未找到平台包：${packageId}`)
    if (version !== undefined) {
      const exact = entry.versions.find((item) => item.version === version)
      if (exact === undefined) throw new GinkoError('NOT_FOUND', `插件商店未找到版本：${packageId}@${version}`)
      return { entry, target: exact }
    }
    const sorted = [...entry.versions].sort((a, b) => compareSemver(b.version, a.version))
    const compatible = sorted.find((item) => isAppVersionCompatible(this.ctx.core.appVersion, item.minAppVersion))
    const chosen = compatible ?? sorted[0]
    if (chosen === undefined) throw new GinkoError('NOT_FOUND', `插件商店暂无可用版本：${packageId}`)
    return { entry, target: chosen }
  }

  private async fetchAndVerifySingleFeed(
    feed: PackageFeedConfig,
    prevSnap: FeedCatalogSnapshot | undefined,
    force: boolean,
  ): Promise<{ snapshot: FeedCatalogSnapshot; status: PackageFeedRuntimeStatus }> {
    const authToken = hasFeedAuthToken(this.ctx, feed.id)
      ? await readFeedAuthToken(this.ctx, feed.id, this.config.safeStorage)
      : undefined
    const fetchOpts = this.buildFetchOptions(authToken === undefined ? {} : { authToken })
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (!force && prevSnap?.etag !== undefined) headers['If-None-Match'] = prevSnap.etag

    const baseUrl = trimTrailingSlash(feed.url)
    const catalogResp = await fetchWithTimeout(this.fetchImpl, `${baseUrl}/catalog.json`, headers, fetchOpts)
    const nowIso = new Date(this.ctx.core.clock.now()).toISOString()

    if (catalogResp.status === 304 && prevSnap !== undefined) {
      return {
        snapshot: { ...prevSnap, checkedAt: nowIso },
        status: { feedId: feed.id, status: 'ready', lastCheckedAt: nowIso, catalogSeq: prevSnap.catalog.seq },
      }
    }
    if (!catalogResp.ok) {
      throw new GinkoError('PACKAGE_INVALID', `无法拉取订阅源「${feed.name}」插件目录（HTTP ${catalogResp.status}）`, {
        packageCode: 'STORE_FETCH_FAILED',
        feedId: feed.id,
      })
    }

    const catalogBytes = Buffer.from(await catalogResp.arrayBuffer())
    const sigResp = await fetchWithTimeout(
      this.fetchImpl,
      `${baseUrl}/catalog.json.sig`,
      { Accept: 'application/json' },
      fetchOpts,
    )
    if (!sigResp.ok) {
      throw new GinkoError('PACKAGE_INVALID', `订阅源「${feed.name}」插件目录缺少签名文件（HTTP ${sigResp.status}）`, {
        packageCode: 'SIGNATURE_MISSING',
        feedId: feed.id,
      })
    }
    verifyCatalogSignature(catalogBytes, JSON.parse(await sigResp.text()) as unknown, this.officialTrustRoots)
    const catalog = parseStoreCatalog(JSON.parse(catalogBytes.toString('utf8')) as unknown)

    await mutatePackageRegistry(packagesRoot(this.ctx), (registry) => {
      const seenSeq = lastCatalogSeqForFeed(registry, feed.id)
      if (catalog.seq < seenSeq) {
        throw new GinkoError(
          'PACKAGE_INVALID',
          `检测到订阅源「${feed.id}」目录序号回滚（收到 seq=${catalog.seq}，本地已见 seq=${seenSeq}），已拒绝`,
          { packageCode: 'CATALOG_ROLLBACK', feedId: feed.id },
        )
      }
      if (catalog.seq === seenSeq) return registry
      const nextByFeed = { ...registry.lastCatalogSeqByFeed, [feed.id]: catalog.seq }
      return Object.freeze({
        version: registry.version,
        lastCatalogSeq: feed.id === OFFICIAL_PUBLIC_FEED_ID ? catalog.seq : registry.lastCatalogSeq,
        lastCatalogSeqByFeed: Object.freeze(nextByFeed),
        activeVersions: registry.activeVersions,
        packages: registry.packages,
      })
    })

    const etag = catalogResp.headers.get('etag') ?? undefined
    return {
      snapshot: {
        feedId: feed.id,
        trustMode: 'official',
        ...(etag === undefined ? {} : { etag }),
        checkedAt: nowIso,
        catalog,
      },
      status: { feedId: feed.id, status: 'ready', lastCheckedAt: nowIso, catalogSeq: catalog.seq },
    }
  }

  private async finalizeMergedState(orderedFeeds: readonly PackageFeedConfig[]): Promise<PackageStoreState> {
    const root = packagesRoot(this.ctx)
    const nowIso = new Date(this.ctx.core.clock.now()).toISOString()
    const merged = mergeFeedCatalogs(orderedFeeds, this.feedSnapshots)
    for (const warning of merged.warnings) this.ctx.core.onWarning(warning)

    const feedsRecord: Record<string, FeedCatalogSnapshot> = {}
    for (const feed of orderedFeeds) {
      const snap = this.feedSnapshots.get(feed.id)
      if (snap !== undefined) feedsRecord[feed.id] = snap
    }
    const officialEtag = this.feedSnapshots.get(OFFICIAL_PUBLIC_FEED_ID)?.etag
    await this.writeCatalogCache(root, {
      version: 2,
      ...(officialEtag === undefined ? {} : { etag: officialEtag }),
      checkedAt: nowIso,
      catalog: merged.catalog,
      feeds: feedsRecord,
    })
    await this.config.onCatalogRefreshed?.(merged.catalog)

    const registry = await readPackageRegistry(root).catch(() => undefined)
    const installed = await this.scanAndTrackInstalled(root, merged.catalog)
    this.state = {
      status: 'ready',
      registryUrl: this.officialPublicUrlFor(orderedFeeds),
      webStoreUrl: this.webStoreUrl,
      lastCheckedAt: nowIso,
      catalogSeq: merged.catalog.seq,
      ...(registry === undefined ? {} : { catalogSeqByFeed: registry.lastCatalogSeqByFeed }),
      feeds: orderedFeeds,
      feedStatuses: [...this.feedStatuses.values()],
      updateCount: installed.filter((pkg) => pkg.hasUpdate).length,
      catalog: merged.catalog,
    }
    return this.state
  }

  private async rebuildMergedStateFromSnapshots(feeds: readonly PackageFeedConfig[]): Promise<void> {
    if (this.feedSnapshots.size === 0) {
      const { catalog: _dropped, ...rest } = this.state
      this.state = {
        ...rest,
        registryUrl: this.officialPublicUrlFor(feeds),
        feeds,
        feedStatuses: [...this.feedStatuses.values()],
      }
      return
    }
    await this.finalizeMergedState(orderFeedsForMerge(feeds))
  }

  private syncFeedsIntoState(feeds: readonly PackageFeedConfig[]): void {
    this.state = {
      ...this.state,
      registryUrl: this.officialPublicUrlFor(feeds),
      feeds,
      feedStatuses: [...this.feedStatuses.values()],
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

  private isPackagedMode(): boolean {
    return this.config.isPackaged ?? this.ctx.core.isPackaged ?? true
  }

  private async scanAndTrackInstalled(root: string, catalog?: StoreCatalog): Promise<InstalledPackageView[]> {
    const installed = await scanInstalledPackages(root, {
      ...(catalog === undefined ? {} : { catalog }),
      appVersion: this.ctx.core.appVersion,
      isPackaged: this.isPackagedMode(),
    })
    this.installedFeedByPackage.clear()
    for (const pkg of installed) {
      if (pkg.feedId !== undefined) this.installedFeedByPackage.set(pkg.id, pkg.feedId)
    }
    return installed
  }

  private async refreshUpdateCount(root: string): Promise<InstalledPackageView[]> {
    const installed = await this.scanAndTrackInstalled(root, this.state.catalog)
    this.state = { ...this.state, updateCount: installed.filter((pkg) => pkg.hasUpdate).length }
    return installed
  }

  private async pruneOldVersions(
    root: string,
    registry: PackageRegistry,
    packageId: string,
    keepVersions: readonly string[],
  ): Promise<PackageRegistry> {
    const dirs = await listVersionDirectories(root, packageId)
    if (dirs.length <= MAX_RETAINED_VERSIONS) return registry
    const keep = new Set(keepVersions)
    const sortedDesc = [...dirs].sort((a, b) => compareSemver(b.version, a.version))
    for (const dir of sortedDesc) {
      if (keep.size >= MAX_RETAINED_VERSIONS) break
      keep.add(dir.version)
    }
    const removedNames: string[] = []
    for (const dir of sortedDesc) {
      if (keep.has(dir.version)) continue
      await rm(join(root, dir.name), { recursive: true, force: true }).catch(() => undefined)
      removedNames.push(dir.name)
    }
    if (removedNames.length === 0) return registry
    return mutatePackageRegistry(root, (current) => {
      const updatedPackages = { ...current.packages }
      let changed = false
      for (const name of removedNames) {
        if (Object.hasOwn(updatedPackages, name)) {
          delete updatedPackages[name]
          changed = true
        }
      }
      if (!changed) return current
      return Object.freeze({ ...current, packages: Object.freeze(updatedPackages) })
    })
  }

  private async readCatalogCache(root: string): Promise<CatalogCacheDisk | undefined> {
    try {
      const raw = JSON.parse(await readFile(join(root, CATALOG_CACHE_FILE), 'utf8')) as unknown
      if (!isRecord(raw)) return undefined
      const catalog = parseStoreCatalog(raw['catalog'])
      const checkedAt = typeof raw['checkedAt'] === 'string' ? raw['checkedAt'] : new Date(0).toISOString()
      const etag = typeof raw['etag'] === 'string' ? raw['etag'] : undefined
      const feeds: Record<string, FeedCatalogSnapshot> = {}
      if (isRecord(raw['feeds'])) {
        for (const [feedId, entry] of Object.entries(raw['feeds'])) {
          if (!isRecord(entry) || (entry['trustMode'] !== undefined && entry['trustMode'] !== 'official')) continue
          try {
            const feedCatalog = parseStoreCatalog(entry['catalog'])
            const feedCheckedAt = typeof entry['checkedAt'] === 'string' ? entry['checkedAt'] : checkedAt
            const feedEtag = typeof entry['etag'] === 'string' ? entry['etag'] : undefined
            feeds[feedId] = {
              feedId,
              trustMode: 'official',
              ...(feedEtag === undefined ? {} : { etag: feedEtag }),
              checkedAt: feedCheckedAt,
              catalog: feedCatalog,
            }
          } catch {
            // 跳过损坏缓存
          }
        }
      } else {
        feeds[OFFICIAL_PUBLIC_FEED_ID] = {
          feedId: OFFICIAL_PUBLIC_FEED_ID,
          trustMode: 'official',
          ...(etag === undefined ? {} : { etag }),
          checkedAt,
          catalog,
        }
      }
      return { version: 2, ...(etag === undefined ? {} : { etag }), checkedAt, catalog, feeds }
    } catch {
      return undefined
    }
  }

  private async writeCatalogCache(root: string, cache: CatalogCacheDisk): Promise<void> {
    const cachePath = join(root, CATALOG_CACHE_FILE)
    const tempPath = `${cachePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await mkdir(root, { recursive: true })
      await writeFile(tempPath, `${JSON.stringify(cache, null, 2)}\n`, 'utf8')
      await rename(tempPath, cachePath)
    } catch {
      await rm(tempPath, { force: true }).catch(() => undefined)
    }
  }
}
