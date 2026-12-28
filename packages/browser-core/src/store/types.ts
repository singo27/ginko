/**
 * `browser.db` 的存储端口（Store port）与持久化记录形状。
 *
 * 权威出处：`docs/design/01-browser/session-model.md` §2.2（会话 / 墓碑 / 标签栈 / 书签 /
 * 历史 / 下载 / 设置 / 窗口 / 迁移 / 维护游标表）；控制面表 `pairings` / `grants` /
 * `confirmations` 见 `docs/design/02-control/control-plane.md` §3.1（M1b 使用，DDL 已在 schema 内）。
 *
 * 设计约束：
 * - 端口为**同步**接口（`node:sqlite` 是同步 API；main 进程高频写必须限定或批处理）；
 * - 领域层（`src/core/`）只依赖本端口，不依赖任何 SQLite / Electron 细节；
 * - 单测用 `MemoryBrowserStore` 替换，SQLite 实现在 `src/adapters/`；
 * - 主键冲突 / 行不存在等存储事实用 `GinkoError('INVALID_INPUT' | 'NOT_FOUND')` 表达，
 *   不得吞错或静默 upsert。
 */
import type { DecisionRecord, DecisionState } from '@ginko/desktop-contracts'
import type { ProxyProtocol, Session } from '../session/types'
import type { SessionTabState, SessionTabStateRecord } from '../tab/types'

/** 会话删除墓碑（两段式删除的第一段落库；第二段在下次启动前物理抹除）。 */
export type SessionTombstone = {
  sessionId: string
  partitionKey: string
  /** 建会话时 `ses.getStoragePath()` 回填的绝对实值；启动清理按此列删除（0028）。 */
  storagePath: string
  deletedAt: number
  /** `null` 表示待下次启动前物理删目录；非 `null` 永久留作防重用存根。 */
  purgedAt: number | null
}

/** 书签行（按会话隔离）。 */
export type BookmarkScope = 'global' | 'session'

export type BookmarkTarget = { scope: 'global' } | { scope: 'session'; sessionId: string }

export type BookmarkRecord = {
  id: string
  scope?: BookmarkScope
  sessionId: string | null
  /** 一级文件夹名，空串表示根。 */
  folder: string
  title: string
  url: string
  position: number
  createdAt: number
}

/** 书签树根（与 Chrome 的 toolbar / other 对齐）。 */
export type BookmarkRoot = 'toolbar' | 'other'

/** 书签树节点种类。 */
export type BookmarkNodeKind = 'folder' | 'url'

/** 书签树节点（`bookmark_nodes`，schema v7 双作用域）。 */
export type BookmarkNode = {
  id: string
  scope: BookmarkScope
  /** `scope === 'global'` 时恒 `null`；`scope === 'session'` 时恒非空。 */
  sessionId: string | null
  /** 根下一级用空串哨兵（SQLite UNIQUE 视 NULL 互不相等）。 */
  parentId: string
  root: BookmarkRoot
  kind: BookmarkNodeKind
  title: string
  /** `kind === 'url'` 时非空；文件夹为 `null`。 */
  url: string | null
  position: number
  createdAt: number
  updatedAt: number
}

/** 按会话 × origin 缓存的站点光栅图标（`site_favicons`，schema v5）。 */
export type SiteFaviconRecord = {
  sessionId: string
  origin: string
  dataUrl: string
  updatedAt: number
}

export type SavedCredentialScope = 'global' | 'session'

/** 已保存站点凭据落库行（passwordCiphertext 为 safeStorage 托管密钥加密后的密文）。 */
export type SavedCredentialRecord = {
  id: string
  scope: SavedCredentialScope
  sessionId: string | null
  origin: string
  username: string
  passwordCiphertext: string
  createdAt: number
  updatedAt: number
}

export type SavedCredentialFilter = {
  scope?: SavedCredentialScope | 'all'
  sessionId?: string | null
  origin?: string
  query?: string
}

export type SavedCredentialKey = { scope: 'global'; sessionId?: null } | { scope: 'session'; sessionId: string }

export type SavedCredentialUpdatePatch = {
  scope?: SavedCredentialScope
  sessionId?: string | null
  origin?: string
  username?: string
  passwordCiphertext?: string
  updatedAt: number
}

/** 新建节点的入参（id / position / 时间缺省时由存储端口补全）。 */
export type NewBookmarkNode = {
  id?: string
  scope?: BookmarkScope
  sessionId: string | null
  parentId: string
  root: BookmarkRoot
  kind: BookmarkNodeKind
  title: string
  url?: string | null
  position?: number
  createdAt?: number
  updatedAt?: number
}

/** 移动节点的目标（`position` 省略时追加到目标父末尾；支持跨作用域移动）。 */
export type BookmarkMoveTarget = {
  scope?: BookmarkScope
  sessionId?: string | null
  parentId: string
  root: BookmarkRoot
  position?: number
}

/** 浏览历史行（按会话隔离）。 */
export type HistoryEntryRecord = {
  id: number
  sessionId: string
  url: string
  title: string
  visitedAt: number
}

export type DownloadState = 'progressing' | 'completed' | 'cancelled' | 'interrupted'

/** 下载记录行（会话删除后仍保留，供审计溯源）。 */
export type DownloadRecord = {
  id: string
  sessionId: string
  url: string
  savePath: string
  mimeType: string | null
  totalBytes: number
  receivedBytes: number
  state: DownloadState
  startedAt: number
  finishedAt: number | null
}

/** 应用设置（键值；非敏感配置与 UI 偏好）。 */
export type AppSettingRecord = {
  key: string
  /** 已解析的 JSON 值。 */
  value: unknown
  updatedAt: number
}

/** 命名代理配置（`proxy_profiles`；无账密列，0014 B）。 */
export type ProxyProfile = {
  id: string
  name: string
  protocol: ProxyProtocol
  host: string
  port: number
  bypassList?: string
  hasCredential: boolean
  createdAt: number
  updatedAt: number
}

export type ProxyProfileCreateInput = {
  name: string
  protocol: ProxyProtocol
  host: string
  port: number
  bypassList?: string
}

export type ProxyProfilePatch = {
  name?: string
  protocol?: ProxyProtocol
  host?: string
  port?: number
  bypassList?: string | null
  /** 仅金库写入成功后由插件置位；禁止业务层直接写账密。 */
  hasCredential?: boolean
}

/** 窗口与会话恢复映射。 */
export type WindowSessionRecord = {
  windowId: string
  sessionId: string
  activeTabId: string | null
  /** 窗口几何 JSON（main 独占写入）。 */
  geometryJson: string
  /** 窗口内容模式 / 路由 JSON（`WindowViewModeView`，main 独占写入，空表示普通浏览态）。 */
  contentJson?: string | null
  updatedAt: number
}

/** schema 迁移记录。 */
export type SchemaMigrationRecord = {
  version: number
  appliedAt: number
}

/** 维护游标与后台任务状态（审计媒体清理游标、system 投影游标等）。 */
export type MaintenanceStateRecord = {
  key: string
  value: unknown
  updatedAt: number
}

/** 配对记录（pairings 表；明文令牌永不落盘，只存 sha256）。 */
export type PairingRecord = {
  clientId: string
  displayName: string
  harnessKind: 'claude-code' | 'codex' | 'cursor' | 'generic' | 'companion'
  tokenSha256: string
  createdAt: number
  lastSeenAt: number | null
  revokedAt: number | null
}

/** 授权记录（grants 表；scope/capabilities/constraints 为 JSON 文本，由控制面序列化）。 */
export type GrantRecord = {
  id: string
  clientId: string
  scopeJson: string
  capabilitiesJson: string
  constraintsJson: string
  presence: 'none' | 'watch'
  expiresAt: number | null
  source: 'wizard' | 'template' | 'card' | 'manual' | 'plan'
  createdAt: number
  revokedAt: number | null
}

/** 统一审批分类（schema v12 `approvals` 表：合并确认卡与决定内核）。 */
export type ApprovalCategory = 'confirmation' | 'decision'

/** 统一审批状态闭集（confirmation 与 decision 状态并集，表级 CHECK 按 category 严格约束）。 */
export type ApprovalStatus =
  | 'pending'
  | 'approved_once'
  | 'consuming'
  | 'consumed'
  | 'approved_grant'
  | 'resolved'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'superseded'

/** 唯一 SQLite 审批表（`approvals`）落库记录。 */
export type ApprovalRecord = {
  id: string
  category: ApprovalCategory
  kind: string
  status: ApprovalStatus
  clientId: string | null
  capability: string | null
  tier: string | null
  scopeJson: string
  payloadJson: string
  presentationJson: string | null
  auditJson: string
  causeJson: string | null
  resultingGrantId: string | null
  hasContinuation: boolean
  createdAt: number
  expiresAt: number
  consumedAt: number | null
  resolvedAt: number | null
}

/** 统一审批查询过滤条件。 */
export type ApprovalListFilter = {
  category?: ApprovalCategory
  status?: ApprovalStatus
  clientId?: string
  limit?: number
}

export interface ApprovalStore {
  insertApproval(record: ApprovalRecord): void
  getApproval(id: string): ApprovalRecord | null
  listPendingApprovals(filter?: { category?: ApprovalCategory; clientId?: string }): ApprovalRecord[]
  listApprovals(filter?: ApprovalListFilter): ApprovalRecord[]
  updateApproval(record: ApprovalRecord): void
  /** 严格条件 CAS 更新：仅当当前 status === expectedStatus 时落盘并返回 true（绝不退化为 upsert）。 */
  transitionApprovalStatus(record: ApprovalRecord, expectedStatus: ApprovalStatus): boolean
  /** 启动恢复：列出处于 `consuming` 的审批记录。 */
  listConsumingApprovals(category?: ApprovalCategory): ApprovalRecord[]
  /** 批量过期指定类别与状态的审批记录。 */
  expireApprovals(now: number, filter?: { category?: ApprovalCategory; statuses?: readonly ApprovalStatus[] }): number
  /** 淘汰指定类别超出保留上限的最旧终态记录（待决记录永不淘汰）。 */
  pruneTerminalApprovals(category: ApprovalCategory, maxTerminalRecords: number): number
}

/** 确认卡命中状态（confirmations.status，见 control-plane §3.1）。 */
export type ConfirmationStatus =
  | 'pending'
  | 'approved_once'
  | 'consuming'
  | 'consumed'
  | 'approved_grant'
  | 'rejected'
  | 'expired'
  | 'superseded'

/** 确认卡记录（confirmations 表；参数与目标均为 JSON 文本）。 */
export type ConfirmationRecord = {
  id: string
  clientId: string
  mode: 'tool_call' | 'gate_request'
  capability: string
  tier: string
  /** `{ sessionId, tabId, leaseGen, identityEpoch, lendGen }`；闸门卡另含 requestId。 */
  targetJson: string
  paramsHash: string
  /** 落库形态：敏感值只保留 `[REDACTED]` + HMAC。 */
  frozenParamsJson: string
  /** 卡片展示用脱敏参数（仅 `[REDACTED]`，不含 HMAC）。 */
  paramsRedactedJson: string
  sixElementsJson: string
  status: ConfirmationStatus
  resultingGrantId: string | null
  createdAt: number
  expiresAt: number
  consumedAt: number | null
  resolvedAt: number | null
  originAuditId: string
}

export interface PairingStore {
  insertPairing(record: PairingRecord): void
  getPairing(clientId: string): PairingRecord | null
  /** 按令牌 sha256 查（握手鉴权唯一入口；明文令牌永不落盘）。 */
  getPairingByTokenHash(tokenSha256: string): PairingRecord | null
  /** 顺序：createdAt 升序。 */
  listPairings(): PairingRecord[]
  markPairingSeen(clientId: string, lastSeenAt: number): void
  revokePairing(clientId: string, revokedAt: number): void
  /** 彻底删除已吊销配对（同事务清理其关联的已失效 grants；未吊销抛 INVALID_INPUT，不存在抛 NOT_FOUND）。 */
  deletePairing(clientId: string): void
  /** 恢复链头 / 自增 id 生成用（内部）。 */
  nextValidationSeq?: never
}

export interface GrantStore {
  insertGrant(record: GrantRecord): void
  getGrant(grantId: string): GrantRecord | null
  /** 顺序：createdAt 升序。 */
  listGrants(clientId?: string): GrantRecord[]
  revokeGrant(grantId: string, revokedAt: number): void
  /** 会话删除时收缩引用该会话的作用域（由控制面解析 scope_json 后逐条处理；此处仅批量查询用）。 */
  listGrantsForValidation(): GrantRecord[]
}

export interface ConfirmationStore {
  insertConfirmation(record: ConfirmationRecord): void
  getConfirmation(confirmationId: string): ConfirmationRecord | null
  /** 顺序：createdAt 升序；不传 clientId 返回全部客户端的待决卡（全局收件箱）。 */
  listPendingConfirmations(clientId?: string): ConfirmationRecord[]
  updateConfirmation(record: ConfirmationRecord): void
  /** 条件 CAS 更新：仅当当前 status === expectedStatus 时落盘并返回 true（I17 防重放）。 */
  transitionConfirmationStatus(record: ConfirmationRecord, expectedStatus: ConfirmationRecord['status']): boolean
  /** 把所有 `pending` / `approved_once` 置 `expired`（main 重启恢复语义），返回影响行数。 */
  expireConfirmations(now: number): number
  /** 启动恢复：列出上次进程残留的 `consuming` 确认卡，供控制面写 `result_unknown` 后再 CAS 过期。 */
  listConsumingConfirmations(): ConfirmationRecord[]
  /** 启动恢复：把上次进程残留的 `consuming` 置 `expired`（执行者已不存在，不能永久锁死），返回影响行数。 */
  expireConsumingConfirmations(now: number): number
}

/** 决定终态审计闭合上下文（跨重启恢复后解析/过期仍能闭合原 intentAuditId，守 I19）。 */
export type DecisionAuditMeta = {
  capability: string
  tier: string
  intentAuditId?: string
  paramsRedacted?: Record<string, unknown>
}

/** 落库决定记录（完全兼容纯 `DecisionRecord`；可选携带跨重启恢复元数据）。 */
export type PersistedDecisionRecord = DecisionRecord & {
  /** 是否绑定了仅驻内存的进程内 continuation 闭包（仅 `true` 时持久化置位）。 */
  hasContinuation?: boolean
  /** 终态审计闭合元数据。 */
  auditMeta?: DecisionAuditMeta
}

/** 决定历史查询过滤条件。 */
export type DecisionListFilter = {
  state?: DecisionState
  sessionId?: string
  windowId?: string
  limit?: number
}

export interface DecisionStore {
  /** 插入新决定记录；`decisionId` 主键冲突或非法枚举抛 `INVALID_INPUT`。 */
  insertDecision(record: PersistedDecisionRecord): void
  /** 按 `decisionId` 幂等插入或覆盖更新。 */
  upsertDecision(record: PersistedDecisionRecord): void
  /** 更新既有决定记录；不存在抛 `NOT_FOUND`。 */
  updateDecision(record: PersistedDecisionRecord): void
  /** 条件 CAS 更新：仅当当前 `state === expectedState` 时落盘并返回 true（防重放消费）。 */
  transitionDecisionState(record: PersistedDecisionRecord, expectedState: DecisionState): boolean
  /** 按 `decisionId` 读取；不存在返回 `null`。 */
  getDecision(decisionId: string): PersistedDecisionRecord | null
  /** 按 `createdAt` 升序 → `decisionId` 升序返回全部 `pending` 决定。 */
  listPendingDecisions(): PersistedDecisionRecord[]
  /** 查询决定记录（含终态历史；顺序：`createdAt` 降序 → `decisionId` 升序，limit 夹在 1..1000，缺省 200）。 */
  listDecisions(filter?: DecisionListFilter): PersistedDecisionRecord[]
  /** 淘汰超出保留上限的最旧终态决定记录（`pending` 永不淘汰），返回删除条数。 */
  pruneTerminalDecisions(maxTerminalRecords: number): number
}

/** 历史搜索条件。 */
export type HistorySearchQuery = {
  sessionId: string
  /** 对 url / title 做大小写不敏感子串匹配。 */
  query?: string
  limit?: number
  /** 起始时间（含）。 */
  fromTs?: number
  /** 游标：与 beforeId 组成 `(visited_at, id)` 复合游标（面板「加载更多」）。 */
  beforeTs?: number
  /** 游标：同毫秒多条时按 id 继续（避免分页丢条目）。 */
  beforeId?: number
}

// ── 各表端口 ──────────────────────────────────────────────────────────────

export interface SessionStore {
  /** 插入新会话；id / partition_key 冲突抛 `INVALID_INPUT`。 */
  insertSession(session: Session): void
  /** 全行更新（id / partitionKey / storagePath / createdAt 理论上不变，仍整体覆盖）。 */
  updateSession(session: Session): void
  getSession(sessionId: string): Session | null
  /** 按 createdAt 升序（稳定顺序，两个实现一致）。 */
  listSessions(): Session[]
  /** 仅更新 lastUsedAt。 */
  touchSession(sessionId: string, lastUsedAt: number): void
  /** 更新「上次激活的人标签 URL」（窗口恢复用）；传 null 清空。 */
  setSessionLastActiveTabUrl(sessionId: string, url: string | null): void
  getSessionLastActiveTabUrl(sessionId: string): string | null
}

export interface TombstoneStore {
  insertTombstone(tombstone: SessionTombstone): void
  getTombstone(sessionId: string): SessionTombstone | null
  /** 全部 `purged_at IS NULL` 的墓碑，按 deletedAt 升序（启动清理顺序）。 */
  listPendingTombstones(): SessionTombstone[]
  /** 全部墓碑（含已 purge，永久留作防重用存根）。 */
  listTombstones(): SessionTombstone[]
  /** 标记已物理抹除；墓碑不存在抛 `NOT_FOUND`。 */
  markTombstonePurged(sessionId: string, purgedAt: number): void
}

export interface SessionTabStateStore {
  /** 原子替换某会话的整份标签栈快照（delete all + insert）。 */
  replaceSessionTabsState(sessionId: string, records: readonly SessionTabStateRecord[]): void
  /** 按 state 过滤；不传则返回全部。顺序：position 升序。 */
  listSessionTabsState(sessionId: string, state?: SessionTabState): SessionTabStateRecord[]
  upsertSessionTabState(record: SessionTabStateRecord): void
  deleteSessionTabState(sessionId: string): void
}

export interface BookmarkStore {
  insertBookmark(bookmark: BookmarkRecord): void
  /** schema v7 双作用域树端口：传字符串等价 `{ scope: 'session', sessionId }`；不传 root 返回全部。 */
  listBookmarkTree(target: string | BookmarkTarget, root?: BookmarkRoot): BookmarkNode[]
  /** 按 id 读节点；不存在返回 null（MCP 目标反查用）。 */
  getBookmarkNode(nodeId: string): BookmarkNode | null
  createBookmarkFolder(input: NewBookmarkNode & { kind: 'folder' }): BookmarkNode
  updateBookmarkNode(nodeId: string, patch: { title?: string; url?: string }, now: number): BookmarkNode
  moveBookmarkNode(nodeId: string, target: BookmarkMoveTarget, now: number): BookmarkNode
  /** 删除节点（文件夹级联删子树）；不存在返回 false。 */
  removeBookmarkNode(nodeId: string): boolean
  /** 批量插入导入树（调用方保证同级 position 连续）。 */
  insertImportedTree(nodes: readonly NewBookmarkNode[]): number
  /** 按全局唯一 id 读取；不存在返回 `null`（权威归属反查用）。 */
  getBookmark(bookmarkId: string): BookmarkRecord | null
  deleteBookmark(bookmarkId: string): boolean
  /** 顺序：folder 升序 → position 升序 → createdAt 升序。 */
  listBookmarks(target: string | BookmarkTarget): BookmarkRecord[]
  /** 目标作用域全部书签 URL（Chrome 导入去重用）。 */
  listBookmarkUrls(target: string | BookmarkTarget): string[]
  /** 全局或指定会话是否已收藏此 URL（快照只问存在性，不拉整棵树）。 */
  isUrlBookmarked(sessionId: string, url: string): boolean
  clearBookmarks(target: string | BookmarkTarget): number
}

export interface SiteFaviconStore {
  /** 写入或更新站点图标；新增或 dataUrl 变化返回 true，仅刷新时间戳返回 false。 */
  upsertSiteFavicon(record: SiteFaviconRecord): boolean
  getSiteFavicon(sessionId: string, origin: string): SiteFaviconRecord | null
  /** 按 origin 返回 dataUrl 映射；传空数组 `[]` 返回 `{}`，省略返回全部缓存。 */
  listSiteFavicons(sessionId: string, origins?: readonly string[]): Record<string, string>
}

export interface SavedCredentialStore {
  listSavedCredentials(filter?: SavedCredentialFilter): SavedCredentialRecord[]
  getSavedCredential(id: string): SavedCredentialRecord | null
  findSavedCredentialByKey(key: SavedCredentialKey, origin: string, username: string): SavedCredentialRecord | null
  /** 按 `(scope, sessionId, origin, username)` 幂等插入或覆盖更新。 */
  upsertSavedCredential(record: SavedCredentialRecord): { record: SavedCredentialRecord; updated: boolean }
  updateSavedCredential(id: string, patch: SavedCredentialUpdatePatch): SavedCredentialRecord
  deleteSavedCredential(id: string): boolean
}

export interface HistoryStore {
  /** 追加一条历史；返回自增 id。 */
  insertHistoryEntry(entry: Omit<HistoryEntryRecord, 'id'>): number
  /** 更新既有历史的标题 / 访问时间（同 URL 连续访问与迟到标题回写用）。 */
  updateHistoryEntry(entryId: number, patch: { title?: string; visitedAt?: number }): boolean
  /** 幂等追加（同身份 + 同 URL + 同访问时间只留一行）；返回新行 id，已存在返回 0。 */
  insertHistoryEntryIfAbsent(entry: Omit<HistoryEntryRecord, 'id'>): number
  /** 新的在前（visitedAt DESC，id DESC）。 */
  searchHistory(query: HistorySearchQuery): HistoryEntryRecord[]
  /** 删除单条历史（必须属于该身份）；不存在或不属于该身份返回 false。 */
  deleteHistoryEntry(entryId: number, sessionId: string): boolean
  /** 清空（可限定 fromTs 及之后，含边界 visitedAt >= fromTs）；返回删除条数。 */
  clearHistory(sessionId: string, fromTs?: number): number
}

export interface DownloadStore {
  upsertDownload(record: DownloadRecord): void
  getDownload(downloadId: string): DownloadRecord | null
  /** 顺序：startedAt DESC。 */
  listDownloads(sessionId: string): DownloadRecord[]
  /** 启动对账：上次进程遗留的 progressing 一律置为 interrupted；返回受影响条数。 */
  interruptStaleDownloads(now: number): number
  /** 清空该身份已结束的下载记录（进行中的保留，只删记录不删文件）；返回删除条数。 */
  clearDownloads(sessionId: string): number
}

export interface SettingsStore {
  getSetting(key: string): unknown | null
  setSetting(key: string, value: unknown, now: number): void
  deleteSetting(key: string): boolean
  listSettings(): AppSettingRecord[]
}

export interface ProxyProfileStore {
  listProxyProfiles(): ProxyProfile[]
  getProxyProfile(id: string): ProxyProfile | null
  createProxyProfile(input: ProxyProfileCreateInput, now: number): ProxyProfile
  updateProxyProfile(id: string, patch: ProxyProfilePatch, now: number): ProxyProfile
  /** 被会话 `mode:'profile'` 或软件默认引用时抛 `INVALID_INPUT`，不级联改成 `direct`。 */
  deleteProxyProfile(id: string): void
}

export interface WindowSessionStore {
  upsertWindowSession(record: WindowSessionRecord): void
  /** 顺序：updatedAt DESC（最近使用的窗口在前）。 */
  listWindowSessions(): WindowSessionRecord[]
  deleteWindowSession(windowId: string): boolean
  deleteWindowSessionsBySession(sessionId: string): number
}

export interface SchemaStore {
  listSchemaMigrations(): SchemaMigrationRecord[]
}

export interface MaintenanceStore {
  getMaintenanceState(key: string): unknown | null
  setMaintenanceState(key: string, value: unknown, now: number): void
}

/** 投影热路径按域缓存的单调版本号域键（见 `docs/design/01-browser/session-model.md` §2.2）。 */
export type StoreDomain = 'settings' | 'sessions' | 'downloads' | 'bookmarks'

/**
 * `browser.db` 全量端口。
 *
 * `deleteSessionWithTombstone` 是两段式墓碑删除第一段的唯一落库入口：
 * 单事务内删除 sessions / window_sessions 行（tabs / bookmarks / history 由
 * `ON DELETE CASCADE` 清理；downloads 明确不级联）并写入墓碑。
 */
export interface BrowserStore
  extends
    SessionStore,
    TombstoneStore,
    SessionTabStateStore,
    BookmarkStore,
    SiteFaviconStore,
    SavedCredentialStore,
    HistoryStore,
    DownloadStore,
    SettingsStore,
    ProxyProfileStore,
    WindowSessionStore,
    SchemaStore,
    MaintenanceStore,
    PairingStore,
    GrantStore,
    ApprovalStore,
    ConfirmationStore,
    DecisionStore {
  readonly kind: 'sqlite' | 'memory'
  /** 当前实际 schema 版本（SQLite 为 `PRAGMA user_version`，内存实现为常量）。 */
  readonly schemaVersion: number
  /** 域单调版本号：每次该域写操作递增，未脏时投影合成器可直接复用缓存。 */
  domainVersion?(domain: StoreDomain): number
  /** 事务包装；实现必须保证抛错时回滚。 */
  transaction<T>(fn: () => T): T
  /** 单事务：删除会话行族 + 写墓碑（见上）。 */
  deleteSessionWithTombstone(sessionId: string, tombstone: SessionTombstone): void
  close(): void
}
