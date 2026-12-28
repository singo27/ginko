/**
 * 官方托管插件商店与已安装平台包契约（跨 main / renderer 共享的纯类型与纯函数）。
 *
 * v0.6.0 诚实原生扩展模型：
 * - 仅官方第一方签名源（公开 + 私有分桶，`trustMode: 'official'`），移除第三方 `custom-key`；
 * - 移除 `pkg_draft` / `pkg_trial` 与 `0033` 跨进程 `peerAccess`/`peerExports`；
 * - 安装预览与商店摘要强制披露 `hasCompanion` 原生后台可执行代码警示，并暴露 `extendsPackage` 与 `hasNativeRuntimes`。
 */
import type {
  NativeRuntimeManifestRef,
  PackageAccess,
  PackageAccent,
  PackageCategory,
  PackagePermissionDiff,
  PlatformPackageAuthor,
  PlatformPackageDisplayPortal,
  PlatformPackageDisplayScript,
  PlatformPackagePlatform,
} from './platform-package'

/** 平台包 id（小写字母开头，允许小写字母、数字与连字符）。 */
export type PlatformPackageId = string

/** `.gpkg` 归档与解包安全上限（宿主 `verify-archive.ts` 与打包工具 `pkg-tool.mjs` 单一真源）。 */
export const MAX_PACKAGE_ARCHIVE_BYTES = 10 * 1024 * 1024
export const MAX_PACKAGE_UNPACKED_BYTES = 25 * 1024 * 1024
export const MAX_PACKAGE_FILES = 200

/** 平台工作台内的常用后台入口。 */
export type PlatformPackagePortal = PlatformPackageDisplayPortal

/** 平台包声明的内置采集 / 受控动作条目。 */
export type PlatformPackageScript = PlatformPackageDisplayScript

/** 合法包 id 正则（与目录加载器与门禁口径一致）。 */
export const PACKAGE_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/** 合法 semver 正则。 */
export const PACKAGE_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** 默认官方静态托管源根地址（可通过环境变量 `GINKO_PACKAGE_REGISTRY_URL` 覆盖）。 */
export const DEFAULT_PACKAGE_REGISTRY_URL = 'https://ginko.tapi.fun/store/v1'

/** 默认内置官方公开订阅源 id。 */
export const OFFICIAL_PUBLIC_FEED_ID = 'official-public'

/** 默认官方网页版商店地址（可通过环境变量 `GINKO_PACKAGE_STORE_WEB_URL` 覆盖）。 */
export const DEFAULT_PACKAGE_STORE_WEB_URL = 'https://ginko.tapi.fun/store'

/** 订阅源验签信任模式闭集（v0.6.0：仅官方第一方信任根，公开 + 私有分桶）。 */
export const PACKAGE_FEED_TRUST_MODES = ['official'] as const

export type PackageFeedTrustMode = (typeof PACKAGE_FEED_TRUST_MODES)[number]

/** 插件商店订阅源配置（持久化于 `app_settings['pkg.feeds']`；不含明文 Token）。 */
export type PackageFeedConfig = {
  id: string
  name: string
  url: string
  enabled: boolean
  trustMode: PackageFeedTrustMode
  /** 是否已在 `safeStorage` 中保存 Bearer Token（永不回显明文）。 */
  hasAuthToken?: boolean
  /** 是否为内置默认官方公开源（`official-public`）。 */
  builtin?: boolean
}

/** 单个订阅源最近一次拉取状态摘要。 */
export type PackageFeedRuntimeStatus = {
  feedId: string
  status: PackageStoreStatus
  lastCheckedAt?: string
  catalogSeq?: number
  errorMessage?: string
}

/** `pkg_feed_list` 返回体。 */
export type PackageFeedListOutput = {
  feeds: PackageFeedConfig[]
  statuses?: PackageFeedRuntimeStatus[]
}

/** `pkg_feed_add` 入参（`human-only`）。 */
export type PackageFeedAddInput = {
  id?: string
  name: string
  url: string
  trustMode?: PackageFeedTrustMode
  /** 可选一次性 Bearer Token（经 `safeStorage` 加密落盘，绝不回显或入审计）。 */
  authToken?: string
  enabled?: boolean
}

/** `pkg_feed_add` 返回体。 */
export type PackageFeedAddOutput = {
  feed: PackageFeedConfig
}

/** `pkg_feed_update` 入参（`human-only`）。 */
export type PackageFeedUpdateInput = {
  feedId: string
  patch: {
    name?: string
    url?: string
    enabled?: boolean
    trustMode?: PackageFeedTrustMode
    /** 传入非空字符串更新加密 Token；传入 `null` 清除已保存 Token；省略保持不变。 */
    authToken?: string | null
  }
}

/** `pkg_feed_update` 返回体。 */
export type PackageFeedUpdateOutput = {
  feed: PackageFeedConfig
}

/** `pkg_feed_remove` 入参（`human-only`）。 */
export type PackageFeedRemoveInput = {
  feedId: string
}

/** `pkg_feed_remove` 返回体。 */
export type PackageFeedRemoveOutput = {
  ok: true
}

/** `pkg_feed_reset_official` 入参（`human-only`）。 */
export type PackageFeedResetOfficialInput = Record<string, never>

/** `pkg_feed_reset_official` 返回体。 */
export type PackageFeedResetOfficialOutput = {
  feed: PackageFeedConfig
}

/** 校验是否为合法包 id。 */
export function isValidPackageId(id: string): boolean {
  return PACKAGE_ID_PATTERN.test(id)
}

/** 语义色板 → 壳层徽标样式类（定义在 `apps/desktop/src/shell/styles.css`）。 */
export function packageAccentBadgeClass(accent: PackageAccent): string {
  return `shell-package-badge-${accent}`
}

/** 商店 / 安装包共享展示元数据。 */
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

/** 商店版本条目里的声明式风险摘要（安装/升级时与解包后真实 manifest 强比对）。 */
export type StorePackageRiskSummary = {
  origins: readonly string[]
  downloadHosts: readonly string[]
  writeActions: readonly string[]
  /** 诚实原生扩展披露：该插件是否包含在用户 OS 账户下运行的独立伴生原生后台进程。 */
  hasCompanion: boolean
  /** 可选：该插件是否为目标主包的官方进程内纯 JS 扩展模块。 */
  extendsPackage?: PlatformPackageId
  /** 可选：该插件是否声明由宿主代理下载的旁路原生运行时。 */
  hasNativeRuntimes?: boolean
}

/** 官方静态源中单个包版本条目。 */
export type StoreVersionEntry = {
  version: string
  sdk: 1
  minAppVersion?: string
  publishedAt: string
  changelog: string
  /** 相对于官方源根路径的包体路径（严禁绝对 URL / `..` 穿越）。 */
  artifactUrl: string
  /** 相对于官方源根路径的签名元信息路径。 */
  metaUrl: string
  sizeBytes: number
  archiveSha256: string
  dirSha256: string
  summary: StorePackageRiskSummary
}

/** 官方静态源中单个包条目。 */
export type StorePackageEntry = {
  id: PlatformPackageId
  kind: 'platform' | 'extension' | 'domain'
  latest: string
  author?: PlatformPackageAuthor
  /** 可见性（缺省 `'public'`；`'private'` 公开橱窗 `versions: []`）。 */
  access?: PackageAccess
  /** 多源合并后归属订阅源 id。 */
  feedId?: string
  /** 多源合并后归属订阅源信任模式（恒 `'official'`）。 */
  trustMode?: PackageFeedTrustMode
  display: StorePackageDisplay
  /** 私有橱窗（`access === 'private' && versions.length === 0`）的顶层声明式风险摘要。 */
  summary?: StorePackageRiskSummary
  versions: readonly StoreVersionEntry[]
}

/** 随商店目录一并 Ed25519 签名的吊销条目（CRL：省略 `version` 表示吊销该包全部版本）。 */
export type StoreRevokedEntry = {
  id: PlatformPackageId
  version?: string
  reason: string
  revokedAt: string
}

/** 官方静态源 `catalog.json` 载荷。 */
export type StoreCatalog = {
  schemaVersion: 1
  /** 单调递增发布序号：客户端持久化已见最大值以防回滚重放旧目录。 */
  seq: number
  publishedAt: string
  packages: readonly StorePackageEntry[]
  /** 随目录一并 Ed25519 签名的吊销列表（CRL）。 */
  revoked?: readonly StoreRevokedEntry[]
}

/** 查询指定 `packageId`（及可选具体 `version`）是否命中签名目录吊销列表（CRL）。 */
export function findRevokedCatalogEntry(
  catalog: Pick<StoreCatalog, 'revoked'> | undefined,
  packageId: string,
  version?: string,
): StoreRevokedEntry | undefined {
  if (catalog?.revoked === undefined) return undefined
  for (const entry of catalog.revoked) {
    if (entry.id !== packageId) continue
    if (entry.version === undefined) return entry
    if (version !== undefined && entry.version === version) return entry
  }
  return undefined
}

/** 已安装平台包快照投影（由 main 读取 `<userData>/packages/` + `registry.json` v2 投影）。 */
export type InstalledPackageView = {
  id: PlatformPackageId
  /** 展示标签 `<id>@<activeVersion>`。 */
  version: string
  activeVersion: string
  /** 磁盘上保留的全部已校验本地版本（按 semver 降序，用于一键回滚）。 */
  availableLocalVersions: readonly string[]
  hash: string
  source: 'official-store' | 'local'
  feedId?: string
  trustMode?: PackageFeedTrustMode
  author?: PlatformPackageAuthor
  access?: PackageAccess
  installedAt: string
  name: string
  shortBadge: string
  accent: PackageAccent
  badgeClass: string
  description: string
  category: PackageCategory
  portals: readonly PlatformPackagePortal[]
  scripts: readonly PlatformPackageScript[]
  origins: readonly string[]
  platforms?: readonly PlatformPackagePlatform[]
  /** 该已安装包是否包含伴生原生后台进程（磁盘存在 `companion/companion.json`）。 */
  hasCompanion?: boolean
  /** 若声明，本包为目标主包的官方进程内纯 JS 扩展模块。 */
  extendsPackage?: PlatformPackageId
  /** 扩展模块入口相对路径。 */
  extensionEntry?: string
  /** 声明的通用旁路原生运行时清单引用。 */
  nativeRuntimes?: readonly NativeRuntimeManifestRef[]
  hasUpdate: boolean
  latestCompatibleVersion?: string
}

/** UI 兼容别名：壳层侧栏、设置页与工作台直接消费 `InstalledPackageView`。 */
export type PlatformPackageDef = InstalledPackageView

/** 商店目录拉取与更新检测状态（投影进 `ShellSnapshot.app.packageStore`）。 */
export type PackageStoreStatus = 'idle' | 'loading' | 'ready' | 'error'

export type PackageStoreState = {
  status: PackageStoreStatus
  registryUrl: string
  webStoreUrl: string
  lastCheckedAt?: string
  catalogSeq?: number
  catalogSeqByFeed?: Readonly<Record<string, number>>
  feeds?: readonly PackageFeedConfig[]
  feedStatuses?: readonly PackageFeedRuntimeStatus[]
  updateCount: number
  errorMessage?: string
  catalog?: StoreCatalog
}

/** 安装 / 升级前的预览载荷（供确认弹窗渲染版本、兼容性、伴生原生代码警示与机械权限 Diff）。 */
export type PackageInstallPreview = {
  packageId: PlatformPackageId
  kind: 'platform' | 'extension' | 'domain'
  currentVersion?: string
  targetVersion: string
  feedId?: string
  trustMode?: PackageFeedTrustMode
  author?: PlatformPackageAuthor
  access?: PackageAccess
  display: StorePackageDisplay
  changelog: string
  publishedAt: string
  sizeBytes: number
  compatible: boolean
  minAppVersion?: string
  appVersion: string
  archiveSha256: string
  dirSha256: string
  /** 诚实原生扩展披露：是否在用户 OS 账户下运行原生伴生后台进程。 */
  hasCompanion: boolean
  /** 若声明，本包扩展的目标主插件 id。 */
  extendsPackage?: PlatformPackageId
  /** 是否声明宿主代理下载的通用旁路原生运行时。 */
  hasNativeRuntimes?: boolean
  diff: PackagePermissionDiff
}

/** `ginko://pkg/install?id=<id>[&version=<ver>]` 深度链接解析结果。 */
export type PackageDeepLink = {
  action: 'install'
  packageId: PlatformPackageId
  version?: string
}

/**
 * 解析 `ginko://` 插件安装深度链接（零信任入参：只接受白名单 `id` 与可选 `version`）。
 * 非法协议、未知路径、非法 id/version 或携带任意外部 URL 均返回 `null`（fail-closed）。
 */
export function parsePackageDeepLink(rawUrl: string): PackageDeepLink | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'ginko:') return null
  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname.replace(/^\/+|\/+$/g, '').toLowerCase()
  if (host !== 'pkg' || path !== 'install') return null

  const id = parsed.searchParams.get('id')?.trim() ?? ''
  if (!isValidPackageId(id)) return null

  const rawVersion = parsed.searchParams.get('version')?.trim()
  if (rawVersion !== undefined && rawVersion !== '') {
    if (!PACKAGE_SEMVER_PATTERN.test(rawVersion)) return null
    return { action: 'install', packageId: id, version: rawVersion }
  }
  return { action: 'install', packageId: id }
}

/**
 * 归一化「已启动平台包 id」列表：
 * - 非数组 / 非法元素 → 丢弃（fail-safe：宁可少启动，绝不多注册能力）；
 * - 传入 `allowedIds`（本地已安装包集合）时仅保留其中的 id；
 * - 去重并按字母序稳定输出（跨窗口 / 重启顺序确定）。
 */
export function normalizeStartedPackageIds(value: unknown, allowedIds?: ReadonlySet<string>): PlatformPackageId[] {
  if (!Array.isArray(value)) return []
  const started = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !isValidPackageId(item)) continue
    if (allowedIds !== undefined && !allowedIds.has(item)) continue
    started.add(item)
  }
  return [...started].sort()
}

/** 客户端版本更新按需检查入参（零后台遥测，仅显式调用时请求）。 */
export type AppUpdateCheckInput = {
  endpointUrl?: string
}

/** 客户端版本更新按需检查结果。 */
export type AppUpdateCheckOutput = {
  currentVersion: string
  latestVersion: string
  updateAvailable: boolean
  releaseUrl: string
  notes?: string
}
