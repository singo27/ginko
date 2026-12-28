/**
 * 控制面与统一审批持久化域模块：`pairings`、`grants` 与唯一 SQLite 审批表 `approvals`（schema v12，合并原 `confirmations` 与 `decisions`）。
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
  ApprovalCategory,
  ApprovalListFilter,
  ApprovalRecord,
  ApprovalStatus,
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
const APPROVAL_COLUMNS =
  'id, category, kind, status, client_id, capability, tier, scope_json, payload_json, presentation_json, ' +
  'audit_json, cause_json, resulting_grant_id, has_continuation, created_at, expires_at, consumed_at, resolved_at'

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

const SQL_INSERT_APPROVAL = `INSERT INTO approvals (${APPROVAL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_UPSERT_APPROVAL =
  `INSERT INTO approvals (${APPROVAL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ` +
  'ON CONFLICT(id) DO UPDATE SET category = excluded.category, kind = excluded.kind, status = excluded.status, ' +
  'client_id = excluded.client_id, capability = excluded.capability, tier = excluded.tier, ' +
  'scope_json = excluded.scope_json, payload_json = excluded.payload_json, ' +
  'presentation_json = excluded.presentation_json, audit_json = excluded.audit_json, ' +
  'cause_json = excluded.cause_json, resulting_grant_id = excluded.resulting_grant_id, ' +
  'has_continuation = excluded.has_continuation, created_at = excluded.created_at, ' +
  'expires_at = excluded.expires_at, consumed_at = excluded.consumed_at, resolved_at = excluded.resolved_at'
const SQL_SELECT_APPROVAL = `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE id = ?`
const SQL_SELECT_APPROVAL_BY_CATEGORY = `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE id = ? AND category = ?`
const SQL_UPDATE_APPROVAL =
  'UPDATE approvals SET category = ?, kind = ?, status = ?, client_id = ?, capability = ?, tier = ?, ' +
  'scope_json = ?, payload_json = ?, presentation_json = ?, audit_json = ?, cause_json = ?, ' +
  'resulting_grant_id = ?, has_continuation = ?, created_at = ?, expires_at = ?, consumed_at = ?, resolved_at = ? ' +
  'WHERE id = ?'
const SQL_UPDATE_APPROVAL_BY_CATEGORY = `${SQL_UPDATE_APPROVAL} AND category = ?`
const SQL_UPDATE_APPROVAL_CAS = `${SQL_UPDATE_APPROVAL_BY_CATEGORY} AND status = ?`

const APPROVAL_CATEGORIES: readonly ApprovalCategory[] = ['confirmation', 'decision']
const APPROVAL_STATUSES: readonly ApprovalStatus[] = [
  'pending',
  'approved_once',
  'consuming',
  'consumed',
  'approved_grant',
  'resolved',
  'rejected',
  'cancelled',
  'expired',
  'superseded',
]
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
      return value
    default:
      throw storageUnavailable(`browser.db 中出现未知 grants.source：${String(value)}`)
  }
}

function readApprovalCategory(value: unknown): ApprovalCategory {
  if (typeof value === 'string' && APPROVAL_CATEGORIES.includes(value as ApprovalCategory)) {
    return value as ApprovalCategory
  }
  throw storageUnavailable(`browser.db 中出现未知 approvals.category：${String(value)}`)
}

function readApprovalStatus(value: unknown): ApprovalStatus {
  if (typeof value === 'string' && APPROVAL_STATUSES.includes(value as ApprovalStatus)) {
    return value as ApprovalStatus
  }
  throw storageUnavailable(`browser.db 中出现未知 approvals.status：${String(value)}`)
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

function approvalFromRow(row: SqlRow): ApprovalRecord {
  return {
    id: readString(row, 'id'),
    category: readApprovalCategory(readColumn(row, 'category')),
    kind: readString(row, 'kind'),
    status: readApprovalStatus(readColumn(row, 'status')),
    clientId: readNullableString(row, 'client_id'),
    capability: readNullableString(row, 'capability'),
    tier: readNullableString(row, 'tier'),
    scopeJson: readString(row, 'scope_json'),
    payloadJson: readString(row, 'payload_json'),
    presentationJson: readNullableString(row, 'presentation_json'),
    auditJson: readString(row, 'audit_json'),
    causeJson: readNullableString(row, 'cause_json'),
    resultingGrantId: readNullableString(row, 'resulting_grant_id'),
    hasContinuation: readBooleanInt(row, 'has_continuation'),
    createdAt: readNumber(row, 'created_at'),
    expiresAt: readNumber(row, 'expires_at'),
    consumedAt: readNullableNumber(row, 'consumed_at'),
    resolvedAt: readNullableNumber(row, 'resolved_at'),
  }
}

function approvalValues(record: ApprovalRecord): BindValue[] {
  if (record.id.trim() === '') {
    throw new GinkoError('INVALID_INPUT', 'approval.id 不能为空')
  }
  return [
    record.category,
    record.kind,
    record.status,
    record.clientId,
    record.capability,
    record.tier,
    record.scopeJson,
    record.payloadJson,
    record.presentationJson,
    record.auditJson,
    record.causeJson,
    record.resultingGrantId,
    record.hasContinuation ? 1 : 0,
    record.createdAt,
    record.expiresAt,
    record.consumedAt,
    record.resolvedAt,
  ]
}

function confirmationToApproval(record: ConfirmationRecord): ApprovalRecord {
  return {
    id: record.id,
    category: 'confirmation',
    kind: record.mode,
    status: record.status,
    clientId: record.clientId,
    capability: record.capability,
    tier: record.tier,
    scopeJson: record.targetJson,
    payloadJson: toJsonValue(
      {
        paramsHash: record.paramsHash,
        frozenParamsJson: record.frozenParamsJson,
        paramsRedactedJson: record.paramsRedactedJson,
        sixElementsJson: record.sixElementsJson,
      },
      'approvals.confirmation.payload',
    ),
    presentationJson: null,
    auditJson: toJsonValue({ originAuditId: record.originAuditId }, 'approvals.confirmation.audit'),
    causeJson: null,
    resultingGrantId: record.resultingGrantId,
    hasContinuation: false,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    consumedAt: record.consumedAt,
    resolvedAt: record.resolvedAt,
  }
}

function approvalToConfirmation(record: ApprovalRecord): ConfirmationRecord {
  const payload = parseStoredJson(record.payloadJson, `approvals[${record.id}].payload`) as Record<string, unknown>
  const audit = parseStoredJson(record.auditJson, `approvals[${record.id}].audit`) as Record<string, unknown>
  if (
    typeof payload['paramsHash'] !== 'string' ||
    typeof payload['frozenParamsJson'] !== 'string' ||
    typeof payload['paramsRedactedJson'] !== 'string' ||
    typeof payload['sixElementsJson'] !== 'string'
  ) {
    throw storageUnavailable(`browser.db 审批确认卡 payload_json 字段损坏：${record.id}`)
  }
  if (typeof audit['originAuditId'] !== 'string') {
    throw storageUnavailable(`browser.db 审批确认卡 audit_json 字段损坏：${record.id}`)
  }
  return {
    id: record.id,
    clientId: record.clientId ?? '',
    mode: readConfirmationMode(record.kind),
    capability: record.capability ?? '',
    tier: record.tier ?? '',
    targetJson: record.scopeJson,
    paramsHash: payload['paramsHash'],
    frozenParamsJson: payload['frozenParamsJson'],
    paramsRedactedJson: payload['paramsRedactedJson'],
    sixElementsJson: payload['sixElementsJson'],
    status: readConfirmationStatus(record.status),
    resultingGrantId: record.resultingGrantId,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    consumedAt: record.consumedAt,
    resolvedAt: record.resolvedAt,
    originAuditId: audit['originAuditId'],
  }
}

function decisionToApproval(record: PersistedDecisionRecord): ApprovalRecord {
  if (record.decisionId.trim() === '') {
    throw new GinkoError('INVALID_INPUT', 'decisionId 不能为空')
  }
  const payloadObj: Record<string, unknown> = {
    title: record.title,
    actions: record.actions,
    cancelable: Boolean(record.cancelable),
  }
  if (record.message !== undefined) payloadObj['message'] = record.message
  if (record.detail !== undefined) payloadObj['detail'] = record.detail
  if (record.defaultActionId !== undefined) payloadObj['defaultActionId'] = record.defaultActionId
  if (record.reasonRequired !== undefined) payloadObj['reasonRequired'] = Boolean(record.reasonRequired)
  if (record.resolution !== undefined) payloadObj['resolution'] = record.resolution
  if (record.auditMeta !== undefined) payloadObj['auditMeta'] = record.auditMeta
  return {
    id: record.decisionId,
    category: 'decision',
    kind: record.kind,
    status: record.state,
    clientId: null,
    capability: record.auditMeta?.capability ?? null,
    tier: record.auditMeta?.tier ?? null,
    scopeJson: toJsonValue(record.scope, 'decisions.scope'),
    payloadJson: toJsonValue(payloadObj, 'decisions.payload'),
    presentationJson: record.presentation === null ? null : toJsonValue(record.presentation, 'decisions.presentation'),
    auditJson: toJsonValue(record.audit, 'decisions.audit'),
    causeJson: toJsonValue(record.cause, 'decisions.cause'),
    resultingGrantId: null,
    hasContinuation: record.hasContinuation === true,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    consumedAt: null,
    resolvedAt: record.resolvedAt ?? null,
  }
}

function approvalToDecision(record: ApprovalRecord): PersistedDecisionRecord {
  const payload = parseStoredJson(record.payloadJson, `approvals[${record.id}].payload`) as Record<string, unknown>
  if (typeof payload['title'] !== 'string' || !Array.isArray(payload['actions'])) {
    throw storageUnavailable(`browser.db 审批决定 payload_json 字段损坏：${record.id}`)
  }
  const scope = parseStoredJson(record.scopeJson, `approvals[${record.id}].scope`) as DecisionScope
  const presentation =
    record.presentationJson === null
      ? null
      : (parseStoredJson(record.presentationJson, `approvals[${record.id}].presentation`) as DecisionPresentation)
  const audit = parseStoredJson(record.auditJson, `approvals[${record.id}].audit`) as PersistedDecisionRecord['audit']
  if (record.causeJson === null) {
    throw storageUnavailable(`browser.db 审批决定缺少 cause_json：${record.id}`)
  }
  const cause = parseStoredJson(record.causeJson, `approvals[${record.id}].cause`) as Cause
  const message = typeof payload['message'] === 'string' ? payload['message'] : undefined
  const detail = typeof payload['detail'] === 'string' ? payload['detail'] : undefined
  const defaultActionId = typeof payload['defaultActionId'] === 'string' ? payload['defaultActionId'] : undefined
  const reasonRequired = typeof payload['reasonRequired'] === 'boolean' ? payload['reasonRequired'] : undefined
  const resolution =
    payload['resolution'] !== undefined && payload['resolution'] !== null
      ? (payload['resolution'] as DecisionResolution)
      : undefined
  const auditMeta =
    payload['auditMeta'] !== undefined && payload['auditMeta'] !== null
      ? (payload['auditMeta'] as DecisionAuditMeta)
      : undefined

  return {
    decisionId: record.id,
    kind: readDecisionKind(record.kind),
    scope,
    state: readDecisionState(record.status),
    title: payload['title'],
    actions: payload['actions'] as DecisionAction[],
    cancelable: Boolean(payload['cancelable']),
    presentation,
    audit,
    cause,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    ...(message !== undefined ? { message } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(defaultActionId !== undefined ? { defaultActionId } : {}),
    ...(reasonRequired !== undefined ? { reasonRequired } : {}),
    ...(record.resolvedAt !== null ? { resolvedAt: record.resolvedAt } : {}),
    ...(resolution !== undefined ? { resolution } : {}),
    ...(record.hasContinuation ? { hasContinuation: true } : {}),
    ...(auditMeta !== undefined ? { auditMeta } : {}),
  }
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

// ── 统一审批存储（schema v12 `approvals`）───────────────────────────────

export function insertApproval(core: SqliteStoreCore, record: ApprovalRecord): void {
  core.write(SQL_INSERT_APPROVAL, [record.id, ...approvalValues(record)], `插入审批记录失败（id=${record.id}）`)
}

export function getApproval(core: SqliteStoreCore, id: string): ApprovalRecord | null {
  const row = core.getRow(SQL_SELECT_APPROVAL, [id])
  return row === undefined ? null : approvalFromRow(row)
}

export function listPendingApprovals(
  core: SqliteStoreCore,
  filter?: { category?: ApprovalCategory; clientId?: string },
): ApprovalRecord[] {
  const clauses: string[] = []
  const params: BindValue[] = []
  if (filter?.category === 'confirmation') {
    clauses.push("category = 'confirmation' AND status IN ('pending', 'approved_once')")
  } else if (filter?.category === 'decision') {
    clauses.push("category = 'decision' AND status = 'pending'")
  } else {
    clauses.push(
      "((category = 'confirmation' AND status IN ('pending', 'approved_once')) OR (category = 'decision' AND status = 'pending'))",
    )
  }
  if (filter?.clientId !== undefined) {
    clauses.push('client_id = ?')
    params.push(filter.clientId)
  }
  const sql = `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, id ASC`
  return core.allRows(sql, params).map(approvalFromRow)
}

export function listApprovals(core: SqliteStoreCore, filter?: ApprovalListFilter): ApprovalRecord[] {
  const requestedLimit = filter?.limit ?? 200
  const integerLimit = Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 200
  const limit = Math.min(Math.max(integerLimit, 1), 1_000)
  const clauses: string[] = []
  const params: BindValue[] = []
  if (filter?.category !== undefined) {
    clauses.push('category = ?')
    params.push(filter.category)
  }
  if (filter?.status !== undefined) {
    clauses.push('status = ?')
    params.push(filter.status)
  }
  if (filter?.clientId !== undefined) {
    clauses.push('client_id = ?')
    params.push(filter.clientId)
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : ''
  params.push(limit)
  return core
    .allRows(`SELECT ${APPROVAL_COLUMNS} FROM approvals${where} ORDER BY created_at DESC, id ASC LIMIT ?`, params)
    .map(approvalFromRow)
}

export function updateApproval(core: SqliteStoreCore, record: ApprovalRecord): void {
  const changes = core.writeChanges(
    SQL_UPDATE_APPROVAL,
    [...approvalValues(record), record.id],
    `更新审批记录失败（id=${record.id}）`,
  )
  if (changes === 0) throw new GinkoError('NOT_FOUND', `审批记录不存在：${record.id}`)
}

export function transitionApprovalStatus(
  core: SqliteStoreCore,
  record: ApprovalRecord,
  expectedStatus: ApprovalStatus,
): boolean {
  const changes = core.writeChanges(
    SQL_UPDATE_APPROVAL_CAS,
    [...approvalValues(record), record.id, record.category, expectedStatus],
    `条件更新审批状态失败（id=${record.id}）`,
  )
  return changes === 1
}

export function listConsumingApprovals(core: SqliteStoreCore, category?: ApprovalCategory): ApprovalRecord[] {
  if (category === undefined) {
    return core
      .allRows(`SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE status = 'consuming' ORDER BY created_at ASC, id ASC`)
      .map(approvalFromRow)
  }
  return core
    .allRows(
      `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE category = ? AND status = 'consuming' ORDER BY created_at ASC, id ASC`,
      [category],
    )
    .map(approvalFromRow)
}

export function expireApprovals(
  core: SqliteStoreCore,
  now: number,
  filter?: { category?: ApprovalCategory; statuses?: readonly ApprovalStatus[] },
): number {
  const statuses = filter?.statuses ?? ['pending', 'approved_once']
  if (statuses.length === 0) return 0
  const placeholders = statuses.map(() => '?').join(', ')
  const params: BindValue[] = [now]
  const clauses: string[] = [`status IN (${placeholders})`]
  for (const s of statuses) params.push(s)
  if (filter?.category !== undefined) {
    clauses.push('category = ?')
    params.push(filter.category)
  }
  return core.writeChanges(
    `UPDATE approvals SET status = 'expired', resolved_at = ? WHERE ${clauses.join(' AND ')}`,
    params,
    '批量过期审批记录失败',
  )
}

export function pruneTerminalApprovals(
  core: SqliteStoreCore,
  category: ApprovalCategory,
  maxTerminalRecords: number,
): number {
  const cap = Number.isFinite(maxTerminalRecords) ? Math.max(0, Math.trunc(maxTerminalRecords)) : 0
  const terminalCond =
    category === 'confirmation'
      ? "category = ? AND status NOT IN ('pending', 'approved_once', 'consuming')"
      : "category = ? AND status != 'pending'"
  const countRow = core.getRow(`SELECT COUNT(*) AS n FROM approvals WHERE ${terminalCond}`, [category])
  const total = countRow === undefined ? 0 : readNumber(countRow, 'n')
  const overflow = total - cap
  if (overflow <= 0) return 0
  return core.writeChanges(
    `DELETE FROM approvals WHERE id IN (SELECT id FROM approvals WHERE ${terminalCond} ORDER BY COALESCE(resolved_at, created_at) ASC, created_at ASC, id ASC LIMIT ?)`,
    [category, overflow],
    '淘汰终态审批记录失败',
  )
}

// ── 确认卡（经唯一 `approvals` 投影）────────────────────────────────────

export function insertConfirmation(core: SqliteStoreCore, record: ConfirmationRecord): void {
  const approval = confirmationToApproval(record)
  core.write(SQL_INSERT_APPROVAL, [approval.id, ...approvalValues(approval)], `插入确认卡失败（id=${record.id}）`)
}

export function getConfirmation(core: SqliteStoreCore, confirmationId: string): ConfirmationRecord | null {
  const row = core.getRow(SQL_SELECT_APPROVAL_BY_CATEGORY, [confirmationId, 'confirmation'])
  return row === undefined ? null : approvalToConfirmation(approvalFromRow(row))
}

export function listPendingConfirmations(core: SqliteStoreCore, clientId?: string): ConfirmationRecord[] {
  return listPendingApprovals(core, {
    category: 'confirmation',
    ...(clientId !== undefined ? { clientId } : {}),
  }).map(approvalToConfirmation)
}

export function updateConfirmation(core: SqliteStoreCore, record: ConfirmationRecord): void {
  const approval = confirmationToApproval(record)
  const changes = core.writeChanges(
    SQL_UPDATE_APPROVAL_BY_CATEGORY,
    [...approvalValues(approval), approval.id, 'confirmation'],
    `更新确认卡失败（id=${record.id}）`,
  )
  if (changes === 0) throw new GinkoError('NOT_FOUND', `确认卡不存在：${record.id}`)
}

export function transitionConfirmationStatus(
  core: SqliteStoreCore,
  record: ConfirmationRecord,
  expectedStatus: ConfirmationRecord['status'],
): boolean {
  return transitionApprovalStatus(core, confirmationToApproval(record), expectedStatus)
}

export function listConsumingConfirmations(core: SqliteStoreCore): ConfirmationRecord[] {
  return listConsumingApprovals(core, 'confirmation').map(approvalToConfirmation)
}

export function expireConfirmations(core: SqliteStoreCore, now: number): number {
  return expireApprovals(core, now, { category: 'confirmation', statuses: ['pending', 'approved_once'] })
}

export function expireConsumingConfirmations(core: SqliteStoreCore, now: number): number {
  return expireApprovals(core, now, { category: 'confirmation', statuses: ['consuming'] })
}

// ── 决定持久化（经唯一 `approvals` 投影）─────────────────────────────────

export function insertDecision(core: SqliteStoreCore, record: PersistedDecisionRecord): void {
  const approval = decisionToApproval(record)
  core.write(
    SQL_INSERT_APPROVAL,
    [approval.id, ...approvalValues(approval)],
    `插入决定记录失败（id=${record.decisionId}）`,
  )
}

export function upsertDecision(core: SqliteStoreCore, record: PersistedDecisionRecord): void {
  const approval = decisionToApproval(record)
  core.write(
    SQL_UPSERT_APPROVAL,
    [approval.id, ...approvalValues(approval)],
    `写入决定记录失败（id=${record.decisionId}）`,
  )
}

export function updateDecision(core: SqliteStoreCore, record: PersistedDecisionRecord): void {
  const approval = decisionToApproval(record)
  const changes = core.writeChanges(
    SQL_UPDATE_APPROVAL_BY_CATEGORY,
    [...approvalValues(approval), approval.id, 'decision'],
    `更新决定记录失败（id=${record.decisionId}）`,
  )
  if (changes === 0) throw new GinkoError('NOT_FOUND', `决定不存在：${record.decisionId}`)
}

export function transitionDecisionState(
  core: SqliteStoreCore,
  record: PersistedDecisionRecord,
  expectedState: DecisionState,
): boolean {
  return transitionApprovalStatus(core, decisionToApproval(record), expectedState)
}

export function getDecision(core: SqliteStoreCore, decisionId: string): PersistedDecisionRecord | null {
  const row = core.getRow(SQL_SELECT_APPROVAL_BY_CATEGORY, [decisionId, 'decision'])
  return row === undefined ? null : approvalToDecision(approvalFromRow(row))
}

export function listPendingDecisions(core: SqliteStoreCore): PersistedDecisionRecord[] {
  return listPendingApprovals(core, { category: 'decision' }).map(approvalToDecision)
}

export function listDecisions(core: SqliteStoreCore, filter?: DecisionListFilter): PersistedDecisionRecord[] {
  const requestedLimit = filter?.limit ?? 200
  const integerLimit = Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 200
  const limit = Math.min(Math.max(integerLimit, 1), 1_000)
  const params: BindValue[] = ['decision']
  let where = ' WHERE category = ?'
  if (filter?.state !== undefined) {
    where += ' AND status = ?'
    params.push(filter.state)
  }
  const hasScopeFilter = filter?.sessionId !== undefined || filter?.windowId !== undefined
  const sql = hasScopeFilter
    ? `SELECT ${APPROVAL_COLUMNS} FROM approvals${where} ORDER BY created_at DESC, id ASC`
    : `SELECT ${APPROVAL_COLUMNS} FROM approvals${where} ORDER BY created_at DESC, id ASC LIMIT ?`
  if (!hasScopeFilter) params.push(limit)
  const rows = core.allRows(sql, params).map((row) => approvalToDecision(approvalFromRow(row)))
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
  return pruneTerminalApprovals(core, 'decision', maxTerminalRecords)
}
