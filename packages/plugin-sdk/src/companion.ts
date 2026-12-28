/**
 * 伴生进程协议、通用旁路原生运行时（`nativeRuntimes`）、官方进程内扩展模块（`extendsPackage`）与只读三原语共享契约。
 *
 * 纪律：零 `node:` / `electron` / `vue` 依赖，零行业业务硬编码。
 */
import type { CapabilityTier, JsonSchema } from './json-schema'

/** 宿主向伴生进程注入已验签原生旁路运行时目录的环境变量名。 */
export const GINKO_PLUGIN_RUNTIME_DIR_ENV = 'GINKO_PLUGIN_RUNTIME_DIR'

/** 宿主向伴生进程注入已验签官方进程内扩展模块列表（JSON）的环境变量名。 */
export const GINKO_PLUGIN_EXTENSIONS_ENV = 'GINKO_PLUGIN_EXTENSIONS_JSON'

/** 伴生心跳陈旧阈值（超过该时长未上报心跳即视为离线）。 */
export const COMPANION_HEARTBEAT_STALE_MS = 90_000

/** 受控平台流式下载（`platform_downloadFile`）默认最大字节上限（512 MiB）。 */
export const PLATFORM_DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024

/** 伴生 `CompanionStateReport.meta` 有界 JSON 上限（4 KiB）。 */
export const COMPANION_META_MAX_BYTES = 4 * 1024

/** `rpa_companion_control` 结果载荷 `data` 有界 JSON 上限（1 MiB）。 */
export const COMPANION_CONTROL_RESULT_DATA_MAX_BYTES = 1024 * 1024

/** 伴生子进程 V8 老生代堆上限默认值与安全夹取区间（MiB）。 */
export const DEFAULT_COMPANION_MAX_OLD_SPACE_MB = 1024
export const MIN_COMPANION_MAX_OLD_SPACE_MB = 256
export const MAX_COMPANION_MAX_OLD_SPACE_MB = 4096

/** 通用签名旁路原生运行时单平台目标声明（由宿主商店代理下载并验签解包至 `<userData>/plugin-runtimes/<packageId>/`）。 */
export type NativeRuntimeTarget = {
  readonly fileName: string
  readonly archiveSha256: string
  readonly unpackedBytes: number
  readonly entryRelPath: string
  readonly integrity: Readonly<Record<string, string>>
  readonly extract?: 'tar.gz' | 'raw'
}

/** 通用签名旁路原生运行时清单（随插件 `.gpkg` 一起过 Ed25519 + dirSha256 验签；底座零具体引擎耦合）。 */
export type NativeRuntimeManifest = {
  readonly schemaVersion: 1
  readonly runtimeId: string
  readonly version: string
  readonly targets: Readonly<Record<string, NativeRuntimeTarget>>
}

/** 宿主向主插件伴生进程注入的已验签官方进程内扩展模块描述（`extendsPackage` 契约）。 */
export type PluginExtensionModuleRef = {
  readonly packageId: string
  readonly version: string
  readonly rootDir: string
  readonly entryPath: string
  readonly origins: readonly string[]
  readonly platforms?: readonly { readonly id: string; readonly label?: string }[]
  readonly displayName?: string
}

const COMPANION_META_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'cookie',
  'cookies',
  'authorization',
  'token',
  'authtoken',
  'password',
  'secret',
  'controlsecret',
  'privatekey',
])

/** 纯 JS UTF-8 字节长度计算（零 `node:` 依赖）。 */
export function utf8ByteLength(value: string): number {
  let bytes = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (depth > 8) return undefined
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (const item of value) {
      const sanitized = sanitizeJsonValue(item, depth + 1)
      if (sanitized !== undefined) out.push(sanitized)
    }
    return out
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (COMPANION_META_FORBIDDEN_KEYS.has(key.toLowerCase())) continue
      const sanitized = sanitizeJsonValue(entry, depth + 1)
      if (sanitized !== undefined) out[key] = sanitized
    }
    return out
  }
  return undefined
}

/** 清洗并校验伴生上报的 `meta`：仅接受纯 JSON 对象、过滤原型污染与凭据键、强制 UTF-8 字节数 ≤ `maxBytes`。 */
export function sanitizeCompanionMeta(
  raw: unknown,
  maxBytes: number = COMPANION_META_MAX_BYTES,
): Record<string, unknown> | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const sanitized = sanitizeJsonValue(raw, 0)
  if (sanitized === null || typeof sanitized !== 'object' || Array.isArray(sanitized)) return undefined
  let serialized: string
  try {
    serialized = JSON.stringify(sanitized)
  } catch {
    return undefined
  }
  if (utf8ByteLength(serialized) > maxBytes) return undefined
  return sanitized as Record<string, unknown>
}

/** 校验 `CompanionControlResult.data` 是否为合法 JSON 且 UTF-8 字节数 ≤ `maxBytes`（超限拒收不截断）。 */
export function validateCompanionControlResultData(
  value: unknown,
  maxBytes: number = COMPANION_CONTROL_RESULT_DATA_MAX_BYTES,
): { ok: true; bytes: number } | { ok: false; reason: string } {
  if (value === undefined) return { ok: true, bytes: 0 }
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    return { ok: false, reason: 'data 不可序列化为 JSON' }
  }
  if (serialized === undefined) {
    return { ok: false, reason: 'data 必须是可 JSON 序列化的值' }
  }
  const bytes = utf8ByteLength(serialized)
  if (bytes > maxBytes) {
    return { ok: false, reason: `data 超出大小上限（${bytes} > ${maxBytes} 字节）` }
  }
  return { ok: true, bytes }
}

/** 将伴生堆内存上限夹取至 `[256, 4096]` MiB 安全边界内。 */
export function clampCompanionMaxOldSpaceMb(
  value: unknown,
  fallback: number = DEFAULT_COMPANION_MAX_OLD_SPACE_MB,
): number {
  const safeFallback = Math.min(
    MAX_COMPANION_MAX_OLD_SPACE_MB,
    Math.max(MIN_COMPANION_MAX_OLD_SPACE_MB, Math.round(fallback)),
  )
  if (typeof value !== 'number' || !Number.isFinite(value)) return safeFallback
  return Math.min(MAX_COMPANION_MAX_OLD_SPACE_MB, Math.max(MIN_COMPANION_MAX_OLD_SPACE_MB, Math.round(value)))
}

/** 伴生采集计划状态闭集。 */
export type CompanionPlanStatus = 'active' | 'running' | 'paused'

/** 六类失败停机原因闭集（另含人工暂停 `manual`；兼容历史 `wrong_shop` 别名）。 */
export type CompanionPauseReason =
  | 'login_required'
  | 'challenge'
  | 'wrong_identity'
  | 'wrong_shop'
  | 'drift'
  | 'timeout'
  | 'script_error'
  | 'manual'

/** 单条采集计划摘要（由伴生进程经 `rpa_companion_reportState` 上报）。 */
export type CompanionPlanSummary = {
  planId: string
  entityRef: string
  sessionId: string
  schedule: string
  status: CompanionPlanStatus
  pauseReason?: CompanionPauseReason
  pauseSessionId?: string
  /** 精准暂停归属子账号/范围 ID（通用字段；保留 `pauseAdvertiserId` 兼容字段待 L6 收口）。 */
  pauseScopeId?: string
  /** @deprecated 请逐步迁移至 `pauseScopeId`。 */
  pauseAdvertiserId?: string
  lastRunAt?: number
  lastSummary?: string
  pendingDays: string[]
}

/** 伴生进程安装清单（放在伴生目录 `companion.json` 中供宿主发现）。 */
export type CompanionManifest = {
  companionId: string
  packageId: string
  version: string
  entry: string
  displayName?: string
  maxOldSpaceSizeMb?: number
}

export type CompanionDynamicToolSpec = {
  id: string
  tier: Exclude<CapabilityTier, 'human-only'>
  description: string
  targetKind: 'none' | 'session' | 'entity'
  inputSchema: JsonSchema
  auditFields?: readonly string[]
  requiresWatch?: boolean
  taskSupport?: 'optional'
}

export type CompanionEntityBindingSyncItem = {
  entityRef: string
  primarySessionId: string
  sessionIds: string[]
  scopeTag?: string
}

export type CompanionSyncBindingsInput = {
  companionId?: string
  packageId: string
  bindings: CompanionEntityBindingSyncItem[]
}

export type CompanionSyncBindingsOutput = {
  ok: true
  synced: number
}

/** `rpa_companion_reportState` 上报体（严禁含 Cookie / Token 明文）。 */
export type CompanionStateReport = {
  companionId: string
  packageId: string
  version: string
  heartbeatAt: number
  controlEndpoint?: string
  plans: CompanionPlanSummary[]
  tools?: CompanionDynamicToolSpec[]
  entityBindings?: CompanionEntityBindingSyncItem[]
  meta?: Record<string, unknown>
}

/** 投影到宿主快照的只读运行态摘要（不暴露控制密钥）。 */
export type CompanionRuntimeState = {
  companionId: string
  packageId: string
  version: string
  processState: 'stopped' | 'starting' | 'running' | 'degraded'
  online: boolean
  heartbeatAt?: number
  restarts: number
  lastError?: string
  plans: CompanionPlanSummary[]
  registeredTools?: string[]
  meta?: Record<string, unknown>
}

/** 人工经工作台下发给伴生进程的控制动作（`human-only`）。 */
export type CompanionControlAction = 'run_now' | 'pause' | 'resume' | 'update_plan' | 'sync_bindings' | 'invoke_action'

export type CompanionControlRequest = {
  companionId: string
  action: CompanionControlAction
  planId?: string
  entityRef?: string
  sessionId?: string
  payload?: Record<string, unknown>
}

export type CompanionControlResult = {
  ok: true
  companionId: string
  action: CompanionControlAction
  accepted: boolean
  message?: string
  data?: unknown
}

/** `platform_identityProbe` 健康态闭集（不可判定一律 `unknown`）。 */
export type PlatformIdentityHealth = 'valid' | 'expired' | 'challenge' | 'unknown'

export type PlatformIdentityProbeInput = {
  sessionId: string
  packageId: string
  platformId: string
  tabId?: string
  endpointId?: string
}

export type PlatformIdentityProbeOutput = {
  health: PlatformIdentityHealth
  csrfPresent: boolean
  href?: string
  identity?: {
    entityId?: string
    entityName?: string
    accountId?: string
    accountName?: string
    subAccountId?: string
    subAccountName?: string
    /** @deprecated 兼容别名，待 L6 收口。 */
    shopId?: string
    /** @deprecated 兼容别名，待 L6 收口。 */
    shopName?: string
    /** @deprecated 兼容别名，待 L6 收口。 */
    advertiserId?: string
    /** @deprecated 兼容别名，待 L6 收口。 */
    advertiserName?: string
  }
  checkedAt: number
}

export type PlatformSignedFetchInput = {
  tabId: string
  packageId: string
  endpointId: string
  params?: Record<string, unknown>
  body?: unknown
}

export type PlatformSignedFetchOutput = {
  status: number
  contentType: string
  finalOrigin: string
  bytes: number
  untrusted: true
  data?: unknown
  artifactPath?: string
  sha256?: string
}

export type PlatformDownloadFileInput = {
  sessionId: string
  packageId: string
  url: string
  expectedSourceId?: string
  suggestedFilename?: string
}

export type PlatformDownloadFileOutput = {
  artifactPath: string
  sha256: string
  bytes: number
  mime: string
  finalHost: string
}
