/**
 * 商店多源合并快照构建与缓存水合辅助（从 `store.ts` 拆出，守单文件 ≤350 行）。
 */
import type { Context } from '../../bedrock/api'
import {
  OFFICIAL_PUBLIC_FEED_ID,
  type InstalledPackageView,
  type PackageFeedConfig,
  type PackageFeedRuntimeStatus,
  type PackageStoreState,
  type StoreCatalog,
} from '@ginko/desktop-contracts'
import { mergeFeedCatalogs, type FeedCatalogSnapshot, type ScopedRevokedEntry } from './feed-merge'
import { scanInstalledPackages } from './installed'
import { readPackageRegistry } from './registry'
import { packagesRoot } from './start'
import { readCatalogCache, writeCatalogCache } from './store-helpers'
import { officialPublicUrlFor } from './store-refresh'

export function clearMergedStoreCatalog(
  state: PackageStoreState,
  feeds: readonly PackageFeedConfig[],
  defaultRegistryUrl: string,
  feedStatuses: ReadonlyMap<string, PackageFeedRuntimeStatus>,
): PackageStoreState {
  const { catalog: _dropped, ...rest } = state
  return {
    ...rest,
    registryUrl: officialPublicUrlFor(feeds, defaultRegistryUrl),
    feeds,
    feedStatuses: [...feedStatuses.values()],
  }
}

export async function scanAndTrackInstalledPackages(
  root: string,
  appVersion: string,
  installedFeedByPackage: Map<string, string>,
  catalog?: StoreCatalog,
  scopedRevoked?: readonly ScopedRevokedEntry[],
): Promise<InstalledPackageView[]> {
  const installed = await scanInstalledPackages(root, {
    ...(catalog === undefined ? {} : { catalog }),
    ...(scopedRevoked === undefined || scopedRevoked.length === 0 ? {} : { scopedRevoked }),
    appVersion,
  })
  installedFeedByPackage.clear()
  for (const pkg of installed) {
    if (pkg.feedId !== undefined) installedFeedByPackage.set(pkg.id, pkg.feedId)
  }
  return installed
}

export async function hydrateStoreCacheState(params: {
  ctx: Context
  feeds: readonly PackageFeedConfig[]
  defaultRegistryUrl: string
  webStoreUrl: string
  feedSnapshots: Map<string, FeedCatalogSnapshot>
  feedStatuses: Map<string, PackageFeedRuntimeStatus>
  installedFeedByPackage: Map<string, string>
}): Promise<{ state?: PackageStoreState; scopedRevoked: readonly ScopedRevokedEntry[]; updateCount: number }> {
  const root = packagesRoot(params.ctx)
  const cached = await readCatalogCache(root)
  if (cached === undefined) {
    const installed = await scanAndTrackInstalledPackages(
      root,
      params.ctx.core.appVersion,
      params.installedFeedByPackage,
    )
    return { scopedRevoked: [], updateCount: installed.filter((p) => p.hasUpdate).length }
  }
  const registry = await readPackageRegistry(root).catch(() => undefined)
  params.feedSnapshots.clear()
  for (const [feedId, snap] of Object.entries(cached.feeds ?? {})) {
    params.feedSnapshots.set(feedId, snap)
    params.feedStatuses.set(feedId, {
      feedId,
      status: 'ready',
      lastCheckedAt: snap.checkedAt,
      catalogSeq: snap.catalog.seq,
    })
  }
  const scopedRevoked = cached.scopedRevoked ?? []
  const installed = await scanAndTrackInstalledPackages(
    root,
    params.ctx.core.appVersion,
    params.installedFeedByPackage,
    cached.catalog,
    scopedRevoked,
  )
  const updateCount = installed.filter((pkg) => pkg.hasUpdate).length
  const state: PackageStoreState = {
    status: 'ready',
    registryUrl: officialPublicUrlFor(params.feeds, params.defaultRegistryUrl),
    webStoreUrl: params.webStoreUrl,
    lastCheckedAt: cached.checkedAt,
    catalogSeq: cached.catalog.seq,
    ...(registry === undefined ? {} : { catalogSeqByFeed: registry.lastCatalogSeqByFeed }),
    feeds: params.feeds,
    feedStatuses: [...params.feedStatuses.values()],
    updateCount,
    catalog: cached.catalog,
  }
  return { state, scopedRevoked, updateCount }
}

export async function buildAndPersistMergedStoreState(params: {
  ctx: Context
  orderedFeeds: readonly PackageFeedConfig[]
  defaultRegistryUrl: string
  webStoreUrl: string
  feedSnapshots: ReadonlyMap<string, FeedCatalogSnapshot>
  feedStatuses: ReadonlyMap<string, PackageFeedRuntimeStatus>
  installedFeedByPackage: Map<string, string>
  onCatalogRefreshed?: (catalog: StoreCatalog) => Promise<void>
}): Promise<{ state: PackageStoreState; scopedRevoked: readonly ScopedRevokedEntry[] }> {
  const root = packagesRoot(params.ctx)
  const nowIso = new Date(params.ctx.core.clock.now()).toISOString()
  const cachedOfficial = params.feedSnapshots.get(OFFICIAL_PUBLIC_FEED_ID)
  const extraOfficialProtectedIds = new Set(cachedOfficial?.catalog.packages.map((p) => p.id) ?? [])
  const merged = mergeFeedCatalogs(params.orderedFeeds, params.feedSnapshots, { extraOfficialProtectedIds })
  for (const warning of merged.warnings) params.ctx.core.onWarning(warning)

  const feedsRecord: Record<string, FeedCatalogSnapshot> = {}
  for (const feed of params.orderedFeeds) {
    const snap = params.feedSnapshots.get(feed.id)
    if (snap !== undefined) feedsRecord[feed.id] = snap
  }
  const officialEtag = params.feedSnapshots.get(OFFICIAL_PUBLIC_FEED_ID)?.etag
  await writeCatalogCache(root, {
    version: 2,
    ...(officialEtag === undefined ? {} : { etag: officialEtag }),
    checkedAt: nowIso,
    catalog: merged.catalog,
    feeds: feedsRecord,
    scopedRevoked: [...merged.scopedRevoked],
  })
  await params.onCatalogRefreshed?.(merged.catalog)

  const registry = await readPackageRegistry(root).catch(() => undefined)
  const installed = await scanAndTrackInstalledPackages(
    root,
    params.ctx.core.appVersion,
    params.installedFeedByPackage,
    merged.catalog,
    merged.scopedRevoked,
  )
  const state: PackageStoreState = {
    status: 'ready',
    registryUrl: officialPublicUrlFor(params.orderedFeeds, params.defaultRegistryUrl),
    webStoreUrl: params.webStoreUrl,
    lastCheckedAt: nowIso,
    catalogSeq: merged.catalog.seq,
    ...(registry === undefined ? {} : { catalogSeqByFeed: registry.lastCatalogSeqByFeed }),
    feeds: params.orderedFeeds,
    feedStatuses: [...params.feedStatuses.values()],
    updateCount: installed.filter((pkg) => pkg.hasUpdate).length,
    catalog: merged.catalog,
  }
  return { state, scopedRevoked: merged.scopedRevoked }
}
