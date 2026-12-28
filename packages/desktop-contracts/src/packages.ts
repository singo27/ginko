/**
 * 官方托管插件商店与已安装平台包契约（跨 main / renderer 共享的纯类型与纯函数）。
 *
 * 权威出处：`docs/decisions/05-packages-rpa-and-data.md`、`docs/decisions/0032`、
 * `docs/design/03-packages/packages.md` §4 / §7。
 *
 * - **纯净底座零内置**：取消旧 `BUILTIN_PLATFORM_PACKAGES` 静态目录硬编码，壳层完全由
 *   main 投影的 `app.installedPackages` 与 `app.packageStore` 驱动渲染（I9）；
 * - **安装 ≠ 启动**：商店安装仅落盘并记录 `registry.json` v2，启用仍需人在设置页显式调用
 *   `pkg_start`（`human-only`）；
 * - **零特权桥深度链接**：`parsePackageDeepLink` 仅提取严格白名单 `id` 与可选 `version`，
 *   丢弃任何外部 URL 或额外参数。
 */
import type { ScriptPermission } from './platform-declarations'
import type {
  PackageAccess,
  PackageAccent,
  PackageCategory,
  PackagePermissionDiff,
  PlatformPackageAuthor,
  PlatformPackageDisplayPortal,
  PlatformPackageDisplayScript,
  PlatformPackagePeerAccess,
  PlatformPackagePeerExports,
  PlatformPackagePlatform,
} from './platform-package'
import type { SkillSummary } from './skills'

/** 平台包 id（小写字母开头，允许小写字母、数字与连字符）。 */
export type PlatformPackageId = string

/** `.gpkg` 归档与解包安全上限（宿主 `archive.ts` 与打包工具 `pkg-tool.mjs` 单一真源）。 */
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

/** 默认内置官方公开订阅源 id（`0033` §2.1）。 */
export const OFFICIAL_PUBLIC_FEED_ID = 'official-public'

/** 默认官方网页版商店地址（可通过环境变量 `GINKO_PACKAGE_STORE_WEB_URL` 覆盖）。 */
export const DEFAULT_PACKAGE_STORE_WEB_URL = 'https://ginko.tapi.fun/store'

/** 订阅源验签信任模式闭集（`0033` §2.1）。 */
export const PACKAGE_FEED_TRUST_MODES = ['official', 'custom-key'] as const

export type PackageFeedTrustMode = (typeof PACKAGE_FEED_TRUST_MODES)[number]

/** 自定义订阅源的专属 Ed25519 公钥信任根（严禁覆盖内置官方 `keyId`）。 */
export type PackageFeedCustomTrustRoot = {
  keyId: string
  publicKeyPem: string
}

/** 插件商店订阅源配置（持久化于 `app_settings['pkg.feeds']`；不含明文 Token）。 */
export type PackageFeedConfig = {
  id: string
  name: string
  url: string
  enabled: boolean
  trustMode: PackageFeedTrustMode
  customTrustRoot?: PackageFeedCustomTrustRoot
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
  trustMode: PackageFeedTrustMode
  customTrustRoot?: PackageFeedCustomTrustRoot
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
    customTrustRoot?: PackageFeedCustomTrustRoot | null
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

/** 商店版本条目里的声明式风险摘要（供浏览；安装/升级确认时仍以实际 manifest 与签名校验为准）。 */
export type StorePackageRiskSummary = {
  origins: readonly string[]
  permissions: readonly ScriptPermission[]
  downloadHosts: readonly string[]
  writeActions: readonly string[]
  hasAdapterJs: boolean
  /** 诚实原生扩展披露：该插件是否包含在用户 OS 账户下运行的独立伴生原生后台进程。 */
  hasCompanion?: boolean
  /** 可选：该版本声明访问的目标包 id（来自 `peerAccess.targetPackageId`）。 */
  peerAccessTarget?: PlatformPackageId
  /** 可选：该版本声明调用的跨包工具（来自 `peerAccess.tools`）。 */
  peerTools?: readonly string[]
  /** 可选：该版本声明共享的跨包绑定域（来自 `peerAccess.bindingScopes`）。 */
  peerBindingScopes?: readonly string[]
  /** 可选：该版本声明向外导出的跨包工具（来自 `peerExports.tools`）。 */
  peerExports?: readonly string[]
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
  kind: 'platform' | 'domain'
  latest: string
  /** 可选：作者元数据（`0033` §2.2）。 */
  author?: PlatformPackageAuthor
  /** 可选：可见性（缺省 `'public'`；`'private'` 公开橱窗 `versions: []`）。 */
  access?: PackageAccess
  /** 可选：多源合并后归属订阅源 id。 */
  feedId?: string
  /** 可选：多源合并后归属订阅源信任模式。 */
  trustMode?: PackageFeedTrustMode
  display: StorePackageDisplay
  /** 可选：私有橱窗（`access === 'private' && versions.length === 0`）的顶层声明式风险摘要。 */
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
  /** 可选：随目录一并 Ed25519 签名的吊销列表（CRL）。 */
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
  /** 可选：安装包来源订阅源 id（防跨源覆盖，`0033` §2.1）。 */
  feedId?: string
  /** 可选：安装包来源订阅源信任模式（`'official' | 'custom-key'`）。 */
  trustMode?: PackageFeedTrustMode
  /** 可选：包清单声明的作者元数据。 */
  author?: PlatformPackageAuthor
  /** 可选：包清单声明的可见性。 */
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
  permissions: readonly ScriptPermission[]
  /** 可选：包清单声明的平台会话类型（用于 `PeerPackageRuntimeView` 投影）。 */
  platforms?: readonly PlatformPackagePlatform[]
  /** 可选：包清单声明的跨包提供方声明。 */
  peerExports?: PlatformPackagePeerExports
  /** 可选：包清单声明的跨包消费方声明。 */
  peerAccess?: PlatformPackagePeerAccess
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
  /** 可选：按订阅源分别持久化的最新已见目录序号（防单源回滚）。 */
  catalogSeqByFeed?: Readonly<Record<string, number>>
  /** 可选：当前已配置的全部订阅源列表（不含 Token 明文）。 */
  feeds?: readonly PackageFeedConfig[]
  /** 可选：各订阅源独立拉取状态摘要。 */
  feedStatuses?: readonly PackageFeedRuntimeStatus[]
  updateCount: number
  errorMessage?: string
  catalog?: StoreCatalog
}

/** 安装 / 升级前的预览载荷（供确认弹窗渲染版本、兼容性与机械权限 Diff）。 */
export type PackageInstallPreview = {
  packageId: PlatformPackageId
  kind: 'platform' | 'domain'
  currentVersion?: string
  targetVersion: string
  /** 可选：本次安装/升级目标来源订阅源 id。 */
  feedId?: string
  /** 可选：目标来源订阅源信任模式。 */
  trustMode?: PackageFeedTrustMode
  /** 可选：作者元数据。 */
  author?: PlatformPackageAuthor
  /** 可选：包可见性。 */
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
 *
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
  /** 可选：覆盖更新清单或 GitHub Releases 检查端点（仅允许 https:// 或本机回环 http://127.0.0.1 / localhost）。 */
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

/** M3 本地草稿随包 `0032` P2 技能模板入参。 */
export type PackageDraftSkillInput = {
  slug?: string
  name?: string
  whenToUse?: string
  avoidWhen?: string
  tools?: readonly string[]
  samplePrompts?: readonly string[]
  body?: string
}

/** `pkg_draft`：在 `<userData>/drafts/<packageId>/` 起草或更新本地插件草稿入参。 */
export type PackageDraftInput = {
  packageId: PlatformPackageId
  version?: string
  name?: string
  shortBadge?: string
  accent?: PackageAccent
  category?: PackageCategory
  description?: string
  origins?: readonly string[]
  permissions?: readonly ScriptPermission[]
  downloadHosts?: readonly string[]
  manifest?: Record<string, unknown>
  endpoints?: readonly Record<string, unknown>[]
  schemas?: Readonly<Record<string, Record<string, unknown>>>
  skill?: PackageDraftSkillInput
  overwrite?: boolean
}

/** `pkg_draft` 返回结果。 */
export type PackageDraftOutput = {
  ok: true
  packageId: PlatformPackageId
  version: string
  draftDir: string
  files: string[]
  skillId: string
  hash: string
}

/** `pkg_trial`：对 `<userData>/drafts/<packageId>/` 执行只读校验与权限 Diff 试跑入参。 */
export type PackageTrialInput = {
  packageId: PlatformPackageId
  /** 可选：按只读 `endpointId` 传入样本响应载荷，执行离线 `response.schema` 校验试跑。 */
  dryRunSamples?: Readonly<Record<string, unknown>>
}

export type PackageTrialIssueStage = 'tree' | 'manifest' | 'endpoints' | 'content' | 'skills' | 'dry-run'

export type PackageTrialIssue = {
  stage: PackageTrialIssueStage
  message: string
  path?: string
}

export type PackageTrialDryRunResult = {
  endpointId: string
  schemaPath?: string
  ok: boolean
  error?: string
}

/** `pkg_trial` 返回结果（绝不将未签名草稿写入 `<userData>/packages/`，守 I24）。 */
export type PackageTrialOutput = {
  ok: true
  valid: boolean
  packageId: PlatformPackageId
  version?: string
  draftDir: string
  hash?: string
  installedToProduction: false
  issues: PackageTrialIssue[]
  skills: SkillSummary[]
  endpointCount: number
  readEndpointIds: string[]
  writeEndpointIds: string[]
  dryRunResults: PackageTrialDryRunResult[]
  diff?: PackagePermissionDiff
}
