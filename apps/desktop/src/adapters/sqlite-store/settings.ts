/**
 * 应用设置（`app_settings`）、命名代理配置池（`proxy_profiles`）与维护游标（`maintenance_state`）域模块。
 */
import {
  GinkoError,
  SOFTWARE_PROXY_SETTING_KEY,
  assertProxyProfileNotInUse,
  newId,
  normalizeProxyProfileFields,
  normalizeSoftwareProxy,
} from '@ginko/browser-core'
import type {
  AppSettingRecord,
  ProxyProfile,
  ProxyProfileCreateInput,
  ProxyProfilePatch,
  Session,
} from '@ginko/browser-core'
import type { SqliteStoreCore } from './core'
import {
  parseStoredJson,
  readBooleanInt,
  readColumn,
  readJson,
  readNullableString,
  readNumber,
  readString,
  storageUnavailable,
  toJsonValue,
  type BindValue,
  type SqlRow,
} from './row-readers'

const PROXY_PROFILE_COLUMNS = 'id, name, protocol, host, port, bypass_list, has_credential, created_at, updated_at'

const SQL_SELECT_SETTING = 'SELECT value_json FROM app_settings WHERE key = ?'
const SQL_UPSERT_SETTING =
  'INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'
const SQL_DELETE_SETTING = 'DELETE FROM app_settings WHERE key = ?'
const SQL_SELECT_SETTINGS = 'SELECT key, value_json, updated_at FROM app_settings ORDER BY key ASC'

const SQL_SELECT_PROXY_PROFILE = `SELECT ${PROXY_PROFILE_COLUMNS} FROM proxy_profiles WHERE id = ?`
const SQL_SELECT_PROXY_PROFILES = `SELECT ${PROXY_PROFILE_COLUMNS} FROM proxy_profiles ORDER BY created_at ASC, id ASC`
const SQL_INSERT_PROXY_PROFILE = `INSERT INTO proxy_profiles (${PROXY_PROFILE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_UPDATE_PROXY_PROFILE =
  'UPDATE proxy_profiles SET name = ?, protocol = ?, host = ?, port = ?, bypass_list = ?, has_credential = ?, updated_at = ? WHERE id = ?'
const SQL_DELETE_PROXY_PROFILE = 'DELETE FROM proxy_profiles WHERE id = ?'

const SQL_SELECT_MAINTENANCE = 'SELECT value_json FROM maintenance_state WHERE key = ?'
const SQL_UPSERT_MAINTENANCE =
  'INSERT INTO maintenance_state (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'

function readProxyProtocol(value: unknown): ProxyProfile['protocol'] {
  if (value === 'http' || value === 'https' || value === 'socks5') return value
  throw storageUnavailable(`browser.db 中出现未知 proxy_profiles.protocol：${String(value)}`)
}

function proxyProfileFromRow(row: SqlRow): ProxyProfile {
  const profile: ProxyProfile = {
    id: readString(row, 'id'),
    name: readString(row, 'name'),
    protocol: readProxyProtocol(readColumn(row, 'protocol')),
    host: readString(row, 'host'),
    port: readNumber(row, 'port'),
    hasCredential: readBooleanInt(row, 'has_credential'),
    createdAt: readNumber(row, 'created_at'),
    updatedAt: readNumber(row, 'updated_at'),
  }
  const bypass = readNullableString(row, 'bypass_list')
  if (bypass !== null) profile.bypassList = bypass
  return profile
}

function proxyProfileInsertParams(profile: ProxyProfile): BindValue[] {
  return [
    profile.id,
    profile.name,
    profile.protocol,
    profile.host,
    profile.port,
    profile.bypassList ?? null,
    profile.hasCredential ? 1 : 0,
    profile.createdAt,
    profile.updatedAt,
  ]
}

export function getSetting(core: SqliteStoreCore, key: string): unknown | null {
  core.assertOpen()
  if (core.settingsCache.has(key)) {
    const cached = core.settingsCache.get(key) ?? null
    return cached === null ? null : parseStoredJson(cached, `app_settings[${key}]`)
  }
  const row = core.getRow(SQL_SELECT_SETTING, [key])
  if (row === undefined) {
    core.settingsCache.set(key, null)
    return null
  }
  const raw = readString(row, 'value_json')
  const parsed = parseStoredJson(raw, `app_settings[${key}]`)
  core.settingsCache.set(key, raw)
  return parsed
}

export function setSetting(core: SqliteStoreCore, key: string, value: unknown, now: number): void {
  const valueJson = toJsonValue(value, '设置值')
  core.write(SQL_UPSERT_SETTING, [key, valueJson, now], `写入应用设置失败（key=${key}）`)
  core.settingsCache.set(key, valueJson)
  core.bumpDomain('settings')
}

export function deleteSetting(core: SqliteStoreCore, key: string): boolean {
  const deleted = core.writeChanges(SQL_DELETE_SETTING, [key], `删除应用设置失败（key=${key}）`) > 0
  core.settingsCache.set(key, null)
  if (deleted) core.bumpDomain('settings')
  return deleted
}

export function listSettings(core: SqliteStoreCore): AppSettingRecord[] {
  return core.allRows(SQL_SELECT_SETTINGS).map((row) => ({
    key: readString(row, 'key'),
    value: readJson(row, 'value_json', `app_settings[${readString(row, 'key')}]`),
    updatedAt: readNumber(row, 'updated_at'),
  }))
}

export function listProxyProfiles(core: SqliteStoreCore): ProxyProfile[] {
  return core.allRows(SQL_SELECT_PROXY_PROFILES).map(proxyProfileFromRow)
}

export function getProxyProfile(core: SqliteStoreCore, id: string): ProxyProfile | null {
  const row = core.getRow(SQL_SELECT_PROXY_PROFILE, [id])
  return row === undefined ? null : proxyProfileFromRow(row)
}

export function createProxyProfile(core: SqliteStoreCore, input: ProxyProfileCreateInput, now: number): ProxyProfile {
  const fields = normalizeProxyProfileFields(input)
  const profile: ProxyProfile = {
    id: newId('pxp', now),
    name: fields.name,
    protocol: fields.protocol,
    host: fields.host,
    port: fields.port,
    hasCredential: false,
    createdAt: now,
    updatedAt: now,
  }
  if (fields.bypassList !== undefined) profile.bypassList = fields.bypassList
  core.write(SQL_INSERT_PROXY_PROFILE, proxyProfileInsertParams(profile), `插入代理配置失败（id=${profile.id}）`)
  return profile
}

export function updateProxyProfile(
  core: SqliteStoreCore,
  id: string,
  patch: ProxyProfilePatch,
  now: number,
): ProxyProfile {
  const current = getProxyProfile(core, id)
  if (current === null) throw new GinkoError('NOT_FOUND', `代理配置不存在：${id}`)
  const fields = normalizeProxyProfileFields({
    name: patch.name ?? current.name,
    protocol: patch.protocol ?? current.protocol,
    host: patch.host ?? current.host,
    port: patch.port ?? current.port,
    ...(patch.bypassList === null ? {} : { bypassList: patch.bypassList ?? current.bypassList }),
  })
  const next: ProxyProfile = {
    id,
    name: fields.name,
    protocol: fields.protocol,
    host: fields.host,
    port: fields.port,
    hasCredential: patch.hasCredential ?? current.hasCredential,
    createdAt: current.createdAt,
    updatedAt: now,
  }
  if (fields.bypassList !== undefined) next.bypassList = fields.bypassList
  const changes = core.writeChanges(
    SQL_UPDATE_PROXY_PROFILE,
    [
      next.name,
      next.protocol,
      next.host,
      next.port,
      next.bypassList ?? null,
      next.hasCredential ? 1 : 0,
      next.updatedAt,
      id,
    ],
    `更新代理配置失败（id=${id}）`,
  )
  if (changes === 0) throw new GinkoError('NOT_FOUND', `代理配置不存在：${id}`)
  return next
}

export function deleteProxyProfile(core: SqliteStoreCore, id: string, listAllSessions: () => Session[]): void {
  if (getProxyProfile(core, id) === null) throw new GinkoError('NOT_FOUND', `代理配置不存在：${id}`)
  assertProxyProfileNotInUse(
    id,
    listAllSessions(),
    normalizeSoftwareProxy(getSetting(core, SOFTWARE_PROXY_SETTING_KEY)),
  )
  const changes = core.writeChanges(SQL_DELETE_PROXY_PROFILE, [id], `删除代理配置失败（id=${id}）`)
  if (changes === 0) throw new GinkoError('NOT_FOUND', `代理配置不存在：${id}`)
}

export function getMaintenanceState(core: SqliteStoreCore, key: string): unknown | null {
  const row = core.getRow(SQL_SELECT_MAINTENANCE, [key])
  return row === undefined ? null : readJson(row, 'value_json', `maintenance_state[${key}]`)
}

export function setMaintenanceState(core: SqliteStoreCore, key: string, value: unknown, now: number): void {
  const valueJson = toJsonValue(value, '维护游标值')
  core.write(SQL_UPSERT_MAINTENANCE, [key, valueJson, now], `写入维护游标失败（key=${key}）`)
}
