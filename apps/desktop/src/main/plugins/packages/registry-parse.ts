/**
 * `registry.json` v1/v2 严格解析器（从 `registry.ts` 拆出，守单文件 ≤350 行）。
 */
import {
  compareSemver,
  isValidPackageId,
  OFFICIAL_PUBLIC_FEED_ID,
  PACKAGE_FEED_TRUST_MODES,
  PACKAGE_SEMVER_PATTERN,
  type PackageFeedTrustMode,
} from '@ginko/desktop-contracts'
import { isRecord } from './utils'

export type PackageRegistrySource = 'official-store' | 'local'
export type PackageRegistryEntry = {
  hash: string
  recordedAt: string
  source?: PackageRegistrySource
  keyId?: string
  installedAt?: string
  feedId?: string
  trustMode?: PackageFeedTrustMode
}
export type PackageRegistry = {
  version: 2
  lastCatalogSeq: number
  lastCatalogSeqByFeed: Readonly<Record<string, number>>
  activeVersions: Readonly<Record<string, string>>
  packages: Readonly<Record<string, PackageRegistryEntry>>
}

export const REGISTRY_V1 = 1
export const REGISTRY_V2 = 2

const REGISTRY_V1_TOP_FIELDS: ReadonlySet<string> = new Set(['version', 'packages'])
const REGISTRY_V2_TOP_FIELDS: ReadonlySet<string> = new Set([
  'version',
  'lastCatalogSeq',
  'lastCatalogSeqByFeed',
  'activeVersions',
  'packages',
])
const REGISTRY_V1_ENTRY_FIELDS: ReadonlySet<string> = new Set(['hash', 'recordedAt'])
const REGISTRY_V2_ENTRY_FIELDS: ReadonlySet<string> = new Set([
  'hash',
  'recordedAt',
  'source',
  'keyId',
  'installedAt',
  'feedId',
  'trustMode',
])
const TRUST_MODE_SET: ReadonlySet<string> = new Set(PACKAGE_FEED_TRUST_MODES)
const SHA256_PATTERN = /^[0-9a-f]{64}$/

export function splitPackageKey(key: string): [string | undefined, string | undefined] {
  const at = key.indexOf('@')
  if (at <= 0 || at === key.length - 1) return [undefined, undefined]
  return [key.slice(0, at), key.slice(at + 1)]
}

function requireNonEmptyString(val: unknown, detail: string, fail: (detail: string) => never): string {
  if (typeof val !== 'string' || val.trim().length === 0) fail(detail)
  return val
}

function parseEntry(
  key: string,
  rawEntry: unknown,
  allowedEntry: ReadonlySet<string>,
  fail: (detail: string) => never,
): PackageRegistryEntry {
  if (!isRecord(rawEntry)) fail(`包记录 ${key} 必须是对象`)
  for (const field of Object.keys(rawEntry)) {
    if (!allowedEntry.has(field)) fail(`包记录 ${key} 含未知字段 ${field}`)
  }
  const hash = rawEntry['hash']
  if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) {
    fail(`包记录 ${key} 的 hash 必须是 64 位小写 hex`)
  }
  const recordedAt = requireNonEmptyString(rawEntry['recordedAt'], `包记录 ${key} 的 recordedAt 必须是非空字符串`, fail)
  let source: PackageRegistrySource | undefined
  if (rawEntry['source'] !== undefined) {
    if (rawEntry['source'] !== 'official-store' && rawEntry['source'] !== 'local') {
      fail(`包记录 ${key} 的 source 必须为 official-store 或 local`)
    }
    source = rawEntry['source']
  }
  const keyId =
    rawEntry['keyId'] === undefined
      ? undefined
      : requireNonEmptyString(rawEntry['keyId'], `包记录 ${key} 的 keyId 必须是非空字符串`, fail)
  const installedAt =
    rawEntry['installedAt'] === undefined
      ? undefined
      : requireNonEmptyString(rawEntry['installedAt'], `包记录 ${key} 的 installedAt 必须是非空字符串`, fail)
  const feedId =
    rawEntry['feedId'] === undefined
      ? undefined
      : requireNonEmptyString(rawEntry['feedId'], `包记录 ${key} 的 feedId 必须是非空字符串`, fail)
  let trustMode: PackageFeedTrustMode | undefined
  if (rawEntry['trustMode'] !== undefined) {
    if (typeof rawEntry['trustMode'] !== 'string' || !TRUST_MODE_SET.has(rawEntry['trustMode'])) {
      fail(`包记录 ${key} 的 trustMode 非法`)
    }
    trustMode = rawEntry['trustMode'] as PackageFeedTrustMode
  }
  return Object.freeze({
    hash,
    recordedAt,
    ...(source === undefined ? {} : { source }),
    ...(keyId === undefined ? {} : { keyId }),
    ...(installedAt === undefined ? {} : { installedAt }),
    ...(feedId === undefined ? {} : { feedId }),
    ...(trustMode === undefined ? {} : { trustMode }),
  })
}

export function parseRegistryObject(parsed: unknown, fail: (detail: string) => never): PackageRegistry {
  if (!isRecord(parsed)) fail('顶层必须是对象')
  const version = parsed['version']
  if (version !== REGISTRY_V1 && version !== REGISTRY_V2) {
    fail(`version 必须为 ${REGISTRY_V1} 或 ${REGISTRY_V2}`)
  }
  const allowedTop = version === REGISTRY_V1 ? REGISTRY_V1_TOP_FIELDS : REGISTRY_V2_TOP_FIELDS
  for (const key of Object.keys(parsed)) {
    if (!allowedTop.has(key)) fail(`未知字段 ${key}`)
  }
  const packagesValue = parsed['packages']
  if (!isRecord(packagesValue)) fail('packages 必须是 { "id@version": 记录 } 对象')

  const allowedEntry = version === REGISTRY_V1 ? REGISTRY_V1_ENTRY_FIELDS : REGISTRY_V2_ENTRY_FIELDS
  const packages: Record<string, PackageRegistryEntry> = {}
  const highestById = new Map<string, string>()

  for (const [key, rawEntry] of Object.entries(packagesValue)) {
    if (key.trim().length === 0 || !key.includes('@')) fail(`包记录键必须形如 id@version：${key}`)
    packages[key] = parseEntry(key, rawEntry, allowedEntry, fail)
    const [id, ver] = splitPackageKey(key)
    if (id !== undefined && ver !== undefined && PACKAGE_SEMVER_PATTERN.test(ver)) {
      const current = highestById.get(id)
      if (current === undefined || compareSemver(ver, current) > 0) highestById.set(id, ver)
    }
  }

  if (version === REGISTRY_V1) {
    const migratedActive: Record<string, string> = {}
    for (const [id, ver] of highestById) migratedActive[id] = ver
    return Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: 0,
      lastCatalogSeqByFeed: Object.freeze({}),
      activeVersions: Object.freeze(migratedActive),
      packages: Object.freeze(packages),
    })
  }

  const rawSeq = parsed['lastCatalogSeq']
  const rawSeqByFeed = parsed['lastCatalogSeqByFeed']
  if (rawSeq !== undefined && (typeof rawSeq !== 'number' || !Number.isInteger(rawSeq) || rawSeq < 0)) {
    fail('lastCatalogSeq 必须是非负整数')
  }
  if (rawSeq === undefined && rawSeqByFeed === undefined) {
    fail('lastCatalogSeq 与 lastCatalogSeqByFeed 不能同时缺失')
  }
  const seqByFeed: Record<string, number> = {}
  if (rawSeqByFeed !== undefined) {
    if (!isRecord(rawSeqByFeed)) fail('lastCatalogSeqByFeed 必须是对象')
    for (const [fId, fSeq] of Object.entries(rawSeqByFeed)) {
      if (fId.trim() === '' || typeof fSeq !== 'number' || !Number.isInteger(fSeq) || fSeq < 0) {
        fail(`lastCatalogSeqByFeed.${fId} 必须是非负整数`)
      }
      seqByFeed[fId] = fSeq
    }
  }
  if (typeof rawSeq === 'number' && rawSeq > 0) {
    seqByFeed[OFFICIAL_PUBLIC_FEED_ID] = Math.max(seqByFeed[OFFICIAL_PUBLIC_FEED_ID] ?? 0, rawSeq)
  }
  const resolvedOfficialSeq = seqByFeed[OFFICIAL_PUBLIC_FEED_ID] ?? (typeof rawSeq === 'number' ? rawSeq : 0)

  const rawActive = parsed['activeVersions']
  if (!isRecord(rawActive)) fail('activeVersions 必须是 { id: version } 对象')
  const activeVersions: Record<string, string> = {}
  for (const [pkgId, pkgVer] of Object.entries(rawActive)) {
    if (!isValidPackageId(pkgId)) fail(`activeVersions 含非法包 id：${pkgId}`)
    if (typeof pkgVer !== 'string' || !PACKAGE_SEMVER_PATTERN.test(pkgVer)) {
      fail(`activeVersions.${pkgId} 必须是合法 semver`)
    }
    activeVersions[pkgId] = pkgVer
  }

  return Object.freeze({
    version: REGISTRY_V2,
    lastCatalogSeq: resolvedOfficialSeq,
    lastCatalogSeqByFeed: Object.freeze(seqByFeed),
    activeVersions: Object.freeze(activeVersions),
    packages: Object.freeze(packages),
  })
}
