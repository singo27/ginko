/**
 * 插件商店底层辅助：网络超时请求、发行元信息验签、目录缓存、错误映射与旧版剪枝（`0064`）。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import {
  compareSemver,
  isAppVersionCompatible,
  isValidPackageId,
  PACKAGE_SEMVER_PATTERN,
  type StoreCatalog,
  type StorePackageEntry,
  type StoreVersionEntry,
} from '@ginko/contracts'
import { PackageArchiveError } from './archive'
import { CatalogValidationError, parseStoreCatalog } from './catalog-validation'
import { PackageLoadError } from './loader'
import { mutatePackageRegistry, PackageRegistryError, type PackageRegistry } from './registry'
import { listVersionDirectories, toPackageLoadError, toRegistryError } from './start'
import {
  PackageSignatureError,
  verifyReleaseMetaSignature,
  type PackageTrustRoots,
  type SignedReleaseMeta,
} from './trust-roots'

export const CATALOG_CACHE_FILE = '.catalog-cache.json'
export const MAX_RETAINED_VERSIONS = 2
const FETCH_TIMEOUT_MS = 15_000

export type StoreFetchFn = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
}>

export type CatalogCacheDisk = {
  etag?: string
  checkedAt: string
  catalog: StoreCatalog
}

export async function fetchWithTimeout(fetchImpl: StoreFetchFn, url: string, headers: Record<string, string>) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    return await fetchImpl(url, { headers, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchVerifiedMeta(
  fetchImpl: StoreFetchFn,
  registryUrl: string,
  target: StoreVersionEntry,
  trustRoots: PackageTrustRoots,
): Promise<SignedReleaseMeta> {
  const resp = await fetchWithTimeout(fetchImpl, `${registryUrl}/${target.metaUrl}`, {
    Accept: 'application/json',
  })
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

export async function readCatalogCache(root: string): Promise<CatalogCacheDisk | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(root, CATALOG_CACHE_FILE), 'utf8')) as CatalogCacheDisk
    const catalog = parseStoreCatalog(raw.catalog)
    return {
      ...(typeof raw.etag === 'string' ? { etag: raw.etag } : {}),
      checkedAt: raw.checkedAt,
      catalog,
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
    return Object.freeze({
      ...current,
      packages: Object.freeze(updatedPackages),
    })
  })
}

export function resolveStoreTarget(
  catalog: StoreCatalog,
  packageId: string,
  version: string | undefined,
  appVersion: string,
): { entry: StorePackageEntry; target: StoreVersionEntry } {
  const entry = catalog.packages.find((item) => item.id === packageId)
  if (entry === undefined) {
    throw new GinkoError('NOT_FOUND', `官方商店未找到平台包：${packageId}`)
  }
  if (version !== undefined) {
    const exact = entry.versions.find((item) => item.version === version)
    if (exact === undefined) {
      throw new GinkoError('NOT_FOUND', `官方商店未找到版本：${packageId}@${version}`)
    }
    return { entry, target: exact }
  }
  const sorted = [...entry.versions].sort((a, b) => compareSemver(b.version, a.version))
  const compatible = sorted.find((item) => isAppVersionCompatible(appVersion, item.minAppVersion))
  const chosen = compatible ?? sorted[0]
  if (chosen === undefined) {
    throw new GinkoError('NOT_FOUND', `官方商店暂无可用版本：${packageId}`)
  }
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
  if (!isValidPackageId(packageId)) {
    throw new GinkoError('INVALID_INPUT', `非法平台包 id：${packageId}`)
  }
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
