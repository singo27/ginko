# 会话模型（身份容器）

> **定位**：会话粒度、TS/DB 红线、分区隔离与墓碑删除、健康机、三凭证并发控制及运行时常量真源。
> **不管**：标签（`tab-model.md`）；壳层（`browser-shell.md`）；伴生实体绑定同步（`../03-packages/companion-rpa.md` §5）；Grant（`../02-control/control-plane.md`）。

状态：现行（M1 验收；M2 平台写锁随平台写延后）。

## 0. 速览

- **身份即分区**：会话（UI「身份」）= 独立 Chromium 分区 `session:<id>`（仅 `session.fromPath()`，I1），无行业字段（§1、§3.1）。
- **契约与删除**：内存类型与 `browser.db` DDL 以源码为准（`SCHEMA_VERSION=12`，§2）；删除走两段墓碑，`sessionId` 永不复用（I7，§3.2）。
- **健康与常量**：健康仅真探测写入（I26，§4）；固定锁序「标签租约 → 会话锁」，运行时并发与时间常量真源见 §5.2。

## 1. 定义与粒度

一个会话 = 一个独立登录身份 = 物理隔离的 cookie/storage/cache/代理/UA/设备权限/身份书签/历史/下载 = Chromium 分区（`<sessionData>/Partitions/session/<id>`）。不同登录必拆，同登录多子主体（如同一账户下的多个子账号 ID）不拆，不支持会话内换号；默认 `platform: 'generic'` 即可独立运行。

## 2. 内存契约与 `browser.db`

### 2.1 TypeScript 领域契约（真源 `packages/browser-core/src/session/types.ts`）

- `id` 为不可变小写 ULID/nanoid；`name` 1–64 字；`color` 取 10 色板（与 Agent 互斥）；`pinned`/`position` 管排序。
- `partitionKey`（`session:<id>`）只读不外露，禁直传 `fromPartition`；`storagePath` 取 `ses.getStoragePath()` 实值。
- `ProxyConfig` 为 `direct | system | inherit | profile(pxp_*) | fixed_servers`（新建会话默认 `inherit`，领域层缺省回退 `system`；`rules` 拒 userinfo 与 `direct://`；`SoftwareProxy` 禁 `inherit` 防环）。
- `SessionPolicy`：`downloads=true`、`devicePermissions` 按 origin 默认全拒、`evaluate=false`（进 `pkg.entityBindings` 即永久锁死 `false`，I21）；缺省 UA 自动剥离 `Electron/`（设置项 `hideClientUserAgent` 可另行剥离 `Ginko/` 客户端标识）；`generic` 恒 `health='unknown'`；`identityEpoch` 仅真指纹变更 +1；书签树限 64 层，站点图标拉取拦私网/IPv6/整数 IP 防 SSRF。

### 2.2 `userData/browser.db` 核心表与红线（DDL 真源 `packages/browser-core/src/store/schema.ts`）

WAL 模式，`main` 经 `Store` 独占写；`ensureSchema()` 配合 `PRAGMA user_version`（v12，含 FTS5、`window_sessions.content_json`、密文 `saved_credentials` 与唯一审批表 `approvals`）幂等迁移，破坏性升级前必备份；`Store.domainVersion` 供投影按域缓存失效。表红线：`sessions`（`partition_key UNIQUE`、`storage_path` 清理依据）；`session_tombstones`（`purged_at` 落定永留防复用）；`session_tabs_state`/`history_entries`/`site_favicons` 随会话 `CASCADE`；`bookmark_nodes`/`saved_credentials` 双作用域（`global` 必 `session_id IS NULL`，`session` 非空 `CASCADE`，密码仅存 AES-GCM 密文）；`downloads` **无 CASCADE** 保审计；`window_sessions` 同事务显式删；`proxy_profiles` **零账密列**（`has_credential` 仅金库成功置位）；`app_settings` 存 `pkg.entityBindings` 会话锁表。

## 3. 物理隔离与两段墓碑

### 3.1 分区隔离、代理 fail-closed 与 WebRTC

每身份统一 `session.fromPath(<sessionData>/Partitions/session/<id>)`（I1）。首导航前同步挂载：① `setProxy`（解算 `inherit`/`profile`，变更 `closeAllConnections()`）；② `setUserAgent`（禁空串）；③ `setPermissionRequestHandler`/`CheckHandler`（仅放未受控已授项）；④ 协议与下载拦截。代理/金库/loopback 失败置内存 `proxyBlocked` 套 sinkhole 阻断并写审计 `session_proxy_blocked`，**禁回退 `direct`**。带密 SOCKS5 经独立 `worker_threads` `127.0.0.1` loopback 转发（无钥匙串禁明文回退）；非直连全部 `webContents` 设 `disable_non_proxied_udp`。

### 3.2 两段式墓碑删除（`human-only`，I7）

1. **当下**：二次确认 → 吊销租约/锁/运行、关标签空窗 → `clearData()`+`clearAuthCache()`（败中止）→ 单事务删 `sessions`/`window_sessions` 写 `session_tombstones(purged_at=NULL)` → 广播 `ginko:session/deleted` 撤 Grant/绑定。
2. **下次启动**：`whenReady()` 后、`session.fromPath` 前扫 `purged_at IS NULL`，校验路径位于 `Partitions/session/<id>` 且父目录 `realpathSync` 未越界后 `fs.rmSync`（Win 重试）+ `lstatSync` 双检确认消失才置 `purged_at`，墓碑永留防 ID 复用。导出仅含元数据与书签（禁含 `Partitions/`）。

## 4. 平台与健康状态机

`unknown` → 真探测 → `valid` → 401/403/登录 → `expired`（重登回 `valid`）；`valid` → 风控 → `challenge`（过验回 `valid`）；删 → `tombstone` → `purged`。首命中回填 `platform`/`boundPackageId`，进 `pkg.entityBindings` 后锁死。I26：`health` 仅真宿主探测写入（UI 仅可手动置 `expired`），指纹变才增 `identityEpoch`。

## 5. 并发控制与运行时常量

三正交凭证：① **标签租约**（`tabId`×单调用，`generation` 围栏失配 `LEASE_LOST`，心跳续租，争抢 `TAB_BUSY`）；② **会话身份锁**（`mutatesIdentity`，等 `SESSION_LOCK_WAIT_MS`→`SESSION_BUSY`）；③ **会话写锁**（`platform.write`+重检身份，互斥 `SESSION_BUSY`）。人不取锁；固定锁序 **`标签租约 → 会话锁`**，单调用最多一把会话锁。

### 5.2 运行时时间与并发常量表（唯一真源，`packages/browser-core/src/limits.ts`）

策略常量见 `../02-control/control-plane.md` §9；并发超限均返 `CAPACITY`：

| 常量名 | 默认值 | 说明 |
| --- | --- | --- |
| `LEASE_TTL_MS` / `LEASE_HEARTBEAT_MS` | `30_000` / `10_000` | 租约兜底 TTL / 心跳续租 |
| `RECLAIM_NETSETTLE_MS` / `LEND_GRACE_MS` | `2_000` / `600_000` | 收回二段结清上限 / 断连 `suspended` 宽限 |
| `SESSION_LOCK_WAIT_MS` / `PRESENCE_WAIT_MS` | `15_000` / `300_000` | 会话锁等待上限 / `watch` 最大暂停 |
| `MAX_VISIBLE_TABS_PER_SESSION` | `50` | 单会话可见标签（①+②）上限 |
| `MAX_LIVE_IDLE_HUMAN_VIEWS` / `IDLE_TAB_DISCARD_MS` | `20` / `1_800_000` | 全局 `detached_idle` ① 上限（过 `IDLE_TAB_MIN_COOLDOWN_MS=60_000` LRU）/ 回收 TTL |
| `MAX_BACKGROUND_TABS_GLOBAL` | `8` | 全局 OSR 后台标签上限 |
| `MAX_CONCURRENT_RUNS_{GLOBAL,PER_SESSION,PER_CLIENT}` | `4` / `2` / `3` | 全局 / 单会话 / 单客户端并发任务上限 |
