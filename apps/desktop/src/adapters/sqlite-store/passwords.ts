/**
 * 已保存站点凭据（`saved_credentials`，schema v10 双作用域密文存储）域模块。
 */
import { GinkoError } from '@ginko/browser-core'
import type {
  SavedCredentialFilter,
  SavedCredentialKey,
  SavedCredentialRecord,
  SavedCredentialScope,
  SavedCredentialUpdatePatch,
} from '@ginko/browser-core'
import type { SqliteStoreCore } from './core'
import {
  readNullableString,
  readNumber,
  readString,
  storageUnavailable,
  type BindValue,
  type SqlRow,
} from './row-readers'

const SAVED_CREDENTIAL_COLUMNS = 'id, scope, session_id, origin, username, password_ciphertext, created_at, updated_at'
const SQL_SELECT_SAVED_CREDENTIAL = `SELECT ${SAVED_CREDENTIAL_COLUMNS} FROM saved_credentials WHERE id = ?`
const SQL_SELECT_SAVED_CREDENTIAL_GLOBAL_KEY = `SELECT ${SAVED_CREDENTIAL_COLUMNS} FROM saved_credentials WHERE scope = 'global' AND origin = ? AND username = ?`
const SQL_SELECT_SAVED_CREDENTIAL_SESSION_KEY = `SELECT ${SAVED_CREDENTIAL_COLUMNS} FROM saved_credentials WHERE scope = 'session' AND session_id = ? AND origin = ? AND username = ?`
const SQL_INSERT_SAVED_CREDENTIAL = `INSERT INTO saved_credentials (${SAVED_CREDENTIAL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_UPDATE_SAVED_CREDENTIAL_CIPHER =
  'UPDATE saved_credentials SET password_ciphertext = ?, updated_at = ? WHERE id = ?'
const SQL_UPDATE_SAVED_CREDENTIAL =
  'UPDATE saved_credentials SET scope = ?, session_id = ?, origin = ?, username = ?, password_ciphertext = ?, updated_at = ? WHERE id = ?'
const SQL_DELETE_SAVED_CREDENTIAL = 'DELETE FROM saved_credentials WHERE id = ?'

function savedCredentialFromRow(row: SqlRow): SavedCredentialRecord {
  const scopeRaw = readString(row, 'scope')
  const scope: SavedCredentialScope = scopeRaw === 'session' ? 'session' : 'global'
  return {
    id: readString(row, 'id'),
    scope,
    sessionId: readNullableString(row, 'session_id'),
    origin: readString(row, 'origin'),
    username: readString(row, 'username'),
    passwordCiphertext: readString(row, 'password_ciphertext'),
    createdAt: readNumber(row, 'created_at'),
    updatedAt: readNumber(row, 'updated_at'),
  }
}

export function listSavedCredentials(core: SqliteStoreCore, filter?: SavedCredentialFilter): SavedCredentialRecord[] {
  const scope = filter?.scope ?? 'all'
  const sessionId = filter?.sessionId ?? null
  const origin = filter?.origin
  const query = filter?.query?.trim().toLowerCase() ?? ''
  const clauses: string[] = []
  const params: BindValue[] = []
  if (scope === 'global') {
    clauses.push("scope = 'global'")
  } else if (scope === 'session') {
    clauses.push("scope = 'session'")
    if (sessionId !== null) {
      clauses.push('session_id = ?')
      params.push(sessionId)
    }
  } else if (sessionId !== null) {
    clauses.push("(scope = 'global' OR session_id = ?)")
    params.push(sessionId)
  }
  if (origin !== undefined) {
    clauses.push('origin = ?')
    params.push(origin)
  }
  if (query !== '') {
    const escaped = query.replace(/[\\%_]/g, '\\$&')
    clauses.push("(LOWER(origin) LIKE ? ESCAPE '\\' OR LOWER(username) LIKE ? ESCAPE '\\')")
    params.push(`%${escaped}%`, `%${escaped}%`)
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : ''
  const sql = `SELECT ${SAVED_CREDENTIAL_COLUMNS} FROM saved_credentials${where} ORDER BY updated_at DESC, origin ASC, username ASC, id ASC`
  return core.allRows(sql, params).map(savedCredentialFromRow)
}

export function getSavedCredential(core: SqliteStoreCore, id: string): SavedCredentialRecord | null {
  const row = core.getRow(SQL_SELECT_SAVED_CREDENTIAL, [id])
  return row === undefined ? null : savedCredentialFromRow(row)
}

export function findSavedCredentialByKey(
  core: SqliteStoreCore,
  key: SavedCredentialKey,
  origin: string,
  username: string,
): SavedCredentialRecord | null {
  const row =
    key.scope === 'global'
      ? core.getRow(SQL_SELECT_SAVED_CREDENTIAL_GLOBAL_KEY, [origin, username])
      : core.getRow(SQL_SELECT_SAVED_CREDENTIAL_SESSION_KEY, [key.sessionId, origin, username])
  return row === undefined ? null : savedCredentialFromRow(row)
}

export function upsertSavedCredential(
  core: SqliteStoreCore,
  record: SavedCredentialRecord,
): { record: SavedCredentialRecord; updated: boolean } {
  return core.transaction(() => {
    if (record.scope === 'global' && record.sessionId !== null) {
      throw new GinkoError('INVALID_INPUT', '全局凭据不能指定 sessionId')
    }
    if (record.scope === 'session' && (record.sessionId === null || record.sessionId.trim() === '')) {
      throw new GinkoError('INVALID_INPUT', '身份凭据必须指定 sessionId')
    }
    const key: SavedCredentialKey =
      record.scope === 'global' ? { scope: 'global' } : { scope: 'session', sessionId: record.sessionId! }
    const existing = findSavedCredentialByKey(core, key, record.origin, record.username)
    if (existing !== null) {
      core.write(
        SQL_UPDATE_SAVED_CREDENTIAL_CIPHER,
        [record.passwordCiphertext, record.updatedAt, existing.id],
        `更新已保存凭据失败（id=${existing.id}）`,
      )
      const updated = getSavedCredential(core, existing.id)
      if (updated === null) throw storageUnavailable(`更新凭据后读回失败（id=${existing.id}）`)
      return { record: updated, updated: true }
    }
    core.write(
      SQL_INSERT_SAVED_CREDENTIAL,
      [
        record.id,
        record.scope,
        record.sessionId,
        record.origin,
        record.username,
        record.passwordCiphertext,
        record.createdAt,
        record.updatedAt,
      ],
      `写入已保存凭据失败（id=${record.id}）`,
    )
    const inserted = getSavedCredential(core, record.id)
    if (inserted === null) throw storageUnavailable(`写入凭据后读回失败（id=${record.id}）`)
    return { record: inserted, updated: false }
  })
}

export function updateSavedCredential(
  core: SqliteStoreCore,
  id: string,
  patch: SavedCredentialUpdatePatch,
): SavedCredentialRecord {
  return core.transaction(() => {
    const current = getSavedCredential(core, id)
    if (current === null) throw new GinkoError('NOT_FOUND', `凭据不存在：${id}`)
    const nextScope = patch.scope ?? current.scope
    const nextSessionId =
      nextScope === 'global' ? null : patch.sessionId !== undefined ? patch.sessionId : current.sessionId
    if (nextScope === 'session' && (nextSessionId === null || nextSessionId.trim() === '')) {
      throw new GinkoError('INVALID_INPUT', '身份凭据必须指定 sessionId')
    }
    const nextOrigin = patch.origin ?? current.origin
    const nextUsername = patch.username ?? current.username
    const nextCipher = patch.passwordCiphertext ?? current.passwordCiphertext
    core.write(
      SQL_UPDATE_SAVED_CREDENTIAL,
      [nextScope, nextSessionId, nextOrigin, nextUsername, nextCipher, patch.updatedAt, id],
      `修改已保存凭据失败（id=${id}）`,
    )
    const updated = getSavedCredential(core, id)
    if (updated === null) throw storageUnavailable(`修改凭据后读回失败（id=${id}）`)
    return updated
  })
}

export function deleteSavedCredential(core: SqliteStoreCore, id: string): boolean {
  return core.writeChanges(SQL_DELETE_SAVED_CREDENTIAL, [id], `删除凭据失败（id=${id}）`) > 0
}
