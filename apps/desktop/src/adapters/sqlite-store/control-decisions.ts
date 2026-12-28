/**
 * 控制面与决定持久化域模块：`pairings`、`grants`、`confirmations` 与 `decisions`（schema v11）。
 */
import type {
  Cause,
  DecisionAction,
  DecisionKind,
  DecisionPresentation,
  DecisionResolution,
  DecisionScope,
  DecisionState,
} from '@ginko/desktop-contracts'
import { GinkoError } from '@ginko/browser-core'
import type {
  ConfirmationRecord,
  ConfirmationStatus,
  DecisionAuditMeta,
  DecisionListFilter,
  GrantRecord,
  PairingRecord,
  PersistedDecisionRecord,
} from '@ginko/browser-core'
import type { SqliteStoreCore } from './core'
import {
  parseStoredJson,
  readBooleanInt,
  readColumn,
  readJson,
  readNullableBooleanInt,
  readNullableNumber,
  readNullableString,
  readNumber,
  readString,
  storageUnavailable,
  toJsonValue,
  type BindValue,
  type SqlRow,
} from './row-readers'

const PAIRING_COLUMNS = 'client_id, display_name, harness_kind, token_sha256, created_at, last_seen_at, revoked_at'
const GRANT_COLUMNS =
  'id, client_id, scope_json, capabilities_json, constraints_json, presence, expires_at, source, created_at, revoked_at'
const CONFIRMATION_COLUMNS =
  'id, client_id, mode, capability, tier, target_json, params_hash, frozen_params_json, ' +
  'params_redacted_json, six_elements_json, status, resulting_grant_id, created_at, expires_at, ' +
  'consumed_at, resolved_at, origin_audit_id'
const DECISION_COLUMNS =
  'decision_id, kind, state, scope_json, title, message, detail, actions_json, default_action_id, ' +
  'reason_required, cancelable, presentation_json, audit_json, cause_json, created_at, expires_at, ' +
  'resolved_at, resolution_json, has_continuation, audit_meta_json'

const SQL_INSERT_PAIRING = `INSERT INTO pairings (${PAIRING_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`
const SQL_SELECT_PAIRING = `SELECT ${PAIRING_COLUMNS} FROM pairings WHERE client_id = ?`
const SQL_SELECT_PAIRING_BY_TOKEN = `SELECT ${PAIRING_COLUMNS} FROM pairings WHERE token_sha256 = ?`
const SQL_SELECT_PAIRINGS = `SELECT ${PAIRING_COLUMNS} FROM pairings ORDER BY created_at ASC, client_id ASC`
const SQL_MARK_PAIRING_SEEN = 'UPDATE pairings SET last_seen_at = ? WHERE client_id = ?'
const SQL_REVOKE_PAIRING = 'UPDATE pairings SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL'
const SQL_DELETE_GRANTS_BY_CLIENT = 'DELETE FROM grants WHERE client_id = ?'
const SQL_DELETE_PAIRING = 'DELETE FROM pairings WHERE client_id = ?'

const SQL_INSERT_GRANT = `INSERT INTO grants (${GRANT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_SELECT_GRANT = `SELECT ${GRANT_COLUMNS} FROM grants WHERE id = ?`
const SQL_SELECT_GRANTS = `SELECT ${GRANT_COLUMNS} FROM grants ORDER BY created_at ASC, id ASC`
const SQL_SELECT_GRANTS_BY_CLIENT = `SELECT ${GRANT_COLUMNS} FROM grants WHERE client_id = ? ORDER BY created_at ASC, id ASC`
const SQL_REVOKE_GRANT = 'UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'

const SQL_INSERT_CONFIRMATION = `INSERT INTO confirmations (${CONFIRMATION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_SELECT_CONFIRMATION = `SELECT ${CONFIRMATION_COLUMNS} FROM confirmations WHERE id = ?`
const SQL_SELECT_PENDING_CONFIRMATIONS = `SELECT ${CONFIRMATION_COLUMNS} FROM confirmations WHERE status IN ('pending', 'approved_once') ORDER BY created_at ASC, id ASC`
const SQL_SELECT_PENDING_CONFIRMATIONS_BY_CLIENT = `SELECT ${CONFIRMATION_COLUMNS} FROM confirmations WHERE status IN ('pending', 'approved_once') AND client_id = ? ORDER BY created_at ASC, id ASC`
const SQL_UPDATE_CONFIRMATION = `UPDATE confirmations SET client_id = ?, mode = ?, capability = ?, tier = ?, target_json = ?, params_hash = ?, frozen_params_json = ?, params_redacted_json = ?, six_elements_json = ?, status = ?, resulting_grant_id = ?, created_at = ?, expires_at = ?, consumed_at = ?, resolved_at = ?, origin_audit_id = ? WHERE id = ?`
const SQL_UPDATE_CONFIRMATION_CAS = `UPDATE confirmations SET client_id = ?, mode = ?, capability = ?, tier = ?, target_json = ?, params_hash = ?, frozen_params_json = ?, params_redacted_json = ?, six_elements_json = ?, status = ?, resulting_grant_id = ?, created_at = ?, expires_at = ?, consumed_at = ?, resolved_at = ?, origin_audit_id = ? WHERE id = ? AND status = ?`
const SQL_EXPIRE_CONSUMING_CONFIRMATIONS = `UPDATE confirmations SET status = 'expired', resolved_at = ? WHERE status = 'consuming'`
const SQL_EXPIRE_CONFIRMATIONS = `UPDATE confirmations SET status = 'expired', resolved_at = ? WHERE status IN ('pending', 'approved_once')`

const SQL_INSERT_DECISION = `INSERT INTO decisions (${DECISION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_UPSERT_DECISION = `INSERT INTO decisions (${DECISION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(decision_id) DO UPDATE SET kind = excluded.kind, state = excluded.state, scope_json = excluded.scope_json, title = excluded.title, message = excluded.message, detail = excluded.detail, actions_json = excluded.actions_json, default_action_id = excluded.default_action_id, reason_required = excluded.reason_required, cancelable = excluded.cancelable, presentation_json = excluded.presentation_json, audit_json = excluded.audit_json, cause_json = excluded.cause_json, created_at = excluded.created_at, expires_at = excluded.expires_at, resolved_at = excluded.resolved_at, resolution_json = excluded.resolution_json, has_continuation = excluded.has_continuation, audit_meta_json = excluded.audit_meta_json`
const SQL_UPDATE_DECISION = `UPDATE decisions SET kind = ?, state = ?, scope_json = ?, title = ?, message = ?, detail = ?, actions_json = ?, default_action_id = ?, reason_required = ?, cancelable = ?, presentation_json = ?, audit_json = ?, cause_json = ?, created_at = ?, expires_at = ?, resolved_at = ?, resolution_json = ?, has_continuation = ?, audit_meta_json = ? WHERE decision_id = ?`
const SQL_UPDATE_DECISION_CAS = `${SQL_UPDATE_DECISION} AND state = ?`
const SQL_SELECT_DECISION = `SELECT ${DECISION_COLUMNS} FROM decisions WHERE decision_id = ?`
const SQL_SELECT_PENDING_DECISIONS = `SELECT ${DECISION_COLUMNS} FROM decisions WHERE state = 'pending' ORDER BY created_at ASC, decision_id ASC`
const SQL_COUNT_TERMINAL_DECISIONS = "SELECT COUNT(*) AS n FROM decisions WHERE state != 'pending'"
const SQL_PRUNE_TERMINAL_DECISIONS =
  "DELETE FROM decisions WHERE decision_id IN (SELECT decision_id FROM decisions WHERE state != 'pending' ORDER BY COALESCE(resolved_at, created_at) ASC, created_at ASC, decision_id ASC LIMIT ?)"

const CONFIRMATION_STATUSES: readonly ConfirmationStatus[] = [
  'pending',
  'approved_once',
  'consuming',
  'consumed',
  'approved_grant',
  'rejected',
  'expired',
  'superseded',
]
const DECISION_KINDS: readonly DecisionKind[] = ['ui', 'security', 'grant', 'gate']
const DECISION_STATES: readonly DecisionState[] = ['pending', 'resolved', 'cancelled', 'expired', 'superseded']

function readHarnessKind(value: unknown): PairingRecord['harnessKind'] {
  if (
    value === 'claude-code' ||
    value === 'codex' ||
    value === 'cursor' ||
    value === 'generic' ||
    value === 'companion'
  ) {
    return value
  }
  throw storageUnavailable(`browser.db 中出现未知 harness_kind：${String(value)}`)
}

function readPresence(value: unknown): GrantRecord['presence'] {
  if (value === 'none' || value === 'watch') return value
  throw storageUnavailable(`browser.db 中出现未知 presence：${String(value)}`)
}

function readGrantSource(value: unknown): GrantRecord['source'] {
  switch (value) {
    case 'wizard':
    case 'template':
    case 'card':
    case 'manual':
    case 'plan':
    case 'peer':
      return value
    default:
      throw storageUnavailable(`browser.db 中出现未知 grants.source：${String(value)}`)
  }
}

function readConfirmationMode(value: unknown): ConfirmationRecord['mode'] {
  if (value === 'tool_call' || value === 'gate_request') return value
  throw storageUnavailable(`browser.db 中出现未知 confirmations.mode：${String(value)}`)
}

function readConfirmationStatus(value: unknown): ConfirmationStatus {
  if (typeof value === 'string' && CONFIRMATION_STATUSES.includes(value as ConfirmationStatus)) {
    return value as ConfirmationStatus
  }
  throw storageUnavailable(`browser.db 中出现未知 confirmations.status：${String(value)}`)
}

function readDecisionKind(value: unknown): DecisionKind {
  if (typeof value === 'string' && DECISION_KINDS.includes(value as DecisionKind)) {
    return value as DecisionKind
  }
  throw storageUnavailable(`browser.db 中出现未知 decisions.kind：${String(value)}`)
}

function readDecisionState(value: unknown): DecisionState {
  if (typeof value === 'string' && DECISION_STATES.includes(value as DecisionState)) {
    return value as DecisionState
  }
  throw storageUnavailable(`browser.db 中出现未知 decisions.state：${String(value)}`)
}

function pairingFromRow(row: SqlRow): PairingRecord {
  return {
    clientId: readString(row, 'client_id'),
    displayName: readString(row, 'display_name'),
    harnessKind: readHarnessKind(readColumn(row, 'harness_kind')),
    tokenSha256: readString(row, 'token_sha256'),
    createdAt: readNumber(row, 'created_at'),
    lastSeenAt: readNullableNumber(row, 'last_seen_at'),
    revokedAt: readNullableNumber(row, 'revoked_at'),
  }
}

function grantFromRow(row: SqlRow): GrantRecord {
  return {
    id: readString(row, 'id'),
    clientId: readString(row, 'client_id'),
    scopeJson: readString(row, 'scope_json'),
    capabilitiesJson: readString(row, 'capabilities_json'),
    constraintsJson: readString(row, 'constraints_json'),
    presence: readPresence(readColumn(row, 'presence')),
    expiresAt: readNullableNumber(row, 'expires_at'),
    source: readGrantSource(readColumn(row, 'source')),
    createdAt: readNumber(row, 'created_at'),
    revokedAt: readNullableNumber(row, 'revoked_at'),
  }
}

function confirmationFromRow(row: SqlRow): ConfirmationRecord {
  return {
    id: readString(row, 'id'),
    clientId: readString(row, 'client_id'),
    mode: readConfirmationMode(readColumn(row, 'mode')),
    capability: readString(row, 'capability'),
    tier: readString(row, 'tier'),
    targetJson: readString(row, 'target_json'),
    paramsHash: readString(row, 'params_hash'),
    frozenParamsJson: readString(row, 'frozen_params_json'),
    paramsRedactedJson: readString(row, 'params_redacted_json'),
    sixElementsJson: readString(row, 'six_elements_json'),
    status: readConfirmationStatus(readColumn(row, 'status')),
    resultingGrantId: readNullableString(row, 'resulting_grant_id'),
    createdAt: readNumber(row, 'created_at'),
    expiresAt: readNumber(row, 'expires_at'),
    consumedAt: readNullableNumber(row, 'consumed_at'),
    resolvedAt: readNullableNumber(row, 'resolved_at'),
    originAuditId: readString(row, 'origin_audit_id'),
  }
}

function decisionFromRow(row: SqlRow): PersistedDecisionRecord {
  const decisionId = readString(row, 'decision_id')
  const message = readNullableString(row, 'message')
  const detail = readNullableString(row, 'detail')
  const defaultActionId = readNullableString(row, 'default_action_id')
  const reasonRequired = readNullableBooleanInt(row, 'reason_required')
  const presentationRaw = readNullableString(row, 'presentation_json')
  const resolvedAt = readNullableNumber(row, 'resolved_at')
  const resolutionRaw = readNullableString(row, 'resolution_json')
  const hasContinuation = readBooleanInt(row, 'has_continuation')
  const auditMetaRaw = readNullableString(row, 'audit_meta_json')

  return {
    decisionId,
    kind: readDecisionKind(readColumn(row, 'kind')),
    scope: readJson(row, 'scope_json', `decisions[${decisionId}].scope`) as DecisionScope,
    state: readDecisionState(readColumn(row, 'state')),
    title: readString(row, 'title'),
    actions: readJson(row, 'actions_json', `decisions[${decisionId}].actions`) as DecisionAction[],
    cancelable: readBooleanInt(row, 'cancelable'),
    presentation:
      presentationRaw === null
        ? null
        : (parseStoredJson(presentationRaw, `decisions[${decisionId}].presentation`) as DecisionPresentation),
    audit: readJson(row, 'audit_json', `decisions[${decisionId}].audit`) as PersistedDecisionRecord['audit'],
    cause: readJson(row, 'cause_json', `decisions[${decisionId}].cause`) as Cause,
    createdAt: readNumber(row, 'created_at'),
    expiresAt: readNumber(row, 'expires_at'),
    ...(message !== null ? { message } : {}),
    ...(detail !== null ? { detail } : {}),
    ...(defaultActionId !== null ? { defaultActionId } : {}),
    ...(reasonRequired !== undefined ? { reasonRequired } : {}),
    ...(resolvedAt !== null ? { resolvedAt } : {}),
    ...(resolutionRaw !== null
      ? { resolution: parseStoredJson(resolutionRaw, `decisions[${decisionId}].resolution`) as DecisionResolution }
      : {}),
    ...(hasContinuation ? { hasContinuation: true } : {}),
    ...(auditMetaRaw !== null
      ? { auditMeta: parseStoredJson(auditMetaRaw, `decisions[${decisionId}].auditMeta`) as DecisionAuditMeta }
      : {}),
  }
}

function decisionValues(record: PersistedDecisionRecord): BindValue[] {
  if (record.decisionId.trim() === '') {
    throw new GinkoError('INVALID_INPUT', 'decisionId 不能为空')
  }
  return [
    record.kind,
    record.state,
    toJsonValue(record.scope, 'decisions.scope'),
    record.title,
    record.message ?? null,
    record.detail ?? null,
    toJsonValue(record.actions, 'decisions.actions'),
    record.defaultActionId ?? null,
    record.reasonRequired === undefined ? null : record.reasonRequired ? 1 : 0,
    record.cancelable ? 1 : 0,
    record.presentation === null ? null : toJsonValue(record.presentation, 'decisions.presentation'),
    toJsonValue(record.audit, 'decisions.audit'),
    toJsonValue(record.cause, 'decisions.cause'),
    record.createdAt,
    record.expiresAt,
    record.resolvedAt ?? null,
    record.resolution === undefined ? null : toJsonValue(record.resolution, 'decisions.resolution'),
    record.hasContinuation === true ? 1 : 0,
    record.auditMeta === undefined ? null : toJsonValue(record.auditMeta, 'decisions.auditMeta'),
  ]
}

function confirmationValues(record: ConfirmationRecord): BindValue[] {
  return [
    record.clientId,
    record.mode,
    record.capability,
    record.tier,
    record.targetJson,
    record.paramsHash,
    record.frozenParamsJson,
    record.paramsRedactedJson,
    record.sixElementsJson,
    record.status,
    record.resultingGrantId,
    record.createdAt,
    record.expiresAt,
    record.consumedAt,
    record.resolvedAt,
    record.originAuditId,
  ]
}

// ── 配对 ────────────────────────────────────────────────────────────────

export function insertPairing(core: SqliteStoreCore, record: PairingRecord): void {
  core.write(
    SQL_INSERT_PAIRING,
    [
      record.clientId,
      record.displayName,
      record.harnessKind,
      record.tokenSha256,
      record.createdAt,
      record.lastSeenAt,
      record.revokedAt,
    ],
    `插入配对失败（clientId=${record.clientId}）`,
  )
}

export function getPairing(core: SqliteStoreCore, clientId: string): PairingRecord | null {
  const row = core.getRow(SQL_SELECT_PAIRING, [clientId])
  return row === undefined ? null : pairingFromRow(row)
}

export function getPairingByTokenHash(core: SqliteStoreCore, tokenSha256: string): PairingRecord | null {
  const row = core.getRow(SQL_SELECT_PAIRING_BY_TOKEN, [tokenSha256])
  return row === undefined ? null : pairingFromRow(row)
}

export function listPairings(core: SqliteStoreCore): PairingRecord[] {
  return core.allRows(SQL_SELECT_PAIRINGS).map(pairingFromRow)
}

export function markPairingSeen(core: SqliteStoreCore, clientId: string, lastSeenAt: number): void {
  const changes = core.writeChanges(
    SQL_MARK_PAIRING_SEEN,
    [lastSeenAt, clientId],
    `更新配对 last_seen_at 失败（clientId=${clientId}）`,
  )
  if (changes === 0) throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
}

export function revokePairing(core: SqliteStoreCore, clientId: string, revokedAt: number): void {
  const changes = core.writeChanges(SQL_REVOKE_PAIRING, [revokedAt, clientId], `撤销配对失败（clientId=${clientId}）`)
  if (changes > 0) return
  if (core.getRow(SQL_SELECT_PAIRING, [clientId]) === undefined) {
    throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
  }
}

export function deletePairing(core: SqliteStoreCore, clientId: string): void {
  core.transaction(() => {
    const row = core.getRow(SQL_SELECT_PAIRING, [clientId])
    if (row === undefined) throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
    const record = pairingFromRow(row)
    if (record.revokedAt === null) {
      throw new GinkoError('INVALID_INPUT', `请先吊销配对后再彻底删除：${clientId}`)
    }
    core.write(SQL_DELETE_GRANTS_BY_CLIENT, [clientId], `清理已吊销配对授权失败（clientId=${clientId}）`)
    core.write(SQL_DELETE_PAIRING, [clientId], `删除配对失败（clientId=${clientId}）`)
  })
}

// ── 授权 ────────────────────────────────────────────────────────────────

export function insertGrant(core: SqliteStoreCore, record: GrantRecord): void {
  core.write(
    SQL_INSERT_GRANT,
    [
      record.id,
      record.clientId,
      record.scopeJson,
      record.capabilitiesJson,
      record.constraintsJson,
      record.presence,
      record.expiresAt,
      record.source,
      record.createdAt,
      record.revokedAt,
    ],
    `插入授权失败（id=${record.id}）`,
  )
}

export function getGrant(core: SqliteStoreCore, grantId: string): GrantRecord | null {
  const row = core.getRow(SQL_SELECT_GRANT, [grantId])
  return row === undefined ? null : grantFromRow(row)
}

export function listGrants(core: SqliteStoreCore, clientId?: string): GrantRecord[] {
  if (clientId === undefined) return core.allRows(SQL_SELECT_GRANTS).map(grantFromRow)
  return core.allRows(SQL_SELECT_GRANTS_BY_CLIENT, [clientId]).map(grantFromRow)
}

export function revokeGrant(core: SqliteStoreCore, grantId: string, revokedAt: number): void {
  const changes = core.writeChanges(SQL_REVOKE_GRANT, [revokedAt, grantId], `撤销授权失败（id=${grantId}）`)
  if (changes > 0) return
  if (core.getRow(SQL_SELECT_GRANT, [grantId]) === undefined) {
    throw new GinkoError('NOT_FOUND', `授权不存在：${grantId}`)
  }
}

export function listGrantsForValidation(core: SqliteStoreCore): GrantRecord[] {
  return core.allRows(SQL_SELECT_GRANTS).map(grantFromRow)
}

// ── 确认卡 ──────────────────────────────────────────────────────────────

export function insertConfirmation(core: SqliteStoreCore, record: ConfirmationRecord): void {
  core.write(SQL_INSERT_CONFIRMATION, [record.id, ...confirmationValues(record)], `插入确认卡失败（id=${record.id}）`)
}

export function getConfirmation(core: SqliteStoreCore, confirmationId: string): ConfirmationRecord | null {
  const row = core.getRow(SQL_SELECT_CONFIRMATION, [confirmationId])
  return row === undefined ? null : confirmationFromRow(row)
}

export function listPendingConfirmations(core: SqliteStoreCore, clientId?: string): ConfirmationRecord[] {
  if (clientId === undefined) {
    return core.allRows(SQL_SELECT_PENDING_CONFIRMATIONS).map(confirmationFromRow)
  }
  return core.allRows(SQL_SELECT_PENDING_CONFIRMATIONS_BY_CLIENT, [clientId]).map(confirmationFromRow)
}

export function updateConfirmation(core: SqliteStoreCore, record: ConfirmationRecord): void {
  const changes = core.writeChanges(
    SQL_UPDATE_CONFIRMATION,
    [...confirmationValues(record), record.id],
    `更新确认卡失败（id=${record.id}）`,
  )
  if (changes === 0) throw new GinkoError('NOT_FOUND', `确认卡不存在：${record.id}`)
}

export function transitionConfirmationStatus(
  core: SqliteStoreCore,
  record: ConfirmationRecord,
  expectedStatus: ConfirmationRecord['status'],
): boolean {
  const changes = core.writeChanges(
    SQL_UPDATE_CONFIRMATION_CAS,
    [...confirmationValues(record), record.id, expectedStatus],
    `条件更新确认卡失败（id=${record.id}）`,
  )
  return changes === 1
}

export function expireConfirmations(core: SqliteStoreCore, now: number): number {
  return core.writeChanges(SQL_EXPIRE_CONFIRMATIONS, [now], '过期确认卡失败')
}

export function expireConsumingConfirmations(core: SqliteStoreCore, now: number): number {
  return core.writeChanges(SQL_EXPIRE_CONSUMING_CONFIRMATIONS, [now], '恢复 consuming 确认卡失败')
}

// ── 决定持久化（schema v11）─────────────────────────────────────────────

export function insertDecision(core: SqliteStoreCore, record: PersistedDecisionRecord): void {
  core.write(
    SQL_INSERT_DECISION,
    [record.decisionId, ...decisionValues(record)],
    `插入决定记录失败（id=${record.decisionId}）`,
  )
}

export function upsertDecision(core: SqliteStoreCore, record: PersistedDecisionRecord): void {
  core.write(
    SQL_UPSERT_DECISION,
    [record.decisionId, ...decisionValues(record)],
    `写入决定记录失败（id=${record.decisionId}）`,
  )
}

export function updateDecision(core: SqliteStoreCore, record: PersistedDecisionRecord): void {
  const changes = core.writeChanges(
    SQL_UPDATE_DECISION,
    [...decisionValues(record), record.decisionId],
    `更新决定记录失败（id=${record.decisionId}）`,
  )
  if (changes === 0) throw new GinkoError('NOT_FOUND', `决定不存在：${record.decisionId}`)
}

export function transitionDecisionState(
  core: SqliteStoreCore,
  record: PersistedDecisionRecord,
  expectedState: DecisionState,
): boolean {
  const changes = core.writeChanges(
    SQL_UPDATE_DECISION_CAS,
    [...decisionValues(record), record.decisionId, expectedState],
    `条件更新决定状态失败（id=${record.decisionId}）`,
  )
  return changes === 1
}

export function getDecision(core: SqliteStoreCore, decisionId: string): PersistedDecisionRecord | null {
  const row = core.getRow(SQL_SELECT_DECISION, [decisionId])
  return row === undefined ? null : decisionFromRow(row)
}

export function listPendingDecisions(core: SqliteStoreCore): PersistedDecisionRecord[] {
  return core.allRows(SQL_SELECT_PENDING_DECISIONS).map(decisionFromRow)
}

export function listDecisions(core: SqliteStoreCore, filter?: DecisionListFilter): PersistedDecisionRecord[] {
  const requestedLimit = filter?.limit ?? 200
  const integerLimit = Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 200
  const limit = Math.min(Math.max(integerLimit, 1), 1_000)
  const params: BindValue[] = []
  let where = ''
  if (filter?.state !== undefined) {
    where = ' WHERE state = ?'
    params.push(filter.state)
  }
  const hasScopeFilter = filter?.sessionId !== undefined || filter?.windowId !== undefined
  const sql = hasScopeFilter
    ? `SELECT ${DECISION_COLUMNS} FROM decisions${where} ORDER BY created_at DESC, decision_id ASC`
    : `SELECT ${DECISION_COLUMNS} FROM decisions${where} ORDER BY created_at DESC, decision_id ASC LIMIT ?`
  if (!hasScopeFilter) params.push(limit)
  const rows = core.allRows(sql, params).map(decisionFromRow)
  if (!hasScopeFilter) return rows
  return rows
    .filter((record) => filter?.sessionId === undefined || record.scope.sessionId === filter.sessionId)
    .filter(
      (record) =>
        filter?.windowId === undefined ||
        record.scope.windowId === filter.windowId ||
        record.presentation?.windowId === filter.windowId,
    )
    .slice(0, limit)
}

export function pruneTerminalDecisions(core: SqliteStoreCore, maxTerminalRecords: number): number {
  const cap = Number.isFinite(maxTerminalRecords) ? Math.max(0, Math.trunc(maxTerminalRecords)) : 0
  const countRow = core.getRow(SQL_COUNT_TERMINAL_DECISIONS)
  const total = countRow === undefined ? 0 : readNumber(countRow, 'n')
  const overflow = total - cap
  if (overflow <= 0) return 0
  return core.writeChanges(SQL_PRUNE_TERMINAL_DECISIONS, [overflow], '淘汰终态决定记录失败')
}
