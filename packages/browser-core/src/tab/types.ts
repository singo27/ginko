/**
 * 标签领域类型与状态机。
 *
 * 权威出处：`docs/design/01-browser/tab-model.md` §1 / §3 / §7、`decisions/0023`、`0028`。
 *
 * 关键不变量：
 * - 标签 = 拥有者（owner）× 渲染方式（render）两个正交维度，只有三种合法组合，
 *   不存在 `human × background`；两种渲染方式永不互转（I5）。
 * - 借出（LendState）是人对客户端的一次授权；标签租约（lease）是单次调用的围栏；
 *   连接是 MCP 会话存活。三者分离建模（0028）。
 */
import { GinkoError } from '../errors'
import { isValidId } from '../ids'

/** 标签拥有者。 */
export type TabOwner = 'human' | { clientId: string }

/** 渲染方式。 */
export type TabRender = 'visible' | 'background'

/** 三种合法组合。 */
export type TabCombo = 'human-visible' | 'client-visible' | 'client-background'

/** 可见标签的承载状态（background 恒为离屏运行，`mount` 无意义）。 */
export type TabMountState = 'active_in_window' | 'parked_keepalive' | 'detached_idle'

/** 借出状态机（tab-model §1）。 */
export type LendStatus = 'requested' | 'active' | 'suspended' | 'reclaiming' | 'returned' | 'expired'

export const LEND_STATUS_VALUES: readonly LendStatus[] = [
  'requested',
  'active',
  'suspended',
  'reclaiming',
  'returned',
  'expired',
] as const

/** 借出状态允许的转移（单一真源）。 */
export const LEND_TRANSITIONS: Readonly<Record<LendStatus, readonly LendStatus[]>> = Object.freeze({
  requested: ['active', 'returned', 'expired'],
  active: ['suspended', 'reclaiming', 'returned'],
  suspended: ['active', 'reclaiming', 'expired'],
  reclaiming: ['returned'],
  returned: [],
  expired: [],
})

export function isAllowedLendTransition(from: LendStatus, to: LendStatus): boolean {
  return from === to || LEND_TRANSITIONS[from].includes(to)
}

export function assertLendTransition(from: LendStatus, to: LendStatus): void {
  if (!isAllowedLendTransition(from, to)) {
    throw new GinkoError('INVALID_INPUT', `非法借出状态转移：${from} -> ${to}`)
  }
}

/** 借出记录（仅人的可见标签 ① 可存在）。 */
export type LendState = {
  status: LendStatus
  requestId?: string
  clientId: string
  reason?: string
  requestedAt?: number
  approvedAt?: number
  /** 借出代次：收回 / 暂停 / 过期时递增，用于作废未决确认卡。 */
  lendGen: number
  expiresAt?: number
  lastClientSeenAt?: number
  /** 继承借出 Grant 的 origin 范围。 */
  allowedOrigins: string[]
  /** 单页借出批准时冻结的初始顶层 origin；顶层跨域导航自动触发两段收回（0025）。 */
  lentOrigin?: string
}

/** 标签租约（按调用存在，不持久化；形状见 session-model §5.1）。 */
export type TabLease = {
  tabId: string
  holder: string
  callId: string
  generation: number
  expiresAt: number
}

/** 标签运行期记录（内存状态；持久化的只有 `session_tabs_state` 的子集）。 */
export type TabRecord = {
  tabId: string
  sessionId: string
  owner: TabOwner
  render: TabRender
  /** 仅 visible 有意义；background 恒为离屏运行。 */
  mount: TabMountState
  /** 仅 ① 可存在。 */
  lend?: LendState
  /** 仅说明用：租约按调用存在，不持久化。 */
  lease?: TabLease
  url: string
  title: string
  loading: boolean
  crashed: boolean
  /** 供壳层渲染 3 秒「已被读取」轻提示（READ_TAB_HINT_MS）。 */
  lastReadBy?: { clientId: string; at: number }
}

// ── 组合与判定 ────────────────────────────────────────────────────────────

export function isHumanOwner(owner: TabOwner): owner is 'human' {
  return owner === 'human'
}

/** 取拥有者客户端 id；人的标签返回 `null`。 */
export function ownerClientId(owner: TabOwner): string | null {
  return isHumanOwner(owner) ? null : owner.clientId
}

/** 由 owner × render 推导唯一合法组合；`human × background` 直接拒绝。 */
export function tabComboOf(owner: TabOwner, render: TabRender): TabCombo {
  if (isHumanOwner(owner)) {
    if (render === 'background') {
      throw new GinkoError('INVALID_INPUT', '不存在 human × background 标签（tab-model §1）')
    }
    return 'human-visible'
  }
  return render === 'visible' ? 'client-visible' : 'client-background'
}

/** 是否人的标签（UI 名「标签」）。 */
export function isHumanTab(record: Pick<TabRecord, 'owner'>): boolean {
  return isHumanOwner(record.owner)
}

/** 是否客户端的后台 OSR 标签。 */
export function isBackgroundTab(record: Pick<TabRecord, 'owner' | 'render'>): boolean {
  return !isHumanOwner(record.owner) && record.render === 'background'
}

/** 标签当前是否处于「借出生效中」（requested 不算生效，输入不放行）。 */
export function isLentActive(record: Pick<TabRecord, 'owner' | 'lend'>): boolean {
  return isHumanOwner(record.owner) && record.lend?.status === 'active'
}

/** 是否可以发起借出（人的可见标签、无生效中的借出）。 */
export function canBeLent(record: Pick<TabRecord, 'owner' | 'render' | 'lend'>): boolean {
  if (!isHumanOwner(record.owner) || record.render !== 'visible') return false
  const status = record.lend?.status
  return status === undefined || status === 'returned' || status === 'expired'
}

/** 当前控制者：借出中为借用客户端，否则为拥有者（人的标签返回 `'human'`）。 */
export function currentControllerOf(record: Pick<TabRecord, 'owner' | 'lend'>): string {
  if (isLentActive(record)) return record.lend?.clientId ?? 'human'
  return isHumanOwner(record.owner) ? 'human' : record.owner.clientId
}

// ── 持久化形状：session_tabs_state ────────────────────────────────────────

/** `session_tabs_state.state`：当前打开的人标签栈 / 最近关闭栈。 */
export type SessionTabState = 'open' | 'recently_closed'

/** `session_tabs_state` 行（0029 §2.5 在 M1a 增补 pinned / muted 列）。 */
export type SessionTabStateRecord = {
  id: string
  sessionId: string
  state: SessionTabState
  url: string
  title: string
  position: number
  pinned: boolean
  muted: boolean
  /** 最近关闭时间；`open` 时为 null。 */
  closedAt: number | null
}

/** 校验标签记录基本不变量（注册表在写入前调用）。 */
export function assertTabRecordInvariants(record: TabRecord): void {
  if (!isValidId('tab', record.tabId)) {
    throw new GinkoError('INVALID_INPUT', `非法 tabId：${record.tabId}`)
  }
  if (!isValidId('ses', record.sessionId)) {
    throw new GinkoError('INVALID_INPUT', `非法 sessionId：${record.sessionId}`)
  }
  tabComboOf(record.owner, record.render)
  if (record.render === 'background' && record.mount !== 'detached_idle') {
    // 后台标签不参与窗口内挂载：mount 对它没有意义，统一保持 detached_idle 防误用。
    throw new GinkoError('INVALID_INPUT', 'background 标签不得设置窗口内 mount 状态')
  }
  if (!isHumanOwner(record.owner) && record.lend !== undefined) {
    throw new GinkoError('INVALID_INPUT', '借出仅存在于人的可见标签')
  }
  if (record.lend !== undefined && record.render !== 'visible') {
    throw new GinkoError('INVALID_INPUT', '借出仅存在于可见标签')
  }
  if (
    record.lend !== undefined &&
    !isValidId('req', record.lend.requestId ?? '') &&
    record.lend.requestId !== undefined
  ) {
    throw new GinkoError('INVALID_INPUT', `非法借出 requestId：${record.lend.requestId}`)
  }
  if (record.lend !== undefined && record.lend.lendGen < 0) {
    throw new GinkoError('INVALID_INPUT', 'lendGen 必须是非负整数')
  }
}
