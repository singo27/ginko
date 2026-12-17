/**
 * 会话身份锁 / 写锁管理器契约测试（M1a）。
 *
 * 确定性约定：
 * - 排队定时器通过注入的 `ManualScheduler` 手动触发，绝不真等 `SESSION_LOCK_WAIT_MS`；
 * - 异步推进只依赖 Promise 微任务（`drain()`），不依赖真实时间 / 真实定时器。
 */
import { describe, expect, it } from 'vitest'
import { GinkoError, type ErrorCode } from '../src/errors'
import {
  SESSION_LOCK_ORDER,
  SessionLockManager,
  type SessionLockEvent,
  type SessionLockScheduler,
  type SessionLockStats,
} from '../src/session/locks'

const S1 = 'ses_00000000000000000000000001'
const S2 = 'ses_00000000000000000000000002'

const EMPTY_STATS: SessionLockStats = { identityHeld: false, writeHeld: false, waiters: 0 }

/** 确定性调度器：只登记回调，由测试显式触发 / 观测取消。 */
class ManualScheduler implements SessionLockScheduler {
  readonly delays: number[] = []
  private readonly pending = new Map<number, () => void>()
  private nextId = 1

  schedule(delayMs: number, callback: () => void): () => void {
    const id = this.nextId
    this.nextId += 1
    this.pending.set(id, callback)
    this.delays.push(delayMs)
    return () => {
      this.pending.delete(id)
    }
  }

  get pendingCount(): number {
    return this.pending.size
  }

  /** 触发最早登记的那个定时器（FIFO）。 */
  fireNext(): void {
    const firstId = this.pending.keys().next().value
    if (firstId === undefined) throw new Error('ManualScheduler: 没有待触发的定时器')
    const callback = this.pending.get(firstId)
    if (callback === undefined) throw new Error('ManualScheduler: 定时器回调丢失')
    this.pending.delete(firstId)
    callback()
  }
}

type Harness = {
  manager: SessionLockManager
  scheduler: ManualScheduler
  events: SessionLockEvent[]
}

/** 每个用例独立的管理器；callId 从 1 开始按创建顺序递增（便于断言 FIFO）。 */
function setup(limits: { waitMs?: number } = {}): Harness {
  const scheduler = new ManualScheduler()
  const events: SessionLockEvent[] = []
  let callSequence = 0
  const manager = new SessionLockManager({
    limits: { SESSION_LOCK_WAIT_MS: limits.waitMs ?? 15_000 },
    scheduler,
    idGenerator: () => {
      callSequence += 1
      return callIdOf(callSequence)
    },
    onEvent: (event) => {
      events.push(event)
    },
  })
  return { manager, scheduler, events }
}

function callIdOf(sequence: number): string {
  return `call_${String(sequence).padStart(26, '0')}`
}

type ProbeState<T> = { status: 'pending' } | { status: 'fulfilled'; value: T } | { status: 'rejected'; error: unknown }

/** 立即挂接 then 的探针：可在不 await 的情况下断言 fulfilled / rejected / pending。 */
class Probe<T> {
  state: ProbeState<T> = { status: 'pending' }

  constructor(promise: Promise<T>) {
    promise.then(
      (value) => {
        this.state = { status: 'fulfilled', value }
      },
      (error: unknown) => {
        this.state = { status: 'rejected', error }
      },
    )
  }
}

/** 把 promise 收敛成结果对象（用于作用域内 await 且不吞错）。 */
type Settled<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; error: unknown }

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (error: unknown) => ({ status: 'rejected' as const, error }),
  )
}

/** 推进 Promise 微任务队列（无真实定时器参与，收敛即稳定）。 */
async function drain(): Promise<void> {
  for (let turn = 0; turn < 64; turn += 1) await Promise.resolve()
}

function requireFulfilled<T>(probe: Probe<T>): T {
  if (probe.state.status !== 'fulfilled') throw new Error(`期望 fulfilled，实际 ${probe.state.status}`)
  return probe.state.value
}

function requireRejected<T>(probe: Probe<T>): unknown {
  if (probe.state.status !== 'rejected') throw new Error(`期望 rejected，实际 ${probe.state.status}`)
  return probe.state.error
}

function expectGinkoError(error: unknown, code: ErrorCode): void {
  expect(error).toBeInstanceOf(GinkoError)
  expect((error as GinkoError).code).toBe(code)
}

describe('SessionLockManager：同会话互斥与不同会话并行', () => {
  it('同会话身份锁与写锁互斥：写锁排队等待身份锁释放', async () => {
    const { manager, scheduler } = setup()
    const releaseIdentity = await manager.acquire(S1, 'identity')
    expect(manager.stats(S1)).toEqual({ identityHeld: true, writeHeld: false, waiters: 0 })
    // 直接获取不应产生排队定时器
    expect(scheduler.pendingCount).toBe(0)

    const writeProbe = new Probe(manager.acquire(S1, 'write'))
    await drain()
    expect(writeProbe.state.status).toBe('pending')
    expect(manager.stats(S1)).toEqual({ identityHeld: true, writeHeld: false, waiters: 1 })
    expect(scheduler.pendingCount).toBe(1)

    releaseIdentity()
    await drain()
    expect(writeProbe.state.status).toBe('fulfilled')
    expect(manager.stats(S1)).toEqual({ identityHeld: false, writeHeld: true, waiters: 0 })
    // 转正后定时器必须被取消（不泄漏）
    expect(scheduler.pendingCount).toBe(0)

    requireFulfilled(writeProbe)()
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
  })

  it('不同会话互不阻塞：各自立即获取、互不影响统计', async () => {
    const { manager, scheduler } = setup()
    const releaseS1 = await manager.acquire(S1, 'identity')
    const releaseS2 = await manager.acquire(S2, 'write')

    expect(manager.stats(S1)).toEqual({ identityHeld: true, writeHeld: false, waiters: 0 })
    expect(manager.stats(S2)).toEqual({ identityHeld: false, writeHeld: true, waiters: 0 })
    expect(scheduler.pendingCount).toBe(0)

    releaseS1()
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
    expect(manager.stats(S2)).toEqual({ identityHeld: false, writeHeld: true, waiters: 0 })
    releaseS2()
    expect(manager.heldLocks()).toEqual([])
  })

  it('FIFO：同会话排队请求按申请顺序依次转正', async () => {
    const { manager, scheduler, events } = setup()
    const releaseFirst = await manager.acquire(S1, 'write')
    const second = new Probe(manager.acquire(S1, 'identity'))
    const third = new Probe(manager.acquire(S1, 'write'))
    await drain()
    expect(manager.stats(S1)).toEqual({ identityHeld: false, writeHeld: true, waiters: 2 })
    expect(scheduler.pendingCount).toBe(2)

    releaseFirst()
    await drain()
    expect(second.state.status).toBe('fulfilled')
    expect(third.state.status).toBe('pending')
    expect(manager.stats(S1)).toEqual({ identityHeld: true, writeHeld: false, waiters: 1 })
    expect(scheduler.pendingCount).toBe(1)

    requireFulfilled(second)()
    await drain()
    const thirdRelease = requireFulfilled(third)
    expect(manager.stats(S1)).toEqual({ identityHeld: false, writeHeld: true, waiters: 0 })
    thirdRelease()
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)

    // 转正事件按排队顺序（callId 2 → 3）触发
    const promotedCallIds = events
      .filter(
        (event): event is Extract<SessionLockEvent, { type: 'session_lock.acquired' }> =>
          event.type === 'session_lock.acquired' && event.queued,
      )
      .map((event) => event.callId)
    expect(promotedCallIds).toEqual([callIdOf(2), callIdOf(3)])
  })
})

describe('SessionLockManager：排队超时与定时器清理', () => {
  it('默认等待 15s 超时 → SESSION_BUSY，排队项与定时器彻底清理', async () => {
    const { manager, scheduler } = setup()
    expect(manager.waitTimeout).toBe(15_000)
    const releaseHeld = await manager.acquire(S1, 'identity')
    const waiting = new Probe(manager.acquire(S1, 'write'))
    await drain()
    expect(scheduler.delays).toEqual([15_000])
    expect(scheduler.pendingCount).toBe(1)

    scheduler.fireNext()
    await drain()
    expectGinkoError(requireRejected(waiting), 'SESSION_BUSY')
    expect(manager.stats(S1)).toEqual({ identityHeld: true, writeHeld: false, waiters: 0 })
    expect(scheduler.pendingCount).toBe(0)

    // 队列已清空：释放持有者后新请求立即获取，不会被残留排队项卡住
    releaseHeld()
    const releaseNext = await manager.acquire(S1, 'write')
    expect(manager.stats(S1).writeHeld).toBe(true)
    releaseNext()
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
  })

  it('timeoutMs 覆盖默认值，且不影响后续请求的默认等待时长', async () => {
    const { manager, scheduler } = setup({ waitMs: 9_000 })
    const releaseHeld = await manager.acquire(S1, 'identity')
    const custom = new Probe(manager.acquire(S1, 'write', { timeoutMs: 250 }))
    await drain()
    expect(scheduler.delays).toEqual([250])

    scheduler.fireNext()
    await drain()
    expectGinkoError(requireRejected(custom), 'SESSION_BUSY')
    releaseHeld()

    const releaseAgain = await manager.acquire(S1, 'identity')
    const defaulted = new Probe(manager.acquire(S1, 'write'))
    await drain()
    expect(scheduler.delays).toEqual([250, 9_000])
    releaseAgain()
    await drain()
    requireFulfilled(defaulted)()
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
    expect(scheduler.pendingCount).toBe(0)
  })

  it('中间排队项超时被移除，不破坏其余请求的 FIFO 顺位', async () => {
    const { manager, scheduler } = setup()
    const releaseHeld = await manager.acquire(S1, 'identity')
    const second = new Probe(manager.acquire(S1, 'write'))
    await drain()
    const third = new Probe(manager.acquire(S1, 'write'))
    await drain()
    expect(scheduler.pendingCount).toBe(2)

    scheduler.fireNext() // 触发 second 的超时（先登记）
    await drain()
    expectGinkoError(requireRejected(second), 'SESSION_BUSY')
    expect(manager.stats(S1)).toEqual({ identityHeld: true, writeHeld: false, waiters: 1 })
    expect(scheduler.pendingCount).toBe(1)

    releaseHeld()
    await drain()
    const thirdRelease = requireFulfilled(third)
    expect(scheduler.pendingCount).toBe(0)
    thirdRelease()
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
  })
})

describe('SessionLockManager：单次调用一把锁与固定加锁序', () => {
  it('同一次调用内嵌套获取会话锁（同会话 / 跨会话 / 裸 acquire）→ INVALID_INPUT', async () => {
    const { manager } = setup()
    const outer = new Probe(
      manager.withSessionLock(S1, 'identity', async () => {
        // 跨 await 后调用上下文必须仍然有效
        await settle(Promise.resolve())
        const nestedSameSession = await settle(manager.withSessionLock(S1, 'write', async () => 'inner'))
        expect(nestedSameSession.status).toBe('rejected')
        if (nestedSameSession.status === 'rejected') {
          expectGinkoError(nestedSameSession.error, 'INVALID_INPUT')
        }

        const nestedOtherSession = await settle(manager.withSessionLock(S2, 'identity', async () => 'inner'))
        expect(nestedOtherSession.status).toBe('rejected')
        if (nestedOtherSession.status === 'rejected') {
          expectGinkoError(nestedOtherSession.error, 'INVALID_INPUT')
        }

        const rawAcquire = await settle(manager.acquire(S1, 'write'))
        expect(rawAcquire.status).toBe('rejected')
        if (rawAcquire.status === 'rejected') {
          expectGinkoError(rawAcquire.error, 'INVALID_INPUT')
        }

        return 'outer-done'
      }),
    )
    await drain()
    expect(requireFulfilled(outer)).toBe('outer-done')
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
    expect(manager.stats(S2)).toEqual(EMPTY_STATS)
  })

  it('同一 callId 重复获取 / 跨会话获取 → INVALID_INPUT，释放后可复用', async () => {
    const { manager } = setup()
    const release = await manager.acquire(S1, 'identity', { callId: 'call_reuse' })

    const duplicateSameSession = new Probe(manager.acquire(S1, 'write', { callId: 'call_reuse' }))
    await drain()
    expectGinkoError(requireRejected(duplicateSameSession), 'INVALID_INPUT')

    const duplicateOtherSession = new Probe(manager.acquire(S2, 'identity', { callId: 'call_reuse' }))
    await drain()
    expectGinkoError(requireRejected(duplicateOtherSession), 'INVALID_INPUT')
    expect(manager.stats(S2)).toEqual(EMPTY_STATS)

    release()
    const reused = await manager.acquire(S1, 'write', { callId: 'call_reuse' })
    reused()
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
  })

  it('固定加锁序：标签租约 → 会话锁；持会话锁时禁止逆序取租约', async () => {
    const { manager } = setup()
    expect(SESSION_LOCK_ORDER).toEqual(['tab-lease', 'session-lock'])
    // 未持会话锁时可以正常取标签租约
    expect(() => manager.assertLockOrderAcquirable('tab-lease')).not.toThrow()

    await manager.withSessionLock(S1, 'write', async () => {
      expect(() => manager.assertLockOrderAcquirable('tab-lease')).toThrow(GinkoError)
      let code: ErrorCode | undefined
      try {
        manager.assertLockOrderAcquirable('tab-lease')
      } catch (error) {
        code = (error as GinkoError).code
      }
      expect(code).toBe('INVALID_INPUT')
      // 会话锁永远是最后取，声明会话锁层次不报错
      expect(() => manager.assertLockOrderAcquirable('session-lock')).not.toThrow()
    })
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
  })
})

describe('SessionLockManager：吊销与释放幂等', () => {
  it('revokeSession：清空持有、等待者 LEASE_LOST、定时器全部清理', async () => {
    const { manager, scheduler, events } = setup()
    const releaseHeld = await manager.acquire(S1, 'identity')
    const first = new Probe(manager.acquire(S1, 'write'))
    await drain()
    const second = new Probe(manager.acquire(S1, 'write'))
    await drain()
    expect(manager.stats(S1)).toEqual({ identityHeld: true, writeHeld: false, waiters: 2 })
    expect(scheduler.pendingCount).toBe(2)

    manager.revokeSession(S1)
    await drain()

    for (const probe of [first, second]) {
      const error = requireRejected(probe)
      expectGinkoError(error, 'LEASE_LOST')
      expect((error as Error).message).toContain('已删除')
    }
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
    expect(manager.heldLocks()).toEqual([])
    expect(scheduler.pendingCount).toBe(0)
    const revoked = events.find((event) => event.type === 'session_lock.revoked')
    expect(revoked).toMatchObject({ sessionId: S1, releasedKind: 'identity', failedWaiters: 2 })

    // revoke 后的陈旧 release：静默忽略并计数，不抛错
    expect(() => releaseHeld()).not.toThrow()
    expect(manager.ignoredReleaseCount).toBe(1)

    // 同一 session 状态已彻底清理，可重新获取
    const releaseAgain = await manager.acquire(S1, 'identity')
    expect(manager.stats(S1).identityHeld).toBe(true)
    releaseAgain()
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
  })

  it('释放函数幂等：重复调用静默，且不误释放后来持锁者', async () => {
    const { manager } = setup()
    const releaseFirst = await manager.acquire(S1, 'write')
    const second = new Probe(manager.acquire(S1, 'identity'))
    await drain()

    releaseFirst()
    await drain()
    expect(manager.stats(S1)).toEqual({ identityHeld: true, writeHeld: false, waiters: 0 })

    // 重复释放：不抛错、不误释放 second 的锁
    expect(() => releaseFirst()).not.toThrow()
    expect(manager.ignoredReleaseCount).toBe(1)
    expect(manager.stats(S1).identityHeld).toBe(true)

    requireFulfilled(second)()
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
  })

  it('stats / heldLocks / withSessionLock：统计正确、异常路径也释放、未知会话无副作用', async () => {
    const { manager } = setup()
    expect(manager.stats(S2)).toEqual(EMPTY_STATS)
    expect(() => manager.revokeSession(S2)).not.toThrow()

    const releaseS1 = await manager.acquire(S1, 'identity')
    const releaseS2 = await manager.acquire(S2, 'write')
    expect(
      manager
        .heldLocks()
        .map((lock) => `${lock.sessionId}:${lock.kind}`)
        .sort(),
    ).toEqual([`${S1}:identity`, `${S2}:write`].sort())
    releaseS1()
    releaseS2()
    expect(manager.heldLocks()).toEqual([])

    const value = await manager.withSessionLock(S1, 'identity', async () => {
      expect(manager.stats(S1).identityHeld).toBe(true)
      return 42
    })
    expect(value).toBe(42)
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)

    await expect(
      manager.withSessionLock(S1, 'write', async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
  })

  it('非法参数：空 sessionId / 非正超时 → INVALID_INPUT 且不留下状态', async () => {
    const { manager } = setup()
    const emptySessionId = new Probe(manager.acquire('', 'identity'))
    await drain()
    expectGinkoError(requireRejected(emptySessionId), 'INVALID_INPUT')

    const invalidTimeout = new Probe(manager.acquire(S1, 'identity', { timeoutMs: 0 }))
    await drain()
    expectGinkoError(requireRejected(invalidTimeout), 'INVALID_INPUT')

    const negativeTimeout = new Probe(manager.acquire(S1, 'identity', { timeoutMs: -1 }))
    await drain()
    expectGinkoError(requireRejected(negativeTimeout), 'INVALID_INPUT')
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
  })

  it('观测监听器抛异常不影响锁状态机与等待者转正', async () => {
    const scheduler = new ManualScheduler()
    const manager = new SessionLockManager({
      scheduler,
      onEvent: () => {
        throw new Error('listener boom')
      },
    })
    const releaseFirst = await manager.acquire(S1, 'identity')
    const waiting = new Probe(manager.acquire(S1, 'write'))
    await drain()

    releaseFirst()
    await drain()
    expect(manager.stats(S1)).toEqual({ identityHeld: false, writeHeld: true, waiters: 0 })
    requireFulfilled(waiting)()
    expect(manager.stats(S1)).toEqual(EMPTY_STATS)
    expect(scheduler.pendingCount).toBe(0)
  })
})
