/**
 * 会话（`sessions`）、两段式删除墓碑（`session_tombstones`）与窗口恢复（`window_sessions`）域模块。
 */
import { GinkoError, sessionFromRow, sessionToRow } from '@ginko/browser-core'
import type { Session, SessionRow, SessionTombstone, WindowSessionRecord } from '@ginko/browser-core'
import type { SqliteStoreCore } from './core'
import {
  readBooleanInt,
  readNullableNumber,
  readNullableString,
  readNumber,
  readString,
  type BindValue,
  type SqlRow,
} from './row-readers'

const SESSION_COLUMNS =
  'id, name, color, account_hint, platform, bound_package_id, proxy_json, user_agent, ' +
  'partition_key, storage_path, health, health_checked_at, identity_epoch, identity_fingerprint, ' +
  'policy_json, last_active_tab_url, created_at, last_used_at, pinned, position'
const TOMBSTONE_COLUMNS = 'session_id, partition_key, storage_path, deleted_at, purged_at'
const WINDOW_COLUMNS = 'window_id, session_id, active_tab_id, geometry_json, content_json, updated_at'

const SQL_INSERT_SESSION = `INSERT INTO sessions (${SESSION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_UPDATE_SESSION = `UPDATE sessions SET name = ?, color = ?, account_hint = ?, platform = ?, bound_package_id = ?, proxy_json = ?, user_agent = ?, partition_key = ?, storage_path = ?, health = ?, health_checked_at = ?, identity_epoch = ?, identity_fingerprint = ?, policy_json = ?, created_at = ?, last_used_at = ?, pinned = ?, position = ? WHERE id = ?`
const SQL_SELECT_SESSION = `SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`
const SQL_SELECT_SESSIONS = `SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY created_at ASC, id ASC`
const SQL_TOUCH_SESSION = 'UPDATE sessions SET last_used_at = ? WHERE id = ?'
const SQL_SET_LAST_ACTIVE = 'UPDATE sessions SET last_active_tab_url = ? WHERE id = ?'
const SQL_GET_LAST_ACTIVE = 'SELECT last_active_tab_url FROM sessions WHERE id = ?'
const SQL_DELETE_SESSION = 'DELETE FROM sessions WHERE id = ?'

const SQL_INSERT_TOMBSTONE = `INSERT INTO session_tombstones (${TOMBSTONE_COLUMNS}) VALUES (?, ?, ?, ?, ?)`
const SQL_SELECT_TOMBSTONE = `SELECT ${TOMBSTONE_COLUMNS} FROM session_tombstones WHERE session_id = ?`
const SQL_SELECT_TOMBSTONES = `SELECT ${TOMBSTONE_COLUMNS} FROM session_tombstones ORDER BY deleted_at ASC, session_id ASC`
const SQL_SELECT_PENDING_TOMBSTONES = `SELECT ${TOMBSTONE_COLUMNS} FROM session_tombstones WHERE purged_at IS NULL ORDER BY deleted_at ASC, session_id ASC`
const SQL_MARK_TOMBSTONE_PURGED = 'UPDATE session_tombstones SET purged_at = ? WHERE session_id = ?'

const SQL_UPSERT_WINDOW = `INSERT INTO window_sessions (${WINDOW_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(window_id) DO UPDATE SET session_id = excluded.session_id, active_tab_id = excluded.active_tab_id, geometry_json = excluded.geometry_json, content_json = excluded.content_json, updated_at = excluded.updated_at`
const SQL_SELECT_WINDOWS = `SELECT ${WINDOW_COLUMNS} FROM window_sessions ORDER BY updated_at DESC, window_id ASC`
const SQL_DELETE_WINDOW = 'DELETE FROM window_sessions WHERE window_id = ?'
const SQL_DELETE_WINDOWS_BY_SESSION = 'DELETE FROM window_sessions WHERE session_id = ?'

function sessionRowFromSql(row: SqlRow): SessionRow {
  return {
    id: readString(row, 'id'),
    name: readString(row, 'name'),
    color: readString(row, 'color'),
    account_hint: readNullableString(row, 'account_hint'),
    platform: readString(row, 'platform'),
    bound_package_id: readNullableString(row, 'bound_package_id'),
    proxy_json: readString(row, 'proxy_json'),
    user_agent: readNullableString(row, 'user_agent'),
    partition_key: readString(row, 'partition_key'),
    storage_path: readString(row, 'storage_path'),
    health: readString(row, 'health'),
    health_checked_at: readNullableNumber(row, 'health_checked_at'),
    identity_epoch: readNumber(row, 'identity_epoch'),
    identity_fingerprint: readNullableString(row, 'identity_fingerprint'),
    policy_json: readString(row, 'policy_json'),
    last_active_tab_url: readNullableString(row, 'last_active_tab_url'),
    created_at: readNumber(row, 'created_at'),
    last_used_at: readNumber(row, 'last_used_at'),
    pinned: readBooleanInt(row, 'pinned') ? 1 : 0,
    position: readNumber(row, 'position'),
  }
}

function sessionInsertParams(row: SessionRow): BindValue[] {
  return [
    row.id,
    row.name,
    row.color,
    row.account_hint,
    row.platform,
    row.bound_package_id,
    row.proxy_json,
    row.user_agent,
    row.partition_key,
    row.storage_path,
    row.health,
    row.health_checked_at,
    row.identity_epoch,
    row.identity_fingerprint,
    row.policy_json,
    row.last_active_tab_url,
    row.created_at,
    row.last_used_at,
    row.pinned,
    row.position,
  ]
}

function sessionUpdateParams(row: SessionRow): BindValue[] {
  return [
    row.name,
    row.color,
    row.account_hint,
    row.platform,
    row.bound_package_id,
    row.proxy_json,
    row.user_agent,
    row.partition_key,
    row.storage_path,
    row.health,
    row.health_checked_at,
    row.identity_epoch,
    row.identity_fingerprint,
    row.policy_json,
    row.created_at,
    row.last_used_at,
    row.pinned,
    row.position,
    row.id,
  ]
}

function tombstoneFromRow(row: SqlRow): SessionTombstone {
  return {
    sessionId: readString(row, 'session_id'),
    partitionKey: readString(row, 'partition_key'),
    storagePath: readString(row, 'storage_path'),
    deletedAt: readNumber(row, 'deleted_at'),
    purgedAt: readNullableNumber(row, 'purged_at'),
  }
}

function windowSessionFromRow(row: SqlRow): WindowSessionRecord {
  const contentJson = readNullableString(row, 'content_json')
  return {
    windowId: readString(row, 'window_id'),
    sessionId: readString(row, 'session_id'),
    activeTabId: readNullableString(row, 'active_tab_id'),
    geometryJson: readString(row, 'geometry_json'),
    ...(contentJson !== null ? { contentJson } : {}),
    updatedAt: readNumber(row, 'updated_at'),
  }
}

export function insertSession(core: SqliteStoreCore, session: Session): void {
  if (getTombstone(core, session.id) !== null) {
    throw new GinkoError('INVALID_INPUT', `会话 ID 已在墓碑中永久退役，禁止复用：${session.id}`)
  }
  const row = sessionToRow(session, null)
  core.write(SQL_INSERT_SESSION, sessionInsertParams(row), `插入会话失败（id=${session.id}）`)
  core.bumpDomain('sessions')
}

export function updateSession(core: SqliteStoreCore, session: Session): void {
  const row = sessionToRow(session, null)
  const changes = core.writeChanges(SQL_UPDATE_SESSION, sessionUpdateParams(row), `更新会话失败（id=${session.id}）`)
  if (changes === 0) throw new GinkoError('NOT_FOUND', `会话不存在：${session.id}`)
  core.bumpDomain('sessions')
}

export function getSession(core: SqliteStoreCore, sessionId: string): Session | null {
  const row = core.getRow(SQL_SELECT_SESSION, [sessionId])
  return row === undefined ? null : sessionFromRow(sessionRowFromSql(row))
}

export function listSessions(core: SqliteStoreCore): Session[] {
  return core.allRows(SQL_SELECT_SESSIONS).map((row) => sessionFromRow(sessionRowFromSql(row)))
}

export function touchSession(core: SqliteStoreCore, sessionId: string, lastUsedAt: number): void {
  const changes = core.writeChanges(
    SQL_TOUCH_SESSION,
    [lastUsedAt, sessionId],
    `更新会话 last_used_at 失败（id=${sessionId}）`,
  )
  if (changes === 0) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
  core.bumpDomain('sessions')
}

export function setSessionLastActiveTabUrl(core: SqliteStoreCore, sessionId: string, url: string | null): void {
  const changes = core.writeChanges(
    SQL_SET_LAST_ACTIVE,
    [url, sessionId],
    `更新会话 last_active_tab_url 失败（id=${sessionId}）`,
  )
  if (changes === 0) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
  core.bumpDomain('sessions')
}

export function getSessionLastActiveTabUrl(core: SqliteStoreCore, sessionId: string): string | null {
  const row = core.getRow(SQL_GET_LAST_ACTIVE, [sessionId])
  if (row === undefined) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
  return readNullableString(row, 'last_active_tab_url')
}

export function deleteSessionWithTombstone(
  core: SqliteStoreCore,
  sessionId: string,
  tombstone: SessionTombstone,
): void {
  core.transaction(() => {
    if (tombstone.sessionId !== sessionId) {
      throw new GinkoError('INVALID_INPUT', '墓碑 sessionId 与待删会话不一致')
    }
    core.writeChanges(SQL_DELETE_WINDOWS_BY_SESSION, [sessionId], `清理会话窗口恢复映射失败（sessionId=${sessionId}）`)
    const deletedSessions = core.writeChanges(SQL_DELETE_SESSION, [sessionId], `删除会话失败（id=${sessionId}）`)
    if (deletedSessions === 0) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    core.write(
      SQL_INSERT_TOMBSTONE,
      [tombstone.sessionId, tombstone.partitionKey, tombstone.storagePath, tombstone.deletedAt, tombstone.purgedAt],
      `写入墓碑失败（sessionId=${sessionId}）`,
    )
    core.faviconsBySession.delete(sessionId)
    core.bumpDomain('sessions')
    core.bumpDomain('bookmarks')
  })
}

export function insertTombstone(core: SqliteStoreCore, tombstone: SessionTombstone): void {
  core.write(
    SQL_INSERT_TOMBSTONE,
    [tombstone.sessionId, tombstone.partitionKey, tombstone.storagePath, tombstone.deletedAt, tombstone.purgedAt],
    `写入墓碑失败（sessionId=${tombstone.sessionId}）`,
  )
}

export function getTombstone(core: SqliteStoreCore, sessionId: string): SessionTombstone | null {
  const row = core.getRow(SQL_SELECT_TOMBSTONE, [sessionId])
  return row === undefined ? null : tombstoneFromRow(row)
}

export function listPendingTombstones(core: SqliteStoreCore): SessionTombstone[] {
  return core.allRows(SQL_SELECT_PENDING_TOMBSTONES).map(tombstoneFromRow)
}

export function listTombstones(core: SqliteStoreCore): SessionTombstone[] {
  return core.allRows(SQL_SELECT_TOMBSTONES).map(tombstoneFromRow)
}

export function markTombstonePurged(core: SqliteStoreCore, sessionId: string, purgedAt: number): void {
  const changes = core.writeChanges(
    SQL_MARK_TOMBSTONE_PURGED,
    [purgedAt, sessionId],
    `标记墓碑已抹除失败（sessionId=${sessionId}）`,
  )
  if (changes === 0) throw new GinkoError('NOT_FOUND', `墓碑不存在：${sessionId}`)
}

export function upsertWindowSession(core: SqliteStoreCore, record: WindowSessionRecord): void {
  core.write(
    SQL_UPSERT_WINDOW,
    [
      record.windowId,
      record.sessionId,
      record.activeTabId,
      record.geometryJson,
      record.contentJson ?? null,
      record.updatedAt,
    ],
    `写入窗口恢复记录失败（windowId=${record.windowId}）`,
  )
}

export function listWindowSessions(core: SqliteStoreCore): WindowSessionRecord[] {
  return core.allRows(SQL_SELECT_WINDOWS).map(windowSessionFromRow)
}

export function deleteWindowSession(core: SqliteStoreCore, windowId: string): boolean {
  return core.writeChanges(SQL_DELETE_WINDOW, [windowId], `删除窗口恢复记录失败（windowId=${windowId}）`) > 0
}

export function deleteWindowSessionsBySession(core: SqliteStoreCore, sessionId: string): number {
  return core.writeChanges(
    SQL_DELETE_WINDOWS_BY_SESSION,
    [sessionId],
    `删除会话的窗口恢复记录失败（sessionId=${sessionId}）`,
  )
}
