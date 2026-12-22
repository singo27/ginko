/**
 * 标准错误码与统一错误形状。
 *
 * 权威出处：`docs/design/02-control/mcp-protocol.md` §7（错误码 / retryable / nextAction）。
 * 所有分层（core / control / adapters / MCP 协议层）只允许使用这一套错误码，
 * 不得自造同义码；`details` 中禁止出现敏感明文（control-plane §8）。
 */

/** MCP 协议面标准错误码（mcp-protocol §7 全表，单一真源）。 */
export type ErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'PAIRING_INVALID'
  | 'GRANT_DENIED'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_ALREADY_CONSUMED'
  | 'CONFIRMATION_EXPIRED'
  | 'PARAMS_MISMATCH'
  | 'PRESENCE_REQUIRED'
  | 'NOT_LENT'
  | 'TAB_BUSY'
  | 'SESSION_BUSY'
  | 'LEASE_LOST'
  | 'STALE_REF'
  | 'ELEMENT_NOT_ACTIONABLE'
  | 'WRONG_IDENTITY'
  | 'PRECHECK_FAILED'
  | 'AUTH_REQUIRED'
  | 'CHALLENGE'
  | 'NEEDS_HUMAN'
  | 'STAGE_UNAVAILABLE'
  | 'WAIT_TIMEOUT'
  | 'SCREENSHOT_UNAVAILABLE'
  | 'CAPACITY'
  | 'EVIDENCE_REJECTED'
  | 'ENTITY_CONFLICT'
  | 'HEALTH_BLOCKED'
  | 'DATA_UNAVAILABLE'
  | 'PACKAGE_INVALID'
  | 'PACKAGE_HASH_MISMATCH'
  | 'PACKAGE_DEPENDENCY_MISSING'

export type ErrorMeta = {
  /** 是否允许客户端重试（false 时不得原样重试）。 */
  retryable: boolean
  /** 返回给 harness 的明确下一步指令（英文短语，便于直接进模型上下文）。 */
  nextAction: string
}

/** 错误码元数据唯一真源（与 mcp-protocol §7 表格逐条对齐）。 */
export const ERROR_META: Readonly<Record<ErrorCode, ErrorMeta>> = Object.freeze({
  INVALID_INPUT: {
    retryable: false,
    nextAction: 'fix parameters against the tool inputSchema; never retry unchanged',
  },
  NOT_FOUND: {
    retryable: false,
    nextAction: 'call session_list / tab_list to obtain current ids',
  },
  PAIRING_INVALID: {
    retryable: false,
    nextAction: 'stop calling; ask the user to re-pair in Settings -> harness',
  },
  GRANT_DENIED: {
    retryable: false,
    nextAction: 'stop; if access is truly needed call grant_request with a reason',
  },
  CONFIRMATION_REQUIRED: {
    retryable: false,
    nextAction:
      'do not retry unchanged; ask the user to approve in the inbox, poll confirmation_status, then retry once with confirmationId and identical frozen params',
  },
  CONFIRMATION_ALREADY_CONSUMED: {
    retryable: false,
    nextAction: 'stop retrying; issue a new call if the action is needed again',
  },
  CONFIRMATION_EXPIRED: {
    retryable: false,
    nextAction: 're-issue the call to create a new confirmation; never reuse the old confirmationId',
  },
  PARAMS_MISMATCH: {
    retryable: false,
    nextAction: 'retry with exactly identical params and targets, or re-issue for a fresh approval',
  },
  PRESENCE_REQUIRED: {
    retryable: true,
    nextAction: 'ask the user to return to the target tab and retry when present',
  },
  NOT_LENT: {
    retryable: false,
    nextAction: 'call tab_requestLend first, or create an owned tab via tab_open',
  },
  TAB_BUSY: {
    retryable: true,
    nextAction: 'use an owned tab or retry later',
  },
  SESSION_BUSY: {
    retryable: true,
    nextAction: 'back off a few seconds; never spin in a tight retry loop',
  },
  LEASE_LOST: {
    retryable: false,
    nextAction: 'stop all further steps on that tab immediately; control was taken back by the human',
  },
  STALE_REF: {
    retryable: true,
    nextAction: 'call page_snapshot again to get fresh refs',
  },
  ELEMENT_NOT_ACTIONABLE: {
    retryable: true,
    nextAction: 'dismiss covering overlay or scroll into view, then call page_snapshot and retry',
  },
  WRONG_IDENTITY: {
    retryable: false,
    nextAction: 'stop; ask the user to verify the account signed in on that identity',
  },
  PRECHECK_FAILED: {
    retryable: false,
    nextAction: 'read the latest platform state and re-evaluate the decision',
  },
  AUTH_REQUIRED: {
    retryable: false,
    nextAction: 'ask the user to finish login via the inbox action',
  },
  CHALLENGE: {
    retryable: false,
    nextAction: 'ask the user to pass the challenge; never auto-retry the request',
  },
  NEEDS_HUMAN: {
    retryable: false,
    nextAction: 'ask the user to handle it via the inbox action; never auto-retry',
  },
  STAGE_UNAVAILABLE: {
    retryable: false,
    nextAction: 'report the environment failure and stop; for result_unknown ask the human first',
  },
  WAIT_TIMEOUT: {
    retryable: true,
    nextAction:
      'inspect current page via page_snapshot or page_read, then retry page_wait with adjusted condition or timeoutMs',
  },
  SCREENSHOT_UNAVAILABLE: {
    retryable: true,
    nextAction: 'wait for the first frame via page_wait and retry once',
  },
  CAPACITY: {
    retryable: true,
    nextAction: 'wait for running work or pending confirmations to finish',
  },
  EVIDENCE_REJECTED: {
    retryable: false,
    nextAction: 're-collect the complete business day, or check source declaration and platform data readiness',
  },
  ENTITY_CONFLICT: {
    retryable: false,
    nextAction: 'check entity.list / binding.list and fix the binding or declaration before importing',
  },
  HEALTH_BLOCKED: {
    retryable: false,
    nextAction: 'call data.health to inspect missing days or params and fill the gap',
  },
  DATA_UNAVAILABLE: {
    retryable: true,
    nextAction: 'browser keeps working; retry the data call in a few seconds',
  },
  PACKAGE_INVALID: {
    retryable: false,
    nextAction: 'fix the package declaration or ask the user to reinstall the official package; do not retry unchanged',
  },
  PACKAGE_HASH_MISMATCH: {
    retryable: false,
    nextAction: 'stop; the package content does not match its pinned hash, ask the user to reinstall it',
  },
  PACKAGE_DEPENDENCY_MISSING: {
    retryable: false,
    nextAction: 'wait for the required seam / domain package to become ready; do not fake provides inside the package',
  },
})

/** 错误响应的线上形状（mcp-protocol §7）。 */
export type ErrorPayload = {
  code: ErrorCode
  message: string
  retryable: boolean
  nextAction: string
  details?: Record<string, unknown>
}

/**
 * 全仓统一异常。`details` 必须是可序列化的非敏感数据。
 */
export class GinkoError extends Error {
  readonly code: ErrorCode
  readonly retryable: boolean
  readonly nextAction: string
  readonly details?: Record<string, unknown>

  constructor(code: ErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? code)
    this.name = 'GinkoError'
    this.code = code
    this.retryable = ERROR_META[code].retryable
    this.nextAction = ERROR_META[code].nextAction
    if (details !== undefined) this.details = details
  }

  /** 转成 MCP 错误响应载荷。 */
  toPayload(): ErrorPayload {
    const payload: ErrorPayload = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      nextAction: this.nextAction,
    }
    if (this.details !== undefined) payload.details = this.details
    return payload
  }
}

export function isGinkoError(value: unknown): value is GinkoError {
  return value instanceof GinkoError
}

/** 把任意异常收敛成 `GinkoError`（未知异常一律视为 `STAGE_UNAVAILABLE`，不吞错）。 */
export function asGinkoError(value: unknown, fallbackMessage?: string): GinkoError {
  if (isGinkoError(value)) return value
  const message = value instanceof Error ? value.message : (fallbackMessage ?? String(value))
  return new GinkoError('STAGE_UNAVAILABLE', message)
}

/** 构造统一错误响应载荷；非 `GinkoError` 收敛为 `STAGE_UNAVAILABLE`。 */
export function toErrorPayload(value: unknown): ErrorPayload {
  return asGinkoError(value).toPayload()
}

/** 子类：带 `details.reason` 便于契约层断言（不新增错误码）。 */
export function ginkoErrorWithReason(
  code: ErrorCode,
  reason: string,
  message?: string,
  details?: Record<string, unknown>,
): GinkoError {
  return new GinkoError(code, message, { ...details, reason })
}
