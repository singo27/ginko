import { describe, expect, it } from 'vitest'
import { ManualClock } from '@ginko/browser-core'
import {
  EVENT_HUB_COALESCE_FLUSH_MS,
  EVENT_HUB_RING_SIZE,
  EVENT_HUB_SIGNAL_QUEUE_LIMIT,
} from '@ginko/desktop-contracts'
import { EventHub } from '../../src/main/event/hub'
import { runSystemEventFrame } from '../../src/main/event/cause'
import { buildHandshakeOutbounds } from '../../src/main/event/handshake'

describe('EventHub', () => {
  it('seq 由 hub 单点单调递增', () => {
    const hub = new EventHub({ clock: new ManualClock(1) })
    const a = hub.emit({ type: 'tab.updated', scope: { windowId: 'w1' }, payload: { tabId: 't1' } })
    const b = hub.emit({ type: 'surface.changed', scope: { windowId: 'w1' } })
    expect(a?.seq).toBe(1)
    expect(b?.seq).toBe(2)
    expect(hub.currentSeq).toBe(2)
  })

  it('未知 type 忽略且不占 seq', () => {
    const hub = new EventHub({ clock: new ManualClock(1) })
    expect(hub.emit({ type: 'unknown.v99', scope: { windowId: 'w1' } })).toBeNull()
    expect(hub.currentSeq).toBe(0)
  })

  it('游标缺口早于环起点返回 RESET；恰好连续（afterSeq === oldest - 1）不误判 RESET；单流满环不挤掉他流', () => {
    const hub = new EventHub({ clock: new ManualClock(1), capacity: 4 })
    hub.emit({ type: 'tab.updated', scope: { windowId: 'w2' }, stream: 'window:w2' })
    for (let index = 0; index < 6; index += 1) {
      hub.emit({ type: 'tab.updated', scope: { windowId: 'w1' }, payload: { n: index } })
    }
    expect(hub.read({ stream: 'window:w1', afterSeq: 0 }).kind).toBe('reset')
    const oldestW1 = hub.oldestSeq('window:w1')
    const contiguous = hub.read({ stream: 'window:w1', afterSeq: oldestW1 - 1 })
    expect(contiguous.kind).toBe('events')
    if (contiguous.kind === 'events') expect(contiguous.events).toHaveLength(4)
    const w2 = hub.read({ stream: 'window:w2', afterSeq: 0 })
    expect(w2.kind).toBe('events')
    if (w2.kind === 'events') expect(w2.events).toHaveLength(1)
  })

  it('游标续传只返回该流后续事件', () => {
    const hub = new EventHub({ clock: new ManualClock(1) })
    hub.emit({ type: 'tab.updated', scope: { windowId: 'w1' } })
    hub.emit({ type: 'tab.updated', scope: { windowId: 'w2' }, stream: 'window:w2' })
    const read = hub.read({ stream: 'window:w1', afterSeq: 0 })
    expect(read.kind).toBe('events')
    if (read.kind !== 'events') return
    expect(read.events).toHaveLength(1)
    expect(read.events[0]?.scope.windowId).toBe('w1')
  })

  it('runSystemEventFrame 为被动回调分配独立根 Cause', () => {
    const hub = new EventHub({ clock: new ManualClock(1) })
    const first = runSystemEventFrame('will-download', { sessionId: 'ses_a' }, () =>
      hub.emit({ type: 'decision.changed', scope: { sessionId: 'ses_a' } }),
    )
    const second = runSystemEventFrame('Fetch.requestPaused', { tabId: 'tab_a' }, () =>
      hub.emit({ type: 'decision.changed', scope: { tabId: 'tab_a' } }),
    )
    expect(first?.cause.traceId).not.toBe(second?.cause.traceId)
    expect(first?.cause.traceId).toBe(first?.cause.callId)
    expect(first?.cause.source).toBe('will-download')
    expect(first?.cause.parentEventId).toBeUndefined()
    expect(second?.cause.source).toBe('Fetch.requestPaused')
  })

  it('环缓冲容量默认为 512，信号队列上限 256，批处理窗口 16ms', () => {
    expect(EVENT_HUB_RING_SIZE).toBe(512)
    expect(EVENT_HUB_SIGNAL_QUEUE_LIMIT).toBe(256)
    expect(EVENT_HUB_COALESCE_FLUSH_MS).toBe(16)
  })

  it('enqueue：同 coalesceKey 合并为最新值，flush 前才分配单调 seq 并通知订阅者', async () => {
    const hub = new EventHub({ clock: new ManualClock(1), coalesceFlushMs: 10 })
    const received: number[] = []
    const payloads: unknown[] = []
    hub.subscribe('window:w1', (evt) => {
      received.push(evt.seq)
      payloads.push(evt.payload)
    })

    hub.enqueue({
      type: 'window.focused',
      scope: { windowId: 'w1' },
      coalesceKey: 'focus:w1',
      payload: { n: 1 },
    })
    hub.enqueue({
      type: 'window.focused',
      scope: { windowId: 'w1' },
      coalesceKey: 'focus:w1',
      payload: { n: 2 },
    })
    hub.enqueue({
      type: 'tab.updated',
      scope: { windowId: 'w1' },
      class: 'invalidate',
      coalesceKey: 'tabs:w1',
      payload: { rev: 1 },
    })
    hub.enqueue({
      type: 'tab.updated',
      scope: { windowId: 'w1' },
      class: 'invalidate',
      coalesceKey: 'tabs:w1',
      payload: { rev: 2 },
    })

    expect(hub.currentSeq).toBe(0)
    expect(hub.pendingCount('window:w1')).toBe(2)

    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(hub.pendingCount('window:w1')).toBe(0)
    expect(received).toEqual([1, 2])
    expect(payloads).toEqual([{ n: 2 }, { rev: 2 }])
    hub.dispose()
  })

  it('enqueue 背压：signal 超上限仅丢弃最旧 signal，invalidate 永不丢弃，订阅者抛错被隔离（E3/E7）', () => {
    const hub = new EventHub({ clock: new ManualClock(1), signalQueueLimit: 3, coalesceFlushMs: 100 })
    const seen: unknown[] = []
    hub.subscribe('window:w1', () => {
      throw new Error('boom')
    })
    hub.subscribe('window:w1', (evt) => {
      seen.push(evt.payload)
    })

    hub.enqueue({ type: 'tab.updated', scope: { windowId: 'w1' }, class: 'invalidate', payload: 'inv-1' })
    for (let i = 1; i <= 5; i += 1) {
      hub.enqueue({ type: 'window.focused', scope: { windowId: 'w1' }, class: 'signal', payload: `sig-${i}` })
    }
    hub.enqueue({ type: 'tab.updated', scope: { windowId: 'w1' }, class: 'invalidate', payload: 'inv-2' })

    expect(hub.droppedSignalCount).toBe(2)
    const flushed = hub.flush('window:w1')
    expect(flushed.map((e) => e.payload)).toEqual(['inv-1', 'sig-3', 'sig-4', 'sig-5', 'inv-2'])
    expect(seen).toEqual(['inv-1', 'sig-3', 'sig-4', 'sig-5', 'inv-2'])
    hub.dispose()
  })
})

describe('hello 游标握手', () => {
  it('afterSeq 缺口返回 reset；否则 welcome + replay 事件', () => {
    const hub = new EventHub({ clock: new ManualClock(1), capacity: 4 })
    for (let index = 0; index < 6; index += 1) {
      hub.emit({ type: 'tab.updated', scope: { windowId: 'w1' }, payload: { n: index } })
    }
    const projection = { viewKind: 'chrome', revision: 1 } as never
    const reset = buildHandshakeOutbounds(hub, projection, 'window:w1', 0)
    expect(reset[0]?.t).toBe('reset')

    const hub2 = new EventHub({ clock: new ManualClock(1) })
    hub2.emit({ type: 'notice.show', scope: { windowId: 'w1' } })
    hub2.emit({ type: 'notice.hide', scope: { windowId: 'w1' } })
    const replay = buildHandshakeOutbounds(hub2, projection, 'window:w1', 1)
    expect(replay[0]?.t).toBe('welcome')
    expect(replay[1]?.t).toBe('event')
    if (replay[1]?.t === 'event') expect(replay[1].event.replay).toBe(true)
  })
})
