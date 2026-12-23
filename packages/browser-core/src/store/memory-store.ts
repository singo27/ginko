/**
 * `BrowserStore` 的内存实现（单测 / 逻辑验证用；生产用 `src/adapters/sqlite-store.ts`）。
 *
 * 与 SQLite 实现保持同一套语义（session-model §2.2；控制面表见 control-plane §3.1）：
 * - 主键冲突抛 `INVALID_INPUT`，行不存在抛 `NOT_FOUND`；
 * - 列表排序与 SQL 实现逐条对齐（见各方法注释）；
 * - `transaction()` 抛错时回滚到进入前快照；
 * - `deleteSessionWithTombstone` 的级联语义与 DDL 的 `ON DELETE CASCADE` 一致
 *   （tabs / bookmarks / history 删除，downloads 保留）；
 * - 控制面端口：`revokePairing` / `revokeGrant` 幂等（保留首次 `revokedAt`）；
 *   `expireConfirmations` 只影响 `pending` / `approved_once` 并写 `resolvedAt`。
 */
import { GinkoError } from '../errors'
import { SCHEMA_VERSION } from './schema'
import { newId } from '../ids'
import { BOOKMARK_MAX_NESTING, FAVICON_MAX_ORIGINS_PER_SESSION, MAX_BOOKMARK_TITLE_CHARS } from '../limits'
import { MIGRATIONS } from './schema'
import { flattenBookmarkNodes } from './bookmark-tree'
import type { DecisionKind, DecisionState } from '@ginko/contracts'
import type {
  AppSettingRecord,
  BookmarkMoveTarget,
  BookmarkNode,
  BookmarkRecord,
  BookmarkRoot,
  BookmarkScope,
  BookmarkTarget,
  BrowserStore,
  ConfirmationRecord,
  DecisionListFilter,
  DownloadRecord,
  GrantRecord,
  HistoryEntryRecord,
  HistorySearchQuery,
  MaintenanceStateRecord,
  NewBookmarkNode,
  PairingRecord,
  PersistedDecisionRecord,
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
} from './types'
import {
  SOFTWARE_PROXY_SETTING_KEY,
  assertProxyProfileNotInUse,
  normalizeProxyProfileFields,
  normalizeSoftwareProxy,
  type Session,
} from '../session/types'
import type { SessionTabState, SessionTabStateRecord } from '../tab/types'

function buildProxyProfile(
  input: ProxyProfileCreateInput,
  id: string,
  createdAt: number,
  updatedAt: number,
): ProxyProfile {
  const fields = normalizeProxyProfileFields(input)
  const profile: ProxyProfile = {
    id,
    name: fields.name,
    protocol: fields.protocol,
    host: fields.host,
    port: fields.port,
    hasCredential: false,
    createdAt,
    updatedAt,
  }
  if (fields.bypassList !== undefined) profile.bypassList = fields.bypassList
  return profile
}

function applyProxyProfilePatch(current: ProxyProfile, patch: ProxyProfilePatch, now: number): ProxyProfile {
  const next = buildProxyProfile(
    {
      name: patch.name ?? current.name,
      protocol: patch.protocol ?? current.protocol,
      host: patch.host ?? current.host,
      port: patch.port ?? current.port,
      ...(patch.bypassList === null ? {} : { bypassList: patch.bypassList ?? current.bypassList }),
    },
    current.id,
    current.createdAt,
    now,
  )
  next.hasCredential = patch.hasCredential ?? current.hasCredential
  return next
}

function requireTitle(title: string): string {
  const trimmed = title.trim()
  if (trimmed === '') throw new GinkoError('INVALID_INPUT', '书签标题不能为空')
  if (trimmed.length > MAX_BOOKMARK_TITLE_CHARS) {
    throw new GinkoError('INVALID_INPUT', `书签标题不能超过 ${MAX_BOOKMARK_TITLE_CHARS} 字符`)
  }
  return trimmed
}

type Snapshot = {
  sessions: Map<string, Session>
  lastActiveTabUrls: Map<string, string | null>
  tombstones: Map<string, SessionTombstone>
  tabsState: Map<string, SessionTabStateRecord>
  bookmarks: Map<string, BookmarkRecord>
  bookmarkNodes: Map<string, BookmarkNode>
  siteFavicons: Map<string, SiteFaviconRecord>
  savedCredentials: Map<string, SavedCredentialRecord>
  history: HistoryEntryRecord[]
  historySeq: number
  downloads: Map<string, DownloadRecord>
  settings: Map<string, AppSettingRecord>
  proxyProfiles: Map<string, ProxyProfile>
  windows: Map<string, WindowSessionRecord>
  maintenance: Map<string, MaintenanceStateRecord>
  pairings: Map<string, PairingRecord>
  grants: Map<string, GrantRecord>
  confirmations: Map<string, ConfirmationRecord>
  decisions: Map<string, PersistedDecisionRecord>
}

const VALID_DECISION_KINDS: ReadonlySet<DecisionKind> = new Set(['ui', 'security', 'grant', 'gate'])
const VALID_DECISION_STATES: ReadonlySet<DecisionState> = new Set([
  'pending',
  'resolved',
  'cancelled',
  'expired',
  'superseded',
])

function normalizePersistedDecision(record: PersistedDecisionRecord): PersistedDecisionRecord {
  if (record.decisionId.trim() === '') {
    throw new GinkoError('INVALID_INPUT', 'decisionId 不能为空')
  }
  if (!VALID_DECISION_KINDS.has(record.kind)) {
    throw new GinkoError('INVALID_INPUT', `未知决定类型：${String(record.kind)}`)
  }
  if (!VALID_DECISION_STATES.has(record.state)) {
    throw new GinkoError('INVALID_INPUT', `未知决定状态：${String(record.state)}`)
  }
  const normalized: PersistedDecisionRecord = {
    decisionId: record.decisionId,
    kind: record.kind,
    scope: clone(record.scope),
    state: record.state,
    title: record.title,
    actions: clone(record.actions),
    cancelable: Boolean(record.cancelable),
    presentation: record.presentation === null ? null : clone(record.presentation),
    audit: clone(record.audit),
    cause: clone(record.cause),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    ...(record.message !== undefined ? { message: record.message } : {}),
    ...(record.detail !== undefined ? { detail: record.detail } : {}),
    ...(record.defaultActionId !== undefined ? { defaultActionId: record.defaultActionId } : {}),
    ...(record.reasonRequired !== undefined ? { reasonRequired: Boolean(record.reasonRequired) } : {}),
    ...(record.resolvedAt !== undefined ? { resolvedAt: record.resolvedAt } : {}),
    ...(record.resolution !== undefined ? { resolution: clone(record.resolution) } : {}),
    ...(record.hasContinuation === true ? { hasContinuation: true } : {}),
    ...(record.auditMeta !== undefined ? { auditMeta: clone(record.auditMeta) } : {}),
  }
  return normalized
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeBookmarkTarget(target: string | BookmarkTarget): BookmarkTarget {
  return typeof target === 'string' ? { scope: 'session', sessionId: target } : target
}

function matchesBookmarkTarget(node: BookmarkNode, target: BookmarkTarget): boolean {
  if (target.scope === 'global') return node.scope === 'global'
  return node.scope === 'session' && node.sessionId === target.sessionId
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

/** 内存 Store：所有方法同步（与 node:sqlite 接口一致，便于共享契约测试）。 */
export class MemoryBrowserStore implements BrowserStore {
  readonly kind = 'memory' as const
  readonly schemaVersion: number = SCHEMA_VERSION

  private sessions = new Map<string, Session>()
  private lastActiveTabUrls = new Map<string, string | null>()
  private tombstones = new Map<string, SessionTombstone>()
  private tabsState = new Map<string, SessionTabStateRecord>()
  private bookmarks = new Map<string, BookmarkRecord>()
  private bookmarkNodes = new Map<string, BookmarkNode>()
  private siteFavicons = new Map<string, SiteFaviconRecord>()
  private savedCredentials = new Map<string, SavedCredentialRecord>()
  private history: HistoryEntryRecord[] = []
  private historySeq = 0
  private downloads = new Map<string, DownloadRecord>()
  private settings = new Map<string, AppSettingRecord>()
  private proxyProfiles = new Map<string, ProxyProfile>()
  private windows = new Map<string, WindowSessionRecord>()
  private maintenance = new Map<string, MaintenanceStateRecord>()
  private pairings = new Map<string, PairingRecord>()
  private grants = new Map<string, GrantRecord>()
  private confirmations = new Map<string, ConfirmationRecord>()
  private decisions = new Map<string, PersistedDecisionRecord>()
  private readonly domainVersions: Record<StoreDomain, number> = {
    settings: 0,
    sessions: 0,
    downloads: 0,
    bookmarks: 0,
  }
  private migrations: SchemaMigrationRecord[] = MIGRATIONS.map((migration) => ({
    version: migration.version,
    appliedAt: 0,
  }))

  domainVersion(domain: StoreDomain): number {
    return this.domainVersions[domain]
  }

  private bumpDomain(domain: StoreDomain): void {
    this.domainVersions[domain] += 1
  }

  // ── 事务 ─────────────────────────────────────────────────────────────────

  private snapshot(): Snapshot {
    return clone({
      sessions: this.sessions,
      lastActiveTabUrls: this.lastActiveTabUrls,
      tombstones: this.tombstones,
      tabsState: this.tabsState,
      bookmarks: this.bookmarks,
      bookmarkNodes: this.bookmarkNodes,
      siteFavicons: this.siteFavicons,
      savedCredentials: this.savedCredentials,
      history: this.history,
      historySeq: this.historySeq,
      downloads: this.downloads,
      settings: this.settings,
      proxyProfiles: this.proxyProfiles,
      windows: this.windows,
      maintenance: this.maintenance,
      pairings: this.pairings,
      grants: this.grants,
      confirmations: this.confirmations,
      decisions: this.decisions,
    })
  }

  private restore(snapshot: Snapshot): void {
    this.sessions = snapshot.sessions
    this.lastActiveTabUrls = snapshot.lastActiveTabUrls
    this.tombstones = snapshot.tombstones
    this.tabsState = snapshot.tabsState
    this.bookmarks = snapshot.bookmarks
    this.bookmarkNodes = snapshot.bookmarkNodes
    this.siteFavicons = snapshot.siteFavicons
    this.savedCredentials = snapshot.savedCredentials
    this.history = snapshot.history
    this.historySeq = snapshot.historySeq
    this.downloads = snapshot.downloads
    this.settings = snapshot.settings
    this.proxyProfiles = snapshot.proxyProfiles
    this.windows = snapshot.windows
    this.maintenance = snapshot.maintenance
    this.pairings = snapshot.pairings
    this.grants = snapshot.grants
    this.confirmations = snapshot.confirmations
    this.decisions = snapshot.decisions
  }

  transaction<T>(fn: () => T): T {
    const snapshot = this.snapshot()
    try {
      return fn()
    } catch (error) {
      this.restore(snapshot)
      throw error
    }
  }

  // ── 会话 ─────────────────────────────────────────────────────────────────

  insertSession(session: Session): void {
    if (this.sessions.has(session.id)) {
      throw new GinkoError('INVALID_INPUT', `会话已存在：${session.id}`)
    }
    if (this.tombstones.has(session.id)) {
      throw new GinkoError('INVALID_INPUT', `会话 ID 已在墓碑中永久退役，禁止复用：${session.id}`)
    }
    for (const existing of this.sessions.values()) {
      if (existing.partitionKey === session.partitionKey) {
        throw new GinkoError('INVALID_INPUT', `partitionKey 已存在：${session.partitionKey}`)
      }
    }
    this.sessions.set(session.id, clone(session))
    this.lastActiveTabUrls.set(session.id, null)
    this.bumpDomain('sessions')
  }

  updateSession(session: Session): void {
    if (!this.sessions.has(session.id)) {
      throw new GinkoError('NOT_FOUND', `会话不存在：${session.id}`)
    }
    // 与 SQL 实现一致：更新除 last_active_tab_url 外的全部列
    this.sessions.set(session.id, clone(session))
    this.bumpDomain('sessions')
  }

  getSession(sessionId: string): Session | null {
    const session = this.sessions.get(sessionId)
    return session ? clone(session) : null
  }

  listSessions(): Session[] {
    return [...this.sessions.values()]
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.id, b.id))
      .map((session) => clone(session))
  }

  touchSession(sessionId: string, lastUsedAt: number): void {
    const session = this.sessions.get(sessionId)
    if (!session) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    session.lastUsedAt = lastUsedAt
    this.bumpDomain('sessions')
  }

  setSessionLastActiveTabUrl(sessionId: string, url: string | null): void {
    if (!this.sessions.has(sessionId)) {
      throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    }
    this.lastActiveTabUrls.set(sessionId, url)
    this.bumpDomain('sessions')
  }

  getSessionLastActiveTabUrl(sessionId: string): string | null {
    if (!this.sessions.has(sessionId)) {
      throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    }
    return this.lastActiveTabUrls.get(sessionId) ?? null
  }

  deleteSessionWithTombstone(sessionId: string, tombstone: SessionTombstone): void {
    this.transaction(() => {
      if (tombstone.sessionId !== sessionId) {
        throw new GinkoError('INVALID_INPUT', '墓碑 sessionId 与待删会话不一致')
      }
      if (!this.sessions.has(sessionId)) {
        throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
      }
      if (this.tombstones.has(sessionId)) {
        throw new GinkoError('INVALID_INPUT', `墓碑已存在：${sessionId}`)
      }
      for (const existing of this.tombstones.values()) {
        if (existing.partitionKey === tombstone.partitionKey) {
          throw new GinkoError('INVALID_INPUT', `墓碑 partitionKey 已存在：${tombstone.partitionKey}`)
        }
      }
      // ON DELETE CASCADE：会话删除时清理 tabs_state / bookmarks / history；downloads 保留
      this.sessions.delete(sessionId)
      this.lastActiveTabUrls.delete(sessionId)
      for (const [id, record] of this.tabsState) {
        if (record.sessionId === sessionId) this.tabsState.delete(id)
      }
      for (const [id, record] of this.bookmarks) {
        if (record.sessionId === sessionId) this.bookmarks.delete(id)
      }
      for (const [id, record] of this.bookmarkNodes) {
        if (record.sessionId === sessionId) this.bookmarkNodes.delete(id)
      }
      for (const [key, record] of this.siteFavicons) {
        if (record.sessionId === sessionId) this.siteFavicons.delete(key)
      }
      for (const [id, record] of this.savedCredentials) {
        if (record.sessionId === sessionId) this.savedCredentials.delete(id)
      }
      this.history = this.history.filter((entry) => entry.sessionId !== sessionId)
      for (const [windowId, record] of this.windows) {
        if (record.sessionId === sessionId) this.windows.delete(windowId)
      }
      this.tombstones.set(sessionId, clone(tombstone))
      this.bumpDomain('sessions')
      this.bumpDomain('bookmarks')
    })
  }

  // ── 墓碑 ─────────────────────────────────────────────────────────────────

  insertTombstone(tombstone: SessionTombstone): void {
    if (this.tombstones.has(tombstone.sessionId)) {
      throw new GinkoError('INVALID_INPUT', `墓碑已存在：${tombstone.sessionId}`)
    }
    for (const existing of this.tombstones.values()) {
      if (existing.partitionKey === tombstone.partitionKey) {
        throw new GinkoError('INVALID_INPUT', `墓碑 partitionKey 已存在：${tombstone.partitionKey}`)
      }
    }
    this.tombstones.set(tombstone.sessionId, clone(tombstone))
  }

  getTombstone(sessionId: string): SessionTombstone | null {
    const tombstone = this.tombstones.get(sessionId)
    return tombstone ? clone(tombstone) : null
  }

  listPendingTombstones(): SessionTombstone[] {
    return [...this.tombstones.values()]
      .filter((tombstone) => tombstone.purgedAt === null)
      .sort((a, b) => a.deletedAt - b.deletedAt || compareText(a.sessionId, b.sessionId))
      .map((tombstone) => clone(tombstone))
  }

  listTombstones(): SessionTombstone[] {
    return [...this.tombstones.values()]
      .sort((a, b) => a.deletedAt - b.deletedAt || compareText(a.sessionId, b.sessionId))
      .map((tombstone) => clone(tombstone))
  }

  markTombstonePurged(sessionId: string, purgedAt: number): void {
    const tombstone = this.tombstones.get(sessionId)
    if (!tombstone) throw new GinkoError('NOT_FOUND', `墓碑不存在：${sessionId}`)
    tombstone.purgedAt = purgedAt
  }

  // ── 标签栈 ───────────────────────────────────────────────────────────────

  replaceSessionTabsState(sessionId: string, records: readonly SessionTabStateRecord[]): void {
    this.transaction(() => {
      for (const [id, record] of this.tabsState) {
        if (record.sessionId === sessionId) this.tabsState.delete(id)
      }
      for (const record of records) {
        if (record.sessionId !== sessionId) {
          throw new GinkoError('INVALID_INPUT', '标签栈记录的 sessionId 与替换目标不一致')
        }
        if (this.tabsState.has(record.id)) {
          throw new GinkoError('INVALID_INPUT', `标签栈记录已存在：${record.id}`)
        }
        this.tabsState.set(record.id, clone(record))
      }
    })
  }

  listSessionTabsState(sessionId: string, state?: SessionTabState): SessionTabStateRecord[] {
    return [...this.tabsState.values()]
      .filter((record) => record.sessionId === sessionId && (state === undefined || record.state === state))
      .sort((a, b) => a.position - b.position || compareText(a.id, b.id))
      .map((record) => clone(record))
  }

  upsertSessionTabState(record: SessionTabStateRecord): void {
    this.tabsState.set(record.id, clone(record))
  }

  deleteSessionTabState(sessionId: string): void {
    for (const [id, record] of this.tabsState) {
      if (record.sessionId === sessionId) this.tabsState.delete(id)
    }
  }

  // ── 书签 ─────────────────────────────────────────────────────────────────

  insertBookmark(bookmark: BookmarkRecord): void {
    if (this.bookmarks.has(bookmark.id)) {
      throw new GinkoError('INVALID_INPUT', `书签已存在：${bookmark.id}`)
    }
    this.bookmarks.set(bookmark.id, clone(bookmark))
    this.bumpDomain('bookmarks')
  }

  getBookmark(bookmarkId: string): BookmarkRecord | null {
    const record = this.bookmarks.get(bookmarkId)
    return record === undefined ? null : clone(record)
  }

  deleteBookmark(bookmarkId: string): boolean {
    const deleted = this.bookmarks.delete(bookmarkId)
    if (deleted) this.bumpDomain('bookmarks')
    return deleted
  }

  /** 树优先；树为空时回退旧扁平行（升级后未重导的过渡态；仅 session 作用域有旧表）。 */
  listBookmarks(target: string | BookmarkTarget): BookmarkRecord[] {
    const resolved = normalizeBookmarkTarget(target)
    const tree = flattenBookmarkNodes(this.listBookmarkTree(resolved), resolved)
    if (tree.length > 0 || resolved.scope === 'global') return tree
    return [...this.bookmarks.values()]
      .filter((bookmark) => bookmark.sessionId === resolved.sessionId)
      .sort(
        (a, b) =>
          compareText(a.folder, b.folder) ||
          a.position - b.position ||
          a.createdAt - b.createdAt ||
          compareText(a.id, b.id),
      )
      .map((bookmark) => clone(bookmark))
  }

  listBookmarkUrls(target: string | BookmarkTarget): string[] {
    const resolved = normalizeBookmarkTarget(target)
    const urls: string[] = []
    if (resolved.scope === 'session') {
      const legacy = [...this.bookmarks.values()]
        .filter((bookmark) => bookmark.sessionId === resolved.sessionId)
        .sort(
          (a, b) =>
            compareText(a.folder, b.folder) ||
            a.position - b.position ||
            a.createdAt - b.createdAt ||
            compareText(a.id, b.id),
        )
      for (const bookmark of legacy) urls.push(bookmark.url)
    }
    for (const node of this.listBookmarkTree(resolved)) {
      if (node.kind === 'url' && node.url !== null) urls.push(node.url)
    }
    return urls
  }

  isUrlBookmarked(sessionId: string, url: string): boolean {
    for (const bookmark of this.bookmarks.values()) {
      if (bookmark.sessionId === sessionId && bookmark.url === url) return true
    }
    for (const node of this.bookmarkNodes.values()) {
      if ((node.scope === 'global' || node.sessionId === sessionId) && node.kind === 'url' && node.url === url) {
        return true
      }
    }
    return false
  }

  clearBookmarks(target: string | BookmarkTarget): number {
    const resolved = normalizeBookmarkTarget(target)
    let deleted = 0
    if (resolved.scope === 'session') {
      for (const [id, bookmark] of this.bookmarks) {
        if (bookmark.sessionId === resolved.sessionId) {
          this.bookmarks.delete(id)
          deleted += 1
        }
      }
    }
    for (const [id, node] of this.bookmarkNodes) {
      if (matchesBookmarkTarget(node, resolved)) {
        this.bookmarkNodes.delete(id)
        deleted += 1
      }
    }
    this.bumpDomain('bookmarks')
    return deleted
  }

  // ── 书签树（schema v7 双作用域）──────────────────────────────────────────

  listBookmarkTree(target: string | BookmarkTarget, root?: BookmarkRoot): BookmarkNode[] {
    const resolved = normalizeBookmarkTarget(target)
    return [...this.bookmarkNodes.values()]
      .filter((node) => matchesBookmarkTarget(node, resolved) && (root === undefined || node.root === root))
      .sort(
        (a, b) =>
          compareText(a.root, b.root) ||
          compareText(a.parentId, b.parentId) ||
          a.position - b.position ||
          a.createdAt - b.createdAt ||
          compareText(a.id, b.id),
      )
      .map((node) => clone(node))
  }

  getBookmarkNode(nodeId: string): BookmarkNode | null {
    const node = this.bookmarkNodes.get(nodeId)
    return node === undefined ? null : clone(node)
  }

  createBookmarkFolder(input: NewBookmarkNode & { kind: 'folder' }): BookmarkNode {
    const { scope, sessionId } = resolveBookmarkScopeAndSession(input.scope, input.sessionId)
    if (sessionId !== null && !this.sessions.has(sessionId)) {
      throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    }
    const now = input.createdAt ?? Date.now()
    const id = input.id ?? newId('bm', now)
    if (this.bookmarkNodes.has(id)) {
      throw new GinkoError('INVALID_INPUT', `书签节点已存在：${id}`)
    }
    const parent = this.requireParent(scope, sessionId, input.root, input.parentId)
    void parent
    if (this.ancestorDepth(input.parentId) + 1 > BOOKMARK_MAX_NESTING) {
      throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
    }
    const position = this.nextPosition(scope, sessionId, input.root, input.parentId)
    const node: BookmarkNode = {
      id,
      scope,
      sessionId,
      parentId: input.parentId,
      root: input.root,
      kind: 'folder',
      title: requireTitle(input.title),
      url: null,
      position,
      createdAt: now,
      updatedAt: input.updatedAt ?? now,
    }
    this.bookmarkNodes.set(node.id, node)
    this.bumpDomain('bookmarks')
    return clone(node)
  }

  updateBookmarkNode(nodeId: string, patch: { title?: string; url?: string }, now: number): BookmarkNode {
    const node = this.requireNode(nodeId)
    if (patch.title !== undefined) node.title = requireTitle(patch.title)
    if (patch.url !== undefined) {
      if (node.kind !== 'url') throw new GinkoError('INVALID_INPUT', '文件夹不能修改 URL')
      const url = patch.url.trim()
      if (url === '') throw new GinkoError('INVALID_INPUT', '书签 URL 不能为空')
      node.url = url
    }
    node.updatedAt = now
    this.bumpDomain('bookmarks')
    return clone(node)
  }

  moveBookmarkNode(nodeId: string, target: BookmarkMoveTarget, now: number): BookmarkNode {
    const node = this.requireNode(nodeId)
    const previousScope = node.scope
    const previousSessionId = node.sessionId
    const previousParent = node.parentId
    const previousRoot = node.root
    const requestedScope = target.scope ?? previousScope
    const requestedSessionId =
      requestedScope === 'global'
        ? (target.sessionId ?? null)
        : target.sessionId !== undefined
          ? target.sessionId
          : previousSessionId
    const { scope: targetScope, sessionId: targetSessionId } = resolveBookmarkScopeAndSession(
      requestedScope,
      requestedSessionId,
    )
    if (targetSessionId !== null && !this.sessions.has(targetSessionId)) {
      throw new GinkoError('NOT_FOUND', `会话不存在：${targetSessionId}`)
    }
    if (target.parentId === nodeId) throw new GinkoError('INVALID_INPUT', '不能把节点移动到自身之下')
    this.requireParent(targetScope, targetSessionId, target.root, target.parentId)
    let cursor = target.parentId
    const seen = new Set<string>()
    let targetDepth = 1
    while (cursor !== '') {
      targetDepth += 1
      if (targetDepth > BOOKMARK_MAX_NESTING) {
        throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
      }
      if (cursor === nodeId) throw new GinkoError('INVALID_INPUT', '不能把节点移动到自己的子树下')
      if (seen.has(cursor)) throw new GinkoError('INVALID_INPUT', '书签树存在环')
      seen.add(cursor)
      const parent = this.bookmarkNodes.get(cursor)
      if (parent === undefined) break
      cursor = parent.parentId
    }
    const height = this.subtreeHeight(nodeId)
    if (targetDepth + height > BOOKMARK_MAX_NESTING) {
      throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
    }
    node.scope = targetScope
    node.sessionId = targetSessionId
    node.parentId = target.parentId
    node.root = target.root
    if (previousRoot !== target.root || previousScope !== targetScope || previousSessionId !== targetSessionId) {
      const stack = [nodeId]
      while (stack.length > 0) {
        const current = stack.pop()
        if (current === undefined) break
        for (const child of this.bookmarkNodes.values()) {
          if (child.parentId !== current) continue
          child.scope = targetScope
          child.sessionId = targetSessionId
          child.root = target.root
          child.updatedAt = now
          stack.push(child.id)
        }
      }
    }
    node.updatedAt = now
    this.normalizeSiblings(previousScope, previousSessionId, previousRoot, previousParent, now)
    if (target.position !== undefined) {
      const siblings = [...this.bookmarkNodes.values()]
        .filter(
          (item) =>
            item.id !== nodeId &&
            item.scope === targetScope &&
            item.sessionId === targetSessionId &&
            item.root === target.root &&
            item.parentId === target.parentId,
        )
        .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt || compareText(a.id, b.id))
      const clamped = Math.max(0, Math.min(Math.trunc(target.position), siblings.length))
      siblings.splice(clamped, 0, node)
      siblings.forEach((item, index) => {
        item.position = index
        item.updatedAt = now
      })
    } else {
      node.position = this.nextPosition(targetScope, targetSessionId, target.root, target.parentId, nodeId)
      this.normalizeSiblings(targetScope, targetSessionId, target.root, target.parentId, now)
    }
    this.bumpDomain('bookmarks')
    return clone(node)
  }

  removeBookmarkNode(nodeId: string): boolean {
    if (!this.bookmarkNodes.has(nodeId)) return false
    const doomed = new Set<string>([nodeId])
    let changed = true
    while (changed) {
      changed = false
      for (const node of this.bookmarkNodes.values()) {
        if (node.parentId !== '' && doomed.has(node.parentId) && !doomed.has(node.id)) {
          doomed.add(node.id)
          changed = true
        }
      }
    }
    for (const id of doomed) this.bookmarkNodes.delete(id)
    this.bumpDomain('bookmarks')
    return true
  }

  insertImportedTree(nodes: readonly NewBookmarkNode[]): number {
    return this.transaction(() => {
      let inserted = 0
      for (const input of nodes) {
        if (input.id !== undefined && this.bookmarkNodes.has(input.id)) continue
        const { scope, sessionId } = resolveBookmarkScopeAndSession(input.scope, input.sessionId)
        if (sessionId !== null && !this.sessions.has(sessionId)) {
          throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
        }
        this.requireParent(scope, sessionId, input.root, input.parentId)
        if (this.ancestorDepth(input.parentId) + 1 > BOOKMARK_MAX_NESTING) {
          throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
        }
        const createdAt = input.createdAt ?? Date.now()
        const position = input.position ?? 0
        for (const existing of this.bookmarkNodes.values()) {
          if (
            existing.scope === scope &&
            existing.sessionId === sessionId &&
            existing.root === input.root &&
            existing.parentId === input.parentId &&
            existing.position === position
          ) {
            throw new GinkoError('INVALID_INPUT', `同父节点下书签 position=${position} 重复`)
          }
        }
        const node: BookmarkNode = {
          id: input.id ?? newId('bm', createdAt),
          scope,
          sessionId,
          parentId: input.parentId,
          root: input.root,
          kind: input.kind,
          title:
            input.kind === 'folder' ? requireTitle(input.title) : input.title.trim().slice(0, MAX_BOOKMARK_TITLE_CHARS),
          url: input.kind === 'url' ? (input.url ?? null) : null,
          position,
          createdAt,
          updatedAt: input.updatedAt ?? createdAt,
        }
        if (node.kind === 'url' && (node.url === null || node.url === '')) {
          throw new GinkoError('INVALID_INPUT', '导入书签缺少 URL')
        }
        this.bookmarkNodes.set(node.id, node)
        inserted += 1
      }
      if (inserted > 0) this.bumpDomain('bookmarks')
      return inserted
    })
  }

  private ancestorDepth(parentId: string): number {
    let cursor = parentId
    const seen = new Set<string>()
    let depth = 0
    while (cursor !== '') {
      if (seen.has(cursor)) throw new GinkoError('INVALID_INPUT', '书签树存在环')
      seen.add(cursor)
      depth += 1
      const parent = this.bookmarkNodes.get(cursor)
      if (parent === undefined) break
      cursor = parent.parentId
    }
    return depth
  }

  private subtreeHeight(rootId: string): number {
    const childrenByParent = new Map<string, string[]>()
    for (const node of this.bookmarkNodes.values()) {
      if (node.parentId === '') continue
      const list = childrenByParent.get(node.parentId)
      if (list === undefined) childrenByParent.set(node.parentId, [node.id])
      else list.push(node.id)
    }
    let maxHeight = 0
    const visited = new Set<string>([rootId])
    const stack: Array<{ id: string; height: number }> = [{ id: rootId, height: 0 }]
    while (stack.length > 0) {
      const current = stack.pop()!
      if (current.height > maxHeight) maxHeight = current.height
      const children = childrenByParent.get(current.id)
      if (children === undefined) continue
      for (const childId of children) {
        if (visited.has(childId)) continue
        visited.add(childId)
        stack.push({ id: childId, height: current.height + 1 })
      }
    }
    return maxHeight
  }

  private requireNode(nodeId: string): BookmarkNode {
    const node = this.bookmarkNodes.get(nodeId)
    if (node === undefined) throw new GinkoError('NOT_FOUND', `书签节点不存在：${nodeId}`)
    return node
  }

  private requireParent(
    scope: BookmarkScope,
    sessionId: string | null,
    root: BookmarkRoot,
    parentId: string,
  ): BookmarkNode | null {
    if (parentId === '') return null
    const parent = this.bookmarkNodes.get(parentId)
    if (parent === undefined) throw new GinkoError('NOT_FOUND', `父书签节点不存在：${parentId}`)
    if (parent.scope !== scope || parent.sessionId !== sessionId) {
      throw new GinkoError('INVALID_INPUT', '父节点不属于同一作用域或身份')
    }
    if (parent.root !== root) throw new GinkoError('INVALID_INPUT', '父节点不属于同一根')
    if (parent.kind !== 'folder') throw new GinkoError('INVALID_INPUT', '父节点必须是文件夹')
    return parent
  }

  private nextPosition(
    scope: BookmarkScope,
    sessionId: string | null,
    root: BookmarkRoot,
    parentId: string,
    excludeId?: string,
  ): number {
    let max = -1
    for (const node of this.bookmarkNodes.values()) {
      if (node.scope !== scope || node.sessionId !== sessionId || node.root !== root || node.parentId !== parentId) {
        continue
      }
      if (node.id === excludeId) continue
      if (node.position > max) max = node.position
    }
    return max + 1
  }

  private normalizeSiblings(
    scope: BookmarkScope,
    sessionId: string | null,
    root: BookmarkRoot,
    parentId: string,
    now: number,
  ): void {
    const siblings = [...this.bookmarkNodes.values()]
      .filter(
        (node) =>
          node.scope === scope && node.sessionId === sessionId && node.root === root && node.parentId === parentId,
      )
      .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt || compareText(a.id, b.id))
    siblings.forEach((node, index) => {
      if (node.position !== index) {
        node.position = index
        node.updatedAt = now
      }
    })
  }

  // ── 站点图标（schema v5）─────────────────────────────────────────────────

  upsertSiteFavicon(record: SiteFaviconRecord): boolean {
    if (!this.sessions.has(record.sessionId)) {
      throw new GinkoError('NOT_FOUND', `会话不存在：${record.sessionId}`)
    }
    if (record.origin.trim() === '' || record.dataUrl.trim() === '') {
      throw new GinkoError('INVALID_INPUT', '站点图标的 origin 与 dataUrl 不能为空')
    }
    const key = `${record.sessionId}\u0000${record.origin}`
    const existing = this.siteFavicons.get(key)
    const changed = existing === undefined || existing.dataUrl !== record.dataUrl
    this.siteFavicons.set(key, clone(record))

    const sessionEntries = [...this.siteFavicons.entries()]
      .filter(([, item]) => item.sessionId === record.sessionId)
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt || compareText(a[1].origin, b[1].origin))
    const excess = sessionEntries.length - FAVICON_MAX_ORIGINS_PER_SESSION
    if (excess > 0) {
      for (let index = 0; index < excess; index += 1) {
        const entry = sessionEntries[index]
        if (entry !== undefined) this.siteFavicons.delete(entry[0])
      }
    }
    return changed
  }

  getSiteFavicon(sessionId: string, origin: string): SiteFaviconRecord | null {
    const found = this.siteFavicons.get(`${sessionId}\u0000${origin}`)
    return found === undefined ? null : clone(found)
  }

  listSiteFavicons(sessionId: string, origins?: readonly string[]): Record<string, string> {
    if (origins !== undefined && origins.length === 0) return {}
    const wanted = origins === undefined ? null : new Set(origins)
    const result: Record<string, string> = {}
    for (const record of this.siteFavicons.values()) {
      if (record.sessionId !== sessionId) continue
      if (wanted !== null && !wanted.has(record.origin)) continue
      result[record.origin] = record.dataUrl
    }
    return result
  }

  // ── 历史 ─────────────────────────────────────────────────────────────────

  insertHistoryEntry(entry: Omit<HistoryEntryRecord, 'id'>): number {
    const duplicate = this.history.find(
      (item) => item.sessionId === entry.sessionId && item.url === entry.url && item.visitedAt === entry.visitedAt,
    )
    if (duplicate !== undefined) {
      throw new GinkoError('INVALID_INPUT', '历史记录已存在相同的 (sessionId, url, visitedAt)')
    }
    this.historySeq += 1
    this.history.push({ ...clone(entry), id: this.historySeq })
    return this.historySeq
  }

  insertHistoryEntryIfAbsent(entry: Omit<HistoryEntryRecord, 'id'>): number {
    const duplicate = this.history.find(
      (item) => item.sessionId === entry.sessionId && item.url === entry.url && item.visitedAt === entry.visitedAt,
    )
    if (duplicate !== undefined) return 0
    return this.insertHistoryEntry(entry)
  }

  updateHistoryEntry(entryId: number, patch: { title?: string; visitedAt?: number }): boolean {
    const entry = this.history.find((item) => item.id === entryId)
    if (entry === undefined) return false
    if (patch.title !== undefined) entry.title = patch.title
    if (patch.visitedAt !== undefined) entry.visitedAt = patch.visitedAt
    return true
  }

  searchHistory(query: HistorySearchQuery): HistoryEntryRecord[] {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 1_000)
    const needle = query.query?.trim().toLowerCase()
    return this.history
      .filter((entry) => entry.sessionId === query.sessionId)
      .filter((entry) => query.fromTs === undefined || entry.visitedAt >= query.fromTs)
      .filter((entry) => {
        if (query.beforeTs === undefined) return true
        if (entry.visitedAt < query.beforeTs) return true
        return query.beforeId !== undefined && entry.visitedAt === query.beforeTs && entry.id < query.beforeId
      })
      .filter(
        (entry) =>
          needle === undefined ||
          needle === '' ||
          entry.url.toLowerCase().includes(needle) ||
          entry.title.toLowerCase().includes(needle),
      )
      .sort((a, b) => b.visitedAt - a.visitedAt || b.id - a.id)
      .slice(0, limit)
      .map((entry) => clone(entry))
  }

  deleteHistoryEntry(entryId: number, sessionId: string): boolean {
    const index = this.history.findIndex((entry) => entry.id === entryId && entry.sessionId === sessionId)
    if (index < 0) return false
    this.history.splice(index, 1)
    return true
  }

  clearHistory(sessionId: string, fromTs?: number): number {
    const before = this.history.length
    this.history = this.history.filter(
      (entry) => entry.sessionId !== sessionId || (fromTs !== undefined && entry.visitedAt < fromTs),
    )
    return before - this.history.length
  }

  // ── 下载 ─────────────────────────────────────────────────────────────────

  upsertDownload(record: DownloadRecord): void {
    this.downloads.set(record.id, clone(record))
    this.bumpDomain('downloads')
  }

  getDownload(downloadId: string): DownloadRecord | null {
    const record = this.downloads.get(downloadId)
    return record ? clone(record) : null
  }

  listDownloads(sessionId: string): DownloadRecord[] {
    return [...this.downloads.values()]
      .filter((record) => record.sessionId === sessionId)
      .sort((a, b) => b.startedAt - a.startedAt || compareText(a.id, b.id))
      .map((record) => clone(record))
  }

  clearDownloads(sessionId: string): number {
    let deleted = 0
    for (const [id, record] of this.downloads) {
      if (record.sessionId !== sessionId || record.state === 'progressing') continue
      this.downloads.delete(id)
      deleted += 1
    }
    if (deleted > 0) this.bumpDomain('downloads')
    return deleted
  }

  interruptStaleDownloads(now: number): number {
    let changed = 0
    for (const record of this.downloads.values()) {
      if (record.state !== 'progressing') continue
      record.state = 'interrupted'
      record.finishedAt = now
      changed += 1
    }
    if (changed > 0) this.bumpDomain('downloads')
    return changed
  }

  // ── 设置 ─────────────────────────────────────────────────────────────────

  getSetting(key: string): unknown | null {
    const record = this.settings.get(key)
    return record ? clone(record.value) : null
  }

  setSetting(key: string, value: unknown, now: number): void {
    if (value === undefined) {
      throw new GinkoError('INVALID_INPUT', '设置值不得为 undefined（用 null 表达空值）')
    }
    this.settings.set(key, { key, value: clone(value), updatedAt: now })
    this.bumpDomain('settings')
  }

  deleteSetting(key: string): boolean {
    const deleted = this.settings.delete(key)
    if (deleted) this.bumpDomain('settings')
    return deleted
  }

  listSettings(): AppSettingRecord[] {
    return [...this.settings.values()].sort((a, b) => compareText(a.key, b.key)).map((record) => clone(record))
  }

  // ── 代理配置池 ───────────────────────────────────────────────────────────

  listProxyProfiles(): ProxyProfile[] {
    return [...this.proxyProfiles.values()]
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.id, b.id))
      .map((record) => clone(record))
  }

  getProxyProfile(id: string): ProxyProfile | null {
    const record = this.proxyProfiles.get(id)
    return record ? clone(record) : null
  }

  createProxyProfile(input: ProxyProfileCreateInput, now: number): ProxyProfile {
    const profile = buildProxyProfile(input, newId('pxp', now), now, now)
    this.proxyProfiles.set(profile.id, profile)
    return clone(profile)
  }

  updateProxyProfile(id: string, patch: ProxyProfilePatch, now: number): ProxyProfile {
    const current = this.proxyProfiles.get(id)
    if (current === undefined) throw new GinkoError('NOT_FOUND', `代理配置不存在：${id}`)
    const next = applyProxyProfilePatch(current, patch, now)
    this.proxyProfiles.set(id, next)
    return clone(next)
  }

  deleteProxyProfile(id: string): void {
    if (!this.proxyProfiles.has(id)) throw new GinkoError('NOT_FOUND', `代理配置不存在：${id}`)
    assertProxyProfileNotInUse(
      id,
      this.listSessions(),
      normalizeSoftwareProxy(this.getSetting(SOFTWARE_PROXY_SETTING_KEY)),
    )
    this.proxyProfiles.delete(id)
  }

  // ── 窗口恢复 ─────────────────────────────────────────────────────────────

  upsertWindowSession(record: WindowSessionRecord): void {
    this.windows.set(record.windowId, clone(record))
  }

  listWindowSessions(): WindowSessionRecord[] {
    return [...this.windows.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt || compareText(a.windowId, b.windowId))
      .map((record) => clone(record))
  }

  deleteWindowSession(windowId: string): boolean {
    return this.windows.delete(windowId)
  }

  deleteWindowSessionsBySession(sessionId: string): number {
    let deleted = 0
    for (const [windowId, record] of this.windows) {
      if (record.sessionId === sessionId) {
        this.windows.delete(windowId)
        deleted += 1
      }
    }
    return deleted
  }

  // ── 控制面：配对 ─────────────────────────────────────────────────────────

  /** 插入配对；`clientId`（主键）或 `tokenSha256`（唯一索引）冲突抛 `INVALID_INPUT`。 */
  insertPairing(record: PairingRecord): void {
    if (this.pairings.has(record.clientId)) {
      throw new GinkoError('INVALID_INPUT', `配对已存在：${record.clientId}`)
    }
    for (const existing of this.pairings.values()) {
      if (existing.tokenSha256 === record.tokenSha256) {
        throw new GinkoError('INVALID_INPUT', `配对令牌哈希已存在：${record.clientId}`)
      }
    }
    this.pairings.set(record.clientId, clone(record))
  }

  getPairing(clientId: string): PairingRecord | null {
    const record = this.pairings.get(clientId)
    return record ? clone(record) : null
  }

  /** 按令牌 sha256 查（握手鉴权唯一入口）；未命中返回 null。 */
  getPairingByTokenHash(tokenSha256: string): PairingRecord | null {
    for (const record of this.pairings.values()) {
      if (record.tokenSha256 === tokenSha256) return clone(record)
    }
    return null
  }

  /** 顺序：`createdAt` 升序 → `clientId` 升序（与 SQL 实现一致）。 */
  listPairings(): PairingRecord[] {
    return [...this.pairings.values()]
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.clientId, b.clientId))
      .map((record) => clone(record))
  }

  markPairingSeen(clientId: string, lastSeenAt: number): void {
    const record = this.pairings.get(clientId)
    if (!record) throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
    record.lastSeenAt = lastSeenAt
  }

  /** 撤销配对；幂等——已撤销时保留首次 `revokedAt`，不覆盖也不抛错。 */
  revokePairing(clientId: string, revokedAt: number): void {
    const record = this.pairings.get(clientId)
    if (!record) throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
    if (record.revokedAt === null) record.revokedAt = revokedAt
  }

  /** 彻底删除已吊销配对（同事务清理其关联 grants；未吊销拒绝，防跳过断连/收权）。 */
  deletePairing(clientId: string): void {
    const record = this.pairings.get(clientId)
    if (!record) throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
    if (record.revokedAt === null) {
      throw new GinkoError('INVALID_INPUT', `请先吊销配对后再彻底删除：${clientId}`)
    }
    for (const [grantId, grant] of this.grants) {
      if (grant.clientId === clientId) this.grants.delete(grantId)
    }
    this.pairings.delete(clientId)
  }

  // ── 控制面：授权 ─────────────────────────────────────────────────────────

  /**
   * 插入授权；`id` 主键冲突抛 `INVALID_INPUT`。
   *
   * 注意：不模拟 DDL 中 `grants.client_id REFERENCES pairings(client_id)` 的外键约束
   * （SQLite 实现由连接级 `foreign_keys = ON` 强制，冲突收敛为 `INVALID_INPUT`）；
   * 控制面流程保证先配对后授权，内存实现保持测试夹具可直接播种 Grant。
   */
  insertGrant(record: GrantRecord): void {
    if (this.grants.has(record.id)) {
      throw new GinkoError('INVALID_INPUT', `授权已存在：${record.id}`)
    }
    this.grants.set(record.id, clone(record))
  }

  getGrant(grantId: string): GrantRecord | null {
    const record = this.grants.get(grantId)
    return record ? clone(record) : null
  }

  /** 顺序：`createdAt` 升序 → `id` 升序；不传 `clientId` 返回全部客户端。 */
  listGrants(clientId?: string): GrantRecord[] {
    return [...this.grants.values()]
      .filter((record) => clientId === undefined || record.clientId === clientId)
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.id, b.id))
      .map((record) => clone(record))
  }

  /** 撤销授权；幂等——已撤销时保留首次 `revokedAt`，不覆盖也不抛错。 */
  revokeGrant(grantId: string, revokedAt: number): void {
    const record = this.grants.get(grantId)
    if (!record) throw new GinkoError('NOT_FOUND', `授权不存在：${grantId}`)
    if (record.revokedAt === null) record.revokedAt = revokedAt
  }

  /** 会话删除后校验作用域用的全量授权（含已撤销，由调用方按 `revokedAt` 自行过滤）。 */
  listGrantsForValidation(): GrantRecord[] {
    return this.listGrants()
  }

  // ── 控制面：确认卡 ───────────────────────────────────────────────────────

  insertConfirmation(record: ConfirmationRecord): void {
    if (this.confirmations.has(record.id)) {
      throw new GinkoError('INVALID_INPUT', `确认卡已存在：${record.id}`)
    }
    this.confirmations.set(record.id, clone(record))
  }

  getConfirmation(confirmationId: string): ConfirmationRecord | null {
    const record = this.confirmations.get(confirmationId)
    return record ? clone(record) : null
  }

  /**
   * 待决卡（`pending` / `approved_once`），顺序：`createdAt` 升序 → `id` 升序。
   * 不传 `clientId` 返回全部客户端（全局收件箱）。
   */
  listPendingConfirmations(clientId?: string): ConfirmationRecord[] {
    return [...this.confirmations.values()]
      .filter(
        (record) =>
          (record.status === 'pending' || record.status === 'approved_once') &&
          (clientId === undefined || record.clientId === clientId),
      )
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.id, b.id))
      .map((record) => clone(record))
  }

  updateConfirmation(record: ConfirmationRecord): void {
    if (!this.confirmations.has(record.id)) {
      throw new GinkoError('NOT_FOUND', `确认卡不存在：${record.id}`)
    }
    this.confirmations.set(record.id, clone(record))
  }

  transitionConfirmationStatus(record: ConfirmationRecord, expectedStatus: ConfirmationRecord['status']): boolean {
    const current = this.confirmations.get(record.id)
    if (current === undefined || current.status !== expectedStatus) return false
    this.confirmations.set(record.id, clone(record))
    return true
  }

  /**
   * 重启恢复：只把 `pending` / `approved_once` 置 `expired` 并写 `resolvedAt = now`，
   * 返回影响条数；其他状态（正在消费 / 已结束）不动。
   */
  expireConsumingConfirmations(now: number): number {
    let changed = 0
    for (const [id, record] of this.confirmations) {
      if (record.status !== 'consuming') continue
      this.confirmations.set(id, { ...record, status: 'expired', resolvedAt: now })
      changed += 1
    }
    return changed
  }

  expireConfirmations(now: number): number {
    let affected = 0
    for (const record of this.confirmations.values()) {
      if (record.status === 'pending' || record.status === 'approved_once') {
        record.status = 'expired'
        record.resolvedAt = now
        affected += 1
      }
    }
    return affected
  }

  // ── 控制面 / 窗口：决定持久化（schema v11）──────────────────────────────

  insertDecision(record: PersistedDecisionRecord): void {
    if (this.decisions.has(record.decisionId)) {
      throw new GinkoError('INVALID_INPUT', `决定已存在：${record.decisionId}`)
    }
    const normalized = normalizePersistedDecision(record)
    this.decisions.set(normalized.decisionId, normalized)
  }

  upsertDecision(record: PersistedDecisionRecord): void {
    const normalized = normalizePersistedDecision(record)
    this.decisions.set(normalized.decisionId, normalized)
  }

  updateDecision(record: PersistedDecisionRecord): void {
    if (!this.decisions.has(record.decisionId)) {
      throw new GinkoError('NOT_FOUND', `决定不存在：${record.decisionId}`)
    }
    const normalized = normalizePersistedDecision(record)
    this.decisions.set(normalized.decisionId, normalized)
  }

  transitionDecisionState(record: PersistedDecisionRecord, expectedState: DecisionState): boolean {
    const current = this.decisions.get(record.decisionId)
    if (current === undefined || current.state !== expectedState) return false
    const normalized = normalizePersistedDecision(record)
    this.decisions.set(normalized.decisionId, normalized)
    return true
  }

  getDecision(decisionId: string): PersistedDecisionRecord | null {
    const record = this.decisions.get(decisionId)
    return record === undefined ? null : clone(record)
  }

  listPendingDecisions(): PersistedDecisionRecord[] {
    return [...this.decisions.values()]
      .filter((record) => record.state === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.decisionId, b.decisionId))
      .map((record) => clone(record))
  }

  listDecisions(filter?: DecisionListFilter): PersistedDecisionRecord[] {
    const requestedLimit = filter?.limit ?? 200
    const integerLimit = Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 200
    const limit = Math.min(Math.max(integerLimit, 1), 1_000)
    return [...this.decisions.values()]
      .filter((record) => filter?.state === undefined || record.state === filter.state)
      .filter((record) => filter?.sessionId === undefined || record.scope.sessionId === filter.sessionId)
      .filter(
        (record) =>
          filter?.windowId === undefined ||
          record.scope.windowId === filter.windowId ||
          record.presentation?.windowId === filter.windowId,
      )
      .sort((a, b) => b.createdAt - a.createdAt || compareText(a.decisionId, b.decisionId))
      .slice(0, limit)
      .map((record) => clone(record))
  }

  pruneTerminalDecisions(maxTerminalRecords: number): number {
    const cap = Number.isFinite(maxTerminalRecords) ? Math.max(0, Math.trunc(maxTerminalRecords)) : 0
    const terminals = [...this.decisions.values()]
      .filter((record) => record.state !== 'pending')
      .sort(
        (a, b) =>
          (a.resolvedAt ?? a.createdAt) - (b.resolvedAt ?? b.createdAt) ||
          a.createdAt - b.createdAt ||
          compareText(a.decisionId, b.decisionId),
      )
    const overflow = terminals.length - cap
    if (overflow <= 0) return 0
    for (let index = 0; index < overflow; index += 1) {
      const victim = terminals[index]
      if (victim !== undefined) this.decisions.delete(victim.decisionId)
    }
    return overflow
  }

  // ── 已保存站点凭据（schema v10）──────────────────────────────────────────

  private assertSavedCredentialScope(scope: SavedCredentialScope, sessionId: string | null): void {
    if (scope === 'global') {
      if (sessionId !== null) throw new GinkoError('INVALID_INPUT', '全局凭据不能指定 sessionId')
      return
    }
    if (sessionId === null || sessionId.trim() === '') {
      throw new GinkoError('INVALID_INPUT', '身份凭据必须指定 sessionId')
    }
    if (!this.sessions.has(sessionId)) {
      throw new GinkoError('INVALID_INPUT', `会话不存在：${sessionId}`)
    }
  }

  listSavedCredentials(filter?: SavedCredentialFilter): SavedCredentialRecord[] {
    const scope = filter?.scope ?? 'all'
    const sessionId = filter?.sessionId ?? null
    const origin = filter?.origin
    const query = filter?.query?.trim().toLowerCase() ?? ''
    const out: SavedCredentialRecord[] = []
    for (const record of this.savedCredentials.values()) {
      if (scope === 'global' && record.scope !== 'global') continue
      if (scope === 'session') {
        if (record.scope !== 'session') continue
        if (sessionId !== null && record.sessionId !== sessionId) continue
      }
      if (scope === 'all' && sessionId !== null) {
        if (record.scope !== 'global' && record.sessionId !== sessionId) continue
      }
      if (origin !== undefined && record.origin !== origin) continue
      if (query !== '') {
        const hayOrigin = record.origin.toLowerCase()
        const hayUser = record.username.toLowerCase()
        if (!hayOrigin.includes(query) && !hayUser.includes(query)) continue
      }
      out.push(clone(record))
    }
    return out.sort(
      (a, b) =>
        b.updatedAt - a.updatedAt ||
        compareText(a.origin, b.origin) ||
        compareText(a.username, b.username) ||
        compareText(a.id, b.id),
    )
  }

  getSavedCredential(id: string): SavedCredentialRecord | null {
    const record = this.savedCredentials.get(id)
    return record === undefined ? null : clone(record)
  }

  findSavedCredentialByKey(key: SavedCredentialKey, origin: string, username: string): SavedCredentialRecord | null {
    for (const record of this.savedCredentials.values()) {
      if (record.origin !== origin || record.username !== username) continue
      if (key.scope === 'global' && record.scope === 'global') return clone(record)
      if (key.scope === 'session' && record.scope === 'session' && record.sessionId === key.sessionId) {
        return clone(record)
      }
    }
    return null
  }

  upsertSavedCredential(record: SavedCredentialRecord): { record: SavedCredentialRecord; updated: boolean } {
    return this.transaction(() => {
      this.assertSavedCredentialScope(record.scope, record.sessionId)
      const key: SavedCredentialKey =
        record.scope === 'global' ? { scope: 'global' } : { scope: 'session', sessionId: record.sessionId! }
      const existing = this.findSavedCredentialByKey(key, record.origin, record.username)
      if (existing !== null) {
        const next: SavedCredentialRecord = {
          ...existing,
          passwordCiphertext: record.passwordCiphertext,
          updatedAt: record.updatedAt,
        }
        this.savedCredentials.set(next.id, clone(next))
        return { record: clone(next), updated: true }
      }
      if (this.savedCredentials.has(record.id)) {
        throw new GinkoError('INVALID_INPUT', `凭据 ID 已存在：${record.id}`)
      }
      const inserted = clone(record)
      this.savedCredentials.set(inserted.id, inserted)
      return { record: clone(inserted), updated: false }
    })
  }

  updateSavedCredential(id: string, patch: SavedCredentialUpdatePatch): SavedCredentialRecord {
    return this.transaction(() => {
      const current = this.savedCredentials.get(id)
      if (current === undefined) throw new GinkoError('NOT_FOUND', `凭据不存在：${id}`)
      const nextScope = patch.scope ?? current.scope
      const nextSessionId =
        nextScope === 'global' ? null : patch.sessionId !== undefined ? patch.sessionId : current.sessionId
      this.assertSavedCredentialScope(nextScope, nextSessionId)
      const nextOrigin = patch.origin ?? current.origin
      const nextUsername = patch.username ?? current.username
      for (const other of this.savedCredentials.values()) {
        if (other.id === id) continue
        if (
          other.scope === nextScope &&
          other.sessionId === nextSessionId &&
          other.origin === nextOrigin &&
          other.username === nextUsername
        ) {
          throw new GinkoError('INVALID_INPUT', '同作用域下已存在相同站点与账号的凭据')
        }
      }
      const next: SavedCredentialRecord = {
        ...current,
        scope: nextScope,
        sessionId: nextSessionId,
        origin: nextOrigin,
        username: nextUsername,
        passwordCiphertext: patch.passwordCiphertext ?? current.passwordCiphertext,
        updatedAt: patch.updatedAt,
      }
      this.savedCredentials.set(id, clone(next))
      return clone(next)
    })
  }

  deleteSavedCredential(id: string): boolean {
    return this.savedCredentials.delete(id)
  }

  // ── schema / 维护游标 ───────────────────────────────────────────────────

  listSchemaMigrations(): SchemaMigrationRecord[] {
    return this.migrations.map((record) => ({ ...record }))
  }

  getMaintenanceState(key: string): unknown | null {
    const record = this.maintenance.get(key)
    return record ? clone(record.value) : null
  }

  setMaintenanceState(key: string, value: unknown, now: number): void {
    if (value === undefined) {
      throw new GinkoError('INVALID_INPUT', '维护游标值不得为 undefined（用 null 表达空值）')
    }
    this.maintenance.set(key, { key, value: clone(value), updatedAt: now })
  }

  close(): void {
    // 内存实现无需释放；保留接口与 SQLite 实现一致
  }
}
