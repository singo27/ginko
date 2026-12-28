/**
 * 插件商店 `catalog.json` 严格校验器（fail-closed，`decisions/0064`、`0033` §2.2）。
 *
 * - 拒绝跨源绝对 URL、`..` 路径穿越、非法色板/分类、非法哈希或未知包 id；
 * - 支持 `author`、`access`、`peer*` 风险摘要字段；
 * - 仅允许 `access === 'private'` 橱窗条目声明 `versions: []`（保留可选顶层 `summary`），
 *   `public`（或缺省）条目 `versions` 仍必须非空。
 */
import {
  isValidPackageId,
  PACKAGE_ACCESS_MODES,
  PACKAGE_FEED_TRUST_MODES,
  PACKAGE_SEMVER_PATTERN,
  type PackageAccess,
  type PackageFeedTrustMode,
  type StoreCatalog,
  type StorePackageEntry,
  type StorePackageRiskSummary,
  type StoreRevokedEntry,
  type StoreVersionEntry,
} from '@ginko/desktop-contracts'
import { MAX_ARCHIVE_BYTES } from './archive'
import { parseOptionalAuthor, parseRiskSummary, parseStoreDisplay, requireNonEmptyString } from './catalog-fields'
import { isRecord } from './utils'

const ACCESS_SET: ReadonlySet<string> = new Set(PACKAGE_ACCESS_MODES)
const TRUST_MODE_SET: ReadonlySet<string> = new Set(PACKAGE_FEED_TRUST_MODES)
const SHA256_HEX = /^[0-9a-f]{64}$/

export class CatalogValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CatalogValidationError'
  }
}

function fail(message: string): never {
  throw new CatalogValidationError(message)
}

/** 校验远程相对路径（禁止协议、前导 `/`、反斜杠或 `..` 穿越）。 */
export function assertSafeRelativeAssetPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') fail(`${field} 必须是非空相对路径`)
  if (
    value.startsWith('/') ||
    value.includes('://') ||
    value.includes('\\') ||
    value.includes('\0') ||
    value.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    fail(`${field} 含非法路径或跨源 URL：${value}`)
  }
  return value
}

/** 解析并强校验 `catalog.json` 对象。 */
export function parseStoreCatalog(raw: unknown): StoreCatalog {
  if (!isRecord(raw)) fail('catalog.json 顶层必须是对象')
  if (raw['schemaVersion'] !== 1) fail('catalog.schemaVersion 必须为 1')

  const seq = raw['seq']
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) fail('catalog.seq 必须是非负整数')
  const publishedAt = requireNonEmptyString(raw['publishedAt'], 'catalog.publishedAt', fail)
  const rawPackages = raw['packages']
  if (!Array.isArray(rawPackages)) fail('catalog.packages 必须是数组')

  const seenIds = new Set<string>()
  const packages: StorePackageEntry[] = []
  for (const [index, entry] of rawPackages.entries()) {
    const parsed = parseStorePackageEntry(entry, `packages[${index}]`)
    if (seenIds.has(parsed.id)) fail(`catalog 含重复包 id：${parsed.id}`)
    seenIds.add(parsed.id)
    packages.push(parsed)
  }

  const rawRevoked = raw['revoked']
  let revoked: StoreRevokedEntry[] | undefined
  if (rawRevoked !== undefined) {
    if (!Array.isArray(rawRevoked)) fail('catalog.revoked 必须是数组')
    revoked = []
    const seenRevokedKeys = new Set<string>()
    for (const [index, item] of rawRevoked.entries()) {
      const parsed = parseStoreRevokedEntry(item, `revoked[${index}]`)
      const key = `${parsed.id}@${parsed.version ?? '*'}`
      if (seenRevokedKeys.has(key)) fail(`catalog.revoked 含重复吊销项：${key}`)
      seenRevokedKeys.add(key)
      revoked.push(parsed)
    }
  }

  return {
    schemaVersion: 1,
    seq,
    publishedAt,
    packages,
    ...(revoked === undefined ? {} : { revoked }),
  }
}

function parseStoreRevokedEntry(raw: unknown, where: string): StoreRevokedEntry {
  if (!isRecord(raw)) fail(`${where} 必须是对象`)
  const id = requireNonEmptyString(raw['id'], `${where}.id`, fail)
  if (!isValidPackageId(id)) fail(`${where}.id 非法：${id}`)
  const rawVersion = raw['version']
  let version: string | undefined
  if (rawVersion !== undefined) {
    if (typeof rawVersion !== 'string' || !PACKAGE_SEMVER_PATTERN.test(rawVersion)) {
      fail(`${where}.version 必须是合法 semver`)
    }
    version = rawVersion
  }
  const reason = requireNonEmptyString(raw['reason'], `${where}.reason`, fail)
  const revokedAt = requireNonEmptyString(raw['revokedAt'], `${where}.revokedAt`, fail)
  return {
    id,
    ...(version === undefined ? {} : { version }),
    reason,
    revokedAt,
  }
}

function parseStorePackageEntry(raw: unknown, where: string): StorePackageEntry {
  if (!isRecord(raw)) fail(`${where} 必须是对象`)
  const id = requireNonEmptyString(raw['id'], `${where}.id`, fail)
  if (!isValidPackageId(id)) fail(`${where}.id 非法：${id}`)
  const kind = raw['kind']
  if (kind !== 'platform' && kind !== 'domain') fail(`${where}.kind 必须为 platform 或 domain`)
  const latest = requireNonEmptyString(raw['latest'], `${where}.latest`, fail)
  if (!PACKAGE_SEMVER_PATTERN.test(latest)) fail(`${where}.latest 必须是合法 semver：${latest}`)

  let access: PackageAccess | undefined
  if (raw['access'] !== undefined) {
    if (typeof raw['access'] !== 'string' || !ACCESS_SET.has(raw['access'])) {
      fail(`${where}.access 必须为 public 或 private`)
    }
    access = raw['access'] as PackageAccess
  }
  const author = parseOptionalAuthor(raw['author'], where, fail)
  const feedId = raw['feedId'] === undefined ? undefined : requireNonEmptyString(raw['feedId'], `${where}.feedId`, fail)
  let trustMode: PackageFeedTrustMode | undefined
  if (raw['trustMode'] !== undefined) {
    if (typeof raw['trustMode'] !== 'string' || !TRUST_MODE_SET.has(raw['trustMode'])) {
      fail(`${where}.trustMode 非法`)
    }
    trustMode = raw['trustMode'] as PackageFeedTrustMode
  }

  const display = parseStoreDisplay(raw['display'], where, fail)
  const rawVersions = raw['versions']
  if (!Array.isArray(rawVersions)) fail(`${where}.versions 必须是数组`)
  const isPrivateShowcase = access === 'private' && rawVersions.length === 0
  if (rawVersions.length === 0 && !isPrivateShowcase) fail(`${where}.versions 必须是非空数组`)

  const seenVersions = new Set<string>()
  const versions: StoreVersionEntry[] = rawVersions.map((entry, idx) => {
    const parsed = parseStoreVersionEntry(entry, `${where}.versions[${idx}]`)
    if (seenVersions.has(parsed.version)) fail(`${where}.versions 含重复版本：${parsed.version}`)
    seenVersions.add(parsed.version)
    return parsed
  })

  const topSummary =
    raw['summary'] === undefined ? undefined : parseRiskSummary(raw['summary'], `${where}.summary`, fail)

  const entry: StorePackageEntry & { summary?: StorePackageRiskSummary } = {
    id,
    kind,
    latest,
    ...(author === undefined ? {} : { author }),
    ...(access === undefined ? {} : { access }),
    ...(feedId === undefined ? {} : { feedId }),
    ...(trustMode === undefined ? {} : { trustMode }),
    display,
    ...(topSummary === undefined ? {} : { summary: topSummary }),
    versions,
  }
  return entry
}

function parseStoreVersionEntry(raw: unknown, where: string): StoreVersionEntry {
  if (!isRecord(raw)) fail(`${where} 必须是对象`)
  const version = requireNonEmptyString(raw['version'], `${where}.version`, fail)
  if (!PACKAGE_SEMVER_PATTERN.test(version)) fail(`${where}.version 非法：${version}`)
  if (raw['sdk'] !== 1) fail(`${where}.sdk 必须为 1`)
  const minAppVersion = raw['minAppVersion']
  if (
    minAppVersion !== undefined &&
    (typeof minAppVersion !== 'string' || !PACKAGE_SEMVER_PATTERN.test(minAppVersion))
  ) {
    fail(`${where}.minAppVersion 非法`)
  }
  const publishedAt = requireNonEmptyString(raw['publishedAt'], `${where}.publishedAt`, fail)
  const changelog = typeof raw['changelog'] === 'string' ? raw['changelog'] : ''
  const artifactUrl = assertSafeRelativeAssetPath(raw['artifactUrl'], `${where}.artifactUrl`)
  const metaUrl = assertSafeRelativeAssetPath(raw['metaUrl'], `${where}.metaUrl`)
  const sizeBytes = raw['sizeBytes']
  if (
    typeof sizeBytes !== 'number' ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > MAX_ARCHIVE_BYTES
  ) {
    fail(`${where}.sizeBytes 非法或超出上限`)
  }
  const archiveSha256 = requireSha256(raw['archiveSha256'], `${where}.archiveSha256`)
  const dirSha256 = requireSha256(raw['dirSha256'], `${where}.dirSha256`)
  const summary = parseRiskSummary(raw['summary'], `${where}.summary`, fail)

  return {
    version,
    sdk: 1,
    ...(minAppVersion === undefined ? {} : { minAppVersion }),
    publishedAt,
    changelog,
    artifactUrl,
    metaUrl,
    sizeBytes,
    archiveSha256,
    dirSha256,
    summary,
  }
}

function requireSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX.test(value)) fail(`${field} 必须是 64 位小写 hex`)
  return value
}
