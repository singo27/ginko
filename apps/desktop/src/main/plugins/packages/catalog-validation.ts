/**
 * 官方商店 `catalog.json` 严格校验器（fail-closed，`decisions/0064`）。
 *
 * 拒绝任何跨源绝对 URL、`..` 路径穿越、非法色板/分类、非法哈希或未知包 id。
 */
import {
  isValidPackageId,
  PACKAGE_ACCENTS,
  PACKAGE_CATEGORIES,
  PACKAGE_SEMVER_PATTERN,
  SCRIPT_PERMISSIONS,
  type PackageAccent,
  type PackageCategory,
  type ScriptPermission,
  type StoreCatalog,
  type StorePackageEntry,
  type StoreRevokedEntry,
  type StoreVersionEntry,
} from '@ginko/contracts'
import { MAX_ARCHIVE_BYTES } from './archive'
import { isRecord } from './utils'

const ACCENT_SET: ReadonlySet<string> = new Set(PACKAGE_ACCENTS)
const CATEGORY_SET: ReadonlySet<string> = new Set(PACKAGE_CATEGORIES)
const PERMISSION_SET: ReadonlySet<string> = new Set(SCRIPT_PERMISSIONS)
const SHA256_HEX = /^[0-9a-f]{64}$/

export class CatalogValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CatalogValidationError'
  }
}

/** 校验远程相对路径（禁止协议、前导 `/`、反斜杠或 `..` 穿越）。 */
export function assertSafeRelativeAssetPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CatalogValidationError(`${field} 必须是非空相对路径`)
  }
  if (
    value.startsWith('/') ||
    value.includes('://') ||
    value.includes('\\') ||
    value.includes('\0') ||
    value.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new CatalogValidationError(`${field} 含非法路径或跨源 URL：${value}`)
  }
  return value
}

/** 解析并强校验 `catalog.json` 对象。 */
export function parseStoreCatalog(raw: unknown): StoreCatalog {
  if (!isRecord(raw)) throw new CatalogValidationError('catalog.json 顶层必须是对象')
  if (raw['schemaVersion'] !== 1) throw new CatalogValidationError('catalog.schemaVersion 必须为 1')

  const seq = raw['seq']
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
    throw new CatalogValidationError('catalog.seq 必须是非负整数')
  }
  const publishedAt = requireNonEmptyString(raw['publishedAt'], 'catalog.publishedAt')
  const rawPackages = raw['packages']
  if (!Array.isArray(rawPackages)) throw new CatalogValidationError('catalog.packages 必须是数组')

  const seenIds = new Set<string>()
  const packages: StorePackageEntry[] = []
  for (const [index, entry] of rawPackages.entries()) {
    const parsed = parseStorePackageEntry(entry, `packages[${index}]`)
    if (seenIds.has(parsed.id)) throw new CatalogValidationError(`catalog 含重复包 id：${parsed.id}`)
    seenIds.add(parsed.id)
    packages.push(parsed)
  }

  const rawRevoked = raw['revoked']
  let revoked: StoreRevokedEntry[] | undefined
  if (rawRevoked !== undefined) {
    if (!Array.isArray(rawRevoked)) throw new CatalogValidationError('catalog.revoked 必须是数组')
    revoked = []
    const seenRevokedKeys = new Set<string>()
    for (const [index, item] of rawRevoked.entries()) {
      const parsed = parseStoreRevokedEntry(item, `revoked[${index}]`)
      const key = `${parsed.id}@${parsed.version ?? '*'}`
      if (seenRevokedKeys.has(key)) throw new CatalogValidationError(`catalog.revoked 含重复吊销项：${key}`)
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
  if (!isRecord(raw)) throw new CatalogValidationError(`${where} 必须是对象`)
  const id = requireNonEmptyString(raw['id'], `${where}.id`)
  if (!isValidPackageId(id)) throw new CatalogValidationError(`${where}.id 非法：${id}`)
  const rawVersion = raw['version']
  let version: string | undefined
  if (rawVersion !== undefined) {
    if (typeof rawVersion !== 'string' || !PACKAGE_SEMVER_PATTERN.test(rawVersion)) {
      throw new CatalogValidationError(`${where}.version 必须是合法 semver`)
    }
    version = rawVersion
  }
  const reason = requireNonEmptyString(raw['reason'], `${where}.reason`)
  const revokedAt = requireNonEmptyString(raw['revokedAt'], `${where}.revokedAt`)
  return {
    id,
    ...(version === undefined ? {} : { version }),
    reason,
    revokedAt,
  }
}

function parseStorePackageEntry(raw: unknown, where: string): StorePackageEntry {
  if (!isRecord(raw)) throw new CatalogValidationError(`${where} 必须是对象`)
  const id = requireNonEmptyString(raw['id'], `${where}.id`)
  if (!isValidPackageId(id)) throw new CatalogValidationError(`${where}.id 非法：${id}`)
  const kind = raw['kind']
  if (kind !== 'platform' && kind !== 'domain') {
    throw new CatalogValidationError(`${where}.kind 必须为 platform 或 domain`)
  }
  const latest = requireNonEmptyString(raw['latest'], `${where}.latest`)
  if (!PACKAGE_SEMVER_PATTERN.test(latest)) {
    throw new CatalogValidationError(`${where}.latest 必须是合法 semver：${latest}`)
  }

  const rawDisplay = raw['display']
  if (!isRecord(rawDisplay)) throw new CatalogValidationError(`${where}.display 必须是对象`)
  const name = requireNonEmptyString(rawDisplay['name'], `${where}.display.name`)
  const shortBadge = requireNonEmptyString(rawDisplay['shortBadge'], `${where}.display.shortBadge`)
  if ([...shortBadge].length > 4) throw new CatalogValidationError(`${where}.display.shortBadge 最多 4 字`)
  const rawAccent = rawDisplay['accent']
  if (typeof rawAccent !== 'string' || !ACCENT_SET.has(rawAccent)) {
    throw new CatalogValidationError(`${where}.display.accent 非法`)
  }
  const description = requireNonEmptyString(rawDisplay['description'], `${where}.display.description`)
  const rawCategory = rawDisplay['category'] ?? 'ecommerce'
  if (typeof rawCategory !== 'string' || !CATEGORY_SET.has(rawCategory)) {
    throw new CatalogValidationError(`${where}.display.category 非法`)
  }
  const rawComingSoon = rawDisplay['comingSoon']
  if (rawComingSoon !== undefined && typeof rawComingSoon !== 'boolean') {
    throw new CatalogValidationError(`${where}.display.comingSoon 必须是布尔值`)
  }
  const rawPortals = rawDisplay['portals']
  if (!Array.isArray(rawPortals)) throw new CatalogValidationError(`${where}.display.portals 必须是数组`)
  const portals = rawPortals.map((item, idx) => {
    const pWhere = `${where}.display.portals[${idx}]`
    if (!isRecord(item)) throw new CatalogValidationError(`${pWhere} 必须是对象`)
    const pName = requireNonEmptyString(item['name'], `${pWhere}.name`)
    const pDesc = requireNonEmptyString(item['desc'], `${pWhere}.desc`)
    const pUrl = requireNonEmptyString(item['url'], `${pWhere}.url`)
    let parsedUrl: URL
    try {
      parsedUrl = new URL(pUrl)
    } catch {
      throw new CatalogValidationError(`${pWhere}.url 不可解析：${pUrl}`)
    }
    const localhost = parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1'
    if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && localhost)) {
      throw new CatalogValidationError(`${pWhere}.url 必须为 https://：${pUrl}`)
    }
    return { name: pName, desc: pDesc, url: pUrl }
  })

  const rawScripts = rawDisplay['scripts']
  const scripts = Array.isArray(rawScripts)
    ? rawScripts.map((item, idx) => {
        const sWhere = `${where}.display.scripts[${idx}]`
        if (!isRecord(item)) throw new CatalogValidationError(`${sWhere} 必须是对象`)
        return {
          name: requireNonEmptyString(item['name'], `${sWhere}.name`),
          detail: requireNonEmptyString(item['detail'], `${sWhere}.detail`),
        }
      })
    : undefined

  const rawVersions = raw['versions']
  if (!Array.isArray(rawVersions) || rawVersions.length === 0) {
    throw new CatalogValidationError(`${where}.versions 必须是非空数组`)
  }
  const seenVersions = new Set<string>()
  const versions: StoreVersionEntry[] = rawVersions.map((entry, idx) => {
    const parsed = parseStoreVersionEntry(entry, `${where}.versions[${idx}]`)
    if (seenVersions.has(parsed.version)) {
      throw new CatalogValidationError(`${where}.versions 含重复版本：${parsed.version}`)
    }
    seenVersions.add(parsed.version)
    return parsed
  })

  return {
    id,
    kind,
    latest,
    display: {
      name,
      shortBadge,
      accent: rawAccent as PackageAccent,
      description,
      category: rawCategory as PackageCategory,
      ...(rawComingSoon === true ? { comingSoon: true } : {}),
      portals,
      ...(scripts === undefined ? {} : { scripts }),
    },
    versions,
  }
}

function parseStoreVersionEntry(raw: unknown, where: string): StoreVersionEntry {
  if (!isRecord(raw)) throw new CatalogValidationError(`${where} 必须是对象`)
  const version = requireNonEmptyString(raw['version'], `${where}.version`)
  if (!PACKAGE_SEMVER_PATTERN.test(version)) throw new CatalogValidationError(`${where}.version 非法：${version}`)
  if (raw['sdk'] !== 1) throw new CatalogValidationError(`${where}.sdk 必须为 1`)
  const minAppVersion = raw['minAppVersion']
  if (
    minAppVersion !== undefined &&
    (typeof minAppVersion !== 'string' || !PACKAGE_SEMVER_PATTERN.test(minAppVersion))
  ) {
    throw new CatalogValidationError(`${where}.minAppVersion 非法`)
  }
  const publishedAt = requireNonEmptyString(raw['publishedAt'], `${where}.publishedAt`)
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
    throw new CatalogValidationError(`${where}.sizeBytes 非法或超出上限`)
  }
  const archiveSha256 = requireSha256(raw['archiveSha256'], `${where}.archiveSha256`)
  const dirSha256 = requireSha256(raw['dirSha256'], `${where}.dirSha256`)

  const rawSummary = raw['summary']
  if (!isRecord(rawSummary)) throw new CatalogValidationError(`${where}.summary 必须是对象`)
  const origins = requireStringArray(rawSummary['origins'], `${where}.summary.origins`)
  const rawPerms = requireStringArray(rawSummary['permissions'], `${where}.summary.permissions`)
  const permissions: ScriptPermission[] = rawPerms.map((p) => {
    if (!PERMISSION_SET.has(p)) throw new CatalogValidationError(`${where}.summary.permissions 含非法权限：${p}`)
    return p as ScriptPermission
  })
  const downloadHosts = requireStringArray(rawSummary['downloadHosts'] ?? [], `${where}.summary.downloadHosts`)
  const writeActions = requireStringArray(rawSummary['writeActions'] ?? [], `${where}.summary.writeActions`)
  const hasAdapterJs = rawSummary['hasAdapterJs'] === true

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
    summary: { origins, permissions, downloadHosts, writeActions, hasAdapterJs },
  }
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CatalogValidationError(`${field} 必须是非空字符串`)
  }
  return value
}

function requireSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX.test(value)) {
    throw new CatalogValidationError(`${field} 必须是 64 位小写 hex`)
  }
  return value
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new CatalogValidationError(`${field} 必须是字符串数组`)
  }
  return [...value]
}
