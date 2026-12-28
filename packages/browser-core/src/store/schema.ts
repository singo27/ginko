/**
 * `browser.db` schema 定义（唯一真源）。
 *
 * 权威出处：`docs/design/01-browser/session-model.md` §2.2（浏览器表）与
 * `docs/design/02-control/control-plane.md` §3.1（控制面表）；`0028` 补列了
 * `pinned` / `muted`（0029 §2.5 要求 M1a 迁移补列，本仓库自 v1 起直接包含）。
 *
 * 迁移纪律（session-model §2.2）：
 * - `PRAGMA user_version` 记录版本；启动时执行幂等 `ensureSchema()`（建表一律 IF NOT EXISTS，
 *   加列前查 `PRAGMA table_info`）；
 * - 每次结构升级在 `schema_migrations` 留一行；
 * - 任何破坏性变更（删列 / 改类型 / 拆表）前先自动备份 `browser.db` 到 `<userData>/backup/`，
 *   备份失败则拒绝升级并告警。
 *
 * 本文件只有纯字符串常量（零依赖），由 `src/adapters/sqlite-store.ts` 执行。
 */

/** 当前 schema 版本（每次结构变更 +1，并在 `MIGRATIONS` 中登记）。 */
export const SCHEMA_VERSION = 12

/** 连接级 PRAGMA（每次打开数据库后执行；不是 schema 的一部分）。 */
export const PRAGMA_STATEMENTS: readonly string[] = [
  // 单进程 main 独占写句柄（session-model §2.2）
  'PRAGMA journal_mode = WAL',
  'PRAGMA foreign_keys = ON',
  'PRAGMA synchronous = NORMAL',
  'PRAGMA busy_timeout = 5000',
  'PRAGMA temp_store = MEMORY',
  'PRAGMA cache_size = -16000',
  'PRAGMA journal_size_limit = 16777216',
]

/**
 * schema 建表语句（幂等）。执行顺序即依赖顺序：被引用的表必须在前。
 * 一行一条语句，便于逐条执行与出错定位。
 */
export const SCHEMA_STATEMENTS_V1: readonly string[] = [
  // 1. 活跃会话表（session-model §2.2）
  `CREATE TABLE IF NOT EXISTS sessions (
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
    last_used_at INTEGER NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0
  )`,

  // 2. 删除墓碑表（保证物理目录彻底清理且 sessionId / partition_key 永不复用）
  `CREATE TABLE IF NOT EXISTS session_tombstones (
    session_id TEXT PRIMARY KEY,
    partition_key TEXT NOT NULL UNIQUE,
    storage_path TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    purged_at INTEGER
  )`,

  // 3. 会话上次打开的人的标签栈（重启恢复 + Cmd/Ctrl+Shift+T 最近关闭恢复）
  `CREATE TABLE IF NOT EXISTS session_tabs_state (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('open', 'recently_closed')),
    url TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    muted INTEGER NOT NULL DEFAULT 0,
    closed_at INTEGER
  )`,

  // 4. 按会话隔离的书签、浏览历史、下载记录
  `CREATE TABLE IF NOT EXISTS bookmarks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    folder TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS history_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    visited_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS downloads (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    url TEXT NOT NULL,
    save_path TEXT NOT NULL,
    mime_type TEXT,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    received_bytes INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL CHECK (state IN ('progressing', 'completed', 'cancelled', 'interrupted')),
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  )`,

  // 5. 应用设置（键值；非敏感配置与 UI 偏好）
  `CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  // 6. 窗口与会话恢复映射（无 FK 级联，会话删除时由删除流程显式清理）
  `CREATE TABLE IF NOT EXISTS window_sessions (
    window_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    active_tab_id TEXT,
    geometry_json TEXT NOT NULL,
    content_json TEXT,
    updated_at INTEGER NOT NULL
  )`,

  // 7. schema 迁移记录
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
  )`,

  // 8. 维护游标与后台任务状态（审计媒体清理游标、system 投影游标等）
  `CREATE TABLE IF NOT EXISTS maintenance_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  // 9. 控制面：配对令牌（明文永不落盘；control-plane §3.1）
  `CREATE TABLE IF NOT EXISTS pairings (
    client_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    harness_kind TEXT NOT NULL,
    token_sha256 TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    revoked_at INTEGER
  )`,

  // 10. 控制面：授权契约
  `CREATE TABLE IF NOT EXISTS grants (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES pairings(client_id),
    scope_json TEXT NOT NULL,
    capabilities_json TEXT NOT NULL,
    constraints_json TEXT NOT NULL,
    presence TEXT NOT NULL CHECK (presence IN ('none', 'watch')),
    expires_at INTEGER,
    source TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  )`,

  // 11. 控制面：收件箱确认卡 / 闸门卡（不含 Grant 申请卡与借用卡）
  `CREATE TABLE IF NOT EXISTS confirmations (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('tool_call', 'gate_request')),
    capability TEXT NOT NULL,
    tier TEXT NOT NULL,
    target_json TEXT NOT NULL,
    params_hash TEXT NOT NULL,
    frozen_params_json TEXT NOT NULL,
    params_redacted_json TEXT NOT NULL,
    six_elements_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'pending', 'approved_once', 'consuming', 'consumed',
      'approved_grant', 'rejected', 'expired', 'superseded'
    )),
    resulting_grant_id TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    resolved_at INTEGER,
    origin_audit_id TEXT NOT NULL
  )`,
]

/** 索引（幂等；与表定义分开，避免建表语句互相耦合）。 */
export const SCHEMA_INDEX_STATEMENTS_V1: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS idx_history_session_time ON history_entries(session_id, visited_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_tabs_state_session_state ON session_tabs_state(session_id, state, position)',
  'CREATE INDEX IF NOT EXISTS idx_bookmarks_session_position ON bookmarks(session_id, folder, position)',
  'CREATE INDEX IF NOT EXISTS idx_downloads_session_started ON downloads(session_id, started_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_grants_client ON grants(client_id)',
  'CREATE INDEX IF NOT EXISTS idx_confirmations_client_status ON confirmations(client_id, status)',
]

/** v2：书签树（双根 + 文件夹实体 + 同级连续 position；旧 `bookmarks` 保留只读）。 */
export const SCHEMA_STATEMENTS_V2: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS bookmark_nodes (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    parent_id TEXT NOT NULL DEFAULT '',
    root TEXT NOT NULL CHECK (root IN ('toolbar', 'other')),
    kind TEXT NOT NULL CHECK (kind IN ('folder', 'url')),
    title TEXT NOT NULL DEFAULT '',
    url TEXT,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK ((kind = 'url' AND url IS NOT NULL) OR (kind = 'folder' AND url IS NULL))
  )`,
]

export const SCHEMA_INDEX_STATEMENTS_V2: readonly string[] = [
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_bookmark_nodes_unique ON bookmark_nodes(session_id, root, parent_id, position)',
  'CREATE INDEX IF NOT EXISTS idx_bookmark_nodes_parent ON bookmark_nodes(session_id, root, parent_id, position)',
]

/** 版本化迁移：`version` 为该版本新增的结构步骤（v1 为全量初始 schema）。 */
export type SchemaMigration = {
  version: number
  /** 迁移步骤（幂等）。 */
  statements: readonly string[]
  /** 可选数据步骤（单事务内执行；失败随事务回滚）。参数为驱动无关的 db 句柄。 */
  run?: (db: unknown) => void
}

export const MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 1,
    statements: [...SCHEMA_STATEMENTS_V1, ...SCHEMA_INDEX_STATEMENTS_V1],
  },
  {
    version: 2,
    statements: [...SCHEMA_STATEMENTS_V2, ...SCHEMA_INDEX_STATEMENTS_V2],
  },
  {
    version: 3,
    // v3：同一身份下「同 URL 同访问时间」只保留一行，重复导入 Chrome 历史不会翻倍。
    // 先清掉历史上可能存在的重复行（保留 id 最小的一条），再建唯一索引。
    statements: [],
    run: (db) => {
      const handle = db as { exec(sql: string): void }
      handle.exec(
        'DELETE FROM history_entries WHERE id NOT IN (SELECT MIN(id) FROM history_entries GROUP BY session_id, url, visited_at)',
      )
      handle.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_history_visit_unique ON history_entries(session_id, url, visited_at)',
      )
    },
  },
  {
    version: 4,
    // v4：命名代理配置池（无账密列；软件默认出口走 app_settings.softwareProxy）。
    statements: [
      `CREATE TABLE IF NOT EXISTS proxy_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL CHECK (protocol IN ('http', 'https', 'socks5')),
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        bypass_list TEXT,
        has_credential INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    version: 5,
    // v5：按会话 × origin 被动缓存光栅站点图标（ON DELETE CASCADE；纯加表非破坏性）。
    statements: [
      `CREATE TABLE IF NOT EXISTS site_favicons (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        origin TEXT NOT NULL,
        data_url TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, origin)
      )`,
      'CREATE INDEX IF NOT EXISTS idx_site_favicons_session_updated ON site_favicons(session_id, updated_at DESC)',
    ],
  },
  {
    version: 6,
    // v6：会话置顶与自定义顺序（sessions.pinned / sessions.position）；非破坏性加列，按原展示顺序回填连续 position。
    statements: [],
    run: (db) => {
      const handle = db as {
        exec(sql: string): void
        prepare(sql: string): {
          all(...params: unknown[]): Array<Record<string, unknown>>
          run(...params: unknown[]): unknown
        }
      }
      const columns = new Set(
        handle
          .prepare('PRAGMA table_info(sessions)')
          .all()
          .map((row) => String(row['name'] ?? '')),
      )
      if (!columns.has('pinned')) {
        handle.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0')
      }
      if (!columns.has('position')) {
        handle.exec('ALTER TABLE sessions ADD COLUMN position INTEGER NOT NULL DEFAULT 0')
        const rows = handle.prepare('SELECT id FROM sessions ORDER BY last_used_at DESC, created_at ASC, id ASC').all()
        const update = handle.prepare('UPDATE sessions SET position = ? WHERE id = ?')
        for (let index = 0; index < rows.length; index += 1) {
          const id = rows[index]?.['id']
          if (typeof id === 'string') update.run(index, id)
        }
      }
    },
  },
  {
    version: 7,
    statements: [],
    run(db: unknown) {
      const handle = db as {
        exec(sql: string): void
        prepare(sql: string): {
          get(...params: unknown[]): Record<string, unknown> | undefined
        }
      }
      const beforeRow = handle.prepare('SELECT COUNT(*) AS n FROM bookmark_nodes').get()
      const beforeCount = Number(beforeRow?.['n'] ?? 0)
      handle.exec(`
        CREATE TABLE bookmark_nodes_v7 (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL DEFAULT 'session' CHECK (scope IN ('global', 'session')),
          session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
          parent_id TEXT NOT NULL DEFAULT '',
          root TEXT NOT NULL CHECK (root IN ('toolbar', 'other')),
          kind TEXT NOT NULL CHECK (kind IN ('folder', 'url')),
          title TEXT NOT NULL DEFAULT '',
          url TEXT,
          position INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          CHECK ((kind = 'url' AND url IS NOT NULL) OR (kind = 'folder' AND url IS NULL)),
          CHECK ((scope = 'global' AND session_id IS NULL) OR (scope = 'session' AND session_id IS NOT NULL))
        )
      `)
      handle.exec(`
        INSERT INTO bookmark_nodes_v7 (id, scope, session_id, parent_id, root, kind, title, url, position, created_at, updated_at)
        SELECT id, 'session', session_id, parent_id, root, kind, title, url, position, created_at, updated_at
        FROM bookmark_nodes
      `)
      const afterRow = handle.prepare('SELECT COUNT(*) AS n FROM bookmark_nodes_v7').get()
      const afterCount = Number(afterRow?.['n'] ?? 0)
      if (beforeCount !== afterCount) {
        throw new Error(`bookmark_nodes v6->v7 迁移行数不一致：before=${beforeCount}, after=${afterCount}`)
      }
      handle.exec('DROP TABLE bookmark_nodes')
      handle.exec('ALTER TABLE bookmark_nodes_v7 RENAME TO bookmark_nodes')
      handle.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_bookmark_nodes_session_pos ON bookmark_nodes(session_id, root, parent_id, position) WHERE scope = 'session'",
      )
      handle.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_bookmark_nodes_global_pos ON bookmark_nodes(root, parent_id, position) WHERE scope = 'global'",
      )
      handle.exec(
        'CREATE INDEX IF NOT EXISTS idx_bookmark_nodes_parent ON bookmark_nodes(scope, session_id, root, parent_id, position)',
      )
    },
  },
  {
    version: 8,
    // v8：历史记录与书签原生 FTS5（trigram 分词，支持英文 URL 与中文子串检索；非破坏性纯加虚表与触发器）。
    statements: [
      `CREATE VIRTUAL TABLE IF NOT EXISTS history_entries_fts USING fts5(
        url,
        title,
        content='history_entries',
        content_rowid='id',
        tokenize='trigram'
      )`,
      `CREATE TRIGGER IF NOT EXISTS history_entries_fts_ai AFTER INSERT ON history_entries BEGIN
        INSERT INTO history_entries_fts(rowid, url, title) VALUES (new.id, new.url, new.title);
      END`,
      `CREATE TRIGGER IF NOT EXISTS history_entries_fts_ad AFTER DELETE ON history_entries BEGIN
        INSERT INTO history_entries_fts(history_entries_fts, rowid, url, title) VALUES('delete', old.id, old.url, old.title);
      END`,
      `CREATE TRIGGER IF NOT EXISTS history_entries_fts_au AFTER UPDATE ON history_entries BEGIN
        INSERT INTO history_entries_fts(history_entries_fts, rowid, url, title) VALUES('delete', old.id, old.url, old.title);
        INSERT INTO history_entries_fts(rowid, url, title) VALUES (new.id, new.url, new.title);
      END`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS bookmark_nodes_fts USING fts5(
        title,
        url,
        content='bookmark_nodes',
        content_rowid='rowid',
        tokenize='trigram'
      )`,
      `CREATE TRIGGER IF NOT EXISTS bookmark_nodes_fts_ai AFTER INSERT ON bookmark_nodes BEGIN
        INSERT INTO bookmark_nodes_fts(rowid, title, url) VALUES (new.rowid, new.title, new.url);
      END`,
      `CREATE TRIGGER IF NOT EXISTS bookmark_nodes_fts_ad AFTER DELETE ON bookmark_nodes BEGIN
        INSERT INTO bookmark_nodes_fts(bookmark_nodes_fts, rowid, title, url) VALUES('delete', old.rowid, old.title, old.url);
      END`,
      `CREATE TRIGGER IF NOT EXISTS bookmark_nodes_fts_au AFTER UPDATE OF title, url ON bookmark_nodes BEGIN
        INSERT INTO bookmark_nodes_fts(bookmark_nodes_fts, rowid, title, url) VALUES('delete', old.rowid, old.title, old.url);
        INSERT INTO bookmark_nodes_fts(rowid, title, url) VALUES (new.rowid, new.title, new.url);
      END`,
      `INSERT INTO history_entries_fts(history_entries_fts) VALUES('rebuild')`,
      `INSERT INTO bookmark_nodes_fts(bookmark_nodes_fts) VALUES('rebuild')`,
    ],
  },
  {
    version: 9,
    // v9：window_sessions 补齐 content_json 列，重启恢复窗口内容模式/路由（window-and-surface.md §3.2）。
    statements: [],
    run(db: unknown) {
      const handle = db as {
        exec(sql: string): void
        prepare(sql: string): { all(): Array<Record<string, unknown>> }
      }
      const columns = new Set(
        handle
          .prepare('PRAGMA table_info(window_sessions)')
          .all()
          .map((row) => String(row['name'] ?? '')),
      )
      if (!columns.has('content_json')) {
        handle.exec('ALTER TABLE window_sessions ADD COLUMN content_json TEXT')
      }
    },
  },
  {
    version: 10,
    // v10：浏览器底层已保存密码表（双作用域 global / session；密码仅存密文，会话级联删除）。
    statements: [
      `CREATE TABLE IF NOT EXISTS saved_credentials (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'session')),
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        origin TEXT NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        password_ciphertext TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK ((scope = 'global' AND session_id IS NULL) OR (scope = 'session' AND session_id IS NOT NULL))
      )`,
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_credentials_global_unique ON saved_credentials(origin, username) WHERE scope = 'global'",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_credentials_session_unique ON saved_credentials(session_id, origin, username) WHERE scope = 'session'",
      'CREATE INDEX IF NOT EXISTS idx_saved_credentials_origin ON saved_credentials(origin, scope, session_id)',
    ],
  },
  {
    version: 11,
    // v11：决定内核跨重启持久化表（window-and-surface.md §6；保留终态历史与未过期 pending 恢复，守 I19）。
    statements: [
      `CREATE TABLE IF NOT EXISTS decisions (
        decision_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('ui', 'security', 'grant', 'gate')),
        state TEXT NOT NULL CHECK (state IN ('pending', 'resolved', 'cancelled', 'expired', 'superseded')),
        scope_json TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT,
        detail TEXT,
        actions_json TEXT NOT NULL,
        default_action_id TEXT,
        reason_required INTEGER,
        cancelable INTEGER NOT NULL DEFAULT 1,
        presentation_json TEXT,
        audit_json TEXT NOT NULL,
        cause_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER,
        resolution_json TEXT,
        has_continuation INTEGER NOT NULL DEFAULT 0,
        audit_meta_json TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS idx_decisions_state_created ON decisions(state, created_at ASC, decision_id ASC)',
      'CREATE INDEX IF NOT EXISTS idx_decisions_created_desc ON decisions(created_at DESC, decision_id ASC)',
      'CREATE INDEX IF NOT EXISTS idx_decisions_expires ON decisions(state, expires_at ASC)',
    ],
  },
  {
    version: 12,
    // v12：合并 confirmations 与 decisions 为唯一 SQLite 审批表 `approvals`（v0.6.0 L2 单一落库审批引擎）。
    statements: [
      `CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL CHECK (category IN ('confirmation', 'decision')),
        kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'approved_once', 'consuming', 'consumed',
          'approved_grant', 'resolved', 'rejected', 'cancelled', 'expired', 'superseded'
        )),
        client_id TEXT,
        capability TEXT,
        tier TEXT,
        scope_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        presentation_json TEXT,
        audit_json TEXT NOT NULL,
        cause_json TEXT,
        resulting_grant_id TEXT,
        has_continuation INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        resolved_at INTEGER,
        CHECK (
          (category = 'confirmation' AND kind IN ('tool_call', 'gate_request') AND status IN (
            'pending', 'approved_once', 'consuming', 'consumed',
            'approved_grant', 'rejected', 'expired', 'superseded'
          ))
          OR
          (category = 'decision' AND kind IN ('ui', 'security', 'grant', 'gate') AND status IN (
            'pending', 'resolved', 'cancelled', 'expired', 'superseded'
          ))
        )
      )`,
      'CREATE INDEX IF NOT EXISTS idx_approvals_category_status ON approvals(category, status, created_at ASC, id ASC)',
      'CREATE INDEX IF NOT EXISTS idx_approvals_client_status ON approvals(category, client_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_approvals_expires ON approvals(category, status, expires_at ASC)',
      'CREATE INDEX IF NOT EXISTS idx_approvals_category_created ON approvals(category, created_at DESC, id ASC)',
    ],
    run(db: unknown) {
      const handle = db as {
        exec(sql: string): void
        prepare(sql: string): {
          all(...params: unknown[]): Array<Record<string, unknown>>
          get(...params: unknown[]): Record<string, unknown> | undefined
          run(...params: unknown[]): unknown
        }
      }
      const hasTable = (name: string): boolean =>
        handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined

      const insertApproval = handle.prepare(
        `INSERT OR IGNORE INTO approvals (
          id, category, kind, status, client_id, capability, tier,
          scope_json, payload_json, presentation_json, audit_json, cause_json,
          resulting_grant_id, has_continuation, created_at, expires_at, consumed_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )

      let expectedConfirmations = 0
      if (hasTable('confirmations')) {
        const rows = handle.prepare('SELECT * FROM confirmations').all()
        expectedConfirmations = rows.length
        for (const row of rows) {
          const payloadJson = JSON.stringify({
            paramsHash: String(row['params_hash'] ?? ''),
            frozenParamsJson: String(row['frozen_params_json'] ?? '{}'),
            paramsRedactedJson: String(row['params_redacted_json'] ?? '{}'),
            sixElementsJson: String(row['six_elements_json'] ?? '{}'),
          })
          const auditJson = JSON.stringify({
            originAuditId: String(row['origin_audit_id'] ?? ''),
          })
          insertApproval.run(
            row['id'],
            'confirmation',
            row['mode'],
            row['status'],
            row['client_id'],
            row['capability'],
            row['tier'],
            row['target_json'],
            payloadJson,
            null,
            auditJson,
            null,
            row['resulting_grant_id'] ?? null,
            0,
            row['created_at'],
            row['expires_at'],
            row['consumed_at'] ?? null,
            row['resolved_at'] ?? null,
          )
        }
      }

      let expectedDecisions = 0
      if (hasTable('decisions')) {
        const rows = handle.prepare('SELECT * FROM decisions').all()
        expectedDecisions = rows.length
        for (const row of rows) {
          const actions = typeof row['actions_json'] === 'string' ? JSON.parse(row['actions_json']) : []
          const resolution = typeof row['resolution_json'] === 'string' ? JSON.parse(row['resolution_json']) : undefined
          const auditMeta = typeof row['audit_meta_json'] === 'string' ? JSON.parse(row['audit_meta_json']) : undefined
          const payloadObj: Record<string, unknown> = {
            title: String(row['title'] ?? ''),
            actions,
            cancelable: Number(row['cancelable'] ?? 1) !== 0,
          }
          if (typeof row['message'] === 'string') payloadObj['message'] = row['message']
          if (typeof row['detail'] === 'string') payloadObj['detail'] = row['detail']
          if (typeof row['default_action_id'] === 'string') payloadObj['defaultActionId'] = row['default_action_id']
          if (row['reason_required'] !== null && row['reason_required'] !== undefined) {
            payloadObj['reasonRequired'] = Number(row['reason_required']) !== 0
          }
          if (resolution !== undefined) payloadObj['resolution'] = resolution
          if (auditMeta !== undefined) payloadObj['auditMeta'] = auditMeta
          const capability =
            auditMeta !== undefined &&
            typeof auditMeta === 'object' &&
            auditMeta !== null &&
            typeof auditMeta.capability === 'string'
              ? auditMeta.capability
              : null
          const tier =
            auditMeta !== undefined &&
            typeof auditMeta === 'object' &&
            auditMeta !== null &&
            typeof auditMeta.tier === 'string'
              ? auditMeta.tier
              : null
          insertApproval.run(
            row['decision_id'],
            'decision',
            row['kind'],
            row['state'],
            null,
            capability,
            tier,
            row['scope_json'],
            JSON.stringify(payloadObj),
            row['presentation_json'] ?? null,
            row['audit_json'],
            row['cause_json'],
            null,
            Number(row['has_continuation'] ?? 0) !== 0 ? 1 : 0,
            row['created_at'],
            row['expires_at'],
            null,
            row['resolved_at'] ?? null,
          )
        }
      }

      const migratedConfirmations = Number(
        handle.prepare("SELECT COUNT(*) AS n FROM approvals WHERE category = 'confirmation'").get()?.['n'] ?? 0,
      )
      const migratedDecisions = Number(
        handle.prepare("SELECT COUNT(*) AS n FROM approvals WHERE category = 'decision'").get()?.['n'] ?? 0,
      )
      if (migratedConfirmations < expectedConfirmations || migratedDecisions < expectedDecisions) {
        throw new Error(
          `approvals v11->v12 迁移行数校验失败：confirmations ${migratedConfirmations}/${expectedConfirmations}, decisions ${migratedDecisions}/${expectedDecisions}`,
        )
      }

      handle.exec('DROP TABLE IF EXISTS confirmations')
      handle.exec('DROP TABLE IF EXISTS decisions')
    },
  },
]

/** 某版本需要执行的全部语句（v1 即全部）。 */
export function statementsForVersion(version: number): readonly string[] {
  return MIGRATIONS.filter((migration) => migration.version === version).flatMap((migration) => migration.statements)
}
