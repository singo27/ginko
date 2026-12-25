/**
 * 伴生 RPA 采集器与底座声明式只读三原语共享契约（`docs/decisions/0065`、`docs/design/03-packages/companion-rpa.md`）。
 *
 * 纪律（`docs/decisions/0033`）：零 `node:` / `electron` / `vue` 依赖，纯类型与纯常量。
 */
import type { CapabilityTier, JsonSchema } from './capability-spec'

/** 伴生心跳陈旧阈值（超过该时长未上报心跳即视为离线）。 */
export const COMPANION_HEARTBEAT_STALE_MS = 90_000

/** 受控平台流式下载（`platform_downloadFile`）默认最大字节上限（512 MiB）。 */
export const PLATFORM_DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024

/** 伴生 `CompanionStateReport.meta` 有界 JSON 上限（4 KiB，守 `0033` §3.2）。 */
export const COMPANION_META_MAX_BYTES = 4 * 1024

/** `rpa_companion_control` 结果载荷 `data` 有界 JSON 上限（1 MiB，守 `0033` §3.2 / I27）。 */
export const COMPANION_CONTROL_RESULT_DATA_MAX_BYTES = 1024 * 1024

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

/** 纯 JS UTF-8 字节长度计算（零 `node:` 依赖，确保 `@ginko/contracts` 纯度）。 */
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

/**
 * 清洗并校验伴生上报的 `meta`：仅接受纯 JSON 对象、过滤原型污染与敏感凭据键、强制 UTF-8 字节数 ≤ `maxBytes`（默认 4 KiB）。
 * 超限或非纯对象返回 `undefined`（fail-closed，绝不截断落盘）。
 */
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

/**
 * 校验 `CompanionControlResult.data` 是否为合法 JSON 且 UTF-8 字节数 ≤ `maxBytes`（默认 1 MiB）。
 * 超限或不可序列化一律返回 `{ ok: false, reason }`（守 I27，严禁截断）。
 */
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

/** 伴生子进程 V8 老生代堆上限默认值与安全夹取区间（MiB），防止失控导入导致宿主 OOM。 */
export const DEFAULT_COMPANION_MAX_OLD_SPACE_MB = 1024
export const MIN_COMPANION_MAX_OLD_SPACE_MB = 256
export const MAX_COMPANION_MAX_OLD_SPACE_MB = 4096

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

/** 伴生 RPA 采集计划状态闭集。 */
export type CompanionPlanStatus = 'active' | 'running' | 'paused'

/** 六类失败停机原因闭集（I25；另含人工暂停 `manual`）。 */
export type CompanionPauseReason =
  | 'login_required'
  | 'challenge'
  | 'wrong_shop'
  | 'drift'
  | 'timeout'
  | 'script_error'
  | 'manual'

/** 单条采集计划摘要（由伴生进程经 `rpa_companion_reportState` 上报，供工作台渲染计划卡）。 */
export type CompanionPlanSummary = {
  planId: string
  entityRef: string
  sessionId: string
  schedule: string
  status: CompanionPlanStatus
  pauseReason?: CompanionPauseReason
  /** 精准暂停归属会话 ID（跨多会话采集某关联账号失效时，指向对应关联会话）。 */
  pauseSessionId?: string
  /** 精准暂停归属关联账号 ID（仅关联单账号异常时填充）。 */
  pauseAdvertiserId?: string
  lastRunAt?: number
  lastSummary?: string
  pendingDays: string[]
}

/** 伴生进程安装清单（放在伴生目录 `companion.json` 中供 `CompanionHost` 发现）。 */
export type CompanionManifest = {
  companionId: string
  packageId: string
  version: string
  entry: string
  displayName?: string
  /** 可选：伴生子进程 V8 `--max-old-space-size` 堆上限（MiB，宿主强制夹取至 256..4096，默认 1024）。 */
  maxOldSpaceSizeMb?: number
}

export type CompanionDynamicToolSpec = {
  id: string
  tier: Exclude<CapabilityTier, 'human-only'>
  description: string
  targetKind: 'none' | 'session' | 'entity'
  inputSchema: JsonSchema
  auditFields?: readonly string[]
  taskSupport?: 'optional'
}

export type CompanionEntityBindingSyncItem = {
  entityRef: string
  primarySessionId: string
  sessionIds: string[]
  /** 可选：绑定域标签（供双向 `peerAccess.bindingScopes` 过滤隔离）。 */
  scopeTag?: string
}

export type CompanionSyncBindingsInput = {
  companionId: string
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
  /** 可选：伴生上报的通用能力描述（≤4KiB 清洗 JSON，严禁含 Cookie / Token 明文）。 */
  meta?: Record<string, unknown>
}

/** 投影到 `ShellSnapshot.app.companionStates` 的只读运行态摘要（不暴露控制密钥）。 */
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
  /** 可选：经宿主清洗后的有界元数据（≤4KiB JSON）。 */
  meta?: Record<string, unknown>
}

/** 人工经工作台下发给伴生进程的控制动作（`human-only`）。 */
export type CompanionControlAction = 'run_now' | 'pause' | 'resume' | 'update_plan' | 'sync_bindings' | 'invoke_action'

export type CompanionControlRequest = {
  companionId: string
  action: CompanionControlAction
  planId?: string
  entityRef?: string
  /** 可选：显式目标会话 id（`invoke_action` 对未绑定会话触发瞬时只读租约时必填）。 */
  sessionId?: string
  payload?: Record<string, unknown>
}

export type CompanionControlResult = {
  ok: true
  companionId: string
  action: CompanionControlAction
  accepted: boolean
  message?: string
  /** 可选：受控转发结果载荷（≤1MiB JSON，禁含密文）。 */
  data?: unknown
}

/** `platform_identityProbe` 健康态闭集（I26：不可判定一律 `unknown`）。 */
export type PlatformIdentityHealth = 'valid' | 'expired' | 'challenge' | 'unknown'

export type PlatformIdentityProbeInput = {
  sessionId: string
  packageId: string
  platformId: string
  tabId?: string
  /** 可选：包内声明的只读身份端点 id（须在 `endpoints.yaml` 中且 `effect: 'read'`）。 */
  endpointId?: string
}

export type PlatformIdentityProbeOutput = {
  health: PlatformIdentityHealth
  csrfPresent: boolean
  href?: string
  identity?: {
    shopId?: string
    shopName?: string
    accountId?: string
    accountName?: string
    advertiserId?: string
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
  /** 响应体为 JSON/text 时回传（受 `response.maxBytes` 上限约束）。 */
  data?: unknown
  /** 响应体为同步内联二进制（如报表 `.xlsx`）时安全落盘至受控运行目录并回传路径与校验。 */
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
