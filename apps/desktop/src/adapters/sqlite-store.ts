/**
 * `BrowserStore` 的 SQLite 实现入口（`node:sqlite` 同步 API；main 进程独占写句柄）。
 *
 * 按领域拆分为 `sqlite-store/` 子模块：
 * - `core.ts` / `row-readers.ts`：连接句柄、预编译缓存、SAVEPOINT 事务与类型收窄
 * - `migrations.ts`：幂等升库、破坏性备份守卫与历史补列/能力名对账
 * - `sessions.ts`：会话、两段式删除墓碑与窗口恢复
 * - `tabs.ts`：会话打开/最近关闭标签栈
 * - `bookmarks.ts`：扁平书签、v7 双作用域书签树与站点光栅图标
 * - `history-downloads.ts`：浏览历史（含 FTS5 trigram）与下载记录
 * - `passwords.ts`：双作用域已保存凭据密文
 * - `settings.ts`：应用设置、命名代理配置池与维护游标
 * - `control-decisions.ts`：配对、授权、确认卡与跨重启决定持久化
 */
import type { DecisionState } from '@ginko/desktop-contracts'
import { MIGRATIONS } from '@ginko/browser-core'
import type {
  AppSettingRecord,
  ApprovalCategory,
  ApprovalListFilter,
  ApprovalRecord,
  ApprovalStatus,
  BookmarkMoveTarget,
  BookmarkNode,
  BookmarkRecord,
  BookmarkRoot,
  BookmarkTarget,
  BrowserStore,
  ConfirmationRecord,
  DecisionListFilter,
  DownloadRecord,
  GrantRecord,
  HistoryEntryRecord,
  HistorySearchQuery,
  NewBookmarkNode,
  PairingRecord,
  PersistedDecisionRecord,
  ProxyProfile,
  ProxyProfileCreateInput,
  ProxyProfilePatch,
  SavedCredentialFilter,
  SavedCredentialKey,
  SavedCredentialRecord,
  SavedCredentialUpdatePatch,
  SchemaMigrationRecord,
  Session,
  SessionTabState,
  SessionTabStateRecord,
  SessionTombstone,
  SiteFaviconRecord,
  StoreDomain,
  WindowSessionRecord,
} from '@ginko/browser-core'
import * as bookmarks from './sqlite-store/bookmarks'
import * as controlDecisions from './sqlite-store/control-decisions'
import {
  SqliteStoreCore,
  type BackupFn,
  type SqliteBrowserStoreOptions,
  type SqliteMigrationOverrides,
} from './sqlite-store/core'
import * as historyDownloads from './sqlite-store/history-downloads'
import {
  DESTRUCTIVE_MIGRATION_EDGES,
  ensureSchema,
  isDestructiveMigration,
  listSchemaMigrations,
  resolveTargetVersion,
} from './sqlite-store/migrations'
import * as passwords from './sqlite-store/passwords'
import * as sessions from './sqlite-store/sessions'
import * as settings from './sqlite-store/settings'
import * as tabs from './sqlite-store/tabs'

export {
  DESTRUCTIVE_MIGRATION_EDGES,
  isDestructiveMigration,
  type BackupFn,
  type SqliteBrowserStoreOptions,
  type SqliteMigrationOverrides,
}

export class SqliteBrowserStore implements BrowserStore {
  readonly kind = 'sqlite' as const
  private readonly core: SqliteStoreCore

  constructor(options: SqliteBrowserStoreOptions) {
    const migrations = options.migrationOverrides ? options.migrationOverrides.migrations : MIGRATIONS
    const targetVersion = resolveTargetVersion(migrations, options.migrationOverrides !== undefined)
    const destructiveCheck = options.migrationOverrides
      ? options.migrationOverrides.isDestructive
      : isDestructiveMigration
    this.core = new SqliteStoreCore({ options, migrations, targetVersion, destructiveCheck })
    try {
      this.ensureSchema()
    } catch (error) {
      this.core.forceCloseOnInitError()
      throw error
    }
  }

  get schemaVersion(): number {
    return this.core.currentSchemaVersion
  }

  /** 供底层预编译语句缓存性能回归测试反射访问原生 `DatabaseSync` 句柄。 */
  protected get db() {
    return this.core.db
  }

  domainVersion(domain: StoreDomain): number {
    return this.core.domainVersion(domain)
  }

  ensureSchema(): void {
    ensureSchema(this.core)
  }

  transaction<T>(fn: () => T): T {
    return this.core.transaction(fn)
  }

  close(): void {
    this.core.close()
  }

  // ── 会话 / 墓碑 / 窗口恢复 ──────────────────────────────────────────────
  insertSession(session: Session): void {
    sessions.insertSession(this.core, session)
  }
  updateSession(session: Session): void {
    sessions.updateSession(this.core, session)
  }
  getSession(sessionId: string): Session | null {
    return sessions.getSession(this.core, sessionId)
  }
  listSessions(): Session[] {
    return sessions.listSessions(this.core)
  }
  touchSession(sessionId: string, lastUsedAt: number): void {
    sessions.touchSession(this.core, sessionId, lastUsedAt)
  }
  setSessionLastActiveTabUrl(sessionId: string, url: string | null): void {
    sessions.setSessionLastActiveTabUrl(this.core, sessionId, url)
  }
  getSessionLastActiveTabUrl(sessionId: string): string | null {
    return sessions.getSessionLastActiveTabUrl(this.core, sessionId)
  }
  deleteSessionWithTombstone(sessionId: string, tombstone: SessionTombstone): void {
    sessions.deleteSessionWithTombstone(this.core, sessionId, tombstone)
  }
  insertTombstone(tombstone: SessionTombstone): void {
    sessions.insertTombstone(this.core, tombstone)
  }
  getTombstone(sessionId: string): SessionTombstone | null {
    return sessions.getTombstone(this.core, sessionId)
  }
  listPendingTombstones(): SessionTombstone[] {
    return sessions.listPendingTombstones(this.core)
  }
  listTombstones(): SessionTombstone[] {
    return sessions.listTombstones(this.core)
  }
  markTombstonePurged(sessionId: string, purgedAt: number): void {
    sessions.markTombstonePurged(this.core, sessionId, purgedAt)
  }
  upsertWindowSession(record: WindowSessionRecord): void {
    sessions.upsertWindowSession(this.core, record)
  }
  listWindowSessions(): WindowSessionRecord[] {
    return sessions.listWindowSessions(this.core)
  }
  deleteWindowSession(windowId: string): boolean {
    return sessions.deleteWindowSession(this.core, windowId)
  }
  deleteWindowSessionsBySession(sessionId: string): number {
    return sessions.deleteWindowSessionsBySession(this.core, sessionId)
  }

  // ── 标签栈 ──────────────────────────────────────────────────────────────
  replaceSessionTabsState(sessionId: string, records: readonly SessionTabStateRecord[]): void {
    tabs.replaceSessionTabsState(this.core, sessionId, records)
  }
  listSessionTabsState(sessionId: string, state?: SessionTabState): SessionTabStateRecord[] {
    return tabs.listSessionTabsState(this.core, sessionId, state)
  }
  upsertSessionTabState(record: SessionTabStateRecord): void {
    tabs.upsertSessionTabState(this.core, record)
  }
  deleteSessionTabState(sessionId: string): void {
    tabs.deleteSessionTabState(this.core, sessionId)
  }

  // ── 书签与站点图标 ──────────────────────────────────────────────────────
  insertBookmark(bookmark: BookmarkRecord): void {
    bookmarks.insertBookmark(this.core, bookmark)
  }
  getBookmark(bookmarkId: string): BookmarkRecord | null {
    return bookmarks.getBookmark(this.core, bookmarkId)
  }
  deleteBookmark(bookmarkId: string): boolean {
    return bookmarks.deleteBookmark(this.core, bookmarkId)
  }
  listBookmarks(target: string | BookmarkTarget): BookmarkRecord[] {
    return bookmarks.listBookmarks(this.core, target)
  }
  listBookmarkUrls(target: string | BookmarkTarget): string[] {
    return bookmarks.listBookmarkUrls(this.core, target)
  }
  isUrlBookmarked(sessionId: string, url: string): boolean {
    return bookmarks.isUrlBookmarked(this.core, sessionId, url)
  }
  clearBookmarks(target: string | BookmarkTarget): number {
    return bookmarks.clearBookmarks(this.core, target)
  }
  listBookmarkTree(target: string | BookmarkTarget, root?: BookmarkRoot): BookmarkNode[] {
    return bookmarks.listBookmarkTree(this.core, target, root)
  }
  getBookmarkNode(nodeId: string): BookmarkNode | null {
    return bookmarks.getBookmarkNode(this.core, nodeId)
  }
  createBookmarkFolder(input: NewBookmarkNode & { kind: 'folder' }): BookmarkNode {
    return bookmarks.createBookmarkFolder(this.core, input)
  }
  updateBookmarkNode(nodeId: string, patch: { title?: string; url?: string }, now: number): BookmarkNode {
    return bookmarks.updateBookmarkNode(this.core, nodeId, patch, now)
  }
  moveBookmarkNode(nodeId: string, target: BookmarkMoveTarget, now: number): BookmarkNode {
    return bookmarks.moveBookmarkNode(this.core, nodeId, target, now)
  }
  removeBookmarkNode(nodeId: string): boolean {
    return bookmarks.removeBookmarkNode(this.core, nodeId)
  }
  insertImportedTree(nodes: readonly NewBookmarkNode[]): number {
    return bookmarks.insertImportedTree(this.core, nodes)
  }
  upsertSiteFavicon(record: SiteFaviconRecord): boolean {
    return bookmarks.upsertSiteFavicon(this.core, record)
  }
  getSiteFavicon(sessionId: string, origin: string): SiteFaviconRecord | null {
    return bookmarks.getSiteFavicon(this.core, sessionId, origin)
  }
  listSiteFavicons(sessionId: string, origins?: readonly string[]): Record<string, string> {
    return bookmarks.listSiteFavicons(this.core, sessionId, origins)
  }

  // ── 历史与下载 ──────────────────────────────────────────────────────────
  insertHistoryEntry(entry: Omit<HistoryEntryRecord, 'id'>): number {
    return historyDownloads.insertHistoryEntry(this.core, entry)
  }
  searchHistory(query: HistorySearchQuery): HistoryEntryRecord[] {
    return historyDownloads.searchHistory(this.core, query)
  }
  insertHistoryEntryIfAbsent(entry: Omit<HistoryEntryRecord, 'id'>): number {
    return historyDownloads.insertHistoryEntryIfAbsent(this.core, entry)
  }
  updateHistoryEntry(entryId: number, patch: { title?: string; visitedAt?: number }): boolean {
    return historyDownloads.updateHistoryEntry(this.core, entryId, patch)
  }
  deleteHistoryEntry(entryId: number, sessionId: string): boolean {
    return historyDownloads.deleteHistoryEntry(this.core, entryId, sessionId)
  }
  clearHistory(sessionId: string, fromTs?: number): number {
    return historyDownloads.clearHistory(this.core, sessionId, fromTs)
  }
  upsertDownload(record: DownloadRecord): void {
    historyDownloads.upsertDownload(this.core, record)
  }
  getDownload(downloadId: string): DownloadRecord | null {
    return historyDownloads.getDownload(this.core, downloadId)
  }
  listDownloads(sessionId: string): DownloadRecord[] {
    return historyDownloads.listDownloads(this.core, sessionId)
  }
  clearDownloads(sessionId: string): number {
    return historyDownloads.clearDownloads(this.core, sessionId)
  }
  interruptStaleDownloads(now: number): number {
    return historyDownloads.interruptStaleDownloads(this.core, now)
  }

  // ── 已保存站点凭据 ──────────────────────────────────────────────────────
  listSavedCredentials(filter?: SavedCredentialFilter): SavedCredentialRecord[] {
    return passwords.listSavedCredentials(this.core, filter)
  }
  getSavedCredential(id: string): SavedCredentialRecord | null {
    return passwords.getSavedCredential(this.core, id)
  }
  findSavedCredentialByKey(key: SavedCredentialKey, origin: string, username: string): SavedCredentialRecord | null {
    return passwords.findSavedCredentialByKey(this.core, key, origin, username)
  }
  upsertSavedCredential(record: SavedCredentialRecord): { record: SavedCredentialRecord; updated: boolean } {
    return passwords.upsertSavedCredential(this.core, record)
  }
  updateSavedCredential(id: string, patch: SavedCredentialUpdatePatch): SavedCredentialRecord {
    return passwords.updateSavedCredential(this.core, id, patch)
  }
  deleteSavedCredential(id: string): boolean {
    return passwords.deleteSavedCredential(this.core, id)
  }

  // ── 应用设置 / 代理配置池 / 维护游标 / schema 记录 ───────────────────────
  getSetting(key: string): unknown | null {
    return settings.getSetting(this.core, key)
  }
  setSetting(key: string, value: unknown, now: number): void {
    settings.setSetting(this.core, key, value, now)
  }
  deleteSetting(key: string): boolean {
    return settings.deleteSetting(this.core, key)
  }
  listSettings(): AppSettingRecord[] {
    return settings.listSettings(this.core)
  }
  listProxyProfiles(): ProxyProfile[] {
    return settings.listProxyProfiles(this.core)
  }
  getProxyProfile(id: string): ProxyProfile | null {
    return settings.getProxyProfile(this.core, id)
  }
  createProxyProfile(input: ProxyProfileCreateInput, now: number): ProxyProfile {
    return settings.createProxyProfile(this.core, input, now)
  }
  updateProxyProfile(id: string, patch: ProxyProfilePatch, now: number): ProxyProfile {
    return settings.updateProxyProfile(this.core, id, patch, now)
  }
  deleteProxyProfile(id: string): void {
    settings.deleteProxyProfile(this.core, id, () => this.listSessions())
  }
  getMaintenanceState(key: string): unknown | null {
    return settings.getMaintenanceState(this.core, key)
  }
  setMaintenanceState(key: string, value: unknown, now: number): void {
    settings.setMaintenanceState(this.core, key, value, now)
  }
  listSchemaMigrations(): SchemaMigrationRecord[] {
    return listSchemaMigrations(this.core)
  }

  // ── 控制面与决定持久化 ──────────────────────────────────────────────────
  insertPairing(record: PairingRecord): void {
    controlDecisions.insertPairing(this.core, record)
  }
  getPairing(clientId: string): PairingRecord | null {
    return controlDecisions.getPairing(this.core, clientId)
  }
  getPairingByTokenHash(tokenSha256: string): PairingRecord | null {
    return controlDecisions.getPairingByTokenHash(this.core, tokenSha256)
  }
  listPairings(): PairingRecord[] {
    return controlDecisions.listPairings(this.core)
  }
  markPairingSeen(clientId: string, lastSeenAt: number): void {
    controlDecisions.markPairingSeen(this.core, clientId, lastSeenAt)
  }
  revokePairing(clientId: string, revokedAt: number): void {
    controlDecisions.revokePairing(this.core, clientId, revokedAt)
  }
  deletePairing(clientId: string): void {
    controlDecisions.deletePairing(this.core, clientId)
  }
  insertGrant(record: GrantRecord): void {
    controlDecisions.insertGrant(this.core, record)
  }
  getGrant(grantId: string): GrantRecord | null {
    return controlDecisions.getGrant(this.core, grantId)
  }
  listGrants(clientId?: string): GrantRecord[] {
    return controlDecisions.listGrants(this.core, clientId)
  }
  revokeGrant(grantId: string, revokedAt: number): void {
    controlDecisions.revokeGrant(this.core, grantId, revokedAt)
  }
  listGrantsForValidation(): GrantRecord[] {
    return controlDecisions.listGrantsForValidation(this.core)
  }
  insertApproval(record: ApprovalRecord): void {
    controlDecisions.insertApproval(this.core, record)
  }
  getApproval(id: string): ApprovalRecord | null {
    return controlDecisions.getApproval(this.core, id)
  }
  listPendingApprovals(filter?: { category?: ApprovalCategory; clientId?: string }): ApprovalRecord[] {
    return controlDecisions.listPendingApprovals(this.core, filter)
  }
  listApprovals(filter?: ApprovalListFilter): ApprovalRecord[] {
    return controlDecisions.listApprovals(this.core, filter)
  }
  updateApproval(record: ApprovalRecord): void {
    controlDecisions.updateApproval(this.core, record)
  }
  transitionApprovalStatus(record: ApprovalRecord, expectedStatus: ApprovalStatus): boolean {
    return controlDecisions.transitionApprovalStatus(this.core, record, expectedStatus)
  }
  listConsumingApprovals(category?: ApprovalCategory): ApprovalRecord[] {
    return controlDecisions.listConsumingApprovals(this.core, category)
  }
  expireApprovals(now: number, filter?: { category?: ApprovalCategory; statuses?: readonly ApprovalStatus[] }): number {
    return controlDecisions.expireApprovals(this.core, now, filter)
  }
  pruneTerminalApprovals(category: ApprovalCategory, maxTerminalRecords: number): number {
    return controlDecisions.pruneTerminalApprovals(this.core, category, maxTerminalRecords)
  }
  insertConfirmation(record: ConfirmationRecord): void {
    controlDecisions.insertConfirmation(this.core, record)
  }
  getConfirmation(confirmationId: string): ConfirmationRecord | null {
    return controlDecisions.getConfirmation(this.core, confirmationId)
  }
  listPendingConfirmations(clientId?: string): ConfirmationRecord[] {
    return controlDecisions.listPendingConfirmations(this.core, clientId)
  }
  updateConfirmation(record: ConfirmationRecord): void {
    controlDecisions.updateConfirmation(this.core, record)
  }
  transitionConfirmationStatus(record: ConfirmationRecord, expectedStatus: ConfirmationRecord['status']): boolean {
    return controlDecisions.transitionConfirmationStatus(this.core, record, expectedStatus)
  }
  listConsumingConfirmations(): ConfirmationRecord[] {
    return controlDecisions.listConsumingConfirmations(this.core)
  }
  expireConfirmations(now: number): number {
    return controlDecisions.expireConfirmations(this.core, now)
  }
  expireConsumingConfirmations(now: number): number {
    return controlDecisions.expireConsumingConfirmations(this.core, now)
  }
  insertDecision(record: PersistedDecisionRecord): void {
    controlDecisions.insertDecision(this.core, record)
  }
  upsertDecision(record: PersistedDecisionRecord): void {
    controlDecisions.upsertDecision(this.core, record)
  }
  updateDecision(record: PersistedDecisionRecord): void {
    controlDecisions.updateDecision(this.core, record)
  }
  transitionDecisionState(record: PersistedDecisionRecord, expectedState: DecisionState): boolean {
    return controlDecisions.transitionDecisionState(this.core, record, expectedState)
  }
  getDecision(decisionId: string): PersistedDecisionRecord | null {
    return controlDecisions.getDecision(this.core, decisionId)
  }
  listPendingDecisions(): PersistedDecisionRecord[] {
    return controlDecisions.listPendingDecisions(this.core)
  }
  listDecisions(filter?: DecisionListFilter): PersistedDecisionRecord[] {
    return controlDecisions.listDecisions(this.core, filter)
  }
  pruneTerminalDecisions(maxTerminalRecords: number): number {
    return controlDecisions.pruneTerminalDecisions(this.core, maxTerminalRecords)
  }
}
