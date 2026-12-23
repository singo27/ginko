/**
 * 浏览历史（`history_entries` + FTS5 trigram 索引）与下载记录（`downloads`）域模块。
 */
import type { DownloadRecord, DownloadState, HistoryEntryRecord, HistorySearchQuery } from '@ginko/browser-core'
import type { SqliteStoreCore } from './core'
import {
  readColumn,
  readNullableNumber,
  readNullableString,
  readNumber,
  readString,
  storageUnavailable,
  type BindValue,
  type SqlRow,
} from './row-readers'

const DEFAULT_HISTORY_LIMIT = 100
const MAX_HISTORY_LIMIT = 1_000
const DOWNLOAD_STATES: readonly DownloadState[] = ['progressing', 'completed', 'cancelled', 'interrupted']

const HISTORY_COLUMNS = 'id, session_id, url, title, visited_at'
const DOWNLOAD_COLUMNS =
  'id, session_id, url, save_path, mime_type, total_bytes, received_bytes, state, started_at, finished_at'

const SQL_INSERT_HISTORY = `INSERT INTO history_entries (${HISTORY_COLUMNS}) VALUES (NULL, ?, ?, ?, ?)`
const SQL_SELECT_HISTORY = `SELECT ${HISTORY_COLUMNS} FROM history_entries WHERE session_id = ?`
const SQL_INSERT_HISTORY_IF_ABSENT = `INSERT OR IGNORE INTO history_entries (${HISTORY_COLUMNS}) VALUES (NULL, ?, ?, ?, ?)`
const SQL_UPDATE_HISTORY_ENTRY =
  'UPDATE history_entries SET title = COALESCE(?, title), visited_at = COALESCE(?, visited_at) WHERE id = ?'
const SQL_DELETE_HISTORY_ENTRY = 'DELETE FROM history_entries WHERE id = ? AND session_id = ?'
const SQL_CLEAR_HISTORY = 'DELETE FROM history_entries WHERE session_id = ?'
const SQL_CLEAR_HISTORY_FROM = 'DELETE FROM history_entries WHERE session_id = ? AND visited_at >= ?'

const SQL_UPSERT_DOWNLOAD = `INSERT INTO downloads (${DOWNLOAD_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, url = excluded.url, save_path = excluded.save_path, mime_type = excluded.mime_type, total_bytes = excluded.total_bytes, received_bytes = excluded.received_bytes, state = excluded.state, started_at = excluded.started_at, finished_at = excluded.finished_at`
const SQL_SELECT_DOWNLOAD = `SELECT ${DOWNLOAD_COLUMNS} FROM downloads WHERE id = ?`
const SQL_SELECT_DOWNLOADS = `SELECT ${DOWNLOAD_COLUMNS} FROM downloads WHERE session_id = ? ORDER BY started_at DESC, id ASC`
const SQL_CLEAR_DOWNLOADS = `DELETE FROM downloads WHERE session_id = ? AND state != 'progressing'`
const SQL_INTERRUPT_STALE_DOWNLOADS = `UPDATE downloads SET state = 'interrupted', finished_at = ? WHERE state = 'progressing'`

function readDownloadState(value: unknown): DownloadState {
  if (typeof value === 'string' && DOWNLOAD_STATES.includes(value as DownloadState)) {
    return value as DownloadState
  }
  throw storageUnavailable(`browser.db 中出现未知下载状态：${String(value)}`)
}

function historyFromRow(row: SqlRow): HistoryEntryRecord {
  return {
    id: readNumber(row, 'id'),
    sessionId: readString(row, 'session_id'),
    url: readString(row, 'url'),
    title: readString(row, 'title'),
    visitedAt: readNumber(row, 'visited_at'),
  }
}

function downloadFromRow(row: SqlRow): DownloadRecord {
  return {
    id: readString(row, 'id'),
    sessionId: readString(row, 'session_id'),
    url: readString(row, 'url'),
    savePath: readString(row, 'save_path'),
    mimeType: readNullableString(row, 'mime_type'),
    totalBytes: readNumber(row, 'total_bytes'),
    receivedBytes: readNumber(row, 'received_bytes'),
    state: readDownloadState(readColumn(row, 'state')),
    startedAt: readNumber(row, 'started_at'),
    finishedAt: readNullableNumber(row, 'finished_at'),
  }
}

export function insertHistoryEntry(core: SqliteStoreCore, entry: Omit<HistoryEntryRecord, 'id'>): number {
  const result = core.write(
    SQL_INSERT_HISTORY,
    [entry.sessionId, entry.url, entry.title, entry.visitedAt],
    '写入历史记录失败',
  )
  if (!Number.isSafeInteger(result.lastInsertRowid) || result.lastInsertRowid <= 0) {
    throw storageUnavailable(`browser.db 历史自增 id 非法：${String(result.lastInsertRowid)}`)
  }
  return result.lastInsertRowid
}

export function searchHistory(core: SqliteStoreCore, query: HistorySearchQuery): HistoryEntryRecord[] {
  const params: BindValue[] = [query.sessionId]
  const conditions: string[] = []
  if (query.fromTs !== undefined) {
    conditions.push('visited_at >= ?')
    params.push(query.fromTs)
  }
  if (query.beforeTs !== undefined) {
    if (query.beforeId !== undefined) {
      conditions.push('(visited_at < ? OR (visited_at = ? AND id < ?))')
      params.push(query.beforeTs, query.beforeTs, query.beforeId)
    } else {
      conditions.push('visited_at < ?')
      params.push(query.beforeTs)
    }
  }
  const needle = query.query?.trim().toLowerCase()
  if (needle !== undefined && needle !== '') {
    if (!needle.includes('\0') && [...needle].length >= 3 && core.currentSchemaVersion >= 8) {
      const ftsPhrase = `"${needle.replace(/"/g, '""')}"`
      conditions.push(
        'id IN (SELECT rowid FROM history_entries_fts WHERE history_entries_fts MATCH ?) AND (instr(lower(url), ?) > 0 OR instr(lower(title), ?) > 0)',
      )
      params.push(ftsPhrase, needle, needle)
    } else {
      conditions.push('(instr(lower(url), ?) > 0 OR instr(lower(title), ?) > 0)')
      params.push(needle, needle)
    }
  }
  const requestedLimit = query.limit ?? DEFAULT_HISTORY_LIMIT
  const integerLimit = Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : DEFAULT_HISTORY_LIMIT
  const limit = Math.min(Math.max(integerLimit, 1), MAX_HISTORY_LIMIT)
  params.push(limit)
  const filters = conditions.length > 0 ? ` AND ${conditions.join(' AND ')}` : ''
  const sql = `${SQL_SELECT_HISTORY}${filters} ORDER BY visited_at DESC, id DESC LIMIT ?`
  return core.allRows(sql, params).map(historyFromRow)
}

export function insertHistoryEntryIfAbsent(core: SqliteStoreCore, entry: Omit<HistoryEntryRecord, 'id'>): number {
  const result = core.write(
    SQL_INSERT_HISTORY_IF_ABSENT,
    [entry.sessionId, entry.url, entry.title, entry.visitedAt],
    '写入历史记录失败',
  )
  if (result.changes === 0) return 0
  return Number.isSafeInteger(result.lastInsertRowid) && result.lastInsertRowid > 0 ? result.lastInsertRowid : 0
}

export function updateHistoryEntry(
  core: SqliteStoreCore,
  entryId: number,
  patch: { title?: string; visitedAt?: number },
): boolean {
  if (patch.title === undefined && patch.visitedAt === undefined) return false
  return (
    core.writeChanges(
      SQL_UPDATE_HISTORY_ENTRY,
      [patch.title ?? null, patch.visitedAt ?? null, entryId],
      `更新历史记录失败（id=${entryId}）`,
    ) > 0
  )
}

export function deleteHistoryEntry(core: SqliteStoreCore, entryId: number, sessionId: string): boolean {
  return core.writeChanges(SQL_DELETE_HISTORY_ENTRY, [entryId, sessionId], `删除历史记录失败（id=${entryId}）`) > 0
}

export function clearHistory(core: SqliteStoreCore, sessionId: string, fromTs?: number): number {
  if (fromTs === undefined) {
    return core.writeChanges(SQL_CLEAR_HISTORY, [sessionId], `清空历史失败（sessionId=${sessionId}）`)
  }
  return core.writeChanges(SQL_CLEAR_HISTORY_FROM, [sessionId, fromTs], `清空历史失败（sessionId=${sessionId}）`)
}

export function upsertDownload(core: SqliteStoreCore, record: DownloadRecord): void {
  core.write(
    SQL_UPSERT_DOWNLOAD,
    [
      record.id,
      record.sessionId,
      record.url,
      record.savePath,
      record.mimeType,
      record.totalBytes,
      record.receivedBytes,
      record.state,
      record.startedAt,
      record.finishedAt,
    ],
    `写入下载记录失败（id=${record.id}）`,
  )
  core.bumpDomain('downloads')
}

export function getDownload(core: SqliteStoreCore, downloadId: string): DownloadRecord | null {
  const row = core.getRow(SQL_SELECT_DOWNLOAD, [downloadId])
  return row === undefined ? null : downloadFromRow(row)
}

export function listDownloads(core: SqliteStoreCore, sessionId: string): DownloadRecord[] {
  return core.allRows(SQL_SELECT_DOWNLOADS, [sessionId]).map(downloadFromRow)
}

export function clearDownloads(core: SqliteStoreCore, sessionId: string): number {
  const deleted = core.writeChanges(SQL_CLEAR_DOWNLOADS, [sessionId], `清空下载记录失败（sessionId=${sessionId}）`)
  if (deleted > 0) core.bumpDomain('downloads')
  return deleted
}

export function interruptStaleDownloads(core: SqliteStoreCore, now: number): number {
  const changed = core.writeChanges(SQL_INTERRUPT_STALE_DOWNLOADS, [now], '启动对账遗留下载失败')
  if (changed > 0) core.bumpDomain('downloads')
  return changed
}
