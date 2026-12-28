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
import { SCHEMA_VERSION, MIGRATIONS } from './schema'
import { newId } from '../ids'
import { BOOKMARK_MAX_NESTING, FAVICON_MAX_ORIGINS_PER_SESSION, MAX_BOOKMARK_TITLE_CHARS } from '../limits'
import { flattenBookmarkNodes } from './bookmark-tree'
import type { DecisionKind, DecisionState } from '@ginko/desktop-contracts'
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
  BookmarkScope,
  BookmarkTarget,
  BrowserStore,
  ConfirmationRecord,
  ConfirmationStatus,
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
  type PermissionKind,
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

function clone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  return structuredClone(value)
}

function cloneDevicePermissions(src: Record<string, PermissionKind[]>): Record<string, PermissionKind[]> {
  const out: Record<string, PermissionKind[]> = {}
  for (const origin in src) {
    if (Object.hasOwn(src, origin)) {
      const list = src[origin]
      if (list !== undefined) out[origin] = list.slice()
    }
  }
  return out
}

function cloneSession(s: Session): Session {
  return {
    ...s,
    proxy: { ...s.proxy },
    policy: {
      downloads: s.policy.downloads,
      evaluate: s.policy.evaluate,
      devicePermissions: cloneDevicePermissions(s.policy.devicePermissions),
    },
  }
}

type InternalHistoryEntry = HistoryEntryRecord & {
  readonly urlLower: string
  readonly titleLower: string
  readonly uChar: number
  readonly u0: number
  readonly u1: number
  readonly u2: number
  readonly u3: number
  readonly tChar: number
  readonly t0: number
  readonly t1: number
  readonly t2: number
  readonly t3: number
}

// 复用模块级输出槽，避免每次计算 128-bit 二元组 Bloom 时分配临时元组对象
let _bChar = 0
let _b0 = 0
let _b1 = 0
let _b2 = 0
let _b3 = 0

/**
 * 计算单字段独立的 32-bit 字符掩码 + 128-bit 二元组 Bloom 签名（4 × 32-bit 整数）。
 * URL 与 Title 各自独立签名（不混合 OR），确保非匹配字段在首条位运算即被快速短路，零假阴性。
 */
function computeBloom128(text: string): void {
  const len = text.length
  if (len === 0) {
    _bChar = 0
    _b0 = 0
    _b1 = 0
    _b2 = 0
    _b3 = 0
    return
  }
  let prev = text.charCodeAt(0)
  let cMask = 1 << (prev & 31)
  let b0 = 0
  let b1 = 0
  let b2 = 0
  let b3 = 0
  for (let i = 1; i < len; i += 1) {
    const cur = text.charCodeAt(i)
    cMask |= 1 << (cur & 31)
    const h = (Math.imul(prev, 131) ^ cur) & 127
    const bit = 1 << (h & 31)
    const slot = h >>> 5
    if (slot === 0) b0 |= bit
    else if (slot === 1) b1 |= bit
    else if (slot === 2) b2 |= bit
    else b3 |= bit
    prev = cur
  }
  _bChar = cMask
  _b0 = b0
  _b1 = b1
  _b2 = b2
  _b3 = b3
}

function buildInternalHistoryEntry(
  id: number,
  sessionId: string,
  url: string,
  title: string,
  visitedAt: number,
  existing?: InternalHistoryEntry,
): InternalHistoryEntry {
  let urlLower: string
  let uChar: number
  let u0: number
  let u1: number
  let u2: number
  let u3: number
  if (existing !== undefined) {
    urlLower = existing.urlLower
    uChar = existing.uChar
    u0 = existing.u0
    u1 = existing.u1
    u2 = existing.u2
    u3 = existing.u3
  } else {
    urlLower = url.toLowerCase()
    computeBloom128(urlLower)
    uChar = _bChar
    u0 = _b0
    u1 = _b1
    u2 = _b2
    u3 = _b3
  }
  const titleLower = title.toLowerCase()
  computeBloom128(titleLower)
  return {
    id,
    sessionId,
    url,
    title,
    visitedAt,
    urlLower,
    titleLower,
    uChar,
    u0,
    u1,
    u2,
    u3,
    tChar: _bChar,
    t0: _b0,
    t1: _b1,
    t2: _b2,
    t3: _b3,
  }
}

function toPublicHistoryEntry(entry: InternalHistoryEntry): HistoryEntryRecord {
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    url: entry.url,
    title: entry.title,
    visitedAt: entry.visitedAt,
  }
}

type SessionHistoryBucket = {
  items: InternalHistoryEntry[]
  ascSorted: boolean
}

type TxFrame = {
  domainVersions: Record<StoreDomain, number>
  historySeq: number
  sessions?: Map<string, Session>
  lastActiveTabUrls?: Map<string, string | null>
  tombstones?: Map<string, SessionTombstone>
  tabsState?: Map<string, SessionTabStateRecord>
  bookmarks?: Map<string, BookmarkRecord>
  bookmarkNodes?: Map<string, BookmarkNode>
  siteFavicons?: Map<string, SiteFaviconRecord>
  savedCredentials?: Map<string, SavedCredentialRecord>
  history?: InternalHistoryEntry[]
  downloads?: Map<string, DownloadRecord>
  settings?: Map<string, AppSettingRecord>
  proxyProfiles?: Map<string, ProxyProfile>
  windows?: Map<string, WindowSessionRecord>
  maintenance?: Map<string, MaintenanceStateRecord>
  pairings?: Map<string, PairingRecord>
  grants?: Map<string, GrantRecord>
  approvals?: Map<string, ApprovalRecord>
}

type TableKey = Exclude<keyof TxFrame, 'domainVersions' | 'historySeq'>

const VALID_CONFIRMATION_MODES: ReadonlySet<ConfirmationRecord['mode']> = new Set(['tool_call', 'gate_request'])
const VALID_CONFIRMATION_STATUSES: ReadonlySet<ConfirmationStatus> = new Set([
  'pending',
  'approved_once',
  'consuming',
  'consumed',
  'approved_grant',
  'rejected',
  'expired',
  'superseded',
])
const VALID_DECISION_KINDS: ReadonlySet<DecisionKind> = new Set(['ui', 'security', 'grant', 'gate'])
const VALID_DECISION_STATES: ReadonlySet<DecisionState> = new Set([
  'pending',
  'resolved',
  'cancelled',
  'expired',
  'superseded',
])

function validateApprovalRecord(record: ApprovalRecord): void {
  if (record.id.trim() === '') {
    throw new GinkoError('INVALID_INPUT', 'approval.id 不能为空')
  }
  if (record.category === 'confirmation') {
    if (!VALID_CONFIRMATION_MODES.has(record.kind as ConfirmationRecord['mode'])) {
      throw new GinkoError('INVALID_INPUT', `未知确认卡类型：${String(record.kind)}`)
    }
    if (!VALID_CONFIRMATION_STATUSES.has(record.status as ConfirmationStatus)) {
      throw new GinkoError('INVALID_INPUT', `未知确认卡状态：${String(record.status)}`)
    }
    return
  }
  if (record.category === 'decision') {
    if (!VALID_DECISION_KINDS.has(record.kind as DecisionKind)) {
      throw new GinkoError('INVALID_INPUT', `未知决定类型：${String(record.kind)}`)
    }
    if (!VALID_DECISION_STATES.has(record.status as DecisionState)) {
      throw new GinkoError('INVALID_INPUT', `未知决定状态：${String(record.status)}`)
    }
    return
  }
  throw new GinkoError('INVALID_INPUT', `未知审批类别：${String(record.category)}`)
}

function confirmationToApproval(record: ConfirmationRecord): ApprovalRecord {
  const approval: ApprovalRecord = {
    id: record.id,
    category: 'confirmation',
    kind: record.mode,
    status: record.status,
    clientId: record.clientId,
    capability: record.capability,
    tier: record.tier,
    scopeJson: record.targetJson,
    payloadJson: JSON.stringify({
      paramsHash: record.paramsHash,
      frozenParamsJson: record.frozenParamsJson,
      paramsRedactedJson: record.paramsRedactedJson,
      sixElementsJson: record.sixElementsJson,
    }),
    presentationJson: null,
    auditJson: JSON.stringify({ originAuditId: record.originAuditId }),
    causeJson: null,
    resultingGrantId: record.resultingGrantId,
    hasContinuation: false,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    consumedAt: record.consumedAt,
    resolvedAt: record.resolvedAt,
  }
  validateApprovalRecord(approval)
  return approval
}

function approvalToConfirmation(record: ApprovalRecord): ConfirmationRecord {
  const payload = JSON.parse(record.payloadJson) as {
    paramsHash: string
    frozenParamsJson: string
    paramsRedactedJson: string
    sixElementsJson: string
  }
  const audit = JSON.parse(record.auditJson) as { originAuditId: string }
  return {
    id: record.id,
    clientId: record.clientId ?? '',
    mode: record.kind as ConfirmationRecord['mode'],
    capability: record.capability ?? '',
    tier: record.tier ?? '',
    targetJson: record.scopeJson,
    paramsHash: payload.paramsHash,
    frozenParamsJson: payload.frozenParamsJson,
    paramsRedactedJson: payload.paramsRedactedJson,
    sixElementsJson: payload.sixElementsJson,
    status: record.status as ConfirmationStatus,
    resultingGrantId: record.resultingGrantId,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    consumedAt: record.consumedAt,
    resolvedAt: record.resolvedAt,
    originAuditId: audit.originAuditId,
  }
}

function decisionToApproval(record: PersistedDecisionRecord): ApprovalRecord {
  const normalized = normalizePersistedDecision(record)
  const payloadObj: Record<string, unknown> = {
    title: normalized.title,
    actions: normalized.actions,
    cancelable: normalized.cancelable,
  }
  if (normalized.message !== undefined) payloadObj['message'] = normalized.message
  if (normalized.detail !== undefined) payloadObj['detail'] = normalized.detail
  if (normalized.defaultActionId !== undefined) payloadObj['defaultActionId'] = normalized.defaultActionId
  if (normalized.reasonRequired !== undefined) payloadObj['reasonRequired'] = normalized.reasonRequired
  if (normalized.resolution !== undefined) payloadObj['resolution'] = normalized.resolution
  if (normalized.auditMeta !== undefined) payloadObj['auditMeta'] = normalized.auditMeta
  return {
    id: normalized.decisionId,
    category: 'decision',
    kind: normalized.kind,
    status: normalized.state,
    clientId: null,
    capability: normalized.auditMeta?.capability ?? null,
    tier: normalized.auditMeta?.tier ?? null,
    scopeJson: JSON.stringify(normalized.scope),
    payloadJson: JSON.stringify(payloadObj),
    presentationJson: normalized.presentation === null ? null : JSON.stringify(normalized.presentation),
    auditJson: JSON.stringify(normalized.audit),
    causeJson: JSON.stringify(normalized.cause),
    resultingGrantId: null,
    hasContinuation: normalized.hasContinuation === true,
    createdAt: normalized.createdAt,
    expiresAt: normalized.expiresAt,
    consumedAt: null,
    resolvedAt: normalized.resolvedAt ?? null,
  }
}

function approvalToDecision(record: ApprovalRecord): PersistedDecisionRecord {
  const payload = JSON.parse(record.payloadJson) as {
    title: string
    message?: string
    detail?: string
    actions: PersistedDecisionRecord['actions']
    defaultActionId?: string
    reasonRequired?: boolean
    cancelable: boolean
    resolution?: PersistedDecisionRecord['resolution']
    auditMeta?: PersistedDecisionRecord['auditMeta']
  }
  return {
    decisionId: record.id,
    kind: record.kind as DecisionKind,
    scope: JSON.parse(record.scopeJson) as PersistedDecisionRecord['scope'],
    state: record.status as DecisionState,
    title: payload.title,
    actions: payload.actions,
    cancelable: Boolean(payload.cancelable),
    presentation:
      record.presentationJson === null
        ? null
        : (JSON.parse(record.presentationJson) as PersistedDecisionRecord['presentation']),
    audit: JSON.parse(record.auditJson) as PersistedDecisionRecord['audit'],
    cause: JSON.parse(record.causeJson ?? '{}') as PersistedDecisionRecord['cause'],
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    ...(payload.message !== undefined ? { message: payload.message } : {}),
    ...(payload.detail !== undefined ? { detail: payload.detail } : {}),
    ...(payload.defaultActionId !== undefined ? { defaultActionId: payload.defaultActionId } : {}),
    ...(payload.reasonRequired !== undefined ? { reasonRequired: Boolean(payload.reasonRequired) } : {}),
    ...(record.resolvedAt !== null ? { resolvedAt: record.resolvedAt } : {}),
    ...(payload.resolution !== undefined ? { resolution: payload.resolution } : {}),
    ...(record.hasContinuation ? { hasContinuation: true } : {}),
    ...(payload.auditMeta !== undefined ? { auditMeta: payload.auditMeta } : {}),
  }
}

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

  /** 单调递增的授权表修订号（供 GrantService O(1) 校验内存缓存是否仍然新鲜）。 */
  grantsRevision = 0

  private sessions = new Map<string, Session>()
  private lastActiveTabUrls = new Map<string, string | null>()
  private tombstones = new Map<string, SessionTombstone>()
  private tabsState = new Map<string, SessionTabStateRecord>()
  private bookmarks = new Map<string, BookmarkRecord>()
  private bookmarkNodes = new Map<string, BookmarkNode>()
  private siteFavicons = new Map<string, SiteFaviconRecord>()
  private savedCredentials = new Map<string, SavedCredentialRecord>()
  private history: InternalHistoryEntry[] = []
  private historySeq = 0
  private downloads = new Map<string, DownloadRecord>()
  private settings = new Map<string, AppSettingRecord>()
  private proxyProfiles = new Map<string, ProxyProfile>()
  private windows = new Map<string, WindowSessionRecord>()
  private maintenance = new Map<string, MaintenanceStateRecord>()
  private pairings = new Map<string, PairingRecord>()
  private grants = new Map<string, GrantRecord>()
  private approvals = new Map<string, ApprovalRecord>()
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

  private txStack: TxFrame[] = []

  // ── 派生二级索引（追加类写入增量维护，删除/回滚置脏惰性重建）───────────────
  private _globalBookmarkUrls = new Set<string>()
  private _sessionBookmarkUrls = new Map<string, Set<string>>()
  private _urlIndexDirty = false

  private _historyKeys = new Set<string>()
  private _historyBySession = new Map<string, SessionHistoryBucket>()
  private _historyIndexDirty = false

  private _pairingByToken = new Map<string, PairingRecord>()
  private _pairingIndexDirty = false

  private _grantsByClient = new Map<string, GrantRecord[]>()
  private _grantsAllSorted: GrantRecord[] = []
  private _grantsIndexDirty = false

  domainVersion(domain: StoreDomain): number {
    return this.domainVersions[domain]
  }

  private bumpDomain(domain: StoreDomain): void {
    this.domainVersions[domain] += 1
  }

  // ── 二级索引辅助 ─────────────────────────────────────────────────────────

  private addUrlToIndex(sessionId: string | null, url: string): void {
    if (this._urlIndexDirty) return
    if (sessionId === null) {
      this._globalBookmarkUrls.add(url)
      return
    }
    let set = this._sessionBookmarkUrls.get(sessionId)
    if (set === undefined) {
      set = new Set<string>()
      this._sessionBookmarkUrls.set(sessionId, set)
    }
    set.add(url)
  }

  private ensureUrlIndex(): void {
    if (!this._urlIndexDirty) return
    this._globalBookmarkUrls.clear()
    this._sessionBookmarkUrls.clear()
    this._urlIndexDirty = false
    for (const bookmark of this.bookmarks.values()) {
      this.addUrlToIndex(bookmark.sessionId, bookmark.url)
    }
    for (const node of this.bookmarkNodes.values()) {
      if (node.kind === 'url' && node.url !== null) {
        this.addUrlToIndex(node.scope === 'global' ? null : node.sessionId, node.url)
      }
    }
  }

  private ensureHistoryIndex(): void {
    if (!this._historyIndexDirty) return
    this._historyKeys.clear()
    this._historyBySession.clear()
    for (let i = 0; i < this.history.length; i += 1) {
      const entry = this.history[i]!
      this._historyKeys.add(`${entry.sessionId}\u0000${entry.visitedAt}\u0000${entry.url}`)
      let bucket = this._historyBySession.get(entry.sessionId)
      if (bucket === undefined) {
        bucket = { items: [entry], ascSorted: true }
        this._historyBySession.set(entry.sessionId, bucket)
      } else {
        if (bucket.ascSorted) {
          const prev = bucket.items[bucket.items.length - 1]!
          if (entry.visitedAt < prev.visitedAt || (entry.visitedAt === prev.visitedAt && entry.id < prev.id)) {
            bucket.ascSorted = false
          }
        }
        bucket.items.push(entry)
      }
    }
    this._historyIndexDirty = false
  }

  private ensurePairingIndex(): void {
    if (!this._pairingIndexDirty) return
    this._pairingByToken.clear()
    for (const record of this.pairings.values()) {
      this._pairingByToken.set(record.tokenSha256, record)
    }
    this._pairingIndexDirty = false
  }

  private invalidateGrantsIndex(): void {
    this._grantsIndexDirty = true
    this.grantsRevision += 1
  }

  private ensureGrantsIndex(): void {
    if (!this._grantsIndexDirty) return
    this._grantsByClient.clear()
    const all = [...this.grants.values()].sort((a, b) => a.createdAt - b.createdAt || compareText(a.id, b.id))
    this._grantsAllSorted = all
    for (let i = 0; i < all.length; i += 1) {
      const rec = all[i]!
      let list = this._grantsByClient.get(rec.clientId)
      if (list === undefined) {
        list = [rec]
        this._grantsByClient.set(rec.clientId, list)
      } else {
        list.push(rec)
      }
    }
    this._grantsIndexDirty = false
  }

  // ── 事务（按表写时浅拷贝 Copy-On-Write，表内记录采用不可变替换）───────────

  private willMutate(key: TableKey): void {
    const depth = this.txStack.length
    if (depth === 0) return
    for (let i = 0; i < depth; i += 1) {
      const frame = this.txStack[i]!
      if (frame[key] === undefined) {
        if (key === 'history') {
          frame.history = this.history.slice()
        } else {
          ;(frame as Record<string, unknown>)[key] = new Map(this[key] as Map<unknown, unknown>)
        }
      }
    }
  }

  private restoreFrame(frame: TxFrame): void {
    this.domainVersions.settings = frame.domainVersions.settings
    this.domainVersions.sessions = frame.domainVersions.sessions
    this.domainVersions.downloads = frame.domainVersions.downloads
    this.domainVersions.bookmarks = frame.domainVersions.bookmarks
    this.historySeq = frame.historySeq

    if (frame.sessions !== undefined) this.sessions = frame.sessions
    if (frame.lastActiveTabUrls !== undefined) this.lastActiveTabUrls = frame.lastActiveTabUrls
    if (frame.tombstones !== undefined) this.tombstones = frame.tombstones
    if (frame.tabsState !== undefined) this.tabsState = frame.tabsState
    if (frame.bookmarks !== undefined) {
      this.bookmarks = frame.bookmarks
      this._urlIndexDirty = true
    }
    if (frame.bookmarkNodes !== undefined) {
      this.bookmarkNodes = frame.bookmarkNodes
      this._urlIndexDirty = true
    }
    if (frame.siteFavicons !== undefined) this.siteFavicons = frame.siteFavicons
    if (frame.savedCredentials !== undefined) this.savedCredentials = frame.savedCredentials
    if (frame.history !== undefined) {
      this.history = frame.history
      this._historyIndexDirty = true
    }
    if (frame.downloads !== undefined) this.downloads = frame.downloads
    if (frame.settings !== undefined) this.settings = frame.settings
    if (frame.proxyProfiles !== undefined) this.proxyProfiles = frame.proxyProfiles
    if (frame.windows !== undefined) this.windows = frame.windows
    if (frame.maintenance !== undefined) this.maintenance = frame.maintenance
    if (frame.pairings !== undefined) {
      this.pairings = frame.pairings
      this._pairingIndexDirty = true
    }
    if (frame.grants !== undefined) {
      this.grants = frame.grants
      this.invalidateGrantsIndex()
    }
    if (frame.approvals !== undefined) this.approvals = frame.approvals
  }

  transaction<T>(fn: () => T): T {
    const frame: TxFrame = {
      domainVersions: {
        settings: this.domainVersions.settings,
        sessions: this.domainVersions.sessions,
        downloads: this.domainVersions.downloads,
        bookmarks: this.domainVersions.bookmarks,
      },
      historySeq: this.historySeq,
    }
    this.txStack.push(frame)
    try {
      const result = fn()
      this.txStack.pop()
      return result
    } catch (error) {
      this.txStack.pop()
      this.restoreFrame(frame)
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
    this.willMutate('sessions')
    this.willMutate('lastActiveTabUrls')
    this.sessions.set(session.id, cloneSession(session))
    this.lastActiveTabUrls.set(session.id, null)
    this.bumpDomain('sessions')
  }

  updateSession(session: Session): void {
    if (!this.sessions.has(session.id)) {
      throw new GinkoError('NOT_FOUND', `会话不存在：${session.id}`)
    }
    // 与 SQL 实现一致：更新除 last_active_tab_url 外的全部列
    this.willMutate('sessions')
    this.sessions.set(session.id, cloneSession(session))
    this.bumpDomain('sessions')
  }

  getSession(sessionId: string): Session | null {
    const session = this.sessions.get(sessionId)
    return session ? cloneSession(session) : null
  }

  listSessions(): Session[] {
    return [...this.sessions.values()]
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.id, b.id))
      .map((session) => cloneSession(session))
  }

  touchSession(sessionId: string, lastUsedAt: number): void {
    const session = this.sessions.get(sessionId)
    if (!session) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    this.willMutate('sessions')
    this.sessions.set(sessionId, { ...session, lastUsedAt })
    this.bumpDomain('sessions')
  }

  setSessionLastActiveTabUrl(sessionId: string, url: string | null): void {
    if (!this.sessions.has(sessionId)) {
      throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    }
    this.willMutate('lastActiveTabUrls')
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
      this.willMutate('sessions')
      this.willMutate('lastActiveTabUrls')
      this.willMutate('tabsState')
      this.willMutate('bookmarks')
      this.willMutate('bookmarkNodes')
      this.willMutate('siteFavicons')
      this.willMutate('savedCredentials')
      this.willMutate('history')
      this.willMutate('windows')
      this.willMutate('tombstones')

      this.sessions.delete(sessionId)
      this.lastActiveTabUrls.delete(sessionId)
      for (const [id, record] of this.tabsState) {
        if (record.sessionId === sessionId) this.tabsState.delete(id)
      }
      for (const [id, record] of this.bookmarks) {
        if (record.sessionId === sessionId) {
          this.bookmarks.delete(id)
          this._urlIndexDirty = true
        }
      }
      for (const [id, record] of this.bookmarkNodes) {
        if (record.sessionId === sessionId) {
          this.bookmarkNodes.delete(id)
          this._urlIndexDirty = true
        }
      }
      for (const [key, record] of this.siteFavicons) {
        if (record.sessionId === sessionId) this.siteFavicons.delete(key)
      }
      for (const [id, record] of this.savedCredentials) {
        if (record.sessionId === sessionId) this.savedCredentials.delete(id)
      }
      const prevLen = this.history.length
      this.history = this.history.filter((entry) => entry.sessionId !== sessionId)
      if (this.history.length !== prevLen) this._historyIndexDirty = true
      for (const [windowId, record] of this.windows) {
        if (record.sessionId === sessionId) this.windows.delete(windowId)
      }
      this.tombstones.set(sessionId, { ...tombstone })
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
    this.willMutate('tombstones')
    this.tombstones.set(tombstone.sessionId, { ...tombstone })
  }

  getTombstone(sessionId: string): SessionTombstone | null {
    const tombstone = this.tombstones.get(sessionId)
    return tombstone ? { ...tombstone } : null
  }

  listPendingTombstones(): SessionTombstone[] {
    return [...this.tombstones.values()]
      .filter((tombstone) => tombstone.purgedAt === null)
      .sort((a, b) => a.deletedAt - b.deletedAt || compareText(a.sessionId, b.sessionId))
      .map((tombstone) => ({ ...tombstone }))
  }

  listTombstones(): SessionTombstone[] {
    return [...this.tombstones.values()]
      .sort((a, b) => a.deletedAt - b.deletedAt || compareText(a.sessionId, b.sessionId))
      .map((tombstone) => ({ ...tombstone }))
  }

  markTombstonePurged(sessionId: string, purgedAt: number): void {
    const tombstone = this.tombstones.get(sessionId)
    if (!tombstone) throw new GinkoError('NOT_FOUND', `墓碑不存在：${sessionId}`)
    this.willMutate('tombstones')
    this.tombstones.set(sessionId, { ...tombstone, purgedAt })
  }

  // ── 标签栈 ───────────────────────────────────────────────────────────────

  replaceSessionTabsState(sessionId: string, records: readonly SessionTabStateRecord[]): void {
    this.transaction(() => {
      this.willMutate('tabsState')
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
        this.tabsState.set(record.id, { ...record })
      }
    })
  }

  listSessionTabsState(sessionId: string, state?: SessionTabState): SessionTabStateRecord[] {
    const out: SessionTabStateRecord[] = []
    for (const record of this.tabsState.values()) {
      if (record.sessionId === sessionId && (state === undefined || record.state === state)) {
        out.push({ ...record })
      }
    }
    return out.sort((a, b) => a.position - b.position || compareText(a.id, b.id))
  }

  upsertSessionTabState(record: SessionTabStateRecord): void {
    this.willMutate('tabsState')
    this.tabsState.set(record.id, { ...record })
  }

  deleteSessionTabState(sessionId: string): void {
    this.willMutate('tabsState')
    for (const [id, record] of this.tabsState) {
      if (record.sessionId === sessionId) this.tabsState.delete(id)
    }
  }

  // ── 书签 ─────────────────────────────────────────────────────────────────

  insertBookmark(bookmark: BookmarkRecord): void {
    if (this.bookmarks.has(bookmark.id)) {
      throw new GinkoError('INVALID_INPUT', `书签已存在：${bookmark.id}`)
    }
    this.willMutate('bookmarks')
    this.bookmarks.set(bookmark.id, { ...bookmark })
    this.addUrlToIndex(bookmark.sessionId, bookmark.url)
    this.bumpDomain('bookmarks')
  }

  getBookmark(bookmarkId: string): BookmarkRecord | null {
    const record = this.bookmarks.get(bookmarkId)
    return record === undefined ? null : { ...record }
  }

  deleteBookmark(bookmarkId: string): boolean {
    if (!this.bookmarks.has(bookmarkId)) return false
    this.willMutate('bookmarks')
    this.bookmarks.delete(bookmarkId)
    this._urlIndexDirty = true
    this.bumpDomain('bookmarks')
    return true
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
      .map((bookmark) => ({ ...bookmark }))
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
    this.ensureUrlIndex()
    if (this._globalBookmarkUrls.has(url)) return true
    const sessionSet = this._sessionBookmarkUrls.get(sessionId)
    return sessionSet !== undefined && sessionSet.has(url)
  }

  clearBookmarks(target: string | BookmarkTarget): number {
    const resolved = normalizeBookmarkTarget(target)
    let deleted = 0
    if (resolved.scope === 'session') {
      let dirtyLegacy = false
      for (const [id, bookmark] of this.bookmarks) {
        if (bookmark.sessionId === resolved.sessionId) {
          if (!dirtyLegacy) {
            this.willMutate('bookmarks')
            dirtyLegacy = true
          }
          this.bookmarks.delete(id)
          deleted += 1
        }
      }
    }
    let dirtyNodes = false
    for (const [id, node] of this.bookmarkNodes) {
      if (matchesBookmarkTarget(node, resolved)) {
        if (!dirtyNodes) {
          this.willMutate('bookmarkNodes')
          dirtyNodes = true
        }
        this.bookmarkNodes.delete(id)
        deleted += 1
      }
    }
    if (deleted > 0) this._urlIndexDirty = true
    this.bumpDomain('bookmarks')
    return deleted
  }

  // ── 书签树（schema v7 双作用域）──────────────────────────────────────────

  listBookmarkTree(target: string | BookmarkTarget, root?: BookmarkRoot): BookmarkNode[] {
    const resolved = normalizeBookmarkTarget(target)
    const out: BookmarkNode[] = []
    for (const node of this.bookmarkNodes.values()) {
      if (matchesBookmarkTarget(node, resolved) && (root === undefined || node.root === root)) {
        out.push({ ...node })
      }
    }
    return out.sort(
      (a, b) =>
        compareText(a.root, b.root) ||
        compareText(a.parentId, b.parentId) ||
        a.position - b.position ||
        a.createdAt - b.createdAt ||
        compareText(a.id, b.id),
    )
  }

  getBookmarkNode(nodeId: string): BookmarkNode | null {
    const node = this.bookmarkNodes.get(nodeId)
    return node === undefined ? null : { ...node }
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
    this.willMutate('bookmarkNodes')
    this.bookmarkNodes.set(node.id, node)
    this.bumpDomain('bookmarks')
    return { ...node }
  }

  updateBookmarkNode(nodeId: string, patch: { title?: string; url?: string }, now: number): BookmarkNode {
    const current = this.requireNode(nodeId)
    let nextTitle = current.title
    let nextUrl = current.url
    if (patch.title !== undefined) nextTitle = requireTitle(patch.title)
    if (patch.url !== undefined) {
      if (current.kind !== 'url') throw new GinkoError('INVALID_INPUT', '文件夹不能修改 URL')
      const url = patch.url.trim()
      if (url === '') throw new GinkoError('INVALID_INPUT', '书签 URL 不能为空')
      nextUrl = url
      this._urlIndexDirty = true
    }
    const next: BookmarkNode = {
      ...current,
      title: nextTitle,
      url: nextUrl,
      updatedAt: now,
    }
    this.willMutate('bookmarkNodes')
    this.bookmarkNodes.set(nodeId, next)
    this.bumpDomain('bookmarks')
    return { ...next }
  }

  moveBookmarkNode(nodeId: string, target: BookmarkMoveTarget, now: number): BookmarkNode {
    const current = this.requireNode(nodeId)
    const previousScope = current.scope
    const previousSessionId = current.sessionId
    const previousParent = current.parentId
    const previousRoot = current.root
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

    this.willMutate('bookmarkNodes')
    let moved: BookmarkNode = {
      ...current,
      scope: targetScope,
      sessionId: targetSessionId,
      parentId: target.parentId,
      root: target.root,
      updatedAt: now,
    }
    this.bookmarkNodes.set(nodeId, moved)

    if (previousRoot !== target.root || previousScope !== targetScope || previousSessionId !== targetSessionId) {
      if (previousScope !== targetScope || previousSessionId !== targetSessionId) {
        this._urlIndexDirty = true
      }
      const stack = [nodeId]
      while (stack.length > 0) {
        const parentCursor = stack.pop()
        if (parentCursor === undefined) break
        for (const child of this.bookmarkNodes.values()) {
          if (child.parentId !== parentCursor) continue
          const updatedChild: BookmarkNode = {
            ...child,
            scope: targetScope,
            sessionId: targetSessionId,
            root: target.root,
            updatedAt: now,
          }
          this.bookmarkNodes.set(child.id, updatedChild)
          stack.push(child.id)
        }
      }
    }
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
      siblings.splice(clamped, 0, moved)
      siblings.forEach((item, index) => {
        const updated: BookmarkNode = { ...item, position: index, updatedAt: now }
        this.bookmarkNodes.set(updated.id, updated)
        if (updated.id === nodeId) moved = updated
      })
    } else {
      const nextPos = this.nextPosition(targetScope, targetSessionId, target.root, target.parentId, nodeId)
      moved = { ...moved, position: nextPos }
      this.bookmarkNodes.set(nodeId, moved)
      this.normalizeSiblings(targetScope, targetSessionId, target.root, target.parentId, now)
      moved = this.bookmarkNodes.get(nodeId) ?? moved
    }
    this.bumpDomain('bookmarks')
    return { ...moved }
  }

  removeBookmarkNode(nodeId: string): boolean {
    if (!this.bookmarkNodes.has(nodeId)) return false
    this.willMutate('bookmarkNodes')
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
    this._urlIndexDirty = true
    this.bumpDomain('bookmarks')
    return true
  }

  insertImportedTree(nodes: readonly NewBookmarkNode[]): number {
    if (nodes.length === 0) return 0
    return this.transaction(() => {
      // 预建同父 position 索引与文件夹深度缓存，使大树导入从 O(N²) 降为严格 O(N)
      const posByParentId = new Map<string, Set<number>>()
      const posByRootScope = new Map<string, Set<number>>()
      for (const existing of this.bookmarkNodes.values()) {
        if (existing.parentId !== '') {
          let set = posByParentId.get(existing.parentId)
          if (set === undefined) {
            set = new Set<number>()
            posByParentId.set(existing.parentId, set)
          }
          set.add(existing.position)
        } else {
          const rKey = `${existing.scope === 'global' ? '' : existing.sessionId}\u0000${existing.root}`
          let set = posByRootScope.get(rKey)
          if (set === undefined) {
            set = new Set<number>()
            posByRootScope.set(rKey, set)
          }
          set.add(existing.position)
        }
      }

      const depthCache = new Map<string, number>([['', 0]])
      const getParentDepth = (parentId: string): number => {
        const cached = depthCache.get(parentId)
        if (cached !== undefined) return cached
        const d = this.ancestorDepth(parentId)
        depthCache.set(parentId, d)
        return d
      }

      let mutated = false
      let inserted = 0
      for (let i = 0; i < nodes.length; i += 1) {
        const input = nodes[i]!
        if (input.id !== undefined && this.bookmarkNodes.has(input.id)) continue
        const { scope, sessionId } = resolveBookmarkScopeAndSession(input.scope, input.sessionId)
        if (sessionId !== null && !this.sessions.has(sessionId)) {
          throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
        }
        this.requireParent(scope, sessionId, input.root, input.parentId)
        const parentDepth = getParentDepth(input.parentId)
        if (parentDepth + 1 > BOOKMARK_MAX_NESTING) {
          throw new GinkoError('INVALID_INPUT', `书签文件夹嵌套不能超过 ${BOOKMARK_MAX_NESTING} 层`)
        }
        const createdAt = input.createdAt ?? Date.now()
        const position = input.position ?? 0

        let posSet: Set<number> | undefined
        if (input.parentId !== '') {
          posSet = posByParentId.get(input.parentId)
          if (posSet === undefined) {
            posSet = new Set<number>()
            posByParentId.set(input.parentId, posSet)
          } else if (posSet.has(position)) {
            throw new GinkoError('INVALID_INPUT', `同父节点下书签 position=${position} 重复`)
          }
        } else {
          const rKey = `${scope === 'global' ? '' : sessionId}\u0000${input.root}`
          posSet = posByRootScope.get(rKey)
          if (posSet === undefined) {
            posSet = new Set<number>()
            posByRootScope.set(rKey, posSet)
          } else if (posSet.has(position)) {
            throw new GinkoError('INVALID_INPUT', `同父节点下书签 position=${position} 重复`)
          }
        }

        const rawTitle = input.title
        let title: string
        if (input.kind === 'folder') {
          title = requireTitle(rawTitle)
        } else {
          const trimmed =
            rawTitle.length > 0 && (rawTitle.charCodeAt(0) <= 32 || rawTitle.charCodeAt(rawTitle.length - 1) <= 32)
              ? rawTitle.trim()
              : rawTitle
          title = trimmed.length > MAX_BOOKMARK_TITLE_CHARS ? trimmed.slice(0, MAX_BOOKMARK_TITLE_CHARS) : trimmed
        }

        const url = input.kind === 'url' ? (input.url ?? null) : null
        if (input.kind === 'url' && (url === null || url === '')) {
          throw new GinkoError('INVALID_INPUT', '导入书签缺少 URL')
        }

        const id = input.id ?? newId('bm', createdAt)
        const node: BookmarkNode = {
          id,
          scope,
          sessionId,
          parentId: input.parentId,
          root: input.root,
          kind: input.kind,
          title,
          url,
          position,
          createdAt,
          updatedAt: input.updatedAt ?? createdAt,
        }

        if (!mutated) {
          this.willMutate('bookmarkNodes')
          mutated = true
        }
        posSet.add(position)
        if (node.kind === 'folder') {
          depthCache.set(node.id, parentDepth + 1)
        } else if (node.url !== null) {
          this.addUrlToIndex(scope === 'global' ? null : sessionId, node.url)
        }
        this.bookmarkNodes.set(node.id, node)
        inserted += 1
      }
      if (inserted > 0) this.bumpDomain('bookmarks')
      return inserted
    })
  }

  private ancestorDepth(parentId: string): number {
    if (parentId === '') return 0
    let cursor = parentId
    let seen: Set<string> | null = null
    let depth = 0
    while (cursor !== '') {
      if (depth >= 8) {
        if (seen === null) seen = new Set<string>()
        if (seen.has(cursor)) throw new GinkoError('INVALID_INPUT', '书签树存在环')
        seen.add(cursor)
      }
      depth += 1
      if (depth > BOOKMARK_MAX_NESTING + 2 && seen === null) {
        seen = new Set<string>()
      }
      const parent = this.bookmarkNodes.get(cursor)
      if (parent === undefined) break
      if (parent.id === parent.parentId) throw new GinkoError('INVALID_INPUT', '书签树存在环')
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
        this.bookmarkNodes.set(node.id, { ...node, position: index, updatedAt: now })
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
    this.willMutate('siteFavicons')
    this.siteFavicons.set(key, { ...record })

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
    return found === undefined ? null : { ...found }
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
    this.ensureHistoryIndex()
    const key = `${entry.sessionId}\u0000${entry.visitedAt}\u0000${entry.url}`
    if (this._historyKeys.has(key)) {
      throw new GinkoError('INVALID_INPUT', '历史记录已存在相同的 (sessionId, url, visitedAt)')
    }
    this.willMutate('history')
    this.historySeq += 1
    const internal = buildInternalHistoryEntry(
      this.historySeq,
      entry.sessionId,
      entry.url,
      entry.title,
      entry.visitedAt,
    )
    this.history.push(internal)
    this._historyKeys.add(key)
    let bucket = this._historyBySession.get(entry.sessionId)
    if (bucket === undefined) {
      bucket = { items: [internal], ascSorted: true }
      this._historyBySession.set(entry.sessionId, bucket)
    } else {
      if (bucket.ascSorted && bucket.items.length > 0) {
        const prev = bucket.items[bucket.items.length - 1]!
        if (internal.visitedAt < prev.visitedAt) bucket.ascSorted = false
      }
      bucket.items.push(internal)
    }
    return this.historySeq
  }

  insertHistoryEntryIfAbsent(entry: Omit<HistoryEntryRecord, 'id'>): number {
    this.ensureHistoryIndex()
    const key = `${entry.sessionId}\u0000${entry.visitedAt}\u0000${entry.url}`
    if (this._historyKeys.has(key)) return 0
    return this.insertHistoryEntry(entry)
  }

  updateHistoryEntry(entryId: number, patch: { title?: string; visitedAt?: number }): boolean {
    const index = this.history.findIndex((item) => item.id === entryId)
    if (index < 0) return false
    const current = this.history[index]!
    const nextTitle = patch.title !== undefined ? patch.title : current.title
    const nextVisitedAt = patch.visitedAt !== undefined ? patch.visitedAt : current.visitedAt
    this.willMutate('history')
    this.history[index] =
      patch.title !== undefined
        ? buildInternalHistoryEntry(current.id, current.sessionId, current.url, nextTitle, nextVisitedAt, current)
        : {
            ...current,
            visitedAt: nextVisitedAt,
          }
    this._historyIndexDirty = true
    return true
  }

  searchHistory(query: HistorySearchQuery): HistoryEntryRecord[] {
    this.ensureHistoryIndex()
    const bucket = this._historyBySession.get(query.sessionId)
    if (bucket === undefined || bucket.items.length === 0) return []

    if (!bucket.ascSorted) {
      bucket.items.sort((a, b) => a.visitedAt - b.visitedAt || a.id - b.id)
      bucket.ascSorted = true
    }

    const items = bucket.items
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 1_000)
    const needle = query.query?.trim().toLowerCase()
    const hasNeedle = needle !== undefined && needle !== ''
    let nChar = 0
    let n0 = 0
    let n1 = 0
    let n2 = 0
    let n3 = 0
    if (hasNeedle) {
      computeBloom128(needle)
      nChar = _bChar
      n0 = _b0
      n1 = _b1
      n2 = _b2
      n3 = _b3
    }
    const fromTs = query.fromTs
    const beforeTs = query.beforeTs
    const beforeId = query.beforeId

    let startIdx = items.length - 1
    if (beforeTs !== undefined) {
      // 二分定位到 visitedAt <= beforeTs 的最右位置
      let lo = 0
      let hi = startIdx
      let pos = -1
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        if (items[mid]!.visitedAt <= beforeTs) {
          pos = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      if (pos < 0) return []
      startIdx = pos
    }

    const out: HistoryEntryRecord[] = []
    for (let i = startIdx; i >= 0; i -= 1) {
      const entry = items[i]!
      if (fromTs !== undefined && entry.visitedAt < fromTs) break
      if (beforeTs !== undefined && entry.visitedAt === beforeTs) {
        if (beforeId === undefined || entry.id >= beforeId) continue
      }
      if (hasNeedle) {
        const urlHit =
          (entry.uChar & nChar) === nChar &&
          (entry.u0 & n0) === n0 &&
          (entry.u1 & n1) === n1 &&
          (entry.u2 & n2) === n2 &&
          (entry.u3 & n3) === n3 &&
          entry.urlLower.includes(needle)
        if (!urlHit) {
          const titleHit =
            (entry.tChar & nChar) === nChar &&
            (entry.t0 & n0) === n0 &&
            (entry.t1 & n1) === n1 &&
            (entry.t2 & n2) === n2 &&
            (entry.t3 & n3) === n3 &&
            entry.titleLower.includes(needle)
          if (!titleHit) continue
        }
      }
      out.push(toPublicHistoryEntry(entry))
      if (out.length >= limit) break
    }
    return out
  }

  deleteHistoryEntry(entryId: number, sessionId: string): boolean {
    const index = this.history.findIndex((entry) => entry.id === entryId && entry.sessionId === sessionId)
    if (index < 0) return false
    this.willMutate('history')
    this.history.splice(index, 1)
    this._historyIndexDirty = true
    return true
  }

  clearHistory(sessionId: string, fromTs?: number): number {
    const before = this.history.length
    if (before === 0) return 0
    this.willMutate('history')
    this.history = this.history.filter(
      (entry) => entry.sessionId !== sessionId || (fromTs !== undefined && entry.visitedAt < fromTs),
    )
    const deleted = before - this.history.length
    if (deleted > 0) this._historyIndexDirty = true
    return deleted
  }

  // ── 下载 ─────────────────────────────────────────────────────────────────

  upsertDownload(record: DownloadRecord): void {
    this.willMutate('downloads')
    this.downloads.set(record.id, { ...record })
    this.bumpDomain('downloads')
  }

  getDownload(downloadId: string): DownloadRecord | null {
    const record = this.downloads.get(downloadId)
    return record ? { ...record } : null
  }

  listDownloads(sessionId: string): DownloadRecord[] {
    return [...this.downloads.values()]
      .filter((record) => record.sessionId === sessionId)
      .sort((a, b) => b.startedAt - a.startedAt || compareText(a.id, b.id))
      .map((record) => ({ ...record }))
  }

  clearDownloads(sessionId: string): number {
    let deleted = 0
    for (const [id, record] of this.downloads) {
      if (record.sessionId !== sessionId || record.state === 'progressing') continue
      if (deleted === 0) this.willMutate('downloads')
      this.downloads.delete(id)
      deleted += 1
    }
    if (deleted > 0) this.bumpDomain('downloads')
    return deleted
  }

  interruptStaleDownloads(now: number): number {
    let changed = 0
    for (const [id, record] of this.downloads) {
      if (record.state !== 'progressing') continue
      if (changed === 0) this.willMutate('downloads')
      this.downloads.set(id, { ...record, state: 'interrupted', finishedAt: now })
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
    this.willMutate('settings')
    this.settings.set(key, { key, value: clone(value), updatedAt: now })
    this.bumpDomain('settings')
  }

  deleteSetting(key: string): boolean {
    if (!this.settings.has(key)) return false
    this.willMutate('settings')
    this.settings.delete(key)
    this.bumpDomain('settings')
    return true
  }

  listSettings(): AppSettingRecord[] {
    return [...this.settings.values()]
      .sort((a, b) => compareText(a.key, b.key))
      .map((record) => ({ key: record.key, value: clone(record.value), updatedAt: record.updatedAt }))
  }

  // ── 代理配置池 ───────────────────────────────────────────────────────────

  listProxyProfiles(): ProxyProfile[] {
    return [...this.proxyProfiles.values()]
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.id, b.id))
      .map((record) => ({ ...record }))
  }

  getProxyProfile(id: string): ProxyProfile | null {
    const record = this.proxyProfiles.get(id)
    return record ? { ...record } : null
  }

  createProxyProfile(input: ProxyProfileCreateInput, now: number): ProxyProfile {
    const profile = buildProxyProfile(input, newId('pxp', now), now, now)
    this.willMutate('proxyProfiles')
    this.proxyProfiles.set(profile.id, profile)
    return { ...profile }
  }

  updateProxyProfile(id: string, patch: ProxyProfilePatch, now: number): ProxyProfile {
    const current = this.proxyProfiles.get(id)
    if (current === undefined) throw new GinkoError('NOT_FOUND', `代理配置不存在：${id}`)
    const next = applyProxyProfilePatch(current, patch, now)
    this.willMutate('proxyProfiles')
    this.proxyProfiles.set(id, next)
    return { ...next }
  }

  deleteProxyProfile(id: string): void {
    if (!this.proxyProfiles.has(id)) throw new GinkoError('NOT_FOUND', `代理配置不存在：${id}`)
    assertProxyProfileNotInUse(
      id,
      this.listSessions(),
      normalizeSoftwareProxy(this.getSetting(SOFTWARE_PROXY_SETTING_KEY)),
    )
    this.willMutate('proxyProfiles')
    this.proxyProfiles.delete(id)
  }

  // ── 窗口恢复 ─────────────────────────────────────────────────────────────

  upsertWindowSession(record: WindowSessionRecord): void {
    this.willMutate('windows')
    this.windows.set(record.windowId, { ...record })
  }

  listWindowSessions(): WindowSessionRecord[] {
    return [...this.windows.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt || compareText(a.windowId, b.windowId))
      .map((record) => ({ ...record }))
  }

  deleteWindowSession(windowId: string): boolean {
    if (!this.windows.has(windowId)) return false
    this.willMutate('windows')
    return this.windows.delete(windowId)
  }

  deleteWindowSessionsBySession(sessionId: string): number {
    let deleted = 0
    for (const [windowId, record] of this.windows) {
      if (record.sessionId === sessionId) {
        if (deleted === 0) this.willMutate('windows')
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
    this.ensurePairingIndex()
    if (this._pairingByToken.has(record.tokenSha256)) {
      throw new GinkoError('INVALID_INPUT', `配对令牌哈希已存在：${record.clientId}`)
    }
    this.willMutate('pairings')
    const stored: PairingRecord = { ...record }
    this.pairings.set(record.clientId, stored)
    this._pairingByToken.set(stored.tokenSha256, stored)
  }

  getPairing(clientId: string): PairingRecord | null {
    const record = this.pairings.get(clientId)
    return record ? { ...record } : null
  }

  /** 按令牌 sha256 查（握手鉴权唯一入口）；未命中返回 null。 */
  getPairingByTokenHash(tokenSha256: string): PairingRecord | null {
    this.ensurePairingIndex()
    const record = this._pairingByToken.get(tokenSha256)
    return record ? { ...record } : null
  }

  /** 顺序：`createdAt` 升序 → `clientId` 升序（与 SQL 实现一致）。 */
  listPairings(): PairingRecord[] {
    return [...this.pairings.values()]
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.clientId, b.clientId))
      .map((record) => ({ ...record }))
  }

  markPairingSeen(clientId: string, lastSeenAt: number): void {
    const record = this.pairings.get(clientId)
    if (!record) throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
    this.willMutate('pairings')
    const next: PairingRecord = { ...record, lastSeenAt }
    this.pairings.set(clientId, next)
    if (!this._pairingIndexDirty) this._pairingByToken.set(next.tokenSha256, next)
  }

  /** 撤销配对；幂等——已撤销时保留首次 `revokedAt`，不覆盖也不抛错。 */
  revokePairing(clientId: string, revokedAt: number): void {
    const record = this.pairings.get(clientId)
    if (!record) throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
    if (record.revokedAt === null) {
      this.willMutate('pairings')
      const next: PairingRecord = { ...record, revokedAt }
      this.pairings.set(clientId, next)
      if (!this._pairingIndexDirty) this._pairingByToken.set(next.tokenSha256, next)
    }
  }

  /** 彻底删除已吊销配对（同事务清理其关联 grants；未吊销拒绝，防跳过断连/收权）。 */
  deletePairing(clientId: string): void {
    const record = this.pairings.get(clientId)
    if (!record) throw new GinkoError('NOT_FOUND', `配对不存在：${clientId}`)
    if (record.revokedAt === null) {
      throw new GinkoError('INVALID_INPUT', `请先吊销配对后再彻底删除：${clientId}`)
    }
    let deletedGrants = 0
    for (const [grantId, grant] of this.grants) {
      if (grant.clientId === clientId) {
        if (deletedGrants === 0) this.willMutate('grants')
        this.grants.delete(grantId)
        deletedGrants += 1
      }
    }
    if (deletedGrants > 0) this.invalidateGrantsIndex()
    this.willMutate('pairings')
    this.pairings.delete(clientId)
    if (!this._pairingIndexDirty) this._pairingByToken.delete(record.tokenSha256)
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
    this.willMutate('grants')
    this.grants.set(record.id, { ...record })
    this.invalidateGrantsIndex()
  }

  getGrant(grantId: string): GrantRecord | null {
    const record = this.grants.get(grantId)
    return record ? { ...record } : null
  }

  /** 顺序：`createdAt` 升序 → `id` 升序；不传 `clientId` 返回全部客户端。 */
  listGrants(clientId?: string): GrantRecord[] {
    this.ensureGrantsIndex()
    if (clientId === undefined) {
      return this._grantsAllSorted.map((record) => ({ ...record }))
    }
    const list = this._grantsByClient.get(clientId)
    if (list === undefined) return []
    const out = new Array<GrantRecord>(list.length)
    for (let i = 0; i < list.length; i += 1) {
      out[i] = { ...list[i]! }
    }
    return out
  }

  /** 撤销授权；幂等——已撤销时保留首次 `revokedAt`，不覆盖也不抛错。 */
  revokeGrant(grantId: string, revokedAt: number): void {
    const record = this.grants.get(grantId)
    if (!record) throw new GinkoError('NOT_FOUND', `授权不存在：${grantId}`)
    if (record.revokedAt === null) {
      this.willMutate('grants')
      this.grants.set(grantId, { ...record, revokedAt })
      this.invalidateGrantsIndex()
    }
  }

  /** 会话删除后校验作用域用的全量授权（含已撤销，由调用方按 `revokedAt` 自行过滤）。 */
  listGrantsForValidation(): GrantRecord[] {
    return this.listGrants()
  }

  // ── 控制面：统一审批存储（schema v12 `approvals`）────────────────────────

  insertApproval(record: ApprovalRecord): void {
    validateApprovalRecord(record)
    if (this.approvals.has(record.id)) {
      throw new GinkoError('INVALID_INPUT', `审批记录已存在：${record.id}`)
    }
    this.willMutate('approvals')
    this.approvals.set(record.id, { ...record })
  }

  getApproval(id: string): ApprovalRecord | null {
    const record = this.approvals.get(id)
    return record === undefined ? null : { ...record }
  }

  listPendingApprovals(filter?: { category?: ApprovalCategory; clientId?: string }): ApprovalRecord[] {
    return [...this.approvals.values()]
      .filter((record) => {
        if (filter?.category !== undefined && record.category !== filter.category) return false
        if (filter?.clientId !== undefined && record.clientId !== filter.clientId) return false
        return record.category === 'confirmation'
          ? record.status === 'pending' || record.status === 'approved_once'
          : record.status === 'pending'
      })
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.id, b.id))
      .map((record) => ({ ...record }))
  }

  listApprovals(filter?: ApprovalListFilter): ApprovalRecord[] {
    const requestedLimit = filter?.limit ?? 200
    const integerLimit = Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 200
    const limit = Math.min(Math.max(integerLimit, 1), 1_000)
    return [...this.approvals.values()]
      .filter((record) => filter?.category === undefined || record.category === filter.category)
      .filter((record) => filter?.status === undefined || record.status === filter.status)
      .filter((record) => filter?.clientId === undefined || record.clientId === filter.clientId)
      .sort((a, b) => b.createdAt - a.createdAt || compareText(a.id, b.id))
      .slice(0, limit)
      .map((record) => ({ ...record }))
  }

  updateApproval(record: ApprovalRecord): void {
    validateApprovalRecord(record)
    if (!this.approvals.has(record.id)) {
      throw new GinkoError('NOT_FOUND', `审批记录不存在：${record.id}`)
    }
    this.willMutate('approvals')
    this.approvals.set(record.id, { ...record })
  }

  transitionApprovalStatus(record: ApprovalRecord, expectedStatus: ApprovalStatus): boolean {
    validateApprovalRecord(record)
    const current = this.approvals.get(record.id)
    if (current === undefined || current.category !== record.category || current.status !== expectedStatus) {
      return false
    }
    this.willMutate('approvals')
    this.approvals.set(record.id, { ...record })
    return true
  }

  listConsumingApprovals(category?: ApprovalCategory): ApprovalRecord[] {
    return [...this.approvals.values()]
      .filter((record) => record.status === 'consuming' && (category === undefined || record.category === category))
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.id, b.id))
      .map((record) => ({ ...record }))
  }

  expireApprovals(now: number, filter?: { category?: ApprovalCategory; statuses?: readonly ApprovalStatus[] }): number {
    const allowed = new Set<ApprovalStatus>(filter?.statuses ?? ['pending', 'approved_once'])
    let affected = 0
    for (const [id, record] of this.approvals) {
      if (filter?.category !== undefined && record.category !== filter.category) continue
      if (!allowed.has(record.status)) continue
      if (affected === 0) this.willMutate('approvals')
      this.approvals.set(id, { ...record, status: 'expired', resolvedAt: now })
      affected += 1
    }
    return affected
  }

  pruneTerminalApprovals(category: ApprovalCategory, maxTerminalRecords: number): number {
    const cap = Number.isFinite(maxTerminalRecords) ? Math.max(0, Math.trunc(maxTerminalRecords)) : 0
    const isTerminal = (record: ApprovalRecord): boolean =>
      record.category === 'confirmation'
        ? record.status !== 'pending' && record.status !== 'approved_once' && record.status !== 'consuming'
        : record.status !== 'pending'
    const terminals = [...this.approvals.values()]
      .filter((record) => record.category === category && isTerminal(record))
      .sort(
        (a, b) =>
          (a.resolvedAt ?? a.createdAt) - (b.resolvedAt ?? b.createdAt) ||
          a.createdAt - b.createdAt ||
          compareText(a.id, b.id),
      )
    const overflow = terminals.length - cap
    if (overflow <= 0) return 0
    this.willMutate('approvals')
    for (let index = 0; index < overflow; index += 1) {
      const victim = terminals[index]
      if (victim !== undefined) this.approvals.delete(victim.id)
    }
    return overflow
  }

  // ── 控制面：确认卡（经唯一 `approvals` 投影）──────────────────────────────

  insertConfirmation(record: ConfirmationRecord): void {
    const approval = confirmationToApproval(record)
    if (this.approvals.has(approval.id)) {
      throw new GinkoError('INVALID_INPUT', `确认卡已存在：${record.id}`)
    }
    this.willMutate('approvals')
    this.approvals.set(approval.id, approval)
  }

  getConfirmation(confirmationId: string): ConfirmationRecord | null {
    const record = this.approvals.get(confirmationId)
    if (record === undefined || record.category !== 'confirmation') return null
    return approvalToConfirmation(record)
  }

  /**
   * 待决卡（`pending` / `approved_once`），顺序：`createdAt` 升序 → `id` 升序。
   * 不传 `clientId` 返回全部客户端（全局收件箱）。
   */
  listPendingConfirmations(clientId?: string): ConfirmationRecord[] {
    return this.listPendingApprovals({
      category: 'confirmation',
      ...(clientId !== undefined ? { clientId } : {}),
    }).map(approvalToConfirmation)
  }

  updateConfirmation(record: ConfirmationRecord): void {
    const current = this.approvals.get(record.id)
    if (current === undefined || current.category !== 'confirmation') {
      throw new GinkoError('NOT_FOUND', `确认卡不存在：${record.id}`)
    }
    const approval = confirmationToApproval(record)
    this.willMutate('approvals')
    this.approvals.set(approval.id, approval)
  }

  transitionConfirmationStatus(record: ConfirmationRecord, expectedStatus: ConfirmationRecord['status']): boolean {
    const approval = confirmationToApproval(record)
    return this.transitionApprovalStatus(approval, expectedStatus)
  }

  listConsumingConfirmations(): ConfirmationRecord[] {
    return this.listConsumingApprovals('confirmation').map(approvalToConfirmation)
  }

  /**
   * 重启恢复：只把 `consuming` 置 `expired` 并写 `resolvedAt = now`，
   * 返回影响条数；其他状态不动。
   */
  expireConsumingConfirmations(now: number): number {
    return this.expireApprovals(now, { category: 'confirmation', statuses: ['consuming'] })
  }

  expireConfirmations(now: number): number {
    return this.expireApprovals(now, { category: 'confirmation', statuses: ['pending', 'approved_once'] })
  }

  // ── 控制面 / 窗口：决定持久化（经唯一 `approvals` 投影）──────────────────

  insertDecision(record: PersistedDecisionRecord): void {
    if (this.approvals.has(record.decisionId)) {
      throw new GinkoError('INVALID_INPUT', `决定已存在：${record.decisionId}`)
    }
    const approval = decisionToApproval(record)
    this.willMutate('approvals')
    this.approvals.set(approval.id, approval)
  }

  upsertDecision(record: PersistedDecisionRecord): void {
    const approval = decisionToApproval(record)
    this.willMutate('approvals')
    this.approvals.set(approval.id, approval)
  }

  updateDecision(record: PersistedDecisionRecord): void {
    const current = this.approvals.get(record.decisionId)
    if (current === undefined || current.category !== 'decision') {
      throw new GinkoError('NOT_FOUND', `决定不存在：${record.decisionId}`)
    }
    const approval = decisionToApproval(record)
    this.willMutate('approvals')
    this.approvals.set(approval.id, approval)
  }

  transitionDecisionState(record: PersistedDecisionRecord, expectedState: DecisionState): boolean {
    const approval = decisionToApproval(record)
    return this.transitionApprovalStatus(approval, expectedState)
  }

  getDecision(decisionId: string): PersistedDecisionRecord | null {
    const record = this.approvals.get(decisionId)
    if (record === undefined || record.category !== 'decision') return null
    return approvalToDecision(record)
  }

  listPendingDecisions(): PersistedDecisionRecord[] {
    return this.listPendingApprovals({ category: 'decision' }).map(approvalToDecision)
  }

  listDecisions(filter?: DecisionListFilter): PersistedDecisionRecord[] {
    const requestedLimit = filter?.limit ?? 200
    const integerLimit = Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 200
    const limit = Math.min(Math.max(integerLimit, 1), 1_000)
    const decisions = [...this.approvals.values()]
      .filter((record) => record.category === 'decision')
      .map(approvalToDecision)
    return decisions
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
  }

  pruneTerminalDecisions(maxTerminalRecords: number): number {
    return this.pruneTerminalApprovals('decision', maxTerminalRecords)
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
      out.push({ ...record })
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
    return record === undefined ? null : { ...record }
  }

  findSavedCredentialByKey(key: SavedCredentialKey, origin: string, username: string): SavedCredentialRecord | null {
    for (const record of this.savedCredentials.values()) {
      if (record.origin !== origin || record.username !== username) continue
      if (key.scope === 'global' && record.scope === 'global') return { ...record }
      if (key.scope === 'session' && record.scope === 'session' && record.sessionId === key.sessionId) {
        return { ...record }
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
      this.willMutate('savedCredentials')
      if (existing !== null) {
        const next: SavedCredentialRecord = {
          ...existing,
          passwordCiphertext: record.passwordCiphertext,
          updatedAt: record.updatedAt,
        }
        this.savedCredentials.set(next.id, next)
        return { record: { ...next }, updated: true }
      }
      if (this.savedCredentials.has(record.id)) {
        throw new GinkoError('INVALID_INPUT', `凭据 ID 已存在：${record.id}`)
      }
      const inserted: SavedCredentialRecord = { ...record }
      this.savedCredentials.set(inserted.id, inserted)
      return { record: { ...inserted }, updated: false }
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
      this.willMutate('savedCredentials')
      this.savedCredentials.set(id, next)
      return { ...next }
    })
  }

  deleteSavedCredential(id: string): boolean {
    if (!this.savedCredentials.has(id)) return false
    this.willMutate('savedCredentials')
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
    this.willMutate('maintenance')
    this.maintenance.set(key, { key, value: clone(value), updatedAt: now })
  }

  close(): void {
    // 内存实现无需释放；保留接口与 SQLite 实现一致
  }
}
