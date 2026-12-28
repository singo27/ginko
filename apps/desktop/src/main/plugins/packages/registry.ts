/**
 * 平台包内容注册表 v2（Ed25519 签名安装 + I24 整目录哈希钉版 + 多源防降级序号与归属锁）。
 *
 * 权威出处：`docs/design/invariants.md` I24、`docs/design/03-packages/packages.md` §4、
 * `docs/specs/0033-multi-feed-store-and-peer-companion.md` §2.1。
 *
 * 兼容读取旧 `version: 1` 与单源 `version: 2`（将旧 `lastCatalogSeq` 无损迁移至
 * `lastCatalogSeqByFeed['official-public']`）；损坏 / 未知字段 / 非法哈希一律 fail-closed。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { OFFICIAL_PUBLIC_FEED_ID, type PackageFeedTrustMode } from '@ginko/desktop-contracts'
import {
  parseRegistryObject,
  REGISTRY_V2,
  splitPackageKey,
  type PackageRegistry,
  type PackageRegistryEntry,
  type PackageRegistrySource,
} from './registry-parse'
import { isNotFound } from './utils'

export type { PackageRegistry, PackageRegistryEntry, PackageRegistrySource }

const registryLocks = new Map<string, Promise<unknown>>()

/** 按 packagesRoot 串行化 registry.json 读-改-写，杜绝并发写覆盖防降级序号或丢失条目。 */
export function withRegistryLock<T>(packagesRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(packagesRoot)
  const previous = registryLocks.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  registryLocks.set(key, settled)
  void settled.finally(() => {
    if (registryLocks.get(key) === settled) registryLocks.delete(key)
  })
  return run
}

/** 锁内重读最新 registry.json → 纯变换 → 若返回新对象则原子落盘。 */
export function mutatePackageRegistry(
  packagesRoot: string,
  updater: (current: PackageRegistry) => PackageRegistry | Promise<PackageRegistry>,
): Promise<PackageRegistry> {
  return withRegistryLock(packagesRoot, async () => {
    const current = await readPackageRegistry(packagesRoot)
    const next = await updater(current)
    if (next !== current) await writePackageRegistry(packagesRoot, next)
    return next
  })
}

export const PACKAGE_REGISTRY_FILE = 'registry.json'

export type PackageRegistryErrorCode = 'INVALID_REGISTRY' | 'IO_ERROR'

export class PackageRegistryError extends Error {
  readonly code: PackageRegistryErrorCode

  constructor(code: PackageRegistryErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PackageRegistryError'
    this.code = code
  }
}

export function emptyPackageRegistry(): PackageRegistry {
  return Object.freeze({
    version: REGISTRY_V2,
    lastCatalogSeq: 0,
    lastCatalogSeqByFeed: Object.freeze({}),
    activeVersions: Object.freeze({}),
    packages: Object.freeze({}),
  })
}

export async function readPackageRegistry(packagesRoot: string): Promise<PackageRegistry> {
  const registryPath = join(packagesRoot, PACKAGE_REGISTRY_FILE)
  let source: string
  try {
    source = await readFile(registryPath, 'utf8')
  } catch (error) {
    if (isNotFound(error)) return emptyPackageRegistry()
    throw new PackageRegistryError('IO_ERROR', `无法读取包注册表：${registryPath}`, { cause: error })
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    throw new PackageRegistryError('INVALID_REGISTRY', `包注册表不是合法 JSON：${registryPath}`, { cause: error })
  }
  return parseRegistryObject(parsed, (detail) => {
    throw new PackageRegistryError('INVALID_REGISTRY', `包注册表非法（${detail}）：${registryPath}`)
  })
}

export function registryEntryFor(registry: PackageRegistry, packageKey: string): PackageRegistryEntry | undefined {
  return Object.hasOwn(registry.packages, packageKey) ? registry.packages[packageKey] : undefined
}

export function activeVersionFor(registry: PackageRegistry, packageId: string): string | undefined {
  return Object.hasOwn(registry.activeVersions, packageId) ? registry.activeVersions[packageId] : undefined
}

export function activeRegistryEntryFor(registry: PackageRegistry, packageId: string): PackageRegistryEntry | undefined {
  const active = activeVersionFor(registry, packageId)
  if (active !== undefined) {
    const exact = registryEntryFor(registry, `${packageId}@${active}`)
    if (exact !== undefined) return exact
  }
  const prefix = `${packageId}@`
  for (const [key, entry] of Object.entries(registry.packages)) {
    if (key.startsWith(prefix)) return entry
  }
  return undefined
}

export function lastCatalogSeqForFeed(registry: PackageRegistry, feedId: string): number {
  if (Object.hasOwn(registry.lastCatalogSeqByFeed, feedId)) {
    return registry.lastCatalogSeqByFeed[feedId] ?? 0
  }
  return feedId === OFFICIAL_PUBLIC_FEED_ID ? registry.lastCatalogSeq : 0
}

export function recordPackageHash(
  packagesRoot: string,
  _registry: PackageRegistry,
  packageKey: string,
  hash: string,
  recordedAt: string,
  meta: {
    source?: PackageRegistrySource
    keyId?: string
    installedAt?: string
    feedId?: string
    trustMode?: PackageFeedTrustMode
    setActive?: boolean
  } = {},
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRoot, (current) => {
    const [id, version] = splitPackageKey(packageKey)
    const entry: PackageRegistryEntry = Object.freeze({
      hash,
      recordedAt,
      ...(meta.source === undefined ? {} : { source: meta.source }),
      ...(meta.keyId === undefined ? {} : { keyId: meta.keyId }),
      ...(meta.installedAt === undefined ? {} : { installedAt: meta.installedAt }),
      ...(meta.feedId === undefined ? {} : { feedId: meta.feedId }),
      ...(meta.trustMode === undefined ? {} : { trustMode: meta.trustMode }),
    })
    const activeVersions: Record<string, string> = { ...current.activeVersions }
    if (id !== undefined && version !== undefined && (meta.setActive === true || !Object.hasOwn(activeVersions, id))) {
      activeVersions[id] = version
    }
    return Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: current.lastCatalogSeq,
      lastCatalogSeqByFeed: current.lastCatalogSeqByFeed,
      activeVersions: Object.freeze(activeVersions),
      packages: Object.freeze({ ...current.packages, [packageKey]: entry }),
    })
  })
}

export function setActivePackageVersion(
  packagesRoot: string,
  _registry: PackageRegistry,
  packageId: string,
  version: string,
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRoot, (current) =>
    Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: current.lastCatalogSeq,
      lastCatalogSeqByFeed: current.lastCatalogSeqByFeed,
      activeVersions: Object.freeze({ ...current.activeVersions, [packageId]: version }),
      packages: current.packages,
    }),
  )
}

export function removePackageFromRegistry(
  packagesRoot: string,
  _registry: PackageRegistry,
  packageId: string,
  removedKeys?: readonly string[],
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRoot, (current) => {
    const activeVersions: Record<string, string> = { ...current.activeVersions }
    delete activeVersions[packageId]
    const packages: Record<string, PackageRegistryEntry> = { ...current.packages }
    if (removedKeys !== undefined) {
      for (const key of removedKeys) delete packages[key]
    } else {
      const prefix = `${packageId}@`
      for (const key of Object.keys(packages)) {
        if (key.startsWith(prefix)) delete packages[key]
      }
    }
    return Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: current.lastCatalogSeq,
      lastCatalogSeqByFeed: current.lastCatalogSeqByFeed,
      activeVersions: Object.freeze(activeVersions),
      packages: Object.freeze(packages),
    })
  })
}

export function recordCatalogSeq(
  packagesRoot: string,
  _registry: PackageRegistry,
  seq: number,
  feedId: string = OFFICIAL_PUBLIC_FEED_ID,
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRoot, (current) => {
    const prev = lastCatalogSeqForFeed(current, feedId)
    if (seq <= prev) return current
    const nextByFeed: Record<string, number> = { ...current.lastCatalogSeqByFeed, [feedId]: seq }
    return Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: feedId === OFFICIAL_PUBLIC_FEED_ID ? seq : current.lastCatalogSeq,
      lastCatalogSeqByFeed: Object.freeze(nextByFeed),
      activeVersions: current.activeVersions,
      packages: current.packages,
    })
  })
}

export async function writePackageRegistry(packagesRoot: string, registry: PackageRegistry): Promise<void> {
  const registryPath = join(packagesRoot, PACKAGE_REGISTRY_FILE)
  const tempPath = `${registryPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await mkdir(packagesRoot, { recursive: true })
    await writeFile(tempPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8')
    await rename(tempPath, registryPath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw new PackageRegistryError('IO_ERROR', `无法写入包注册表：${registryPath}`, { cause: error })
  }
}
