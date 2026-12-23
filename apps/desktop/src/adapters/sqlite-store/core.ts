/**
 * `SqliteBrowserStore` 底层连接核心：句柄生命周期、预编译语句缓存、嵌套 SAVEPOINT 事务、
 * 慢查询诊断与按域单调版本计数器。
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { PRAGMA_STATEMENTS } from '@ginko/browser-core'
import type { SchemaMigration, SiteFaviconRecord, StoreDomain } from '@ginko/browser-core'
import { rethrowWriteError, storageUnavailable, type BindValue, type SqlRow, type WriteResult } from './row-readers'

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

export class SqliteStoreCore {
  readonly db: DatabaseSync
  readonly dbPath: string
  readonly now: number
  readonly backupFn: BackupFn | undefined
  readonly migrations: readonly SchemaMigration[]
  readonly targetVersion: number
  readonly destructiveCheck: (from: number, to: number) => boolean
  readonly onMigration?: SqliteBrowserStoreOptions['onMigration']
  readonly onSlowQuery?: SqliteBrowserStoreOptions['onSlowQuery']
  readonly statementCache = new Map<string, StatementSync>()
  readonly settingsCache = new Map<string, string | null>()
  readonly faviconsBySession = new Map<string, Map<string, SiteFaviconRecord>>()
  currentSchemaVersion = 0

  private transactionDepth = 0
  private closed = false
  private readonly domainVersions: Record<StoreDomain, number> = {
    settings: 0,
    sessions: 0,
    downloads: 0,
    bookmarks: 0,
  }

  constructor(params: {
    options: SqliteBrowserStoreOptions
    migrations: readonly SchemaMigration[]
    targetVersion: number
    destructiveCheck: (from: number, to: number) => boolean
  }) {
    const { options, migrations, targetVersion, destructiveCheck } = params
    this.dbPath = options.dbPath
    this.now = options.now ?? Date.now()
    this.backupFn = options.backupFn
    this.migrations = migrations
    this.targetVersion = targetVersion
    this.destructiveCheck = destructiveCheck
    this.onMigration = options.onMigration
    this.onSlowQuery = options.onSlowQuery

    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(this.dbPath, { enableForeignKeyConstraints: true })
    try {
      for (const statement of PRAGMA_STATEMENTS) this.db.exec(statement)
    } catch (error) {
      this.closed = true
      try {
        this.db.close()
      } catch {
        // 忽略关闭异常，保留原始构造失败原因
      }
      throw error
    }
  }

  domainVersion(domain: StoreDomain): number {
    return this.domainVersions[domain]
  }

  bumpDomain(domain: StoreDomain): void {
    this.domainVersions[domain] += 1
  }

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
        // 连接已失效时保留原始异常
      }
      this.invalidateReadCaches()
      throw error
    } finally {
      this.transactionDepth = 0
    }
  }

  invalidateReadCaches(): void {
    this.settingsCache.clear()
    this.faviconsBySession.clear()
  }

  assertOpen(): void {
    if (this.closed) throw storageUnavailable('browser.db 连接已关闭')
  }

  prepareCached(sql: string): StatementSync {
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

  getRow(sql: string, params: readonly BindValue[] = []): SqlRow | undefined {
    const startedAt = Date.now()
    const row = this.prepareCached(sql).get(...params)
    this.noteSlowQuery(sql, startedAt)
    return row
  }

  allRows(sql: string, params: readonly BindValue[] = []): SqlRow[] {
    const startedAt = Date.now()
    const rows = this.prepareCached(sql).all(...params)
    this.noteSlowQuery(sql, startedAt)
    return rows
  }

  write(sql: string, params: readonly BindValue[], context: string): WriteResult {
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

  writeChanges(sql: string, params: readonly BindValue[], context: string): number {
    return this.write(sql, params, context).changes
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.invalidateReadCaches()
    this.statementCache.clear()
    this.db.close()
  }

  forceCloseOnInitError(): void {
    this.closed = true
    try {
      this.db.close()
    } catch {
      // 忽略关闭异常，保留原始初始化异常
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
}
