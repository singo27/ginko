/**
 * 平台包组件图契约（M2 D1 / P1）：清单校验与激活集解析的纯类型 + 纯函数。
 *
 * 权威出处：`docs/design/03-packages/packages.md` §10、`docs/decisions/05-packages-rpa-and-data.md`。
 *
 * 纯度（`docs/decisions/0033`）：本模块零 `node:` / `electron` / `vue` / 第三方运行时依赖，
 * 不读文件、不解析 YAML、不做哈希。整目录 `sha256` 校验需要 `node:crypto`，属于
 * `apps/desktop` 的包 loader，不进入本包。
 *
 * 键空间（§10.1）：
 * - `service:<name>`：宿主 Seam，由宿主提供（声明里只 `requires`）；
 * - `domain:<id>@<range>`：领域包依赖，由宿主环境提供（声明里只 `requires`）；
 * - `platform:` / `identity:` / `endpoint:` / `script:` / `source:` / `action:` / `ui:`：
 *   包内 `provides`，必须能在同一清单里找到提供者，否则视为悬空 `requires` 拒载；
 *   包**不得自证** `service:` / `domain:` / `tool:` / `gate:` 提供（fail-closed）。
 */

import type { CapabilityTier } from './capability-spec'
import { SCRIPT_PERMISSIONS, type ScriptPermission } from './platform-declarations'

/** 组件种类闭集（§10.1）。 */
export const COMPONENT_KINDS = ['platform', 'identity', 'endpoints', 'script', 'source', 'action', 'ui'] as const

export type ComponentKind = (typeof COMPONENT_KINDS)[number]

/** 平台包徽标色板闭集（`0064`：壳层语义类映射，禁止包内注入任意 CSS）。 */
export const PACKAGE_ACCENTS = ['slate', 'orange', 'rose', 'indigo', 'emerald', 'amber', 'sky', 'violet'] as const

export type PackageAccent = (typeof PACKAGE_ACCENTS)[number]

/** 商店与设置展示分类闭集（`0064`）。 */
export const PACKAGE_CATEGORIES = ['ecommerce', 'social', 'marketing', 'analytics', 'tools'] as const

export type PackageCategory = (typeof PACKAGE_CATEGORIES)[number]

/** 平台包可见性闭集（`0033`：缺省 `'public'`；`'private'` 公开橱窗不暴露 `.gpkg` 路径）。 */
export const PACKAGE_ACCESS_MODES = ['public', 'private'] as const

export type PackageAccess = (typeof PACKAGE_ACCESS_MODES)[number]

export const DEFAULT_PACKAGE_ACCESS: PackageAccess = 'public'

/** 跨包伴生信任策略闭集（`0033`：缺省 `'official'`，仅信任内置官方根公钥签名的调用包）。 */
export const PEER_TRUST_POLICIES = ['official', 'any'] as const

export type PeerTrustPolicy = (typeof PEER_TRUST_POLICIES)[number]

export const DEFAULT_PEER_TRUST_POLICY: PeerTrustPolicy = 'official'

/** 平台包作者声明（入 `package.yaml` 白名单与 I24 哈希）。 */
export type PlatformPackageAuthor = {
  id: string
  name: string
  contact?: string
  url?: string
}

/** 跨包伴生提供方声明（`0033` §3.1；缺省全部拒绝）。 */
export type PlatformPackagePeerExports = {
  tools: readonly string[]
  allowShareEntityBindings?: boolean
  trustPolicy?: PeerTrustPolicy
}

/** 跨包伴生消费方声明（`0033` §3.1；`targetPackageId` 须合法且不能等于自身 `id`）。 */
export type PlatformPackagePeerAccess = {
  targetPackageId: string
  tools: readonly string[]
  shareEntityBindings?: boolean
  bindingScopes?: readonly string[]
}

/** 激活三态（§10.3）。 */
export const ACTIVATIONS = ['required', 'optional', 'gated'] as const

export type Activation = (typeof ACTIVATIONS)[number]

/** inactive 节点的稳定原因闭集（§10.3）；新增需 schema 变更并同步设计文档。 */
export const ACTIVATION_REASONS = ['dependency-missing', 'not-recorded', 'approval-required', 'domain-missing'] as const

export type ActivationReason = (typeof ACTIVATION_REASONS)[number]

/** gated 节点的闸门声明：只承载「未满足时写进快照的稳定原因」，不承载判定逻辑。 */
export type ComponentGate = {
  reason: ActivationReason
}

/** 清单里的一个组件节点（声明，不是执行体；包内 JS 仍只进页外驱动器）。 */
export type PackageComponent = {
  id: string
  kind: ComponentKind
  activation: Activation
  gate?: ComponentGate
  requires: readonly string[]
  provides: readonly string[]
}

/** 包声明的平台会话类型（`packages.md` §6 / §7 的 `session.platform` 必须属其之一）。 */
export type PlatformPackagePlatform = {
  id: string
  label?: string
}

/** 下载域白名单：精确 host，禁止通配。 */
export type PlatformPackageDownload = {
  allowedHosts?: readonly string[]
}

/** 声明式只读身份探测提示：允许插件按需声明广告主/子账号的 URL 查询参数名或 JSON 字段别名（零平台硬编码）。 */
export type PlatformPackageIdentityProbe = {
  advertiserQueryParams?: readonly string[]
  advertiserJsonFields?: readonly string[]
}

/** 底座兼容性声明（`0064`）：`minAppVersion` 为严格 semver。 */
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

/** `package.yaml` 展示元数据（`0064`：取代静态 `BUILTIN_PLATFORM_PACKAGES` 硬编码）。 */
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

/** 升级 / 安装前的机械权限 Diff（纯函数计算，不可由远程描述伪造）。 */
export type PackagePermissionDiff = {
  isFirstInstall: boolean
  addedOrigins: readonly string[]
  removedOrigins: readonly string[]
  addedPermissions: readonly ScriptPermission[]
  removedPermissions: readonly ScriptPermission[]
  addedDownloadHosts: readonly string[]
  removedDownloadHosts: readonly string[]
  addedDependencies: readonly string[]
  removedDependencies: readonly string[]
  addedWriteActions: readonly string[]
  addedPeerTools: readonly string[]
  removedPeerTools: readonly string[]
  addedPeerBindingScopes: readonly string[]
  addedPeerExports: readonly string[]
  hasAdapterJsChange: boolean
  hasRiskExpansion: boolean
}

/** `package.yaml` 的平台包清单（M2 只解析这些字段；哈希与文件列表由 loader 处理）。 */
export type PlatformPackageManifest = {
  id: string
  version: string
  sdk: 1
  kind: 'platform'
  /** 作者声明（入白名单与 I24 哈希）。 */
  author?: PlatformPackageAuthor
  /** 可见性：`'public'`（缺省）或 `'private'`。 */
  access?: PackageAccess
  compatibility?: PlatformPackageCompatibility
  display?: PlatformPackageDisplay
  origins: readonly string[]
  /** 平台会话类型（`console` / `analytics` 等），id 非空且去重。 */
  platforms?: readonly PlatformPackagePlatform[]
  /** 脚本权限九域闭集（`SCRIPT_PERMISSIONS`），去重归一化。 */
  permissions?: readonly ScriptPermission[]
  dependencies?: Readonly<Record<string, string>>
  components: readonly PackageComponent[]
  /** 下载域白名单（只声明，宿主按此校验；非空、去重、禁止通配）。 */
  download?: PlatformPackageDownload
  /** 声明式身份探测字段提示（可选）。 */
  identityProbe?: PlatformPackageIdentityProbe
  /** 跨包伴生提供方声明（可选；缺省拒绝一切跨包调用）。 */
  peerExports?: PlatformPackagePeerExports
  /** 跨包伴生消费方声明（可选）。 */
  peerAccess?: PlatformPackagePeerAccess
}

/** 图问题码闭集。 */
export type GraphIssueCode =
  | 'invalid-manifest'
  | 'unknown-kind'
  | 'duplicate-id'
  | 'duplicate-provide'
  | 'dangling-require'
  | 'cycle'
  | 'required-inactive'

/** 一条可诊断的图问题；`componentId` / `path` 在能定位到具体节点或字段时给出。 */
export type GraphIssue = {
  code: GraphIssueCode
  message: string
  componentId?: string
  /** 字段路径（如 `platforms[0].id` / `components[0].foo`），未知字段 fail-closed 时必带。 */
  path?: string
}

/** `validatePlatformPackageManifest` 的结果：成功返回归一化后的清单，失败返回全部问题。 */
export type ManifestValidationResult =
  | { ok: true; manifest: PlatformPackageManifest }
  | { ok: false; issues: GraphIssue[] }

/** 激活集解析结果。`active` 按拓扑序（依赖在前），`inactive` 按清单书写顺序。 */
export type GraphResolution = {
  active: readonly PackageComponent[]
  inactive: readonly { componentId: string; reason: ActivationReason }[]
  issues: readonly GraphIssue[]
}

/** 归一化后的 inactive 节点。 */
export type InactiveComponent = {
  componentId: string
  reason: ActivationReason
}

/**
 * 平台包快照（§10.3 / §10.4，`decisions/0048` §3.3）：投影，不是第二套状态真源。
 *
 * 未启动的包不产生快照，因此 `status` 当前只有 `active`；`inactiveNodes` 必须暴露
 * 「为什么没有这个工具」，`reason` 只取闭集，禁止自由文本。`frozenDeps` 是运行时冻结的
 * 依赖范围（P1 尚无领域包运行时），不是实际解析出的版本。
 *
 * 工具派生（`tool-derivation.ts` / §5 / §10.4）：`tools` 只含目标节点 active 的工具，
 * `inactiveTools` 解释「为什么没有这个工具」，`toolIssues` 是声明层可诊断问题（不阻断包）。
 * 三字段可选：M1 快照与既有字面量不携带它们，运行时始终写入显式 `[]` 便于壳层读取。
 */
export type PlatformPackageSnapshot = {
  id: string
  version: string
  hash: string
  status: 'active'
  activeNodes: readonly string[]
  inactiveNodes: readonly { componentId: string; reason: ActivationReason }[]
  frozenDeps: Readonly<Record<string, string>>
  tools?: readonly { name: string; uses: string; tier: CapabilityTier }[]
  inactiveTools?: readonly { name: string; uses: string; reason: ActivationReason }[]
  toolIssues?: readonly { name: string; message: string }[]
}

const COMPONENT_KIND_SET: ReadonlySet<string> = new Set<string>(COMPONENT_KINDS)
const ACTIVATION_SET: ReadonlySet<string> = new Set<string>(ACTIVATIONS)
const ACTIVATION_REASON_SET: ReadonlySet<string> = new Set<string>(ACTIVATION_REASONS)
const SCRIPT_PERMISSION_SET: ReadonlySet<string> = new Set<string>(SCRIPT_PERMISSIONS)
const PACKAGE_ACCENT_SET: ReadonlySet<string> = new Set<string>(PACKAGE_ACCENTS)
const PACKAGE_CATEGORY_SET: ReadonlySet<string> = new Set<string>(PACKAGE_CATEGORIES)
const PACKAGE_ACCESS_SET: ReadonlySet<string> = new Set<string>(PACKAGE_ACCESS_MODES)
const PEER_TRUST_POLICY_SET: ReadonlySet<string> = new Set<string>(PEER_TRUST_POLICIES)

/** 清单顶层字段白名单：白名单外字段 fail-closed。 */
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
  'permissions',
  'dependencies',
  'components',
  'download',
  'identityProbe',
  'peerExports',
  'peerAccess',
])
const AUTHOR_FIELDS: ReadonlySet<string> = new Set(['id', 'name', 'contact', 'url'])
const PEER_EXPORTS_FIELDS: ReadonlySet<string> = new Set(['tools', 'allowShareEntityBindings', 'trustPolicy'])
const PEER_ACCESS_FIELDS: ReadonlySet<string> = new Set([
  'targetPackageId',
  'tools',
  'shareEntityBindings',
  'bindingScopes',
])
const AUTHOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const MANIFEST_PACKAGE_ID_PATTERN = /^[a-z][a-z0-9-]*$/
const PEER_TOOL_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/
const PEER_SCOPE_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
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
const IDENTITY_PROBE_FIELDS: ReadonlySet<string> = new Set(['advertiserQueryParams', 'advertiserJsonFields'])
const PROBE_FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
/** 组件字段白名单：白名单外字段 fail-closed。 */
const COMPONENT_FIELDS: ReadonlySet<string> = new Set(['id', 'kind', 'activation', 'gate', 'requires', 'provides'])
const COMPONENT_GATE_FIELDS: ReadonlySet<string> = new Set(['reason'])

/** 组件 id 格式：字母开头，允许字母数字与 `. _ -`。 */
const COMPONENT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/

/** 包内 `provides` 允许的命名空间：包不得自证宿主 Seam / 领域依赖 / 工具与闸门键。 */
const PROVIDES_PATTERN = /^(platform|identity|endpoint|script|source|action|ui):(.+)$/

/** `requires` 额外允许宿主 Seam（`service:`）与领域包依赖（`domain:`）。 */
const REQUIRES_PATTERN = /^(platform|identity|endpoint|script|source|action|ui|service|domain):(.+)$/

/** kind → 必须匹配的 provides 前缀（§10.2 键空间表）。 */
const PROVIDE_PREFIX_BY_KIND: Readonly<Record<ComponentKind, string>> = {
  platform: 'platform:',
  identity: 'identity:',
  endpoints: 'endpoint:',
  script: 'script:',
  source: 'source:',
  action: 'action:',
  ui: 'ui:',
}

/**
 * `externalKeys` 中表示某 gated 节点闸门已满足的键：`gate:<componentId>`。
 *
 * `gate` 只声明「未满足时为什么跳过」，录制 / 审批 / 领域是否就绪属于宿主事实，不在清单里。
 * 宿主在这些事实成立时把该键放进 `externalKeys`，gated 节点才可激活；不放则依赖满足后
 * 仍按 `gate.reason` 保持 inactive（即「未满足闸门」）。
 */
export function gateSatisfactionKey(componentId: string): string {
  return `gate:${componentId}`
}

/** 返回清单解析后的可见性（缺省 `'public'`）。 */
export function resolvePackageAccess(manifest: Pick<PlatformPackageManifest, 'access'>): PackageAccess {
  return manifest.access ?? DEFAULT_PACKAGE_ACCESS
}

/** 返回 `peerExports` 生效信任策略（缺省 `'official'`）。 */
export function resolvePeerTrustPolicy(peerExports: PlatformPackagePeerExports | undefined): PeerTrustPolicy {
  return peerExports?.trustPolicy ?? DEFAULT_PEER_TRUST_POLICY
}

/**
 * 校验任意输入是否为合法平台包清单。
 *
 * 校验范围（`packages.md` §7 / §10）：
 * - 字段形状、**顶层未知字段 fail-closed**（`invalid-manifest`，带字段路径）；
 * - `sdk: 1` / `kind: platform`、`origins`、`platforms`、`permissions`（`SCRIPT_PERMISSIONS` 闭集）、
 *   `download.allowedHosts`（精确 host，禁止通配）；
 * - 组件：id 格式、kind / activation / gate 闭集、`provides` 只允许包内命名空间、
 *   `requires` 允许包内命名空间与 `service:` / `domain:`、`provides` 至少一条且与 kind 对应；
 * - 重复 id、重复 provides、悬空 requires、依赖环；`components` 非空且至少一个 platform 节点。
 *
 * `required` 节点缺外部依赖属于运行期激活事实（需要 `externalKeys`），由
 * `resolveComponentGraph` 报告。返回的是归一化副本：`requires` 缺省归一为 `[]`
 * （§10.5 的 platform 节点示例省略该字段），不保留输入对象上的未知字段。
 */
export function validatePlatformPackageManifest(input: unknown): ManifestValidationResult {
  if (!isRecord(input)) {
    return { ok: false, issues: [issue('invalid-manifest', '平台包清单必须是对象')] }
  }

  const issues: GraphIssue[] = []
  rejectUnknownFields(input, MANIFEST_FIELDS, '', issues)

  const id = nonEmptyString(input['id'])
  if (id === undefined) issues.push(issue('invalid-manifest', '清单 id 必须是非空字符串'))

  const version = nonEmptyString(input['version'])
  if (version === undefined) issues.push(issue('invalid-manifest', '清单 version 必须是非空字符串'))

  if (input['sdk'] !== 1) issues.push(issue('invalid-manifest', '清单 sdk 必须为 1'))

  if (input['kind'] !== 'platform') issues.push(issue('invalid-manifest', "清单 kind 必须为 'platform'"))

  const origins = readManifestOrigins(input['origins'], issues)
  const author = readOptionalAuthor(input['author'], issues)
  const access = readOptionalAccess(input['access'], issues)
  const compatibility = readOptionalCompatibility(input['compatibility'], issues)
  const display = readOptionalDisplay(input['display'], origins, issues)
  const platforms = readOptionalPlatforms(input['platforms'], issues)
  const permissions = readOptionalPermissions(input['permissions'], issues)
  const dependencies = readDependencies(input['dependencies'], issues)
  const download = readOptionalDownload(input['download'], issues)
  const identityProbe = readOptionalIdentityProbe(input['identityProbe'], issues)
  const peerExports = readOptionalPeerExports(input['peerExports'], issues)
  const peerAccess = readOptionalPeerAccess(input['peerAccess'], id, issues)

  const rawComponents = input['components']
  if (!Array.isArray(rawComponents)) {
    issues.push(issue('invalid-manifest', '清单 components 必须是数组'))
    return { ok: false, issues }
  }
  if (rawComponents.length === 0) {
    issues.push(issue('invalid-manifest', '清单 components 不能为空'))
  }

  const components: PackageComponent[] = []
  for (const [index, rawComponent] of rawComponents.entries()) {
    const component = parsePackageComponent(rawComponent, index, issues)
    if (component !== undefined) components.push(component)
  }

  if (components.length > 0 && !components.some((component) => component.kind === 'platform')) {
    issues.push(issue('invalid-manifest', '清单 components 至少需要一个 kind: platform 节点'))
  }

  if (issues.length > 0) return { ok: false, issues }

  const inspection = inspectComponentGraph(components)
  if (inspection.issues.length > 0) return { ok: false, issues: inspection.issues }

  // 上面的 early return 已保证这些变量非 undefined；这里显式收窄，避免非空断言。
  if (id === undefined || version === undefined || origins === undefined) {
    return { ok: false, issues }
  }

  const manifest: PlatformPackageManifest = {
    id,
    version,
    sdk: 1,
    kind: 'platform',
    ...(author === undefined ? {} : { author }),
    ...(access === undefined ? {} : { access }),
    ...(compatibility === undefined ? {} : { compatibility }),
    ...(display === undefined ? {} : { display }),
    origins,
    ...(platforms === undefined ? {} : { platforms }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(dependencies === undefined ? {} : { dependencies }),
    components,
    ...(download === undefined ? {} : { download }),
    ...(identityProbe === undefined ? {} : { identityProbe }),
    ...(peerExports === undefined ? {} : { peerExports }),
    ...(peerAccess === undefined ? {} : { peerAccess }),
  }
  return { ok: true, manifest }
}

/** 比较两个 semver（主版本/次版本/修订号数值比较；正式版高于预发布版；预发布段按 SemVer 2.0.0 逐段比较）。 */
export function compareSemver(left: string, right: string): number {
  const leftParsed = parseSemverParts(left)
  const rightParsed = parseSemverParts(right)
  const length = Math.max(leftParsed.core.length, rightParsed.core.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (leftParsed.core[index] ?? 0) - (rightParsed.core[index] ?? 0)
    if (diff !== 0) return diff
  }
  if (leftParsed.prerelease === rightParsed.prerelease) return 0
  if (leftParsed.prerelease === '') return 1
  if (rightParsed.prerelease === '') return -1
  return comparePrerelease(leftParsed.prerelease, rightParsed.prerelease)
}

/** 判定当前浏览器底座版本是否满足插件声明的 `minAppVersion`。 */
export function isAppVersionCompatible(appVersion: string, minAppVersion: string | undefined): boolean {
  if (minAppVersion === undefined || minAppVersion.trim() === '') return true
  if (!SEMVER_PATTERN.test(appVersion) || !SEMVER_PATTERN.test(minAppVersion)) return false
  return compareSemver(appVersion, minAppVersion) >= 0
}

/**
 * 机械计算两个包版本之间的权限/风险 Diff（`0064`）：
 * - `prev === undefined` 为首次安装，全部声明均归入新增集合；
 * - 升级时任何新增 `origins` / `permissions` / `download.allowedHosts` / `writeActions` /
 *   `adapter.js` 变更都将 `hasRiskExpansion` 置为 `true`。
 */
export function diffPackageManifests(
  prev: PlatformPackageManifest | undefined,
  next: PlatformPackageManifest,
  extras: {
    prevWriteActions?: readonly string[]
    nextWriteActions?: readonly string[]
    prevAdapterHash?: string | null
    nextAdapterHash?: string | null
  } = {},
): PackagePermissionDiff {
  const prevOrigins = new Set(prev?.origins ?? [])
  const nextOrigins = new Set(next.origins)
  const addedOrigins = [...nextOrigins].filter((item) => !prevOrigins.has(item))
  const removedOrigins = [...prevOrigins].filter((item) => !nextOrigins.has(item))

  const prevPermissions = new Set<ScriptPermission>(prev?.permissions ?? [])
  const nextPermissions = new Set<ScriptPermission>(next.permissions ?? [])
  const addedPermissions = [...nextPermissions].filter((item) => !prevPermissions.has(item))
  const removedPermissions = [...prevPermissions].filter((item) => !nextPermissions.has(item))

  const prevHosts = new Set(prev?.download?.allowedHosts ?? [])
  const nextHosts = new Set(next.download?.allowedHosts ?? [])
  const addedDownloadHosts = [...nextHosts].filter((item) => !prevHosts.has(item))
  const removedDownloadHosts = [...prevHosts].filter((item) => !nextHosts.has(item))

  const prevDeps = new Set(Object.entries(prev?.dependencies ?? {}).map(([k, v]) => `${k}@${v}`))
  const nextDeps = new Set(Object.entries(next.dependencies ?? {}).map(([k, v]) => `${k}@${v}`))
  const addedDependencies = [...nextDeps].filter((item) => !prevDeps.has(item))
  const removedDependencies = [...prevDeps].filter((item) => !nextDeps.has(item))

  const prevWrites = new Set(extras.prevWriteActions ?? [])
  const nextWrites = new Set(extras.nextWriteActions ?? [])
  const addedWriteActions = [...nextWrites].filter((item) => !prevWrites.has(item))

  const prevPeerTools = new Set(peerAccessToolEntries(prev?.peerAccess))
  const nextPeerTools = new Set(peerAccessToolEntries(next.peerAccess))
  const addedPeerTools = [...nextPeerTools].filter((item) => !prevPeerTools.has(item))
  const removedPeerTools = [...prevPeerTools].filter((item) => !nextPeerTools.has(item))

  const prevPeerBindingScopes = new Set(peerAccessBindingScopeEntries(prev?.peerAccess))
  const nextPeerBindingScopes = new Set(peerAccessBindingScopeEntries(next.peerAccess))
  const addedPeerBindingScopes = [...nextPeerBindingScopes].filter((item) => !prevPeerBindingScopes.has(item))

  const prevPeerExports = new Set(prev?.peerExports?.tools ?? [])
  const nextPeerExports = new Set(next.peerExports?.tools ?? [])
  const addedPeerExports = [...nextPeerExports].filter((item) => !prevPeerExports.has(item))

  const widenedPeerExportBindings =
    prev?.peerExports?.allowShareEntityBindings !== true && next.peerExports?.allowShareEntityBindings === true
  const widenedPeerExportTrust =
    resolvePeerTrustPolicy(prev?.peerExports) === 'official' &&
    next.peerExports !== undefined &&
    resolvePeerTrustPolicy(next.peerExports) === 'any'

  const prevAdapter = extras.prevAdapterHash ?? null
  const nextAdapter = extras.nextAdapterHash ?? null
  const hasAdapterJsChange = nextAdapter !== null && nextAdapter !== prevAdapter

  const hasRiskExpansion =
    addedOrigins.length > 0 ||
    addedPermissions.length > 0 ||
    addedDownloadHosts.length > 0 ||
    addedWriteActions.length > 0 ||
    addedPeerTools.length > 0 ||
    addedPeerBindingScopes.length > 0 ||
    addedPeerExports.length > 0 ||
    widenedPeerExportBindings ||
    widenedPeerExportTrust ||
    hasAdapterJsChange

  return {
    isFirstInstall: prev === undefined,
    addedOrigins,
    removedOrigins,
    addedPermissions,
    removedPermissions,
    addedDownloadHosts,
    removedDownloadHosts,
    addedDependencies,
    removedDependencies,
    addedWriteActions,
    addedPeerTools,
    removedPeerTools,
    addedPeerBindingScopes,
    addedPeerExports,
    hasAdapterJsChange,
    hasRiskExpansion,
  }
}

function peerAccessToolEntries(peerAccess: PlatformPackagePeerAccess | undefined): string[] {
  if (peerAccess === undefined) return []
  return peerAccess.tools.map((tool) => `${peerAccess.targetPackageId}:${tool}`)
}

function peerAccessBindingScopeEntries(peerAccess: PlatformPackagePeerAccess | undefined): string[] {
  if (peerAccess === undefined || peerAccess.shareEntityBindings !== true) return []
  if (peerAccess.bindingScopes !== undefined && peerAccess.bindingScopes.length > 0) {
    return peerAccess.bindingScopes.map((scope) => `${peerAccess.targetPackageId}:${scope}`)
  }
  return [`${peerAccess.targetPackageId}:*`]
}

function readOptionalAuthor(value: unknown, issues: GraphIssue[]): PlatformPackageAuthor | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('invalid-manifest', '清单 author 必须是对象', undefined, 'author'))
    return undefined
  }
  const before = issues.length
  rejectUnknownFields(value, AUTHOR_FIELDS, 'author', issues)

  const id = nonEmptyString(value['id'])
  if (id === undefined || !AUTHOR_ID_PATTERN.test(id) || id.includes('..')) {
    issues.push(
      issue(
        'invalid-manifest',
        '清单 author.id 必须是合法非空标识符（1–64 字符，仅允许字母数字与 . _ -，禁止 ..）',
        undefined,
        'author.id',
      ),
    )
  }

  const name = nonEmptyString(value['name'])
  if (name === undefined || [...name].length > 128) {
    issues.push(issue('invalid-manifest', '清单 author.name 必须是 1–128 字符的非空字符串', undefined, 'author.name'))
  }

  let contact: string | undefined
  if (value['contact'] !== undefined) {
    const parsedContact = nonEmptyString(value['contact'])
    if (parsedContact === undefined || [...parsedContact].length > 256 || /[\0\r\n]/.test(parsedContact)) {
      issues.push(
        issue(
          'invalid-manifest',
          '清单 author.contact 若声明必须是 1–256 字符且不含控制字符的非空字符串',
          undefined,
          'author.contact',
        ),
      )
    } else {
      contact = parsedContact
    }
  }

  let url: string | undefined
  if (value['url'] !== undefined) {
    const parsedUrlStr = nonEmptyString(value['url'])
    if (parsedUrlStr === undefined) {
      issues.push(issue('invalid-manifest', '清单 author.url 若声明必须是非空字符串', undefined, 'author.url'))
    } else {
      let parsed: URL | undefined
      try {
        parsed = new URL(parsedUrlStr)
      } catch {
        issues.push(issue('invalid-manifest', `清单 author.url 不可解析：${parsedUrlStr}`, undefined, 'author.url'))
      }
      if (parsed !== undefined) {
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'mailto:') {
          issues.push(
            issue(
              'invalid-manifest',
              `清单 author.url 只允许 https://、http:// 或 mailto:：${parsedUrlStr}`,
              undefined,
              'author.url',
            ),
          )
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

function readOptionalAccess(value: unknown, issues: GraphIssue[]): PackageAccess | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !PACKAGE_ACCESS_SET.has(value)) {
    issues.push(
      issue('invalid-manifest', `清单 access 必须是 ${PACKAGE_ACCESS_MODES.join(' / ')} 之一`, undefined, 'access'),
    )
    return undefined
  }
  return value as PackageAccess
}

function readPeerToolList(raw: unknown, fieldPath: string, issues: GraphIssue[]): string[] | undefined {
  if (!Array.isArray(raw)) {
    issues.push(issue('invalid-manifest', `清单 ${fieldPath} 必须是字符串数组`, undefined, fieldPath))
    return undefined
  }
  const tools: string[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const [index, item] of raw.entries()) {
    const itemPath = `${fieldPath}[${index}]`
    if (typeof item !== 'string' || !PEER_TOOL_ID_PATTERN.test(item)) {
      issues.push(
        issue(
          'invalid-manifest',
          `清单 ${itemPath} 必须是合法工具名标识符（禁止通配符或空白）：${String(item)}`,
          undefined,
          itemPath,
        ),
      )
      invalid = true
    } else if (!seen.has(item)) {
      seen.add(item)
      tools.push(item)
    }
  }
  return invalid ? undefined : tools
}

function readOptionalPeerExports(value: unknown, issues: GraphIssue[]): PlatformPackagePeerExports | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('invalid-manifest', '清单 peerExports 必须是对象', undefined, 'peerExports'))
    return undefined
  }
  const before = issues.length
  rejectUnknownFields(value, PEER_EXPORTS_FIELDS, 'peerExports', issues)

  const tools = readPeerToolList(value['tools'], 'peerExports.tools', issues)

  let allowShareEntityBindings: boolean | undefined
  if (value['allowShareEntityBindings'] !== undefined) {
    if (typeof value['allowShareEntityBindings'] !== 'boolean') {
      issues.push(
        issue(
          'invalid-manifest',
          '清单 peerExports.allowShareEntityBindings 必须是布尔值',
          undefined,
          'peerExports.allowShareEntityBindings',
        ),
      )
    } else {
      allowShareEntityBindings = value['allowShareEntityBindings']
    }
  }

  let trustPolicy: PeerTrustPolicy | undefined
  if (value['trustPolicy'] !== undefined) {
    if (typeof value['trustPolicy'] !== 'string' || !PEER_TRUST_POLICY_SET.has(value['trustPolicy'])) {
      issues.push(
        issue(
          'invalid-manifest',
          `清单 peerExports.trustPolicy 必须是 ${PEER_TRUST_POLICIES.join(' / ')} 之一`,
          undefined,
          'peerExports.trustPolicy',
        ),
      )
    } else {
      trustPolicy = value['trustPolicy'] as PeerTrustPolicy
    }
  }

  if (issues.length > before || tools === undefined) return undefined
  return {
    tools,
    ...(allowShareEntityBindings === undefined ? {} : { allowShareEntityBindings }),
    ...(trustPolicy === undefined ? {} : { trustPolicy }),
  }
}

function readOptionalPeerAccess(
  value: unknown,
  selfPackageId: string | undefined,
  issues: GraphIssue[],
): PlatformPackagePeerAccess | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('invalid-manifest', '清单 peerAccess 必须是对象', undefined, 'peerAccess'))
    return undefined
  }
  const before = issues.length
  rejectUnknownFields(value, PEER_ACCESS_FIELDS, 'peerAccess', issues)

  const targetPackageId = nonEmptyString(value['targetPackageId'])
  if (targetPackageId === undefined || !MANIFEST_PACKAGE_ID_PATTERN.test(targetPackageId)) {
    issues.push(
      issue(
        'invalid-manifest',
        '清单 peerAccess.targetPackageId 必须是合法平台包 id（小写字母开头，允许小写字母、数字与连字符）',
        undefined,
        'peerAccess.targetPackageId',
      ),
    )
  } else if (selfPackageId !== undefined && targetPackageId === selfPackageId) {
    issues.push(
      issue(
        'invalid-manifest',
        `清单 peerAccess.targetPackageId 不能指向自身包 id（${selfPackageId}）`,
        undefined,
        'peerAccess.targetPackageId',
      ),
    )
  }

  const tools = readPeerToolList(value['tools'], 'peerAccess.tools', issues)

  let shareEntityBindings: boolean | undefined
  if (value['shareEntityBindings'] !== undefined) {
    if (typeof value['shareEntityBindings'] !== 'boolean') {
      issues.push(
        issue(
          'invalid-manifest',
          '清单 peerAccess.shareEntityBindings 必须是布尔值',
          undefined,
          'peerAccess.shareEntityBindings',
        ),
      )
    } else {
      shareEntityBindings = value['shareEntityBindings']
    }
  }

  let bindingScopes: string[] | undefined
  if (value['bindingScopes'] !== undefined) {
    if (!Array.isArray(value['bindingScopes'])) {
      issues.push(
        issue(
          'invalid-manifest',
          '清单 peerAccess.bindingScopes 必须是字符串数组',
          undefined,
          'peerAccess.bindingScopes',
        ),
      )
    } else {
      bindingScopes = []
      const seen = new Set<string>()
      for (const [index, item] of value['bindingScopes'].entries()) {
        const itemPath = `peerAccess.bindingScopes[${index}]`
        if (typeof item !== 'string' || !PEER_SCOPE_TAG_PATTERN.test(item)) {
          issues.push(issue('invalid-manifest', `清单 ${itemPath} 必须是合法绑定域标签标识符`, undefined, itemPath))
        } else if (!seen.has(item)) {
          seen.add(item)
          bindingScopes.push(item)
        }
      }
    }
  }

  if (issues.length > before || targetPackageId === undefined || tools === undefined) return undefined
  return {
    targetPackageId,
    tools,
    ...(shareEntityBindings === undefined ? {} : { shareEntityBindings }),
    ...(bindingScopes === undefined ? {} : { bindingScopes }),
  }
}

function parseSemverParts(version: string): { core: number[]; prerelease: string } {
  const plus = version.indexOf('+')
  const withoutBuild = plus === -1 ? version : version.slice(0, plus)
  const dash = withoutBuild.indexOf('-')
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash)
  const prerelease = dash === -1 ? '' : withoutBuild.slice(dash + 1)
  return {
    core: core.split('.').map((part) => Number.parseInt(part, 10)),
    prerelease,
  }
}

const NUMERIC_IDENT_PATTERN = /^\d+$/

function comparePrerelease(left: string, right: string): number {
  const leftIds = left.split('.')
  const rightIds = right.split('.')
  const minLength = Math.min(leftIds.length, rightIds.length)
  for (let index = 0; index < minLength; index += 1) {
    const a = leftIds[index]!
    const b = rightIds[index]!
    if (a === b) continue
    const aNum = NUMERIC_IDENT_PATTERN.test(a)
    const bNum = NUMERIC_IDENT_PATTERN.test(b)
    if (aNum && bNum) {
      const diff = Number(a) - Number(b)
      if (diff !== 0) return diff < 0 ? -1 : 1
      continue
    }
    if (aNum) return -1
    if (bNum) return 1
    return a < b ? -1 : 1
  }
  if (leftIds.length === rightIds.length) return 0
  return leftIds.length < rightIds.length ? -1 : 1
}

function readOptionalCompatibility(value: unknown, issues: GraphIssue[]): PlatformPackageCompatibility | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('invalid-manifest', '清单 compatibility 必须是对象', undefined, 'compatibility'))
    return undefined
  }
  rejectUnknownFields(value, COMPATIBILITY_FIELDS, 'compatibility', issues)
  const rawMin = value['minAppVersion']
  if (rawMin === undefined) return {}
  if (typeof rawMin !== 'string' || !SEMVER_PATTERN.test(rawMin)) {
    issues.push(
      issue(
        'invalid-manifest',
        '清单 compatibility.minAppVersion 必须是合法 semver（如 0.5.0）',
        undefined,
        'compatibility.minAppVersion',
      ),
    )
    return undefined
  }
  return { minAppVersion: rawMin }
}

function readOptionalDisplay(
  value: unknown,
  origins: readonly string[] | undefined,
  issues: GraphIssue[],
): PlatformPackageDisplay | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('invalid-manifest', '清单 display 必须是对象', undefined, 'display'))
    return undefined
  }
  const before = issues.length
  rejectUnknownFields(value, DISPLAY_FIELDS, 'display', issues)

  const name = nonEmptyString(value['name'])
  if (name === undefined)
    issues.push(issue('invalid-manifest', '清单 display.name 必须是非空字符串', undefined, 'display.name'))

  const shortBadge = nonEmptyString(value['shortBadge'])
  if (shortBadge === undefined || [...shortBadge].length > 4) {
    issues.push(
      issue('invalid-manifest', '清单 display.shortBadge 必须是 1–4 字的非空字符串', undefined, 'display.shortBadge'),
    )
  }

  const rawAccent = value['accent']
  let accent: PackageAccent | undefined
  if (typeof rawAccent !== 'string' || !PACKAGE_ACCENT_SET.has(rawAccent)) {
    issues.push(
      issue(
        'invalid-manifest',
        `清单 display.accent 必须是 ${PACKAGE_ACCENTS.join(' / ')} 之一`,
        undefined,
        'display.accent',
      ),
    )
  } else {
    accent = rawAccent as PackageAccent
  }

  const description = nonEmptyString(value['description'])
  if (description === undefined) {
    issues.push(
      issue('invalid-manifest', '清单 display.description 必须是非空字符串', undefined, 'display.description'),
    )
  }

  let category: PackageCategory | undefined
  if (value['category'] !== undefined) {
    if (typeof value['category'] !== 'string' || !PACKAGE_CATEGORY_SET.has(value['category'])) {
      issues.push(
        issue(
          'invalid-manifest',
          `清单 display.category 必须是 ${PACKAGE_CATEGORIES.join(' / ')} 之一`,
          undefined,
          'display.category',
        ),
      )
    } else {
      category = value['category'] as PackageCategory
    }
  }

  let comingSoon: boolean | undefined
  if (value['comingSoon'] !== undefined) {
    if (typeof value['comingSoon'] !== 'boolean') {
      issues.push(issue('invalid-manifest', '清单 display.comingSoon 必须是布尔值', undefined, 'display.comingSoon'))
    } else {
      comingSoon = value['comingSoon']
    }
  }

  const originSet = new Set(origins ?? [])
  const portals: PlatformPackageDisplayPortal[] = []
  const rawPortals = value['portals']
  if (!Array.isArray(rawPortals)) {
    issues.push(issue('invalid-manifest', '清单 display.portals 必须是数组', undefined, 'display.portals'))
  } else {
    for (const [index, rawPortal] of rawPortals.entries()) {
      const path = `display.portals[${index}]`
      if (!isRecord(rawPortal)) {
        issues.push(issue('invalid-manifest', `清单 ${path} 必须是对象`, undefined, path))
        continue
      }
      rejectUnknownFields(rawPortal, DISPLAY_PORTAL_FIELDS, path, issues)
      const portalName = nonEmptyString(rawPortal['name'])
      const portalDesc = nonEmptyString(rawPortal['desc'])
      const portalUrl = nonEmptyString(rawPortal['url'])
      if (portalName === undefined) {
        issues.push(issue('invalid-manifest', `清单 ${path}.name 必须是非空字符串`, undefined, `${path}.name`))
      }
      if (portalDesc === undefined) {
        issues.push(issue('invalid-manifest', `清单 ${path}.desc 必须是非空字符串`, undefined, `${path}.desc`))
      }
      if (portalUrl === undefined) {
        issues.push(issue('invalid-manifest', `清单 ${path}.url 必须是非空字符串`, undefined, `${path}.url`))
      } else {
        let parsed: URL | undefined
        try {
          parsed = new URL(portalUrl)
        } catch {
          issues.push(issue('invalid-manifest', `清单 ${path}.url 不可解析：${portalUrl}`, undefined, `${path}.url`))
        }
        if (parsed !== undefined) {
          const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
          if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
            issues.push(
              issue(
                'invalid-manifest',
                `清单 ${path}.url 只允许 https://（http://localhost 例外）：${portalUrl}`,
                undefined,
                `${path}.url`,
              ),
            )
          } else if (origins !== undefined && !originSet.has(parsed.origin)) {
            issues.push(
              issue(
                'invalid-manifest',
                `清单 ${path}.url 的 origin（${parsed.origin}）未声明在 manifest.origins 中`,
                undefined,
                `${path}.url`,
              ),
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
      issues.push(issue('invalid-manifest', '清单 display.scripts 必须是数组', undefined, 'display.scripts'))
    } else {
      scripts = []
      for (const [index, rawScript] of value['scripts'].entries()) {
        const path = `display.scripts[${index}]`
        if (!isRecord(rawScript)) {
          issues.push(issue('invalid-manifest', `清单 ${path} 必须是对象`, undefined, path))
          continue
        }
        rejectUnknownFields(rawScript, DISPLAY_SCRIPT_FIELDS, path, issues)
        const scriptName = nonEmptyString(rawScript['name'])
        const scriptDetail = nonEmptyString(rawScript['detail'])
        if (scriptName === undefined) {
          issues.push(issue('invalid-manifest', `清单 ${path}.name 必须是非空字符串`, undefined, `${path}.name`))
        }
        if (scriptDetail === undefined) {
          issues.push(issue('invalid-manifest', `清单 ${path}.detail 必须是非空字符串`, undefined, `${path}.detail`))
        }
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

/**
 * 读取 `platforms`：非空 id、去重；`label` 若声明必须非空。未知字段 fail-closed。
 *
 * 归一化后按书写顺序去重（重复 id 只保留首个），与 `permissions` 的去重口径一致。
 */
function readOptionalPlatforms(value: unknown, issues: GraphIssue[]): PlatformPackagePlatform[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    issues.push(issue('invalid-manifest', '清单 platforms 必须是数组'))
    return undefined
  }

  const platforms: PlatformPackagePlatform[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const [index, raw] of value.entries()) {
    const path = `platforms[${index}]`
    if (!isRecord(raw)) {
      issues.push(issue('invalid-manifest', `清单 ${path} 必须是对象`, undefined, path))
      invalid = true
      continue
    }
    rejectUnknownFields(raw, PLATFORM_FIELDS, path, issues)
    const platformId = nonEmptyString(raw['id'])
    if (platformId === undefined) {
      issues.push(issue('invalid-manifest', `清单 ${path}.id 必须是非空字符串`, undefined, `${path}.id`))
      invalid = true
      continue
    }
    if (seen.has(platformId)) continue
    seen.add(platformId)
    let label: string | undefined
    if (raw['label'] !== undefined) {
      const parsed = nonEmptyString(raw['label'])
      if (parsed === undefined) {
        issues.push(issue('invalid-manifest', `清单 ${path}.label 若声明必须是非空字符串`, undefined, `${path}.label`))
        invalid = true
      } else {
        label = parsed
      }
    }
    platforms.push({ id: platformId, ...(label === undefined ? {} : { label }) })
  }
  return invalid ? undefined : platforms
}

/** 读取 `permissions`：必须是 `SCRIPT_PERMISSIONS` 闭集，去重归一化。 */
function readOptionalPermissions(value: unknown, issues: GraphIssue[]): ScriptPermission[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    issues.push(issue('invalid-manifest', '清单 permissions 必须是数组'))
    return undefined
  }

  const permissions: ScriptPermission[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || !SCRIPT_PERMISSION_SET.has(item)) {
      issues.push(
        issue(
          'invalid-manifest',
          `清单 permissions[${index}] 必须是 ${SCRIPT_PERMISSIONS.join(' / ')} 之一`,
          undefined,
          `permissions[${index}]`,
        ),
      )
      invalid = true
    } else if (!seen.has(item)) {
      seen.add(item)
      permissions.push(item as ScriptPermission)
    }
  }
  return invalid ? undefined : permissions
}

/** 读取 `download.allowedHosts`：精确 host、非空、去重、禁止 `*` `/` `:` 通配。 */
function readOptionalDownload(value: unknown, issues: GraphIssue[]): PlatformPackageDownload | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('invalid-manifest', '清单 download 必须是对象'))
    return undefined
  }
  rejectUnknownFields(value, DOWNLOAD_FIELDS, 'download', issues)

  const allowedHostsValue = value['allowedHosts']
  if (allowedHostsValue === undefined) return {}
  if (!Array.isArray(allowedHostsValue)) {
    issues.push(
      issue('invalid-manifest', '清单 download.allowedHosts 必须是字符串数组', undefined, 'download.allowedHosts'),
    )
    return undefined
  }

  const allowedHosts: string[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const [index, item] of allowedHostsValue.entries()) {
    const path = `download.allowedHosts[${index}]`
    if (typeof item !== 'string' || item.trim().length === 0) {
      issues.push(issue('invalid-manifest', `清单 ${path} 必须是非空字符串`, undefined, path))
      invalid = true
    } else if (/[*/:]/.test(item) || /\s/.test(item)) {
      issues.push(issue('invalid-manifest', `清单 ${path} 必须是精确 host（禁止通配或端口）：${item}`, undefined, path))
      invalid = true
    } else if (!seen.has(item)) {
      seen.add(item)
      allowedHosts.push(item)
    }
  }
  return invalid ? undefined : { allowedHosts }
}

function readProbeIdentifierList(raw: unknown, fieldPath: string, issues: GraphIssue[]): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    issues.push(issue('invalid-manifest', `清单 ${fieldPath} 必须是字符串数组`, undefined, fieldPath))
    return undefined
  }
  const out: string[] = []
  const seen = new Set<string>()
  let invalid = false
  for (const [index, item] of raw.entries()) {
    const itemPath = `${fieldPath}[${index}]`
    if (typeof item !== 'string' || !PROBE_FIELD_NAME_PATTERN.test(item)) {
      issues.push(issue('invalid-manifest', `清单 ${itemPath} 必须是合法字段标识符`, undefined, itemPath))
      invalid = true
    } else if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return invalid ? undefined : out
}

function readOptionalIdentityProbe(value: unknown, issues: GraphIssue[]): PlatformPackageIdentityProbe | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('invalid-manifest', '清单 identityProbe 必须是对象', undefined, 'identityProbe'))
    return undefined
  }
  rejectUnknownFields(value, IDENTITY_PROBE_FIELDS, 'identityProbe', issues)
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
    ...(advertiserQueryParams === undefined ? {} : { advertiserQueryParams }),
    ...(advertiserJsonFields === undefined ? {} : { advertiserJsonFields }),
  }
}

/**
 * 解析组件图并计算激活集（纯函数，不挂载、不注册）。
 *
 * 算法：
 * 1. 先做静态图检查（重复 id / 重复 provide / 未知 kind / 悬空 requires / 环）；
 *    任何静态问题都意味着拒载，直接返回 `active: []`。
 * 2. 以 `externalKeys ∪ 已激活节点 provides` 为可用键，按清单顺序反复扫描：
 *    `requires` 全部可用才激活；`required` 缺依赖记 `required-inactive` issue，`optional` 记
 *    inactive `dependency-missing`，`gated` 在依赖满足但无 `gate:<id>` 键时记 `gate.reason`。
 * 3. 有 `required-inactive` 或环时整包拒载（§10.3「不部分挂载」），返回 `active: []`；
 *    否则 `active` 是稳定拓扑序（依赖在前），`inactive` 按清单顺序。
 *
 * 调用方必须先校验清单；本函数对已校验清单不抛异常。若直接传入未校验清单且存在静态问题，
 * 会以 issues 报告并拒绝挂载，而不是抛出。
 */
export function resolveComponentGraph(
  manifest: PlatformPackageManifest,
  externalKeys: ReadonlySet<string>,
): GraphResolution {
  const inspection = inspectComponentGraph(manifest.components, externalKeys)
  const fatalIssues = inspection.issues.filter((entry) => entry.code !== 'cycle')
  if (fatalIssues.length > 0) {
    return { active: [], inactive: [], issues: inspection.issues }
  }

  const available = new Set<string>(externalKeys)
  const active: PackageComponent[] = []
  const inactiveReasons = new Map<string, ActivationReason>()
  const pending = new Set<string>(manifest.components.map((component) => component.id))

  let progressed = true
  while (progressed) {
    progressed = false
    for (const component of manifest.components) {
      if (!pending.has(component.id)) continue
      if (!component.requires.every((key) => available.has(key))) continue

      pending.delete(component.id)
      progressed = true

      if (
        component.activation === 'gated' &&
        component.gate !== undefined &&
        !externalKeys.has(gateSatisfactionKey(component.id))
      ) {
        inactiveReasons.set(component.id, component.gate.reason)
        continue
      }

      active.push(component)
      for (const key of component.provides) available.add(key)
    }
  }

  const issues: GraphIssue[] = [...inspection.issues]
  for (const component of manifest.components) {
    if (!pending.has(component.id)) continue

    if (component.activation === 'required') {
      const missing = component.requires.filter((key) => !available.has(key))
      const detail = missing.length > 0 ? `缺少依赖：${missing.join(', ')}` : '依赖环未解开'
      issues.push(issue('required-inactive', `required 组件 ${component.id} 无法激活（${detail}）`, component.id))
    } else {
      inactiveReasons.set(component.id, 'dependency-missing')
    }
  }

  // required 失败或存在环：整包不得部分挂载，active/inactive 都不产生。
  if (issues.length > 0) return { active: [], inactive: [], issues }

  const inactive: InactiveComponent[] = []
  for (const component of manifest.components) {
    const reason = inactiveReasons.get(component.id)
    if (reason !== undefined) inactive.push({ componentId: component.id, reason })
  }

  return { active, inactive, issues }
}

type GraphInspection = {
  providers: Map<string, PackageComponent>
  issues: GraphIssue[]
  cycles: string[][]
}

/**
 * 静态图检查：建 provides 索引、查重复 / 未知 kind / 悬空 requires / 环。
 *
 * `externalKeys` 只在 `resolveComponentGraph` 里传入，用于把宿主或领域包提供的键视为已满足；
 * 校验清单时按 `service:` / `domain:` 前缀豁免（它们是宿主 Seam 与领域包依赖，不由包内提供）。
 */
function inspectComponentGraph(
  components: readonly PackageComponent[],
  externalKeys?: ReadonlySet<string>,
): GraphInspection {
  const issues: GraphIssue[] = []
  const providers = new Map<string, PackageComponent>()
  const ids = new Set<string>()
  const reportedDuplicateIds = new Set<string>()

  for (const component of components) {
    if (ids.has(component.id)) {
      if (!reportedDuplicateIds.has(component.id)) {
        reportedDuplicateIds.add(component.id)
        issues.push(issue('duplicate-id', `重复组件 id：${component.id}`, component.id))
      }
    } else {
      ids.add(component.id)
    }

    if (typeof component.kind !== 'string' || !COMPONENT_KIND_SET.has(component.kind)) {
      issues.push(
        issue('unknown-kind', `未知组件 kind：${String(component.kind)}（组件 ${component.id}）`, component.id),
      )
    }

    if (typeof component.activation !== 'string' || !ACTIVATION_SET.has(component.activation)) {
      issues.push(issue('invalid-manifest', `组件 ${component.id} 的 activation 不在闭集内`, component.id))
    } else if (component.activation === 'gated') {
      if (component.gate === undefined) {
        issues.push(issue('invalid-manifest', `gated 组件 ${component.id} 必须声明 gate.reason`, component.id))
      } else if (!ACTIVATION_REASON_SET.has(component.gate.reason)) {
        issues.push(issue('invalid-manifest', `组件 ${component.id} 的 gate.reason 不在闭集内`, component.id))
      }
    } else if (component.gate !== undefined) {
      issues.push(
        issue(
          'invalid-manifest',
          `只有 gated 组件可声明 gate（组件 ${component.id} 为 ${component.activation}）`,
          component.id,
        ),
      )
    }

    for (const key of component.provides) {
      const existing = providers.get(key)
      if (existing !== undefined) {
        issues.push(issue('duplicate-provide', `重复提供键：${key}（${existing.id} 与 ${component.id}）`, component.id))
      } else {
        providers.set(key, component)
      }
    }
  }

  for (const component of components) {
    for (const key of component.requires) {
      if (providers.has(key)) continue
      if (isExternallyProvided(key, externalKeys)) continue
      issues.push(issue('dangling-require', `requires 指向无人提供的键：${key}（组件 ${component.id}）`, component.id))
    }
  }

  const cycles = issues.length === 0 ? findDependencyCycles(components, providers) : []
  for (const cycle of cycles) {
    const head = cycle[0]
    issues.push(issue('cycle', `组件依赖环：${cycle.join(' → ')}`, head))
  }

  return { providers, issues, cycles }
}

/** 宿主 Seam 与领域包依赖不由包内提供；显式传入的外部键也算已满足。 */
function isExternallyProvided(key: string, externalKeys: ReadonlySet<string> | undefined): boolean {
  if (externalKeys?.has(key) === true) return true
  return key.startsWith('service:') || key.startsWith('domain:')
}

/**
 * Tarjan 强连通分量：返回每个依赖环的组件 id（已排序，保证消息稳定）。
 * 只用于已通过重复 id / 悬空检查的图，因此 id → 节点唯一。
 */
function findDependencyCycles(
  components: readonly PackageComponent[],
  providers: ReadonlyMap<string, PackageComponent>,
): string[][] {
  const componentIds = new Set(components.map((component) => component.id))
  const adjacency = new Map<string, string[]>()

  for (const component of components) {
    const edges: string[] = []
    for (const key of component.requires) {
      const provider = providers.get(key)
      if (provider !== undefined && componentIds.has(provider.id)) edges.push(provider.id)
    }
    adjacency.set(component.id, edges)
  }

  const indices = new Map<string, number>()
  const lowLinks = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const cycles: string[][] = []
  let nextIndex = 0

  const strongConnect = (node: string): void => {
    const nodeIndex = nextIndex
    nextIndex += 1
    indices.set(node, nodeIndex)
    lowLinks.set(node, nodeIndex)
    stack.push(node)
    onStack.add(node)

    for (const dependency of adjacency.get(node) ?? []) {
      if (!indices.has(dependency)) {
        strongConnect(dependency)
        lowLinks.set(node, Math.min(lowLinks.get(node) ?? nodeIndex, lowLinks.get(dependency) ?? nodeIndex))
      } else if (onStack.has(dependency)) {
        lowLinks.set(node, Math.min(lowLinks.get(node) ?? nodeIndex, indices.get(dependency) ?? nodeIndex))
      }
    }

    if (lowLinks.get(node) === indices.get(node)) {
      const members: string[] = []
      while (stack.length > 0) {
        const member = stack.pop()
        if (member === undefined) break
        onStack.delete(member)
        members.push(member)
        if (member === node) break
      }
      if (members.length > 1 || (adjacency.get(node) ?? []).includes(node)) {
        cycles.push([...members].sort())
      }
    }
  }

  for (const component of components) {
    if (!indices.has(component.id)) strongConnect(component.id)
  }

  return cycles
}

function parsePackageComponent(raw: unknown, index: number, issues: GraphIssue[]): PackageComponent | undefined {
  if (!isRecord(raw)) {
    const path = `components[${index}]`
    issues.push(issue('invalid-manifest', `${path} 必须是对象`, undefined, path))
    return undefined
  }

  const before = issues.length
  rejectUnknownFields(raw, COMPONENT_FIELDS, `components[${index}]`, issues)

  const id = nonEmptyString(raw['id'])
  const label = id ?? `#${index}`
  if (id === undefined) {
    issues.push(
      issue('invalid-manifest', `components[${index}].id 必须是非空字符串`, undefined, `components[${index}].id`),
    )
  } else if (!COMPONENT_ID_PATTERN.test(id)) {
    issues.push(
      issue(
        'invalid-manifest',
        `组件 id 必须是字母开头、只含字母数字与 . _ - 的标识符：${id}`,
        id,
        `components[${index}].id`,
      ),
    )
  }

  const kindValue = raw['kind']
  let kind: ComponentKind | undefined
  if (typeof kindValue !== 'string' || kindValue.length === 0) {
    issues.push(issue('invalid-manifest', `组件 ${label} 缺少 kind`, id, 'kind'))
  } else if (!COMPONENT_KIND_SET.has(kindValue)) {
    issues.push(issue('unknown-kind', `未知组件 kind：${kindValue}（组件 ${label}）`, id, 'kind'))
  } else {
    kind = kindValue as ComponentKind
  }

  const activationValue = raw['activation']
  let activation: Activation | undefined
  if (typeof activationValue !== 'string' || !ACTIVATION_SET.has(activationValue)) {
    issues.push(
      issue('invalid-manifest', `组件 ${label} 的 activation 必须是 required / optional / gated`, id, 'activation'),
    )
  } else {
    activation = activationValue as Activation
  }

  const requires = readKeyList(raw['requires'], 'requires', label, id, issues, true)
  const provides = readKeyList(raw['provides'], 'provides', label, id, issues, false)

  if (provides !== undefined) {
    if (provides.length === 0) {
      issues.push(issue('invalid-manifest', `组件 ${label} 至少需要 1 个 provides`, id, 'provides'))
    }
    for (const key of provides) {
      if (!PROVIDES_PATTERN.test(key)) {
        issues.push(
          issue(
            'invalid-manifest',
            `组件 ${label} 的 provides ${key} 不允许：provides 只接受包内命名空间（platform / identity / endpoint / script / source / action / ui），不得自证 service: / domain: / tool: / gate:`,
            id,
            'provides',
          ),
        )
        continue
      }
      if (kind !== undefined) {
        const expected = PROVIDE_PREFIX_BY_KIND[kind]
        if (!key.startsWith(expected)) {
          issues.push(
            issue(
              'invalid-manifest',
              `组件 ${label} 的 kind 为 ${kind}，provides 必须全部以 ${expected} 开头（收到 ${key}）`,
              id,
              'provides',
            ),
          )
        }
      }
    }
  }
  if (requires !== undefined) {
    for (const key of requires) {
      if (!REQUIRES_PATTERN.test(key)) {
        issues.push(
          issue(
            'invalid-manifest',
            `组件 ${label} 的 requires ${key} 不允许：requires 只接受包内命名空间与 service: / domain:`,
            id,
            'requires',
          ),
        )
      }
    }
  }

  const gateValue = raw['gate']
  let gate: ComponentGate | undefined
  if (gateValue !== undefined) {
    if (!isRecord(gateValue)) {
      issues.push(issue('invalid-manifest', `组件 ${label} 的 gate 必须是对象`, id, 'gate'))
    } else {
      rejectUnknownFields(gateValue, COMPONENT_GATE_FIELDS, `components[${index}].gate`, issues)
      const reasonValue = gateValue['reason']
      if (typeof reasonValue !== 'string' || !ACTIVATION_REASON_SET.has(reasonValue)) {
        issues.push(issue('invalid-manifest', `组件 ${label} 的 gate.reason 不在闭集内`, id, 'gate.reason'))
      } else {
        gate = { reason: reasonValue as ActivationReason }
      }
    }
  }

  if (activation === 'gated' && gate === undefined) {
    issues.push(issue('invalid-manifest', `gated 组件 ${label} 必须声明 gate.reason`, id, 'gate'))
  }
  if (activation !== undefined && activation !== 'gated' && gateValue !== undefined) {
    issues.push(issue('invalid-manifest', `只有 gated 组件可声明 gate（组件 ${label} 为 ${activation}）`, id, 'gate'))
  }

  if (issues.length > before) return undefined
  if (id === undefined || kind === undefined || activation === undefined) return undefined
  if (requires === undefined || provides === undefined) return undefined

  return {
    id,
    kind,
    activation,
    ...(gate === undefined ? {} : { gate }),
    requires,
    provides,
  }
}

/**
 * 读取 `requires` / `provides` 键列表并校验命名空间。
 *
 * `provides`：只允许包内命名空间（`PROVIDES_PATTERN`）；`requires`：额外允许 `service:` / `domain:`。
 */
function readKeyList(
  value: unknown,
  field: 'requires' | 'provides',
  label: string,
  componentId: string | undefined,
  issues: GraphIssue[],
  allowMissing: boolean,
): string[] | undefined {
  if (value === undefined) {
    if (allowMissing) return []
    issues.push(issue('invalid-manifest', `组件 ${label} 缺少 ${field} 数组`, componentId, field))
    return undefined
  }
  if (!Array.isArray(value)) {
    issues.push(issue('invalid-manifest', `组件 ${label} 的 ${field} 必须是字符串数组`, componentId, field))
    return undefined
  }

  const pattern = field === 'provides' ? PROVIDES_PATTERN : REQUIRES_PATTERN
  const keys: string[] = []
  let invalid = false
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      issues.push(
        issue(
          'invalid-manifest',
          `组件 ${label} 的 ${field}[${index}] 必须是非空字符串`,
          componentId,
          `${field}[${index}]`,
        ),
      )
      invalid = true
    } else if (!pattern.test(item)) {
      const allowed =
        field === 'provides'
          ? '包内命名空间（platform / identity / endpoint / script / source / action / ui）'
          : '包内命名空间与 service: / domain:'
      issues.push(
        issue('invalid-manifest', `组件 ${label} 的 ${field} ${item} 不在允许的${allowed}内`, componentId, field),
      )
      invalid = true
    } else {
      keys.push(item)
    }
  }
  return invalid ? undefined : keys
}

/** 声明对象未知字段 fail-closed：白名单外字段报 `invalid-manifest` 并带字段 path。 */
function rejectUnknownFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  parentPath: string,
  issues: GraphIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (allowed.has(key)) continue
    const path = parentPath === '' ? key : `${parentPath}.${key}`
    issues.push(issue('invalid-manifest', `未知字段 ${path}（清单不接受白名单外字段）`, undefined, path))
  }
}

function readManifestOrigins(value: unknown, issues: GraphIssue[]): string[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(issue('invalid-manifest', '清单 origins 必须是字符串数组', undefined, 'origins'))
    return undefined
  }

  const items: string[] = []
  let invalid = false
  for (const [index, item] of value.entries()) {
    const path = `origins[${index}]`
    if (typeof item !== 'string' || item.trim().length === 0) {
      issues.push(issue('invalid-manifest', `清单 ${path} 必须是非空字符串`, undefined, path))
      invalid = true
      continue
    }
    if (item !== item.trim() || /[\s\0]/.test(item)) {
      issues.push(issue('invalid-manifest', `清单 ${path} 不得包含空白或控制字符`, undefined, path))
      invalid = true
      continue
    }
    let parsed: URL
    try {
      parsed = new URL(item)
    } catch {
      issues.push(issue('invalid-manifest', `清单 ${path} 不是合法 origin：${item}`, undefined, path))
      invalid = true
      continue
    }
    const isHttpOrHttps = parsed.protocol === 'https:' || parsed.protocol === 'http:'
    if (
      !isHttpOrHttps ||
      parsed.hostname === '' ||
      parsed.hostname.includes('*') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.origin !== item
    ) {
      issues.push(
        issue(
          'invalid-manifest',
          `清单 ${path} 必须是规范的 http(s) origin（不含路径/查询/片段/通配）：${item}`,
          undefined,
          path,
        ),
      )
      invalid = true
      continue
    }
    items.push(item)
  }
  return invalid ? undefined : items
}

function readDependencies(value: unknown, issues: GraphIssue[]): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(issue('invalid-manifest', '清单 dependencies 必须是 { string: string } 对象'))
    return undefined
  }

  const entries: [string, string][] = []
  let invalid = false
  for (const [name, range] of Object.entries(value)) {
    if (name.trim().length === 0 || typeof range !== 'string' || range.trim().length === 0) {
      issues.push(issue('invalid-manifest', `清单 dependencies.${name} 必须是非空字符串`))
      invalid = true
    } else {
      entries.push([name, range])
    }
  }
  return invalid ? undefined : Object.fromEntries(entries)
}

function issue(code: GraphIssueCode, message: string, componentId?: string, path?: string): GraphIssue {
  return {
    code,
    message,
    ...(componentId === undefined ? {} : { componentId }),
    ...(path === undefined ? {} : { path }),
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
