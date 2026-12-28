/**
 * 外部插件清单、官方扩展模块（`extendsPackage`）、通用旁路运行时（`nativeRuntimes`）与商店展示共享契约（单一真源）。
 *
 * 纪律：零 `node:` / `electron` / `vue` 依赖，零行业 ETL 字段。
 * 严格拒绝已退役的 `permissions` / `dependencies` / `components` / `peerExports` / `peerAccess` 字段；
 * 强制 `extensionEntry` 为纯 JS 扩展模块（`.cjs` / `.mjs` / `.js`），严禁 `.node` 等原生二进制。
 */

/** 平台包 id（小写字母开头，允许小写字母、数字与连字符）。 */
export type PlatformPackageId = string

/** `.gpkg` 归档与解包安全上限。 */
export const MAX_PACKAGE_ARCHIVE_BYTES = 10 * 1024 * 1024
export const MAX_PACKAGE_UNPACKED_BYTES = 25 * 1024 * 1024
export const MAX_PACKAGE_FILES = 200

/** 合法包 id 正则。 */
export const PACKAGE_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/** 合法 semver 正则。 */
export const PACKAGE_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** 校验是否为合法包 id。 */
export function isValidPackageId(id: string): boolean {
  return PACKAGE_ID_PATTERN.test(id)
}

/** 平台包徽标色板闭集（壳层语义类映射，禁止包内注入任意 CSS）。 */
export const PACKAGE_ACCENTS = ['slate', 'orange', 'rose', 'indigo', 'emerald', 'amber', 'sky', 'violet'] as const
export type PackageAccent = (typeof PACKAGE_ACCENTS)[number]

/** 语义色板 → 壳层徽标样式类。 */
export function packageAccentBadgeClass(accent: PackageAccent): string {
  return `shell-package-badge-${accent}`
}

/** 商店展示分类闭集（通用默认 `'tools'`）。 */
export const PACKAGE_CATEGORIES = ['tools', 'analytics', 'social', 'marketing', 'ecommerce'] as const
export type PackageCategory = (typeof PACKAGE_CATEGORIES)[number]

/** 平台包可见性闭集（缺省 `'public'`；`'private'` 公开橱窗不暴露 `.gpkg` 路径）。 */
export const PACKAGE_ACCESS_MODES = ['public', 'private'] as const
export type PackageAccess = (typeof PACKAGE_ACCESS_MODES)[number]
export const DEFAULT_PACKAGE_ACCESS: PackageAccess = 'public'

/** 平台包作者声明（入 `package.yaml` 白名单与 I24 哈希）。 */
export type PlatformPackageAuthor = {
  id: string
  name: string
  contact?: string
  url?: string
}

/** 包声明的平台会话类型（`session.platform` 必须属其之一）。 */
export type PlatformPackagePlatform = {
  id: string
  label?: string
}

/** 下载域白名单：精确 host，禁止通配。 */
export type PlatformPackageDownload = {
  allowedHosts?: readonly string[]
}

/** 声明式只读身份探测提示：允许插件按需声明账号/子账号 URL 查询参数名或 JSON 字段别名（零平台硬编码）。 */
export type PlatformPackageIdentityProbe = {
  accountQueryParams?: readonly string[]
  accountJsonFields?: readonly string[]
  /** @deprecated 兼容别名，待下游迁移后收口。 */
  advertiserQueryParams?: readonly string[]
  /** @deprecated 兼容别名，待下游迁移后收口。 */
  advertiserJsonFields?: readonly string[]
}

/** 底座兼容性声明：`minAppVersion` 为严格 semver。 */
export type PlatformPackageCompatibility = {
  minAppVersion?: string
}

/** 平台工作台内的常用后台入口（`url` 必为 `https://` 且其 origin 须在 `manifest.origins` 内）。 */
export type PlatformPackageDisplayPortal = {
  name: string
  desc: string
  url: string
}

/** 平台包声明的采集 / 动作展示条目。 */
export type PlatformPackageDisplayScript = {
  name: string
  detail: string
}

export type PlatformPackagePortal = PlatformPackageDisplayPortal
export type PlatformPackageScript = PlatformPackageDisplayScript

/** `package.yaml` 展示元数据。 */
export type PlatformPackageDisplay = {
  name: string
  shortBadge: string
  accent: PackageAccent
  description: string
  category?: PackageCategory
  comingSoon?: boolean
  portals: readonly PlatformPackageDisplayPortal[]
  scripts?: readonly PlatformPackageDisplayScript[]
}

export type StorePackageDisplay = {
  name: string
  shortBadge: string
  accent: PackageAccent
  description: string
  category: PackageCategory
  comingSoon?: boolean
  portals: readonly PlatformPackagePortal[]
  scripts?: readonly PlatformPackageScript[]
}

/** 通用旁路原生运行时清单引用（声明在 `package.yaml` 中，由宿主按平台代理下载与验签）。 */
export type NativeRuntimeManifestRef = {
  /** 包内相对路径（如 `companion/native-runtime.json`），必须纳入整目录 SHA-256 验签。 */
  manifestPath: string
}

/** 清单问题码闭集。 */
export type ManifestIssueCode = 'invalid-manifest'

/** 一条可诊断的清单问题。 */
export type ManifestIssue = {
  code: ManifestIssueCode
  message: string
  path?: string
}

/** 外部插件清单校验问题别名（与 `ManifestIssue` 单源对齐）。 */
export type PluginManifestIssue = ManifestIssue

/** 轻量外部插件清单（v0.6.0 纯净契约：支持 `extendsPackage` 与 `nativeRuntimes`，零旧组件图/跨进程 peer 字段）。 */
export type PluginManifest = {
  id: string
  version: string
  sdk: 1
  kind: 'platform' | 'extension'
  access?: PackageAccess
  author?: PlatformPackageAuthor
  compatibility?: PlatformPackageCompatibility
  display?: PlatformPackageDisplay
  origins: readonly string[]
  platforms?: readonly PlatformPackagePlatform[]
  download?: PlatformPackageDownload
  identityProbe?: PlatformPackageIdentityProbe
  /** 可选：声明本包为目标主插件的官方进程内纯 JS 扩展模块（无需独立伴生进程）。 */
  extendsPackage?: string
  /** 当声明 `extendsPackage` 时，纯 JS 模块入口的包内相对路径（仅允许 `.cjs` / `.mjs` / `.js`）。 */
  extensionEntry?: string
  /** 可选：伴生进程依赖的通用旁路原生运行时声明（由宿主按平台代理下载与验签）。 */
  nativeRuntimes?: readonly NativeRuntimeManifestRef[]
}

/** 桌面端与外部插件共享清单类型别名。 */
export type PlatformPackageManifest = PluginManifest

export type PluginManifestValidationResult =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; issues: ManifestIssue[] }

export type ManifestValidationResult = PluginManifestValidationResult

const PACKAGE_ACCENT_SET: ReadonlySet<string> = new Set<string>(PACKAGE_ACCENTS)
const PACKAGE_CATEGORY_SET: ReadonlySet<string> = new Set<string>(PACKAGE_CATEGORIES)
const PACKAGE_ACCESS_SET: ReadonlySet<string> = new Set<string>(PACKAGE_ACCESS_MODES)

const MANIFEST_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'version',
  'sdk',
  'kind',
  'author',
  'access',
  'compatibility',
  'display',
  'origins',
  'platforms',
  'download',
  'identityProbe',
  'extendsPackage',
  'extensionEntry',
  'nativeRuntimes',
])
const AUTHOR_FIELDS: ReadonlySet<string> = new Set(['id', 'name', 'contact', 'url'])
const AUTHOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const COMPATIBILITY_FIELDS: ReadonlySet<string> = new Set(['minAppVersion'])
const DISPLAY_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'shortBadge',
  'accent',
  'description',
  'category',
  'comingSoon',
  'portals',
  'scripts',
])
const DISPLAY_PORTAL_FIELDS: ReadonlySet<string> = new Set(['name', 'desc', 'url'])
const DISPLAY_SCRIPT_FIELDS: ReadonlySet<string> = new Set(['name', 'detail'])
const PLATFORM_FIELDS: ReadonlySet<string> = new Set(['id', 'label'])
const DOWNLOAD_FIELDS: ReadonlySet<string> = new Set(['allowedHosts'])
const IDENTITY_PROBE_FIELDS: ReadonlySet<string> = new Set([
  'accountQueryParams',
  'accountJsonFields',
  'advertiserQueryParams',
  'advertiserJsonFields',
])
const NATIVE_RUNTIME_REF_FIELDS: ReadonlySet<string> = new Set(['manifestPath'])
const PROBE_FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const SAFE_REL_PATH_RE = /^(?![/\\])(?!.*\.\.)[A-Za-z0-9._/-]+$/

/** 官方 `extendsPackage` 扩展入口仅允许纯 JS 后缀（严格拒绝 `.node`/`.dll`/`.so`/`.dylib`/`.exe` 等原生二进制）。 */
export const PURE_JS_EXTENSION_ENTRY_RE = /\.(?:cjs|mjs|js)$/i

/** 判断扩展模块入口路径是否为安全的包内纯 JS 相对路径。 */
export function isPureJsExtensionEntry(entry: string): boolean {
  const trimmed = entry.trim()
  if (trimmed === '' || !SAFE_REL_PATH_RE.test(trimmed)) return false
  if (trimmed.split('/').some((seg) => seg === '' || seg.startsWith('.'))) return false
  return PURE_JS_EXTENSION_ENTRY_RE.test(trimmed)
}

/** 返回清单解析后的可见性（缺省 `'public'`）。 */
export function resolvePackageAccess(manifest: Pick<PluginManifest, 'access'>): PackageAccess {
  return manifest.access ?? DEFAULT_PACKAGE_ACCESS
}

/**
 * 校验平台/扩展包清单（纯函数，零 Node/Electron 依赖，前后端单一真源）。
 * 严格拒绝未知字段及已退役的 `permissions`/`dependencies`/`components`/`peerExports`/`peerAccess` 键。
 */
export function validatePlatformPackageManifest(input: unknown): PluginManifestValidationResult {
  if (!isRecord(input)) {
    return { ok: false, issues: [issue('平台包清单必须是对象')] }
  }

  const issues: ManifestIssue[] = []
  rejectUnknownFields(input, MANIFEST_FIELDS, '', issues)

  const id = nonEmptyString(input['id'])
  if (id === undefined || !PACKAGE_ID_PATTERN.test(id)) {
    issues.push(issue('清单 id 必须是合法包 id（匹配 /^[a-z][a-z0-9-]*$/）', 'id'))
  }

  const version = nonEmptyString(input['version'])
  if (version === undefined || !PACKAGE_SEMVER_PATTERN.test(version)) {
    issues.push(issue('清单 version 必须是合法 semver', 'version'))
  }

  if (input['sdk'] !== 1) issues.push(issue('清单 sdk 必须为 1', 'sdk'))

  const kindRaw = input['kind']
  const kind = kindRaw === 'platform' || kindRaw === 'extension' ? kindRaw : undefined
  if (kind === undefined) {
    issues.push(issue("清单 kind 必须为 'platform' 或 'extension'", 'kind'))
  }

  const origins = readManifestOrigins(input['origins'], issues)
  const author = readOptionalAuthor(input['author'], issues)
  const access = readOptionalAccess(input['access'], issues)
  const compatibility = readOptionalCompatibility(input['compatibility'], issues)
  const display = readOptionalDisplay(input['display'], origins, issues)
  const platforms = readOptionalPlatforms(input['platforms'], issues)
  const download = readOptionalDownload(input['download'], issues)
  const identityProbe = readOptionalIdentityProbe(input['identityProbe'], issues)

  let extendsPackage: string | undefined
  if (input['extendsPackage'] !== undefined) {
    const ext = nonEmptyString(input['extendsPackage'])
    if (ext === undefined || !PACKAGE_ID_PATTERN.test(ext) || (id !== undefined && ext === id)) {
      issues.push(issue('清单 extendsPackage 必须是合法且不等于自身的包 id', 'extendsPackage'))
    } else {
      extendsPackage = ext
    }
  }

  let extensionEntry: string | undefined
  if (input['extensionEntry'] !== undefined) {
    const entry = nonEmptyString(input['extensionEntry'])
    if (entry === undefined || !isPureJsExtensionEntry(entry)) {
      issues.push(
        issue(
          '清单 extensionEntry 必须是安全的包内纯 JS 相对路径（仅允许 .cjs / .mjs / .js，严禁 .node 原生二进制）',
          'extensionEntry',
        ),
      )
    } else {
      extensionEntry = entry
    }
  }
  if (extendsPackage !== undefined && extensionEntry === undefined) {
    issues.push(issue('声明 extendsPackage 时必须提供 extensionEntry', 'extensionEntry'))
  }
  if (extendsPackage === undefined && extensionEntry !== undefined) {
    issues.push(issue('声明 extensionEntry 时必须同时提供 extendsPackage', 'extendsPackage'))
  }

  const nativeRuntimes = readOptionalNativeRuntimes(input['nativeRuntimes'], issues)

  if (issues.length > 0 || id === undefined || version === undefined || kind === undefined || origins === undefined) {
    return { ok: false, issues }
  }

  const manifest: PluginManifest = {
    id,
    version,
    sdk: 1,
    kind,
    ...(author === undefined ? {} : { author }),
    ...(access === undefined ? {} : { access }),
    ...(compatibility === undefined ? {} : { compatibility }),
    ...(display === undefined ? {} : { display }),
    origins,
    ...(platforms === undefined ? {} : { platforms }),
    ...(download === undefined ? {} : { download }),
    ...(identityProbe === undefined ? {} : { identityProbe }),
    ...(extendsPackage === undefined ? {} : { extendsPackage }),
    ...(extensionEntry === undefined ? {} : { extensionEntry }),
    ...(nativeRuntimes === undefined ? {} : { nativeRuntimes }),
  }
  return { ok: true, manifest }
}

function readOptionalNativeRuntimes(value: unknown, issues: ManifestIssue[]): NativeRuntimeManifestRef[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    issues.push(issue('清单 nativeRuntimes 必须是数组', 'nativeRuntimes'))
    return undefined
  }
  const out: NativeRuntimeManifestRef[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const [index, raw] of value.entries()) {
    const path = `nativeRuntimes[${index}]`
    if (!isRecord(raw)) {
      issues.push(issue(`清单 ${path} 必须是对象`, path))
      invalid = true
      continue
    }
    rejectUnknownFields(raw, NATIVE_RUNTIME_REF_FIELDS, path, issues)
    const mp = nonEmptyString(raw['manifestPath'])
    if (
      mp === undefined ||
      !SAFE_REL_PATH_RE.test(mp) ||
      !mp.endsWith('.json') ||
      mp.split('/').some((seg) => seg === '' || seg.startsWith('.'))
    ) {
      issues.push(issue(`清单 ${path}.manifestPath 必须是安全的包内 .json 相对路径`, `${path}.manifestPath`))
      invalid = true
      continue
    }
    if (!seen.has(mp)) {
      seen.add(mp)
      out.push({ manifestPath: mp })
    }
  }
  return invalid ? undefined : out
}

function readOptionalAuthor(value: unknown, issues: ManifestIssue[]): PlatformPackageAuthor | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('清单 author 必须是对象', 'author'))
    return undefined
  }
  const before = issues.length
  rejectUnknownFields(value, AUTHOR_FIELDS, 'author', issues)

  const id = nonEmptyString(value['id'])
  if (id === undefined || !AUTHOR_ID_PATTERN.test(id) || id.includes('..')) {
    issues.push(issue('清单 author.id 必须是合法非空标识符（1–64 字符，禁止 ..）', 'author.id'))
  }

  const name = nonEmptyString(value['name'])
  if (name === undefined || [...name].length > 128) {
    issues.push(issue('清单 author.name 必须是 1–128 字符的非空字符串', 'author.name'))
  }

  let contact: string | undefined
  if (value['contact'] !== undefined) {
    const parsedContact = nonEmptyString(value['contact'])
    if (parsedContact === undefined || [...parsedContact].length > 256 || /[\0\r\n]/.test(parsedContact)) {
      issues.push(issue('清单 author.contact 若声明必须是 1–256 字符且不含控制字符的非空字符串', 'author.contact'))
    } else {
      contact = parsedContact
    }
  }

  let url: string | undefined
  if (value['url'] !== undefined) {
    const parsedUrlStr = nonEmptyString(value['url'])
    if (parsedUrlStr === undefined) {
      issues.push(issue('清单 author.url 若声明必须是非空字符串', 'author.url'))
    } else {
      let parsed: URL | undefined
      try {
        parsed = new URL(parsedUrlStr)
      } catch {
        issues.push(issue(`清单 author.url 不可解析：${parsedUrlStr}`, 'author.url'))
      }
      if (parsed !== undefined) {
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'mailto:') {
          issues.push(issue(`清单 author.url 只允许 https://、http:// 或 mailto:：${parsedUrlStr}`, 'author.url'))
        } else {
          url = parsedUrlStr
        }
      }
    }
  }

  if (issues.length > before || id === undefined || name === undefined) return undefined
  return {
    id,
    name,
    ...(contact === undefined ? {} : { contact }),
    ...(url === undefined ? {} : { url }),
  }
}

function readOptionalAccess(value: unknown, issues: ManifestIssue[]): PackageAccess | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !PACKAGE_ACCESS_SET.has(value)) {
    issues.push(issue(`清单 access 必须是 ${PACKAGE_ACCESS_MODES.join(' / ')} 之一`, 'access'))
    return undefined
  }
  return value as PackageAccess
}

function readOptionalCompatibility(value: unknown, issues: ManifestIssue[]): PlatformPackageCompatibility | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('清单 compatibility 必须是对象', 'compatibility'))
    return undefined
  }
  rejectUnknownFields(value, COMPATIBILITY_FIELDS, 'compatibility', issues)
  const rawMin = value['minAppVersion']
  if (rawMin === undefined) return {}
  if (typeof rawMin !== 'string' || !PACKAGE_SEMVER_PATTERN.test(rawMin)) {
    issues.push(issue('清单 compatibility.minAppVersion 必须是合法 semver（如 0.6.0）', 'compatibility.minAppVersion'))
    return undefined
  }
  return { minAppVersion: rawMin }
}

function readOptionalDisplay(
  value: unknown,
  origins: readonly string[] | undefined,
  issues: ManifestIssue[],
): PlatformPackageDisplay | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('清单 display 必须是对象', 'display'))
    return undefined
  }
  const before = issues.length
  rejectUnknownFields(value, DISPLAY_FIELDS, 'display', issues)

  const name = nonEmptyString(value['name'])
  if (name === undefined) issues.push(issue('清单 display.name 必须是非空字符串', 'display.name'))

  const shortBadge = nonEmptyString(value['shortBadge'])
  if (shortBadge === undefined || [...shortBadge].length > 4) {
    issues.push(issue('清单 display.shortBadge 必须是 1–4 字的非空字符串', 'display.shortBadge'))
  }

  const rawAccent = value['accent']
  let accent: PackageAccent | undefined
  if (typeof rawAccent !== 'string' || !PACKAGE_ACCENT_SET.has(rawAccent)) {
    issues.push(issue(`清单 display.accent 必须是 ${PACKAGE_ACCENTS.join(' / ')} 之一`, 'display.accent'))
  } else {
    accent = rawAccent as PackageAccent
  }

  const description = nonEmptyString(value['description'])
  if (description === undefined) issues.push(issue('清单 display.description 必须是非空字符串', 'display.description'))

  let category: PackageCategory | undefined
  if (value['category'] !== undefined) {
    if (typeof value['category'] !== 'string' || !PACKAGE_CATEGORY_SET.has(value['category'])) {
      issues.push(issue(`清单 display.category 必须是 ${PACKAGE_CATEGORIES.join(' / ')} 之一`, 'display.category'))
    } else {
      category = value['category'] as PackageCategory
    }
  }

  let comingSoon: boolean | undefined
  if (value['comingSoon'] !== undefined) {
    if (typeof value['comingSoon'] !== 'boolean') {
      issues.push(issue('清单 display.comingSoon 必须是布尔值', 'display.comingSoon'))
    } else {
      comingSoon = value['comingSoon']
    }
  }

  const originSet = new Set(origins ?? [])
  const portals: PlatformPackageDisplayPortal[] = []
  const rawPortals = value['portals']
  if (!Array.isArray(rawPortals)) {
    issues.push(issue('清单 display.portals 必须是数组', 'display.portals'))
  } else {
    for (const [index, rawPortal] of rawPortals.entries()) {
      const path = `display.portals[${index}]`
      if (!isRecord(rawPortal)) {
        issues.push(issue(`清单 ${path} 必须是对象`, path))
        continue
      }
      rejectUnknownFields(rawPortal, DISPLAY_PORTAL_FIELDS, path, issues)
      const portalName = nonEmptyString(rawPortal['name'])
      const portalDesc = nonEmptyString(rawPortal['desc'])
      const portalUrl = nonEmptyString(rawPortal['url'])
      if (portalName === undefined) issues.push(issue(`清单 ${path}.name 必须是非空字符串`, `${path}.name`))
      if (portalDesc === undefined) issues.push(issue(`清单 ${path}.desc 必须是非空字符串`, `${path}.desc`))
      if (portalUrl === undefined) {
        issues.push(issue(`清单 ${path}.url 必须是非空字符串`, `${path}.url`))
      } else {
        let parsed: URL | undefined
        try {
          parsed = new URL(portalUrl)
        } catch {
          issues.push(issue(`清单 ${path}.url 不可解析：${portalUrl}`, `${path}.url`))
        }
        if (parsed !== undefined) {
          const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
          if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
            issues.push(issue(`清单 ${path}.url 只允许 https://（http://localhost 例外）：${portalUrl}`, `${path}.url`))
          } else if (origins !== undefined && !originSet.has(parsed.origin)) {
            issues.push(
              issue(`清单 ${path}.url 的 origin（${parsed.origin}）未声明在 manifest.origins 中`, `${path}.url`),
            )
          }
        }
      }
      if (portalName !== undefined && portalDesc !== undefined && portalUrl !== undefined) {
        portals.push({ name: portalName, desc: portalDesc, url: portalUrl })
      }
    }
  }

  let scripts: PlatformPackageDisplayScript[] | undefined
  if (value['scripts'] !== undefined) {
    if (!Array.isArray(value['scripts'])) {
      issues.push(issue('清单 display.scripts 必须是数组', 'display.scripts'))
    } else {
      scripts = []
      for (const [index, rawScript] of value['scripts'].entries()) {
        const path = `display.scripts[${index}]`
        if (!isRecord(rawScript)) {
          issues.push(issue(`清单 ${path} 必须是对象`, path))
          continue
        }
        rejectUnknownFields(rawScript, DISPLAY_SCRIPT_FIELDS, path, issues)
        const scriptName = nonEmptyString(rawScript['name'])
        const scriptDetail = nonEmptyString(rawScript['detail'])
        if (scriptName === undefined) issues.push(issue(`清单 ${path}.name 必须是非空字符串`, `${path}.name`))
        if (scriptDetail === undefined) issues.push(issue(`清单 ${path}.detail 必须是非空字符串`, `${path}.detail`))
        if (scriptName !== undefined && scriptDetail !== undefined) {
          scripts.push({ name: scriptName, detail: scriptDetail })
        }
      }
    }
  }

  if (issues.length > before) return undefined
  if (name === undefined || shortBadge === undefined || accent === undefined || description === undefined) {
    return undefined
  }
  return {
    name,
    shortBadge,
    accent,
    description,
    ...(category === undefined ? {} : { category }),
    ...(comingSoon === undefined ? {} : { comingSoon }),
    portals,
    ...(scripts === undefined ? {} : { scripts }),
  }
}

function readOptionalPlatforms(value: unknown, issues: ManifestIssue[]): PlatformPackagePlatform[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    issues.push(issue('清单 platforms 必须是数组', 'platforms'))
    return undefined
  }
  const platforms: PlatformPackagePlatform[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const [index, raw] of value.entries()) {
    const path = `platforms[${index}]`
    if (!isRecord(raw)) {
      issues.push(issue(`清单 ${path} 必须是对象`, path))
      invalid = true
      continue
    }
    rejectUnknownFields(raw, PLATFORM_FIELDS, path, issues)
    const platformId = nonEmptyString(raw['id'])
    if (platformId === undefined) {
      issues.push(issue(`清单 ${path}.id 必须是非空字符串`, `${path}.id`))
      invalid = true
      continue
    }
    if (seen.has(platformId)) continue
    seen.add(platformId)
    let label: string | undefined
    if (raw['label'] !== undefined) {
      const parsed = nonEmptyString(raw['label'])
      if (parsed === undefined) {
        issues.push(issue(`清单 ${path}.label 若声明必须是非空字符串`, `${path}.label`))
        invalid = true
      } else {
        label = parsed
      }
    }
    platforms.push({ id: platformId, ...(label === undefined ? {} : { label }) })
  }
  return invalid ? undefined : platforms
}

function readOptionalDownload(value: unknown, issues: ManifestIssue[]): PlatformPackageDownload | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('清单 download 必须是对象', 'download'))
    return undefined
  }
  rejectUnknownFields(value, DOWNLOAD_FIELDS, 'download', issues)

  const allowedHostsValue = value['allowedHosts']
  if (allowedHostsValue === undefined) return {}
  if (!Array.isArray(allowedHostsValue)) {
    issues.push(issue('清单 download.allowedHosts 必须是字符串数组', 'download.allowedHosts'))
    return undefined
  }

  const allowedHosts: string[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const [index, item] of allowedHostsValue.entries()) {
    const path = `download.allowedHosts[${index}]`
    if (typeof item !== 'string' || item.trim().length === 0) {
      issues.push(issue(`清单 ${path} 必须是非空字符串`, path))
      invalid = true
    } else if (/[*/:]/.test(item) || /\s/.test(item)) {
      issues.push(issue(`清单 ${path} 必须是精确 host（禁止通配或端口）：${item}`, path))
      invalid = true
    } else if (!seen.has(item)) {
      seen.add(item)
      allowedHosts.push(item)
    }
  }
  return invalid ? undefined : { allowedHosts }
}

function readProbeIdentifierList(
  raw: unknown,
  fieldPath: string,
  issues: ManifestIssue[],
): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    issues.push(issue(`清单 ${fieldPath} 必须是字符串数组`, fieldPath))
    return undefined
  }
  const out: string[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const [index, item] of raw.entries()) {
    const itemPath = `${fieldPath}[${index}]`
    if (typeof item !== 'string' || !PROBE_FIELD_NAME_PATTERN.test(item)) {
      issues.push(issue(`清单 ${itemPath} 必须是合法字段标识符`, itemPath))
      invalid = true
    } else if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return invalid ? undefined : out
}

function readOptionalIdentityProbe(value: unknown, issues: ManifestIssue[]): PlatformPackageIdentityProbe | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('清单 identityProbe 必须是对象', 'identityProbe'))
    return undefined
  }
  rejectUnknownFields(value, IDENTITY_PROBE_FIELDS, 'identityProbe', issues)
  const accountQueryParams = readProbeIdentifierList(
    value['accountQueryParams'],
    'identityProbe.accountQueryParams',
    issues,
  )
  const accountJsonFields = readProbeIdentifierList(
    value['accountJsonFields'],
    'identityProbe.accountJsonFields',
    issues,
  )
  const advertiserQueryParams = readProbeIdentifierList(
    value['advertiserQueryParams'],
    'identityProbe.advertiserQueryParams',
    issues,
  )
  const advertiserJsonFields = readProbeIdentifierList(
    value['advertiserJsonFields'],
    'identityProbe.advertiserJsonFields',
    issues,
  )
  return {
    ...(accountQueryParams === undefined ? {} : { accountQueryParams }),
    ...(accountJsonFields === undefined ? {} : { accountJsonFields }),
    ...(advertiserQueryParams === undefined ? {} : { advertiserQueryParams }),
    ...(advertiserJsonFields === undefined ? {} : { advertiserJsonFields }),
  }
}

function readManifestOrigins(value: unknown, issues: ManifestIssue[]): string[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(issue('清单 origins 必须是字符串数组', 'origins'))
    return undefined
  }
  const origins: string[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const [index, item] of value.entries()) {
    const path = `origins[${index}]`
    if (typeof item !== 'string' || item.trim() === '') {
      issues.push(issue(`清单 ${path} 必须是非空 origin 字符串`, path))
      invalid = true
      continue
    }
    let parsed: URL
    try {
      parsed = new URL(item)
    } catch {
      issues.push(issue(`清单 ${path} 不是合法 URL：${item}`, path))
      invalid = true
      continue
    }
    const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
      issues.push(issue(`清单 ${path} 只允许 https:// origin（http://localhost 例外）：${item}`, path))
      invalid = true
      continue
    }
    if (parsed.origin !== item || parsed.hostname.includes('*')) {
      issues.push(issue(`清单 ${path} 必须是纯净精确 origin（禁止通配/路径/查询/尾部斜杠）：${item}`, path))
      invalid = true
      continue
    }
    if (!seen.has(item)) {
      seen.add(item)
      origins.push(item)
    }
  }
  return invalid ? undefined : origins
}

function rejectUnknownFields(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: ManifestIssue[],
): void {
  for (const key of Object.keys(record)) {
    if (allowed.has(key)) continue
    const path = prefix === '' ? key : `${prefix}.${key}`
    issues.push(issue(`清单包含未知字段：${path}`, path))
  }
}

function issue(message: string, path?: string): ManifestIssue {
  return path === undefined ? { code: 'invalid-manifest', message } : { code: 'invalid-manifest', message, path }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
