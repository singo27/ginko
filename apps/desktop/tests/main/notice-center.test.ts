/**
 * 一次性提示单测：投递 / 合并计数 / 上限淘汰 / TTL / 主动关闭 / 重载重建。
 *
 * 权威出处：`docs/design/event-plane.md` §4–§5（E3 / E6）。
 */
import { describe, expect, it } from 'vitest'
import { ManualClock } from '@ginko/browser-core'
import type { NoticeEvent } from '@ginko/contracts'
import { NoticeCenter } from '../../src/main/notice-center'

function makeCenter() {
  const clock = new ManualClock(1000)
  let seq = 0
  const events: Array<{ windowId: string; event: NoticeEvent }> = []
  const changes: string[] = []
  const center = new NoticeCenter({
    clock,
    newId: () => `notice_${(seq += 1)}`,
    onEvent: (windowId, event) => events.push({ windowId, event }),
    onChanged: (windowId) => changes.push(windowId),
  })
  return { center, events, changes }
}

describe('NoticeCenter', () => {
  it('投递 show 事件并记录存活条数', () => {
    const { center, events, changes } = makeCenter()
    const notice = center.raise('w1', { severity: 'info', message: '已收藏到当前身份' })
    expect(notice.noticeId).toBe('notice_1')
    expect(events[0]?.event.v).toBe(1)
    expect(events[0]?.event.type).toBe('notice.show')
    expect(center.count('w1')).toBe(1)
    expect(changes).toContain('w1')
  })

  it('同 dedupeKey 合并为一条并累加计数', () => {
    const { center, events } = makeCenter()
    center.raise('w1', { severity: 'warning', message: '等待批准', dedupeKey: 'gate' })
    center.raise('w1', { severity: 'warning', message: '等待批准', dedupeKey: 'gate' })
    const list = center.list('w1')
    expect(list).toHaveLength(1)
    expect(list[0]?.repeatCount).toBe(2)
    expect(events.filter((item) => item.event.type === 'notice.show')).toHaveLength(2)
  })

  it('同键合并时不可信标记只升不降', () => {
    const { center } = makeCenter()
    center.raise('w1', { severity: 'warning', message: '页面把文件存到了…', dedupeKey: 'download' })
    center.raise('w1', {
      severity: 'warning',
      message: '页面把文件存到了…',
      dedupeKey: 'download',
      untrusted: true,
    })
    const list = center.list('w1')
    expect(list).toHaveLength(1)
    expect(list[0]?.repeatCount).toBe(2)
    expect(list[0]?.untrusted).toBe(true)
  })

  it('超过窗口上限时淘汰最旧一条', () => {
    const { center } = makeCenter()
    center.raise('w1', { severity: 'info', message: '1', dedupeKey: 'a' })
    center.raise('w1', { severity: 'info', message: '2', dedupeKey: 'b' })
    center.raise('w1', { severity: 'info', message: '3', dedupeKey: 'c' })
    center.raise('w1', { severity: 'info', message: '4', dedupeKey: 'd' })
    expect(center.count('w1')).toBe(3)
    expect(center.list('w1').map((notice) => notice.message)).toEqual(['2', '3', '4'])
  })

  it('主动关闭发 hide 并释放条数', () => {
    const { center, events } = makeCenter()
    const notice = center.raise('w1', { severity: 'info', message: 'x' })
    center.dismiss('w1', notice.noticeId)
    expect(center.count('w1')).toBe(0)
    expect(events.some((item) => item.event.type === 'notice.hide')).toBe(true)
  })

  it('TTL 到点自动关闭', async () => {
    const { center } = makeCenter()
    center.raise('w1', { severity: 'info', message: '短提示', ttlMs: 5 })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(center.count('w1')).toBe(0)
  })

  it('ttlMs = 0 表示常驻，只能手动关闭', async () => {
    const { center } = makeCenter()
    const notice = center.raise('w1', { severity: 'error', message: '常驻', ttlMs: 0 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(center.count('w1')).toBe(1)
    center.dismiss('w1', notice.noticeId)
    expect(center.count('w1')).toBe(0)
  })

  it('渲染器重载后存活队列仍在 list（投影重建，不再发 notice.reset）', () => {
    const { center, events } = makeCenter()
    center.raise('w1', { severity: 'info', message: '存活' })
    expect(events.some((item) => item.event.type === 'notice.show')).toBe(true)
    expect(center.list('w1')).toHaveLength(1)
  })

  it('untrusted 标记透传（页面派生文案由渲染端加不可信角标）', () => {
    const { center } = makeCenter()
    const notice = center.raise('w1', { severity: 'error', message: '加载失败', untrusted: true })
    expect(notice.untrusted).toBe(true)
    expect(center.list('w1')[0]?.untrusted).toBe(true)
  })

  it('窗口之间互不串扰', () => {
    const { center } = makeCenter()
    center.raise('w1', { severity: 'error', message: '只给 w1' })
    expect(center.count('w1')).toBe(1)
    expect(center.count('w2')).toBe(0)
  })

  it('展开时暂停 TTL，收起后恢复倒计时', async () => {
    const { center } = makeCenter()
    const notice = center.raise('w1', { severity: 'info', message: '很长的提示内容', ttlMs: 15 })
    center.setExpanded('w1', notice.noticeId, true)
    expect(center.expandedCount('w1')).toBe(1)
    expect(center.list('w1')[0]?.expanded).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(center.count('w1')).toBe(1)

    center.setExpanded('w1', notice.noticeId, false)
    expect(center.expandedCount('w1')).toBe(0)
    expect(center.list('w1')[0]?.expanded).toBeUndefined()

    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(center.count('w1')).toBe(0)
  })

  it('同窗口采用手风琴展开：展开新一条时自动收起旧一条并恢复其 TTL', async () => {
    const { center } = makeCenter()
    const first = center.raise('w1', { severity: 'info', message: '第一条', ttlMs: 15, dedupeKey: 'a' })
    const second = center.raise('w1', { severity: 'info', message: '第二条', ttlMs: 15, dedupeKey: 'b' })
    center.setExpanded('w1', first.noticeId, true)
    expect(center.expandedCount('w1')).toBe(1)

    center.setExpanded('w1', second.noticeId, true)
    expect(center.expandedCount('w1')).toBe(1)
    expect(center.list('w1').find((item) => item.noticeId === first.noticeId)?.expanded).toBeUndefined()
    expect(center.list('w1').find((item) => item.noticeId === second.noticeId)?.expanded).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 35))
    // 第一条恢复 TTL 已自动消失，第二条仍保持展开存活
    expect(center.list('w1').map((item) => item.noticeId)).toEqual([second.noticeId])
  })

  it('展开中的通知同键合并时保持展开且不重启 TTL', async () => {
    const { center } = makeCenter()
    const first = center.raise('w1', { severity: 'warning', message: '重复提示', ttlMs: 15, dedupeKey: 'dup' })
    center.setExpanded('w1', first.noticeId, true)
    center.raise('w1', { severity: 'warning', message: '重复提示更新', ttlMs: 15, dedupeKey: 'dup' })
    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(center.count('w1')).toBe(1)
    expect(center.list('w1')[0]?.expanded).toBe(true)
    expect(center.list('w1')[0]?.repeatCount).toBe(2)
  })

  it('展开时先触发 onChanged 扩容再触发 onEvent，超上限时优先淘汰折叠项并保住展开通知', () => {
    const order: string[] = []
    let seq = 0
    const center = new NoticeCenter({
      clock: new ManualClock(1000),
      defaultTtlMs: 60_000,
      maxPerWindow: 3,
      newId: () => `notice_${String((seq += 1)).padStart(26, '0')}`,
      onEvent: (_windowId, event) => {
        if (event.type === 'notice.show') order.push(`event:${event.notice.noticeId}:${Boolean(event.notice.expanded)}`)
      },
      onChanged: () => {
        order.push('changed')
      },
    })

    const n1 = center.raise('w1', { severity: 'info', message: '一', ttlMs: 0 })
    center.setExpanded('w1', n1.noticeId, true)
    expect(order.slice(-2)).toEqual(['changed', `event:${n1.noticeId}:true`])

    center.raise('w1', { severity: 'info', message: '二', ttlMs: 0 })
    center.raise('w1', { severity: 'info', message: '三', ttlMs: 0 })
    center.raise('w1', { severity: 'info', message: '四', ttlMs: 0 })
    const ids = center.list('w1').map((item) => item.noticeId)
    expect(ids).toHaveLength(3)
    expect(ids).toContain(n1.noticeId)
  })

  it('critical 挂起期间隐藏并暂停 TTL，入队新通知暂不展示，解除挂起后按序补发', async () => {
    const { center, events } = makeCenter()
    const first = center.raise('w1', { severity: 'info', message: '挂起前', ttlMs: 20 })
    events.length = 0

    center.setSuspended('w1', true)
    expect(center.isSuspended('w1')).toBe(true)
    expect(center.count('w1')).toBe(0)
    expect(center.list('w1')).toEqual([])
    expect(center.queuedCount('w1')).toBe(1)
    expect(events.map((e) => e.event.type)).toEqual(['notice.hide'])

    const second = center.raise('w1', { severity: 'warning', message: '挂起期入队', ttlMs: 20 })
    expect(center.count('w1')).toBe(0)
    expect(center.queuedCount('w1')).toBe(2)
    expect(events).toHaveLength(1)

    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(center.queuedCount('w1')).toBe(2)

    events.length = 0
    center.setSuspended('w1', false)
    expect(center.isSuspended('w1')).toBe(false)
    expect(center.list('w1').map((item) => item.noticeId)).toEqual([first.noticeId, second.noticeId])
    expect(events.map((e) => e.event.type)).toEqual(['notice.show', 'notice.show'])

    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(center.count('w1')).toBe(0)
  })

  it('同 dedupeKey 手动 dismiss 后 5 秒内冷却去重，超过 5 秒恢复弹出', () => {
    const clock = new ManualClock(10_000)
    let seq = 0
    const events: Array<{ windowId: string; event: NoticeEvent }> = []
    const center = new NoticeCenter({
      clock,
      newId: () => `notice_${(seq += 1)}`,
      onEvent: (windowId, event) => events.push({ windowId, event }),
    })

    const first = center.raise('w1', { severity: 'info', message: '提示 A', dedupeKey: 'cool-key' })
    expect(center.count('w1')).toBe(1)
    center.dismiss('w1', first.noticeId)
    expect(center.count('w1')).toBe(0)

    events.length = 0
    clock.advance(4_999)
    center.raise('w1', { severity: 'info', message: '提示 A 冷却期', dedupeKey: 'cool-key' })
    expect(center.count('w1')).toBe(0)
    expect(events).toEqual([])

    clock.advance(1)
    const reopened = center.raise('w1', { severity: 'info', message: '提示 A 恢复', dedupeKey: 'cool-key' })
    expect(center.count('w1')).toBe(1)
    expect(reopened.message).toBe('提示 A 恢复')
    expect(events.some((item) => item.event.type === 'notice.show')).toBe(true)
  })

  it('每窗口每分钟限流 ≤3 条：存活时合并计数，空队列抑制非关键刷屏，关键 error 永不丢弃且 60 秒后重置', () => {
    const clock = new ManualClock(1_000)
    let seq = 0
    const events: Array<{ windowId: string; event: NoticeEvent }> = []
    const center = new NoticeCenter({
      clock,
      newId: () => `notice_${(seq += 1)}`,
      onEvent: (windowId, event) => events.push({ windowId, event }),
    })

    const n1 = center.raise('w1', { severity: 'info', message: '第1条', dedupeKey: 'k1' })
    const n2 = center.raise('w1', { severity: 'info', message: '第2条', dedupeKey: 'k2' })
    const n3 = center.raise('w1', { severity: 'info', message: '第3条', dedupeKey: 'k3' })
    center.dismiss('w1', n1.noticeId)
    center.dismiss('w1', n2.noticeId)
    expect(center.count('w1')).toBe(1)

    // 第 4 条命中每分钟上限，且窗口仍有存活提示 n3 → 合并到 n3 并累加计数
    const merged = center.raise('w1', { severity: 'warning', message: '第4条合并', dedupeKey: 'k4' })
    expect(center.count('w1')).toBe(1)
    expect(merged.noticeId).toBe(n3.noticeId)
    expect(merged.repeatCount).toBe(2)

    // 全部关闭后继续发非关键 info → 限流不刷屏
    center.dismiss('w1', n3.noticeId)
    events.length = 0
    center.raise('w1', { severity: 'info', message: '第5条非关键', dedupeKey: 'k5' })
    expect(center.count('w1')).toBe(0)
    expect(events).toEqual([])

    // 关键 error 通知永不丢弃
    const err = center.raise('w1', { severity: 'error', message: '关键失败', dedupeKey: 'k-err' })
    expect(center.count('w1')).toBe(1)
    expect(err.severity).toBe('error')

    // 60 秒滑窗过后恢复正常配额
    clock.advance(60_001)
    const afterWindow = center.raise('w1', { severity: 'info', message: '窗口重置后', dedupeKey: 'k6' })
    expect(center.count('w1')).toBe(2)
    expect(afterWindow.message).toBe('窗口重置后')
  })
})
