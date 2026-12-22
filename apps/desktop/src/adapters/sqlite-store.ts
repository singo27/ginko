/**
 * `BrowserStore` 的 SQLite 实现（`node:sqlite` 同步 API；main 进程独占写句柄）。
 *
 * 权威出处：`docs/design/01-browser/session-model.md` §2.2（`browser.db` 表与迁移策略）、
 * §3.2（两段式墓碑删除）；DDL 唯一真源是 `src/core/store/schema.ts`。
 *
 * 实现纪律：
 * - 语义与 `src/core/store/memory-store.ts` 逐条对齐（排序、`INVALID_INPUT` / `NOT_FOUND`、
 *   JSON 列往返、`last_active_tab_url` 不被 `updateSession` 覆盖）；
 * - 控制面端口（pairings / grants / confirmations，DDL 见 `schema.ts` 与
 *   control-plane §3.1）：JSON 文本列原样存取（不解析重排），可空列存 NULL；
 *   主键 / UNIQUE / CHECK / FK 约束冲突统一收敛为 `INVALID_INPUT`；
 *   `revokePairing` / `revokeGrant` 幂等，`expireConfirmations` 用单条 UPDATE；
 * - 打开连接即执行 `PRAGMA_STATEMENTS`（含 `foreign_keys = ON`，是 tabs / bookmarks /
 *   history 级联删除的前提）；`downloads` 明确不加 FK，会话删除后仍保留；
 * - schema 迁移：`PRAGMA user_version` 记录版本，`MIGRATIONS` 逐版本在单事务内执行，
 *   每版本写一行 `schema_migrations` 并推进 `user_version`；重复 open / `ensureSchema()`
 *   幂等（user_version 与 schema_migrations 行数都不变）；
 * - 破坏性迁移前先备份到 `<dbDir>/backup/`：备份回调抛错或备份产物不存在则拒绝升级
 *   （`STAGE_UNAVAILABLE`），不留下半截 schema；
 * - 本模块禁止 `import 'electron'`，必须能在纯 Node 下测试（`node:sqlite` 是内置模块）。
 */
import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'

import { normalizeCapabilityId } from '@ginko/contracts'
import {
  BOOKMARK_MAX_NESTING,
  FAVICON_MAX_ORIGINS_PER_SESSION,
  MAX_BOOKMARK_TITLE_CHARS,
  GinkoError,
  MIGRATIONS,
  PRAGMA_STATEMENTS,
  SCHEMA_VERSION,
  flattenBookmarkNodes,
  newId,
  sessionFromRow,
  sessionToRow,
  SOFTWARE_PROXY_SETTING_KEY,
  assertProxyProfileNotInUse,
  normalizeProxyProfileFields,
  normalizeSoftwareProxy,
} from '@ginko/browser-core'
import type {
  SchemaMigration,
  Session,
  SessionRow,
  SessionTabState,
  SessionTabStateRecord,
  AppSettingRecord,
  BookmarkMoveTarget,
  BookmarkNode,
  BookmarkRecord,
  BookmarkRoot,
  BookmarkScope,
  BookmarkTarget,
  BrowserStore,
  ConfirmationRecord,
  ConfirmationStatus,
  DownloadRecord,
  DownloadState,
  GrantRecord,
  HistoryEntryRecord,
  HistorySearchQuery,
  NewBookmarkNode,
  PairingRecord,
  ProxyProfile,
  ProxyProfileCreateInput,
  ProxyProfilePatch,
  SavedCredentialFilter,
  SavedCredentialKey,
  SavedCredentialRecord,
  SavedCredentialScope,
  SavedCredentialUpdatePatch,
  SchemaMigrationRecord,
  SessionTombstone,
  SiteFaviconRecord,
  StoreDomain,
  WindowSessionRecord,
} from '@ginko/browser-core'

// ── 公开类型 ──────────────────────────────────────────────────────────────

/**
 * 破坏性迁移前的备份钩子：把 `dbPath` 备份到 `targetDir`。
 *
 * 契约：返回前必须在 `targetDir` 下产出一个非空备份文件（适配器会校验）；
 * 抛错或未产出产物都会被适配器收敛为 `GinkoError('STAGE_UNAVAILABLE')` 并拒绝升级。
 */
export type BackupFn = (dbPath: string, targetDir: string) => void

/** 仅测试注入点：覆盖迁移计划与破坏性判定（生产路径始终使用 `schema.ts` 真源）。 */
export type SqliteMigrationOverrides = {
  migrations: readonly SchemaMigration[]
  isDestructive: (from: number, to: number) => boolean
}

export type SqliteBrowserStoreOptions = {
  /** `browser.db` 文件路径（父目录不存在时自动创建）。 */
  dbPath: string
  /** 迁移 `applied_at` 与默认备份文件名时间戳；默认 `Date.now()`。 */
  now?: number
  /** 破坏性迁移前的备份钩子；缺省时复制 `browser.db` 到 `<dbDir>/backup/`。 */
  backupFn?: BackupFn
  /**
   * 仅测试注入：覆盖迁移计划与破坏性判定，用来真实走通「备份失败拒绝升级」分支。
   * 生产代码不得传入（默认恒为 `MIGRATIONS` / `SCHEMA_VERSION` 与 `isDestructiveMigration`）。
   */
  migrationOverrides?: SqliteMigrationOverrides
  /** 迁移诊断出口（`:memory:` 跳过备份等）；缺省静默。 */
  onMigration?: (info: { from: number; to: number; memorySkip?: boolean }) => void
  /** 慢查询出口（≥50ms）；只写 SQL 形状，不写绑定参数。 */
  onSlowQuery?: (info: { sql: string; durationMs: number }) => void
}

// ── 迁移破坏性判定（显式登记表；v1 为初始全量 schema，无破坏性边） ──────────

type MigrationEdge = { from: number; to: number }

/**
 * 已知破坏性迁移边（删列 / 改类型 / 拆表）。新增破坏性版本时必须在此登记，
 * 迁移前会自动备份 `browser.db` 到 `<dbDir>/backup/`；备份失败则拒绝升级。
 */
export const DESTRUCTIVE_MIGRATION_EDGES: readonly MigrationEdge[] = [
  // v1→v2 只是新增 bookmark_nodes 表与索引（纯加表）；不再触发整库复制。
  { from: 2, to: 3 },
  // v6→v7 重建 bookmark_nodes 增加 scope 与可空 session_id + 双部分唯一索引。
  { from: 6, to: 7 },
]

/** 从 `from` 升级到 `to` 是否属于破坏性变更（默认 false，只有显式登记才算）。 */
export function isDestructiveMigration(from: number, to: number): boolean {
  return DESTRUCTIVE_MIGRATION_EDGES.some((edge) => edge.from === from && edge.to === to)
}

// ── 常量 ──────────────────────────────────────────────────────────────────

/** SQLite 主结果码：`SQLITE_CONSTRAINT`（主键 / UNIQUE / CHECK / FK / NOT NULL 的公共高位）。 */
const SQLITE_CONSTRAINT = 19
const DEFAULT_HISTORY_LIMIT = 100
const MAX_HISTORY_LIMIT = 1_000

const DOWNLOAD_STATES: readonly DownloadState[] = ['progressing', 'completed', 'cancelled', 'interrupted']

// ── SQL 列清单（与 schema.ts 的 DDL 逐列对齐） ─────────────────────────────

const SESSION_COLUMNS =
  'id, name, color, account_hint, platform, bound_package_id, proxy_json, user_agent, ' +
  'partition_key, storage_path, health, health_checked_at, identity_epoch, identity_fingerprint, ' +
  'policy_json, last_active_tab_url, created_at, last_used_at, pinned, position'
const TOMBSTONE_COLUMNS = 'session_id, partition_key, storage_path, deleted_at, purged_at'
const TAB_STATE_COLUMNS = 'id, session_id, state, url, title, position, pinned, muted, closed_at'
const BOOKMARK_COLUMNS = 'id, session_id, folder, title, url, position, created_at'
const HISTORY_COLUMNS = 'id, session_id, url, title, visited_at'
const DOWNLOAD_COLUMNS =
  'id, session_id, url, save_path, mime_type, total_bytes, received_bytes, state, started_at, finished_at'
const PROXY_PROFILE_COLUMNS = 'id, name, protocol, host, port, bypass_list, has_credential, created_at, updated_at'
const WINDOW_COLUMNS = 'window_id, session_id, active_tab_id, geometry_json, content_json, updated_at'
const PAIRING_COLUMNS = 'client_id, display_name, harness_kind, token_sha256, created_at, last_seen_at, revoked_at'
const GRANT_COLUMNS =
  'id, client_id, scope_json, capabilities_json, constraints_json, presence, expires_at, source, created_at, revoked_at'
const CONFIRMATION_COLUMNS =
  'id, client_id, mode, capability, tier, target_json, params_hash, frozen_params_json, ' +
  'params_redacted_json, six_elements_json, status, resulting_grant_id, created_at, expires_at, ' +
  'consumed_at, resolved_at, origin_audit_id'

// ── 行读取与类型收窄（browser.db 是外部持久化事实，读库必须显式校验） ───────

/** `node:sqlite` 返回的行（`Record<string, SQLOutputValue>` 的窄化视图，避免 any）。 */
type SqlRow = Record<string, unknown>
/** 允许绑定到 SQLite 的标量参数（本适配器的 JSON 列一律先序列化成 string）。 */
type BindValue = null | number | bigint | string

function storageUnavailable(message: string, details?: Record<string, unknown>): GinkoError {
  return new GinkoError('STAGE_UNAVAILABLE', message, details)
}

function readColumn(row: SqlRow, column: string): unknown {
  const value = row[column]
  if (value === undefined) throw storageUnavailable(`browser.db 行缺少列：${column}`)
  return value
}

function readString(row: SqlRow, column: string): string {
  const value = readColumn(row, column)
  if (typeof value !== 'string') {
    throw storageUnavailable(`browser.db 列 ${column} 不是字符串：${String(value)}`)
  }
  return value
}

function readNullableString(row: SqlRow, column: string): string | null {
  const value = readColumn(row, column)
  if (value === null) return null
  if (typeof value !== 'string') {
    throw storageUnavailable(`browser.db 列 ${column} 不是字符串或 NULL：${String(value)}`)
  }
  return value
}

function readNumber(row: SqlRow, column: string): number {
  const value = readColumn(row, column)
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  throw storageUnavailable(`browser.db 列 ${column} 不是整数：${String(value)}`)
}

function readNullableNumber(row: SqlRow, column: string): number | null {
  const value = readColumn(row, column)
  if (value === null) return null
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  throw storageUnavailable(`browser.db 列 ${column} 不是整数或 NULL：${String(value)}`)
}

function readBooleanInt(row: SqlRow, column: string): boolean {
  const value = readNumber(row, column)
  if (value !== 0 && value !== 1) {
    throw storageUnavailable(`browser.db 列 ${column} 不是 0/1 布尔值：${String(value)}`)
  }
  return value === 1
}

function readTabState(value: unknown): SessionTabState {
  if (value === 'open' || value === 'recently_closed') return value
  throw storageUnavailable(`browser.db 中出现未知标签栈状态：${String(value)}`)
}

function readDownloadState(value: unknown): DownloadState {
  if (typeof value === 'string' && DOWNLOAD_STATES.includes(value as DownloadState)) {
    return value as DownloadState
  }
  throw storageUnavailable(`browser.db 中出现未知下载状态：${String(value)}`)
}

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

function readConfirmationMode(value: unknown): ConfirmationRecord['mode'] {
  if (value === 'tool_call' || value === 'gate_request') return value
  throw storageUnavailable(`browser.db 中出现未知 confirmations.mode：${String(value)}`)
}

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

function readConfirmationStatus(value: unknown): ConfirmationStatus {
  if (typeof value === 'string' && CONFIRMATION_STATUSES.includes(value as ConfirmationStatus)) {
    return value as ConfirmationStatus
  }
  throw storageUnavailable(`browser.db 中出现未知 confirmations.status：${String(value)}`)
}

function parseStoredJson(raw: string, field: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch (error) {
    throw new GinkoError('STAGE_UNAVAILABLE', `browser.db 字段 ${field} 不是合法 JSON`, {
      cause: error instanceof Error ? error.message : String(error),
    })
  }
}

function readJson(row: SqlRow, column: string, field: string): unknown {
  return parseStoredJson(readString(row, column), field)
}

/** 领域值 → JSON 列；`undefined` 与非 JSON 值一律拒绝（不静默丢字段）。 */
function toJsonValue(value: unknown, label: string): string {
  if (value === undefined) {
    throw new GinkoError('INVALID_INPUT', `${label} 不得为 undefined（用 null 表达空值）`)
  }
  try {
    const raw = JSON.stringify(value)
    if (raw === undefined) {
      throw new GinkoError('INVALID_INPUT', `${label} 必须可 JSON 序列化`)
    }
    return raw
  } catch (error) {
    if (error instanceof GinkoError) throw error
    throw new GinkoError('INVALID_INPUT', `${label} 必须可 JSON 序列化`, {
      cause: error instanceof Error ? error.message : String(error),
    })
  }
}

// ── 约束错误映射（主键 / UNIQUE / CHECK / FK / NOT NULL → INVALID_INPUT） ──

function isConstraintViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const errcode = (error as { errcode?: unknown }).errcode
  if (typeof errcode === 'number' && (errcode & 0xff) === SQLITE_CONSTRAINT) return true
  // 兜底：node:sqlite 的 message 形如 "UNIQUE constraint failed: sessions.id"
  return /constraint failed/i.test(error.message)
}

/** 约束冲突收敛为 `INVALID_INPUT`；其他异常原样抛出（不吞错、不误报）。 */
function rethrowWriteError(error: unknown, context: string): never {
  if (isConstraintViolation(error)) {
    throw new GinkoError('INVALID_INPUT', `${context}：${error instanceof Error ? error.message : String(error)}`)
  }
  throw error
}

// ── 行 → 领域记录映射 ─────────────────────────────────────────────────────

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

/** 会话插入参数；顺序严格等于 `SESSION_COLUMNS`。 */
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

/** 会话更新参数；除 `last_active_tab_url` 外的全部列，`WHERE` 用的 id 在末尾。 */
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

function requireBookmarkTitle(title: string): string {
  const trimmed = title.trim()
  if (trimmed === '') throw new GinkoError('INVALID_INPUT', '书签标题不能为空')
  if (trimmed.length > MAX_BOOKMARK_TITLE_CHARS) {
    throw new GinkoError('INVALID_INPUT', `书签标题不能超过 ${MAX_BOOKMARK_TITLE_CHARS} 字符`)
  }
  return trimmed
}

function bookmarkFromRow(row: SqlRow): BookmarkRecord {
  return {
    id: readString(row, 'id'),
    sessionId: readString(row, 'session_id'),
    folder: readString(row, 'folder'),
    title: readString(row, 'title'),
    url: readString(row, 'url'),
    position: readNumber(row, 'position'),
    createdAt: readNumber(row, 'created_at'),
  }
}

function normalizeBookmarkTarget(target: string | BookmarkTarget): BookmarkTarget {
  return typeof target === 'string' ? { scope: 'session', sessionId: target } : target
}

function resolveBookmarkScopeAndSession(
  scope: BookmarkScope | undefined,
  sessionId: string | null,
): { scope: BookmarkScope; sessionId: string | null } {
  const resolvedScope: BookmarkScope = scope ?? (sessionId === null ? 'global' : 'session')
  if (resolvedScope === 'global') {
    if (sessionId !== null) {
      throw new GinkoError('INVALID_INPUT', '全局书签不能指定 sessionId')
    }
    return { scope: 'global', sessionId: null }
  }
  if (sessionId === null || sessionId.trim() === '') {
    throw new GinkoError('INVALID_INPUT', '身份书签必须指定 sessionId')
  }
  return { scope: 'session', sessionId }
}

function bookmarkNodeFromRow(row: SqlRow): BookmarkNode {
  const rawUrl = readColumn(row, 'url')
  const rawSessionId = readColumn(row, 'session_id')
  return {
    id: readString(row, 'id'),
    scope: readString(row, 'scope') === 'global' ? 'global' : 'session',
    sessionId: rawSessionId === null || rawSessionId === undefined ? null : String(rawSessionId),
    parentId: readString(row, 'parent_id'),
    root: readString(row, 'root') === 'other' ? 'other' : 'toolbar',
    kind: readString(row, 'kind') === 'folder' ? 'folder' : 'url',
    title: readString(row, 'title'),
    url: rawUrl === null || rawUrl === undefined ? null : String(rawUrl),
    position: readNumber(row, 'position'),
    createdAt: readNumber(row, 'created_at'),
    updatedAt: readNumber(row, 'updated_at'),
  }
}

function siteFaviconFromRow(row: SqlRow): SiteFaviconRecord {
  return {
    sessionId: readString(row, 'session_id'),
    origin: readString(row, 'origin'),
    dataUrl: readString(row, 'data_url'),
    updatedAt: readNumber(row, 'updated_at'),
  }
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

function schemaMigrationFromRow(row: SqlRow): SchemaMigrationRecord {
  return {
    version: readNumber(row, 'version'),
    appliedAt: readNumber(row, 'applied_at'),
  }
}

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

/** 配对插入参数；顺序严格等于 `PAIRING_COLUMNS`。 */
function pairingInsertParams(record: PairingRecord): BindValue[] {
  return [
    record.clientId,
    record.displayName,
    record.harnessKind,
    record.tokenSha256,
    record.createdAt,
    record.lastSeenAt,
    record.revokedAt,
  ]
}

/** 授权插入参数；顺序严格等于 `GRANT_COLUMNS`。 */
function grantInsertParams(record: GrantRecord): BindValue[] {
  return [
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
  ]
}

/** 确认卡除主键 `id` 外的全部列值；顺序严格等于 `CONFIRMATION_COLUMNS` 去掉 id。 */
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

// ── SQL 语句 ──────────────────────────────────────────────────────────────

const SQL_INSERT_SESSION = `INSERT INTO sessions (${SESSION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_UPDATE_SESSION = `UPDATE sessions SET name = ?, color = ?, account_hint = ?, platform = ?, bound_package_id = ?, proxy_json = ?, user_agent = ?, partition_key = ?, storage_path = ?, health = ?, health_checked_at = ?, identity_epoch = ?, identity_fingerprint = ?, policy_json = ?, created_at = ?, last_used_at = ?, pinned = ?, position = ? WHERE id = ?`
const SQL_SELECT_SESSION = `SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`
const SQL_SELECT_SESSIONS = `SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY created_at ASC, id ASC`
const SQL_TOUCH_SESSION = 'UPDATE sessions SET last_used_at = ? WHERE id = ?'
const SQL_SET_LAST_ACTIVE = 'UPDATE sessions SET last_active_tab_url = ? WHERE id = ?'
const SQL_GET_LAST_ACTIVE = 'SELECT last_active_tab_url FROM sessions WHERE id = ?'
const SQL_DELETE_SESSION = 'DELETE FROM sessions WHERE id = ?'
const SQL_INSERT_SCHEMA_MIGRATION = 'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)'
const SQL_SELECT_SCHEMA_MIGRATIONS = 'SELECT version, applied_at FROM schema_migrations ORDER BY version ASC'

const SQL_INSERT_TOMBSTONE = `INSERT INTO session_tombstones (${TOMBSTONE_COLUMNS}) VALUES (?, ?, ?, ?, ?)`
const SQL_SELECT_TOMBSTONE = `SELECT ${TOMBSTONE_COLUMNS} FROM session_tombstones WHERE session_id = ?`
const SQL_SELECT_TOMBSTONES = `SELECT ${TOMBSTONE_COLUMNS} FROM session_tombstones ORDER BY deleted_at ASC, session_id ASC`
const SQL_SELECT_PENDING_TOMBSTONES = `SELECT ${TOMBSTONE_COLUMNS} FROM session_tombstones WHERE purged_at IS NULL ORDER BY deleted_at ASC, session_id ASC`
const SQL_MARK_TOMBSTONE_PURGED = 'UPDATE session_tombstones SET purged_at = ? WHERE session_id = ?'

const SQL_DELETE_TABS_STATE_BY_SESSION = 'DELETE FROM session_tabs_state WHERE session_id = ?'
const SQL_INSERT_TAB_STATE = `INSERT INTO session_tabs_state (${TAB_STATE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_UPSERT_TAB_STATE = `INSERT INTO session_tabs_state (${TAB_STATE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, state = excluded.state, url = excluded.url, title = excluded.title, position = excluded.position, pinned = excluded.pinned, muted = excluded.muted, closed_at = excluded.closed_at`
const SQL_SELECT_TABS_STATE = `SELECT ${TAB_STATE_COLUMNS} FROM session_tabs_state WHERE session_id = ?`

const SQL_INSERT_BOOKMARK = `INSERT INTO bookmarks (${BOOKMARK_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`
const SQL_SELECT_BOOKMARK = `SELECT ${BOOKMARK_COLUMNS} FROM bookmarks WHERE id = ?`
const SQL_DELETE_BOOKMARK = 'DELETE FROM bookmarks WHERE id = ?'
const SQL_SELECT_BOOKMARKS = `SELECT ${BOOKMARK_COLUMNS} FROM bookmarks WHERE session_id = ? ORDER BY folder ASC, position ASC, created_at ASC, id ASC`
const SQL_IS_URL_BOOKMARKED = `SELECT 1 AS found FROM bookmarks WHERE session_id = ? AND url = ? UNION ALL SELECT 1 AS found FROM bookmark_nodes WHERE ((scope = 'session' AND session_id = ?) OR scope = 'global') AND kind = 'url' AND url = ? LIMIT 1`
const SQL_SELECT_BOOKMARK_URLS =
  'SELECT url FROM bookmarks WHERE session_id = ? ORDER BY folder ASC, position ASC, created_at ASC, id ASC'
const SQL_CLEAR_BOOKMARKS = 'DELETE FROM bookmarks WHERE session_id = ?'

const BOOKMARK_NODE_COLUMNS =
  'id, scope, session_id, parent_id, root, kind, title, url, position, created_at, updated_at'
const SQL_INSERT_BOOKMARK_NODE = `INSERT INTO bookmark_nodes (${BOOKMARK_NODE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_SELECT_BOOKMARK_NODE = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE id = ?`
const SQL_SELECT_BOOKMARK_NODES_SESSION = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE scope = 'session' AND session_id = ? ORDER BY root ASC, parent_id ASC, position ASC, created_at ASC, id ASC`
const SQL_SELECT_BOOKMARK_NODES_GLOBAL = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE scope = 'global' ORDER BY root ASC, parent_id ASC, position ASC, created_at ASC, id ASC`
const SQL_SELECT_BOOKMARK_SIBLINGS_SESSION = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE scope = 'session' AND session_id = ? AND root = ? AND parent_id = ? ORDER BY position ASC, created_at ASC, id ASC`
const SQL_SELECT_BOOKMARK_SIBLINGS_GLOBAL = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE scope = 'global' AND root = ? AND parent_id = ? ORDER BY position ASC, created_at ASC, id ASC`
const SQL_SELECT_BOOKMARK_CHILDREN = `SELECT ${BOOKMARK_NODE_COLUMNS} FROM bookmark_nodes WHERE parent_id = ?`
const SQL_MAX_BOOKMARK_POSITION_SESSION = `SELECT COALESCE(MAX(position), -1) AS max_position FROM bookmark_nodes WHERE scope = 'session' AND session_id = ? AND root = ? AND parent_id = ?`
const SQL_MAX_BOOKMARK_POSITION_GLOBAL = `SELECT COALESCE(MAX(position), -1) AS max_position FROM bookmark_nodes WHERE scope = 'global' AND root = ? AND parent_id = ?`
const SQL_UPDATE_BOOKMARK_NODE = 'UPDATE bookmark_nodes SET title = ?, url = ?, updated_at = ? WHERE id = ?'
const SQL_UPDATE_BOOKMARK_NODE_MOVE =
  'UPDATE bookmark_nodes SET scope = ?, session_id = ?, parent_id = ?, root = ?, position = ?, updated_at = ? WHERE id = ?'
const SQL_UPDATE_BOOKMARK_NODE_POSITION = 'UPDATE bookmark_nodes SET position = ? WHERE id = ?'
/** 跨根或跨作用域移动文件夹时，子孙节点必须同步改写 scope / session_id / root。 */
const SQL_UPDATE_BOOKMARK_SUBTREE_SCOPE = `
WITH RECURSIVE subtree(id) AS (
  SELECT id FROM bookmark_nodes WHERE parent_id = ?
  UNION ALL
  SELECT child.id FROM bookmark_nodes child JOIN subtree ON child.parent_id = subtree.id
)
UPDATE bookmark_nodes SET scope = ?, session_id = ?, root = ?, updated_at = ? WHERE id IN (SELECT id FROM subtree)`
const SQL_DELETE_BOOKMARK_NODE = 'DELETE FROM bookmark_nodes WHERE id = ?'
const SQL_DELETE_BOOKMARK_NODES_BY_SESSION = "DELETE FROM bookmark_nodes WHERE scope = 'session' AND session_id = ?"
const SQL_DELETE_BOOKMARK_NODES_GLOBAL = "DELETE FROM bookmark_nodes WHERE scope = 'global'"
const SQL_SHIFT_BOOKMARK_POSITIONS_SESSION =
  "UPDATE bookmark_nodes SET position = position + 1000000 WHERE scope = 'session' AND session_id = ? AND root = ? AND parent_id = ?"
const SQL_SHIFT_BOOKMARK_POSITIONS_GLOBAL =
  "UPDATE bookmark_nodes SET position = position + 1000000 WHERE scope = 'global' AND root = ? AND parent_id = ?"

const SITE_FAVICON_COLUMNS = 'session_id, origin, data_url, updated_at'
const SQL_SELECT_SITE_FAVICON = `SELECT ${SITE_FAVICON_COLUMNS} FROM site_favicons WHERE session_id = ? AND origin = ?`
const SQL_SELECT_SITE_FAVICONS_BY_SESSION = `SELECT ${SITE_FAVICON_COLUMNS} FROM site_favicons WHERE session_id = ?`
const SQL_UPSERT_SITE_FAVICON = `INSERT INTO site_favicons (${SITE_FAVICON_COLUMNS}) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, origin) DO UPDATE SET data_url = excluded.data_url, updated_at = excluded.updated_at`
const SQL_COUNT_SITE_FAVICONS = 'SELECT COUNT(*) AS n FROM site_favicons WHERE session_id = ?'
const SQL_EVICT_SITE_FAVICONS =
  'DELETE FROM site_favicons WHERE session_id = ? AND origin IN (SELECT origin FROM site_favicons WHERE session_id = ? ORDER BY updated_at ASC, origin ASC LIMIT ?)'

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

const SQL_INSERT_HISTORY = `INSERT INTO history_entries (${HISTORY_COLUMNS}) VALUES (NULL, ?, ?, ?, ?)`
const SQL_SELECT_HISTORY = `SELECT ${HISTORY_COLUMNS} FROM history_entries WHERE session_id = ?`
const SQL_INSERT_HISTORY_IF_ABSENT = `INSERT OR IGNORE INTO history_entries (${HISTORY_COLUMNS}) VALUES (NULL, ?, ?, ?, ?)`
const SQL_UPDATE_HISTORY_ENTRY =
  'UPDATE history_entries SET title = COALESCE(?, title), visited_at = COALESCE(?, visited_at) WHERE id = ?'
const SQL_CLEAR_DOWNLOADS = `DELETE FROM downloads WHERE session_id = ? AND state != 'progressing'`
const SQL_INTERRUPT_STALE_DOWNLOADS = `UPDATE downloads SET state = 'interrupted', finished_at = ? WHERE state = 'progressing'`
const SQL_DELETE_HISTORY_ENTRY = 'DELETE FROM history_entries WHERE id = ? AND session_id = ?'
const SQL_CLEAR_HISTORY = 'DELETE FROM history_entries WHERE session_id = ?'
const SQL_CLEAR_HISTORY_FROM = 'DELETE FROM history_entries WHERE session_id = ? AND visited_at >= ?'

const SQL_UPSERT_DOWNLOAD = `INSERT INTO downloads (${DOWNLOAD_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, url = excluded.url, save_path = excluded.save_path, mime_type = excluded.mime_type, total_bytes = excluded.total_bytes, received_bytes = excluded.received_bytes, state = excluded.state, started_at = excluded.started_at, finished_at = excluded.finished_at`
const SQL_SELECT_DOWNLOAD = `SELECT ${DOWNLOAD_COLUMNS} FROM downloads WHERE id = ?`
const SQL_SELECT_DOWNLOADS = `SELECT ${DOWNLOAD_COLUMNS} FROM downloads WHERE session_id = ? ORDER BY started_at DESC, id ASC`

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

const SQL_UPSERT_WINDOW = `INSERT INTO window_sessions (${WINDOW_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(window_id) DO UPDATE SET session_id = excluded.session_id, active_tab_id = excluded.active_tab_id, geometry_json = excluded.geometry_json, content_json = excluded.content_json, updated_at = excluded.updated_at`
const SQL_SELECT_WINDOWS = `SELECT ${WINDOW_COLUMNS} FROM window_sessions ORDER BY updated_at DESC, window_id ASC`
const SQL_DELETE_WINDOW = 'DELETE FROM window_sessions WHERE window_id = ?'
const SQL_DELETE_WINDOWS_BY_SESSION = 'DELETE FROM window_sessions WHERE session_id = ?'

const SQL_SELECT_MAINTENANCE = 'SELECT value_json FROM maintenance_state WHERE key = ?'
const SQL_UPSERT_MAINTENANCE =
  'INSERT INTO maintenance_state (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'

// 控制面：配对（control-plane §3.1；token_sha256 唯一索引）
const SQL_INSERT_PAIRING = `INSERT INTO pairings (${PAIRING_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`
const SQL_SELECT_PAIRING = `SELECT ${PAIRING_COLUMNS} FROM pairings WHERE client_id = ?`
const SQL_SELECT_PAIRING_BY_TOKEN = `SELECT ${PAIRING_COLUMNS} FROM pairings WHERE token_sha256 = ?`
const SQL_SELECT_PAIRINGS = `SELECT ${PAIRING_COLUMNS} FROM pairings ORDER BY created_at ASC, client_id ASC`
const SQL_MARK_PAIRING_SEEN = 'UPDATE pairings SET last_seen_at = ? WHERE client_id = ?'
// `AND revoked_at IS NULL` 保证幂等：已撤销行不被二次覆盖（changes=0 时再区分不存在）
const SQL_REVOKE_PAIRING = 'UPDATE pairings SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL'
const SQL_DELETE_GRANTS_BY_CLIENT = 'DELETE FROM grants WHERE client_id = ?'
const SQL_DELETE_PAIRING = 'DELETE FROM pairings WHERE client_id = ?'

// 控制面：授权
const SQL_INSERT_GRANT = `INSERT INTO grants (${GRANT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_SELECT_GRANT = `SELECT ${GRANT_COLUMNS} FROM grants WHERE id = ?`
const SQL_SELECT_GRANTS = `SELECT ${GRANT_COLUMNS} FROM grants ORDER BY created_at ASC, id ASC`
const SQL_SELECT_GRANTS_BY_CLIENT = `SELECT ${GRANT_COLUMNS} FROM grants WHERE client_id = ? ORDER BY created_at ASC, id ASC`
const SQL_REVOKE_GRANT = 'UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'

// 控制面：收件箱确认卡 / 闸门卡
const SQL_INSERT_CONFIRMATION = `INSERT INTO confirmations (${CONFIRMATION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SQL_SELECT_CONFIRMATION = `SELECT ${CONFIRMATION_COLUMNS} FROM confirmations WHERE id = ?`
const SQL_SELECT_PENDING_CONFIRMATIONS = `SELECT ${CONFIRMATION_COLUMNS} FROM confirmations WHERE status IN ('pending', 'approved_once') ORDER BY created_at ASC, id ASC`
const SQL_SELECT_PENDING_CONFIRMATIONS_BY_CLIENT = `SELECT ${CONFIRMATION_COLUMNS} FROM confirmations WHERE status IN ('pending', 'approved_once') AND client_id = ? ORDER BY created_at ASC, id ASC`
// SET 顺序严格等于 `CONFIRMATION_COLUMNS` 去掉 id，末尾 WHERE 绑定 id
const SQL_UPDATE_CONFIRMATION = `UPDATE confirmations SET client_id = ?, mode = ?, capability = ?, tier = ?, target_json = ?, params_hash = ?, frozen_params_json = ?, params_redacted_json = ?, six_elements_json = ?, status = ?, resulting_grant_id = ?, created_at = ?, expires_at = ?, consumed_at = ?, resolved_at = ?, origin_audit_id = ? WHERE id = ?`
const SQL_UPDATE_CONFIRMATION_CAS = `UPDATE confirmations SET client_id = ?, mode = ?, capability = ?, tier = ?, target_json = ?, params_hash = ?, frozen_params_json = ?, params_redacted_json = ?, six_elements_json = ?, status = ?, resulting_grant_id = ?, created_at = ?, expires_at = ?, consumed_at = ?, resolved_at = ?, origin_audit_id = ? WHERE id = ? AND status = ?`
const SQL_EXPIRE_CONSUMING_CONFIRMATIONS = `UPDATE confirmations SET status = 'expired', resolved_at = ? WHERE status = 'consuming'`
const SQL_EXPIRE_CONFIRMATIONS = `UPDATE confirmations SET status = 'expired', resolved_at = ? WHERE status IN ('pending', 'approved_once')`

// ── 默认备份实现 ──────────────────────────────────────────────────────────

/** 默认备份：复制 `browser.db` 主文件到 `<dbDir>/backup/browser-v<from>-to-v<to>-<now>.db`。 */
function defaultDatabaseBackup(dbPath: string, targetDir: string, from: number, to: number, now: number): void {
  copyFileSync(dbPath, join(targetDir, `browser-v${from}-to-v${to}-${now}.db`))
}

// ── 适配器 ────────────────────────────────────────────────────────────────

/**
 * SQLite 版 `BrowserStore`。
 *
 * 构造即打开数据库、执行连接级 PRAGMA 并跑完 `ensureSchema()`；任何一步失败都会
 * 关闭刚建立的连接后抛出（不泄漏句柄）。同一进程只应持有一个实例（单 main 写句柄）。
 */
export class SqliteBrowserStore implements BrowserStore {
  readonly kind = 'sqlite' as const

  private readonly db: DatabaseSync
  private readonly dbPath: string
  private readonly now: number
  private readonly backupFn: BackupFn | undefined
  private readonly migrations: readonly SchemaMigration[]
  private readonly targetVersion: number
  private readonly destructiveCheck: (from: number, to: number) => boolean
  private readonly onMigration?: SqliteBrowserStoreOptions['onMigration']
  private readonly onSlowQuery?: SqliteBrowserStoreOptions['onSlowQuery']
  private transactionDepth = 0
  private closed = false
  private currentSchemaVersion = 0
  private readonly statementCache = new Map<string, StatementSync>()
  private readonly settingsCache = new Map<string, string | null>()
  private readonly faviconsBySession = new Map<string, Map<string, SiteFaviconRecord>>()
  private readonly domainVersions: Record<StoreDomain, number> = {
    settings: 0,
    sessions: 0,
    downloads: 0,
    bookmarks: 0,
  }

  domainVersion(domain: StoreDomain): number {
    return this.domainVersions[domain]
  }

  private bumpDomain(domain: StoreDomain): void {
    this.domainVersions[domain] += 1
  }

  constructor(options: SqliteBrowserStoreOptions) {
    const { dbPath, now = Date.now(), backupFn, migrationOverrides } = options
    this.dbPath = dbPath
    this.now = now
    this.backupFn = backupFn
    this.migrations = migrationOverrides ? migrationOverrides.migrations : MIGRATIONS
    this.targetVersion = resolveTargetVersion(this.migrations, migrationOverrides !== undefined)
    this.destructiveCheck = migrationOverrides ? migrationOverrides.isDestructive : isDestructiveMigration
    this.onMigration = options.onMigration
    this.onSlowQuery = options.onSlowQuery

    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    // enableForeignKeyConstraints 默认即为 true，这里显式声明：级联语义依赖它。
    this.db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true })
    try {
      for (const statement of PRAGMA_STATEMENTS) this.db.exec(statement)
      this.ensureSchema()
    } catch (error) {
      // 构造失败不得留下打开的句柄（尤其是 WAL 文件锁）；关闭失败也要保留原始异常
      this.closed = true
      try {
        this.db.close()
      } catch {
        // 忽略：原始构造异常更有诊断价值
      }
      throw error
    }
  }

  /** 当前实际 schema 版本（`PRAGMA user_version`，构造时由 `ensureSchema()` 落定）。 */
  get schemaVersion(): number {
    return this.currentSchemaVersion
  }

  // ── schema 迁移 ────────────────────────────────────────────────────────

  /**
   * 幂等建库 / 升库：只执行 `user_version` 之后的 `MIGRATIONS`，每个版本单事务
   * （迁移语句 + `schema_migrations` 一行 + `PRAGMA user_version` 一起提交）。
   * 重复调用（或重复 open 同一文件）不重复写行、不改版本。
   */
  ensureSchema(): void {
    this.assertOpen()
    const current = this.readUserVersion()
    if (current > this.targetVersion) {
      throw storageUnavailable(
        `browser.db schema 版本 ${current} 高于当前程序支持的 ${this.targetVersion}，拒绝降级运行`,
        { current, supported: this.targetVersion },
      )
    }
    this.currentSchemaVersion = current
    const pending = [...this.migrations]
      .sort((left, right) => left.version - right.version)
      .filter((migration) => migration.version > current)
    for (const migration of pending) {
      assertSafeVersion(migration.version)
      if (this.destructiveCheck(this.currentSchemaVersion, migration.version)) {
        this.backupBeforeDestructiveMigration(this.currentSchemaVersion, migration.version)
      }
      try {
        this.transaction(() => {
          for (const statement of migration.statements) this.db.exec(statement)
          migration.run?.(this.db)
          this.write(SQL_INSERT_SCHEMA_MIGRATION, [migration.version, this.now], '写入 schema_migrations 失败')
          // PRAGMA 不支持参数绑定；版本号已在上面校验为安全非负整数，不存在注入面。
          this.db.exec(`PRAGMA user_version = ${migration.version}`)
        })
      } catch (error) {
        // 迁移是「结构升级」这一阶段级动作，失败一律收敛为 STAGE_UNAVAILABLE（事务已回滚）
        if (error instanceof GinkoError && error.code === 'STAGE_UNAVAILABLE') throw error
        throw storageUnavailable(`browser.db schema 迁移 v${migration.version} 失败，事务已回滚`, {
          version: migration.version,
          cause: error instanceof Error ? error.message : String(error),
        })
      }
      this.currentSchemaVersion = migration.version
      this.onMigration?.({ from: current, to: migration.version })
    }
    this.reconcileAddedColumns()
    this.reconcileLegacyCapabilityIds()
    this.statementCache.clear()
  }

  /**
   * 历史能力名下划线迁移：旧版 `browser.db` 的 `grants.capabilities_json` 与 `confirmations.capability`
   * 可能存有点分能力名（如 `tab.open`）。先只读探测，命中时再在单事务内幂等归一化为 `_`（保留 `plugin:*:read` / `endpoint:*` 与档位名）。
   */
  private reconcileLegacyCapabilityIds(): void {
    const grantRows = this.allRows("SELECT id, capabilities_json FROM grants WHERE capabilities_json LIKE '%.%'")
    const grantUpdates: Array<{ id: string; json: string }> = []
    for (const row of grantRows) {
      const id = readString(row, 'id')
      const rawJson = readString(row, 'capabilities_json')
      try {
        const parsed = JSON.parse(rawJson) as unknown
        if (!Array.isArray(parsed)) continue
        const normalized = [
          ...new Set(parsed.map((item) => (typeof item === 'string' ? normalizeCapabilityId(item) : item))),
        ]
        const nextJson = JSON.stringify(normalized)
        if (nextJson !== rawJson) grantUpdates.push({ id, json: nextJson })
      } catch {
        // 损坏 JSON 留给读取端口按 STAGE_UNAVAILABLE 诊断报告，不在启动对账阶段静默掩盖
      }
    }
    const confRows = this.allRows("SELECT id, capability FROM confirmations WHERE capability LIKE '%.%'")
    const confUpdates: Array<{ id: string; capability: string }> = []
    for (const row of confRows) {
      const id = readString(row, 'id')
      const rawCap = readString(row, 'capability')
      const nextCap = normalizeCapabilityId(rawCap)
      if (nextCap !== rawCap) confUpdates.push({ id, capability: nextCap })
    }
    if (grantUpdates.length === 0 && confUpdates.length === 0) return
    this.transaction(() => {
      for (const item of grantUpdates) {
        this.write('UPDATE grants SET capabilities_json = ? WHERE id = ?', [item.json, item.id], '迁移授权能力名失败')
      }
      for (const item of confUpdates) {
        this.write(
          'UPDATE confirmations SET capability = ? WHERE id = ?',
          [item.capability, item.id],
          '迁移确认卡能力名失败',
        )
      }
    })
  }

  /**
   * 加列对账（session-model §2.2「加列前查 PRAGMA table_info」的落地）：
   * 早期构建的库可能 user_version 已是当前版本、但缺少后来并入 v1 DDL 的列
   * （`session_tabs_state.pinned/muted`）。versions 机制到不了这种库，必须在每次 open 后对账，
   * 否则 listSessionTabsState 会直接抛 `no such column`，标签栈恢复整条链路不可用。
   *
   * 性能优化（0019）：先只读检查缺失列，全部列就位时不开启无意义的 WAL 写事务。
   */
  private reconcileAddedColumns(): void {
    const columns = [
      { table: 'session_tabs_state', column: 'pinned', definition: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'session_tabs_state', column: 'muted', definition: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'sessions', column: 'pinned', definition: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'sessions', column: 'position', definition: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'window_sessions', column: 'content_json', definition: 'TEXT' },
    ] as const
    const tableColumns = new Map<string, Set<string>>()
    const missing: Array<(typeof columns)[number]> = []
    for (const entry of columns) {
      let existing = tableColumns.get(entry.table)
      if (existing === undefined) {
        existing = new Set(this.allRows(`PRAGMA table_info(${entry.table})`).map((row) => readString(row, 'name')))
        tableColumns.set(entry.table, existing)
      }
      if (!existing.has(entry.column)) missing.push(entry)
    }
    if (missing.length === 0) return
    this.transaction(() => {
      for (const entry of missing) {
        // 表名 / 列名来自上方常量白名单，不含外部输入。
        this.db.exec(`ALTER TABLE ${entry.table} ADD COLUMN ${entry.column} ${entry.definition}`)
      }
    })
  }

  private readUserVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get()
    if (row === undefined) throw storageUnavailable('browser.db 无法读取 PRAGMA user_version')
    const raw = readColumn(row, 'user_version')
    const version = typeof raw === 'bigint' ? Number(raw) : raw
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
      throw storageUnavailable(`browser.db 的 user_version 非法：${String(raw)}`)
    }
    return version
  }

  /**
   * 破坏性迁移前备份：先 `wal_checkpoint(TRUNCATE)` 保证主库文件包含 WAL 中已提交内容，
   * 再调用备份钩子；钩子抛错或 `backup/` 下没有新增非空文件都视为备份失败，拒绝升级。
   */
  private backupBeforeDestructiveMigration(from: number, to: number): void {
    if (this.dbPath === ':memory:') {
      // 内存库没有备份载体：显式豁免并继续升级（规格 0006 §3.1）。
      this.onMigration?.({ from, to, memorySkip: true })
      return
    }
    const targetDir = join(dirname(this.dbPath), 'backup')
    mkdirSync(targetDir, { recursive: true })
    const before = new Set(readdirSync(targetDir))
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      if (this.backupFn) this.backupFn(this.dbPath, targetDir)
      else defaultDatabaseBackup(this.dbPath, targetDir, from, to, this.now)
    } catch (error) {
      throw storageUnavailable(`破坏性迁移 v${from} -> v${to} 前备份失败，拒绝升级`, {
        from,
        to,
        cause: error instanceof Error ? error.message : String(error),
      })
    }
    const produced = readdirSync(targetDir).filter((name) => {
      if (before.has(name)) return false
      try {
        const stats = statSync(join(targetDir, name))
        return stats.isFile() && stats.size > 0
      } catch {
        return false
      }
    })
    if (produced.length === 0) {
      throw storageUnavailable(`破坏性迁移 v${from} -> v${to} 的备份产物不存在，拒绝升级`, {
        from,
        to,
        backupDir: targetDir,
      })
    }
  }

  // ── 事务 ────────────────────────────────────────────────────────────────

  /**
   * 事务包装：顶层 `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`；
   * 嵌套调用退化为 SAVEPOINT，内层抛错只回滚内层（外层仍可提交）。
   */
  transaction<T>(fn: () => T): T {
    this.assertOpen()
    if (this.transactionDepth > 0) {
      const savepoint = `sp_${this.transactionDepth}`
      this.db.exec(`SAVEPOINT ${savepoint}`)
      this.transactionDepth += 1
      try {
        const result = fn()
        this.db.exec(`RELEASE ${savepoint}`)
        return result
      } catch (error) {
        this.db.exec(`ROLLBACK TO ${savepoint}`)
        this.db.exec(`RELEASE ${savepoint}`)
        this.invalidateReadCaches()
        throw error
      } finally {
        this.transactionDepth -= 1
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.transactionDepth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 连接已失效时 ROLLBACK 也会失败；保留原始异常，避免掩盖真实原因
      }
      this.invalidateReadCaches()
      throw error
    } finally {
      this.transactionDepth = 0
    }
  }

  // ── 会话 ────────────────────────────────────────────────────────────────

  insertSession(session: Session): void {
    if (this.getTombstone(session.id) !== null) {
      throw new GinkoError('INVALID_INPUT', `会话 ID 已在墓碑中永久退役，禁止复用：${session.id}`)
    }
    const row = sessionToRow(session, null)
    this.write(SQL_INSERT_SESSION, sessionInsertParams(row), `插入会话失败（id=${session.id}）`)
    this.bumpDomain('sessions')
  }

  updateSession(session: Session): void {
    const row = sessionToRow(session, null)
    const changes = this.writeChanges(SQL_UPDATE_SESSION, sessionUpdateParams(row), `更新会话失败（id=${session.id}）`)
    if (changes === 0) throw new GinkoError('NOT_FOUND', `会话不存在：${session.id}`)
    this.bumpDomain('sessions')
  }

  getSession(sessionId: string): Session | null {
    const row = this.getRow(SQL_SELECT_SESSION, [sessionId])
    return row === undefined ? null : sessionFromRow(sessionRowFromSql(row))
  }

  /** 顺序：`created_at` 升序 → `id` 升序（与内存实现一致）。 */
  listSessions(): Session[] {
    return this.allRows(SQL_SELECT_SESSIONS).map((row) => sessionFromRow(sessionRowFromSql(row)))
  }

  touchSession(sessionId: string, lastUsedAt: number): void {
    const changes = this.writeChanges(
      SQL_TOUCH_SESSION,
      [lastUsedAt, sessionId],
      `更新会话 last_used_at 失败（id=${sessionId}）`,
    )
    if (changes === 0) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    this.bumpDomain('sessions')
  }

  setSessionLastActiveTabUrl(sessionId: string, url: string | null): void {
    const changes = this.writeChanges(
      SQL_SET_LAST_ACTIVE,
      [url, sessionId],
      `更新会话 last_active_tab_url 失败（id=${sessionId}）`,
    )
    if (changes === 0) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    this.bumpDomain('sessions')
  }

  getSessionLastActiveTabUrl(sessionId: string): string | null {
    const row = this.getRow(SQL_GET_LAST_ACTIVE, [sessionId])
    if (row === undefined) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    return readNullableString(row, 'last_active_tab_url')
  }

  /**
   * 两段式墓碑删除第一段（session-model §3.2）：单事务内
   * 删 `window_sessions` → 删 `sessions` 行（CASCADE 清理 tabs / bookmarks / history，
   * downloads 保留）→ 写墓碑。墓碑写失败则整个事务回滚，会话行不会丢失。
   */
  deleteSessionWithTombstone(sessionId: string, tombstone: SessionTombstone): void {
    this.transaction(() => {
      if (tombstone.sessionId !== sessionId) {
        throw new GinkoError('INVALID_INPUT', '墓碑 sessionId 与待删会话不一致')
      }
      this.writeChanges(
        SQL_DELETE_WINDOWS_BY_SESSION,
        [sessionId],
        `清理会话窗口恢复映射失败（sessionId=${sessionId}）`,
      )
      const deletedSessions = this.writeChanges(SQL_DELETE_SESSION, [sessionId], `删除会话失败（id=${sessionId}）`)
      if (deletedSessions === 0) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
      this.write(
        SQL_INSERT_TOMBSTONE,
        [tombstone.sessionId, tombstone.partitionKey, tombstone.storagePath, tombstone.deletedAt, tombstone.purgedAt],
        `写入墓碑失败（sessionId=${sessionId}）`,
      )
      this.faviconsBySession.delete(sessionId)
      this.bumpDomain('sessions')
      this.bumpDomain('bookmarks')
    })
  }

  // ── 墓碑 ────────────────────────────────────────────────────────────────

  insertTombstone(tombstone: SessionTombstone): void {
    this.write(
      SQL_INSERT_TOMBSTONE,
      [tombstone.sessionId, tombstone.partitionKey, tombstone.storagePath, tombstone.deletedAt, tombstone.purgedAt],
      `写入墓碑失败（sessionId=${tombstone.sessionId}）`,
    )
  }

  getTombstone(sessionId: string): SessionTombstone | null {
    const row = this.getRow(SQL_SELECT_TOMBSTONE, [sessionId])
    return row === undefined ? null : tombstoneFromRow(row)
  }

  /** 全部未物理抹除的墓碑，按 `deleted_at` 升序（启动清理顺序）。 */
  listPendingTombstones(): SessionTombstone[] {
    return this.allRows(SQL_SELECT_PENDING_TOMBSTONES).map(tombstoneFromRow)
  }

  listTombstones(): SessionTombstone[] {
    return this.allRows(SQL_SELECT_TOMBSTONES).map(tombstoneFromRow)
  }

  markTombstonePurged(sessionId: string, purgedAt: number): void {
    const changes = this.writeChanges(
      SQL_MARK_TOMBSTONE_PURGED,
      [purgedAt, sessionId],
      `标记墓碑已抹除失败（sessionId=${sessionId}）`,
    )
    if (changes === 0) throw new GinkoError('NOT_FOUND', `墓碑不存在：${sessionId}`)
  }

  // ── 标签栈 ──────────────────────────────────────────────────────────────

  /** 原子替换某会话的整份标签栈快照（delete all + insert，单事务）。 */
  replaceSessionTabsState(sessionId: string, records: readonly SessionTabStateRecord[]): void {
    this.transaction(() => {
      this.write(SQL_DELETE_TABS_STATE_BY_SESSION, [sessionId], `清理标签栈失败（sessionId=${sessionId}）`)
      for (const record of records) {
        if (record.sessionId !== sessionId) {
          throw new GinkoError('INVALID_INPUT', '标签栈记录的 sessionId 与替换目标不一致')
        }
        this.write(
          SQL_INSERT_TAB_STATE,
          [
            record.id,
            record.sessionId,
            record.state,
            record.url,
            record.title,
            record.position,
            record.pinned ? 1 : 0,
            record.muted ? 1 : 0,
            record.closedAt,
          ],
          `插入标签栈记录失败（id=${record.id}）`,
        )
      }
    })
  }

  /** 按 `state` 过滤；不传则返回全部。顺序：`position` 升序 → `id` 升序。 */
  listSessionTabsState(sessionId: string, state?: SessionTabState): SessionTabStateRecord[] {
    const params: BindValue[] = [sessionId]
    let sql = SQL_SELECT_TABS_STATE
    if (state !== undefined) {
      sql += ' AND state = ?'
      params.push(state)
    }
    sql += ' ORDER BY position ASC, id ASC'
    return this.allRows(sql, params).map(tabStateFromRow)
  }

  /** 整行 upsert（内存实现按 id 覆盖，含 sessionId 列）。 */
  upsertSessionTabState(record: SessionTabStateRecord): void {
    this.write(
      SQL_UPSERT_TAB_STATE,
      [
        record.id,
        record.sessionId,
        record.state,
        record.url,
        record.title,
        record.position,
        record.pinned ? 1 : 0,
        record.muted ? 1 : 0,
        record.closedAt,
      ],
      `写入标签栈记录失败（id=${record.id}）`,
    )
  }

  deleteSessionTabState(sessionId: string): void {
    this.write(SQL_DELETE_TABS_STATE_BY_SESSION, [sessionId], `清理标签栈失败（sessionId=${sessionId}）`)
  }

  // ── 书签 ────────────────────────────────────────────────────────────────

  insertBookmark(bookmark: BookmarkRecord): void {
    this.write(
      SQL_INSERT_BOOKMARK,
      [
        bookmark.id,
        bookmark.sessionId,
        bookmark.folder,
        bookmark.title,
        bookmark.url,
        bookmark.position,
        bookmark.createdAt,
      ],
      `插入书签失败（id=${bookmark.id}）`,
    )
    this.bumpDomain('bookmarks')
  }

  getBookmark(bookmarkId: string): BookmarkRecord | null {
    const row = this.getRow(SQL_SELECT_BOOKMARK, [bookmarkId])
    return row === undefined ? null : bookmarkFromRow(row)
  }

  deleteBookmark(bookmarkId: string): boolean {
    const deleted = this.writeChanges(SQL_DELETE_BOOKMARK, [bookmarkId], `删除书签失败（id=${bookmarkId}）`) > 0
    if (deleted) this.bumpDomain('bookmarks')
    return deleted
  }

  /** 树优先；树为空时回退旧扁平行（升级后未重导的过渡态；仅 session 作用域有旧表）。 */
  listBookmarks(target: string | BookmarkTarget): BookmarkRecord[] {
    const resolved = normalizeBookmarkTarget(target)
    const tree = flattenBookmarkNodes(this.listBookmarkTree(resolved), resolved)
    if (tree.length > 0 || resolved.scope === 'global') return tree
    return this.allRows(SQL_SELECT_BOOKMARKS, [resolved.sessionId]).map(bookmarkFromRow)
  }

  /** 目标作用域全部书签 URL（Chrome 导入去重用）。 */
  listBookmarkUrls(target: string | BookmarkTarget): string[] {
    const resolved = normalizeBookmarkTarget(target)
    const urls =
      resolved.scope === 'session'
        ? this.allRows(SQL_SELECT_BOOKMARK_URLS, [resolved.sessionId]).map((row) => readString(row, 'url'))
        : []
    for (const node of this.listBookmarkTree(resolved)) {
      if (node.kind === 'url' && node.url !== null) urls.push(node.url)
    }
    return urls
  }

  isUrlBookmarked(sessionId: string, url: string): boolean {
    return this.getRow(SQL_IS_URL_BOOKMARKED, [sessionId, url, sessionId, url]) !== undefined
  }

  clearBookmarks(target: string | BookmarkTarget): number {
    const resolved = normalizeBookmarkTarget(target)
    return this.transaction(() => {
      if (resolved.scope === 'global') {
        const deleted = this.writeChanges(SQL_DELETE_BOOKMARK_NODES_GLOBAL, [], '清空全局书签树失败')
        this.bumpDomain('bookmarks')
        return deleted
      }
      const deleted = this.writeChanges(
        SQL_CLEAR_BOOKMARKS,
        [resolved.sessionId],
        `清空旧书签失败（sessionId=${resolved.sessionId}）`,
      )
      this.writeChanges(
        SQL_DELETE_BOOKMARK_NODES_BY_SESSION,
        [resolved.sessionId],
        `清空书签树失败（sessionId=${resolved.sessionId}）`,
      )
      this.bumpDomain('bookmarks')
      return deleted
    })
  }

  // ── 书签树（schema v7 双作用域）──────────────────────────────────────────

  listBookmarkTree(target: string | BookmarkTarget, root?: BookmarkRoot): BookmarkNode[] {
    const resolved = normalizeBookmarkTarget(target)
    const rows =
      resolved.scope === 'global'
        ? this.allRows(SQL_SELECT_BOOKMARK_NODES_GLOBAL, [])
        : this.allRows(SQL_SELECT_BOOKMARK_NODES_SESSION, [resolved.sessionId])
    return rows.map(bookmarkNodeFromRow).filter((node) => root === undefined || node.root === root)
  }

  getBookmarkNode(nodeId: string): BookmarkNode | null {
    const row = this.getRow(SQL_SELECT_BOOKMARK_NODE, [nodeId])
    return row === undefined ? null : bookmarkNodeFromRow(row)
  }

  createBookmarkFolder(input: NewBookmarkNode & { kind: 'folder' }): BookmarkNode {
    const now = input.createdAt ?? this.now
    const id = input.id ?? newId('bm', now)
    const { scope, sessionId } = resolveBookmarkScopeAndSession(input.scope, input.sessionId)
    return this.transaction(() => {
      this.requireBookmarkParent(scope, sessionId, input.root, input.parentId)
      const depth = this.bookmarkAncestorDepth(input.parentId)
      if (depth > BOOKMARK_MAX_NESTING) {
        throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
      }
      const position = this.nextBookmarkPosition(scope, sessionId, input.root, input.parentId)
      this.write(
        SQL_INSERT_BOOKMARK_NODE,
        [
          id,
          scope,
          sessionId,
          input.parentId,
          input.root,
          'folder',
          requireBookmarkTitle(input.title),
          null,
          position,
          now,
          input.updatedAt ?? now,
        ],
        `创建书签文件夹失败（id=${id}）`,
      )
      const created = this.getBookmarkNode(id)
      if (created === null) throw storageUnavailable(`创建书签文件夹后读回失败（id=${id}）`)
      this.bumpDomain('bookmarks')
      return created
    })
  }

  updateBookmarkNode(nodeId: string, patch: { title?: string; url?: string }, now: number): BookmarkNode {
    return this.transaction(() => {
      const node = this.getBookmarkNode(nodeId)
      if (node === null) throw new GinkoError('NOT_FOUND', `书签节点不存在：${nodeId}`)
      const title = patch.title === undefined ? node.title : requireBookmarkTitle(patch.title)
      const url = patch.url === undefined ? node.url : patch.url.trim()
      if (node.kind === 'url' && (url === null || url === '')) {
        throw new GinkoError('INVALID_INPUT', '书签 URL 不能为空')
      }
      if (node.kind === 'folder' && patch.url !== undefined) {
        throw new GinkoError('INVALID_INPUT', '文件夹不能修改 URL')
      }
      this.write(
        SQL_UPDATE_BOOKMARK_NODE,
        [title, node.kind === 'folder' ? null : url, now, nodeId],
        `更新书签失败（id=${nodeId}）`,
      )
      const updated = this.getBookmarkNode(nodeId)
      if (updated === null) throw storageUnavailable(`更新书签后读回失败（id=${nodeId}）`)
      this.bumpDomain('bookmarks')
      return updated
    })
  }

  moveBookmarkNode(nodeId: string, target: BookmarkMoveTarget, now: number): BookmarkNode {
    return this.transaction(() => {
      const node = this.getBookmarkNode(nodeId)
      if (node === null) throw new GinkoError('NOT_FOUND', `书签节点不存在：${nodeId}`)
      if (target.parentId === nodeId) throw new GinkoError('INVALID_INPUT', '不能把节点移动到自身之下')
      const requestedScope = target.scope ?? node.scope
      const requestedSessionId =
        requestedScope === 'global'
          ? (target.sessionId ?? null)
          : target.sessionId !== undefined
            ? target.sessionId
            : node.sessionId
      const { scope: targetScope, sessionId: targetSessionId } = resolveBookmarkScopeAndSession(
        requestedScope,
        requestedSessionId,
      )
      this.requireBookmarkParent(targetScope, targetSessionId, target.root, target.parentId)
      // BR-DB1 / BC-15：移动深度校验必须计入被移动节点自身子树高度，防止拼接出 >64 层嵌套。
      const targetDepth = this.bookmarkAncestorDepth(target.parentId, nodeId)
      const subtreeHeight = this.bookmarkSubtreeHeight(nodeId)
      if (targetDepth + subtreeHeight > BOOKMARK_MAX_NESTING) {
        throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
      }
      const previousScope = node.scope
      const previousSessionId = node.sessionId
      const previousParent = node.parentId
      const previousRoot = node.root
      const temporary =
        this.nextBookmarkPosition(targetScope, targetSessionId, target.root, target.parentId) + 1_000_000
      this.write(
        SQL_UPDATE_BOOKMARK_NODE_MOVE,
        [targetScope, targetSessionId, target.parentId, target.root, temporary, now, nodeId],
        `移动书签失败（id=${nodeId}）`,
      )
      if (previousRoot !== target.root || previousScope !== targetScope || previousSessionId !== targetSessionId) {
        this.write(
          SQL_UPDATE_BOOKMARK_SUBTREE_SCOPE,
          [nodeId, targetScope, targetSessionId, target.root, now],
          `跨根或跨作用域移动书签子树失败（id=${nodeId}）`,
        )
      }
      this.renumberBookmarkSiblings(previousScope, previousSessionId, previousRoot, previousParent)
      this.renumberBookmarkSiblings(targetScope, targetSessionId, target.root, target.parentId)
      if (target.position !== undefined) {
        this.placeBookmarkAt(targetScope, targetSessionId, target.root, target.parentId, nodeId, target.position)
      }
      const moved = this.getBookmarkNode(nodeId)
      if (moved === null) throw storageUnavailable(`移动书签后读回失败（id=${nodeId}）`)
      this.bumpDomain('bookmarks')
      return moved
    })
  }

  removeBookmarkNode(nodeId: string): boolean {
    return this.transaction(() => {
      if (this.getBookmarkNode(nodeId) === null) return false
      const doomed = new Set<string>([nodeId])
      let changed = true
      while (changed) {
        changed = false
        for (const id of [...doomed]) {
          for (const row of this.allRows(SQL_SELECT_BOOKMARK_CHILDREN, [id])) {
            const childId = readString(row, 'id')
            if (!doomed.has(childId)) {
              doomed.add(childId)
              changed = true
            }
          }
        }
      }
      for (const id of doomed) this.write(SQL_DELETE_BOOKMARK_NODE, [id], `删除书签失败（id=${id}）`)
      this.bumpDomain('bookmarks')
      return true
    })
  }

  insertImportedTree(nodes: readonly NewBookmarkNode[]): number {
    return this.transaction(() => {
      let inserted = 0
      for (const input of nodes) {
        const createdAt = input.createdAt ?? this.now
        const id = input.id ?? newId('bm', createdAt)
        if (this.getBookmarkNode(id) !== null) continue
        const { scope, sessionId } = resolveBookmarkScopeAndSession(input.scope, input.sessionId)
        this.requireBookmarkParent(scope, sessionId, input.root, input.parentId)
        const depth = this.bookmarkAncestorDepth(input.parentId)
        if (depth > BOOKMARK_MAX_NESTING) {
          throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
        }
        if (input.kind === 'url' && (input.url === undefined || input.url === null || input.url === '')) {
          throw new GinkoError('INVALID_INPUT', '导入书签缺少 URL')
        }
        this.write(
          SQL_INSERT_BOOKMARK_NODE,
          [
            id,
            scope,
            sessionId,
            input.parentId,
            input.root,
            input.kind,
            input.kind === 'folder'
              ? requireBookmarkTitle(input.title)
              : input.title.slice(0, MAX_BOOKMARK_TITLE_CHARS),
            input.kind === 'url' ? (input.url ?? null) : null,
            input.position ?? 0,
            createdAt,
            input.updatedAt ?? createdAt,
          ],
          `导入书签失败（id=${id}）`,
        )
        inserted += 1
      }
      if (inserted > 0) this.bumpDomain('bookmarks')
      return inserted
    })
  }

  private requireBookmarkParent(
    scope: BookmarkScope,
    sessionId: string | null,
    root: BookmarkRoot,
    parentId: string,
  ): BookmarkNode | null {
    if (parentId === '') return null
    const parent = this.getBookmarkNode(parentId)
    if (parent === null) throw new GinkoError('NOT_FOUND', `父书签节点不存在：${parentId}`)
    if (parent.scope !== scope || parent.sessionId !== sessionId) {
      throw new GinkoError('INVALID_INPUT', '父节点不属于同一作用域或身份')
    }
    if (parent.root !== root) throw new GinkoError('INVALID_INPUT', '父节点不属于同一根')
    if (parent.kind !== 'folder') throw new GinkoError('INVALID_INPUT', '父节点必须是文件夹')
    return parent
  }

  /** 计算挂载在 `parentId` 下的新节点深度（根下直属节点为 1），并同步检测环与自子树移动。 */
  private bookmarkAncestorDepth(parentId: string, forbiddenNodeId?: string): number {
    let cursor = parentId
    const seen = new Set<string>()
    let depth = 1
    while (cursor !== '') {
      depth += 1
      if (depth > BOOKMARK_MAX_NESTING) {
        throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
      }
      if (forbiddenNodeId !== undefined && cursor === forbiddenNodeId) {
        throw new GinkoError('INVALID_INPUT', '不能把节点移动到自己的子树下')
      }
      if (seen.has(cursor)) throw new GinkoError('INVALID_INPUT', '书签树存在环')
      seen.add(cursor)
      const parent = this.getBookmarkNode(cursor)
      if (parent === null) break
      cursor = parent.parentId
    }
    return depth
  }

  /** 计算以 `nodeId` 为根的子树最大边高（叶节点为 0）。 */
  private bookmarkSubtreeHeight(nodeId: string): number {
    let maxHeight = 0
    const visited = new Set<string>([nodeId])
    const stack: Array<{ id: string; height: number }> = [{ id: nodeId, height: 0 }]
    while (stack.length > 0) {
      const current = stack.pop()!
      if (current.height > maxHeight) maxHeight = current.height
      for (const row of this.allRows(SQL_SELECT_BOOKMARK_CHILDREN, [current.id])) {
        const childId = readString(row, 'id')
        if (visited.has(childId)) continue
        visited.add(childId)
        stack.push({ id: childId, height: current.height + 1 })
      }
    }
    return maxHeight
  }

  private nextBookmarkPosition(
    scope: BookmarkScope,
    sessionId: string | null,
    root: BookmarkRoot,
    parentId: string,
  ): number {
    const row =
      scope === 'global'
        ? this.getRow(SQL_MAX_BOOKMARK_POSITION_GLOBAL, [root, parentId])
        : this.getRow(SQL_MAX_BOOKMARK_POSITION_SESSION, [sessionId, root, parentId])
    return row === undefined ? 0 : readNumber(row, 'max_position') + 1
  }

  private selectBookmarkSiblings(
    scope: BookmarkScope,
    sessionId: string | null,
    root: BookmarkRoot,
    parentId: string,
  ): SqlRow[] {
    return scope === 'global'
      ? this.allRows(SQL_SELECT_BOOKMARK_SIBLINGS_GLOBAL, [root, parentId])
      : this.allRows(SQL_SELECT_BOOKMARK_SIBLINGS_SESSION, [sessionId, root, parentId])
  }

  private shiftBookmarkPositions(
    scope: BookmarkScope,
    sessionId: string | null,
    root: BookmarkRoot,
    parentId: string,
  ): void {
    if (scope === 'global') {
      this.write(SQL_SHIFT_BOOKMARK_POSITIONS_GLOBAL, [root, parentId], '重排书签位置失败')
    } else {
      this.write(SQL_SHIFT_BOOKMARK_POSITIONS_SESSION, [sessionId, root, parentId], '重排书签位置失败')
    }
  }

  private renumberBookmarkSiblings(
    scope: BookmarkScope,
    sessionId: string | null,
    root: BookmarkRoot,
    parentId: string,
  ): void {
    this.shiftBookmarkPositions(scope, sessionId, root, parentId)
    const rows = this.selectBookmarkSiblings(scope, sessionId, root, parentId)
    rows.forEach((row, index) => {
      this.write(SQL_UPDATE_BOOKMARK_NODE_POSITION, [index, readString(row, 'id')], '重排书签位置失败')
    })
  }

  private placeBookmarkAt(
    scope: BookmarkScope,
    sessionId: string | null,
    root: BookmarkRoot,
    parentId: string,
    nodeId: string,
    position: number,
  ): void {
    const rows = this.selectBookmarkSiblings(scope, sessionId, root, parentId).map(bookmarkNodeFromRow)
    const ordered = rows.filter((node) => node.id !== nodeId)
    const targetIndex = Math.max(0, Math.min(ordered.length, position))
    ordered.splice(targetIndex, 0, rows.find((node) => node.id === nodeId) as BookmarkNode)
    this.shiftBookmarkPositions(scope, sessionId, root, parentId)
    ordered.forEach((node, index) => {
      this.write(SQL_UPDATE_BOOKMARK_NODE_POSITION, [index, node.id], '重排书签位置失败')
    })
  }

  // ── 站点图标（schema v5）────────────────────────────────────────────────

  upsertSiteFavicon(record: SiteFaviconRecord): boolean {
    if (record.origin.trim() === '' || record.dataUrl.trim() === '') {
      throw new GinkoError('INVALID_INPUT', '站点图标的 origin 与 dataUrl 不能为空')
    }
    return this.transaction(() => {
      if (this.getRow(SQL_SELECT_SESSION, [record.sessionId]) === undefined) {
        throw new GinkoError('NOT_FOUND', `身份不存在：${record.sessionId}`)
      }
      const existing = this.getRow(SQL_SELECT_SITE_FAVICON, [record.sessionId, record.origin])
      const changed = existing === undefined || readString(existing, 'data_url') !== record.dataUrl
      this.write(
        SQL_UPSERT_SITE_FAVICON,
        [record.sessionId, record.origin, record.dataUrl, record.updatedAt],
        `写入站点图标失败（origin=${record.origin}）`,
      )
      const countRow = this.getRow(SQL_COUNT_SITE_FAVICONS, [record.sessionId])
      const total = countRow === undefined ? 0 : readNumber(countRow, 'n')
      if (total > FAVICON_MAX_ORIGINS_PER_SESSION) {
        this.writeChanges(
          SQL_EVICT_SITE_FAVICONS,
          [record.sessionId, record.sessionId, total - FAVICON_MAX_ORIGINS_PER_SESSION],
          '淘汰过期站点图标失败',
        )
        this.faviconsBySession.delete(record.sessionId)
      } else {
        const cachedSession = this.faviconsBySession.get(record.sessionId)
        if (cachedSession !== undefined) {
          cachedSession.set(record.origin, { ...record })
        }
      }
      return changed
    })
  }

  private loadSessionFaviconMap(sessionId: string): Map<string, SiteFaviconRecord> {
    this.assertOpen()
    const cached = this.faviconsBySession.get(sessionId)
    if (cached !== undefined) return cached
    const loaded = new Map<string, SiteFaviconRecord>()
    for (const row of this.allRows(SQL_SELECT_SITE_FAVICONS_BY_SESSION, [sessionId])) {
      const item = siteFaviconFromRow(row)
      loaded.set(item.origin, item)
    }
    this.faviconsBySession.set(sessionId, loaded)
    return loaded
  }

  getSiteFavicon(sessionId: string, origin: string): SiteFaviconRecord | null {
    const cached = this.loadSessionFaviconMap(sessionId).get(origin)
    return cached === undefined ? null : { ...cached }
  }

  listSiteFavicons(sessionId: string, origins?: readonly string[]): Record<string, string> {
    this.assertOpen()
    if (origins !== undefined && origins.length === 0) return {}
    const sessionMap = this.loadSessionFaviconMap(sessionId)
    const out: Record<string, string> = {}
    if (origins === undefined) {
      for (const [origin, item] of sessionMap) {
        out[origin] = item.dataUrl
      }
      return out
    }
    for (const origin of origins) {
      const item = sessionMap.get(origin)
      if (item !== undefined) out[origin] = item.dataUrl
    }
    return out
  }

  // ── 已保存站点凭据（schema v10）──────────────────────────────────────────

  listSavedCredentials(filter?: SavedCredentialFilter): SavedCredentialRecord[] {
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
    return this.allRows(sql, params).map(savedCredentialFromRow)
  }

  getSavedCredential(id: string): SavedCredentialRecord | null {
    const row = this.getRow(SQL_SELECT_SAVED_CREDENTIAL, [id])
    return row === undefined ? null : savedCredentialFromRow(row)
  }

  findSavedCredentialByKey(key: SavedCredentialKey, origin: string, username: string): SavedCredentialRecord | null {
    const row =
      key.scope === 'global'
        ? this.getRow(SQL_SELECT_SAVED_CREDENTIAL_GLOBAL_KEY, [origin, username])
        : this.getRow(SQL_SELECT_SAVED_CREDENTIAL_SESSION_KEY, [key.sessionId, origin, username])
    return row === undefined ? null : savedCredentialFromRow(row)
  }

  upsertSavedCredential(record: SavedCredentialRecord): { record: SavedCredentialRecord; updated: boolean } {
    return this.transaction(() => {
      if (record.scope === 'global' && record.sessionId !== null) {
        throw new GinkoError('INVALID_INPUT', '全局凭据不能指定 sessionId')
      }
      if (record.scope === 'session' && (record.sessionId === null || record.sessionId.trim() === '')) {
        throw new GinkoError('INVALID_INPUT', '身份凭据必须指定 sessionId')
      }
      const key: SavedCredentialKey =
        record.scope === 'global' ? { scope: 'global' } : { scope: 'session', sessionId: record.sessionId! }
      const existing = this.findSavedCredentialByKey(key, record.origin, record.username)
      if (existing !== null) {
        this.write(
          SQL_UPDATE_SAVED_CREDENTIAL_CIPHER,
          [record.passwordCiphertext, record.updatedAt, existing.id],
          `更新已保存凭据失败（id=${existing.id}）`,
        )
        const updated = this.getSavedCredential(existing.id)
        if (updated === null) throw storageUnavailable(`更新凭据后读回失败（id=${existing.id}）`)
        return { record: updated, updated: true }
      }
      this.write(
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
      const inserted = this.getSavedCredential(record.id)
      if (inserted === null) throw storageUnavailable(`写入凭据后读回失败（id=${record.id}）`)
      return { record: inserted, updated: false }
    })
  }

  updateSavedCredential(id: string, patch: SavedCredentialUpdatePatch): SavedCredentialRecord {
    return this.transaction(() => {
      const current = this.getSavedCredential(id)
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
      this.write(
        SQL_UPDATE_SAVED_CREDENTIAL,
        [nextScope, nextSessionId, nextOrigin, nextUsername, nextCipher, patch.updatedAt, id],
        `修改已保存凭据失败（id=${id}）`,
      )
      const updated = this.getSavedCredential(id)
      if (updated === null) throw storageUnavailable(`修改凭据后读回失败（id=${id}）`)
      return updated
    })
  }

  deleteSavedCredential(id: string): boolean {
    return this.writeChanges(SQL_DELETE_SAVED_CREDENTIAL, [id], `删除凭据失败（id=${id}）`) > 0
  }

  // ── 历史 ────────────────────────────────────────────────────────────────

  insertHistoryEntry(entry: Omit<HistoryEntryRecord, 'id'>): number {
    const result = this.write(
      SQL_INSERT_HISTORY,
      [entry.sessionId, entry.url, entry.title, entry.visitedAt],
      '写入历史记录失败',
    )
    const id = typeof result.lastInsertRowid === 'bigint' ? Number(result.lastInsertRowid) : result.lastInsertRowid
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw storageUnavailable(`browser.db 历史自增 id 非法：${String(result.lastInsertRowid)}`)
    }
    return id
  }

  /**
   * 历史搜索：`url` / `title` 大小写不敏感子串匹配（`instr(lower(...))`，SQLite 内置
   * `lower()` 只折叠 ASCII，与 URL 的实际字符集一致），新的在前（`visited_at DESC`,
   * `id DESC`），`limit` 夹在 1..1000（默认 100，与内存实现一致）。
   */
  searchHistory(query: HistorySearchQuery): HistoryEntryRecord[] {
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
      if (!needle.includes('\0') && [...needle].length >= 3 && this.currentSchemaVersion >= 8) {
        // 见 `docs/design/01-browser/session-model.md` §2.2：>=3 Unicode 码点且不含 NUL 时优先走 FTS5 trigram 缩小候选集，再以 instr 精确核验与 MemoryBrowserStore 一致。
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
    // LIMIT 只接受整数：与内存实现的 slice 语义对齐（小数截断、非有限值回落默认值）
    const requestedLimit = query.limit ?? DEFAULT_HISTORY_LIMIT
    const integerLimit = Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : DEFAULT_HISTORY_LIMIT
    const limit = Math.min(Math.max(integerLimit, 1), MAX_HISTORY_LIMIT)
    params.push(limit)
    const filters = conditions.length > 0 ? ` AND ${conditions.join(' AND ')}` : ''
    const sql = `${SQL_SELECT_HISTORY}${filters} ORDER BY visited_at DESC, id DESC LIMIT ?`
    return this.allRows(sql, params).map(historyFromRow)
  }

  insertHistoryEntryIfAbsent(entry: Omit<HistoryEntryRecord, 'id'>): number {
    const result = this.write(
      SQL_INSERT_HISTORY_IF_ABSENT,
      [entry.sessionId, entry.url, entry.title, entry.visitedAt],
      '写入历史记录失败',
    )
    const changes = typeof result.changes === 'bigint' ? Number(result.changes) : result.changes
    if (changes === 0) return 0
    const id = typeof result.lastInsertRowid === 'bigint' ? Number(result.lastInsertRowid) : result.lastInsertRowid
    return Number.isSafeInteger(id) && id > 0 ? id : 0
  }

  updateHistoryEntry(entryId: number, patch: { title?: string; visitedAt?: number }): boolean {
    if (patch.title === undefined && patch.visitedAt === undefined) return false
    const result = this.write(
      SQL_UPDATE_HISTORY_ENTRY,
      [patch.title ?? null, patch.visitedAt ?? null, entryId],
      `更新历史记录失败（id=${entryId}）`,
    )
    const changes = typeof result.changes === 'bigint' ? Number(result.changes) : result.changes
    return changes > 0
  }

  deleteHistoryEntry(entryId: number, sessionId: string): boolean {
    const result = this.write(SQL_DELETE_HISTORY_ENTRY, [entryId, sessionId], `删除历史记录失败（id=${entryId}）`)
    const changes = typeof result.changes === 'bigint' ? Number(result.changes) : result.changes
    return changes > 0
  }

  clearHistory(sessionId: string, fromTs?: number): number {
    if (fromTs === undefined) {
      return this.writeChanges(SQL_CLEAR_HISTORY, [sessionId], `清空历史失败（sessionId=${sessionId}）`)
    }
    return this.writeChanges(SQL_CLEAR_HISTORY_FROM, [sessionId, fromTs], `清空历史失败（sessionId=${sessionId}）`)
  }

  // ── 下载 ────────────────────────────────────────────────────────────────

  upsertDownload(record: DownloadRecord): void {
    this.write(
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
    this.bumpDomain('downloads')
  }

  getDownload(downloadId: string): DownloadRecord | null {
    const row = this.getRow(SQL_SELECT_DOWNLOAD, [downloadId])
    return row === undefined ? null : downloadFromRow(row)
  }

  /** 顺序：`started_at` 降序 → `id` 升序。 */
  listDownloads(sessionId: string): DownloadRecord[] {
    return this.allRows(SQL_SELECT_DOWNLOADS, [sessionId]).map(downloadFromRow)
  }

  clearDownloads(sessionId: string): number {
    const deleted = this.writeChanges(SQL_CLEAR_DOWNLOADS, [sessionId], `清空下载记录失败（sessionId=${sessionId}）`)
    if (deleted > 0) this.bumpDomain('downloads')
    return deleted
  }

  interruptStaleDownloads(now: number): number {
    const changed = this.writeChanges(SQL_INTERRUPT_STALE_DOWNLOADS, [now], '启动对账遗留下载失败')
    if (changed > 0) this.bumpDomain('downloads')
    return changed
  }

  // ── 设置 ────────────────────────────────────────────────────────────────

  getSetting(key: string): unknown | null {
    this.assertOpen()
    if (this.settingsCache.has(key)) {
      const cached = this.settingsCache.get(key) ?? null
      return cached === null ? null : parseStoredJson(cached, `app_settings[${key}]`)
    }
    const row = this.getRow(SQL_SELECT_SETTING, [key])
    if (row === undefined) {
      this.settingsCache.set(key, null)
      return null
    }
    const raw = readString(row, 'value_json')
    const parsed = parseStoredJson(raw, `app_settings[${key}]`)
    this.settingsCache.set(key, raw)
    return parsed
  }

  setSetting(key: string, value: unknown, now: number): void {
    const valueJson = toJsonValue(value, '设置值')
    this.write(SQL_UPSERT_SETTING, [key, valueJson, now], `写入应用设置失败（key=${key}）`)
    this.settingsCache.set(key, valueJson)
    this.bumpDomain('settings')
  }

  deleteSetting(key: string): boolean {
    const deleted = this.writeChanges(SQL_DELETE_SETTING, [key], `删除应用设置失败（key=${key}）`) > 0
    this.settingsCache.set(key, null)
    if (deleted) this.bumpDomain('settings')
    return deleted
  }

  /** 顺序：`key` 升序。 */
  listSettings(): AppSettingRecord[] {
    return this.allRows(SQL_SELECT_SETTINGS).map((row) => ({
      key: readString(row, 'key'),
      value: readJson(row, 'value_json', `app_settings[${readString(row, 'key')}]`),
      updatedAt: readNumber(row, 'updated_at'),
    }))
  }

  // ── 代理配置池 ──────────────────────────────────────────────────────────

  listProxyProfiles(): ProxyProfile[] {
    return this.allRows(SQL_SELECT_PROXY_PROFILES).map(proxyProfileFromRow)
  }

  getProxyProfile(id: string): ProxyProfile | null {
    const row = this.getRow(SQL_SELECT_PROXY_PROFILE, [id])
    return row === undefined ? null : proxyProfileFromRow(row)
  }

  createProxyProfile(input: ProxyProfileCreateInput, now: number): ProxyProfile {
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
    this.write(SQL_INSERT_PROXY_PROFILE, proxyProfileInsertParams(profile), `插入代理配置失败（id=${profile.id}）`)
    return profile
  }

  updateProxyProfile(id: string, patch: ProxyProfilePatch, now: number): ProxyProfile {
    const current = this.getProxyProfile(id)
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
    const changes = this.writeChanges(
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

  deleteProxyProfile(id: string): void {
    if (this.getProxyProfile(id) === null) throw new GinkoError('NOT_FOUND', `代理配置不存在：${id}`)
    assertProxyProfileNotInUse(
      id,
      this.listSessions(),
      normalizeSoftwareProxy(this.getSetting(SOFTWARE_PROXY_SETTING_KEY)),
    )
    const changes = this.writeChanges(SQL_DELETE_PROXY_PROFILE, [id], `删除代理配置失败（id=${id}）`)
    if (changes === 0) throw new GinkoError('NOT_FOUND', `代理配置不存在：${id}`)
  }

  // ── 窗口恢复 ────────────────────────────────────────────────────────────

  upsertWindowSession(record: WindowSessionRecord): void {
    this.write(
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

  /** 顺序：`updated_at` 降序 → `window_id` 升序。 */
  listWindowSessions(): WindowSessionRecord[] {
    return this.allRows(SQL_SELECT_WINDOWS).map(windowSessionFromRow)
  }

  deleteWindowSession(windowId: string): boolean {
    return this.writeChanges(SQL_DELETE_WINDOW, [windowId], `删除窗口恢复记录失败（windowId=${windowId}）`) > 0
  }

  deleteWindowSessionsBySession(sessionId: string): number {
    return this.writeChanges(
      SQL_DELETE_WINDOWS_BY_SESSION,
      [sessionId],
      `删除会话的窗口恢复记录失败（sessionId=${sessionId}）`,
    )
  }

  // ── 控制面：配对 ────────────────────────────────────────────────────────

  /** 插入配对；`client_id` 主键或 `token_sha256` 唯一索引冲突映射 `INVALID_INPUT`。 */
  insertPairing(record: PairingRecord): void {
    this.write(SQL_INSERT_PAIRING, pairingInsertParams(record), `插入配对失败（clientId=${record.clientId}）`)
  }

  getPairing(clientId: string): PairingRecord | null {
    const row = this.getRow(SQL_SELECT_PAIRING, [clientId])
    return row === undefined ? null : pairingFromRow(row)
  }

  /** 按令牌 sha256 查（唯一索引 `pairings.token_sha256` 命中）。 */
  getPairingByTokenHash(tokenSha256: string): PairingRecord | null {
    const row = this.getRow(SQL_SELECT_PAIRING_BY_TOKEN, [tokenSha256])
    return row === undefined ? null : pairingFromRow(row)
  }

  /** 顺序：`created_at` 升序 → `client_id` 升序（与内存实现一致）。 */
  listPairings(): PairingRecord[] {
    return this.allRows(SQL_SELECT_PAIRINGS).map(pairingFromRow)
  }

  markPairingSeen(clientId: string, lastSeenAt: number): void {
    const changes = this.writeChanges(
      SQL_MARK_PAIRING_SEEN,
      [lastSeenAt, clientId],
      `更新配对 last_seen_at 失败（clientId=${clientId}）`,
    )
    if (changes === 0) throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
  }

  /**
   * 撤销配对：`WHERE revoked_at IS NULL` 保证幂等（已撤销时保留首次时间）。
   * 影响 0 行时再区分「已撤销（空操作）」与「不存在（NOT_FOUND）」。
   */
  revokePairing(clientId: string, revokedAt: number): void {
    const changes = this.writeChanges(SQL_REVOKE_PAIRING, [revokedAt, clientId], `撤销配对失败（clientId=${clientId}）`)
    if (changes > 0) return
    if (this.getRow(SQL_SELECT_PAIRING, [clientId]) === undefined) {
      throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
    }
  }

  /**
   * 彻底删除已吊销配对：先在事务内确认记录存在且已吊销，再删关联 `grants`（解除外键约束）与 `pairings` 行。
   */
  deletePairing(clientId: string): void {
    this.transaction(() => {
      const row = this.getRow(SQL_SELECT_PAIRING, [clientId])
      if (row === undefined) throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
      const record = pairingFromRow(row)
      if (record.revokedAt === null) {
        throw new GinkoError('INVALID_INPUT', `请先吊销配对后再彻底删除：${clientId}`)
      }
      this.write(SQL_DELETE_GRANTS_BY_CLIENT, [clientId], `清理已吊销配对授权失败（clientId=${clientId}）`)
      this.write(SQL_DELETE_PAIRING, [clientId], `删除配对失败（clientId=${clientId}）`)
    })
  }

  // ── 控制面：授权 ────────────────────────────────────────────────────────

  /** 插入授权；主键冲突 / `grants.client_id` 外键不满足均映射 `INVALID_INPUT`。 */
  insertGrant(record: GrantRecord): void {
    this.write(SQL_INSERT_GRANT, grantInsertParams(record), `插入授权失败（id=${record.id}）`)
  }

  getGrant(grantId: string): GrantRecord | null {
    const row = this.getRow(SQL_SELECT_GRANT, [grantId])
    return row === undefined ? null : grantFromRow(row)
  }

  /** 顺序：`created_at` 升序 → `id` 升序；不传 `clientId` 返回全部客户端。 */
  listGrants(clientId?: string): GrantRecord[] {
    if (clientId === undefined) return this.allRows(SQL_SELECT_GRANTS).map(grantFromRow)
    return this.allRows(SQL_SELECT_GRANTS_BY_CLIENT, [clientId]).map(grantFromRow)
  }

  /**
   * 撤销授权：`WHERE revoked_at IS NULL` 保证幂等（已撤销时保留首次时间）。
   * 影响 0 行时再区分「已撤销（空操作）」与「不存在（NOT_FOUND）」。
   */
  revokeGrant(grantId: string, revokedAt: number): void {
    const changes = this.writeChanges(SQL_REVOKE_GRANT, [revokedAt, grantId], `撤销授权失败（id=${grantId}）`)
    if (changes > 0) return
    if (this.getRow(SQL_SELECT_GRANT, [grantId]) === undefined) {
      throw new GinkoError('NOT_FOUND', `授权不存在：${grantId}`)
    }
  }

  /** 会话删除后校验作用域用的全量授权（含已撤销，由调用方按 `revokedAt` 自行过滤）。 */
  listGrantsForValidation(): GrantRecord[] {
    return this.allRows(SQL_SELECT_GRANTS).map(grantFromRow)
  }

  // ── 控制面：确认卡 ──────────────────────────────────────────────────────

  insertConfirmation(record: ConfirmationRecord): void {
    this.write(SQL_INSERT_CONFIRMATION, [record.id, ...confirmationValues(record)], `插入确认卡失败（id=${record.id}）`)
  }

  getConfirmation(confirmationId: string): ConfirmationRecord | null {
    const row = this.getRow(SQL_SELECT_CONFIRMATION, [confirmationId])
    return row === undefined ? null : confirmationFromRow(row)
  }

  /**
   * 待决卡（`pending` / `approved_once`），顺序：`created_at` 升序 → `id` 升序。
   * 不传 `clientId` 返回全部客户端（全局收件箱）。
   */
  listPendingConfirmations(clientId?: string): ConfirmationRecord[] {
    if (clientId === undefined) {
      return this.allRows(SQL_SELECT_PENDING_CONFIRMATIONS).map(confirmationFromRow)
    }
    return this.allRows(SQL_SELECT_PENDING_CONFIRMATIONS_BY_CLIENT, [clientId]).map(confirmationFromRow)
  }

  /** 整行更新（主键 `id` 不变）；行不存在抛 `NOT_FOUND`。 */
  updateConfirmation(record: ConfirmationRecord): void {
    const changes = this.writeChanges(
      SQL_UPDATE_CONFIRMATION,
      [...confirmationValues(record), record.id],
      `更新确认卡失败（id=${record.id}）`,
    )
    if (changes === 0) throw new GinkoError('NOT_FOUND', `确认卡不存在：${record.id}`)
  }

  /** 条件 CAS 更新：原子检查 `WHERE id = ? AND status = ?`，防止并发重放消费（I17）。 */
  transitionConfirmationStatus(record: ConfirmationRecord, expectedStatus: ConfirmationRecord['status']): boolean {
    const changes = this.writeChanges(
      SQL_UPDATE_CONFIRMATION_CAS,
      [...confirmationValues(record), record.id, expectedStatus],
      `条件更新确认卡失败（id=${record.id}）`,
    )
    return changes === 1
  }

  /**
   * 重启恢复：单条 UPDATE 只把 `pending` / `approved_once` 置 `expired` 并写
   * `resolved_at = now`，返回影响条数；其他状态（正在消费 / 已结束）不动。
   */
  expireConfirmations(now: number): number {
    return this.writeChanges(SQL_EXPIRE_CONFIRMATIONS, [now], '过期确认卡失败')
  }

  expireConsumingConfirmations(now: number): number {
    return this.writeChanges(SQL_EXPIRE_CONSUMING_CONFIRMATIONS, [now], '恢复 consuming 确认卡失败')
  }

  // ── schema 记录 / 维护游标 ─────────────────────────────────────────────

  listSchemaMigrations(): SchemaMigrationRecord[] {
    return this.allRows(SQL_SELECT_SCHEMA_MIGRATIONS).map(schemaMigrationFromRow)
  }

  getMaintenanceState(key: string): unknown | null {
    const row = this.getRow(SQL_SELECT_MAINTENANCE, [key])
    return row === undefined ? null : readJson(row, 'value_json', `maintenance_state[${key}]`)
  }

  setMaintenanceState(key: string, value: unknown, now: number): void {
    const valueJson = toJsonValue(value, '维护游标值')
    this.write(SQL_UPSERT_MAINTENANCE, [key, valueJson, now], `写入维护游标失败（key=${key}）`)
  }

  // ── 生命周期 ────────────────────────────────────────────────────────────

  /** 关闭连接；重复调用是安全的（内存实现同样无操作）。 */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.invalidateReadCaches()
    this.statementCache.clear()
    this.db.close()
  }

  // ── 内部工具 ────────────────────────────────────────────────────────────

  private invalidateReadCaches(): void {
    this.settingsCache.clear()
    this.faviconsBySession.clear()
  }

  private assertOpen(): void {
    if (this.closed) throw storageUnavailable('browser.db 连接已关闭')
  }

  private prepareCached(sql: string): StatementSync {
    this.assertOpen()
    const cached = this.statementCache.get(sql)
    if (cached !== undefined) return cached
    const stmt = this.db.prepare(sql)
    if (this.statementCache.size >= 256) {
      const oldestKey = this.statementCache.keys().next().value
      if (oldestKey !== undefined) this.statementCache.delete(oldestKey)
    }
    this.statementCache.set(sql, stmt)
    return stmt
  }

  private getRow(sql: string, params: readonly BindValue[]): SqlRow | undefined {
    const startedAt = Date.now()
    const row = this.prepareCached(sql).get(...params)
    this.noteSlowQuery(sql, startedAt)
    return row
  }

  private allRows(sql: string, params: readonly BindValue[] = []): SqlRow[] {
    const startedAt = Date.now()
    const rows = this.prepareCached(sql).all(...params)
    this.noteSlowQuery(sql, startedAt)
    return rows
  }

  private write(sql: string, params: readonly BindValue[], context: string): WriteResult {
    try {
      const startedAt = Date.now()
      const result = this.prepareCached(sql).run(...params)
      this.noteSlowQuery(sql, startedAt)
      return {
        changes: typeof result.changes === 'bigint' ? Number(result.changes) : result.changes,
        lastInsertRowid:
          typeof result.lastInsertRowid === 'bigint' ? Number(result.lastInsertRowid) : result.lastInsertRowid,
      }
    } catch (error) {
      rethrowWriteError(error, context)
    }
  }

  /** 慢查询（≥50ms）只上报 SQL 形状，绝不带绑定参数。 */
  private noteSlowQuery(sql: string, startedAt: number): void {
    if (this.onSlowQuery === undefined) return
    const durationMs = Date.now() - startedAt
    if (durationMs < 50) return
    try {
      this.onSlowQuery({ sql: sql.replace(/\s+/g, ' ').trim().slice(0, 240), durationMs })
    } catch {
      // 诊断失败不得影响查询
    }
  }

  private writeChanges(sql: string, params: readonly BindValue[], context: string): number {
    return this.write(sql, params, context).changes
  }
}

// ── 模块级辅助 ────────────────────────────────────────────────────────────

type WriteResult = { changes: number; lastInsertRowid: number }

function assertSafeVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw storageUnavailable(`MIGRATIONS 中出现非法版本号：${String(version)}`)
  }
}

/** 目标版本：生产路径恒为 `SCHEMA_VERSION`（schema.ts 单一真源）；测试覆盖时取计划最大版本。 */
function resolveTargetVersion(migrations: readonly SchemaMigration[], overridden: boolean): number {
  if (!overridden) return SCHEMA_VERSION
  let target = 0
  for (const migration of migrations) {
    assertSafeVersion(migration.version)
    target = Math.max(target, migration.version)
  }
  if (target === 0) throw new GinkoError('INVALID_INPUT', '测试注入的迁移计划不得为空')
  return target
}
