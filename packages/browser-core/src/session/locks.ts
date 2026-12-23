/**
 * 会话身份锁 / 写锁管理器 —— 按 `sessionId` 串行化的两把互斥会话凭证。
 *
 * 权威出处：`docs/design/01-browser/session-model.md` §5 / §5.2，
 * `docs/design/02-control/control-plane.md` §4（平台写执行管线）。
 *
 * 契约要点：
 * - **两种锁、同一把会话级互斥资源**：会话身份锁（`identity`，保护改变当前身份 / 子账号
 *   状态的操作串行）与会话写锁（`write`，保护平台侧写动作串行 + 写内身份重检）**互斥**。
 *   同一会话上任意一种锁被持有时，另一类（以及同类的第二个）请求一律 FIFO 排队，
 *   绝不同时持有；不同会话互不阻塞。
 * - **FIFO + 有界等待**：排队最多等待 `SESSION_LOCK_WAIT_MS`（默认 15s，唯一真源在
 *   `src/core/limits.ts`），超时抛 `GinkoError('SESSION_BUSY')`，排队项必须从队列、统计与
 *   定时器中彻底移除（不泄漏内存 / 定时器）。
 * - **固定加锁序（死锁预防，session-model §5）**：任何需要同时持有标签租约与
 *   会话锁的调用，加锁顺序严格固定为 **「标签租约 → 会话锁」**。上层在取得标签租约前
 *   调用 `assertLockOrderAcquirable('tab-lease')` 自检（本模块无法替标签层完成获取动作，
 *   该 helper 只在 `withSessionLock` 作用域内有效）；单次调用最多持有一把会话锁，嵌套
 *   获取直接 `INVALID_INPUT`，不允许靠排队自等。
 * - **吊销**：`revokeSession()` 供 `SessionRegistry.deleteSession` 的 `revokeSessionLeases`
 *   端口调用：立即作废该会话持有状态，并让全部等待者以 `LEASE_LOST` 失败（message 说明
 *   会话已删除）。
 * - **释放幂等**：release 函数可重复调用（静默不抛），用不可伪造的 token 校验，绝不误
 *   释放后来持锁者；revoke 之后的陈旧释放静默忽略并计数（`ignoredReleaseCount`）。
 *
 * 本类为纯内存状态机（零 Electron / 零文件系统），可单测；排队定时器通过
 * `SessionLockScheduler` 注入，测试使用确定性假调度器，绝不真等 15 秒。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { GinkoError } from '../errors'
import { newCallId } from '../ids'
import { limitsWithOverrides, type Limits } from '../limits'

/**
 * 固定加锁序：标签租约 → 会话锁（死锁预防，session-model §5）。
 * 任何需要同时持有两类凭证的调用必须按此顺序取；禁止逆序。
 */
export const SESSION_LOCK_ORDER = ['tab-lease', 'session-lock'] as const

/** 加锁序中的凭证层次名。 */
export type LockOrderLayer = (typeof SESSION_LOCK_ORDER)[number]

/** 会话锁类型：身份锁 / 写锁；同一会话上二者互斥。 */
export type SessionLockKind = 'identity' | 'write'

/** 释放函数（幂等：重复调用静默忽略且不抛错）。 */
export type SessionLockRelease = () => void

/** 会话锁统计（壳层 / 诊断使用；未知会话返回全 false / 0）。 */
export type SessionLockStats = {
  /** 是否持有会话身份锁。 */
  identityHeld: boolean
  /** 是否持有会话写锁。 */
  writeHeld: boolean
  /** 排队等待中的请求数（不含持有者）。 */
  waiters: number
}

/** 当前已持有的会话锁快照。 */
export type HeldSessionLock = {
  sessionId: string
  kind: SessionLockKind
  callId: string
}

/** 被静默忽略的释放原因（供诊断与测试断言）。 */
export type SessionLockReleaseIgnoreReason = 'duplicate_release' | 'not_held' | 'token_mismatch'

/** 会话锁观测事件（供壳层指标 / 审计；监听器必须不抛异常，仅用于观测）。 */
export type SessionLockEvent =
  | {
      type: 'session_lock.acquired'
      sessionId: string
      kind: SessionLockKind
      callId: string
      /** true 表示由排队转正，false 表示无排队直接获取。 */
      queued: boolean
    }
  | {
      type: 'session_lock.queued'
      sessionId: string
      kind: SessionLockKind
      callId: string
      waiters: number
      timeoutMs: number
    }
  | {
      type: 'session_lock.released'
      sessionId: string
      kind: SessionLockKind
      callId: string
    }
  | {
      type: 'session_lock.wait_timeout'
      sessionId: string
      kind: SessionLockKind
      callId: string
      timeoutMs: number
      waiters: number
    }
  | {
      type: 'session_lock.release_ignored'
      sessionId: string
      kind: SessionLockKind
      callId: string
      reason: SessionLockReleaseIgnoreReason
    }
  | {
      type: 'session_lock.revoked'
      sessionId: string
      /** 被吊销的持有锁（无人持有时为 null）。 */
      releasedKind: SessionLockKind | null
      releasedCallId: string | null
      /** 被一并拒绝的等待者数量。 */
      failedWaiters: number
    }

/**
 * 排队超时定时器抽象：只用于会话锁排队等待。
 * 生产环境使用默认实现（全局 `setTimeout` / `clearTimeout`）；测试注入确定性调度器。
 */
export interface SessionLockScheduler {
  /** 安排一次延时回调；返回取消函数，取消后必须保证回调不再触发。 */
  schedule(delayMs: number, callback: () => void): () => void
}

/** 默认调度器：全局计时器（不引 Node 专用 API，main 进程可用）。 */
const defaultScheduler: SessionLockScheduler = {
  schedule(delayMs, callback) {
    const handle = setTimeout(callback, delayMs)
    return () => {
      clearTimeout(handle)
    }
  },
}

/** 会话锁管理器构造入参。 */
export type SessionLockManagerOptions = {
  /** 排队等待超时覆盖（默认取 `limits.ts` 的 `SESSION_LOCK_WAIT_MS`，即 15s）。 */
  limits?: Partial<Pick<Limits, 'SESSION_LOCK_WAIT_MS'>>
  /** 观测事件出口；必须不抛异常（仅观测，不得反向影响锁状态机）。 */
  onEvent?: (event: SessionLockEvent) => void
  /** 排队超时定时器注入点（测试用确定性调度器）。 */
  scheduler?: SessionLockScheduler
  /** callId 生成器（测试可注入确定性实现）。 */
  idGenerator?: () => string
}

/** 单次获取 / 执行的选项。 */
export type SessionLockAcquireOptions = {
  /** 本次排队等待上限（毫秒），覆盖默认 `SESSION_LOCK_WAIT_MS`。 */
  timeoutMs?: number
  /**
   * 调用标识（单次调用最多一把会话锁的防重入校验）。
   *
   * `withSessionLock` 会自动生成并维护调用上下文，上下文内再取任何会话锁都会被判为
   * 同一次调用重入并抛 `INVALID_INPUT`；直接 `acquire` 的裸调用若传入相同 `callId`
   * （包括跨会话），同样按重入拒绝。
   */
  callId?: string
}

// ── 内部状态 ──────────────────────────────────────────────────────────────

type HeldLock = {
  kind: SessionLockKind
  callId: string
  /** 不可伪造的身份令牌：释放时校验，防止误释放后来持锁者。 */
  token: symbol
}

type LockWaiter = {
  sessionId: string
  kind: SessionLockKind
  callId: string
  token: symbol
  timeoutMs: number
  settled: boolean
  /** 取消排队超时定时器；转正 / 超时 / 吊销后必须清空。 */
  cancelTimer: (() => void) | undefined
  resolve: (release: SessionLockRelease) => void
  reject: (error: GinkoError) => void
}

type SessionLockState = {
  sessionId: string
  /** 同一会话同一时刻至多一把锁（身份锁与写锁互斥）。 */
  held: HeldLock | null
  /** FIFO 等待队列。 */
  waiters: LockWaiter[]
}

/** `withSessionLock` 作用域内的调用上下文（ALS 传播，跨 await 有效）。 */
type LockCallContext = {
  callId: string
  sessionId: string
  kind: SessionLockKind
}

/**
 * 会话身份锁 / 写锁管理器（纯内存、可单测）。
 *
 * 使用建议：
 * - 业务管线一律用 `withSessionLock(sessionId, 'write', async () => { ... })`，
 *   它保证异常路径也释放锁，并维护「单次调用最多一把会话锁」的调用上下文；
 * - 仅需手动控制生命周期时用 `acquire()`，务必 `try/finally` 释放；
 * - 删除会话时由 `SessionRegistry.deleteSession` 通过 `revokeSessionLeases` 端口调用
 *   `revokeSession()`。
 */
export class SessionLockManager {
  private readonly waitTimeoutMs: number
  private readonly onEvent: ((event: SessionLockEvent) => void) | null
  private readonly scheduler: SessionLockScheduler
  private readonly idGenerator: () => string
  /** 当前调用上下文：识别嵌套获取与加锁序违规。 */
  private readonly lockContext = new AsyncLocalStorage<LockCallContext>()
  /** sessionId -> 会话锁状态（空闲时删除，避免随会话创建 / 删除累积）。 */
  private readonly sessions = new Map<string, SessionLockState>()
  /** callId -> sessionId（排队或持有中；释放 / 超时 / 吊销时删除）。 */
  private readonly activeCallIds = new Map<string, string>()
  private ignoredReleases = 0

  constructor(options: SessionLockManagerOptions = {}) {
    const limits = limitsWithOverrides(options.limits ?? {})
    this.waitTimeoutMs = limits.SESSION_LOCK_WAIT_MS
    const listener = options.onEvent
    // 观测通道必须与状态机解耦：监听器抛错不得让排队者永久挂起或泄漏定时器
    // （生产监听器按契约本就不应抛错，这里只做兜底隔离）。
    this.onEvent =
      listener === undefined
        ? null
        : (event) => {
            try {
              listener(event)
            } catch {
              // 观测失败不影响锁语义，直接丢弃该事件
            }
          }
    this.scheduler = options.scheduler ?? defaultScheduler
    this.idGenerator = options.idGenerator ?? (() => newCallId())
  }

  /** 默认排队等待上限（毫秒），供上层日志 / 测试断言。 */
  get waitTimeout(): number {
    return this.waitTimeoutMs
  }

  /** 被静默忽略的非法释放次数（重复释放 / revoke 后释放 / token 失配）。 */
  get ignoredReleaseCount(): number {
    return this.ignoredReleases
  }

  /**
   * 申请会话锁：无持有者且无排队时立即获取；否则 FIFO 排队。
   *
   * @returns 幂等释放函数（重复调用静默忽略、绝不误释放别人的锁）。
   * @throws `GinkoError('SESSION_BUSY')` 排队超过 `timeoutMs`（默认 `SESSION_LOCK_WAIT_MS`）；
   *         `GinkoError('LEASE_LOST')` 排队期间会话被 `revokeSession()` 吊销；
   *         `GinkoError('INVALID_INPUT')` 同一次调用重复获取 / 参数非法。
   */
  async acquire(
    sessionId: string,
    kind: SessionLockKind,
    options: SessionLockAcquireOptions = {},
  ): Promise<SessionLockRelease> {
    this.assertNotInLockScope('acquire')
    const canonicalSessionId = this.normalizeSessionId(sessionId)
    this.assertKind(kind)
    const timeoutMs = this.resolveTimeoutMs(options)
    const callId = this.reserveCallId(options.callId)
    const { release } = await this.enqueueOrGrant(canonicalSessionId, kind, callId, timeoutMs)
    return release
  }

  /**
   * 在会话锁作用域内执行 `fn`：进入前按 FIFO 获取，结束后（含抛异常）必定释放。
   *
   * 作用域内调用 `acquire` / `withSessionLock`（任何会话）都会以 `INVALID_INPUT` 拒绝，
   * 保证单次调用最多持有一把会话锁、不会出现自己等自己的死锁。
   */
  async withSessionLock<T>(
    sessionId: string,
    kind: SessionLockKind,
    fn: () => Promise<T> | T,
    options: SessionLockAcquireOptions = {},
  ): Promise<T> {
    this.assertNotInLockScope('withSessionLock')
    const canonicalSessionId = this.normalizeSessionId(sessionId)
    this.assertKind(kind)
    const timeoutMs = this.resolveTimeoutMs(options)
    const callId = this.reserveCallId(options.callId)
    const { release, token } = await this.enqueueOrGrant(canonicalSessionId, kind, callId, timeoutMs)
    // BC-03：若在 promoteNextWaiter 与微任务恢复之间的同一同步回合内发生 revokeSession，
    // token 已不再存活，必须立即抛 LEASE_LOST 绝不进入 fn()，防止与新持锁者并发。
    const liveState = this.sessions.get(canonicalSessionId)
    if (liveState?.held?.token !== token) {
      throw new GinkoError('LEASE_LOST', `会话 ${canonicalSessionId} 的会话锁在进入执行前已被吊销`, {
        sessionId: canonicalSessionId,
        kind,
        reason: 'session_deleted',
      })
    }
    try {
      return await this.lockContext.run({ callId, sessionId: canonicalSessionId, kind }, fn)
    } finally {
      release()
    }
  }

  /**
   * 吊销某会话的全部会话锁（删除会话流程调用）：
   * 立即释放持有状态，并让全部排队者以 `GinkoError('LEASE_LOST')` 失败。
   * 幂等：未知会话 no-op。吊销后陈旧 release 函数静默忽略并计数。
   */
  revokeSession(sessionId: string): void {
    const canonicalSessionId = typeof sessionId === 'string' ? sessionId.trim() : sessionId
    const state = this.sessions.get(canonicalSessionId)
    if (state === undefined) return
    this.sessions.delete(canonicalSessionId)
    const held = state.held
    state.held = null
    if (held !== null) this.activeCallIds.delete(held.callId)

    const failedWaiters: LockWaiter[] = []
    for (const waiter of state.waiters) {
      if (waiter.settled) continue
      waiter.settled = true
      waiter.cancelTimer?.()
      waiter.cancelTimer = undefined
      this.activeCallIds.delete(waiter.callId)
      failedWaiters.push(waiter)
    }
    state.waiters.length = 0

    this.onEvent?.({
      type: 'session_lock.revoked',
      sessionId: canonicalSessionId,
      releasedKind: held?.kind ?? null,
      releasedCallId: held?.callId ?? null,
      failedWaiters: failedWaiters.length,
    })

    for (const waiter of failedWaiters) {
      waiter.reject(
        new GinkoError('LEASE_LOST', `会话 ${canonicalSessionId} 已删除，等待中的会话锁被取消`, {
          sessionId: canonicalSessionId,
          kind: waiter.kind,
          reason: 'session_deleted',
        }),
      )
    }
  }

  /** 会话锁统计（未知会话返回 `{ identityHeld: false, writeHeld: false, waiters: 0 }`）。 */
  stats(sessionId: string): SessionLockStats {
    const canonicalSessionId = typeof sessionId === 'string' ? sessionId.trim() : sessionId
    const state = this.sessions.get(canonicalSessionId)
    if (state === undefined) return { identityHeld: false, writeHeld: false, waiters: 0 }
    return {
      identityHeld: state.held?.kind === 'identity',
      writeHeld: state.held?.kind === 'write',
      waiters: state.waiters.length,
    }
  }

  /** 当前全部已持有的会话锁快照（诊断 / 壳层展示；不含排队者）。 */
  heldLocks(): HeldSessionLock[] {
    const held: HeldSessionLock[] = []
    for (const state of this.sessions.values()) {
      if (state.held === null) continue
      held.push({ sessionId: state.sessionId, kind: state.held.kind, callId: state.held.callId })
    }
    return held
  }

  /**
   * 固定加锁序自检：`next = 'tab-lease'` 时，若当前调用已持有会话锁则抛出
   * `INVALID_INPUT`（逆序取租约 = 死锁风险）。
   *
   * 上层在「取标签租约」前调用；`next = 'session-lock'` 永远合法（会话锁始终最后取）。
   * 注意：该 helper 只在 `withSessionLock` 作用域内有效——裸 `acquire` 没有调用上下文，
   * 上层必须自行保证 `标签租约 → 会话锁` 的顺序。
   */
  assertLockOrderAcquirable(next: LockOrderLayer): void {
    if (next === 'session-lock') return
    const context = this.lockContext.getStore()
    if (context === undefined) return
    throw new GinkoError(
      'INVALID_INPUT',
      `违反固定加锁序（${SESSION_LOCK_ORDER.join(' → ')}）：已持有会话锁（${context.sessionId}/${context.kind}）时不得再取标签租约`,
      { sessionId: context.sessionId, kind: context.kind, reason: 'lock_order_violation' },
    )
  }

  // ── 内部：获取 / 排队 ─────────────────────────────────────────────────────

  private enqueueOrGrant(
    sessionId: string,
    kind: SessionLockKind,
    callId: string,
    timeoutMs: number,
  ): Promise<{ release: SessionLockRelease; token: symbol }> {
    this.activeCallIds.set(callId, sessionId)
    const state = this.ensureState(sessionId)

    // 无持有者且无排队 → 立即获取（不同会话 / 空闲会话不受影响）。
    if (state.held === null && state.waiters.length === 0) {
      const token = Symbol()
      state.held = { kind, callId, token }
      const release = this.createRelease(sessionId, kind, callId, token)
      if (this.onEvent !== null) {
        this.onEvent({ type: 'session_lock.acquired', sessionId, kind, callId, queued: false })
      }
      return Promise.resolve({ release, token })
    }

    // 同一会话已有持有者或排队者 → 严格 FIFO 排队。
    return new Promise<{ release: SessionLockRelease; token: symbol }>((resolve, reject) => {
      const token = Symbol()
      const waiter: LockWaiter = {
        sessionId,
        kind,
        callId,
        token,
        timeoutMs,
        settled: false,
        cancelTimer: undefined,
        resolve: (release) => resolve({ release, token }),
        reject,
      }
      state.waiters.push(waiter)
      try {
        waiter.cancelTimer = this.scheduler.schedule(timeoutMs, () => {
          this.handleWaitTimeout(waiter)
        })
      } catch (error) {
        waiter.settled = true
        const index = state.waiters.indexOf(waiter)
        if (index >= 0) state.waiters.splice(index, 1)
        this.activeCallIds.delete(callId)
        this.deleteIfIdle(state)
        reject(error)
        return
      }
      if (this.onEvent !== null) {
        this.onEvent({
          type: 'session_lock.queued',
          sessionId,
          kind,
          callId,
          waiters: state.waiters.length,
          timeoutMs,
        })
      }
    })
  }

  // ── 内部：超时 / 释放 / 转正 ───────────────────────────────────────────────

  private handleWaitTimeout(waiter: LockWaiter): void {
    waiter.cancelTimer = undefined
    if (waiter.settled) return
    const state = this.sessions.get(waiter.sessionId)
    if (state === undefined) {
      // 会话已被 revoke：吊销流程已 settle 并清空，这里只需防御性标记。
      waiter.settled = true
      this.activeCallIds.delete(waiter.callId)
      return
    }
    const index = state.waiters.indexOf(waiter)
    if (index < 0) {
      waiter.settled = true
      this.activeCallIds.delete(waiter.callId)
      return
    }
    waiter.settled = true
    state.waiters.splice(index, 1)
    this.activeCallIds.delete(waiter.callId)
    this.onEvent?.({
      type: 'session_lock.wait_timeout',
      sessionId: waiter.sessionId,
      kind: waiter.kind,
      callId: waiter.callId,
      timeoutMs: waiter.timeoutMs,
      waiters: state.waiters.length,
    })
    waiter.reject(
      new GinkoError('SESSION_BUSY', `会话 ${waiter.sessionId} 的会话锁排队超过 ${waiter.timeoutMs}ms`, {
        sessionId: waiter.sessionId,
        kind: waiter.kind,
        timeoutMs: waiter.timeoutMs,
      }),
    )
    this.deleteIfIdle(state)
  }

  private createRelease(sessionId: string, kind: SessionLockKind, callId: string, token: symbol): SessionLockRelease {
    let released = false
    return () => {
      if (released) {
        this.noteIgnoredRelease('duplicate_release', sessionId, kind, callId)
        return
      }
      released = true
      this.releaseHeld(sessionId, kind, callId, token)
    }
  }

  private releaseHeld(sessionId: string, kind: SessionLockKind, callId: string, token: symbol): void {
    const state = this.sessions.get(sessionId)
    if (state === undefined || state.held === null) {
      // 已 revoke，或状态已随上一次 release 清理：静默忽略并计数。
      this.noteIgnoredRelease('not_held', sessionId, kind, callId)
      return
    }
    if (state.held.token !== token) {
      // token 失配：绝不误释放别人持有的锁。
      this.noteIgnoredRelease('token_mismatch', sessionId, kind, callId)
      return
    }
    const held = state.held
    state.held = null
    this.activeCallIds.delete(held.callId)
    if (this.onEvent !== null) {
      this.onEvent({
        type: 'session_lock.released',
        sessionId,
        kind: held.kind,
        callId: held.callId,
      })
    }
    this.promoteNextWaiter(state)
    this.deleteIfIdle(state)
  }

  private promoteNextWaiter(state: SessionLockState): void {
    for (;;) {
      const waiter = state.waiters.shift()
      if (waiter === undefined) return
      if (waiter.settled) continue
      waiter.settled = true
      waiter.cancelTimer?.()
      waiter.cancelTimer = undefined
      state.held = { kind: waiter.kind, callId: waiter.callId, token: waiter.token }
      const release = this.createRelease(state.sessionId, waiter.kind, waiter.callId, waiter.token)
      if (this.onEvent !== null) {
        this.onEvent({
          type: 'session_lock.acquired',
          sessionId: state.sessionId,
          kind: waiter.kind,
          callId: waiter.callId,
          queued: true,
        })
      }
      waiter.resolve(release)
      return
    }
  }

  // ── 内部：状态与校验 ──────────────────────────────────────────────────────

  private ensureState(sessionId: string): SessionLockState {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return existing
    const created: SessionLockState = { sessionId, held: null, waiters: [] }
    this.sessions.set(sessionId, created)
    return created
  }

  private deleteIfIdle(state: SessionLockState): void {
    if (state.held !== null || state.waiters.length > 0) return
    this.sessions.delete(state.sessionId)
  }

  private noteIgnoredRelease(
    reason: SessionLockReleaseIgnoreReason,
    sessionId: string,
    kind: SessionLockKind,
    callId: string,
  ): void {
    this.ignoredReleases += 1
    this.onEvent?.({ type: 'session_lock.release_ignored', sessionId, kind, callId, reason })
  }

  private assertNotInLockScope(api: 'acquire' | 'withSessionLock'): void {
    const context = this.lockContext.getStore()
    if (context === undefined) return
    throw new GinkoError(
      'INVALID_INPUT',
      `同一次调用最多持有一把会话锁：${api} 不得在已持会话锁的调用内再次获取（含同会话另一类锁）`,
      { sessionId: context.sessionId, kind: context.kind, reason: 'session_lock_reentrancy' },
    )
  }

  private normalizeSessionId(sessionId: string): string {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new GinkoError('INVALID_INPUT', 'sessionId 必须是非空字符串', {
        reason: 'invalid_session_id',
      })
    }
    return sessionId.trim()
  }

  private assertKind(kind: SessionLockKind): void {
    if (kind !== 'identity' && kind !== 'write') {
      throw new GinkoError('INVALID_INPUT', `未知的会话锁类型：${String(kind)}`, {
        reason: 'invalid_lock_kind',
      })
    }
  }

  private resolveTimeoutMs(options: SessionLockAcquireOptions): number {
    const requested = options.timeoutMs
    if (requested === undefined) return this.waitTimeoutMs
    if (!Number.isFinite(requested) || requested <= 0) {
      throw new GinkoError('INVALID_INPUT', `会话锁等待超时必须是正数毫秒：${String(requested)}`, {
        reason: 'invalid_timeout',
      })
    }
    return requested
  }

  private reserveCallId(requested: string | undefined): string {
    const raw = requested ?? this.idGenerator()
    const callId = typeof raw === 'string' ? raw.trim() : ''
    if (callId === '') {
      throw new GinkoError('INVALID_INPUT', 'callId 必须是非空字符串', {
        reason: 'invalid_call_id',
      })
    }
    if (this.activeCallIds.has(callId)) {
      throw new GinkoError('INVALID_INPUT', `同一调用（callId=${callId}）重复获取会话锁：单次调用最多持有一把会话锁`, {
        callId,
        reason: 'session_lock_reentrancy',
      })
    }
    return callId
  }
}
