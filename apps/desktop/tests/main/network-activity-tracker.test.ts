/**
 * 零 CDP 分区网络活动追踪器单测（决策 `0060` / 规格 `0018` §2.3）。
 */
import { describe, expect, it, vi } from 'vitest'
import { ManualClock, NETWORK_IDLE_QUIET_MS, NETWORK_IDLE_STALE_REQUEST_MS } from '@ginko/browser-core'
import {
  matchesWaitUrl,
  NetworkActivityTracker,
  type WebRequestEndDetails,
  type WebRequestResponseDetails,
  type WebRequestSessionLike,
  type WebRequestStartDetails,
} from '../../src/main/session-runtime/network-activity-tracker'

function createFakeSession() {
  let onSendHeadersCb: ((details: WebRequestStartDetails) => void) | null = null
  let onResponseStartedCb: ((details: WebRequestResponseDetails) => void) | null = null
  let onCompletedCb: ((details: WebRequestEndDetails) => void) | null = null
  let onErrorCb: ((details: WebRequestEndDetails) => void) | null = null
  const onBeforeRequest = vi.fn()
  const onSendHeaders = vi.fn((cb: ((details: WebRequestStartDetails) => void) | null) => {
    onSendHeadersCb = cb
  })
  const onResponseStarted = vi.fn((cb: ((details: WebRequestResponseDetails) => void) | null) => {
    onResponseStartedCb = cb
  })
  const onCompleted = vi.fn((cb: ((details: WebRequestEndDetails) => void) | null) => {
    onCompletedCb = cb
  })
  const onErrorOccurred = vi.fn((cb: ((details: WebRequestEndDetails) => void) | null) => {
    onErrorCb = cb
  })
  const session: WebRequestSessionLike & { webRequest: { onBeforeRequest: typeof onBeforeRequest } } = {
    webRequest: {
      onBeforeRequest,
      onSendHeaders,
      onResponseStarted,
      onCompleted,
      onErrorOccurred,
    },
  }
  return {
    session,
    onBeforeRequest,
    onSendHeaders,
    onResponseStarted,
    onCompleted,
    onErrorOccurred,
    emitStart: (d: WebRequestStartDetails) => onSendHeadersCb?.(d),
    emitResponseStarted: (d: WebRequestResponseDetails) => onResponseStartedCb?.(d),
    emitComplete: (d: WebRequestEndDetails) => onCompletedCb?.(d),
    emitError: (d: WebRequestEndDetails) => onErrorCb?.(d),
  }
}

describe('NetworkActivityTracker（0060 / 0018 §2.3）', () => {
  it('幂等挂载且绝不触碰 onBeforeRequest（保护 partition.ts S3 导航白名单）', () => {
    const clock = new ManualClock(10_000)
    const tracker = new NetworkActivityTracker({ clock })
    const fake = createFakeSession()

    expect(tracker.attachSession(fake.session)).toBe(true)
    expect(tracker.attachSession(fake.session)).toBe(true)
    expect(fake.onSendHeaders).toHaveBeenCalledTimes(1)
    expect(fake.onCompleted).toHaveBeenCalledTimes(1)
    expect(fake.onErrorOccurred).toHaveBeenCalledTimes(1)
    expect(fake.onBeforeRequest).not.toHaveBeenCalled()
    expect(tracker.attachSession(null)).toBe(false)
    expect(tracker.attachSession({})).toBe(false)
  })

  it('在途 XHR 阻塞 networkidle，结束后需连续静默满 NETWORK_IDLE_QUIET_MS(500ms) 才放行', () => {
    const clock = new ManualClock(1_000)
    const tracker = new NetworkActivityTracker({ clock })
    const fake = createFakeSession()
    tracker.attachSession(fake.session)

    // 初始无请求时视作静默
    expect(tracker.isIdle(10)).toBe(true)

    // 发起 XHR #1
    fake.emitStart({ id: 1, webContentsId: 10, resourceType: 'xhr' })
    expect(tracker.inFlightCount(10)).toBe(1)
    expect(tracker.isIdle(10)).toBe(false)
    // 其他标签不受影响
    expect(tracker.isIdle(20)).toBe(true)

    // 200ms 后 XHR #1 完成，开始计 500ms 静默窗
    clock.advance(200)
    fake.emitComplete({ id: 1, webContentsId: 10 })
    expect(tracker.inFlightCount(10)).toBe(0)
    expect(tracker.isIdle(10)).toBe(false)

    // 静默 499ms 仍未满
    clock.advance(NETWORK_IDLE_QUIET_MS - 1)
    expect(tracker.isIdle(10)).toBe(false)

    // 静默满 500ms 放行
    clock.advance(1)
    expect(tracker.isIdle(10)).toBe(true)

    // 失败请求（onErrorOccurred）同样正常结算
    fake.emitStart({ id: 2, webContentsId: 10, resourceType: 'script' })
    expect(tracker.isIdle(10)).toBe(false)
    clock.advance(50)
    fake.emitError({ id: 2, webContentsId: 10 })
    clock.advance(NETWORK_IDLE_QUIET_MS)
    expect(tracker.isIdle(10)).toBe(true)
  })

  it('忽略 WebSocket / SSE(text/event-stream) / image / font / media / ping / cspReport，不阻塞也不重置静默窗', () => {
    const clock = new ManualClock(5_000)
    const tracker = new NetworkActivityTracker({ clock })
    const fake = createFakeSession()
    tracker.attachSession(fake.session)

    fake.emitStart({ id: 1, webContentsId: 11, resourceType: 'webSocket' })
    fake.emitStart({ id: 2, webContentsId: 11, resourceType: 'media' })
    fake.emitStart({ id: 3, webContentsId: 11, resourceType: 'ping' })
    fake.emitStart({ id: 4, webContentsId: 11, resourceType: 'image' })
    fake.emitStart({ id: 5, webContentsId: 11, resourceType: 'font' })
    fake.emitStart({ id: 6, webContentsId: 11, resourceType: 'cspReport' })
    fake.emitStart({
      id: 7,
      webContentsId: 11,
      resourceType: 'xhr',
      requestHeaders: { Accept: 'text/event-stream' },
    })
    fake.emitStart({
      id: 8,
      webContentsId: 11,
      resourceType: 'other',
      requestHeaders: { accept: ['application/json', 'text/event-stream; charset=utf-8'] },
    })

    expect(tracker.inFlightCount(11)).toBe(0)
    expect(tracker.isIdle(11)).toBe(true)

    // 先完成一个正常 XHR 并进入静默，再收到未追踪请求的 onCompleted 不得重置静默窗
    fake.emitStart({ id: 9, webContentsId: 11, resourceType: 'xhr' })
    clock.advance(100)
    fake.emitComplete({ id: 9, webContentsId: 11 })
    clock.advance(400)
    fake.emitComplete({ id: 4, webContentsId: 11 })
    clock.advance(100)
    expect(tracker.isIdle(11)).toBe(true)
  })

  it('悬挂请求超过 NETWORK_IDLE_STALE_REQUEST_MS(30s) 自动淘汰防死锁', () => {
    const clock = new ManualClock(1_000)
    const tracker = new NetworkActivityTracker({ clock })
    const fake = createFakeSession()
    tracker.attachSession(fake.session)

    fake.emitStart({ id: 100, webContentsId: 12, resourceType: 'xhr' })
    expect(tracker.isIdle(12)).toBe(false)

    // 刚好 30s 仍在途
    clock.advance(NETWORK_IDLE_STALE_REQUEST_MS)
    expect(tracker.inFlightCount(12)).toBe(1)
    expect(tracker.isIdle(12)).toBe(false)

    // 超过 30s 自动清理，恢复静默
    clock.advance(1)
    expect(tracker.inFlightCount(12)).toBe(0)
    expect(tracker.isIdle(12)).toBe(true)
  })

  it('matchesWaitUrl 精确支持纯子串与 * 通配匹配', () => {
    expect(matchesWaitUrl('https://shop.example/orders/42?tab=detail', '/orders/42')).toBe(true)
    expect(matchesWaitUrl('https://shop.example/orders/42', '/products')).toBe(false)
    expect(matchesWaitUrl('https://shop.example/orders/42', 'https://shop.example/orders/*')).toBe(true)
    expect(
      matchesWaitUrl('https://evil.example/?next=https://shop.example/orders/42', 'https://shop.example/orders/*'),
    ).toBe(false)
    expect(matchesWaitUrl('https://shop.example/orders/42', '*/orders/*')).toBe(true)
    expect(matchesWaitUrl('https://shop.example/orders/42', '*/orders/42')).toBe(true)
    expect(matchesWaitUrl('https://shop.example/orders/420', '*/orders/42')).toBe(false)
    expect(matchesWaitUrl('https://shop.example/orders/42/detail', '/orders/*/detail')).toBe(true)
    expect(matchesWaitUrl('https://a.test/x', 'https://a.test/x*x')).toBe(false)

    // 恶意多 * 通配模式走线性分段匹配，零 ReDoS 回溯卡顿
    const evilUrl = `https://a.test/${'a'.repeat(500)}`
    const evilPattern = `a${'*a'.repeat(28)}!`
    const start = Date.now()
    expect(matchesWaitUrl(evilUrl, evilPattern)).toBe(false)
    expect(Date.now() - start).toBeLessThan(100)
  })

  it('响应头 SSE (text/event-stream) 立即剔除在途追踪，缺失 webContentsId 的错误事件仍可按 requestId 清理，clear 解绑监听', () => {
    const clock = new ManualClock(5_000)
    const tracker = new NetworkActivityTracker({ clock })
    const fake = createFakeSession()
    tracker.attachSession(fake.session)

    // fetch() 发起的 SSE（Accept: */*）在响应头确认为 text/event-stream 时立即移出 inflight
    fake.emitStart({ id: 201, webContentsId: 21, resourceType: 'xhr', requestHeaders: { Accept: '*/*' } })
    expect(tracker.inFlightCount(21)).toBe(1)
    fake.emitResponseStarted({
      id: 201,
      webContentsId: 21,
      responseHeaders: { 'Content-Type': ['text/event-stream; charset=utf-8'] },
    })
    expect(tracker.inFlightCount(21)).toBe(0)

    // 缺失 webContentsId 的 onErrorOccurred 仍通过 requestId 反向索引释放
    fake.emitStart({ id: 202, webContentsId: 21, resourceType: 'xhr' })
    expect(tracker.inFlightCount(21)).toBe(1)
    fake.emitError({ id: 202 })
    expect(tracker.inFlightCount(21)).toBe(0)

    // clear() 必须向已挂载的 webRequest 传 null 解绑
    tracker.clear()
    expect(fake.onSendHeaders).toHaveBeenLastCalledWith(null)
    expect(fake.onResponseStarted).toHaveBeenLastCalledWith(null)
    expect(fake.onCompleted).toHaveBeenLastCalledWith(null)
    expect(fake.onErrorOccurred).toHaveBeenLastCalledWith(null)
  })
})
