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
}

/** 人工经工作台下发给伴生进程的控制动作（`human-only`）。 */
export type CompanionControlAction = 'run_now' | 'pause' | 'resume' | 'update_plan'

export type CompanionControlRequest = {
  companionId: string
  action: CompanionControlAction
  planId?: string
  entityRef?: string
  payload?: Record<string, unknown>
}

export type CompanionControlResult = {
  ok: true
  companionId: string
  action: CompanionControlAction
  accepted: boolean
  message?: string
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
