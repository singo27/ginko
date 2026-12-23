/**
 * 标签租约（Tab Lease）管理器 —— 单标签单时刻唯一控制者的围栏凭证。
 *
 * 权威出处：`docs/design/01-browser/session-model.md` §5，
 * `docs/design/01-browser/tab-model.md` §1、§7，`decisions/0023`、`0028`。
 *
 * 铁律：
 * - **租约按调用存在**：每次调用申请一张，调用结束即释放；模型两次调用间的思考时间
 *   不持有租约，也不影响借出状态（0028）。
 * - **围栏代次**：每次取得或吊销 `generation += 1`；执行前与写回前都必须核对
 *   `(holder, callId, generation)`，失配立即 `LEASE_LOST`。
 * - **续租由 main 负责**：调用进行中每 `LEASE_HEARTBEAT_MS` 续租；续租失败立即中止当前
 *   操作，严禁静默吞错（v1 R3 教训）。
 * - **TTL 只兜底调用中崩溃**：`LEASE_TTL_MS` 到期只让该次调用的围栏失效，
 *   **不改变借出状态、不关闭标签、不自动归还借出**。
 * - 标签关闭 / 人收回 / 借用结束一律走 `revoke()`。
 *
 * 本类为纯内存状态机（不持久化、零 Electron），可单测。
 */
import { GinkoError } from '../errors'
import { newCallId } from '../ids'
import { limitsWithOverrides, type Limits } from '../limits'
import type { Clock } from '../time'
import type { TabLease } from './types'

export type LeaseEvent =
  | { type: 'lease.acquired'; lease: TabLease }
  | { type: 'lease.renewed'; lease: TabLease }
  | { type: 'lease.released'; tabId: string; holder: string; callId: string; generation: number }
  | {
      type: 'lease.revoked'
      tabId: string
      /** 被吊销的旧租约（可能不存在：空闲标签收回也递增代次）。 */
      previous: TabLease | null
      /** 吊销后的新代次。 */
      generation: number
    }
  | { type: 'lease.expired'; lease: TabLease }

export type TabLeaseManagerOptions = {
  clock: Clock
  limits?: Partial<Pick<Limits, 'LEASE_TTL_MS' | 'LEASE_HEARTBEAT_MS'>>
  onEvent?: (event: LeaseEvent) => void
  /** callId 生成器（测试可注入确定性实现）。 */
  idGenerator?: () => string
}

export class TabLeaseManager {
  private readonly clock: Clock
  private readonly ttlMs: number
  private readonly heartbeatMs: number
  private readonly onEvent: ((event: LeaseEvent) => void) | null
  private readonly idGenerator: () => string
  /** tabId -> 当前租约。 */
  private readonly leases = new Map<string, TabLease>()
  /** tabId -> 当前围栏代次（单调递增，永不回退）。 */
  private readonly generations = new Map<string, number>()

  constructor(options: TabLeaseManagerOptions) {
    this.clock = options.clock
    const limits = limitsWithOverrides(options.limits ?? {})
    this.ttlMs = limits.LEASE_TTL_MS
    this.heartbeatMs = limits.LEASE_HEARTBEAT_MS
    this.onEvent = options.onEvent ?? null
    this.idGenerator = options.idGenerator ?? (() => newCallId(this.clock.now()))
  }

  /** 当前代次（从未有过租约的标签返回 0）。 */
  generationOf(tabId: string): number {
    return this.generations.get(tabId) ?? 0
  }

  /** 当前持有者（无人持有返回 null）；已过期的租约视为无人持有。 */
  current(tabId: string): TabLease | null {
    const lease = this.leases.get(tabId)
    if (!lease) return null
    if (this.isExpired(lease)) {
      this.expire(lease)
      return null
    }
    return { ...lease }
  }

  /** 是否被持有（可选限定持有者）。 */
  isHeld(tabId: string, holder?: string): boolean {
    const lease = this.current(tabId)
    if (!lease) return false
    return holder === undefined || lease.holder === holder
  }

  /**
   * 申请租约（每次调用一张）。
   * 已有生效中的租约（无论是否同一持有者）→ `TAB_BUSY`（单标签单时刻唯一控制者）。
   */
  acquire(tabId: string, holder: string, callId: string = this.idGenerator()): TabLease {
    const existing = this.current(tabId)
    if (existing) {
      throw new GinkoError('TAB_BUSY', `标签正被 ${existing.holder} 持有租约`, {
        tabId,
        holder: existing.holder,
      })
    }
    const generation = this.bumpGeneration(tabId)
    const lease: TabLease = {
      tabId,
      holder,
      callId,
      generation,
      expiresAt: this.clock.now() + this.ttlMs,
    }
    this.leases.set(tabId, lease)
    if (this.onEvent !== null) this.onEvent({ type: 'lease.acquired', lease: { ...lease } })
    return { ...lease }
  }

  /**
   * 心跳续租（main 每 `LEASE_HEARTBEAT_MS` 调用）。
   * 续租失败意味着标签已关 / 已被人收回 / 调用已过期 —— 必须立即中止当前操作。
   */
  renew(tabId: string, holder: string, callId: string, generation: number): TabLease {
    const lease = this.assertLive(tabId, holder, callId, generation)
    lease.expiresAt = this.clock.now() + this.ttlMs
    if (this.onEvent !== null) this.onEvent({ type: 'lease.renewed', lease: { ...lease } })
    return { ...lease }
  }

  /** 调用正常结束释放租约；持有关系不符（已被收回 / 代次过期）→ `LEASE_LOST`。 */
  release(tabId: string, holder: string, callId: string, generation: number): void {
    const lease = this.assertLive(tabId, holder, callId, generation)
    this.leases.delete(tabId)
    if (this.onEvent !== null) {
      this.onEvent({
        type: 'lease.released',
        tabId,
        holder: lease.holder,
        callId: lease.callId,
        generation: lease.generation,
      })
    }
  }

  /**
   * 吊销租约（人收回 / 标签关闭 / 借出结束）：
   * 删除当前租约并 `generation += 1`，使持旧代次的调用立即 `LEASE_LOST`。
   * @returns 吊销后的新代次
   */
  revoke(tabId: string): number {
    const previous = this.leases.get(tabId) ?? null
    this.leases.delete(tabId)
    const generation = this.bumpGeneration(tabId)
    if (this.onEvent !== null) {
      this.onEvent({
        type: 'lease.revoked',
        tabId,
        previous: previous ? { ...previous } : null,
        generation,
      })
    }
    return generation
  }

  /**
   * 围栏校验（CDP / 探针调用执行前与写回前必须调用）。
   * 失配立即 `LEASE_LOST`，绝不继续执行。
   */
  verify(tabId: string, holder: string, callId: string, generation: number): TabLease {
    const lease = this.assertLive(tabId, holder, callId, generation)
    return { ...lease }
  }

  /**
   * 清扫到期租约（TTL 兜底）。
   * 返回被判定过期的租约；代次递增以围栏掉旧调用。
   */
  sweepExpired(now: number = this.clock.now()): TabLease[] {
    const expired: TabLease[] = []
    for (const [tabId, lease] of this.leases) {
      if (lease.expiresAt <= now) {
        this.leases.delete(tabId)
        this.bumpGeneration(tabId)
        expired.push({ ...lease })
        if (this.onEvent !== null) this.onEvent({ type: 'lease.expired', lease: { ...lease } })
      }
    }
    return expired
  }

  /** 当前全部生效租约（只读快照，壳层/调试用）。 */
  activeLeases(): TabLease[] {
    return [...this.leases.keys()]
      .map((tabId) => this.current(tabId))
      .filter((lease): lease is TabLease => lease !== null)
  }

  /** 心跳间隔（main 续租调度使用）。 */
  get heartbeatIntervalMs(): number {
    return this.heartbeatMs
  }

  /** 租约 TTL。 */
  get ttl(): number {
    return this.ttlMs
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  private bumpGeneration(tabId: string): number {
    const next = this.generationOf(tabId) + 1
    this.generations.set(tabId, next)
    return next
  }

  private isExpired(lease: TabLease): boolean {
    return lease.expiresAt <= this.clock.now()
  }

  private expire(lease: TabLease): void {
    this.leases.delete(lease.tabId)
    this.bumpGeneration(lease.tabId)
    if (this.onEvent !== null) this.onEvent({ type: 'lease.expired', lease: { ...lease } })
  }

  private assertLive(tabId: string, holder: string, callId: string, generation: number): TabLease {
    const lease = this.leases.get(tabId)
    if (!lease) {
      throw new GinkoError('LEASE_LOST', '标签租约已不存在（已被人收回 / 标签已关闭）', { tabId })
    }
    if (this.isExpired(lease)) {
      this.expire(lease)
      throw new GinkoError('LEASE_LOST', '标签租约已过期', { tabId })
    }
    if (lease.holder !== holder || lease.callId !== callId || lease.generation !== generation) {
      throw new GinkoError('LEASE_LOST', '标签租约围栏代次失配', {
        tabId,
        expected: { holder: lease.holder, generation: lease.generation },
        actual: { holder, generation },
      })
    }
    return lease
  }
}
