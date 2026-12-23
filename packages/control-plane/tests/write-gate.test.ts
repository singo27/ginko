/**
 * 写端点闸门纯逻辑单测（control-plane §6 / 0028）：
 * 请求规范化、端点规则匹配、精确 requestId 票据。
 */
import { GinkoError } from '@ginko/browser-core'
import { describe, expect, it } from 'vitest'
import {
  assertWriteWatchSatisfied,
  createGateTicket,
  EntityWriteLockRegistry,
  isReadMethod,
  matchGateOriginPattern,
  matchWriteGateRule,
  normalizeRequest,
  WATCH_REQUIRED_REASON,
  WRITE_LOCK_HELD_REASON,
  type WriteGateRule,
} from '../src/write-gate'

const RULE: WriteGateRule = {
  capability: 'endpoint:fixture.write',
  endpointId: 'fixture.write',
  methods: ['POST', 'PUT'],
  originPatterns: ['http://127.0.0.1:*'],
}

describe('写端点闸门：请求规范化与规则匹配', () => {
  it('只读方法不拦截', () => {
    expect(isReadMethod('GET')).toBe(true)
    expect(isReadMethod('head')).toBe(true)
    expect(isReadMethod('OPTIONS')).toBe(true)
    expect(isReadMethod('options')).toBe(true)
    expect(isReadMethod('POST')).toBe(false)
  })

  it('规范化 origin / path / query，bodyHash 随 body 与 query 变化', () => {
    const base = normalizeRequest({
      requestId: 'r1',
      method: 'post',
      url: 'http://127.0.0.1:5173/api/bid/submit/?a=1&b=2',
      resourceType: 'fetch',
      postData: 'amount=100',
    })
    expect(base?.method).toBe('POST')
    expect(base?.origin).toBe('http://127.0.0.1:5173')
    expect(base?.path).toBe('/api/bid/submit')
    const differentBody = normalizeRequest({
      requestId: 'r1',
      method: 'POST',
      url: 'http://127.0.0.1:5173/api/bid/submit/?a=1&b=2',
      resourceType: 'fetch',
      postData: 'amount=101',
    })
    expect(differentBody?.bodyHash).not.toBe(base?.bodyHash)
    const noBody = normalizeRequest({
      requestId: 'r2',
      method: 'POST',
      url: 'http://127.0.0.1:5173/api/bid/submit/?a=1&b=2',
      resourceType: 'fetch',
    })
    expect(noBody?.bodyHash).not.toBe(base?.bodyHash)
    // query 键序不影响指纹
    const reordered = normalizeRequest({
      requestId: 'r3',
      method: 'post',
      url: 'http://127.0.0.1:5173/api/bid/submit/?b=2&a=1',
      resourceType: 'fetch',
      postData: 'amount=100',
    })
    expect(reordered?.bodyHash).toBe(base?.bodyHash)

    // control-plane.md §6：不同 key 排序归一化，同 key 保持原始出现顺序（不按 value 重排）
    const dupOrder1 = normalizeRequest({
      requestId: 'r4',
      method: 'POST',
      url: 'http://127.0.0.1:5173/api/bid/submit?z=1&tag=second&m=2&tag=first',
      resourceType: 'fetch',
      postData: 'amount=100',
    })
    const dupOrder1ReorderedKeys = normalizeRequest({
      requestId: 'r5',
      method: 'POST',
      url: 'http://127.0.0.1:5173/api/bid/submit?m=2&tag=second&z=1&tag=first',
      resourceType: 'fetch',
      postData: 'amount=100',
    })
    const dupOrder2 = normalizeRequest({
      requestId: 'r6',
      method: 'POST',
      url: 'http://127.0.0.1:5173/api/bid/submit?z=1&tag=first&m=2&tag=second',
      resourceType: 'fetch',
      postData: 'amount=100',
    })
    expect(dupOrder1?.bodyHash).toBe(dupOrder1ReorderedKeys?.bodyHash)
    expect(dupOrder1?.bodyHash).not.toBe(dupOrder2?.bodyHash)
  })

  it('非法 / 非 http URL 返回 null', () => {
    expect(normalizeRequest({ requestId: 'r', method: 'POST', url: 'not-a-url', resourceType: 'fetch' })).toBeNull()
    expect(
      normalizeRequest({
        requestId: 'r',
        method: 'POST',
        url: 'file:///etc/passwd',
        resourceType: 'fetch',
      }),
    ).toBeNull()
  })

  it('规则匹配：method + 端口通配 origin；GET 与未命中返回 null', () => {
    const request = normalizeRequest({
      requestId: 'r1',
      method: 'POST',
      url: 'http://127.0.0.1:9999/write-endpoint',
      resourceType: 'fetch',
      postData: 'amount=1',
    })
    expect(request).not.toBeNull()
    expect(matchWriteGateRule([RULE], request!)).toEqual(RULE)
    expect(matchGateOriginPattern('http://127.0.0.1:*', 'http://127.0.0.1:5173')).toBe(true)
    expect(matchGateOriginPattern('http://127.0.0.1:*', 'http://127.0.0.2:5173')).toBe(false)
    const readRequest = normalizeRequest({
      requestId: 'r2',
      method: 'GET',
      url: 'http://127.0.0.1:9999/write-endpoint',
      resourceType: 'fetch',
    })
    expect(matchWriteGateRule([RULE], readRequest!)).toBeNull()
    const otherOrigin = normalizeRequest({
      requestId: 'r3',
      method: 'POST',
      url: 'https://example.com/write-endpoint',
      resourceType: 'fetch',
    })
    expect(matchWriteGateRule([RULE], otherOrigin!)).toBeNull()
  })

  it('票据绑定精确 requestId 与请求指纹', () => {
    const normalized = normalizeRequest({
      requestId: 'r1',
      method: 'POST',
      url: 'http://127.0.0.1:8080/api/write',
      resourceType: 'fetch',
      postData: 'a=1',
    })!
    const ticket = createGateTicket({
      confirmationId: 'conf_1',
      requestId: 'r1',
      rule: RULE,
      normalized,
      now: 1_000,
      ttlMs: 60_000,
    })
    expect(ticket.requestId).toBe('r1')
    expect(ticket.confirmationId).toBe('conf_1')
    expect(ticket.endpointId).toBe('fixture.write')
    expect(ticket.bodyHash).toBe(normalized.bodyHash)
    expect(ticket.expiresAt).toBe(61_000)
    expect(ticket.ticketId.startsWith('ticket_')).toBe(true)
  })

  it('S12 assertWriteWatchSatisfied 未观看时抛 PRESENCE_REQUIRED(WATCH_REQUIRED)', () => {
    expect(() => assertWriteWatchSatisfied(true, { sessionId: 'ses_1', tabId: 'tab_1' })).not.toThrow()
    let caught: unknown
    try {
      assertWriteWatchSatisfied(false, { sessionId: 'ses_1', tabId: 'tab_1', entityRef: 'shop:alpha-1' })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(GinkoError)
    const ge = caught as GinkoError
    expect(ge.code).toBe('PRESENCE_REQUIRED')
    expect(ge.details).toMatchObject({
      reason: WATCH_REQUIRED_REASON,
      watchRequired: true,
      sessionId: 'ses_1',
      tabId: 'tab_1',
      entityRef: 'shop:alpha-1',
    })
  })

  it('S12 EntityWriteLockRegistry 互斥锁定同会话与跨会话绑定实体，释放与 TTL 过期后恢复', () => {
    const locks = new EntityWriteLockRegistry()
    const first = locks.acquireOrThrow(
      {
        entityRef: 'shop:alpha-1',
        sessionId: 'ses_primary',
        additionalSessionIds: ['ses_sub'],
      },
      { capability: 'alpha_adjust_bid', holderId: 'harness:a', now: 1_000, ttlMs: 5_000 },
    )
    expect(locks.activeLockCount(1_000)).toBe(1)

    // 另一关联会话或同实体并发写立即抛 SESSION_BUSY(WRITE_LOCK_HELD)
    let conflictErr: unknown
    try {
      locks.acquireOrThrow(
        { sessionId: 'ses_sub' },
        { capability: 'alpha_pause_plan', holderId: 'harness:b', now: 2_000 },
      )
    } catch (err) {
      conflictErr = err
    }
    expect(conflictErr).toBeInstanceOf(GinkoError)
    expect((conflictErr as GinkoError).code).toBe('SESSION_BUSY')
    expect((conflictErr as GinkoError).details?.['reason']).toBe(WRITE_LOCK_HELD_REASON)

    // 无关会话互不阻塞
    const unrelated = locks.acquireOrThrow({ sessionId: 'ses_other' }, { now: 2_000, ttlMs: 5_000 })
    expect(locks.activeLockCount(2_000)).toBe(2)
    unrelated.release()

    // 幂等释放后 ses_sub 可正常获取；TTL 超时也可自动回收
    first.release()
    first.release()
    const second = locks.acquireOrThrow({ entityRef: 'shop:alpha-1' }, { now: 3_000, ttlMs: 1_000 })
    expect(locks.isLocked({ entityRef: 'shop:alpha-1' }, 3_500)).toBe(true)
    expect(locks.isLocked({ entityRef: 'shop:alpha-1' }, 4_500)).toBe(false)
    second.release()
  })
})
