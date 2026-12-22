/**
 * 审计参数投影：按能力声明字段 + 字段级脱敏（单一真源）。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §7（审计只追加、脱敏）、
 * `docs/design/invariants.md` I19、`docs/decisions/0036`（决定审计）。
 *
 * 纪律：
 * - 能力必须显式声明 `auditFields`，未声明走默认最小集合；
 * - 只接受原始类型；对象 / 数组一律丢弃（绝不把整段入参塞进审计）；
 * - URL 只记 origin，文本截断，理由只记长度，凭据类键永不进入。
 */

/** 字段脱敏规则。`'redacted'` 对任何非 `undefined` 值恒输出 `'[REDACTED]'`。 */
export type AuditFieldRule = 'id' | 'text' | 'origin' | 'length' | 'redacted'

/** 未声明时的默认字段（与旧全局白名单等价，保证既有能力行为不变）。 */
export const DEFAULT_AUDIT_FIELDS: readonly string[] = [
  'sessionId',
  'tabId',
  'bookmarkId',
  'downloadId',
  'url',
  'origin',
  'index',
  'step',
  'action',
  'kind',
  'enable',
  'mode',
  'color',
  'folder',
  'ignoreCache',
  'forward',
  'limit',
  'fromTs',
]

/** 字段 → 规则（未登记的字段即使被声明也会被 `text` 规则兜底）。 */
const RULE_BY_FIELD: Readonly<Record<string, AuditFieldRule>> = Object.freeze({
  // 标识类：原样保留（固定长度、不可逆推导业务内容）
  sessionId: 'id',
  tabId: 'id',
  bookmarkId: 'id',
  downloadId: 'id',
  decisionId: 'id',
  challengeId: 'id',
  confirmationId: 'id',
  surfaceId: 'id',
  clientId: 'id',
  entityRef: 'id',
  platformShopId: 'id',
  sourceId: 'id',
  advertiserId: 'id',
  precheckId: 'id',
  batchId: 'id',
  attributionId: 'id',
  companionId: 'id',
  packageId: 'id',
  endpointId: 'id',
  credentialId: 'id',
  promptId: 'id',
  requestId: 'id',
  // 枚举 / 短文本
  platform: 'text',
  scope: 'text',
  actionId: 'text',
  action: 'text',
  kind: 'text',
  tier: 'text',
  mode: 'text',
  enable: 'text',
  color: 'text',
  folder: 'text',
  ignoreCache: 'text',
  forward: 'text',
  limit: 'text',
  fromTs: 'text',
  index: 'text',
  step: 'text',
  ref: 'text',
  clickCount: 'text',
  permission: 'text',
  // URL / 地址栏输入：只留 origin，搜索词等无法给出 origin 的一律丢弃
  url: 'origin',
  origin: 'origin',
  input: 'origin',
  // 自由文本：只留长度（用户可能粘贴凭据 / 页面正文）
  reason: 'length',
  // 凭据类输入：恒输出占位（page_act.value / HTTP 认证账密等），绝不落明文
  value: 'redacted',
  username: 'redacted',
  password: 'redacted',
})

/** 字段是否命中 `'redacted'` 规则（确认卡 `frozen_params_json` 据此附 HMAC）。 */
export function isRedactedAuditField(field: string): boolean {
  return RULE_BY_FIELD[field] === 'redacted'
}

const TEXT_MAX = 120

function asPrimitive(value: unknown): string | number | boolean | null | undefined {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  return undefined
}

function originOf(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

/** 把一条能力入参投影成可安全落盘的审计参数。 */
export function projectAuditParams(
  payload: unknown,
  fields: readonly string[] = DEFAULT_AUDIT_FIELDS,
): Record<string, unknown> {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return {}
  const record = payload as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    if (!Object.hasOwn(record, field)) continue
    const rule = RULE_BY_FIELD[field] ?? 'text'
    if (rule === 'redacted') {
      if (record[field] === undefined) continue
      out[field] = '[REDACTED]'
      continue
    }
    const primitive = asPrimitive(record[field])
    if (primitive === undefined) continue
    if (rule === 'origin') {
      if (typeof primitive !== 'string') continue
      const origin = originOf(primitive)
      if (origin !== null) out[field] = origin
      continue
    }
    if (rule === 'length') {
      if (typeof primitive !== 'string') continue
      out[field] = `length:${primitive.length}`
      continue
    }
    if (rule === 'text' && typeof primitive === 'string' && primitive.length > TEXT_MAX) {
      out[field] = `${primitive.slice(0, TEXT_MAX)}…`
      continue
    }
    out[field] = primitive
  }
  return out
}
