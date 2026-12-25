/**
 * 标签注册表（Tab Registry）—— 标签生命周期的唯一领域入口。
 *
 * 权威出处：`docs/design/01-browser/tab-model.md` §1（三种组合）/ §2（可见性矩阵）/
 * §3（借出与两段式收回）/ §4（承载保活）/ §7（生命周期与断连）、
 * `docs/design/01-browser/browser-shell.md` §3.2、`docs/design/invariants.md` I5 / I8。
 *
 * 分层纪律：
 * - 纯领域逻辑（零 Electron / 零文件系统），只依赖 `BrowserStore` 端口、`Clock`、
 *   `TabLeaseManager` 与 `./types` 的单一真源状态机；
 * - 渲染载体（`WebContentsView` / OSR `BrowserWindow` / 透明拦截层）的创建与销毁在
 *   main 侧适配器，本类只维护运行期领域状态并通过 `onEvent` 通知壳层；
 * - 标签租约按调用存在、不持久化；持久化的只有人的标签栈
 *   （`session_tabs_state` 的 `open` / `recently_closed`）。
 *
 * 关键不变量：
 * - 只有三种合法组合：`human × visible`、`client × visible`、`client × background`；
 *   不存在 `human × background`（`tabComboOf` 拒绝），两种 render 永不互转（I5）；
 * - 借出仅存在于人的可见标签；接管客户端可见标签时 owner 原地变 `'human'`（render 不变），
 *   接管客户端后台标签只吊销租约并停止运行，绝不转人标签；
 * - 标签关闭 / 收回 / 借用结束一律走 `TabLeaseManager.revoke()`。
 */
import { GinkoError } from '../errors'
import { newId } from '../ids'
import { limitsWithOverrides, type Limits } from '../limits'
import type { BrowserStore } from '../store/types'
import type { Clock } from '../time'
import type { TabLeaseManager } from './lease-manager'
import {
  assertLendTransition,
  assertTabRecordInvariants,
  canBeLent,
  isHumanOwner,
  isLentActive,
  tabComboOf,
  type LendState,
  type SessionTabStateRecord,
  type TabCombo,
  type TabMountState,
  type TabRecord,
  type TabRender,
} from './types'

// ── 入参 / 返回 / 事件 ────────────────────────────────────────────────────

/** 本注册表使用的 id 前缀：标签 `tab_*`、借用申请 `req_*`。 */
export type TabIdPrefix = 'tab' | 'req'

/** 可注入的确定性 id 生成器（测试用；默认 `newId`）。 */
export type TabIdGenerator = (prefix: TabIdPrefix, now: number) => string

/** 人打开标签的入参（人的标签恒为 visible）。 */
export type HumanTabOpenInput = {
  url: string
  title?: string
  /**
   * 人的标签恒为 `visible`；显式传 `background` 按 `human × background` 不存在拒绝
   * （tab-model §1）。该字段只用于让错误在领域边界显式暴露，正常调用不应传入。
   */
  render?: TabRender
}

/** 客户端打开标签的入参（render 决定 ② / ③）。 */
export type ClientTabOpenInput = {
  url: string
  render: TabRender
  title?: string
}

/** 壳层可更新的标签展示字段（导航 / 标题 / 加载 / 崩溃态）。 */
export type TabStatePatch = {
  url?: string
  title?: string
  loading?: boolean
  crashed?: boolean
}

/** 接管结果：`convertedToHuman=false` 表示命中 ③，壳层应按 §6 另开 ① 承载人机交互。 */
export type TakeOverResult = {
  tabId: string
  sessionId: string
  /** 接管后的标签快照（③ 仍保留客户端所有权，仅停止运行）。 */
  tab: TabRecord
  /** ② 已被原地转为人标签；③ 恒为 false。 */
  convertedToHuman: boolean
  /** ③ 不转人标签，需要壳层在同会话新开 ① 让人亲自处理（tab-model §6）。 */
  requiresNewHumanTabForInteraction: boolean
  /** 接管后的围栏代次（旧调用立即 `LEASE_LOST`）。 */
  leaseGeneration: number
}

/** 关闭结果（壳层据此销毁 view / 更新 recently_closed 展示）。 */
export type CloseTabResult = {
  tabId: string
  sessionId: string
  /** 关闭前的标签快照。 */
  tab: TabRecord
  combo: TabCombo
  /** 人标签关闭后写入的 `recently_closed` 记录 id（即原 tabId）；客户端标签为 null。 */
  recentlyClosedId: string | null
}

/** 借出事件动作（与 `LendStatus` 同名，但 `approved` / `resumed` 是转移动作名）。 */
export type TabLendEventAction =
  | 'requested'
  | 'approved'
  | 'suspended'
  | 'resumed'
  | 'reclaiming'
  | 'returned'
  | 'expired'

/**
 * 标签领域事件（供壳层快照刷新与审计）。
 *
 * 所有标签状态变更都必须走本事件出口：壳层不得自行推导标签态（I9），
 * 审计侧也以此为准记录接管 / 借出 / 回收动作。
 */
export type TabRegistryEvent =
  | { type: 'tab.opened'; tab: TabRecord; combo: TabCombo }
  | { type: 'tab.closed'; tab: TabRecord; combo: TabCombo; recentlyClosedId: string | null }
  | { type: 'tab.restored'; tab: TabRecord; recentlyClosedId: string }
  | {
      type: 'tab.taken_over'
      tab: TabRecord
      previousOwnerClientId: string
      convertedToHuman: boolean
      leaseGeneration: number
    }
  | {
      type: 'tab.mount_changed'
      tab: TabRecord
      from: TabMountState
      to: TabMountState
    }
  | { type: 'tab.updated'; tab: TabRecord; changed: string[] }
  | { type: 'tab.read'; tab: TabRecord; clientId: string; at: number }
  | {
      type: `lend.${TabLendEventAction}`
      tab: TabRecord
      /** 本次转移后的借出快照（`returned` / `expired` 已从标签清空，仍带终态供审计）。 */
      lend: LendState
    }

export type TabRegistryOptions = {
  store: BrowserStore
  clock: Clock
  leases: TabLeaseManager
  limits?: Partial<Limits>
  /** 新标签 / 借用申请 id 生成器（测试可注入确定性实现）。 */
  idGenerator?: TabIdGenerator
  /** 领域事件出口（壳层快照 / 审计）；默认 no-op。 */
  onEvent?: (event: TabRegistryEvent) => void
}

// ── 内部工具 ──────────────────────────────────────────────────────────────

function cloneLend(lend: LendState): LendState {
  const copy: LendState = {
    status: lend.status,
    clientId: lend.clientId,
    lendGen: lend.lendGen,
    allowedOrigins: lend.allowedOrigins.slice(),
  }
  if (lend.requestId !== undefined) copy.requestId = lend.requestId
  if (lend.reason !== undefined) copy.reason = lend.reason
  if (lend.requestedAt !== undefined) copy.requestedAt = lend.requestedAt
  if (lend.approvedAt !== undefined) copy.approvedAt = lend.approvedAt
  if (lend.expiresAt !== undefined) copy.expiresAt = lend.expiresAt
  if (lend.lastClientSeenAt !== undefined) copy.lastClientSeenAt = lend.lastClientSeenAt
  if (lend.lentOrigin !== undefined) copy.lentOrigin = lend.lentOrigin
  return copy
}

function cloneTab(record: TabRecord): TabRecord {
  const copy: TabRecord = {
    tabId: record.tabId,
    sessionId: record.sessionId,
    owner: record.owner === 'human' ? 'human' : { clientId: record.owner.clientId },
    render: record.render,
    mount: record.mount,
    url: record.url,
    title: record.title,
    loading: record.loading,
    crashed: record.crashed,
  }
  if (record.lend !== undefined) copy.lend = cloneLend(record.lend)
  if (record.lease !== undefined) copy.lease = { ...record.lease }
  if (record.lastReadBy !== undefined) {
    copy.lastReadBy = { clientId: record.lastReadBy.clientId, at: record.lastReadBy.at }
  }
  return copy
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GinkoError('INVALID_INPUT', `${field} 必须是非空字符串`)
  }
  return value
}

function normalizeOpenUrl(raw: unknown): string {
  const url = requireNonEmptyString(raw, 'url').trim()
  return url
}

function normalizeOpenTitle(title: unknown, fallbackUrl: string): string {
  if (title === undefined) return fallbackUrl
  if (typeof title !== 'string') {
    throw new GinkoError('INVALID_INPUT', 'title 必须是字符串')
  }
  return title
}

function assertMountState(mount: unknown): asserts mount is TabMountState {
  if (mount !== 'active_in_window' && mount !== 'parked_keepalive' && mount !== 'detached_idle') {
    throw new GinkoError('INVALID_INPUT', `未知 mount 状态：${String(mount)}`)
  }
}

function compareByPosition(a: SessionTabStateRecord, b: SessionTabStateRecord): number {
  return a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** 同一 `state` 分区内取下一个 position（末尾追加，单调递增，永不回退）。 */
function nextPosition(rows: readonly SessionTabStateRecord[]): number {
  let max = -1
  for (const row of rows) {
    if (row.position > max) max = row.position
  }
  return max + 1
}

// ── 注册表 ────────────────────────────────────────────────────────────────

export class TabRegistry {
  private readonly store: BrowserStore
  private readonly clock: Clock
  private readonly leases: TabLeaseManager
  /** 关闭时在 open 栈的位置（按 sessionId 隔离，仅内存；重启后最近关闭恢复落在末尾）。 */
  private readonly closedPositions = new Map<string, { sessionId: string; position: number }>()
  private readonly limits: Limits
  private readonly generateId: TabIdGenerator
  private readonly onEvent: ((event: TabRegistryEvent) => void) | null
  /** tabId -> 运行期标签记录（标签关闭即删除；客户端标签不持久化）。 */
  private readonly tabs = new Map<string, TabRecord>()
  /** sessionId -> (tabId -> TabRecord) 二级索引，避免跨会话全量线性扫描。 */
  private readonly tabsBySession = new Map<string, Map<string, TabRecord>>()
  /** sessionId -> 当前可见标签计数（O(1) 容量门校验）。 */
  private readonly visibleCountBySession = new Map<string, number>()
  /** 全应用当前后台标签计数（O(1) 容量门校验）。 */
  private backgroundTabCount = 0
  /** 当前处于 `lend.status === 'suspended'` 的 tabId 集合（O(1) 空清扫）。 */
  private readonly suspendedTabIds = new Set<string>()
  /**
   * tabId -> 最近一次借出代次。`lend` 在 returned / expired 后会清空，但代次必须跨
   * 借出周期单调递增，否则上一轮冻结的确认卡会在下一轮借出时「复活」。
   */
  private readonly lastLendGenerations = new Map<string, number>()

  constructor(options: TabRegistryOptions) {
    this.store = options.store
    this.clock = options.clock
    this.leases = options.leases
    this.limits = limitsWithOverrides(options.limits ?? {})
    this.generateId = options.idGenerator ?? ((prefix, now) => newId(prefix, now))
    this.onEvent = options.onEvent ?? null
  }

  // ── 创建与查询 ───────────────────────────────────────────────────────────

  /**
   * 人打开标签（① `human × visible`，地址栏 / 书签 / 恢复入口）。
   *
   * 人主动打开的页面一律是 ①：传 `render: 'background'` 直接拒绝（tab-model §1）。
   * 新建人的标签默认 `mount = 'active_in_window'`，并写入 `session_tabs_state` 的
   * `open` 栈（重启后恢复依据）。
   */
  openHumanTab(sessionId: string, input: HumanTabOpenInput): TabRecord {
    if (input.render !== undefined && input.render !== 'visible') {
      throw new GinkoError('INVALID_INPUT', '不存在 human × background 标签（tab-model §1）', {
        reason: 'human_background',
        render: input.render,
      })
    }
    this.requireSession(sessionId)
    this.assertVisibleTabCapacity(sessionId)
    const now = this.clock.now()
    const url = normalizeOpenUrl(input.url)
    const record: TabRecord = {
      tabId: this.generateId('tab', now),
      sessionId,
      owner: 'human',
      render: 'visible',
      mount: 'active_in_window',
      url,
      title: normalizeOpenTitle(input.title, url),
      loading: false,
      crashed: false,
    }
    // 领域不变量单一真源（human × background / id / sessionId / lend 组合）在落库前校验
    assertTabRecordInvariants(record)
    this.appendOpenRow(record)
    this.commit(record)
    const out = cloneTab(record)
    if (this.onEvent !== null) {
      this.onEvent({ type: 'tab.opened', tab: cloneTab(record), combo: tabComboOf(record.owner, record.render) })
    }
    return out
  }

  /**
   * 客户端打开标签（② `client × visible` / ③ `client × background`）。
   *
   * ③ 计入全应用后台标签硬上限 `MAX_BACKGROUND_TABS_GLOBAL`，超出立即 `CAPACITY`
   * （session-model §5.2：启动前立即拒绝，不做隐式无限排队）。
   */
  openClientTab(sessionId: string, clientId: string, input: ClientTabOpenInput): TabRecord {
    this.requireSession(sessionId)
    requireNonEmptyString(clientId, 'clientId')
    if (clientId.trim() === 'human') {
      throw new GinkoError('INVALID_INPUT', "clientId 不得为保留字 'human'", {
        reason: 'reserved_client_id',
      })
    }
    if (input.render !== 'visible' && input.render !== 'background') {
      throw new GinkoError('INVALID_INPUT', `未知 render：${String(input.render)}`)
    }
    if (input.render === 'background') {
      const current = this.countBackgroundTabs()
      const limit = this.limits.MAX_BACKGROUND_TABS_GLOBAL
      if (current >= limit) {
        throw new GinkoError('CAPACITY', `后台标签已达全应用上限 ${limit}`, {
          reason: 'background_tab_capacity',
          current,
          limit,
        })
      }
    } else {
      this.assertVisibleTabCapacity(sessionId)
    }
    const now = this.clock.now()
    const url = normalizeOpenUrl(input.url)
    const record: TabRecord = {
      tabId: this.generateId('tab', now),
      sessionId,
      owner: { clientId },
      render: input.render,
      // ③ 恒为离屏运行，mount 无意义；统一保持 detached_idle 防误用（tab-model §1）
      mount: input.render === 'background' ? 'detached_idle' : 'active_in_window',
      url,
      title: normalizeOpenTitle(input.title, url),
      loading: false,
      crashed: false,
    }
    assertTabRecordInvariants(record)
    this.commit(record)
    const out = cloneTab(record)
    if (this.onEvent !== null) {
      this.onEvent({ type: 'tab.opened', tab: cloneTab(record), combo: tabComboOf(record.owner, record.render) })
    }
    return out
  }

  /** 取标签快照；不存在抛 `NOT_FOUND`（壳层与 MCP 的 `tab_list` 都应先 list 再 get）。 */
  get(tabId: string): TabRecord {
    return cloneTab(this.requireTab(tabId))
  }

  /** 是否仍存在（壳层快照渲染用，不抛错）。 */
  has(tabId: string): boolean {
    return this.tabs.has(tabId)
  }

  /** 全部标签快照（按创建顺序）；可按会话过滤。 */
  list(sessionId?: string): TabRecord[] {
    if (sessionId !== undefined) {
      const bucket = this.tabsBySession.get(sessionId)
      if (bucket === undefined || bucket.size === 0) return []
      const out = new Array<TabRecord>(bucket.size)
      let idx = 0
      for (const record of bucket.values()) out[idx++] = cloneTab(record)
      return out
    }
    const out = new Array<TabRecord>(this.tabs.size)
    let idx = 0
    for (const record of this.tabs.values()) out[idx++] = cloneTab(record)
    return out
  }

  /** 某会话全部标签快照。 */
  listBySession(sessionId: string): TabRecord[] {
    return this.list(sessionId)
  }

  /** 某会话当前在窗口内激活的可见标签（壳层标签条渲染 / Z-Order 恢复）。 */
  activeVisibleTabs(sessionId: string): TabRecord[] {
    const bucket = this.tabsBySession.get(sessionId)
    if (bucket === undefined || bucket.size === 0) return []
    const out: TabRecord[] = []
    for (const record of bucket.values()) {
      if (record.render === 'visible' && record.mount === 'active_in_window') {
        out.push(cloneTab(record))
      }
    }
    return out
  }

  /** 离屏保活中的可见标签（切会话 / 切左轨期间仍在后台执行的借出 ① 与 ②）。 */
  parkedKeepaliveTabs(sessionId?: string): TabRecord[] {
    const source = sessionId !== undefined ? this.tabsBySession.get(sessionId)?.values() : this.tabs.values()
    if (source === undefined) return []
    const out: TabRecord[] = []
    for (const record of source) {
      if (record.mount === 'parked_keepalive') out.push(cloneTab(record))
    }
    return out
  }

  /** 当前某会话存活的可见标签数（① 人的标签 + ② 客户端可见标签，统管单会话容量）。 */
  countVisibleTabsInSession(sessionId: string): number {
    return this.visibleCountBySession.get(sessionId) ?? 0
  }

  private assertVisibleTabCapacity(sessionId: string): void {
    const current = this.countVisibleTabsInSession(sessionId)
    const limit = this.limits.MAX_VISIBLE_TABS_PER_SESSION
    if (current >= limit) {
      throw new GinkoError('CAPACITY', `当前身份可见标签已达上限 ${limit}`, {
        reason: 'visible_tab_capacity',
        sessionId,
        current,
        limit,
      })
    }
  }

  /** 当前全应用存活的后台标签数（容量诊断 / CAPACITY 详情）。 */
  countBackgroundTabs(): number {
    return this.backgroundTabCount
  }

  /** 容量指标快照（壳层 / MCP 启动前自检）。 */
  capacitySnapshot(): { backgroundTabs: number; backgroundLimit: number } {
    return {
      backgroundTabs: this.countBackgroundTabs(),
      backgroundLimit: this.limits.MAX_BACKGROUND_TABS_GLOBAL,
    }
  }

  /** 本注册表生效的关键常量（壳层复用，避免另立真源）。 */
  get limitsSnapshot(): Pick<
    Limits,
    'MAX_VISIBLE_TABS_PER_SESSION' | 'MAX_BACKGROUND_TABS_GLOBAL' | 'RECENTLY_CLOSED_MAX_PER_SESSION' | 'LEND_GRACE_MS'
  > {
    return {
      MAX_VISIBLE_TABS_PER_SESSION: this.limits.MAX_VISIBLE_TABS_PER_SESSION,
      MAX_BACKGROUND_TABS_GLOBAL: this.limits.MAX_BACKGROUND_TABS_GLOBAL,
      RECENTLY_CLOSED_MAX_PER_SESSION: this.limits.RECENTLY_CLOSED_MAX_PER_SESSION,
      LEND_GRACE_MS: this.limits.LEND_GRACE_MS,
    }
  }

  // ── 接管（human-only 语义；不校验 Grant / 权限，调用方是壳层）────────────────

  /**
   * 人一键接管客户端标签（tab-model §1 / §3.3 第 3 步）。
   *
   * - ② `client × visible`：owner 原地变 `'human'`、render 保持 `visible`、清空 lend，
   *   并移入人的标签段（写入 `session_tabs_state.open`）；
   * - ③ `client × background`：**只吊销租约并停止运行，不转人标签、不销毁**；返回
   *   `convertedToHuman=false` 与 `requiresNewHumanTabForInteraction=true`，壳层按 §6
   *   在同会话新开 ① 承载人机交互；
   * - 人的标签（含借出中的 ①）不属于「接管」范畴：借出回收请走
   *   `beginReclaim -> finishReclaim`（tab-model §3.3），此处直接 `INVALID_INPUT`。
   *
   * 所有接管都走 `TabLeaseManager.revoke()`，旧代次调用立即 `LEASE_LOST`。
   */
  takeOverByHuman(tabId: string): TakeOverResult {
    const record = this.requireTab(tabId)
    if (isHumanOwner(record.owner)) {
      throw new GinkoError('INVALID_INPUT', '标签已归人所有，无需接管；借出中的标签请走收回流程', {
        reason: 'already_human',
        tabId,
      })
    }
    const previousOwnerClientId = record.owner.clientId
    const leaseGeneration = this.leases.revoke(tabId)

    if (record.render === 'background') {
      // ③ 不转人标签：仅停止运行（销毁 OSR 载体的副作用由壳层按事件处理）
      const next: TabRecord = { ...record, mount: 'detached_idle' }
      this.commit(next)
      const tab = cloneTab(next)
      this.onEvent?.({
        type: 'tab.taken_over',
        tab,
        previousOwnerClientId,
        convertedToHuman: false,
        leaseGeneration,
      })
      return {
        tabId,
        sessionId: next.sessionId,
        tab,
        convertedToHuman: false,
        requiresNewHumanTabForInteraction: true,
        leaseGeneration,
      }
    }

    // ② 原地转人标签：渲染载体不变，仅 owner 变 'human' 并清空借出；未借出人标签不可维持 parked_keepalive（BC-13）
    const next: TabRecord = {
      tabId: record.tabId,
      sessionId: record.sessionId,
      owner: 'human',
      render: 'visible',
      mount: record.mount === 'parked_keepalive' ? 'detached_idle' : record.mount,
      url: record.url,
      title: record.title,
      loading: record.loading,
      crashed: record.crashed,
    }
    if (record.lastReadBy !== undefined) next.lastReadBy = { ...record.lastReadBy }
    assertTabRecordInvariants(next)
    this.appendOpenRow(next)
    this.commit(next)
    const tab = cloneTab(next)
    this.onEvent?.({
      type: 'tab.taken_over',
      tab,
      previousOwnerClientId,
      convertedToHuman: true,
      leaseGeneration,
    })
    return {
      tabId,
      sessionId: next.sessionId,
      tab,
      convertedToHuman: true,
      requiresNewHumanTabForInteraction: false,
      leaseGeneration,
    }
  }

  // ── 借出状态机（tab-model §1 / §3.1；仅人的可见标签 ①）───────────────────────

  /**
   * 客户端申请借用（`tab_requestLend`，`read` 档；human 在收件箱批准后生效）。
   *
   * `lendGen` 递增以作废未决确认卡；`allowedOrigins` 继承借出 Grant 的 origin 范围
   * （由调用方在批准链路中传入，缺省空数组）。
   */
  requestLend(tabId: string, clientId: string, reason?: string, allowedOrigins: readonly string[] = []): TabRecord {
    // 先收口已过宽限期的暂停借出，避免「新申请被旧的 suspended 占住」。
    this.expireSuspended()
    const record = this.requireTab(tabId)
    requireNonEmptyString(clientId, 'clientId')
    if (clientId.trim() === 'human') {
      throw new GinkoError('INVALID_INPUT', "clientId 不得为保留字 'human'", {
        reason: 'reserved_client_id',
      })
    }
    if (!canBeLent(record)) {
      if (!isHumanOwner(record.owner) || record.render !== 'visible') {
        throw new GinkoError('INVALID_INPUT', '借出仅存在于人的可见标签（tab-model §1）', {
          reason: 'lend_target_invalid',
          tabId,
        })
      }
      throw new GinkoError('TAB_BUSY', '标签已处于借出流程中', {
        tabId,
        lendStatus: record.lend?.status,
      })
    }
    const now = this.clock.now()
    const lend: LendState = {
      status: 'requested',
      requestId: this.generateId('req', now),
      clientId,
      requestedAt: now,
      lendGen: this.nextLendGeneration(record),
      allowedOrigins: [...allowedOrigins],
    }
    if (reason !== undefined) lend.reason = reason
    const next: TabRecord = { ...record, lend }
    this.commit(next)
    const tab = cloneTab(next)
    this.onEvent?.({ type: 'lend.requested', tab, lend: cloneLend(lend) })
    return tab
  }

  /** 人批准借用申请（`tab_approveLend`，human-only）→ `active`。 */
  approveLend(tabId: string, approver: 'human' = 'human', lentOrigin?: string): TabRecord {
    const record = this.requireTab(tabId)
    const lend = this.requireLend(record, 'approveLend')
    if (approver !== 'human') {
      throw new GinkoError('INVALID_INPUT', '借出批准是 human-only 能力，不存在客户端自批')
    }
    assertLendTransition(lend.status, 'active')
    if (lend.status !== 'requested') {
      throw new GinkoError('INVALID_INPUT', `仅待批准的借用可批准，当前 ${lend.status}`, {
        tabId,
        lendStatus: lend.status,
      })
    }
    const now = this.clock.now()
    const nextLend: LendState = {
      ...lend,
      status: 'active',
      approvedAt: now,
      lendGen: lend.lendGen + 1,
      ...(lentOrigin !== undefined && lentOrigin !== '' ? { lentOrigin } : {}),
    }
    const next: TabRecord = { ...record, lend: nextLend }
    this.commit(next)
    const tab = cloneTab(next)
    this.onEvent?.({ type: 'lend.approved', tab, lend: cloneLend(nextLend) })
    return tab
  }

  /**
   * 客户端断连 → 借出转 `suspended`（tab-model §7）：
   * 标签与所有权保留，记录 `lastClientSeenAt`，`expiresAt = now + LEND_GRACE_MS`，
   * 并**立即吊销在途租约**（generation + 1）使该连接名下调用立即 `LEASE_LOST`。
   * 断连本身不触发租约 TTL，也不自动归还借出。
   */
  suspendLend(tabId: string, clientId: string): TabRecord {
    const record = this.requireTab(tabId)
    const lend = this.requireLend(record, 'suspendLend')
    assertLendTransition(lend.status, 'suspended')
    if (lend.status !== 'active') {
      throw new GinkoError('INVALID_INPUT', `仅生效中（active）的借出可暂停，当前 ${lend.status}`, {
        tabId,
        lendStatus: lend.status,
      })
    }
    this.assertLendClient(lend, clientId)
    const now = this.clock.now()
    // 先吊销在途租约（围栏旧代次），再落借出状态
    this.leases.revoke(tabId)
    const nextLend: LendState = {
      ...lend,
      status: 'suspended',
      lastClientSeenAt: now,
      expiresAt: now + this.limits.LEND_GRACE_MS,
      lendGen: lend.lendGen + 1,
    }
    const next: TabRecord = { ...record, lend: nextLend }
    this.commit(next)
    const tab = cloneTab(next)
    this.onEvent?.({ type: 'lend.suspended', tab, lend: cloneLend(nextLend) })
    return tab
  }

  /** 宽限内同一 `clientId` 用原令牌重连 → 恢复 `active`，清 `expiresAt`。 */
  resumeLend(tabId: string, clientId: string): TabRecord {
    // 宽限期已过：先按 expired 收口，客户端再恢复会拿到 NOT_LENT 而不是无限续期。
    this.expireSuspended()
    const record = this.requireTab(tabId)
    const lend = this.requireLend(record, 'resumeLend')
    assertLendTransition(lend.status, 'active')
    if (lend.status !== 'suspended') {
      throw new GinkoError('INVALID_INPUT', `仅暂停（suspended）的借出可恢复，当前 ${lend.status}`, {
        tabId,
        lendStatus: lend.status,
      })
    }
    this.assertLendClient(lend, clientId)
    const now = this.clock.now()
    const nextLend: LendState = {
      ...lend,
      status: 'active',
      lastClientSeenAt: now,
      lendGen: lend.lendGen + 1,
    }
    delete nextLend.expiresAt
    const next: TabRecord = { ...record, lend: nextLend }
    this.commit(next)
    const tab = cloneTab(next)
    this.onEvent?.({ type: 'lend.resumed', tab, lend: cloneLend(nextLend) })
    return tab
  }

  /**
   * 两段式收回第一段入口：借出转 `reclaiming`（不可再被调用），并立刻吊销租约。
   * 第二段（`Fetch.failRequest` 结清后 detach）完成后调用 `finishReclaim`。
   */
  beginReclaim(tabId: string): TabRecord {
    const record = this.requireTab(tabId)
    const lend = this.requireLend(record, 'beginReclaim')
    assertLendTransition(lend.status, 'reclaiming')
    if (lend.status !== 'active' && lend.status !== 'suspended') {
      throw new GinkoError('INVALID_INPUT', `当前借出状态不可收回：${lend.status}`, {
        tabId,
        lendStatus: lend.status,
      })
    }
    // 第一段：立即语义收回（同步吊销租约，旧代次调用立即 LEASE_LOST）
    this.leases.revoke(tabId)
    const nextLend: LendState = {
      ...lend,
      status: 'reclaiming',
      lendGen: lend.lendGen + 1,
    }
    delete nextLend.expiresAt
    const next: TabRecord = { ...record, lend: nextLend }
    this.commit(next)
    const tab = cloneTab(next)
    this.onEvent?.({ type: 'lend.reclaiming', tab, lend: cloneLend(nextLend) })
    return tab
  }

  /**
   * 两段式收回第二段：`reclaiming` → `returned`，并清空 lend（标签重新可借出）。
   *
   * 允许从 `requested` / `active` / `reclaiming` 直达 `returned`（转移表允许：
   * 拒绝待批准申请、或人直接收回），`suspended` 须先 `resumeLend` / `beginReclaim`
   * 或由 `expireSuspended` 收口。
   */
  finishReclaim(tabId: string): TabRecord {
    const record = this.requireTab(tabId)
    const lend = this.requireLend(record, 'finishReclaim')
    // 只允许转移表允许的终态路径：requested / active / reclaiming -> returned
    // （suspended 须先 resumeLend / beginReclaim，或由 expireSuspended 收口）
    assertLendTransition(lend.status, 'returned')
    // 关闭 / 收回一律走 revoke 围栏旧代次（幂等）
    this.leases.revoke(tabId)
    const returnedLend: LendState = { ...lend, status: 'returned', lendGen: lend.lendGen + 1 }
    delete returnedLend.expiresAt
    this.rememberLendGeneration(tabId, returnedLend.lendGen)
    const next: TabRecord = {
      ...record,
      mount: record.mount === 'parked_keepalive' ? 'detached_idle' : record.mount,
    }
    delete next.lend
    this.commit(next)
    const tab = cloneTab(next)
    this.onEvent?.({ type: 'lend.returned', tab, lend: cloneLend(returnedLend) })
    return tab
  }

  /**
   * 宽限到期清扫：`suspended` 且 `expiresAt <= now` → `expired`，立即语义收回并交还给人
   * （清空 lend）。返回本次转为 expired 的标签快照（壳层据此摘除条幅 / 更新收件箱）。
   */
  expireSuspended(now: number = this.clock.now()): TabRecord[] {
    if (this.suspendedTabIds.size === 0) return []
    const due: string[] = []
    for (const tabId of this.suspendedTabIds) {
      const record = this.tabs.get(tabId)
      const lend = record?.lend
      if (lend === undefined || lend.status !== 'suspended') continue
      if (lend.expiresAt === undefined || lend.expiresAt > now) continue
      due.push(tabId)
    }
    const expired: TabRecord[] = []
    for (const tabId of due) {
      const record = this.tabs.get(tabId)
      if (record === undefined) continue // 并发关闭的防御分支
      const lend = record.lend
      if (lend === undefined || lend.status !== 'suspended') continue
      assertLendTransition(lend.status, 'expired')
      this.leases.revoke(tabId)
      const expiredLend: LendState = { ...lend, status: 'expired', lendGen: lend.lendGen + 1 }
      delete expiredLend.expiresAt
      this.rememberLendGeneration(tabId, expiredLend.lendGen)
      const next: TabRecord = {
        ...record,
        mount: record.mount === 'parked_keepalive' ? 'detached_idle' : record.mount,
      }
      delete next.lend
      this.commit(next)
      const tab = cloneTab(next)
      this.onEvent?.({ type: 'lend.expired', tab, lend: cloneLend(expiredLend) })
      expired.push(tab)
    }
    return expired
  }

  /** 当前借出快照（无借出返回 null）。 */
  lendOf(tabId: string): LendState | null {
    const record = this.requireTab(tabId)
    return record.lend === undefined ? null : cloneLend(record.lend)
  }

  // ── mount / 承载保活（tab-model §4）────────────────────────────────────────

  /** 设置可见标签的窗口内挂载状态；后台标签禁止 mount（恒为离屏运行）。 */
  setMount(tabId: string, mount: TabMountState): TabRecord {
    assertMountState(mount)
    const record = this.requireTab(tabId)
    if (record.render === 'background') {
      throw new GinkoError('INVALID_INPUT', 'background 标签恒为离屏运行，不得设置窗口内 mount', {
        tabId,
      })
    }
    if (mount === 'parked_keepalive' && isHumanOwner(record.owner) && !isLentActive(record)) {
      throw new GinkoError('INVALID_INPUT', '未借出的人的标签切页应置 detached_idle（tab-model §4.1）', {
        reason: 'keepalive_not_allowed',
        tabId,
      })
    }
    if (record.mount === mount) return cloneTab(record)
    const next: TabRecord = { ...record, mount }
    this.commit(next)
    const tab = cloneTab(next)
    this.onEvent?.({ type: 'tab.mount_changed', tab, from: record.mount, to: mount })
    return tab
  }

  /**
   * 移入离屏保活容器（切会话 / 切左轨）：**正在借出的 ① 与客户端可见 ②** 绝不销毁、
   * 绝不报 `TAB_NOT_ATTACHED`；未借出的人的标签切页应使用 `setMount('detached_idle')`。
   */
  parkKeepalive(tabId: string): TabRecord {
    const record = this.requireTab(tabId)
    if (record.render !== 'visible') {
      throw new GinkoError('INVALID_INPUT', 'background 标签不参与窗口保活挂载', { tabId })
    }
    if (isHumanOwner(record.owner) && !isLentActive(record)) {
      throw new GinkoError('INVALID_INPUT', '未借出的人的标签切页应置 detached_idle（tab-model §4.1）', {
        reason: 'keepalive_not_allowed',
        tabId,
      })
    }
    return this.setMount(tabId, 'parked_keepalive')
  }

  /** 从保活容器无缝挂回窗口（切回该身份的 🌐 浏览）。 */
  unparkToWindow(tabId: string): TabRecord {
    const record = this.requireTab(tabId)
    if (record.render !== 'visible') {
      throw new GinkoError('INVALID_INPUT', 'background 标签不参与窗口挂载', { tabId })
    }
    return this.setMount(tabId, 'active_in_window')
  }

  // ── 关闭与最近关闭恢复（tab-model §7 / browser-shell §2.2）──────────────────

  /**
   * 人关闭标签（壳层 `Cmd/Ctrl+W`、标签右键「关闭」）。
   *
   * - 人关闭**未借出**的 ①：写入 `recently_closed`（每会话上限
   *   `RECENTLY_CLOSED_MAX_PER_SESSION`，超出丢最旧，同时从 `open` 栈移除）；
   * - 借出中的人的标签：必须先 `finishReclaim` 收回（`INVALID_INPUT`）；
   * - 客户端 ② / ③：必须先 `revoke` 掉生效租约（两段式收回第一段）再关闭
   *   （`INVALID_INPUT` 提示先收回），客户端标签不进入最近关闭栈；
   * - 关闭一律 `revoke()` 围栏旧代次调用。
   */
  closeTab(
    tabId: string,
    closedFlags: { pinned?: boolean; muted?: boolean; recordRecentlyClosed?: boolean } = {},
  ): CloseTabResult {
    const record = this.requireTab(tabId)
    if (record.lend !== undefined && record.lend.status !== 'returned' && record.lend.status !== 'expired') {
      throw new GinkoError('INVALID_INPUT', '借出中的标签必须先 finishReclaim 收回后再关闭', {
        reason: 'lend_not_reclaimed',
        tabId,
        lendStatus: record.lend.status,
      })
    }
    const liveLease = this.leases.current(tabId)
    if (liveLease !== null) {
      throw new GinkoError('INVALID_INPUT', '标签仍有生效租约，必须先 revoke 后再关闭', {
        reason: 'lease_not_revoked',
        tabId,
        holder: liveLease.holder,
      })
    }
    this.leases.revoke(tabId)
    const now = this.clock.now()
    const snapshot = cloneTab(record)
    let recentlyClosedId: string | null = null
    if (isHumanOwner(record.owner) && closedFlags.recordRecentlyClosed !== false) {
      const openRow = this.store.listSessionTabsState(record.sessionId, 'open').find((row) => row.id === tabId)
      if (openRow !== undefined) {
        this.closedPositions.set(tabId, { sessionId: record.sessionId, position: openRow.position })
      }
      recentlyClosedId = this.pushRecentlyClosed(record, now, closedFlags)
    }
    this.removeTab(tabId)
    const combo = tabComboOf(record.owner, record.render)
    this.onEvent?.({ type: 'tab.closed', tab: snapshot, combo, recentlyClosedId })
    return {
      tabId,
      sessionId: record.sessionId,
      tab: snapshot,
      combo,
      recentlyClosedId,
    }
  }

  /**
   * 客户端调 `tab_close`：仅允许关闭该客户端自己拥有的 ② 或 ③（tab-model §7）；
   * 试图关闭人的标签或他客户端标签返 `GRANT_DENIED`。客户端标签不进入最近关闭栈。
   */
  closeClientTab(tabId: string, clientId: string): CloseTabResult {
    const record = this.requireTab(tabId)
    requireNonEmptyString(clientId, 'clientId')
    if (isHumanOwner(record.owner)) {
      throw new GinkoError('GRANT_DENIED', '客户端不得关闭人的标签（tab-model §7）', { tabId })
    }
    if (record.owner.clientId !== clientId) {
      throw new GinkoError('GRANT_DENIED', '客户端只能关闭自己拥有的标签', {
        tabId,
        owner: record.owner.clientId,
      })
    }
    this.leases.revoke(tabId)
    this.removeTab(tabId)
    const snapshot = cloneTab(record)
    const combo = tabComboOf(record.owner, record.render)
    this.onEvent?.({ type: 'tab.closed', tab: snapshot, combo, recentlyClosedId: null })
    return {
      tabId,
      sessionId: record.sessionId,
      tab: snapshot,
      combo,
      recentlyClosedId: null,
    }
  }

  /**
   * 恢复最近关闭的人标签（`Cmd/Ctrl+Shift+T`）：弹出最近一条 `recently_closed`，
   * 以**新 tabId** 变回 `open` 并返回标签记录。无记录抛 `NOT_FOUND`。
   */
  restoreRecentlyClosed(sessionId: string): TabRecord {
    this.requireSession(sessionId)
    const rows = this.store.listSessionTabsState(sessionId)
    const closedRows = rows.filter((row) => row.state === 'recently_closed').sort(compareByPosition)
    const last = closedRows[closedRows.length - 1]
    if (last === undefined) {
      throw new GinkoError('NOT_FOUND', '当前会话没有可恢复的最近关闭标签', { sessionId })
    }
    this.assertVisibleTabCapacity(sessionId)
    const now = this.clock.now()
    const record: TabRecord = {
      tabId: this.generateId('tab', now),
      sessionId,
      owner: 'human',
      render: 'visible',
      mount: 'active_in_window',
      url: normalizeOpenUrl(last.url),
      title: last.title,
      loading: false,
      crashed: false,
    }
    assertTabRecordInvariants(record)
    const openRows = rows.filter((row) => row.state === 'open').sort((left, right) => left.position - right.position)
    const remainingClosed = closedRows.slice(0, -1).map((row, index) => ({ ...row, position: index }))
    const openRow: SessionTabStateRecord = {
      id: record.tabId,
      sessionId,
      state: 'open',
      url: record.url,
      title: record.title,
      position: openRows.length,
      pinned: last.pinned,
      muted: last.muted,
      closedAt: null,
    }
    // Cmd/Ctrl+Shift+T 恢复回关闭前的位置（仅在进程内记得；重启后落末尾）。
    const desired = this.closedPositions.get(last.id)?.position
    this.closedPositions.delete(last.id)
    const ordered = [...openRows]
    if (desired !== undefined && desired >= 0 && desired <= ordered.length) ordered.splice(desired, 0, openRow)
    else ordered.push(openRow)
    const renumbered = ordered.map((row, index) => ({ ...row, position: index }))
    this.store.replaceSessionTabsState(sessionId, [...renumbered, ...remainingClosed])
    this.commit(record)
    const tab = cloneTab(record)
    this.onEvent?.({ type: 'tab.restored', tab, recentlyClosedId: last.id })
    return tab
  }

  /** 最近关闭栈快照（按 position 升序，最早在前；壳层「历史关闭」列表用）。 */
  listRecentlyClosed(sessionId: string): SessionTabStateRecord[] {
    return this.store.listSessionTabsState(sessionId, 'recently_closed')
  }

  // ── 可见性与操作权限矩阵（tab-model §2）────────────────────────────────────

  /**
   * 按 tab-model §2 过滤某视角可见的标签（同一会话内）：
   *
   * | 标签 | 人（壳层） | 客户端 C | 其他客户端 D |
   * | --- | --- | --- | --- |
   * | ① 人的标签（未借出 / 已借出） | 可见 | 可见（借出中可读快照；借给自己可操作） | 可见 |
   * | ② C 的可见标签 | 可见 | 可见 | **不可见** |
   * | ③ C 的后台标签 | 可见 | 可见 | **不可见** |
   *
   * 即：人看得到本会话全部标签；客户端看得到本会话全部人的标签 + 自己拥有的标签。
   * 会话级 Grant 作用域由控制面先行校验，本方法只做矩阵过滤。
   */
  listVisibleTo(viewer: string | 'human', sessionId: string): TabRecord[] {
    requireNonEmptyString(viewer, 'viewer')
    const bucket = this.tabsBySession.get(sessionId)
    if (bucket === undefined || bucket.size === 0) return []
    const out: TabRecord[] = []
    for (const record of bucket.values()) {
      if (viewer === 'human' || isHumanOwner(record.owner) || record.owner.clientId === viewer) {
        out.push(cloneTab(record))
      }
    }
    return out
  }

  /**
   * 客户端对某标签的操作权限（tab-model §2）：
   * - `act`：自己的 ② / ③，或借给自己且借出生效中的 ①（`act.lent`）；
   * - `read`：本会话的人的 ①（未借出可读快照；借给他人时读快照仍可，输入 / 申借返
   *   `TAB_BUSY`）；
   * - `none`：其他客户端的 ② / ③（`tab_list` 已过滤）。
   *
   * 本方法不校验会话级 Grant 与连接状态（控制面职责），只表达标签维度的矩阵。
   */
  canClientOperate(clientId: string, tabId: string): 'read' | 'act' | 'none' {
    const record = this.requireTab(tabId)
    if (isHumanOwner(record.owner)) {
      if (isLentActive(record) && record.lend?.clientId === clientId) return 'act'
      return 'read'
    }
    return record.owner.clientId === clientId ? 'act' : 'none'
  }

  // ── 展示状态更新（壳层导航 / 标题 / 崩溃态；走领域事件）─────────────────────

  /** 更新标签展示字段（URL / 标题 / loading / crashed）；无变化不产生事件。 */
  updateTabState(tabId: string, patch: TabStatePatch): TabRecord {
    const record = this.requireTab(tabId)
    const next: TabRecord = { ...record }
    const changed: string[] = []
    if (patch.url !== undefined) {
      const url = normalizeOpenUrl(patch.url)
      if (url !== record.url) {
        next.url = url
        changed.push('url')
      }
    }
    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string') {
        throw new GinkoError('INVALID_INPUT', 'title 必须是字符串')
      }
      if (patch.title !== record.title) {
        next.title = patch.title
        changed.push('title')
      }
    }
    if (patch.loading !== undefined) {
      if (typeof patch.loading !== 'boolean') {
        throw new GinkoError('INVALID_INPUT', 'loading 必须是布尔值')
      }
      if (patch.loading !== record.loading) {
        next.loading = patch.loading
        changed.push('loading')
      }
    }
    if (patch.crashed !== undefined) {
      if (typeof patch.crashed !== 'boolean') {
        throw new GinkoError('INVALID_INPUT', 'crashed 必须是布尔值')
      }
      if (patch.crashed !== record.crashed) {
        next.crashed = patch.crashed
        changed.push('crashed')
      }
    }
    if (changed.length === 0) return cloneTab(record)
    this.commit(next)
    if (isHumanOwner(next.owner) && (next.url !== record.url || next.title !== record.title)) {
      this.syncOpenRow(next)
    }
    const tab = cloneTab(next)
    this.onEvent?.({ type: 'tab.updated', tab, changed })
    return tab
  }

  /**
   * 记录「已被某客户端读取」轻提示位（tab-model §2 三条铁律之三：
   * 壳层按 `READ_TAB_HINT_MS` 在标签胶囊展示 3 秒角标）。
   */
  markReadBy(tabId: string, clientId: string): TabRecord {
    const record = this.requireTab(tabId)
    requireNonEmptyString(clientId, 'clientId')
    const now = this.clock.now()
    const next: TabRecord = { ...record, lastReadBy: { clientId, at: now } }
    this.commit(next)
    const tab = cloneTab(next)
    this.onEvent?.({ type: 'tab.read', tab, clientId, at: now })
    return tab
  }

  // ── 内部：持久化人的标签栈 ─────────────────────────────────────────────────

  /** 写入 `session_tabs_state` 的 open 行（人的标签重启恢复依据）。 */
  private appendOpenRow(record: TabRecord): void {
    const rows = this.store.listSessionTabsState(record.sessionId)
    const openRows = rows.filter((row) => row.state === 'open')
    const closedRows = rows.filter((row) => row.state === 'recently_closed')
    const openRow: SessionTabStateRecord = {
      id: record.tabId,
      sessionId: record.sessionId,
      state: 'open',
      url: record.url,
      title: record.title,
      position: nextPosition(openRows),
      pinned: false,
      muted: false,
      closedAt: null,
    }
    this.store.replaceSessionTabsState(record.sessionId, [...openRows, openRow, ...closedRows])
  }

  /** 同步 open 行的 url / title（导航与标题变化后重启恢复仍准确）。 */
  private syncOpenRow(record: TabRecord): void {
    const rows = this.store.listSessionTabsState(record.sessionId)
    let found = false
    const next = rows.map((row) => {
      if (row.state !== 'open' || row.id !== record.tabId) return row
      found = true
      return { ...row, url: record.url, title: record.title }
    })
    if (found) this.store.replaceSessionTabsState(record.sessionId, next)
  }

  /**
   * 追加 `recently_closed` 行并裁剪到 `RECENTLY_CLOSED_MAX_PER_SESSION`：
   * 超出丢最旧（position 最小），position 重新编号为 0..n-1。
   * @returns 写入的记录 id（本实现为原 tabId，tabId 全局唯一且永不复用）
   */
  private pushRecentlyClosed(
    record: TabRecord,
    now: number,
    flags: { pinned?: boolean; muted?: boolean } = {},
  ): string {
    const rows = this.store.listSessionTabsState(record.sessionId)
    const openRows = rows.filter((row) => row.state === 'open' && row.id !== record.tabId)
    const closedRows = rows.filter((row) => row.state === 'recently_closed').sort(compareByPosition)
    closedRows.push({
      id: record.tabId,
      sessionId: record.sessionId,
      state: 'recently_closed',
      url: record.url,
      title: record.title,
      position: nextPosition(closedRows),
      pinned: flags.pinned === true,
      muted: flags.muted === true,
      closedAt: now,
    })
    const max = this.limits.RECENTLY_CLOSED_MAX_PER_SESSION
    while (closedRows.length > max) closedRows.shift()
    const renumbered = closedRows.map((row, index) => ({ ...row, position: index }))
    // 超出上限被丢弃的标签不再保留位置记录（仅清理当前会话，绝不误删其他会话；BC-11）。
    const kept = new Set(renumbered.map((row) => row.id))
    for (const [id, entry] of [...this.closedPositions.entries()]) {
      if (entry.sessionId === record.sessionId && !kept.has(id)) {
        this.closedPositions.delete(id)
      }
    }
    this.store.replaceSessionTabsState(record.sessionId, [...openRows, ...renumbered])
    return record.tabId
  }

  // ── 内部：基础断言与提交 ───────────────────────────────────────────────────

  private requireSession(sessionId: string): void {
    requireNonEmptyString(sessionId, 'sessionId')
    if (this.store.getSession(sessionId) === null) {
      throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
    }
  }

  private requireTab(tabId: string): TabRecord {
    const record = this.tabs.get(tabId)
    if (record === undefined) {
      throw new GinkoError('NOT_FOUND', `标签不存在：${tabId}`)
    }
    return record
  }

  private requireLend(record: TabRecord, action: string): LendState {
    if (record.lend === undefined) {
      throw new GinkoError('INVALID_INPUT', `标签没有借出记录，无法执行 ${action}`, {
        tabId: record.tabId,
      })
    }
    return record.lend
  }

  private assertLendClient(lend: LendState, clientId: string): void {
    requireNonEmptyString(clientId, 'clientId')
    if (lend.clientId !== clientId) {
      throw new GinkoError('TAB_BUSY', '标签借给了其他客户端', {
        lentTo: lend.clientId,
        requestedBy: clientId,
      })
    }
  }

  /** 取下一个借出代次（跨借出周期单调递增，保证上一轮确认卡彻底失效）。 */
  private nextLendGeneration(record: TabRecord): number {
    const previous = Math.max(this.lastLendGenerations.get(record.tabId) ?? 0, record.lend?.lendGen ?? 0)
    const next = previous + 1
    this.lastLendGenerations.set(record.tabId, next)
    return next
  }

  /** 记录已发生的借出代次（只增不减）。 */
  private rememberLendGeneration(tabId: string, lendGen: number): void {
    const previous = this.lastLendGenerations.get(tabId) ?? 0
    if (lendGen > previous) this.lastLendGenerations.set(tabId, lendGen)
  }

  /** 统一提交：先校验领域不变量，再写内存态与二级索引（所有状态变更的唯一入口）。 */
  private commit(record: TabRecord): void {
    assertTabRecordInvariants(record)
    if (record.lend !== undefined) this.rememberLendGeneration(record.tabId, record.lend.lendGen)
    const prev = this.tabs.get(record.tabId)
    if (prev !== undefined) {
      if (prev.render === 'background') {
        this.backgroundTabCount -= 1
      } else {
        const prevCount = this.visibleCountBySession.get(prev.sessionId) ?? 0
        if (prevCount <= 1) this.visibleCountBySession.delete(prev.sessionId)
        else this.visibleCountBySession.set(prev.sessionId, prevCount - 1)
      }
      if (prev.sessionId !== record.sessionId) {
        const prevBucket = this.tabsBySession.get(prev.sessionId)
        if (prevBucket !== undefined) {
          prevBucket.delete(record.tabId)
          if (prevBucket.size === 0) this.tabsBySession.delete(prev.sessionId)
        }
      }
      if (prev.lend?.status === 'suspended') {
        this.suspendedTabIds.delete(record.tabId)
      }
    }

    this.tabs.set(record.tabId, record)
    let bucket = this.tabsBySession.get(record.sessionId)
    if (bucket === undefined) {
      bucket = new Map()
      this.tabsBySession.set(record.sessionId, bucket)
    }
    bucket.set(record.tabId, record)
    if (record.render === 'background') {
      this.backgroundTabCount += 1
    } else {
      this.visibleCountBySession.set(record.sessionId, (this.visibleCountBySession.get(record.sessionId) ?? 0) + 1)
    }
    if (record.lend?.status === 'suspended') {
      this.suspendedTabIds.add(record.tabId)
    }
  }

  private removeTab(tabId: string): void {
    const prev = this.tabs.get(tabId)
    if (prev === undefined) return
    this.tabs.delete(tabId)
    if (prev.render === 'background') {
      this.backgroundTabCount -= 1
    } else {
      const prevCount = this.visibleCountBySession.get(prev.sessionId) ?? 0
      if (prevCount <= 1) this.visibleCountBySession.delete(prev.sessionId)
      else this.visibleCountBySession.set(prev.sessionId, prevCount - 1)
    }
    const bucket = this.tabsBySession.get(prev.sessionId)
    if (bucket !== undefined) {
      bucket.delete(tabId)
      if (bucket.size === 0) this.tabsBySession.delete(prev.sessionId)
    }
    if (prev.lend?.status === 'suspended') {
      this.suspendedTabIds.delete(tabId)
    }
  }
}
