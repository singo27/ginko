/**
 * 标签租约状态机契约测试（M1a 步骤 2 / M1b 收回语义的前置）。
 */
import { describe, expect, it } from 'vitest'
import { GinkoError } from '../src/errors'
import { ManualClock } from '../src/time'
import { TabLeaseManager } from '../src/tab/lease-manager'

function setup(limits: { LEASE_TTL_MS?: number } = {}) {
  const clock = new ManualClock(10_000)
  const events: string[] = []
  let seq = 0
  const manager = new TabLeaseManager({
    clock,
    limits: {
      LEASE_TTL_MS: limits.LEASE_TTL_MS ?? 30_000,
      LEASE_HEARTBEAT_MS: 10_000,
    },
    idGenerator: () => `call_${String((seq += 1)).padStart(26, '0')}`,
    onEvent: (event) => events.push(event.type),
  })
  return { clock, manager, events }
}

const TAB = 'tab_00000000000000000000000000'

describe('TabLeaseManager：围栏代次与续租', () => {
  it('同一标签同时只允许一个持有者（TAB_BUSY）', () => {
    const { manager } = setup()
    const lease = manager.acquire(TAB, 'harness:one')
    expect(lease.generation).toBe(1)
    expect(() => manager.acquire(TAB, 'harness:two')).toThrow(GinkoError)
    try {
      manager.acquire(TAB, 'harness:two')
    } catch (error) {
      expect((error as GinkoError).code).toBe('TAB_BUSY')
    }
    expect(manager.isHeld(TAB, 'harness:one')).toBe(true)
    expect(manager.current(TAB)?.callId).toBe(lease.callId)
  })

  it('release 后新调用可再取，代次继续递增', () => {
    const { manager } = setup()
    const first = manager.acquire(TAB, 'a')
    manager.release(TAB, 'a', first.callId, first.generation)
    const second = manager.acquire(TAB, 'b')
    expect(second.generation).toBe(first.generation + 1)
    expect(manager.current(TAB)?.holder).toBe('b')
  })

  it('revoke 递增代次，旧代次调用立即 LEASE_LOST', () => {
    const { manager } = setup()
    const lease = manager.acquire(TAB, 'a')
    const newGeneration = manager.revoke(TAB)
    expect(newGeneration).toBe(lease.generation + 1)
    expect(() => manager.verify(TAB, 'a', lease.callId, lease.generation)).toThrow(GinkoError)
    try {
      manager.verify(TAB, 'a', lease.callId, lease.generation)
    } catch (error) {
      expect((error as GinkoError).code).toBe('LEASE_LOST')
    }
    // 空闲标签 revoke 也递增代次（防止旧调用复活）
    const before = manager.generationOf(TAB)
    manager.revoke(TAB)
    expect(manager.generationOf(TAB)).toBe(before + 1)
  })

  it('续租延长 TTL，心跳失败（已收回）必须报错', () => {
    const { clock, manager } = setup({ LEASE_TTL_MS: 30_000 })
    const lease = manager.acquire(TAB, 'a')
    clock.advance(20_000)
    const renewed = manager.renew(TAB, 'a', lease.callId, lease.generation)
    expect(renewed.expiresAt).toBe(clock.now() + 30_000)
    clock.advance(29_000)
    expect(manager.current(TAB)).not.toBeNull()
    // 被 revoke 后心跳续租失败
    manager.revoke(TAB)
    expect(() => manager.renew(TAB, 'a', lease.callId, lease.generation)).toThrow(GinkoError)
  })

  it('TTL 到期只让本次调用失效，不动借出状态（由调用方保留 lend）', () => {
    const { clock, manager, events } = setup({ LEASE_TTL_MS: 1_000 })
    const lease = manager.acquire(TAB, 'a')
    clock.advance(1_001)
    expect(manager.current(TAB)).toBeNull()
    expect(manager.isHeld(TAB)).toBe(false)
    const expired = manager.sweepExpired()
    expect(expired).toHaveLength(0) // current() 已先清扫
    expect(events).toContain('lease.expired')
    expect(() => manager.verify(TAB, 'a', lease.callId, lease.generation)).toThrow(GinkoError)
    expect(manager.generationOf(TAB)).toBe(lease.generation + 1)
  })

  it('sweepExpired 批量清扫并返回过期租约', () => {
    const { clock, manager } = setup({ LEASE_TTL_MS: 1_000 })
    const other = 'tab_11111111111111111111111111'
    manager.acquire(TAB, 'a')
    manager.acquire(other, 'b')
    clock.advance(2_000)
    const expired = manager.sweepExpired()
    expect(expired.map((lease) => lease.tabId).sort()).toEqual([TAB, other].sort())
    expect(manager.activeLeases()).toHaveLength(0)
  })
})
