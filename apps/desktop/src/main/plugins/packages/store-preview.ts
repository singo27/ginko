/**
 * 商店安装/升级前置守卫与权限 Diff 预览（从 `store-install.ts` 拆出，守单文件 ≤350 行）。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import {
  diffPackageManifests,
  isAppVersionCompatible,
  OFFICIAL_PUBLIC_FEED_ID,
  type InstalledPackageView,
  type PackageFeedTrustMode,
  type PackageInstallPreview,
  type PlatformPackageManifest,
  type StoreCatalog,
} from '@ginko/desktop-contracts'
import type { CompanionHost } from './companion-host'
import { assertPackageNotRevoked } from './crl'
import { isPrivateShowcaseEntry, type ScopedRevokedEntry } from './feed-merge'
import { loadPackageDirectory } from './loader'
import { activeRegistryEntryFor, activeVersionFor, readPackageRegistry, type PackageRegistry } from './registry'
import type { PackageRuntime } from './runtime'
import { packagesRoot } from './start'
import {
  assertMetaMatchesTarget,
  fetchVerifiedMeta,
  readCatalogCache,
  resolveStoreTarget,
  type StoreFetchFn,
  type StoreFetchOptions,
} from './store-helpers'
import type { PackageTrustRoots } from './trust-roots'

export type StoreActionFeedContext = {
  feedId: string
  trustMode: PackageFeedTrustMode
  registryUrl: string
  trustRoots: PackageTrustRoots
  authToken?: string
}

export type StoreActionEnv = {
  ctx: Context
  runtime: PackageRuntime
  companionHost?: Pick<CompanionHost, 'getActiveTasksForPackage' | 'stopForPackage'>
  registryUrl: string
  trustRoots: PackageTrustRoots
  fetchImpl: StoreFetchFn
  crossOriginRedirectPolicy?: StoreFetchOptions['crossOriginRedirectPolicy']
  scopedRevoked?: readonly ScopedRevokedEntry[]
  resolveFeedContext?: (feedId?: string) => Promise<StoreActionFeedContext>
  refreshUpdateCount: (root: string) => Promise<InstalledPackageView[]>
}

export async function resolveActionFeed(env: StoreActionEnv, entryFeedId?: string): Promise<StoreActionFeedContext> {
  if (env.resolveFeedContext !== undefined) return env.resolveFeedContext(entryFeedId)
  return {
    feedId: entryFeedId ?? OFFICIAL_PUBLIC_FEED_ID,
    trustMode: 'official',
    registryUrl: env.registryUrl,
    trustRoots: env.trustRoots,
  }
}

export function assertNotLockedShowcase(catalog: StoreCatalog, packageId: string): void {
  const entry = catalog.packages.find((item) => item.id === packageId)
  if (entry !== undefined && isPrivateShowcaseEntry(entry)) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `平台包「${entry.display.name}」为私有橱窗展示包，请先配置对应的官方私有订阅源并刷新后再安装`,
      { packageCode: 'PRIVATE_SHOWCASE_LOCKED', packageId: entry.id },
    )
  }
}

export function assertFeedOwnershipCompatible(
  registry: PackageRegistry,
  packageId: string,
  targetFeedId: string,
  targetTrustMode: PackageFeedTrustMode,
): void {
  const existing = activeRegistryEntryFor(registry, packageId)
  if (existing === undefined) return
  const installedFeedId =
    existing.feedId ?? (existing.source === 'official-store' ? OFFICIAL_PUBLIC_FEED_ID : undefined)
  const installedTrustMode: PackageFeedTrustMode | undefined =
    existing.trustMode ?? (existing.source === 'official-store' ? 'official' : undefined)

  if (installedFeedId !== undefined && installedFeedId !== targetFeedId) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `平台包 ${packageId} 已由订阅源「${installedFeedId}」安装，禁止由其它订阅源「${targetFeedId}」跨源覆盖（如需切换源，请先卸载）`,
      { packageCode: 'CROSS_FEED_OVERWRITE_BLOCKED', packageId, installedFeedId, targetFeedId },
    )
  }
  if (installedTrustMode !== undefined && installedTrustMode !== targetTrustMode) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `已安装包 ${packageId} 的信任模式（${installedTrustMode}）与目标订阅源「${targetFeedId}」（${targetTrustMode}）不一致，禁止跨信任模式覆盖（如需切换，请先卸载）`,
      {
        packageCode: 'CROSS_FEED_OVERWRITE_BLOCKED',
        packageId,
        installedFeedId: installedFeedId ?? OFFICIAL_PUBLIC_FEED_ID,
        targetFeedId,
      },
    )
  }
}

export function buildFetchOptions(env: StoreActionEnv, feedCtx: StoreActionFeedContext): StoreFetchOptions {
  return {
    ...(feedCtx.authToken === undefined ? {} : { authToken: feedCtx.authToken }),
    ...(env.crossOriginRedirectPolicy === undefined
      ? {}
      : { crossOriginRedirectPolicy: env.crossOriginRedirectPolicy }),
  }
}

export async function previewStoreInstall(
  env: StoreActionEnv,
  catalog: StoreCatalog,
  packageId: string,
  version: string | undefined,
): Promise<PackageInstallPreview> {
  assertNotLockedShowcase(catalog, packageId)
  const { entry, target } = resolveStoreTarget(catalog, packageId, version, env.ctx.core.appVersion)
  const feedCtx = await resolveActionFeed(env, entry.feedId)
  assertPackageNotRevoked(catalog, entry.id, target.version, {
    feedId: feedCtx.feedId,
    trustMode: feedCtx.trustMode,
    ...(env.scopedRevoked === undefined ? {} : { scopedRevoked: env.scopedRevoked }),
  })
  if (entry.display.comingSoon === true) {
    throw new GinkoError('PACKAGE_INVALID', `平台包「${entry.display.name}」暂未开放安装，敬请期待`, {
      packageCode: 'PACKAGE_COMING_SOON',
    })
  }

  const root = packagesRoot(env.ctx)
  const registry = await readPackageRegistry(root)
  assertFeedOwnershipCompatible(registry, entry.id, feedCtx.feedId, feedCtx.trustMode)

  const meta = await fetchVerifiedMeta(
    env.fetchImpl,
    feedCtx.registryUrl,
    target,
    feedCtx.trustRoots,
    buildFetchOptions(env, feedCtx),
  )
  assertMetaMatchesTarget(meta, entry.id, target)

  const cached = await readCatalogCache(root)
  assertPackageNotRevoked(cached?.catalog, entry.id, target.version, {
    feedId: feedCtx.feedId,
    trustMode: feedCtx.trustMode,
    ...(cached?.scopedRevoked === undefined ? {} : { scopedRevoked: cached.scopedRevoked }),
  })

  const currentVersion = activeVersionFor(registry, entry.id)
  let prevManifest: PlatformPackageManifest | undefined
  if (currentVersion !== undefined) {
    const currentDir = join(root, `${entry.id}@${currentVersion}`)
    if (existsSync(currentDir)) {
      try {
        prevManifest = (await loadPackageDirectory(currentDir)).manifest
      } catch {
        prevManifest = undefined
      }
    }
  }

  const peerAccess =
    target.summary.peerAccessTarget !== undefined
      ? {
          targetPackageId: target.summary.peerAccessTarget,
          tools: target.summary.peerTools ?? [],
          ...(target.summary.peerBindingScopes !== undefined && target.summary.peerBindingScopes.length > 0
            ? { shareEntityBindings: true, bindingScopes: target.summary.peerBindingScopes }
            : {}),
        }
      : undefined
  const peerExports =
    target.summary.peerExports !== undefined && target.summary.peerExports.length > 0
      ? { tools: target.summary.peerExports }
      : undefined

  const syntheticNext: PlatformPackageManifest = {
    id: entry.id,
    version: target.version,
    sdk: 1,
    kind: 'platform',
    origins: target.summary.origins,
    permissions: target.summary.permissions,
    download: { allowedHosts: target.summary.downloadHosts },
    components: [],
    ...(peerAccess === undefined ? {} : { peerAccess }),
    ...(peerExports === undefined ? {} : { peerExports }),
  }
  const diff = diffPackageManifests(prevManifest, syntheticNext, {
    nextWriteActions: target.summary.writeActions,
    nextAdapterHash: target.summary.hasAdapterJs ? target.dirSha256 : null,
  })

  const appVersion = env.ctx.core.appVersion
  return {
    packageId: entry.id,
    kind: entry.kind,
    ...(currentVersion === undefined ? {} : { currentVersion }),
    targetVersion: target.version,
    feedId: feedCtx.feedId,
    trustMode: feedCtx.trustMode,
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
    diff,
  }
}
