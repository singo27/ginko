/**
 * 会话标签栈状态（`session_tabs_state`：打开标签 + 最近关闭恢复栈）域模块。
 */
import { GinkoError } from '@ginko/browser-core'
import type { SessionTabState, SessionTabStateRecord } from '@ginko/browser-core'
import type { SqliteStoreCore } from './core'
import {
  readBooleanInt,
  readColumn,
  readNullableNumber,
  readNumber,
  readString,
  storageUnavailable,
  type BindValue,
  type SqlRow,
} from './row-readers'

const TAB_STATE_COLUMNS = 'id, session_id, state, url, title, position, pinned, muted, closed_at'
const SQL_DELETE_TABS_STATE_BY_SESSION = 'DELETE FROM session_tabs_state WHERE session_id = ?'
const SQL_INSERT_TAB_STATE = `INSERT INTO session_tabs_state (${TAB_STATE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_UPSERT_TAB_STATE = `INSERT INTO session_tabs_state (${TAB_STATE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, state = excluded.state, url = excluded.url, title = excluded.title, position = excluded.position, pinned = excluded.pinned, muted = excluded.muted, closed_at = excluded.closed_at`
const SQL_SELECT_TABS_STATE = `SELECT ${TAB_STATE_COLUMNS} FROM session_tabs_state WHERE session_id = ?`

function readTabState(value: unknown): SessionTabState {
  if (value === 'open' || value === 'recently_closed') return value
  throw storageUnavailable(`browser.db 中出现未知标签栈状态：${String(value)}`)
}

function tabStateFromRow(row: SqlRow): SessionTabStateRecord {
  return {
    id: readString(row, 'id'),
    sessionId: readString(row, 'session_id'),
    state: readTabState(readColumn(row, 'state')),
    url: readString(row, 'url'),
    title: readString(row, 'title'),
    position: readNumber(row, 'position'),
    pinned: readBooleanInt(row, 'pinned'),
    muted: readBooleanInt(row, 'muted'),
    closedAt: readNullableNumber(row, 'closed_at'),
  }
}

function tabStateParams(record: SessionTabStateRecord): BindValue[] {
  return [
    record.id,
    record.sessionId,
    record.state,
    record.url,
    record.title,
    record.position,
    record.pinned ? 1 : 0,
    record.muted ? 1 : 0,
    record.closedAt,
  ]
}

export function replaceSessionTabsState(
  core: SqliteStoreCore,
  sessionId: string,
  records: readonly SessionTabStateRecord[],
): void {
  core.transaction(() => {
    core.write(SQL_DELETE_TABS_STATE_BY_SESSION, [sessionId], `清理标签栈失败（sessionId=${sessionId}）`)
    for (const record of records) {
      if (record.sessionId !== sessionId) {
        throw new GinkoError('INVALID_INPUT', '标签栈记录的 sessionId 与替换目标不一致')
      }
      core.write(SQL_INSERT_TAB_STATE, tabStateParams(record), `插入标签栈记录失败（id=${record.id}）`)
    }
  })
}

export function listSessionTabsState(
  core: SqliteStoreCore,
  sessionId: string,
  state?: SessionTabState,
): SessionTabStateRecord[] {
  const params: BindValue[] = [sessionId]
  let sql = SQL_SELECT_TABS_STATE
  if (state !== undefined) {
    sql += ' AND state = ?'
    params.push(state)
  }
  sql += ' ORDER BY position ASC, id ASC'
  return core.allRows(sql, params).map(tabStateFromRow)
}

export function upsertSessionTabState(core: SqliteStoreCore, record: SessionTabStateRecord): void {
  core.write(SQL_UPSERT_TAB_STATE, tabStateParams(record), `写入标签栈记录失败（id=${record.id}）`)
}

export function deleteSessionTabState(core: SqliteStoreCore, sessionId: string): void {
  core.write(SQL_DELETE_TABS_STATE_BY_SESSION, [sessionId], `清理标签栈失败（sessionId=${sessionId}）`)
}
