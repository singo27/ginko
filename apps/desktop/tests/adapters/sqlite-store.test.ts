/**
 * `SqliteBrowserStore`（`browser.db` SQLite 适配器）契约测试。
 *
 * 覆盖：schema 迁移幂等 / 破坏性迁移备份（失败拒绝升级）/ 会话 CRUD 与
 * `last_active_tab_url` 语义 / 事务回滚与嵌套 savepoint / 墓碑单事务原子性 /
 * FK CASCADE / 各表排序与 JSON 往返 / 约束错误映射。
 *
 * 权威出处：`docs/design/01-browser/session-model.md` §2.2、§3.2；
 * 语义基准：`src/core/store/memory-store.ts`。
 *
 * 运行：`node node_modules/vitest/vitest.mjs run tests/adapters/sqlite-store.test.ts`
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SqliteBrowserStore, isDestructiveMigration } from '../../src/adapters/sqlite-store'
import { MemoryBrowserStore } from '@ginko/browser-core'
import type { BackupFn, SqliteBrowserStoreOptions } from '../../src/adapters/sqlite-store'
import type { ErrorCode } from '@ginko/browser-core'
import { GinkoError } from '@ginko/browser-core'
import {
  FAVICON_MAX_ORIGINS_PER_SESSION,
  newId,
  partitionKeyForSession,
  SCHEMA_VERSION,
  SOFTWARE_PROXY_SETTING_KEY,
} from '@ginko/browser-core'
import { createDefaultSessionPolicy } from '@ginko/browser-core'
import type { Session } from '@ginko/browser-core'
import { statementsForVersion } from '@ginko/browser-core'
import type { SchemaMigration } from '@ginko/browser-core'
import type {
  BookmarkRecord,
  BrowserStore,
  DownloadRecord,
  SessionTombstone,
  WindowSessionRecord,
} from '@ginko/browser-core'
import type { SessionTabStateRecord } from '@ginko/browser-core'

// ── 测试夹具 ──────────────────────────────────────────────────────────────

/** 固定时间戳：迁移 `applied_at` / 备份文件名都以构造入参 `now` 为准。 */
const NOW = 1_000
const SESSION_DATA_DIR = '/var/ginko-fixture/Ginko'

let tempDir = ''
let dbPath = ''
const openedStores: SqliteBrowserStore[] = []

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ginko-sqlite-store-'))
  dbPath = join(tempDir, 'browser.db')
})

afterEach(() => {
  for (const store of openedStores.splice(0)) store.close()
  rmSync(tempDir, { recursive: true, force: true })
})

/** 打开并登记一个 Store（afterEach 统一关闭）。 */
function newStore(options: Partial<SqliteBrowserStoreOptions> = {}): SqliteBrowserStore {
  const store = new SqliteBrowserStore({ dbPath, now: NOW, ...options })
  openedStores.push(store)
  return store
}

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    name: 'A 店 · 甲工作台',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: partitionKeyForSession(id),
    storagePath: `${SESSION_DATA_DIR}/Partitions/session/${id}`,
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: NOW,
    lastUsedAt: NOW,
    pinned: false,
    position: 0,
    ...overrides,
  }
}

function makeTabState(
  id: string,
  sessionId: string,
  overrides: Partial<SessionTabStateRecord> = {},
): SessionTabStateRecord {
  return {
    id,
    sessionId,
    state: 'open',
    url: 'https://fxg.portal-alpha.com/goods',
    title: '甲工作台后台',
    position: 0,
    pinned: false,
    muted: false,
    closedAt: null,
    ...overrides,
  }
}

function makeBookmark(id: string, sessionId: string, overrides: Partial<BookmarkRecord> = {}): BookmarkRecord {
  return {
    id,
    sessionId,
    folder: '',
    title: '后台',
    url: 'https://fxg.portal-alpha.com',
    position: 0,
    createdAt: 100,
    ...overrides,
  }
}

function makeDownload(id: string, sessionId: string, overrides: Partial<DownloadRecord> = {}): DownloadRecord {
  return {
    id,
    sessionId,
    url: 'https://example.com/report.xlsx',
    savePath: '/var/ginko-fixture/Downloads/report.xlsx',
    mimeType: null,
    totalBytes: 2048,
    receivedBytes: 2048,
    state: 'completed',
    startedAt: 100,
    finishedAt: 200,
    ...overrides,
  }
}

function makeWindowSession(
  windowId: string,
  sessionId: string,
  overrides: Partial<WindowSessionRecord> = {},
): WindowSessionRecord {
  return {
    windowId,
    sessionId,
    activeTabId: null,
    geometryJson: '{"x":0,"y":0,"width":1280,"height":800}',
    updatedAt: 100,
    ...overrides,
  }
}

function makeTombstone(session: Session, overrides: Partial<SessionTombstone> = {}): SessionTombstone {
  return {
    sessionId: session.id,
    partitionKey: session.partitionKey,
    storagePath: session.storagePath,
    deletedAt: NOW + 10,
    purgedAt: null,
    ...overrides,
  }
}

// ── 原始连接断言辅助（直接读库验证 user_version / 行数 / 列） ───────────────

function withRawDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

function readUserVersion(): number {
  return withRawDb((db) => {
    const row = db.prepare('PRAGMA user_version').get()
    const value = row?.['user_version']
    return typeof value === 'number' ? value : Number(value)
  })
}

function countRows(table: string): number {
  return withRawDb((db) => {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
    const value = row?.['n']
    return typeof value === 'number' ? value : Number(value)
  })
}

function tableColumns(table: string): string[] {
  return withRawDb((db) =>
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => String(row['name'])),
  )
}

/** 捕获并断言抛出的是指定错误码的 `GinkoError`。 */
function expectGinkoError(run: () => void, code: ErrorCode): GinkoError {
  try {
    run()
  } catch (error) {
    if (!(error instanceof GinkoError)) throw error
    expect(error.code).toBe(code)
    return error
  }
  throw new Error(`预期抛出 GinkoError(${code})，实际未抛错`)
}

/** 与内存实现一致的文本比较（id 均为 ASCII，等价于 SQLite BINARY 排序）。 */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

// ── 迁移测试用 v2 计划（仅测试注入；生产 MIGRATIONS 仍以 schema.ts 为真源） ──

const SQL_V2_ADD_COLUMN = 'ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0'

function migrationPlanToV2(): readonly SchemaMigration[] {
  return [
    { version: 1, statements: statementsForVersion(1) },
    { version: 2, statements: [SQL_V2_ADD_COLUMN] },
  ]
}

function destructiveOverride(): { migrations: readonly SchemaMigration[]; isDestructive: () => boolean } {
  return { migrations: migrationPlanToV2(), isDestructive: () => true }
}

/** 先建一个已升级到 v1 且含一条会话的库，供破坏性迁移测试使用。 */
function seedV1Database(): Session {
  const store = new SqliteBrowserStore({
    dbPath,
    now: NOW,
    migrationOverrides: {
      migrations: [{ version: 1, statements: statementsForVersion(1) }],
      isDestructive: () => false,
    },
  })
  openedStores.push(store)
  const session = makeSession(newId('ses', 1))
  store.insertSession(session)
  store.close()
  return session
}

// ── schema 迁移与幂等 ─────────────────────────────────────────────────────

describe('SqliteBrowserStore：schema 迁移与幂等', () => {
  it('初次打开执行 v1 全量 schema，写 user_version 与 schema_migrations', () => {
    const store = newStore()
    expect(store.kind).toBe('sqlite')
    expect(readUserVersion()).toBe(SCHEMA_VERSION)
    expect(store.schemaVersion).toBe(SCHEMA_VERSION)
    expect(store.listSchemaMigrations()).toEqual([
      { version: 1, appliedAt: NOW },
      { version: 2, appliedAt: NOW },
      { version: 3, appliedAt: NOW },
      { version: 4, appliedAt: NOW },
      { version: 5, appliedAt: NOW },
      { version: 6, appliedAt: NOW },
      { version: 7, appliedAt: NOW },
      { version: 8, appliedAt: NOW },
      { version: 9, appliedAt: NOW },
      { version: 10, appliedAt: NOW },
      { version: 11, appliedAt: NOW },
      { version: 12, appliedAt: NOW },
    ])

    // 关键表与索引都已建立（幂等 DDL 全部执行过；v12 起 confirmations 与 decisions 合并为唯一 approvals 表）
    const tables = withRawDb((db) =>
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => String(row['name'])),
    )
    expect(tables).toEqual(
      expect.arrayContaining([
        'app_settings',
        'approvals',
        'bookmark_nodes',
        'bookmarks',
        'downloads',
        'grants',
        'history_entries',
        'maintenance_state',
        'pairings',
        'proxy_profiles',
        'saved_credentials',
        'schema_migrations',
        'session_tabs_state',
        'session_tombstones',
        'sessions',
        'site_favicons',
        'window_sessions',
      ]),
    )
    expect(tables).not.toContain('confirmations')
    expect(tables).not.toContain('decisions')
    expect(store.listSessions()).toEqual([])
  })

  it('重复 open 与重复 ensureSchema 幂等（user_version 与迁移行数不变）', () => {
    const first = newStore({ now: 1_000 })
    first.ensureSchema()
    expect(first.listSchemaMigrations()).toEqual([
      { version: 1, appliedAt: 1_000 },
      { version: 2, appliedAt: 1_000 },
      { version: 3, appliedAt: 1_000 },
      { version: 4, appliedAt: 1_000 },
      { version: 5, appliedAt: 1_000 },
      { version: 6, appliedAt: 1_000 },
      { version: 7, appliedAt: 1_000 },
      { version: 8, appliedAt: 1_000 },
      { version: 9, appliedAt: 1_000 },
      { version: 10, appliedAt: 1_000 },
      { version: 11, appliedAt: 1_000 },
      { version: 12, appliedAt: 1_000 },
    ])
    first.close()

    const second = newStore({ now: 9_999 })
    second.ensureSchema()
    second.ensureSchema()
    expect(second.schemaVersion).toBe(SCHEMA_VERSION)
    expect(readUserVersion()).toBe(SCHEMA_VERSION)
    // 第二次打开不得重写 applied_at，也不得重复插入迁移行
    expect(second.listSchemaMigrations()).toEqual([
      { version: 1, appliedAt: 1_000 },
      { version: 2, appliedAt: 1_000 },
      { version: 3, appliedAt: 1_000 },
      { version: 4, appliedAt: 1_000 },
      { version: 5, appliedAt: 1_000 },
      { version: 6, appliedAt: 1_000 },
      { version: 7, appliedAt: 1_000 },
      { version: 8, appliedAt: 1_000 },
      { version: 9, appliedAt: 1_000 },
      { version: 10, appliedAt: 1_000 },
      { version: 11, appliedAt: 1_000 },
      { version: 12, appliedAt: 1_000 },
    ])
    expect(countRows('schema_migrations')).toBe(SCHEMA_VERSION)
  })

  it('拒绝打开 user_version 高于程序支持版本的数据库（不静默降级）', () => {
    newStore().close()
    withRawDb((db) => db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`))
    expectGinkoError(() => new SqliteBrowserStore({ dbPath }), 'STAGE_UNAVAILABLE')
  })

  it('迁移语句执行失败时事务回滚，user_version 与迁移记录保持原状', () => {
    const session = seedV1Database()
    const brokenPlan: readonly SchemaMigration[] = [
      { version: 1, statements: statementsForVersion(1) },
      {
        version: 2,
        statements: ['ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0', 'THIS IS NOT SQL'],
      },
    ]
    expectGinkoError(
      () =>
        new SqliteBrowserStore({
          dbPath,
          now: 2_000,
          migrationOverrides: { migrations: brokenPlan, isDestructive: () => false },
        }),
      'STAGE_UNAVAILABLE',
    )
    expect(readUserVersion()).toBe(1)
    expect(countRows('schema_migrations')).toBe(1)
    expect(tableColumns('sessions')).not.toContain('archived')
    expect(newStore().getSession(session.id)).toEqual(session)
  })

  it('isDestructiveMigration 只对登记过的边返回 true', () => {
    expect(isDestructiveMigration(0, 1)).toBe(false)
    expect(isDestructiveMigration(1, 1)).toBe(false)
    // v1→v2 是纯加表，不算破坏性；v2→v3 会删重复历史行，必须备份
    expect(isDestructiveMigration(1, 2)).toBe(false)
    // v3 会删历史重复行，必须先备份
    expect(isDestructiveMigration(2, 3)).toBe(true)
  })
})

// ── 破坏性迁移备份钩子 ────────────────────────────────────────────────────

describe('SqliteBrowserStore：破坏性迁移备份', () => {
  it('备份回调抛错时拒绝升级，schema 与数据保持 v1', () => {
    const session = seedV1Database()
    const backupFn: BackupFn = () => {
      throw new Error('模拟备份磁盘满')
    }
    expectGinkoError(
      () =>
        new SqliteBrowserStore({
          dbPath,
          now: 2_000,
          migrationOverrides: destructiveOverride(),
          backupFn,
        }),
      'STAGE_UNAVAILABLE',
    )
    expect(readUserVersion()).toBe(1)
    expect(countRows('schema_migrations')).toBe(1)
    expect(tableColumns('sessions')).not.toContain('archived')
    // 数据完好：重新以 v1 打开仍能读回会话
    const reopened = newStore()
    expect(reopened.getSession(session.id)).toEqual(session)
  })

  it('备份回调未产出备份文件时拒绝升级', () => {
    seedV1Database()
    expectGinkoError(
      () =>
        new SqliteBrowserStore({
          dbPath,
          now: 2_000,
          migrationOverrides: destructiveOverride(),
          backupFn: () => {
            // 故意什么都不做：适配器必须校验备份产物存在
          },
        }),
      'STAGE_UNAVAILABLE',
    )
    expect(readUserVersion()).toBe(1)
    expect(tableColumns('sessions')).not.toContain('archived')
  })

  it('备份成功后应用新版本，保留既有数据并校验备份目录契约', () => {
    const session = seedV1Database()
    const capturedArgs: { dbPath: string; targetDir: string }[] = []
    const backupFn: BackupFn = (source, targetDir) => {
      capturedArgs.push({ dbPath: source, targetDir })
      writeFileSync(join(targetDir, 'browser-manual-backup.db'), 'backup-artifact')
    }
    const upgraded = newStore({
      now: 2_000,
      migrationOverrides: destructiveOverride(),
      backupFn,
    })
    expect(upgraded.schemaVersion).toBe(2)
    expect(readUserVersion()).toBe(2)
    expect(upgraded.listSchemaMigrations()).toEqual([
      { version: 1, appliedAt: NOW },
      { version: 2, appliedAt: 2_000 },
    ])
    expect(capturedArgs).toEqual([{ dbPath, targetDir: join(tempDir, 'backup') }])
    expect(existsSync(join(tempDir, 'backup', 'browser-manual-backup.db'))).toBe(true)
    expect(tableColumns('sessions')).toContain('archived')
    expect(upgraded.getSession(session.id)).toEqual(session)
  })

  it('未注入 backupFn 时默认把 browser.db 复制到 <dbDir>/backup/', () => {
    const session = seedV1Database()
    const upgraded = newStore({
      now: 2_000,
      migrationOverrides: destructiveOverride(),
    })
    expect(upgraded.schemaVersion).toBe(2)
    const backupPath = join(tempDir, 'backup', 'browser-v1-to-v2-2000.db')
    expect(existsSync(backupPath)).toBe(true)
    expect(readdirSync(join(tempDir, 'backup'))).toEqual(['browser-v1-to-v2-2000.db'])
    // WAL 已 checkpoint：备份副本必须是可独立打开的完整数据库且含升级前数据
    const backupDb = new DatabaseSync(backupPath)
    try {
      const row = backupDb.prepare('SELECT id, name FROM sessions WHERE id = ?').get(session.id)
      expect(row?.['id']).toBe(session.id)
      expect(row?.['name']).toBe(session.name)
      expect(
        backupDb.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'schema_migrations'").get()?.['n'],
      ).toBe(1)
    } finally {
      backupDb.close()
    }
  })

  it('非破坏性迁移不触发备份（isDestructive 由注入点决定）', () => {
    seedV1Database()
    const isDestructive = vi.fn((_from: number, _to: number) => false)
    const backupFn = vi.fn((_source: string, _targetDir: string) => {
      throw new Error('非破坏性迁移不得调用备份')
    })
    const upgraded = newStore({
      now: 2_000,
      migrationOverrides: { migrations: migrationPlanToV2(), isDestructive },
      backupFn,
    })
    expect(upgraded.schemaVersion).toBe(2)
    expect(isDestructive).toHaveBeenCalledWith(1, 2)
    expect(backupFn).not.toHaveBeenCalled()
    expect(existsSync(join(tempDir, 'backup'))).toBe(false)
  })
})

// ── 会话 ──────────────────────────────────────────────────────────────────

describe('SqliteBrowserStore：会话', () => {
  it('insertSession / getSession 往返，重复 id 与 partitionKey 均映射 INVALID_INPUT', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    expect(store.getSession(session.id)).toEqual(session)
    expect(store.getSession(newId('ses', 999))).toBeNull()

    expectGinkoError(() => store.insertSession(session), 'INVALID_INPUT')
    const otherId = newId('ses', 2)
    expectGinkoError(
      () => store.insertSession(makeSession(otherId, { partitionKey: session.partitionKey })),
      'INVALID_INPUT',
    )
    expect(store.listSessions()).toHaveLength(1)
  })

  it('listSessions 按 createdAt 升序、id 升序稳定排序', () => {
    const store = newStore()
    const records = [
      makeSession(newId('ses', 30), { createdAt: 3_000, lastUsedAt: 3_000 }),
      makeSession(newId('ses', 10), { createdAt: 1_000, lastUsedAt: 1_000 }),
      makeSession(newId('ses', 20), { createdAt: 2_000, lastUsedAt: 2_000 }),
    ]
    for (const record of records) store.insertSession(record)
    const expected = [...records]
      .sort((left, right) => left.createdAt - right.createdAt || compareText(left.id, right.id))
      .map((record) => record.id)
    expect(store.listSessions().map((session) => session.id)).toEqual(expected)

    // 同 createdAt 时按 id 升序
    const tieA = makeSession(newId('ses', 40), { createdAt: 5_000 })
    const tieB = makeSession(newId('ses', 41), { createdAt: 5_000 })
    store.insertSession(tieA)
    store.insertSession(tieB)
    const lastTwo = store
      .listSessions()
      .slice(-2)
      .map((session) => session.id)
    expect(lastTwo).toEqual([tieA.id, tieB.id].sort((left, right) => compareText(left, right)))
  })

  it('updateSession 覆盖全部列但不动 last_active_tab_url；缺失会话 NOT_FOUND', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const url = 'https://fxg.portal-alpha.com/goods'
    store.setSessionLastActiveTabUrl(session.id, url)

    const updated: Session = {
      ...session,
      name: '改名后的身份',
      color: 'jade',
      proxy: { mode: 'direct' },
      lastUsedAt: 5_000,
    }
    store.updateSession(updated)
    expect(store.getSession(session.id)).toEqual(updated)
    expect(store.getSessionLastActiveTabUrl(session.id)).toBe(url)

    expectGinkoError(() => store.updateSession(makeSession(newId('ses', 404))), 'NOT_FOUND')
  })

  it('touchSession 只更新 lastUsedAt；缺失会话 NOT_FOUND', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1), { lastUsedAt: 1_000 })
    store.insertSession(session)
    store.touchSession(session.id, 8_888)
    const after = store.getSession(session.id)
    expect(after?.lastUsedAt).toBe(8_888)
    expect(after).toEqual({ ...session, lastUsedAt: 8_888 })
    expectGinkoError(() => store.touchSession(newId('ses', 404), 1), 'NOT_FOUND')
  })

  it('last_active_tab_url 独立读写、可置 null；缺失会话 NOT_FOUND', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    expect(store.getSessionLastActiveTabUrl(session.id)).toBeNull()
    store.setSessionLastActiveTabUrl(session.id, 'https://fxg.portal-alpha.com')
    expect(store.getSessionLastActiveTabUrl(session.id)).toBe('https://fxg.portal-alpha.com')
    store.setSessionLastActiveTabUrl(session.id, null)
    expect(store.getSessionLastActiveTabUrl(session.id)).toBeNull()

    const missing = newId('ses', 404)
    expectGinkoError(() => store.getSessionLastActiveTabUrl(missing), 'NOT_FOUND')
    expectGinkoError(() => store.setSessionLastActiveTabUrl(missing, 'https://a.com'), 'NOT_FOUND')
  })

  it('JSON 列（proxy / policy）与可选字段严格往返', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 7), {
      accountHint: 'A 店',
      boundPackageId: 'alpha-shop',
      platform: 'compass',
      userAgent: 'Mozilla/5.0 Ginko',
      proxy: {
        mode: 'fixed_servers',
        rules: 'socks5://127.0.0.1:1080',
        bypassList: 'localhost,127.0.0.1',
      },
      health: 'valid',
      healthCheckedAt: 900,
      identityFingerprint: 'shop:42',
      identityEpoch: 2,
      policy: {
        downloads: false,
        evaluate: true,
        devicePermissions: {
          'https://fxg.portal-alpha.com': ['camera', 'clipboard-read'],
        },
      },
    })
    store.insertSession(session)
    expect(store.getSession(session.id)).toEqual(session)
    expect(store.listSessions()).toEqual([session])
  })
})

// ── 事务 ──────────────────────────────────────────────────────────────────

describe('SqliteBrowserStore：事务', () => {
  it('顶层事务抛错回滚，正常路径提交', () => {
    const store = newStore()
    expect(() =>
      store.transaction(() => {
        store.insertSession(makeSession(newId('ses', 1)))
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(store.listSessions()).toHaveLength(0)

    const result = store.transaction(() => {
      const session = makeSession(newId('ses', 2))
      store.insertSession(session)
      return session.id
    })
    expect(store.listSessions().map((session) => session.id)).toEqual([result])
  })

  it('嵌套事务：内层抛错被捕获时只回滚内层，外层照常提交', () => {
    const store = newStore()
    const outer = makeSession(newId('ses', 1))
    const inner = makeSession(newId('ses', 2))
    store.transaction(() => {
      store.insertSession(outer)
      try {
        store.transaction(() => {
          store.insertSession(inner)
          throw new Error('inner-boom')
        })
      } catch (error) {
        expect((error as Error).message).toBe('inner-boom')
      }
    })
    expect(store.listSessions().map((session) => session.id)).toEqual([outer.id])

    // 嵌套成功时两层都提交
    const secondOuter = makeSession(newId('ses', 3))
    const secondInner = makeSession(newId('ses', 4))
    store.transaction(() => {
      store.insertSession(secondOuter)
      store.transaction(() => store.insertSession(secondInner))
    })
    expect(store.listSessions().map((session) => session.id)).toEqual([outer.id, secondOuter.id, secondInner.id])
  })

  it('嵌套事务：内层异常未捕获时整体回滚', () => {
    const store = newStore()
    expectGinkoError(
      () =>
        store.transaction(() => {
          store.insertSession(makeSession(newId('ses', 1)))
          store.transaction(() => {
            store.insertSession(makeSession(newId('ses', 2)))
            throw new GinkoError('INVALID_INPUT', '内层失败')
          })
        }),
      'INVALID_INPUT',
    )
    expect(store.listSessions()).toHaveLength(0)
  })
})

// ── 墓碑与级联删除 ────────────────────────────────────────────────────────

describe('SqliteBrowserStore：墓碑与级联删除', () => {
  it('deleteSessionWithTombstone 单事务级联 tabs/bookmarks/history，保留 downloads', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    const other = makeSession(newId('ses', 2))
    store.insertSession(session)
    store.insertSession(other)
    const tabId = newId('tab', 1)
    store.replaceSessionTabsState(session.id, [makeTabState(tabId, session.id)])
    const bookmarkId = newId('bm', 1)
    store.insertBookmark(makeBookmark(bookmarkId, session.id))
    store.insertBookmark(makeBookmark(newId('bm', 2), other.id))
    store.insertHistoryEntry({
      sessionId: session.id,
      url: 'https://fxg.portal-alpha.com',
      title: '甲工作台',
      visitedAt: 100,
    })
    const downloadId = newId('dl', 1)
    store.upsertDownload(makeDownload(downloadId, session.id))
    store.upsertWindowSession({
      ...makeWindowSession(newId('win', 1), session.id),
      contentJson: JSON.stringify({ kind: 'settings', section: 'pairing' }),
    })
    expect(store.listWindowSessions()[0]?.contentJson).toBe(JSON.stringify({ kind: 'settings', section: 'pairing' }))
    expect(countRows('session_tabs_state')).toBe(1)
    expect(countRows('bookmarks')).toBe(2)
    expect(countRows('history_entries')).toBe(1)
    expect(countRows('downloads')).toBe(1)
    expect(countRows('window_sessions')).toBe(1)

    const tombstone = makeTombstone(session)
    store.deleteSessionWithTombstone(session.id, tombstone)

    expect(store.getSession(session.id)).toBeNull()
    expect(store.listSessionTabsState(session.id)).toEqual([])
    expect(store.listBookmarks(session.id)).toEqual([])
    expect(store.searchHistory({ sessionId: session.id })).toEqual([])
    expect(store.listWindowSessions()).toEqual([])
    // downloads 明确不级联：会话删除后仍可审计溯源
    expect(store.listDownloads(session.id)).toHaveLength(1)
    expect(store.getDownload(downloadId)?.sessionId).toBe(session.id)
    // 其他会话的数据不受影响
    expect(store.getSession(other.id)).toEqual(other)
    expect(store.listBookmarks(other.id)).toHaveLength(1)
    expect(store.getTombstone(session.id)).toEqual(tombstone)
    expect(store.listPendingTombstones()).toEqual([tombstone])
    // 行级 FK CASCADE 之后数据库里确实没有残留子行
    expect(countRows('session_tabs_state')).toBe(0)
    expect(countRows('history_entries')).toBe(0)
    expect(countRows('downloads')).toBe(1)
  })

  it('墓碑写入冲突时回滚：不得留下已删会话（原子性）', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    store.insertBookmark(makeBookmark(newId('bm', 1), session.id))
    store.replaceSessionTabsState(session.id, [makeTabState(newId('tab', 1), session.id)])
    // 预先占住同一 sessionId 的墓碑，使删除事务里的墓碑插入必然冲突
    store.insertTombstone(makeTombstone(session, { deletedAt: 1 }))

    expectGinkoError(() => store.deleteSessionWithTombstone(session.id, makeTombstone(session)), 'INVALID_INPUT')
    // 整个事务回滚：会话及其子表行都还在，墓碑也没有第二行
    expect(store.getSession(session.id)).toEqual(session)
    expect(store.listSessionTabsState(session.id)).toHaveLength(1)
    expect(store.listBookmarks(session.id)).toHaveLength(1)
    expect(countRows('session_tombstones')).toBe(1)
  })

  it('墓碑 sessionId 不一致 / 待删会话不存在时拒绝且无副作用', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    expectGinkoError(
      () =>
        store.deleteSessionWithTombstone(
          session.id,
          makeTombstone(session, {
            sessionId: newId('ses', 2),
          }),
        ),
      'INVALID_INPUT',
    )
    expect(store.getSession(session.id)).toEqual(session)

    const missing = makeSession(newId('ses', 404))
    expectGinkoError(() => store.deleteSessionWithTombstone(missing.id, makeTombstone(missing)), 'NOT_FOUND')
    expect(store.getTombstone(missing.id)).toBeNull()
  })

  it('墓碑 CRUD、排序与 markTombstonePurged 语义', () => {
    const store = newStore()
    const first = makeSession(newId('ses', 1))
    const second = makeSession(newId('ses', 2))
    const late = makeTombstone(first, { deletedAt: 500 })
    const early = makeTombstone(second, { deletedAt: 100 })
    store.insertTombstone(late)
    store.insertTombstone(early)

    expect(store.getTombstone(first.id)).toEqual(late)
    expect(store.getTombstone(newId('ses', 404))).toBeNull()
    const expectedOrder = [early, late].sort(
      (left, right) => left.deletedAt - right.deletedAt || compareText(left.sessionId, right.sessionId),
    )
    expect(store.listPendingTombstones()).toEqual(expectedOrder)
    expect(store.listTombstones()).toEqual(expectedOrder)

    store.markTombstonePurged(early.sessionId, 900)
    expect(store.listPendingTombstones()).toEqual([late])
    expect(store.listTombstones()).toHaveLength(2)
    expect(store.getTombstone(early.sessionId)?.purgedAt).toBe(900)
    expectGinkoError(() => store.markTombstonePurged(newId('ses', 404), 1), 'NOT_FOUND')
  })

  it('墓碑重复 sessionId / 重复 partitionKey 映射 INVALID_INPUT', () => {
    const store = newStore()
    const first = makeSession(newId('ses', 1))
    const second = makeSession(newId('ses', 2))
    store.insertTombstone(makeTombstone(first))
    expectGinkoError(() => store.insertTombstone(makeTombstone(first)), 'INVALID_INPUT')
    expectGinkoError(
      () => store.insertTombstone(makeTombstone(second, { partitionKey: first.partitionKey })),
      'INVALID_INPUT',
    )
  })
})

// ── 标签栈 ────────────────────────────────────────────────────────────────

describe('SqliteBrowserStore：标签栈', () => {
  it('replaceSessionTabsState 原子替换并按 position 升序 / state 过滤', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const recent = makeTabState(newId('tab', 1), session.id, {
      state: 'recently_closed',
      position: 2,
      closedAt: 400,
    })
    const third = makeTabState(newId('tab', 2), session.id, { position: 2 })
    const first = makeTabState(newId('tab', 3), session.id, { position: 0, pinned: true })
    store.replaceSessionTabsState(session.id, [recent, third, first])
    const expected = [first, recent, third]
    expect(store.listSessionTabsState(session.id).map((record) => record.id)).toEqual(
      expected
        .sort((left, right) => left.position - right.position || compareText(left.id, right.id))
        .map((record) => record.id),
    )
    expect(store.listSessionTabsState(session.id, 'open')).toEqual([first, third])
    expect(store.listSessionTabsState(session.id, 'recently_closed')).toEqual([recent])

    // 整份替换：旧快照里未出现在新集合中的行会被删除
    store.replaceSessionTabsState(session.id, [third])
    expect(store.listSessionTabsState(session.id)).toEqual([third])
  })

  it('replace 校验 sessionId 不一致时整体回滚（旧快照保持）', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const original = makeTabState(newId('tab', 1), session.id)
    store.replaceSessionTabsState(session.id, [original])

    expectGinkoError(
      () =>
        store.replaceSessionTabsState(session.id, [
          makeTabState(newId('tab', 2), session.id),
          makeTabState(newId('tab', 3), newId('ses', 2)),
          makeTabState(newId('tab', 4), session.id),
        ]),
      'INVALID_INPUT',
    )
    expect(store.listSessionTabsState(session.id)).toEqual([original])
  })

  it('upsertSessionTabState 按 id 覆盖整行；deleteSessionTabState 只删本会话', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    const other = makeSession(newId('ses', 2))
    store.insertSession(session)
    store.insertSession(other)
    const id = newId('tab', 1)
    store.upsertSessionTabState(makeTabState(id, session.id, { title: '旧标题' }))
    store.upsertSessionTabState(makeTabState(id, session.id, { title: '新标题', position: 3, pinned: true }))
    expect(store.listSessionTabsState(session.id)).toEqual([
      makeTabState(id, session.id, { title: '新标题', position: 3, pinned: true }),
    ])

    store.upsertSessionTabState(makeTabState(newId('tab', 2), other.id))
    store.deleteSessionTabState(session.id)
    expect(store.listSessionTabsState(session.id)).toEqual([])
    expect(store.listSessionTabsState(other.id)).toHaveLength(1)
  })

  it('pinned / muted / closedAt 列往返', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const record = makeTabState(newId('tab', 1), session.id, {
      pinned: true,
      muted: true,
      closedAt: 1_234,
      state: 'recently_closed',
    })
    store.replaceSessionTabsState(session.id, [record])
    expect(store.listSessionTabsState(session.id)).toEqual([record])
  })
})

// ── 书签 ──────────────────────────────────────────────────────────────────

describe('SqliteBrowserStore：书签', () => {
  it('排序：folder 升序 → position 升序 → createdAt 升序；URL 列表顺序一致', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const records = [
      makeBookmark(newId('bm', 1), session.id, { folder: 'tools', position: 0, createdAt: 300 }),
      makeBookmark(newId('bm', 2), session.id, { folder: '', position: 2, createdAt: 100 }),
      makeBookmark(newId('bm', 3), session.id, { folder: '', position: 0, createdAt: 200 }),
      makeBookmark(newId('bm', 4), session.id, { folder: '', position: 0, createdAt: 100 }),
    ]
    for (const record of records) store.insertBookmark(record)
    const expected = [...records].sort(
      (left, right) =>
        compareText(left.folder, right.folder) ||
        left.position - right.position ||
        left.createdAt - right.createdAt ||
        compareText(left.id, right.id),
    )
    expect(store.listBookmarks(session.id).map((bookmark) => bookmark.id)).toEqual(
      expected.map((bookmark) => bookmark.id),
    )
    expect(store.listBookmarkUrls(session.id)).toEqual(expected.map((bookmark) => bookmark.url))
    const first = expected[0]
    expect(first).toBeDefined()
    if (first === undefined) return
    expect(store.getBookmark(first.id)).toEqual(first)
    expect(store.getBookmark(newId('bm', 404))).toBeNull()
  })

  it('重复 id 冲突 / 删除与清空计数 / 会话隔离', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    const other = makeSession(newId('ses', 2))
    store.insertSession(session)
    store.insertSession(other)
    const bookmark = makeBookmark(newId('bm', 1), session.id)
    store.insertBookmark(bookmark)
    expectGinkoError(() => store.insertBookmark(bookmark), 'INVALID_INPUT')

    store.insertBookmark(makeBookmark(newId('bm', 2), session.id))
    store.insertBookmark(makeBookmark(newId('bm', 3), other.id))
    expect(store.deleteBookmark(bookmark.id)).toBe(true)
    expect(store.deleteBookmark(bookmark.id)).toBe(false)
    expect(store.clearBookmarks(session.id)).toBe(1)
    expect(store.clearBookmarks(session.id)).toBe(0)
    expect(store.listBookmarks(other.id)).toHaveLength(1)
  })
})

// ── 历史 ──────────────────────────────────────────────────────────────────

describe('SqliteBrowserStore：历史', () => {
  it('insertHistoryEntry 返回自增 id；搜索新的在前（visitedAt DESC, id DESC）', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const older = store.insertHistoryEntry({
      sessionId: session.id,
      url: 'https://a.example/old',
      title: '旧',
      visitedAt: 100,
    })
    const newer = store.insertHistoryEntry({
      sessionId: session.id,
      url: 'https://a.example/new',
      title: '新',
      visitedAt: 300,
    })
    const sameTime = store.insertHistoryEntry({
      sessionId: session.id,
      url: 'https://a.example/tie',
      title: '同时',
      visitedAt: 300,
    })
    expect(newer).toBeGreaterThan(older)
    expect(sameTime).toBeGreaterThan(newer)
    expect(store.searchHistory({ sessionId: session.id }).map((entry) => entry.id)).toEqual([sameTime, newer, older])
  })

  it('搜索支持 url/title 大小写不敏感子串、fromTs 过滤与 limit 夹取', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const entries = [
      { url: 'https://FXG.Portal-Alpha.com/GOODS', title: '甲工作台后台', visitedAt: 100 },
      { url: 'https://example.com/report', title: '报表下载', visitedAt: 200 },
      { url: 'https://fxg.portal-alpha.com/orders', title: '订单管理', visitedAt: 300 },
      { url: 'https://other.example/', title: 'OTHER', visitedAt: 400 },
    ]
    for (const entry of entries) store.insertHistoryEntry({ sessionId: session.id, ...entry })

    // url 子串 + 大小写不敏感
    expect(
      store.searchHistory({ sessionId: session.id, query: 'fxg.portal-alpha' }).map((entry) => entry.visitedAt),
    ).toEqual([300, 100])
    // title 子串
    expect(store.searchHistory({ sessionId: session.id, query: '报表' }).map((entry) => entry.visitedAt)).toEqual([200])
    // 大小写不敏感（title）
    expect(store.searchHistory({ sessionId: session.id, query: 'other' }).map((entry) => entry.visitedAt)).toEqual([
      400,
    ])
    // 首尾空白被裁剪；纯空白视为无关键字
    expect(store.searchHistory({ sessionId: session.id, query: '  ' })).toHaveLength(4)
    // fromTs 含起点
    expect(store.searchHistory({ sessionId: session.id, fromTs: 300 }).map((entry) => entry.visitedAt)).toEqual([
      400, 300,
    ])
    // limit 夹取（0 → 1，超上限收敛到 1000 不影响本用例）
    expect(store.searchHistory({ sessionId: session.id, limit: 0 })).toHaveLength(1)
    expect(store.searchHistory({ sessionId: session.id, limit: 2 })).toHaveLength(2)
    const page = store.searchHistory({ sessionId: session.id, limit: 10 })
    expect(page.length).toBeGreaterThan(1)
    const older = store.searchHistory({ sessionId: session.id, limit: 10, beforeTs: page[0]!.visitedAt })
    expect(older.every((entry) => entry.visitedAt < page[0]!.visitedAt)).toBe(true)
    // 默认排序：新的在前
    expect(store.searchHistory({ sessionId: session.id }).map((entry) => entry.visitedAt)).toEqual([400, 300, 200, 100])
  })

  it('clearHistory 支持全清与「fromTs 之后」清理，并返回删除条数', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    const other = makeSession(newId('ses', 2))
    store.insertSession(session)
    store.insertSession(other)
    for (const visitedAt of [100, 200, 300]) {
      store.insertHistoryEntry({
        sessionId: session.id,
        url: `https://a.example/${visitedAt}`,
        title: String(visitedAt),
        visitedAt,
      })
    }
    store.insertHistoryEntry({
      sessionId: other.id,
      url: 'https://b.example/',
      title: 'b',
      visitedAt: 150,
    })
    expect(store.clearHistory(session.id, 301)).toBe(0)
    expect(store.clearHistory(session.id, 200)).toBe(2)
    expect(store.searchHistory({ sessionId: session.id }).map((entry) => entry.visitedAt)).toEqual([100])
    expect(store.searchHistory({ sessionId: other.id })).toHaveLength(1)
    // fromTs=0 按 visited_at >= 0 匹配全部非负毫秒时间戳
    expect(store.clearHistory(session.id, 0)).toBe(1)
    expect(store.searchHistory({ sessionId: session.id })).toEqual([])
    expect(store.clearHistory(session.id)).toBe(0)
    expect(store.searchHistory({ sessionId: other.id })).toHaveLength(1)
  })
})

// ── 下载 ──────────────────────────────────────────────────────────────────

describe('SqliteBrowserStore：下载', () => {
  it('upsert / get / 排序（startedAt DESC, id ASC）与 mimeType NULL 往返', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const running = makeDownload(newId('dl', 1), session.id, {
      state: 'progressing',
      startedAt: 500,
      finishedAt: null,
      mimeType: 'application/pdf',
      receivedBytes: 128,
    })
    const old = makeDownload(newId('dl', 2), session.id, { startedAt: 100 })
    store.upsertDownload(running)
    store.upsertDownload(old)
    expect(store.getDownload(running.id)).toEqual(running)
    expect(store.listDownloads(session.id).map((record) => record.id)).toEqual(
      [old, running]
        .sort((left, right) => right.startedAt - left.startedAt || compareText(left.id, right.id))
        .map((record) => record.id),
    )

    const completed = { ...running, state: 'completed' as const, receivedBytes: 2_048, finishedAt: 900 }
    store.upsertDownload(completed)
    expect(store.getDownload(running.id)).toEqual(completed)
    expect(countRows('downloads')).toBe(2)
    expect(store.getDownload(newId('dl', 404))).toBeNull()
  })
})

// ── 设置与维护游标 ────────────────────────────────────────────────────────

describe('SqliteBrowserStore：代理配置池（v4）', () => {
  it('v3 库升级到 v4 时建 proxy_profiles，且无用户名/密码列', () => {
    const raw = new DatabaseSync(dbPath)
    try {
      for (const statement of statementsForVersion(1)) raw.exec(statement)
      for (const statement of statementsForVersion(2)) raw.exec(statement)
      raw.exec('PRAGMA user_version = 3')
    } finally {
      raw.close()
    }
    const store = newStore()
    expect(store.schemaVersion).toBe(SCHEMA_VERSION)
    expect(store.listSchemaMigrations().map((row) => row.version)).toContain(4)
    const columns = tableColumns('proxy_profiles')
    expect(columns).toEqual(
      expect.arrayContaining([
        'id',
        'name',
        'protocol',
        'host',
        'port',
        'bypass_list',
        'has_credential',
        'created_at',
        'updated_at',
      ]),
    )
    expect(columns).not.toContain('username')
    expect(columns).not.toContain('password')
  })

  it('CRUD 往返，has_credential 默认 0，可经 patch 置位', () => {
    const store = newStore()
    const created = store.createProxyProfile(
      { name: '机场', protocol: 'https', host: '127.0.0.1', port: 7890, bypassList: 'localhost' },
      1_000,
    )
    expect(created.id.startsWith('pxp_')).toBe(true)
    expect(created.hasCredential).toBe(false)
    expect(store.getProxyProfile(created.id)).toEqual(created)
    const updated = store.updateProxyProfile(created.id, { name: '新名', host: '10.0.0.2', port: 1080 }, 2_000)
    expect(updated).toMatchObject({ name: '新名', host: '10.0.0.2', port: 1080, hasCredential: false })
    const flagged = store.updateProxyProfile(created.id, { hasCredential: true }, 3_000)
    expect(flagged.hasCredential).toBe(true)
    expect(store.getProxyProfile(created.id)?.hasCredential).toBe(true)
    store.deleteProxyProfile(created.id)
    expect(store.getProxyProfile(created.id)).toBeNull()
  })

  it('被会话或软件默认引用时删除失败，不级联改成 direct', () => {
    const store = newStore()
    const profile = store.createProxyProfile(
      { name: '被引用', protocol: 'socks5', host: '127.0.0.1', port: 1080 },
      1_000,
    )
    const session = makeSession(newId('ses', 1), { proxy: { mode: 'profile', profileId: profile.id } })
    store.insertSession(session)
    expectGinkoError(() => store.deleteProxyProfile(profile.id), 'INVALID_INPUT')
    expect(store.getSession(session.id)?.proxy).toEqual({ mode: 'profile', profileId: profile.id })
    store.updateSession({ ...session, proxy: { mode: 'direct' } })
    store.setSetting(SOFTWARE_PROXY_SETTING_KEY, { mode: 'profile', profileId: profile.id }, 2_000)
    expectGinkoError(() => store.deleteProxyProfile(profile.id), 'INVALID_INPUT')
    expect(store.getProxyProfile(profile.id)?.id).toBe(profile.id)
  })
})

describe('SqliteBrowserStore：设置与维护游标', () => {
  it('app_settings：JSON 往返、排序、更新、删除与 undefined 拒绝', () => {
    const store = newStore()
    const theme = { mode: 'dark', accent: '#c00', nested: { level: [1, 2, 3] } }
    store.setSetting('ui.theme', theme, 100)
    store.setSetting('a.flag', true, 200)
    store.setSetting('z.null', null, 300)
    expect(store.getSetting('ui.theme')).toEqual(theme)
    expect(store.getSetting('a.flag')).toBe(true)
    expect(store.getSetting('z.null')).toBeNull()
    expect(store.getSetting('missing.key')).toBeNull()

    store.setSetting('a.flag', false, 400)
    expect(store.getSetting('a.flag')).toBe(false)
    const settings = store.listSettings()
    expect(settings.map((record) => record.key)).toEqual(['a.flag', 'ui.theme', 'z.null'])
    expect(settings.find((record) => record.key === 'a.flag')?.updatedAt).toBe(400)

    expect(store.deleteSetting('a.flag')).toBe(true)
    expect(store.deleteSetting('a.flag')).toBe(false)
    expect(store.listSettings().map((record) => record.key)).toEqual(['ui.theme', 'z.null'])
    expectGinkoError(() => store.setSetting('bad', undefined, 1), 'INVALID_INPUT')
  })

  it('maintenance_state：JSON 往返、覆盖与 undefined 拒绝', () => {
    const store = newStore()
    expect(store.getMaintenanceState('audit.media.cursor')).toBeNull()
    store.setMaintenanceState('audit.media.cursor', { day: '2026-11-16', cursor: 42 }, 100)
    expect(store.getMaintenanceState('audit.media.cursor')).toEqual({
      day: '2026-11-16',
      cursor: 42,
    })
    store.setMaintenanceState('audit.media.cursor', { day: '2026-11-17', cursor: 0 }, 200)
    expect(store.getMaintenanceState('audit.media.cursor')).toEqual({
      day: '2026-11-17',
      cursor: 0,
    })
    store.setMaintenanceState('system.projection.cursor', null, 300)
    expect(store.getMaintenanceState('system.projection.cursor')).toBeNull()
    expectGinkoError(() => store.setMaintenanceState('bad', undefined, 1), 'INVALID_INPUT')
  })
})

// ── 窗口恢复 ──────────────────────────────────────────────────────────────

describe('SqliteBrowserStore：窗口恢复', () => {
  it('窗口恢复 upsert / 排序（updatedAt DESC, windowId ASC）/ 两种删除', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    const other = makeSession(newId('ses', 2))
    store.insertSession(session)
    store.insertSession(other)
    const older = makeWindowSession(newId('win', 1), session.id, { updatedAt: 100 })
    const newer = makeWindowSession(newId('win', 2), session.id, {
      updatedAt: 300,
      activeTabId: newId('tab', 1),
    })
    store.upsertWindowSession(older)
    store.upsertWindowSession(newer)
    expect(store.listWindowSessions().map((record) => record.windowId)).toEqual(
      [older, newer]
        .sort((left, right) => right.updatedAt - left.updatedAt || compareText(left.windowId, right.windowId))
        .map((record) => record.windowId),
    )

    store.upsertWindowSession({ ...older, activeTabId: newId('tab', 2), updatedAt: 500 })
    expect(store.listWindowSessions()[0]?.windowId).toBe(older.windowId)
    expect(store.listWindowSessions()[0]?.activeTabId).not.toBeNull()

    store.upsertWindowSession(makeWindowSession(newId('win', 3), other.id))
    expect(store.deleteWindowSessionsBySession(session.id)).toBe(2)
    expect(store.listWindowSessions()).toHaveLength(1)
    const remaining = store.listWindowSessions()[0]
    expect(remaining?.sessionId).toBe(other.id)
    expect(store.deleteWindowSession(remaining?.windowId ?? '')).toBe(true)
    expect(store.deleteWindowSession(remaining?.windowId ?? '')).toBe(false)
  })
})

// ── 约束与生命周期 ────────────────────────────────────────────────────────

describe('SqliteBrowserStore：约束与生命周期', () => {
  it('FK 约束：为不存在的会话写子表行映射 INVALID_INPUT（连接 foreign_keys=ON）', () => {
    const store = newStore()
    const ghost = newId('ses', 404)
    expectGinkoError(() => store.insertBookmark(makeBookmark(newId('bm', 1), ghost)), 'INVALID_INPUT')
    expectGinkoError(
      () =>
        store.insertHistoryEntry({
          sessionId: ghost,
          url: 'https://a.example/',
          title: 'x',
          visitedAt: 1,
        }),
      'INVALID_INPUT',
    )
    expectGinkoError(
      () => store.replaceSessionTabsState(ghost, [makeTabState(newId('tab', 1), ghost)]),
      'INVALID_INPUT',
    )
    expect(store.listSessions()).toEqual([])
  })

  it('close 幂等；关闭后事务调用抛 STAGE_UNAVAILABLE', () => {
    const store = newStore()
    store.close()
    store.close()
    expectGinkoError(() => store.transaction(() => 1), 'STAGE_UNAVAILABLE')
    expectGinkoError(() => store.ensureSchema(), 'STAGE_UNAVAILABLE')
  })
})

// ── 与内存实现语义对齐 ────────────────────────────────────────────────────

/** 历史夹具行（含期望自增 id）。 */
type ParityHistoryEntry = {
  id: number
  sessionId: string
  url: string
  title: string
  visitedAt: number
}

/** 两个实现共享的确定性夹具（id / 时间戳固定，避免随机 id 造成假差异）。 */
function buildParityFixture(): {
  sessionIds: readonly string[]
  sessions: readonly Session[]
  tabsA: readonly SessionTabStateRecord[]
  tabUpsertB: SessionTabStateRecord
  bookmarks: readonly BookmarkRecord[]
  historyEntries: readonly ParityHistoryEntry[]
  downloads: readonly DownloadRecord[]
  windows: readonly WindowSessionRecord[]
} {
  const first = newId('ses', 1)
  const second = newId('ses', 2)
  return {
    sessionIds: [first, second],
    sessions: [makeSession(first), makeSession(second)],
    tabsA: [
      makeTabState(newId('tab', 1), first, { position: 1 }),
      makeTabState(newId('tab', 2), first, { state: 'recently_closed', position: 0, closedAt: 500 }),
    ],
    tabUpsertB: makeTabState(newId('tab', 3), second, { title: 'upsert', pinned: true }),
    bookmarks: [
      makeBookmark(newId('bm', 1), first, { folder: 'z', position: 0 }),
      makeBookmark(newId('bm', 2), first, { folder: '', position: 1 }),
      makeBookmark(newId('bm', 3), second, { position: 0 }),
    ],
    historyEntries: [
      {
        id: 1,
        sessionId: first,
        url: 'https://FXG.Portal-Alpha.com/goods',
        title: '甲工作台',
        visitedAt: 100,
      },
      {
        id: 2,
        sessionId: first,
        url: 'https://fxg.portal-alpha.com/orders',
        title: '订单',
        visitedAt: 200,
      },
      {
        id: 3,
        sessionId: second,
        url: 'https://example.com/',
        title: 'other',
        visitedAt: 150,
      },
    ],
    downloads: [
      makeDownload(newId('dl', 1), first, { startedAt: 300, mimeType: 'application/pdf' }),
      makeDownload(newId('dl', 2), second, {
        startedAt: 100,
        finishedAt: null,
        state: 'progressing',
      }),
    ],
    windows: [
      makeWindowSession(newId('win', 1), first, { updatedAt: 100 }),
      makeWindowSession(newId('win', 2), second, {
        updatedAt: 200,
        activeTabId: newId('tab', 9),
      }),
    ],
  }
}

/** 同一操作序列在两个实现上产生的可观察状态（迁移记录除外，applied_at 来源不同）。 */
function collectParityState(store: BrowserStore, fixture: ReturnType<typeof buildParityFixture>): unknown {
  const { sessionIds } = fixture
  return {
    sessions: store.listSessions(),
    lastActive: sessionIds.map((sessionId) =>
      store.getSession(sessionId) === null ? null : store.getSessionLastActiveTabUrl(sessionId),
    ),
    tabs: sessionIds.map((sessionId) => store.listSessionTabsState(sessionId)),
    openTabs: sessionIds.map((sessionId) => store.listSessionTabsState(sessionId, 'open')),
    bookmarks: sessionIds.map((sessionId) => store.listBookmarks(sessionId)),
    bookmarkUrls: sessionIds.map((sessionId) => store.listBookmarkUrls(sessionId)),
    history: sessionIds.map((sessionId) => store.searchHistory({ sessionId })),
    filteredHistory: sessionIds.map((sessionId) =>
      store.searchHistory({ sessionId, query: 'FXG', limit: 2, fromTs: 150 }),
    ),
    downloads: sessionIds.map((sessionId) => store.listDownloads(sessionId)),
    windows: store.listWindowSessions(),
    tombstones: store.listTombstones(),
    pendingTombstones: store.listPendingTombstones(),
    settings: store.listSettings(),
    proxyProfiles: store.listProxyProfiles(),
    maintenance: store.getMaintenanceState('cursor'),
  }
}

/** 在两个 Store 上执行同一套操作。 */
function exerciseParityStore(store: BrowserStore, fixture: ReturnType<typeof buildParityFixture>): void {
  const [first, second] = fixture.sessionIds
  if (first === undefined || second === undefined) throw new Error('夹具缺少会话 id')
  for (const session of fixture.sessions) store.insertSession(session)
  store.setSessionLastActiveTabUrl(first, 'https://fxg.portal-alpha.com')
  store.touchSession(second, 7_000)
  store.replaceSessionTabsState(first, fixture.tabsA)
  store.upsertSessionTabState(fixture.tabUpsertB)
  for (const bookmark of fixture.bookmarks) store.insertBookmark(bookmark)
  for (const entry of fixture.historyEntries) {
    const id = store.insertHistoryEntry({
      sessionId: entry.sessionId,
      url: entry.url,
      title: entry.title,
      visitedAt: entry.visitedAt,
    })
    expect(id).toBe(entry.id)
  }
  for (const download of fixture.downloads) store.upsertDownload(download)
  for (const window of fixture.windows) store.upsertWindowSession(window)
  store.setSetting('ui.theme', { mode: 'dark', accents: ['crimson', 'jade'] }, 100)
  store.setSetting('a.flag', null, 200)
  store.setMaintenanceState('cursor', { day: '2026-11-16', cursor: 7 }, 300)
}

describe('SqliteBrowserStore：与 MemoryBrowserStore 语义对齐', () => {
  it('同一操作序列下两个实现的可观察状态逐字段一致', () => {
    const fixture = buildParityFixture()
    const memory = new MemoryBrowserStore()
    const sqlite = newStore()
    exerciseParityStore(memory, fixture)
    exerciseParityStore(sqlite, fixture)
    expect(collectParityState(sqlite, fixture)).toEqual(collectParityState(memory, fixture))
    expect(sqlite.listSchemaMigrations()).toHaveLength(memory.listSchemaMigrations().length)
  })

  it('墓碑删除后两个实现剩余状态一致（downloads 保留、窗口清理）', () => {
    const doomedId = newId('ses', 11)
    const keptId = newId('ses', 12)
    const doomed = makeSession(doomedId)
    const kept = makeSession(keptId)
    const tombstone = makeTombstone(doomed)
    const doomedTabs = [makeTabState(newId('tab', 1), doomedId)]
    const doomedBookmark = makeBookmark(newId('bm', 1), doomedId)
    const doomedHistory = {
      sessionId: doomedId,
      url: 'https://a.example/',
      title: 'a',
      visitedAt: 1,
    }
    const doomedDownload = makeDownload(newId('dl', 1), doomedId)
    const doomedWindow = makeWindowSession(newId('win', 1), doomedId)
    const keptWindow = makeWindowSession(newId('win', 2), keptId)

    const stateAfter = (store: BrowserStore): unknown => ({
      sessions: store.listSessions(),
      doomedTabs: store.listSessionTabsState(doomedId),
      doomedBookmarks: store.listBookmarks(doomedId),
      doomedHistory: store.searchHistory({ sessionId: doomedId }),
      doomedDownloads: store.listDownloads(doomedId),
      windows: store.listWindowSessions(),
      tombstones: store.listTombstones(),
      keptTabs: store.listSessionTabsState(keptId),
    })
    const memory = new MemoryBrowserStore()
    const sqlite = newStore()
    for (const store of [memory, sqlite] as const) {
      store.insertSession(doomed)
      store.insertSession(kept)
      store.replaceSessionTabsState(doomedId, doomedTabs)
      store.insertBookmark(doomedBookmark)
      store.insertHistoryEntry(doomedHistory)
      store.upsertDownload(doomedDownload)
      store.upsertWindowSession(doomedWindow)
      store.upsertWindowSession(keptWindow)
      store.deleteSessionWithTombstone(doomedId, tombstone)
    }
    expect(stateAfter(sqlite)).toEqual(stateAfter(memory))
    // 两个实现都不得留下会话相关子行（downloads 例外），且墓碑 ID 永久禁止复用（I7）
    expect(sqlite.listDownloads(doomedId)).toHaveLength(1)
    expect(sqlite.listWindowSessions()).toEqual([keptWindow])
    expectGinkoError(() => memory.insertSession(doomed), 'INVALID_INPUT')
    expectGinkoError(() => sqlite.insertSession(doomed), 'INVALID_INPUT')
  })

  it('错误语义对齐：重复主键 INVALID_INPUT、缺失行 NOT_FOUND', () => {
    const memory = new MemoryBrowserStore()
    const sqlite = newStore()
    const session = makeSession(newId('ses', 21))
    memory.insertSession(session)
    sqlite.insertSession(session)
    expectGinkoError(() => memory.insertSession(session), 'INVALID_INPUT')
    expectGinkoError(() => sqlite.insertSession(session), 'INVALID_INPUT')
    expectGinkoError(() => memory.updateSession(makeSession(newId('ses', 404))), 'NOT_FOUND')
    expectGinkoError(() => sqlite.updateSession(makeSession(newId('ses', 404))), 'NOT_FOUND')
    expectGinkoError(() => memory.markTombstonePurged(newId('ses', 404), 1), 'NOT_FOUND')
    expectGinkoError(() => sqlite.markTombstonePurged(newId('ses', 404), 1), 'NOT_FOUND')
  })
})

// ── 书签树（schema v2）────────────────────────────────────────────────────

describe('SqliteBrowserStore：书签树', () => {
  it('insertImportedTree / 移动 / 级联删除与跨身份父节点拒绝', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const other = makeSession(newId('ses', 2))
    store.insertSession(other)
    const folderId = newId('bm', 10)
    const urlId = newId('bm', 11)
    expect(
      store.insertImportedTree([
        {
          id: folderId,
          sessionId: session.id,
          parentId: '',
          root: 'toolbar',
          kind: 'folder',
          title: 'CI/CD',
          position: 0,
          createdAt: NOW,
          updatedAt: NOW,
        },
        {
          id: urlId,
          sessionId: session.id,
          parentId: folderId,
          root: 'toolbar',
          kind: 'url',
          title: 'A',
          url: 'https://a.example/',
          position: 0,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ]),
    ).toBe(2)
    expect(store.listBookmarkTree(session.id)).toHaveLength(2)
    const moved = store.moveBookmarkNode(urlId, { parentId: '', root: 'toolbar', position: 0 }, NOW)
    expect(moved.parentId).toBe('')
    expect(store.listBookmarks(session.id)[0]?.folder).toBe('')
    expect(store.removeBookmarkNode(folderId)).toBe(true)
    expect(store.listBookmarkTree(session.id).some((node) => node.id === folderId)).toBe(false)

    const otherFolder = store.createBookmarkFolder({
      sessionId: other.id,
      parentId: '',
      root: 'toolbar',
      kind: 'folder',
      title: 'Y',
    })
    expect(() =>
      store.createBookmarkFolder({
        sessionId: session.id,
        parentId: otherFolder.id,
        root: 'toolbar',
        kind: 'folder',
        title: 'Z',
      }),
    ).toThrow()
  })

  it(':memory: 库遇到破坏性迁移（v2→v3）显式跳过备份并继续升级', () => {
    const events: Array<{ from: number; to: number; memorySkip?: boolean }> = []
    const store = new SqliteBrowserStore({
      dbPath: ':memory:',
      now: NOW,
      onMigration: (info) => events.push(info),
    })
    openedStores.push(store)
    expect(store.schemaVersion).toBe(SCHEMA_VERSION)
    expect(events).toContainEqual({ from: 2, to: 3, memorySkip: true })
  })
})

describe('SqliteBrowserStore：书签树跨根移动', () => {
  it('文件夹移到另一个根时，子孙节点的 root 一并更新（树查询不再丢子树）', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const folderId = newId('bm', 20)
    const childId = newId('bm', 21)
    const urlId = newId('bm', 22)
    store.insertImportedTree([
      {
        id: folderId,
        sessionId: session.id,
        parentId: '',
        root: 'toolbar',
        kind: 'folder',
        title: 'F',
        position: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: childId,
        sessionId: session.id,
        parentId: folderId,
        root: 'toolbar',
        kind: 'folder',
        title: 'G',
        position: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: urlId,
        sessionId: session.id,
        parentId: childId,
        root: 'toolbar',
        kind: 'url',
        title: 'A',
        url: 'https://a.example/',
        position: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ])
    store.moveBookmarkNode(folderId, { parentId: '', root: 'other' }, NOW)
    const otherRoot = store.listBookmarkTree(session.id, 'other')
    expect(otherRoot.map((node) => node.id).sort()).toEqual([folderId, childId, urlId].sort())
    expect(otherRoot.every((node) => node.root === 'other')).toBe(true)
    expect(store.listBookmarkTree(session.id, 'toolbar')).toHaveLength(0)
    // 扁平兼容层的 folder 路径仍完整（不因 root 迁移丢层级）
    expect(store.listBookmarks(session.id)[0]?.folder).toBe('其他书签/F/G')
  })
})

describe('SqliteBrowserStore：历史与下载维护端口', () => {
  it('updateHistoryEntry 只改标题 / 访问时间；isUrlBookmarked 走存在性查询', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 1))
    store.insertSession(session)
    const id = store.insertHistoryEntry({
      sessionId: session.id,
      url: 'https://a.example/',
      title: '旧标题',
      visitedAt: NOW,
    })
    store.updateHistoryEntry(id, { title: '新标题', visitedAt: NOW + 500 })
    const [entry] = store.searchHistory({ sessionId: session.id, limit: 10 })
    expect(entry).toMatchObject({ id, url: 'https://a.example/', title: '新标题', visitedAt: NOW + 500 })
    store.updateHistoryEntry(id, { visitedAt: NOW + 900 })
    expect(store.searchHistory({ sessionId: session.id, limit: 10 })[0]?.title).toBe('新标题')

    expect(store.isUrlBookmarked(session.id, 'https://a.example/')).toBe(false)
    store.insertImportedTree([
      {
        id: newId('bm', 30),
        sessionId: session.id,
        parentId: '',
        root: 'toolbar',
        kind: 'url',
        title: 'A',
        url: 'https://a.example/',
        position: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ])
    expect(store.isUrlBookmarked(session.id, 'https://a.example/')).toBe(true)
    expect(store.isUrlBookmarked(session.id, 'https://b.example/')).toBe(false)
  })

  it('interruptStaleDownloads 只收敛 progressing 记录', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 2))
    store.insertSession(session)
    const base = {
      sessionId: session.id,
      url: 'https://a.example/f.zip',
      savePath: '/tmp/a.zip',
      mimeType: null,
      totalBytes: 100,
      receivedBytes: 10,
      startedAt: NOW,
      finishedAt: null,
    }
    store.upsertDownload({ ...base, id: 'dl_progressing', state: 'progressing' })
    store.upsertDownload({ ...base, id: 'dl_completed', state: 'completed', finishedAt: NOW - 1 })
    expect(store.interruptStaleDownloads(NOW + 1000)).toBe(1)
    expect(store.getDownload('dl_progressing')).toMatchObject({ state: 'interrupted', finishedAt: NOW + 1000 })
    expect(store.getDownload('dl_completed')?.state).toBe('completed')
    expect(store.interruptStaleDownloads(NOW + 2000)).toBe(0)
    // 前一步已把 progressing 收敛为 interrupted，此时两条都可清
    expect(store.clearDownloads(session.id)).toBe(2)
    expect(store.listDownloads(session.id)).toEqual([])
  })
})

describe('SqliteBrowserStore：早期库加列对账', () => {
  it('user_version 已到 v2 但缺 pinned/muted 列时自动补列（不再 no such column）', () => {
    const raw = new DatabaseSync(dbPath)
    try {
      // 先建旧版 session_tabs_state（缺 pinned/muted），再执行 v1 其余建表语句（IF NOT EXISTS 跳过它）
      raw.exec(`CREATE TABLE session_tabs_state (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        state TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        closed_at INTEGER
      )`)
      for (const statement of statementsForVersion(1)) raw.exec(statement)
      for (const statement of statementsForVersion(2)) raw.exec(statement)
      raw.exec('PRAGMA user_version = 2')
    } finally {
      raw.close()
    }
    const store = newStore()
    expect(() => store.listSessionTabsState('ses_missing')).not.toThrow()
    expect(store.listSessionTabsState('ses_missing')).toEqual([])
    // 补列后写入路径可用：pinned / muted 有默认值
    const session = makeSession(newId('ses', 3))
    store.insertSession(session)
    store.upsertSessionTabState({
      id: newId('tabst', 1),
      sessionId: session.id,
      state: 'open',
      url: 'https://a.example/',
      title: 'A',
      position: 0,
      closedAt: null,
    })
    expect(store.listSessionTabsState(session.id)).toMatchObject([{ pinned: false, muted: false }])
  })
})

describe('SqliteBrowserStore：历史访问唯一化（v3）', () => {
  it('v2 库升级到 v3 时先清重复再建唯一索引', () => {
    const raw = new DatabaseSync(dbPath)
    try {
      for (const statement of statementsForVersion(1)) raw.exec(statement)
      for (const statement of statementsForVersion(2)) raw.exec(statement)
      const now = NOW
      const insert = raw.prepare(
        'INSERT INTO history_entries (id, session_id, url, title, visited_at) VALUES (NULL, ?, ?, ?, ?)',
      )
      raw.exec(
        "INSERT INTO sessions (id, name, color, platform, proxy_json, partition_key, storage_path, health, policy_json, created_at, last_used_at) VALUES ('ses_dup', 'A', 'azure', 'generic', '{\"mode\":\"system\"}', 'session:ses_dup', '/tmp/ses_dup', 'unknown', '{}', 1, 1)",
      )
      insert.run('ses_dup', 'https://a.example/', 'A', now)
      insert.run('ses_dup', 'https://a.example/', 'A', now)
      raw.exec('PRAGMA user_version = 2')
    } finally {
      raw.close()
    }
    const store = newStore()
    expect(store.schemaVersion).toBe(SCHEMA_VERSION)
    const entries = store.searchHistory({ sessionId: 'ses_dup', limit: 10 })
    expect(entries).toHaveLength(1)
    // 幂等写入：同 (session, url, visitedAt) 不再新增
    expect(
      store.insertHistoryEntryIfAbsent({
        sessionId: 'ses_dup',
        url: 'https://a.example/',
        title: 'A',
        visitedAt: NOW,
      }),
    ).toBe(0)
    expect(store.searchHistory({ sessionId: 'ses_dup', limit: 10 })).toHaveLength(1)
  })
})

describe('SqliteBrowserStore：历史复合游标', () => {
  it('同毫秒多条时 beforeTs + beforeId 不丢条目', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 4))
    store.insertSession(session)
    const sameTs = NOW + 9_000
    store.insertHistoryEntry({ sessionId: session.id, url: 'https://same.example/1', title: 'S1', visitedAt: sameTs })
    store.insertHistoryEntry({ sessionId: session.id, url: 'https://same.example/2', title: 'S2', visitedAt: sameTs })
    const firstOfSame = store.searchHistory({ sessionId: session.id, limit: 1 })[0]!
    const secondOfSame = store.searchHistory({
      sessionId: session.id,
      limit: 1,
      beforeTs: firstOfSame.visitedAt,
      beforeId: firstOfSame.id,
    })[0]!
    expect(secondOfSame.visitedAt).toBe(sameTs)
    expect(secondOfSame.id).toBeLessThan(firstOfSame.id)
    expect(secondOfSame.url).not.toBe(firstOfSame.url)
  })
})

describe('SqliteBrowserStore：清空下载记录', () => {
  it('只删已结束记录，进行中的下载保留', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 5))
    store.insertSession(session)
    const base = {
      sessionId: session.id,
      url: 'https://a.example/f.zip',
      savePath: '/tmp/a.zip',
      mimeType: null,
      totalBytes: 100,
      receivedBytes: 10,
      startedAt: NOW,
      finishedAt: null,
    }
    store.upsertDownload({ ...base, id: 'dl_active', state: 'progressing' })
    store.upsertDownload({ ...base, id: 'dl_done', state: 'completed', finishedAt: NOW })
    expect(store.clearDownloads(session.id)).toBe(1)
    expect(store.listDownloads(session.id).map((record) => record.id)).toEqual(['dl_active'])
  })
})

describe('SqliteBrowserStore：单条历史删除', () => {
  it('只允许删除属于该身份的记录', () => {
    const store = newStore()
    const session = makeSession(newId('ses', 6))
    const other = makeSession(newId('ses', 7))
    store.insertSession(session)
    store.insertSession(other)
    const id = store.insertHistoryEntry({
      sessionId: session.id,
      url: 'https://a.example/',
      title: 'A',
      visitedAt: NOW,
    })
    expect(store.deleteHistoryEntry(id, other.id)).toBe(false)
    expect(store.searchHistory({ sessionId: session.id, limit: 10 })).toHaveLength(1)
    expect(store.deleteHistoryEntry(id, session.id)).toBe(true)
    expect(store.searchHistory({ sessionId: session.id, limit: 10 })).toEqual([])
    expect(store.deleteHistoryEntry(id, session.id)).toBe(false)
  })
})

describe('SqliteBrowserStore & MemoryBrowserStore：site_favicons', () => {
  it('upsert 返回变更状态、list 支持空/指定/全量、超上限淘汰最旧且墓碑删除级联清理', () => {
    const run = (store: BrowserStore): void => {
      const sesA = makeSession(newId('ses', 80))
      const sesB = makeSession(newId('ses', 81))
      store.insertSession(sesA)
      store.insertSession(sesB)

      const iconA =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
      const iconB = 'data:image/png;base64,AAAA'

      expect(
        store.upsertSiteFavicon({
          sessionId: sesA.id,
          origin: 'https://a.example',
          dataUrl: iconA,
          updatedAt: 100,
        }),
      ).toBe(true)
      expect(
        store.upsertSiteFavicon({
          sessionId: sesA.id,
          origin: 'https://a.example',
          dataUrl: iconA,
          updatedAt: 200,
        }),
      ).toBe(false)
      expect(store.getSiteFavicon(sesA.id, 'https://a.example')).toEqual({
        sessionId: sesA.id,
        origin: 'https://a.example',
        dataUrl: iconA,
        updatedAt: 200,
      })
      expect(
        store.upsertSiteFavicon({
          sessionId: sesA.id,
          origin: 'https://a.example',
          dataUrl: iconB,
          updatedAt: 300,
        }),
      ).toBe(true)
      expect(
        store.upsertSiteFavicon({
          sessionId: sesB.id,
          origin: 'https://a.example',
          dataUrl: iconA,
          updatedAt: 300,
        }),
      ).toBe(true)

      expect(store.listSiteFavicons(sesA.id, [])).toEqual({})
      expect(store.listSiteFavicons(sesA.id, ['https://a.example', 'https://missing.example'])).toEqual({
        'https://a.example': iconB,
      })
      expect(store.listSiteFavicons(sesA.id)).toEqual({ 'https://a.example': iconB })

      for (let idx = 0; idx < FAVICON_MAX_ORIGINS_PER_SESSION + 5; idx += 1) {
        store.upsertSiteFavicon({
          sessionId: sesA.id,
          origin: `https://site-${String(idx).padStart(4, '0')}.example`,
          dataUrl: iconA,
          updatedAt: 1_000 + idx,
        })
      }
      const remaining = store.listSiteFavicons(sesA.id)
      expect(Object.keys(remaining)).toHaveLength(FAVICON_MAX_ORIGINS_PER_SESSION)
      expect(remaining['https://a.example']).toBeUndefined()
      expect(remaining['https://site-0004.example']).toBeUndefined()
      expect(remaining[`https://site-${String(FAVICON_MAX_ORIGINS_PER_SESSION + 4).padStart(4, '0')}.example`]).toBe(
        iconA,
      )

      store.deleteSessionWithTombstone(sesA.id, makeTombstone(sesA))
      expect(store.listSiteFavicons(sesA.id)).toEqual({})
      expect(store.listSiteFavicons(sesB.id)).toEqual({ 'https://a.example': iconA })
    }

    run(new MemoryBrowserStore())
    run(newStore())
  })

  it('upsertSiteFavicon 缺失 sessionId 在双存储均抛 NOT_FOUND，且支持超过 500 站点分片查询', () => {
    const icon =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
    for (const store of [new MemoryBrowserStore(), newStore()]) {
      expectGinkoError(
        () =>
          store.upsertSiteFavicon({
            sessionId: 'ses_missing',
            origin: 'https://missing.example',
            dataUrl: icon,
            updatedAt: 100,
          }),
        'NOT_FOUND',
      )
    }

    const sqlite = newStore()
    const ses = makeSession(newId('ses', 82))
    sqlite.insertSession(ses)
    sqlite.upsertSiteFavicon({ sessionId: ses.id, origin: 'https://a.example', dataUrl: icon, updatedAt: 10 })
    const queryList = Array.from({ length: 550 }, (_, idx) => `https://q-${idx}.example`)
    queryList.push('https://a.example')
    expect(sqlite.listSiteFavicons(ses.id, queryList)).toEqual({ 'https://a.example': icon })
  })

  it('v4 真实旧库升级到 v5 时创建 site_favicons 且幂等保留既有数据', () => {
    const raw = new DatabaseSync(dbPath)
    try {
      for (const version of [1, 2, 3, 4]) {
        for (const statement of statementsForVersion(version)) raw.exec(statement)
      }
      raw.exec('PRAGMA user_version = 4')
    } finally {
      raw.close()
    }
    const store = newStore()
    expect(store.schemaVersion).toBe(SCHEMA_VERSION)
    expect(store.listSchemaMigrations().map((row) => row.version)).toContain(5)
    expect(tableColumns('site_favicons')).toEqual(
      expect.arrayContaining(['session_id', 'origin', 'data_url', 'updated_at']),
    )
    const ses = makeSession(newId('ses', 83))
    store.insertSession(ses)
    const icon =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
    store.upsertSiteFavicon({ sessionId: ses.id, origin: 'https://v4.example', dataUrl: icon, updatedAt: 100 })
    const reopened = newStore()
    expect(reopened.schemaVersion).toBe(SCHEMA_VERSION)
    expect(reopened.listSiteFavicons(ses.id)).toEqual({ 'https://v4.example': icon })
  })

  it('v5 旧库升级到 v6 时幂等补加 pinned/position，并按 last_used_at DESC 回填连续 position', () => {
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        account_hint TEXT,
        platform TEXT NOT NULL DEFAULT 'generic',
        bound_package_id TEXT,
        proxy_json TEXT NOT NULL,
        user_agent TEXT,
        partition_key TEXT NOT NULL UNIQUE,
        storage_path TEXT NOT NULL,
        health TEXT NOT NULL DEFAULT 'unknown',
        health_checked_at INTEGER,
        identity_epoch INTEGER NOT NULL DEFAULT 0,
        identity_fingerprint TEXT,
        policy_json TEXT NOT NULL,
        last_active_tab_url TEXT,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      )`)
      for (const version of [2, 3, 4, 5]) {
        for (const statement of statementsForVersion(version)) raw.exec(statement)
      }
      for (const statement of statementsForVersion(1)) {
        if (!statement.includes('CREATE TABLE IF NOT EXISTS sessions (')) raw.exec(statement)
      }
      const insertOld = raw.prepare(
        `INSERT INTO sessions (id, name, color, platform, proxy_json, partition_key, storage_path, health, policy_json, created_at, last_used_at)
         VALUES (?, ?, 'crimson', 'generic', '{"mode":"system"}', ?, ?, 'unknown', '{"downloads":true,"devicePermissions":{},"evaluate":false}', ?, ?)`,
      )
      const sOldest = newId('ses', 1)
      const sLatest = newId('ses', 2)
      const sMiddle = newId('ses', 3)
      insertOld.run(sOldest, '最久', `session:${sOldest}`, `/tmp/${sOldest}`, 100, 1_000)
      insertOld.run(sLatest, '最近', `session:${sLatest}`, `/tmp/${sLatest}`, 200, 3_000)
      insertOld.run(sMiddle, '居中', `session:${sMiddle}`, `/tmp/${sMiddle}`, 300, 2_000)
      raw.exec('PRAGMA user_version = 5')
    } finally {
      raw.close()
    }

    const store = newStore()
    expect(store.schemaVersion).toBe(SCHEMA_VERSION)
    expect(store.listSchemaMigrations().map((row) => row.version)).toContain(6)
    expect(tableColumns('sessions')).toEqual(expect.arrayContaining(['pinned', 'position']))

    const byName = new Map(store.listSessions().map((item) => [item.name, item]))
    expect(byName.get('最近')).toMatchObject({ pinned: false, position: 0 })
    expect(byName.get('居中')).toMatchObject({ pinned: false, position: 1 })
    expect(byName.get('最久')).toMatchObject({ pinned: false, position: 2 })

    // 再次打开完全幂等，不会重置已修改的 pinned/position
    const latest = byName.get('最近')
    if (latest) store.updateSession({ ...latest, pinned: true, position: 0 })
    const reopened = newStore()
    expect(reopened.getSession(latest?.id ?? '')).toMatchObject({ pinned: true, position: 0 })
  })

  it('pinned 与 position 在 MemoryBrowserStore 与 SqliteBrowserStore 往返一致', () => {
    const run = (store: BrowserStore) => {
      const ses = makeSession(newId('ses', 91), { pinned: true, position: 2 })
      store.insertSession(ses)
      expect(store.getSession(ses.id)).toMatchObject({ pinned: true, position: 2 })
      store.updateSession({ ...ses, pinned: false, position: 4 })
      expect(store.getSession(ses.id)).toMatchObject({ pinned: false, position: 4 })
    }
    run(new MemoryBrowserStore())
    run(newStore())
  })

  it('v6→v7 破坏性迁移触发备份（:memory: 豁免）且既有书签无损保留为 session', () => {
    const raw = new DatabaseSync(dbPath)
    const sesId = newId('ses', 71)
    try {
      for (const version of [1, 2, 3, 4, 5, 6]) {
        for (const statement of statementsForVersion(version)) raw.exec(statement)
      }
      raw
        .prepare(
          `INSERT INTO sessions (id, name, color, platform, proxy_json, partition_key, storage_path, health, policy_json, created_at, last_used_at, pinned, position)
           VALUES (?, '默认', 'crimson', 'generic', '{"mode":"system"}', ?, ?, 'unknown', '{"downloads":true,"devicePermissions":{},"evaluate":false}', 100, 100, 0, 0)`,
        )
        .run(sesId, `session:${sesId}`, `/tmp/${sesId}`)
      raw
        .prepare(
          `INSERT INTO bookmark_nodes (id, session_id, parent_id, root, kind, title, url, position, created_at, updated_at)
           VALUES (?, ?, '', 'toolbar', 'url', '旧书签', 'https://example.com', 0, 100, 100)`,
        )
        .run(newId('bm', 71), sesId)
      raw.exec('PRAGMA user_version = 6')
    } finally {
      raw.close()
    }

    const store = newStore()
    expect(existsSync(join(dbPath, '..', 'backup', `browser-v6-to-v7-${NOW}.db`))).toBe(true)
    expect(store.schemaVersion).toBe(SCHEMA_VERSION)
    const nodes = store.listBookmarkTree(sesId)
    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({ scope: 'session', sessionId: sesId, title: '旧书签' })

    // :memory: 豁免备份
    const memBackups: number[] = []
    const memDb = new SqliteBrowserStore({
      dbPath: ':memory:',
      now: NOW,
      backupFn: () => {
        memBackups.push(1)
      },
    })
    expect(memBackups).toHaveLength(0)
    expect(memDb.schemaVersion).toBe(SCHEMA_VERSION)
    memDb.close()
  })

  it('0023 P1-3：v8 FTS5 trigram 索引支持中英文 URL/标题检索并在增删改与会话级联删除后保持同步', () => {
    const store = newStore()
    const sesId = newId('ses', 91)
    store.insertSession(makeSession(sesId))
    const id1 = store.insertHistoryEntry({
      sessionId: sesId,
      url: 'https://fxg.portal-alpha.com/ffa/morder/order/list',
      title: '示例甲电商订单管理中心',
      visitedAt: 1_000,
    })
    const id2 = store.insertHistoryEntry({
      sessionId: sesId,
      url: 'https://adcenter.portal-alpha.com/ad/report',
      title: '甲投放中心全域推广报表',
      visitedAt: 2_000,
    })

    // >=3 字符中英文走 FTS5 trigram，<3 字符、含 NUL 字节或 2 码点代理对安全回退 instr（零报错零漏查）
    const id3 = store.insertHistoryEntry({
      sessionId: sesId,
      url: 'https://emoji.example.com/shop',
      title: '😀a 表情新品',
      visitedAt: 3_000,
    })
    expect(store.searchHistory({ sessionId: sesId, query: '订单管理' }).map((e) => e.id)).toEqual([id1])
    expect(store.searchHistory({ sessionId: sesId, query: 'adcenter' }).map((e) => e.id)).toEqual([id2])
    expect(store.searchHistory({ sessionId: sesId, query: '示例甲' }).map((e) => e.id)).toEqual([id1])
    expect(store.searchHistory({ sessionId: sesId, query: '😀a' }).map((e) => e.id)).toEqual([id3])
    expect(store.searchHistory({ sessionId: sesId, query: 'a\0b' })).toEqual([])

    // 更新标题后触发器同步 FTS5
    store.updateHistoryEntry(id1, { title: '甲工作台售后工单台' })
    expect(store.searchHistory({ sessionId: sesId, query: '订单管理' })).toEqual([])
    expect(store.searchHistory({ sessionId: sesId, query: '售后工单' }).map((e) => e.id)).toEqual([id1])

    // 删除记录后 FTS5 立即同步
    expect(store.deleteHistoryEntry(id1, sesId)).toBe(true)
    expect(store.searchHistory({ sessionId: sesId, query: '售后工单' })).toEqual([])

    // 书签树增改删同样保持 bookmark_nodes_fts 触发器零报错
    const folder = store.createBookmarkFolder({
      scope: 'session',
      sessionId: sesId,
      parentId: '',
      root: 'toolbar',
      kind: 'folder',
      title: '常用后台',
    })
    store.updateBookmarkNode(folder.id, { title: '店铺后台' }, 3_000)
    expect(store.removeBookmarkNode(folder.id)).toBe(true)
  })

  it('双作用域书签在 MemoryBrowserStore 与 SqliteBrowserStore 行为一致（删会话不伤全局、跨作用域移动子树、全局位置唯一）', () => {
    const run = (store: BrowserStore) => {
      const sesA = makeSession(newId('ses', 81))
      const sesB = makeSession(newId('ses', 82))
      store.insertSession(sesA)
      store.insertSession(sesB)

      const globalFolder = store.createBookmarkFolder({
        scope: 'global',
        sessionId: null,
        parentId: '',
        root: 'toolbar',
        kind: 'folder',
        title: '全局文件夹',
        createdAt: 100,
      })
      expect(globalFolder.scope).toBe('global')
      expect(globalFolder.sessionId).toBeNull()

      store.insertImportedTree([
        {
          id: newId('bm', 82),
          scope: 'global',
          sessionId: null,
          parentId: globalFolder.id,
          root: 'toolbar',
          kind: 'url',
          title: 'Ginko',
          url: 'https://ginko.example/',
          position: 0,
          createdAt: 101,
        },
      ])

      const sesFolder = store.createBookmarkFolder({
        scope: 'session',
        sessionId: sesA.id,
        parentId: '',
        root: 'toolbar',
        kind: 'folder',
        title: '身份文件夹',
        createdAt: 102,
      })
      store.insertImportedTree([
        {
          id: newId('bm', 83),
          scope: 'session',
          sessionId: sesA.id,
          parentId: sesFolder.id,
          root: 'toolbar',
          kind: 'url',
          title: '子链接',
          url: 'https://a.example/',
          position: 0,
          createdAt: 103,
        },
      ])

      // isUrlBookmarked 对全局与身份均可见
      expect(store.isUrlBookmarked(sesB.id, 'https://ginko.example/')).toBe(true)
      expect(store.isUrlBookmarked(sesB.id, 'https://a.example/')).toBe(false)

      // 跨作用域移动整棵子树：sesA -> global
      const moved = store.moveBookmarkNode(
        sesFolder.id,
        { scope: 'global', sessionId: null, parentId: '', root: 'toolbar' },
        200,
      )
      expect(moved.scope).toBe('global')
      expect(moved.sessionId).toBeNull()
      expect(moved.position).toBe(1)
      const globalTree = store.listBookmarkTree({ scope: 'global' })
      expect(globalTree.map((n) => n.title).sort()).toEqual(['Ginko', '全局文件夹', '子链接', '身份文件夹'])
      for (const n of globalTree) {
        expect(n.scope).toBe('global')
        expect(n.sessionId).toBeNull()
      }

      // 删除 sesA 不影响已移入全局的书签
      store.deleteSessionWithTombstone(sesA.id, {
        sessionId: sesA.id,
        partitionKey: sesA.partitionKey,
        storagePath: sesA.storagePath,
        deletedAt: 300,
        purgedAt: null,
      })
      expect(store.listBookmarkTree({ scope: 'global' })).toHaveLength(4)
    }

    run(new MemoryBrowserStore())
    run(newStore())
  })
})
