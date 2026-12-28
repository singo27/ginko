/**
 * 壳层 store 出站事件 `event.id` 有界 LRU 去重测试（event-plane.md §4）。
 */
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import type { EventEnvelope, NoticeEvent } from '@ginko/desktop-contracts'
import { MAX_SEEN_EVENT_IDS, useShellStore } from '../../src/shell/store'

function makeNoticeEnvelope(id: string, seq: number, payload: NoticeEvent): EventEnvelope {
  return {
    v: 1,
    id,
    seq,
    stream: 'window:w1',
    at: 1_000 + seq,
    type: payload.type,
    scope: { windowId: 'w1' },
    actor: { kind: 'system' },
    cause: { traceId: 't1', callId: 'c1' },
    class: 'signal',
    payload,
  }
}

describe('useShellStore applyOutbound 事件去重', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('重复 event.id 静默忽略，不重复执行副作用；超过 256 上限后按 LRU 淘汰最久未用 id', () => {
    const store = useShellStore()

    // 1. 首次收到 ev_1：展示 notice_1
    store.applyOutbound({
      t: 'event',
      event: makeNoticeEnvelope('ev_1', 1, {
        v: 1,
        type: 'notice.show',
        notice: { noticeId: 'notice_1', severity: 'info', message: '初次', at: 1_001, ttlMs: 6_000 },
      }),
    })
    expect(store.notices).toHaveLength(1)
    expect(store.notices[0]?.message).toBe('初次')

    // 2. 重复收到相同 event.id='ev_1'（模拟回放）：静默忽略，不得覆盖/复活状态
    store.notices = []
    store.applyOutbound({
      t: 'event',
      event: makeNoticeEnvelope('ev_1', 1, {
        v: 1,
        type: 'notice.show',
        notice: { noticeId: 'notice_1', severity: 'info', message: '重复回放', at: 1_001, ttlMs: 6_000 },
      }),
    })
    expect(store.notices).toHaveLength(0)

    // 3. 灌入 MAX_SEEN_EVENT_IDS 个新事件，确保集合容量恒有界且最旧的 ev_1 被淘汰
    for (let i = 0; i < MAX_SEEN_EVENT_IDS; i += 1) {
      store.applyOutbound({
        t: 'event',
        event: makeNoticeEnvelope(`ev_fill_${i}`, i + 2, {
          v: 1,
          type: 'notice.hide',
          noticeId: 'nonexistent',
        }),
      })
    }
    expect(store.seenEventIds.size).toBe(MAX_SEEN_EVENT_IDS)

    // ev_1 已被 LRU 淘汰，再次出现会重新处理
    store.applyOutbound({
      t: 'event',
      event: makeNoticeEnvelope('ev_1', 999, {
        v: 1,
        type: 'notice.show',
        notice: { noticeId: 'notice_1', severity: 'info', message: '淘汰后重新消费', at: 2_000, ttlMs: 6_000 },
      }),
    })
    expect(store.notices).toHaveLength(1)
    expect(store.notices[0]?.message).toBe('淘汰后重新消费')
  })
})
