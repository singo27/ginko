/**
 * 商店目录字段解析辅助（从 `catalog-validation.ts` 拆出，守单文件 ≤350 行）。
 */
import {
  isValidPackageId,
  PACKAGE_ACCENTS,
  PACKAGE_CATEGORIES,
  SCRIPT_PERMISSIONS,
  type PackageAccent,
  type PackageCategory,
  type PlatformPackageAuthor,
  type ScriptPermission,
  type StorePackageEntry,
  type StorePackageRiskSummary,
} from '@ginko/desktop-contracts'
import { isRecord } from './utils'

const ACCENT_SET: ReadonlySet<string> = new Set(PACKAGE_ACCENTS)
const CATEGORY_SET: ReadonlySet<string> = new Set(PACKAGE_CATEGORIES)
const PERMISSION_SET: ReadonlySet<string> = new Set(SCRIPT_PERMISSIONS)
const AUTHOR_FIELDS: ReadonlySet<string> = new Set(['id', 'name', 'contact', 'url'])
const AUTHOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const PEER_TOOL_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/
const PEER_SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

export type FailCatalogValidation = (message: string) => never

export function requireNonEmptyString(value: unknown, field: string, fail: FailCatalogValidation): string {
  if (typeof value !== 'string' || value.trim() === '') fail(`${field} 必须是非空字符串`)
  return value
}

export function requireStringArray(value: unknown, field: string, fail: FailCatalogValidation): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) fail(`${field} 必须是字符串数组`)
  return [...value]
}

export function parseOptionalAuthor(
  raw: unknown,
  where: string,
  fail: FailCatalogValidation,
): PlatformPackageAuthor | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) fail(`${where}.author 必须是对象`)
  for (const key of Object.keys(raw)) {
    if (!AUTHOR_FIELDS.has(key)) fail(`${where}.author 含未知字段：${key}`)
  }
  const id = requireNonEmptyString(raw['id'], `${where}.author.id`, fail).trim()
  if (!AUTHOR_ID_PATTERN.test(id) || id.includes('..')) fail(`${where}.author.id 非法：${id}`)
  const name = requireNonEmptyString(raw['name'], `${where}.author.name`, fail).trim()
  if ([...name].length > 128) fail(`${where}.author.name 过长`)

  let contact: string | undefined
  if (raw['contact'] !== undefined) {
    const c = requireNonEmptyString(raw['contact'], `${where}.author.contact`, fail).trim()
    if ([...c].length > 256 || /[\0\r\n]/.test(c)) fail(`${where}.author.contact 非法`)
    contact = c
  }
  let url: string | undefined
  if (raw['url'] !== undefined) {
    const u = requireNonEmptyString(raw['url'], `${where}.author.url`, fail).trim()
    let parsed: URL
    try {
      parsed = new URL(u)
    } catch {
      fail(`${where}.author.url 不可解析：${u}`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'mailto:') {
      fail(`${where}.author.url 协议非法：${u}`)
    }
    url = u
  }
  return {
    id,
    name,
    ...(contact === undefined ? {} : { contact }),
    ...(url === undefined ? {} : { url }),
  }
}

export function parseStoreDisplay(
  rawDisplay: unknown,
  where: string,
  fail: FailCatalogValidation,
): StorePackageEntry['display'] {
  if (!isRecord(rawDisplay)) fail(`${where}.display 必须是对象`)
  const name = requireNonEmptyString(rawDisplay['name'], `${where}.display.name`, fail)
  const shortBadge = requireNonEmptyString(rawDisplay['shortBadge'], `${where}.display.shortBadge`, fail)
  if ([...shortBadge].length > 4) fail(`${where}.display.shortBadge 最多 4 字`)
  const rawAccent = rawDisplay['accent']
  if (typeof rawAccent !== 'string' || !ACCENT_SET.has(rawAccent)) fail(`${where}.display.accent 非法`)
  const description = requireNonEmptyString(rawDisplay['description'], `${where}.display.description`, fail)
  const rawCategory = rawDisplay['category'] ?? 'ecommerce'
  if (typeof rawCategory !== 'string' || !CATEGORY_SET.has(rawCategory)) fail(`${where}.display.category 非法`)
  const rawComingSoon = rawDisplay['comingSoon']
  if (rawComingSoon !== undefined && typeof rawComingSoon !== 'boolean') {
    fail(`${where}.display.comingSoon 必须是布尔值`)
  }
  const rawPortals = rawDisplay['portals']
  if (!Array.isArray(rawPortals)) fail(`${where}.display.portals 必须是数组`)
  const portals = rawPortals.map((item, idx) => {
    const pWhere = `${where}.display.portals[${idx}]`
    if (!isRecord(item)) fail(`${pWhere} 必须是对象`)
    const pName = requireNonEmptyString(item['name'], `${pWhere}.name`, fail)
    const pDesc = requireNonEmptyString(item['desc'], `${pWhere}.desc`, fail)
    const pUrl = requireNonEmptyString(item['url'], `${pWhere}.url`, fail)
    let parsedUrl: URL
    try {
      parsedUrl = new URL(pUrl)
    } catch {
      fail(`${pWhere}.url 不可解析：${pUrl}`)
    }
    const localhost = parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1'
    if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && localhost)) {
      fail(`${pWhere}.url 必须为 https://：${pUrl}`)
    }
    return { name: pName, desc: pDesc, url: pUrl }
  })
  const rawScripts = rawDisplay['scripts']
  const scripts = Array.isArray(rawScripts)
    ? rawScripts.map((item, idx) => {
        const sWhere = `${where}.display.scripts[${idx}]`
        if (!isRecord(item)) fail(`${sWhere} 必须是对象`)
        return {
          name: requireNonEmptyString(item['name'], `${sWhere}.name`, fail),
          detail: requireNonEmptyString(item['detail'], `${sWhere}.detail`, fail),
        }
      })
    : undefined

  return {
    name,
    shortBadge,
    accent: rawAccent as PackageAccent,
    description,
    category: rawCategory as PackageCategory,
    ...(rawComingSoon === true ? { comingSoon: true } : {}),
    portals,
    ...(scripts === undefined ? {} : { scripts }),
  }
}

export function parseRiskSummary(
  rawSummary: unknown,
  where: string,
  fail: FailCatalogValidation,
): StorePackageRiskSummary {
  if (!isRecord(rawSummary)) fail(`${where} 必须是对象`)
  const origins = requireStringArray(rawSummary['origins'], `${where}.origins`, fail)
  const rawPerms = requireStringArray(rawSummary['permissions'], `${where}.permissions`, fail)
  const permissions: ScriptPermission[] = rawPerms.map((p) => {
    if (!PERMISSION_SET.has(p)) fail(`${where}.permissions 含非法权限：${p}`)
    return p as ScriptPermission
  })
  const downloadHosts = requireStringArray(rawSummary['downloadHosts'] ?? [], `${where}.downloadHosts`, fail)
  const writeActions = requireStringArray(rawSummary['writeActions'] ?? [], `${where}.writeActions`, fail)
  const hasAdapterJs = rawSummary['hasAdapterJs'] === true

  let peerAccessTarget: string | undefined
  if (rawSummary['peerAccessTarget'] !== undefined) {
    const t = requireNonEmptyString(rawSummary['peerAccessTarget'], `${where}.peerAccessTarget`, fail)
    if (!isValidPackageId(t)) fail(`${where}.peerAccessTarget 非法：${t}`)
    peerAccessTarget = t
  }
  const peerTools = parsePatternList(rawSummary['peerTools'], `${where}.peerTools`, PEER_TOOL_PATTERN, fail)
  const peerBindingScopes = parsePatternList(
    rawSummary['peerBindingScopes'],
    `${where}.peerBindingScopes`,
    PEER_SCOPE_PATTERN,
    fail,
  )
  const peerExports = parsePatternList(rawSummary['peerExports'], `${where}.peerExports`, PEER_TOOL_PATTERN, fail)

  return {
    origins,
    permissions,
    downloadHosts,
    writeActions,
    hasAdapterJs,
    ...(peerAccessTarget === undefined ? {} : { peerAccessTarget }),
    ...(peerTools === undefined ? {} : { peerTools }),
    ...(peerBindingScopes === undefined ? {} : { peerBindingScopes }),
    ...(peerExports === undefined ? {} : { peerExports }),
  }
}

function parsePatternList(
  raw: unknown,
  field: string,
  pattern: RegExp,
  fail: FailCatalogValidation,
): string[] | undefined {
  if (raw === undefined) return undefined
  const items = requireStringArray(raw, field, fail)
  for (const item of items) {
    if (!pattern.test(item)) fail(`${field} 含非法标识符：${item}`)
  }
  return items
}
