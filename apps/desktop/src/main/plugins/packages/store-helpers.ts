/**
 * 插件商店底层辅助：发行元信息验签、多源目录缓存、错误映射与旧版剪枝（`0064`、`0033`）。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import {
  compareSemver,
  isAppVersionCompatible,
  isValidPackageId,
  OFFICIAL_PUBLIC_FEED_ID,
  PACKAGE_SEMVER_PATTERN,
  type PackageFeedTrustMode,
  type StoreCatalog,
  type StorePackageEntry,
  type StoreVersionEntry,
} from '@ginko/desktop-contracts'
import { PackageArchiveError } from './archive'
import { CatalogValidationError, parseStoreCatalog } from './catalog-validation'
import {
  fetchWithTimeout,
  MAX_STORE_REDIRECTS,
  type StoreFetchFn,
  type StoreFetchInit,
  type StoreFetchOptions,
  type StoreFetchResponse,
} from './feed-fetch'
import type { FeedCatalogSnapshot, ScopedRevokedEntry } from './feed-merge'
import { PackageLoadError } from './loader'
import { mutatePackageRegistry, PackageRegistryError, type PackageRegistry } from './registry'
import { listVersionDirectories, toPackageLoadError, toRegistryError } from './start'
import {
  PackageSignatureError,
  verifyReleaseMetaSignature,
  type PackageTrustRoots,
  type SignedReleaseMeta,
} from './trust-roots'
import { isRecord } from './utils'

export { fetchWithTimeout, MAX_STORE_REDIRECTS }
export type { StoreFetchFn, StoreFetchInit, StoreFetchOptions, StoreFetchResponse }

export const CATALOG_CACHE_FILE = '.catalog-cache.json'
export const MAX_RETAINED_VERSIONS = 2

export type CatalogCacheDisk = {
  version?: 2
  etag?: string
  checkedAt: string
  catalog: StoreCatalog
  feeds?: Record<string, FeedCatalogSnapshot>
  scopedRevoked?: ScopedRevokedEntry[]
}

export async function fetchVerifiedMeta(
  fetchImpl: StoreFetchFn,
  registryUrl: string,
  target: StoreVersionEntry,
  trustRoots: PackageTrustRoots,
  fetchOptions: StoreFetchOptions = {},
): Promise<SignedReleaseMeta> {
  const resp = await fetchWithTimeout(
    fetchImpl,
    `${registryUrl}/${target.metaUrl}`,
    { Accept: 'application/json' },
    fetchOptions,
  )
  if (!resp.ok) {
    throw new GinkoError('PACKAGE_INVALID', `无法拉取版本签名元信息（HTTP ${resp.status}）`, {
      packageCode: 'SIGNATURE_MISSING',
    })
  }
  try {
    return verifyReleaseMetaSignature(JSON.parse(await resp.text()) as unknown, trustRoots)
  } catch (error) {
    throw mapStoreError(error)
  }
}

function parseScopedRevokedCache(raw: unknown): ScopedRevokedEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ScopedRevokedEntry[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = typeof item['id'] === 'string' ? item['id'] : ''
    const reason = typeof item['reason'] === 'string' ? item['reason'] : ''
    const revokedAt = typeof item['revokedAt'] === 'string' ? item['revokedAt'] : ''
    const scopeTrustMode = item['scopeTrustMode']
    if (
      !isValidPackageId(id) ||
      reason === '' ||
      revokedAt === '' ||
      (scopeTrustMode !== 'official' && scopeTrustMode !== 'custom-key')
    ) {
      continue
    }
    const version = typeof item['version'] === 'string' ? item['version'] : undefined
    const scopeFeedId = typeof item['scopeFeedId'] === 'string' ? item['scopeFeedId'] : undefined
    out.push({
      id,
      ...(version === undefined ? {} : { version }),
      reason,
      revokedAt,
      scopeTrustMode: scopeTrustMode as PackageFeedTrustMode,
      ...(scopeFeedId === undefined ? {} : { scopeFeedId }),
    })
  }
  return out
}

export async function readCatalogCache(root: string): Promise<CatalogCacheDisk | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(root, CATALOG_CACHE_FILE), 'utf8')) as unknown
    if (!isRecord(raw)) return undefined
    const catalog = parseStoreCatalog(raw['catalog'])
    const checkedAt = typeof raw['checkedAt'] === 'string' ? raw['checkedAt'] : new Date(0).toISOString()
    const etag = typeof raw['etag'] === 'string' ? raw['etag'] : undefined

    const feeds: Record<string, FeedCatalogSnapshot> = {}
    if (isRecord(raw['feeds'])) {
      for (const [feedId, entry] of Object.entries(raw['feeds'])) {
        if (!isRecord(entry)) continue
        try {
          const feedCatalog = parseStoreCatalog(entry['catalog'])
          const trustMode = entry['trustMode'] === 'custom-key' ? 'custom-key' : 'official'
          const feedCheckedAt = typeof entry['checkedAt'] === 'string' ? entry['checkedAt'] : checkedAt
          const feedEtag = typeof entry['etag'] === 'string' ? entry['etag'] : undefined
          feeds[feedId] = {
            feedId,
            trustMode,
            ...(feedEtag === undefined ? {} : { etag: feedEtag }),
            checkedAt: feedCheckedAt,
            catalog: feedCatalog,
          }
        } catch {
          // 跳过单个损坏的缓存条目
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

    const scopedRevoked = parseScopedRevokedCache(raw['scopedRevoked'])
    return {
      version: 2,
      ...(etag === undefined ? {} : { etag }),
      checkedAt,
      catalog,
      feeds,
      ...(scopedRevoked === undefined ? {} : { scopedRevoked }),
    }
  } catch {
    return undefined
  }
}

export async function writeCatalogCache(root: string, cache: CatalogCacheDisk): Promise<void> {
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

export async function pruneOldVersions(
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

export function resolveStoreTarget(
  catalog: StoreCatalog,
  packageId: string,
  version: string | undefined,
  appVersion: string,
): { entry: StorePackageEntry; target: StoreVersionEntry } {
  const entry = catalog.packages.find((item) => item.id === packageId)
  if (entry === undefined) throw new GinkoError('NOT_FOUND', `插件商店未找到平台包：${packageId}`)
  if (version !== undefined) {
    const exact = entry.versions.find((item) => item.version === version)
    if (exact === undefined) throw new GinkoError('NOT_FOUND', `插件商店未找到版本：${packageId}@${version}`)
    return { entry, target: exact }
  }
  const sorted = [...entry.versions].sort((a, b) => compareSemver(b.version, a.version))
  const compatible = sorted.find((item) => isAppVersionCompatible(appVersion, item.minAppVersion))
  const chosen = compatible ?? sorted[0]
  if (chosen === undefined) throw new GinkoError('NOT_FOUND', `插件商店暂无可用版本：${packageId}`)
  return { entry, target: chosen }
}

export function assertMetaMatchesTarget(meta: SignedReleaseMeta, packageId: string, target: StoreVersionEntry): void {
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

export function assertValidIdAndOptionalVersion(packageId: string, version: string | undefined): void {
  if (!isValidPackageId(packageId)) throw new GinkoError('INVALID_INPUT', `非法平台包 id：${packageId}`)
  if (version !== undefined && !PACKAGE_SEMVER_PATTERN.test(version)) {
    throw new GinkoError('INVALID_INPUT', `非法版本号：${version}`)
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

export function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/** 启动后台延迟与周期静默目录检查（返回清理函数；零影响启动 readyMs）。 */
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

export function assertValidPackageId(packageId: unknown, validator: (id: string) => boolean): string {
  if (typeof packageId !== 'string' || !validator(packageId)) {
    throw new GinkoError('INVALID_INPUT', `非法平台包 id：${String(packageId)}`)
  }
  return packageId
}

export function createKeyedSerializer(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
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
