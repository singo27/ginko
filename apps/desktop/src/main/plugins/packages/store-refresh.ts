/**
 * 单订阅源目录拉取、Ed25519 验签、分源防回滚与订阅源 CRUD/解析辅助（从 `store.ts` 拆出，守单文件 ≤350 行）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import {
  OFFICIAL_PUBLIC_FEED_ID,
  type PackageFeedAddInput,
  type PackageFeedConfig,
  type PackageFeedRuntimeStatus,
  type PackageFeedUpdateInput,
} from '@ginko/desktop-contracts'
import { parseStoreCatalog } from './catalog-validation'
import type { FeedCatalogSnapshot } from './feed-merge'
import {
  deleteFeedAuthToken,
  hasFeedAuthToken,
  readFeedAuthToken,
  writeFeedAuthToken,
  type FeedSafeStoragePort,
} from './feed-tokens'
import {
  applyFeedPatch,
  buildNewFeedConfig,
  createDefaultOfficialPublicFeed,
  loadConfiguredFeeds,
  resolveTrustRootsForFeed,
  saveConfiguredFeeds,
} from './feeds'
import { lastCatalogSeqForFeed, mutatePackageRegistry, PACKAGE_REGISTRY_FILE } from './registry'
import { packagesRoot } from './start'
import { fetchWithTimeout, trimTrailingSlash, type StoreFetchFn, type StoreFetchOptions } from './store-helpers'
import type { StoreActionFeedContext } from './store-preview'
import { verifyCatalogSignature, type PackageTrustRoots } from './trust-roots'

export type StoreFeedEnv = {
  ctx: Context
  defaultRegistryUrl: string
  officialTrustRoots: PackageTrustRoots
  safeStorage?: FeedSafeStoragePort
}

export type RefreshSingleFeedEnv = {
  ctx: Context
  fetchImpl: StoreFetchFn
  officialTrustRoots: PackageTrustRoots
  safeStorage?: FeedSafeStoragePort
  crossOriginRedirectPolicy?: StoreFetchOptions['crossOriginRedirectPolicy']
}

export function officialPublicUrlFor(feeds: readonly PackageFeedConfig[], defaultRegistryUrl: string): string {
  return trimTrailingSlash(feeds.find((f) => f.id === OFFICIAL_PUBLIC_FEED_ID)?.url ?? defaultRegistryUrl)
}

export function readInstalledFeedIdSync(root: string, packageId: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(root, PACKAGE_REGISTRY_FILE), 'utf8')) as {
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

export async function resolveStoreFeedContext(env: StoreFeedEnv, feedId?: string): Promise<StoreActionFeedContext> {
  const targetId = feedId ?? OFFICIAL_PUBLIC_FEED_ID
  const feeds = loadConfiguredFeeds(env.ctx, env.defaultRegistryUrl, env.officialTrustRoots)
  const feed = feeds.find((f) => f.id === targetId)
  if (feed === undefined) throw new GinkoError('NOT_FOUND', `包来源订阅源未配置：${targetId}`)
  const trustRoots = resolveTrustRootsForFeed(feed, env.officialTrustRoots)
  const authToken = hasFeedAuthToken(env.ctx, feed.id)
    ? await readFeedAuthToken(env.ctx, feed.id, env.safeStorage)
    : undefined
  return {
    feedId: feed.id,
    trustMode: feed.trustMode,
    registryUrl: trimTrailingSlash(feed.url),
    trustRoots,
    ...(authToken === undefined ? {} : { authToken }),
  }
}

export async function addStoreFeed(
  env: StoreFeedEnv,
  input: PackageFeedAddInput,
): Promise<{ feeds: PackageFeedConfig[]; feed: PackageFeedConfig }> {
  const existing = loadConfiguredFeeds(env.ctx, env.defaultRegistryUrl, env.officialTrustRoots)
  const created = buildNewFeedConfig(input, existing, env.officialTrustRoots)
  if (input.authToken !== undefined && input.authToken.trim() !== '') {
    await writeFeedAuthToken(env.ctx, created.id, input.authToken, env.safeStorage)
  }
  saveConfiguredFeeds(env.ctx, [...existing, created])
  const feeds = loadConfiguredFeeds(env.ctx, env.defaultRegistryUrl, env.officialTrustRoots)
  const feed = feeds.find((f) => f.id === created.id) ?? {
    ...created,
    hasAuthToken: hasFeedAuthToken(env.ctx, created.id),
  }
  return { feeds, feed }
}

export async function updateStoreFeed(
  env: StoreFeedEnv,
  input: PackageFeedUpdateInput,
  feedSnapshots: Map<string, FeedCatalogSnapshot>,
): Promise<{ feeds: PackageFeedConfig[]; feed: PackageFeedConfig }> {
  const existing = loadConfiguredFeeds(env.ctx, env.defaultRegistryUrl, env.officialTrustRoots)
  const index = existing.findIndex((f) => f.id === input.feedId)
  if (index === -1) throw new GinkoError('NOT_FOUND', `未找到订阅源：${input.feedId}`)
  const target = existing[index]!
  const updated = applyFeedPatch(target, input.patch, env.officialTrustRoots)

  if (input.patch.authToken === null) {
    deleteFeedAuthToken(env.ctx, updated.id)
  } else if (typeof input.patch.authToken === 'string') {
    await writeFeedAuthToken(env.ctx, updated.id, input.patch.authToken, env.safeStorage)
  }

  saveConfiguredFeeds(
    env.ctx,
    existing.map((f, i) => (i === index ? updated : f)),
  )
  const trustChanged =
    updated.trustMode !== target.trustMode ||
    updated.customTrustRoot?.keyId !== target.customTrustRoot?.keyId ||
    updated.customTrustRoot?.publicKeyPem !== target.customTrustRoot?.publicKeyPem
  const urlChanged = updated.url !== target.url
  if (trustChanged || (urlChanged && updated.builtin !== true)) {
    feedSnapshots.delete(updated.id)
  } else if (urlChanged) {
    const prevSnap = feedSnapshots.get(updated.id)
    if (prevSnap !== undefined) {
      feedSnapshots.set(updated.id, { ...prevSnap, etag: undefined })
    }
  }
  const feeds = loadConfiguredFeeds(env.ctx, env.defaultRegistryUrl, env.officialTrustRoots)
  const feed = feeds.find((f) => f.id === updated.id) ?? {
    ...updated,
    hasAuthToken: hasFeedAuthToken(env.ctx, updated.id),
  }
  return { feeds, feed }
}

export function removeStoreFeed(
  env: StoreFeedEnv,
  feedId: string,
  feedSnapshots: Map<string, FeedCatalogSnapshot>,
  feedStatuses: Map<string, PackageFeedRuntimeStatus>,
): PackageFeedConfig[] {
  if (feedId === OFFICIAL_PUBLIC_FEED_ID) {
    throw new GinkoError('INVALID_INPUT', '内置官方公开源不可删除')
  }
  const existing = loadConfiguredFeeds(env.ctx, env.defaultRegistryUrl, env.officialTrustRoots)
  if (!existing.some((f) => f.id === feedId)) {
    throw new GinkoError('NOT_FOUND', `未找到订阅源：${feedId}`)
  }
  deleteFeedAuthToken(env.ctx, feedId)
  saveConfiguredFeeds(
    env.ctx,
    existing.filter((f) => f.id !== feedId),
  )
  feedSnapshots.delete(feedId)
  feedStatuses.delete(feedId)
  return loadConfiguredFeeds(env.ctx, env.defaultRegistryUrl, env.officialTrustRoots)
}

export function resetOfficialStoreFeed(
  env: StoreFeedEnv,
  feedSnapshots: Map<string, FeedCatalogSnapshot>,
): { feeds: PackageFeedConfig[]; feed: PackageFeedConfig } {
  const existing = loadConfiguredFeeds(env.ctx, env.defaultRegistryUrl, env.officialTrustRoots)
  const resetOfficial = createDefaultOfficialPublicFeed(env.defaultRegistryUrl)
  deleteFeedAuthToken(env.ctx, OFFICIAL_PUBLIC_FEED_ID)
  saveConfiguredFeeds(env.ctx, [resetOfficial, ...existing.filter((f) => f.id !== OFFICIAL_PUBLIC_FEED_ID)])
  const prevSnap = feedSnapshots.get(OFFICIAL_PUBLIC_FEED_ID)
  if (prevSnap !== undefined) {
    feedSnapshots.set(OFFICIAL_PUBLIC_FEED_ID, { ...prevSnap, etag: undefined })
  }
  const feeds = loadConfiguredFeeds(env.ctx, env.defaultRegistryUrl, env.officialTrustRoots)
  const feed = feeds.find((f) => f.id === OFFICIAL_PUBLIC_FEED_ID) ?? { ...resetOfficial, hasAuthToken: false }
  return { feeds, feed }
}

export async function fetchAndVerifySingleFeed(
  env: RefreshSingleFeedEnv,
  feed: PackageFeedConfig,
  prevSnap: FeedCatalogSnapshot | undefined,
  force: boolean,
): Promise<{ snapshot: FeedCatalogSnapshot; status: PackageFeedRuntimeStatus }> {
  const trustRoots = resolveTrustRootsForFeed(feed, env.officialTrustRoots)
  const authToken = hasFeedAuthToken(env.ctx, feed.id)
    ? await readFeedAuthToken(env.ctx, feed.id, env.safeStorage)
    : undefined
  const fetchOpts: StoreFetchOptions = {
    ...(authToken === undefined ? {} : { authToken }),
    ...(env.crossOriginRedirectPolicy === undefined
      ? {}
      : { crossOriginRedirectPolicy: env.crossOriginRedirectPolicy }),
  }
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (!force && prevSnap?.etag !== undefined) headers['If-None-Match'] = prevSnap.etag

  const baseUrl = trimTrailingSlash(feed.url)
  const catalogResp = await fetchWithTimeout(env.fetchImpl, `${baseUrl}/catalog.json`, headers, fetchOpts)
  const nowIso = new Date(env.ctx.core.clock.now()).toISOString()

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
    env.fetchImpl,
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
  verifyCatalogSignature(catalogBytes, JSON.parse(await sigResp.text()) as unknown, trustRoots)

  const catalog = parseStoreCatalog(JSON.parse(catalogBytes.toString('utf8')) as unknown)
  const root = packagesRoot(env.ctx)
  await mutatePackageRegistry(root, (registry) => {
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
      trustMode: feed.trustMode,
      ...(etag === undefined ? {} : { etag }),
      checkedAt: nowIso,
      catalog,
    },
    status: { feedId: feed.id, status: 'ready', lastCheckedAt: nowIso, catalogSeq: catalog.seq },
  }
}

export async function refreshFeedsBatch(
  env: RefreshSingleFeedEnv,
  targetFeeds: readonly PackageFeedConfig[],
  feedSnapshots: Map<string, FeedCatalogSnapshot>,
  feedStatuses: Map<string, PackageFeedRuntimeStatus>,
  force: boolean,
  mapError: (error: unknown) => GinkoError,
): Promise<GinkoError[]> {
  const errors: GinkoError[] = []
  for (const feed of targetFeeds) {
    try {
      const res = await fetchAndVerifySingleFeed(env, feed, feedSnapshots.get(feed.id), force)
      feedSnapshots.set(feed.id, res.snapshot)
      feedStatuses.set(feed.id, res.status)
    } catch (error) {
      const mapped = mapError(error)
      feedStatuses.set(feed.id, { feedId: feed.id, status: 'error', errorMessage: mapped.message })
      errors.push(mapped)
    }
  }
  return errors
}
