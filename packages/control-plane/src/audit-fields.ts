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

import { tryNormalizeOrigin } from '@ginko/browser-core'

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
  feedId: 'id',
  // 枚举 / 短文本
  platform: 'text',
  trustMode: 'text',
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
  // 凭据类输入：恒输出占位（page_act.value / HTTP 认证账密 / 私有源 Token 等），绝不落明文
  value: 'redacted',
  username: 'redacted',
  password: 'redacted',
  authToken: 'redacted',
})

/** 全部命中 `'redacted'` 规则的敏感字段名集合（单一真源，供冻结参数快速投影遍历）。 */
export const REDACTED_AUDIT_FIELDS: readonly string[] = Object.freeze(
  Object.keys(RULE_BY_FIELD).filter((key) => RULE_BY_FIELD[key] === 'redacted'),
)

/** 字段是否命中 `'redacted'` 规则（确认卡 `frozen_params_json` 据此附 HMAC）。 */
export function isRedactedAuditField(field: string): boolean {
  return Object.hasOwn(RULE_BY_FIELD, field) && RULE_BY_FIELD[field] === 'redacted'
}

const TEXT_MAX = 120
const OBJECT_PROTO = Object.prototype

// 0: id, 1: text, 2: origin, 3: length, 4: redacted
type CompiledFieldDesc = {
  readonly field: string
  readonly ruleCode: 0 | 1 | 2 | 3 | 4
  readonly protoCollision: boolean
}

function ruleCodeOf(field: string): 0 | 1 | 2 | 3 | 4 {
  const rule = Object.hasOwn(RULE_BY_FIELD, field) ? RULE_BY_FIELD[field] : 'text'
  switch (rule) {
    case 'id':
      return 0
    case 'origin':
      return 2
    case 'length':
      return 3
    case 'redacted':
      return 4
    default:
      return 1
  }
}

function compileFieldList(fields: readonly string[]): readonly CompiledFieldDesc[] {
  const out = new Array<CompiledFieldDesc>(fields.length)
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]!
    out[i] = {
      field,
      ruleCode: ruleCodeOf(field),
      protoCollision: field in OBJECT_PROTO,
    }
  }
  return out
}

const COMPILED_FIELD_CACHE = new WeakMap<readonly string[], readonly CompiledFieldDesc[]>()
const DEFAULT_COMPILED_FIELDS = compileFieldList(DEFAULT_AUDIT_FIELDS)
COMPILED_FIELD_CACHE.set(DEFAULT_AUDIT_FIELDS, DEFAULT_COMPILED_FIELDS)

/** 把一条能力入参投影成可安全落盘的审计参数。 */
export function projectAuditParams(
  payload: unknown,
  fields: readonly string[] = DEFAULT_AUDIT_FIELDS,
): Record<string, unknown> {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return {}
  const record = payload as Record<string, unknown>

  let compiled: readonly CompiledFieldDesc[] | undefined
  if (fields === DEFAULT_AUDIT_FIELDS) {
    compiled = DEFAULT_COMPILED_FIELDS
  } else {
    compiled = COMPILED_FIELD_CACHE.get(fields)
    if (compiled === undefined || compiled.length !== fields.length) {
      compiled = compileFieldList(fields)
      COMPILED_FIELD_CACHE.set(fields, compiled)
    }
  }

  const out: Record<string, unknown> = {}
  const len = compiled.length
  for (let i = 0; i < len; i += 1) {
    const desc = compiled[i]!
    const raw = record[desc.field]
    if (raw === undefined) continue
    if (desc.protoCollision && !Object.hasOwn(record, desc.field)) continue

    const code = desc.ruleCode
    if (code === 4) {
      // redacted
      out[desc.field] = '[REDACTED]'
      continue
    }

    const t = typeof raw
    if (raw !== null && t !== 'string' && t !== 'number' && t !== 'boolean') continue

    if (code === 0) {
      // id
      out[desc.field] = raw
    } else if (code === 1) {
      // text
      if (t === 'string' && (raw as string).length > TEXT_MAX) {
        out[desc.field] = `${(raw as string).slice(0, TEXT_MAX)}…`
      } else {
        out[desc.field] = raw
      }
    } else if (code === 2) {
      // origin
      if (t !== 'string') continue
      const origin = tryNormalizeOrigin(raw as string)
      if (origin !== null) out[desc.field] = origin
    } else {
      // length
      if (t !== 'string') continue
      out[desc.field] = `length:${(raw as string).length}`
    }
  }
  return out
}
