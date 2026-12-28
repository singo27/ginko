/**
 * 外部插件清单、官方扩展模块（`extendsPackage`）、通用旁路运行时（`nativeRuntimes`）与商店展示共享契约。
 *
 * 纪律：零 `node:` / `electron` / `vue` 依赖，零行业 ETL 字段。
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

export type PlatformPackageAuthor = {
  id: string
  name: string
  contact?: string
  url?: string
}

export type PlatformPackagePlatform = {
  id: string
  label?: string
}

export type PlatformPackageDownload = {
  allowedHosts?: readonly string[]
}

export type PlatformPackageIdentityProbe = {
  accountQueryParams?: readonly string[]
  accountJsonFields?: readonly string[]
  /** @deprecated 兼容别名，待 L6 清理。 */
  advertiserQueryParams?: readonly string[]
  /** @deprecated 兼容别名，待 L6 清理。 */
  advertiserJsonFields?: readonly string[]
}

export type PlatformPackageCompatibility = {
  minAppVersion?: string
}

export type PlatformPackageDisplayPortal = {
  name: string
  desc: string
  url: string
}

export type PlatformPackageDisplayScript = {
  name: string
  detail: string
}

export type PlatformPackagePortal = PlatformPackageDisplayPortal
export type PlatformPackageScript = PlatformPackageDisplayScript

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

/** 轻量外部插件清单校验问题。 */
export type PluginManifestIssue = {
  path: string
  message: string
}

/** 轻量外部插件清单（v0.6.0 契约：支持 `extendsPackage` 与 `nativeRuntimes`；旧组件图/peer 字段在 L4/L6 清退）。 */
export type PluginManifest = {
  id: string
  version: string
  sdk: 1
  kind: 'platform' | 'extension'
  access?: PackageAccess
  author?: PlatformPackageAuthor
  compatibility?: PlatformPackageCompatibility
  display: PlatformPackageDisplay
  origins: readonly string[]
  platforms?: readonly PlatformPackagePlatform[]
  /** @deprecated 过渡字段，L4 清退。 */
  permissions?: readonly string[]
  /** @deprecated 过渡字段，L4 清退。 */
  dependencies?: Readonly<Record<string, string>>
  download?: PlatformPackageDownload
  identityProbe?: PlatformPackageIdentityProbe
  /** 可选：声明本包为目标主插件的官方进程内纯 JS 扩展模块（无需独立伴生进程）。 */
  extendsPackage?: string
  /** 当声明 `extendsPackage` 时，模块入口的包内相对路径（如 `module/index.cjs`）。 */
  extensionEntry?: string
  /** 可选：伴生进程依赖的通用旁路原生运行时声明（由宿主按平台代理下载与验签）。 */
  nativeRuntimes?: readonly NativeRuntimeManifestRef[]
  /** @deprecated 过渡字段，L4 清退。 */
  components?: readonly unknown[]
  /** @deprecated 过渡字段，L4/L6 清退。 */
  peerExports?: { tools: readonly string[]; allowShareEntityBindings?: boolean; trustPolicy?: 'official' | 'any' }
  /** @deprecated 过渡字段，L4/L6 清退。 */
  peerAccess?: {
    targetPackageId: string
    tools: readonly string[]
    shareEntityBindings?: boolean
    bindingScopes?: readonly string[]
  }
}

export type PluginManifestValidationResult =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; issues: PluginManifestIssue[] }

const SAFE_REL_PATH_RE = /^(?![/\\])(?!.*\.\.)[A-Za-z0-9._/-]+$/
const ACCENT_SET: ReadonlySet<string> = new Set<string>(PACKAGE_ACCENTS)
const CATEGORY_SET: ReadonlySet<string> = new Set<string>(PACKAGE_CATEGORIES)

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isValidHttpOrigin(raw: string): boolean {
  try {
    const u = new URL(raw)
    return (
      (u.protocol === 'https:' || u.protocol === 'http:') &&
      u.origin === raw &&
      !u.hostname.includes('*') &&
      u.username === '' &&
      u.password === ''
    )
  } catch {
    return false
  }
}

/**
 * 校验外部插件清单（纯函数，零 Node/Electron 依赖）。
 * 同时接受过渡期的 `permissions`/`dependencies`/`components`/`peerExports`/`peerAccess` 键（将在 L4 移除后收紧）。
 */
export function validatePlatformPackageManifest(raw: unknown): PluginManifestValidationResult {
  const issues: PluginManifestIssue[] = []
  if (!isPlainObj(raw)) {
    return { ok: false, issues: [{ path: '', message: '清单必须是对象' }] }
  }

  const allowedTopKeys = new Set([
    'id',
    'version',
    'sdk',
    'kind',
    'access',
    'author',
    'compatibility',
    'display',
    'origins',
    'platforms',
    'download',
    'identityProbe',
    'extendsPackage',
    'extensionEntry',
    'nativeRuntimes',
    // 过渡兼容字段（L4/L6 清退）
    'permissions',
    'dependencies',
    'components',
    'peerExports',
    'peerAccess',
  ])
  for (const key of Object.keys(raw)) {
    if (!allowedTopKeys.has(key)) {
      issues.push({ path: key, message: `不允许的未知清单字段：${key}` })
    }
  }

  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
  if (!isValidPackageId(id)) issues.push({ path: 'id', message: '包 id 非法（须匹配 /^[a-z][a-z0-9-]*$/）' })

  const version = typeof raw['version'] === 'string' ? raw['version'].trim() : ''
  if (!PACKAGE_SEMVER_PATTERN.test(version)) {
    issues.push({ path: 'version', message: '版本号必须是合法 semver' })
  }

  if (raw['sdk'] !== 1) issues.push({ path: 'sdk', message: 'sdk 必须为 1' })

  const kind = raw['kind']
  if (kind !== 'platform' && kind !== 'extension') {
    issues.push({ path: 'kind', message: 'kind 必须为 platform 或 extension' })
  }

  const accessRaw = raw['access']
  let access: PackageAccess | undefined
  if (accessRaw !== undefined) {
    if (accessRaw !== 'public' && accessRaw !== 'private') {
      issues.push({ path: 'access', message: 'access 必须为 public 或 private' })
    } else {
      access = accessRaw
    }
  }

  let author: PlatformPackageAuthor | undefined
  if (raw['author'] !== undefined) {
    if (!isPlainObj(raw['author'])) {
      issues.push({ path: 'author', message: 'author 必须是对象' })
    } else {
      const aId = typeof raw['author']['id'] === 'string' ? raw['author']['id'].trim() : ''
      const aName = typeof raw['author']['name'] === 'string' ? raw['author']['name'].trim() : ''
      if (aId === '' || aName === '') {
        issues.push({ path: 'author', message: 'author.id 与 author.name 不能为空' })
      } else {
        author = {
          id: aId,
          name: aName,
          ...(typeof raw['author']['contact'] === 'string' ? { contact: raw['author']['contact'].trim() } : {}),
          ...(typeof raw['author']['url'] === 'string' ? { url: raw['author']['url'].trim() } : {}),
        }
      }
    }
  }

  let compatibility: PlatformPackageCompatibility | undefined
  if (raw['compatibility'] !== undefined) {
    if (!isPlainObj(raw['compatibility'])) {
      issues.push({ path: 'compatibility', message: 'compatibility 必须是对象' })
    } else if (raw['compatibility']['minAppVersion'] !== undefined) {
      const minVer =
        typeof raw['compatibility']['minAppVersion'] === 'string' ? raw['compatibility']['minAppVersion'].trim() : ''
      if (!PACKAGE_SEMVER_PATTERN.test(minVer)) {
        issues.push({ path: 'compatibility.minAppVersion', message: 'minAppVersion 必须是合法 semver' })
      } else {
        compatibility = { minAppVersion: minVer }
      }
    } else {
      compatibility = {}
    }
  }

  const originsRaw = raw['origins']
  const origins: string[] = []
  if (!Array.isArray(originsRaw)) {
    issues.push({ path: 'origins', message: 'origins 必须是字符串数组' })
  } else {
    for (const [i, item] of originsRaw.entries()) {
      if (typeof item !== 'string' || !isValidHttpOrigin(item)) {
        issues.push({ path: `origins[${i}]`, message: `非法 origin：${String(item)}` })
      } else {
        origins.push(item)
      }
    }
  }

  const displayRaw = raw['display']
  let display: PlatformPackageDisplay | undefined
  if (!isPlainObj(displayRaw)) {
    issues.push({ path: 'display', message: '缺少 display 对象' })
  } else {
    const name = typeof displayRaw['name'] === 'string' ? displayRaw['name'].trim() : ''
    const shortBadge = typeof displayRaw['shortBadge'] === 'string' ? displayRaw['shortBadge'].trim() : ''
    const accent = typeof displayRaw['accent'] === 'string' ? displayRaw['accent'].trim() : ''
    const description = typeof displayRaw['description'] === 'string' ? displayRaw['description'].trim() : ''
    const categoryRaw = displayRaw['category']
    if (name === '') issues.push({ path: 'display.name', message: 'display.name 不能为空' })
    if (shortBadge === '') issues.push({ path: 'display.shortBadge', message: 'display.shortBadge 不能为空' })
    if (!ACCENT_SET.has(accent)) issues.push({ path: 'display.accent', message: `非法色板：${accent}` })
    if (description === '') issues.push({ path: 'display.description', message: 'display.description 不能为空' })
    let category: PackageCategory | undefined
    if (categoryRaw !== undefined) {
      if (typeof categoryRaw !== 'string' || !CATEGORY_SET.has(categoryRaw)) {
        issues.push({ path: 'display.category', message: `非法分类：${String(categoryRaw)}` })
      } else {
        category = categoryRaw as PackageCategory
      }
    }
    const portalsRaw = displayRaw['portals']
    const portals: PlatformPackageDisplayPortal[] = []
    if (!Array.isArray(portalsRaw)) {
      issues.push({ path: 'display.portals', message: 'display.portals 必须是数组' })
    } else {
      const originSet = new Set(origins)
      for (const [i, p] of portalsRaw.entries()) {
        if (!isPlainObj(p)) {
          issues.push({ path: `display.portals[${i}]`, message: 'portal 必须是对象' })
          continue
        }
        const pName = typeof p['name'] === 'string' ? p['name'].trim() : ''
        const pDesc = typeof p['desc'] === 'string' ? p['desc'].trim() : ''
        const pUrl = typeof p['url'] === 'string' ? p['url'].trim() : ''
        if (pName === '' || pDesc === '' || !pUrl.startsWith('https://')) {
          issues.push({ path: `display.portals[${i}]`, message: 'portal 必须含非空 name/desc 与 https:// url' })
          continue
        }
        try {
          const parsedUrl = new URL(pUrl)
          if (!originSet.has(parsedUrl.origin)) {
            issues.push({
              path: `display.portals[${i}].url`,
              message: `portal origin ${parsedUrl.origin} 不在 origins 内`,
            })
            continue
          }
        } catch {
          issues.push({ path: `display.portals[${i}].url`, message: `非法 URL：${pUrl}` })
          continue
        }
        portals.push({ name: pName, desc: pDesc, url: pUrl })
      }
    }
    let scripts: PlatformPackageDisplayScript[] | undefined
    if (displayRaw['scripts'] !== undefined) {
      if (!Array.isArray(displayRaw['scripts'])) {
        issues.push({ path: 'display.scripts', message: 'display.scripts 必须是数组' })
      } else {
        scripts = []
        for (const [i, s] of displayRaw['scripts'].entries()) {
          if (!isPlainObj(s)) {
            issues.push({ path: `display.scripts[${i}]`, message: 'script 必须是对象' })
            continue
          }
          const sName = typeof s['name'] === 'string' ? s['name'].trim() : ''
          const sDetail = typeof s['detail'] === 'string' ? s['detail'].trim() : ''
          if (sName === '' || sDetail === '') {
            issues.push({ path: `display.scripts[${i}]`, message: 'script 必须含非空 name 与 detail' })
            continue
          }
          scripts.push({ name: sName, detail: sDetail })
        }
      }
    }
    display = {
      name,
      shortBadge,
      accent: accent as PackageAccent,
      description,
      ...(category !== undefined ? { category } : {}),
      ...(typeof displayRaw['comingSoon'] === 'boolean' ? { comingSoon: displayRaw['comingSoon'] } : {}),
      portals,
      ...(scripts !== undefined ? { scripts } : {}),
    }
  }

  let platforms: PlatformPackagePlatform[] | undefined
  if (raw['platforms'] !== undefined) {
    if (!Array.isArray(raw['platforms'])) {
      issues.push({ path: 'platforms', message: 'platforms 必须是数组' })
    } else {
      platforms = []
      for (const [i, p] of raw['platforms'].entries()) {
        if (!isPlainObj(p) || typeof p['id'] !== 'string' || p['id'].trim() === '') {
          issues.push({ path: `platforms[${i}]`, message: 'platform 必须含非空 id' })
          continue
        }
        platforms.push({
          id: p['id'].trim(),
          ...(typeof p['label'] === 'string' && p['label'].trim() !== '' ? { label: p['label'].trim() } : {}),
        })
      }
    }
  }

  let download: PlatformPackageDownload | undefined
  if (raw['download'] !== undefined) {
    if (!isPlainObj(raw['download'])) {
      issues.push({ path: 'download', message: 'download 必须是对象' })
    } else if (raw['download']['allowedHosts'] !== undefined) {
      if (!Array.isArray(raw['download']['allowedHosts'])) {
        issues.push({ path: 'download.allowedHosts', message: 'allowedHosts 必须是字符串数组' })
      } else {
        const hosts: string[] = []
        for (const [i, h] of raw['download']['allowedHosts'].entries()) {
          if (typeof h !== 'string' || h.trim() === '' || h.includes('*')) {
            issues.push({ path: `download.allowedHosts[${i}]`, message: `非法下载域（禁止通配）：${String(h)}` })
          } else {
            hosts.push(h.trim())
          }
        }
        download = { allowedHosts: hosts }
      }
    } else {
      download = {}
    }
  }

  let identityProbe: PlatformPackageIdentityProbe | undefined
  if (raw['identityProbe'] !== undefined) {
    if (!isPlainObj(raw['identityProbe'])) {
      issues.push({ path: 'identityProbe', message: 'identityProbe 必须是对象' })
    } else {
      identityProbe = raw['identityProbe'] as PlatformPackageIdentityProbe
    }
  }

  let extendsPackage: string | undefined
  if (raw['extendsPackage'] !== undefined) {
    const ext = typeof raw['extendsPackage'] === 'string' ? raw['extendsPackage'].trim() : ''
    if (!isValidPackageId(ext) || ext === id) {
      issues.push({ path: 'extendsPackage', message: 'extendsPackage 必须是合法且不等于自身的包 id' })
    } else {
      extendsPackage = ext
    }
  }

  let extensionEntry: string | undefined
  if (raw['extensionEntry'] !== undefined) {
    const entry = typeof raw['extensionEntry'] === 'string' ? raw['extensionEntry'].trim() : ''
    if (!SAFE_REL_PATH_RE.test(entry)) {
      issues.push({ path: 'extensionEntry', message: 'extensionEntry 必须是安全的包内相对路径' })
    } else {
      extensionEntry = entry
    }
  }
  if (extendsPackage !== undefined && extensionEntry === undefined) {
    issues.push({ path: 'extensionEntry', message: '声明 extendsPackage 时必须提供 extensionEntry' })
  }

  let nativeRuntimes: NativeRuntimeManifestRef[] | undefined
  if (raw['nativeRuntimes'] !== undefined) {
    if (!Array.isArray(raw['nativeRuntimes'])) {
      issues.push({ path: 'nativeRuntimes', message: 'nativeRuntimes 必须是数组' })
    } else {
      nativeRuntimes = []
      for (const [i, item] of raw['nativeRuntimes'].entries()) {
        const mp = isPlainObj(item) && typeof item['manifestPath'] === 'string' ? item['manifestPath'].trim() : ''
        if (!SAFE_REL_PATH_RE.test(mp) || !mp.endsWith('.json')) {
          issues.push({
            path: `nativeRuntimes[${i}].manifestPath`,
            message: 'manifestPath 必须是安全的 .json 相对路径',
          })
        } else {
          nativeRuntimes.push({ manifestPath: mp })
        }
      }
    }
  }

  if (issues.length > 0 || display === undefined || (kind !== 'platform' && kind !== 'extension')) {
    return { ok: false, issues }
  }

  return {
    ok: true,
    manifest: {
      id,
      version,
      sdk: 1,
      kind,
      ...(access !== undefined ? { access } : {}),
      ...(author !== undefined ? { author } : {}),
      ...(compatibility !== undefined ? { compatibility } : {}),
      display,
      origins,
      ...(platforms !== undefined ? { platforms } : {}),
      ...(Array.isArray(raw['permissions']) ? { permissions: raw['permissions'] as string[] } : {}),
      ...(isPlainObj(raw['dependencies']) ? { dependencies: raw['dependencies'] as Record<string, string> } : {}),
      ...(download !== undefined ? { download } : {}),
      ...(identityProbe !== undefined ? { identityProbe } : {}),
      ...(extendsPackage !== undefined ? { extendsPackage } : {}),
      ...(extensionEntry !== undefined ? { extensionEntry } : {}),
      ...(nativeRuntimes !== undefined ? { nativeRuntimes } : {}),
      ...(Array.isArray(raw['components']) ? { components: raw['components'] as unknown[] } : {}),
      ...(isPlainObj(raw['peerExports']) ? { peerExports: raw['peerExports'] as PluginManifest['peerExports'] } : {}),
      ...(isPlainObj(raw['peerAccess']) ? { peerAccess: raw['peerAccess'] as PluginManifest['peerAccess'] } : {}),
    },
  }
}
