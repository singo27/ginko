/**
 * `browser.db` schema 迁移、破坏性备份守卫、历史补列与点分能力名对账。
 */
import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { normalizeCapabilityId } from '@ginko/desktop-contracts'
import { GinkoError, SCHEMA_VERSION } from '@ginko/browser-core'
import type { SchemaMigration, SchemaMigrationRecord } from '@ginko/browser-core'
import type { SqliteStoreCore } from './core'
import { readColumn, readNumber, readString, storageUnavailable, type SqlRow } from './row-readers'

type MigrationEdge = { from: number; to: number }

/**
 * 已知破坏性迁移边（删列 / 改类型 / 拆表）。新增破坏性版本时必须在此登记，
 * 迁移前会自动备份 `browser.db` 到 `<dbDir>/backup/`；备份失败则拒绝升级。
 */
export const DESTRUCTIVE_MIGRATION_EDGES: readonly MigrationEdge[] = [
  { from: 2, to: 3 },
  { from: 6, to: 7 },
  { from: 11, to: 12 },
]

/** 从 `from` 升级到 `to` 是否属于破坏性变更（默认 false，只有显式登记才算）。 */
export function isDestructiveMigration(from: number, to: number): boolean {
  return DESTRUCTIVE_MIGRATION_EDGES.some((edge) => edge.from === from && edge.to === to)
}

const SQL_INSERT_SCHEMA_MIGRATION = 'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)'
const SQL_SELECT_SCHEMA_MIGRATIONS = 'SELECT version, applied_at FROM schema_migrations ORDER BY version ASC'

function schemaMigrationFromRow(row: SqlRow): SchemaMigrationRecord {
  return {
    version: readNumber(row, 'version'),
    appliedAt: readNumber(row, 'applied_at'),
  }
}

export function assertSafeVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw storageUnavailable(`MIGRATIONS 中出现非法版本号：${String(version)}`)
  }
}

/** 目标版本：生产路径恒为 `SCHEMA_VERSION`（schema.ts 单一真源）；测试覆盖时取计划最大版本。 */
export function resolveTargetVersion(migrations: readonly SchemaMigration[], overridden: boolean): number {
  if (!overridden) return SCHEMA_VERSION
  let target = 0
  for (const migration of migrations) {
    assertSafeVersion(migration.version)
    target = Math.max(target, migration.version)
  }
  if (target === 0) throw new GinkoError('INVALID_INPUT', '测试注入的迁移计划不得为空')
  return target
}

function defaultDatabaseBackup(dbPath: string, targetDir: string, from: number, to: number, now: number): void {
  copyFileSync(dbPath, join(targetDir, `browser-v${from}-to-v${to}-${now}.db`))
}

function readUserVersion(core: SqliteStoreCore): number {
  const row = core.db.prepare('PRAGMA user_version').get()
  if (row === undefined) throw storageUnavailable('browser.db 无法读取 PRAGMA user_version')
  const raw = readColumn(row, 'user_version')
  const version = typeof raw === 'bigint' ? Number(raw) : raw
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
    throw storageUnavailable(`browser.db 的 user_version 非法：${String(raw)}`)
  }
  return version
}

function backupBeforeDestructiveMigration(core: SqliteStoreCore, from: number, to: number): void {
  if (core.dbPath === ':memory:') {
    core.onMigration?.({ from, to, memorySkip: true })
    return
  }
  const targetDir = join(dirname(core.dbPath), 'backup')
  mkdirSync(targetDir, { recursive: true })
  const before = new Set(readdirSync(targetDir))
  try {
    core.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    if (core.backupFn) core.backupFn(core.dbPath, targetDir)
    else defaultDatabaseBackup(core.dbPath, targetDir, from, to, core.now)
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

function reconcileAddedColumns(core: SqliteStoreCore): void {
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
      existing = new Set(core.allRows(`PRAGMA table_info(${entry.table})`).map((row) => readString(row, 'name')))
      tableColumns.set(entry.table, existing)
    }
    if (!existing.has(entry.column)) missing.push(entry)
  }
  if (missing.length === 0) return
  core.transaction(() => {
    for (const entry of missing) {
      core.db.exec(`ALTER TABLE ${entry.table} ADD COLUMN ${entry.column} ${entry.definition}`)
    }
  })
}

function reconcileLegacyCapabilityIds(core: SqliteStoreCore): void {
  const grantRows = core.allRows("SELECT id, capabilities_json FROM grants WHERE capabilities_json LIKE '%.%'")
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
      // 损坏 JSON 留给读取端口按 STAGE_UNAVAILABLE 诊断报告
    }
  }
  const hasApprovalsTable =
    core.getRow("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'approvals'") !== undefined
  const hasLegacyConfirmationsTable =
    !hasApprovalsTable &&
    core.getRow("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'confirmations'") !== undefined
  const confRows = hasApprovalsTable
    ? core.allRows("SELECT id, capability FROM approvals WHERE category = 'confirmation' AND capability LIKE '%.%'")
    : hasLegacyConfirmationsTable
      ? core.allRows("SELECT id, capability FROM confirmations WHERE capability LIKE '%.%'")
      : []
  const confUpdates: Array<{ id: string; capability: string }> = []
  for (const row of confRows) {
    const id = readString(row, 'id')
    const rawCap = readString(row, 'capability')
    const nextCap = normalizeCapabilityId(rawCap)
    if (nextCap !== rawCap) confUpdates.push({ id, capability: nextCap })
  }
  if (grantUpdates.length === 0 && confUpdates.length === 0) return
  core.transaction(() => {
    for (const item of grantUpdates) {
      core.write('UPDATE grants SET capabilities_json = ? WHERE id = ?', [item.json, item.id], '迁移授权能力名失败')
    }
    const updateConfSql = hasApprovalsTable
      ? "UPDATE approvals SET capability = ? WHERE id = ? AND category = 'confirmation'"
      : 'UPDATE confirmations SET capability = ? WHERE id = ?'
    for (const item of confUpdates) {
      core.write(updateConfSql, [item.capability, item.id], '迁移确认卡能力名失败')
    }
  })
}

export function ensureSchema(core: SqliteStoreCore): void {
  core.assertOpen()
  const current = readUserVersion(core)
  if (current > core.targetVersion) {
    throw storageUnavailable(
      `browser.db schema 版本 ${current} 高于当前程序支持的 ${core.targetVersion}，拒绝降级运行`,
      { current, supported: core.targetVersion },
    )
  }
  core.currentSchemaVersion = current
  const pending = [...core.migrations]
    .sort((left, right) => left.version - right.version)
    .filter((migration) => migration.version > current)

  const applyOneMigration = (migration: SchemaMigration): void => {
    assertSafeVersion(migration.version)
    if (core.destructiveCheck(core.currentSchemaVersion, migration.version)) {
      backupBeforeDestructiveMigration(core, core.currentSchemaVersion, migration.version)
    }
    try {
      core.transaction(() => {
        for (const statement of migration.statements) core.db.exec(statement)
        migration.run?.(core.db)
        core.write(SQL_INSERT_SCHEMA_MIGRATION, [migration.version, core.now], '写入 schema_migrations 失败')
        core.db.exec(`PRAGMA user_version = ${migration.version}`)
      })
    } catch (error) {
      if (error instanceof GinkoError && error.code === 'STAGE_UNAVAILABLE') throw error
      throw storageUnavailable(`browser.db schema 迁移 v${migration.version} 失败，事务已回滚`, {
        version: migration.version,
        cause: error instanceof Error ? error.message : String(error),
      })
    }
    core.currentSchemaVersion = migration.version
    core.onMigration?.({ from: current, to: migration.version })
  }

  // 全新空库（current === 0）无既有数据需 checkpoint 备份时，合并为单次外层事务落盘（内层自动走 SAVEPOINT），避免 11 次独立 WAL 提交。
  if (current === 0 && pending.length > 1) {
    let probeVersion = 0
    let anyDestructive = false
    for (const migration of pending) {
      if (core.destructiveCheck(probeVersion, migration.version)) {
        anyDestructive = true
        break
      }
      probeVersion = migration.version
    }
    if (!anyDestructive) {
      core.transaction(() => {
        for (const migration of pending) applyOneMigration(migration)
      })
    } else {
      for (const migration of pending) applyOneMigration(migration)
    }
  } else {
    for (const migration of pending) applyOneMigration(migration)
  }

  reconcileAddedColumns(core)
  if (current > 0) {
    reconcileLegacyCapabilityIds(core)
  }
  core.statementCache.clear()
}

export function listSchemaMigrations(core: SqliteStoreCore): SchemaMigrationRecord[] {
  return core.allRows(SQL_SELECT_SCHEMA_MIGRATIONS).map(schemaMigrationFromRow)
}
