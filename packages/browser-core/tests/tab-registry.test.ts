/**
 * 标签注册表契约测试（M1a）：
 * 三种合法组合、接管语义、借出全状态机与非法转移、断连宽限过期、
 * recently_closed 上限与恢复顺序、后台容量 CAPACITY、可见性矩阵、mount 保活。
 *
 * 运行：`node node_modules/vitest/vitest.mjs run tests/core/tab-registry.test.ts`
 */
import { describe, expect, it } from 'vitest'
import { GinkoError } from '../src/errors'
import { newId, partitionKeyForSession } from '../src/ids'
import {
  LEND_GRACE_MS,
  MAX_BACKGROUND_TABS_GLOBAL,
  MAX_VISIBLE_TABS_PER_SESSION,
  RECENTLY_CLOSED_MAX_PER_SESSION,
} from '../src/limits'
import type { Limits } from '../src/limits'
import { createDefaultSessionPolicy, type Session } from '../src/session/types'
import { MemoryBrowserStore } from '../src/store/memory-store'
import { TabLeaseManager } from '../src/tab/lease-manager'
import { TabRegistry, type TabIdPrefix, type TabRegistryEvent } from '../src/tab/tab-registry'
import { currentControllerOf } from '../src/tab/types'
import { ManualClock } from '../src/time'

const SESSION_DATA_DIR = '/var/ginko-fixture/Ginko'

function makeSession(id: string, name: string): Session {
  return {
    id,
    name,
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: partitionKeyForSession(id),
    storagePath: `${SESSION_DATA_DIR}/Partitions/session/${id}`,
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: 1_000,
    lastUsedAt: 1_000,
    pinned: false,
    position: 0,
  }
}

/** 捕获 GinkoError 的 code；未抛错或抛非 GinkoError 时让测试失败。 */
function captureCode(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    if (error instanceof GinkoError) return error.code
    throw error
  }
  throw new Error('预期抛出 GinkoError，但调用成功返回')
}

function setup(options: { limits?: Partial<Limits> } = {}) {
  const clock = new ManualClock(10_000)
  const store = new MemoryBrowserStore()
  const sessionA = newId('ses', 1_000)
  const sessionB = newId('ses', 2_000)
  store.insertSession(makeSession(sessionA, 'A 店 · 甲工作台'))
  store.insertSession(makeSession(sessionB, 'B 店 · 甲投放'))
  const events: TabRegistryEvent[] = []
  let seq = 0
  const idGenerator = (prefix: TabIdPrefix, _now: number): string => `${prefix}_${String((seq += 1)).padStart(26, '0')}`
  const leases = new TabLeaseManager({ clock })
  const registry = new TabRegistry({
    store,
    clock,
    leases,
    idGenerator,
    onEvent: (event) => events.push(event),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  })
  return { clock, store, leases, registry, events, sessionA, sessionB }
}

// ── 1. 三种合法组合 ────────────────────────────────────────────────────────

describe('创建：三种合法组合', () => {
  it('① 人的标签：human × visible，默认挂窗口，并写入 open 栈', () => {
    const { registry, store, sessionA, events } = setup()
    const tab = registry.openHumanTab(sessionA, { url: 'https://fxg.portal-alpha.com/goods' })
    expect(tab.owner).toBe('human')
    expect(tab.render).toBe('visible')
    expect(tab.mount).toBe('active_in_window')
    expect(tab.title).toBe('https://fxg.portal-alpha.com/goods')
    expect(tab.lend).toBeUndefined()
    expect(registry.get(tab.tabId)).toEqual(tab)
    expect(registry.list()).toHaveLength(1)
    expect(registry.list(sessionA)).toHaveLength(1)

    const openRows = store.listSessionTabsState(sessionA, 'open')
    expect(openRows).toHaveLength(1)
    expect(openRows[0]).toMatchObject({ id: tab.tabId, sessionId: sessionA, url: tab.url, closedAt: null })
    expect(events.map((event) => event.type)).toContain('tab.opened')
  })

  it('② 客户端可见 / ③ 客户端后台：owner 为客户端，③ 恒为 detached_idle', () => {
    const { registry, sessionA } = setup()
    const visible = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://fxg.portal-alpha.com/compass',
      render: 'visible',
    })
    const background = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://fxg.portal-alpha.com/compass/report',
      render: 'background',
    })
    expect(visible.owner).toEqual({ clientId: 'harness:one' })
    expect(visible.render).toBe('visible')
    expect(visible.mount).toBe('active_in_window')
    expect(background.render).toBe('background')
    expect(background.mount).toBe('detached_idle')
    expect(registry.list(sessionA)).toHaveLength(2)
  })

  it('human × background 不存在（INVALID_INPUT），未知会话 NOT_FOUND', () => {
    const { registry, sessionA } = setup()
    expect(
      captureCode(() =>
        registry.openHumanTab(sessionA, {
          url: 'https://a.com',
          render: 'background',
        }),
      ),
    ).toBe('INVALID_INPUT')
    expect(
      captureCode(() =>
        registry.openClientTab(newId('ses', 9_999), 'harness:one', {
          url: 'https://a.com',
          render: 'visible',
        }),
      ),
    ).toBe('NOT_FOUND')
    expect(captureCode(() => registry.openHumanTab('', { url: 'https://a.com' }))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.get('tab_00000000000000000000000000'))).toBe('NOT_FOUND')
  })

  it('创建前必须通过 assertTabRecordInvariants（注入非法 tabId 即被拒绝）', () => {
    const clock = new ManualClock(1_000)
    const store = new MemoryBrowserStore()
    const sessionId = newId('ses', 1_000)
    store.insertSession(makeSession(sessionId, 'A 店 · 甲工作台'))
    const registry = new TabRegistry({
      store,
      clock,
      leases: new TabLeaseManager({ clock }),
      idGenerator: (prefix) => `${prefix}_invalid`,
    })
    expect(captureCode(() => registry.openHumanTab(sessionId, { url: 'https://a.com' }))).toBe('INVALID_INPUT')
    expect(registry.list()).toHaveLength(0)
  })
})

// ── 2. 接管语义 ────────────────────────────────────────────────────────────

describe('接管：human-only 语义（不校验权限，调用方是壳层）', () => {
  it('② 客户端可见标签原地转人标签：owner 变 human、render 不变、清 lend、revoke 租约', () => {
    const { registry, leases, store, sessionA, events } = setup()
    const tab = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://fxg.portal-alpha.com/goods',
      render: 'visible',
    })
    const lease = leases.acquire(tab.tabId, 'harness:one')
    const result = registry.takeOverByHuman(tab.tabId)

    expect(result.convertedToHuman).toBe(true)
    expect(result.requiresNewHumanTabForInteraction).toBe(false)
    expect(result.tab.owner).toBe('human')
    expect(result.tab.render).toBe('visible')
    expect(result.tab.mount).toBe('active_in_window')
    expect(leases.current(tab.tabId)).toBeNull()
    expect(captureCode(() => leases.verify(tab.tabId, 'harness:one', lease.callId, lease.generation))).toBe(
      'LEASE_LOST',
    )
    // 转人标签后进入人的 open 栈
    expect(store.listSessionTabsState(sessionA, 'open')).toHaveLength(1)
    // 客户端不再可操作（人的未借出标签只能读）
    expect(registry.canClientOperate('harness:one', tab.tabId)).toBe('read')
    const takenOver = events.find((event) => event.type === 'tab.taken_over')
    expect(takenOver).toBeDefined()
    if (takenOver !== undefined && takenOver.type === 'tab.taken_over') {
      expect(takenOver.convertedToHuman).toBe(true)
      expect(takenOver.previousOwnerClientId).toBe('harness:one')
    }
  })

  it('③ 后台标签只 revoke 租约并停止运行，不转人标签、不销毁', () => {
    const { registry, leases, sessionA, events } = setup()
    const tab = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://fxg.portal-alpha.com/report',
      render: 'background',
    })
    const lease = leases.acquire(tab.tabId, 'harness:one')
    const result = registry.takeOverByHuman(tab.tabId)

    expect(result.convertedToHuman).toBe(false)
    expect(result.requiresNewHumanTabForInteraction).toBe(true)
    expect(result.tab.owner).toEqual({ clientId: 'harness:one' })
    expect(result.tab.render).toBe('background')
    expect(result.tab.mount).toBe('detached_idle')
    expect(registry.has(tab.tabId)).toBe(true)
    expect(leases.current(tab.tabId)).toBeNull()
    expect(captureCode(() => leases.verify(tab.tabId, 'harness:one', lease.callId, lease.generation))).toBe(
      'LEASE_LOST',
    )
    // ③ 不进入人的 open 栈（仍归客户端）
    expect(registry.list(sessionA)).toHaveLength(1)
    const takenOver = events.find((event) => event.type === 'tab.taken_over')
    expect(takenOver !== undefined && takenOver.type === 'tab.taken_over' && takenOver.convertedToHuman).toBe(false)
  })

  it('人的标签不属于接管范畴（借出回收走 beginReclaim/finishReclaim）', () => {
    const { registry, sessionA } = setup()
    const tab = registry.openHumanTab(sessionA, { url: 'https://a.com' })
    expect(captureCode(() => registry.takeOverByHuman(tab.tabId))).toBe('INVALID_INPUT')
  })
})

// ── 3. 借出状态机 ──────────────────────────────────────────────────────────

describe('借出状态机：requested → active → suspended → active → reclaiming → returned', () => {
  it('全流程 + 字段与权限矩阵随状态变化', () => {
    const { registry, leases, clock, sessionA, events } = setup({ limits: { LEND_GRACE_MS: 5_000 } })
    const tab = registry.openHumanTab(sessionA, { url: 'https://fxg.portal-alpha.com/goods' })

    // requested：lendGen +1、requestId=newId('req')、allowedOrigins 继承参数
    const requested = registry.requestLend(tab.tabId, 'harness:one', '需要读取后台数据', [
      'https://fxg.portal-alpha.com',
    ])
    expect(requested.lend?.status).toBe('requested')
    expect(requested.lend?.requestId).toMatch(/^req_[0-9a-hjkmnp-tv-z]{26}$/)
    expect(requested.lend?.lendGen).toBe(1)
    expect(requested.lend?.requestedAt).toBe(clock.now())
    expect(requested.lend?.reason).toBe('需要读取后台数据')
    expect(requested.lend?.allowedOrigins).toEqual(['https://fxg.portal-alpha.com'])
    expect(registry.canClientOperate('harness:one', tab.tabId)).toBe('read')

    // approve（human-only）→ active：lendGen +1
    const approved = registry.approveLend(tab.tabId)
    expect(approved.lend?.status).toBe('active')
    expect(approved.lend?.approvedAt).toBe(clock.now())
    expect(approved.lend?.lendGen).toBe(2)
    expect(currentControllerOf(approved)).toBe('harness:one')
    expect(registry.canClientOperate('harness:one', tab.tabId)).toBe('act')
    expect(registry.canClientOperate('harness:two', tab.tabId)).toBe('read')

    // 断连 → suspended：lastClientSeenAt、expiresAt=now+LEND_GRACE_MS、lendGen +1、吊销租约
    const lease = leases.acquire(tab.tabId, 'harness:one')
    clock.advance(1_000)
    const suspended = registry.suspendLend(tab.tabId, 'harness:one')
    expect(suspended.lend?.status).toBe('suspended')
    expect(suspended.lend?.lastClientSeenAt).toBe(clock.now())
    expect(suspended.lend?.expiresAt).toBe(clock.now() + 5_000)
    expect(suspended.lend?.lendGen).toBe(3)
    expect(leases.current(tab.tabId)).toBeNull()
    expect(captureCode(() => leases.verify(tab.tabId, 'harness:one', lease.callId, lease.generation))).toBe(
      'LEASE_LOST',
    )

    // 宽限内重连 → active：清 expiresAt、lendGen +1
    const resumed = registry.resumeLend(tab.tabId, 'harness:one')
    expect(resumed.lend?.status).toBe('active')
    expect(resumed.lend?.expiresAt).toBeUndefined()
    expect(resumed.lend?.lendGen).toBe(4)
    expect(registry.canClientOperate('harness:one', tab.tabId)).toBe('act')

    // 收回第一段 → reclaiming：lendGen +1、立即吊销租约
    const lease2 = leases.acquire(tab.tabId, 'harness:one')
    const reclaiming = registry.beginReclaim(tab.tabId)
    expect(reclaiming.lend?.status).toBe('reclaiming')
    expect(reclaiming.lend?.lendGen).toBe(5)
    expect(leases.current(tab.tabId)).toBeNull()
    expect(captureCode(() => leases.verify(tab.tabId, 'harness:one', lease2.callId, lease2.generation))).toBe(
      'LEASE_LOST',
    )
    expect(registry.canClientOperate('harness:one', tab.tabId)).toBe('read')

    // 收回第二段 → returned 并清空 lend（标签重新可借）
    const returned = registry.finishReclaim(tab.tabId)
    expect(returned.lend).toBeUndefined()
    expect(registry.lendOf(tab.tabId)).toBeNull()
    expect(registry.canClientOperate('harness:one', tab.tabId)).toBe('read')

    const types = events.map((event) => event.type)
    for (const type of [
      'tab.opened',
      'lend.requested',
      'lend.approved',
      'lend.suspended',
      'lend.resumed',
      'lend.reclaiming',
      'lend.returned',
    ]) {
      expect(types).toContain(type)
    }
  })

  it('非法转移一律 INVALID_INPUT，借给他人时申借/操作返 TAB_BUSY', () => {
    const { registry, sessionA } = setup()
    const tab = registry.openHumanTab(sessionA, { url: 'https://a.com' })
    const clientTab = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/b',
      render: 'visible',
    })

    // 无借出记录时不能 approve / suspend / resume / reclaim
    expect(captureCode(() => registry.approveLend(tab.tabId))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.suspendLend(tab.tabId, 'harness:one'))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.resumeLend(tab.tabId, 'harness:one'))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.beginReclaim(tab.tabId))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.finishReclaim(tab.tabId))).toBe('INVALID_INPUT')

    // 借出仅人的可见标签
    expect(captureCode(() => registry.requestLend(clientTab.tabId, 'harness:one'))).toBe('INVALID_INPUT')

    // requested 状态：不能 suspend / resume / beginReclaim；重复申借 TAB_BUSY
    registry.requestLend(tab.tabId, 'harness:one')
    expect(captureCode(() => registry.suspendLend(tab.tabId, 'harness:one'))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.resumeLend(tab.tabId, 'harness:one'))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.beginReclaim(tab.tabId))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.requestLend(tab.tabId, 'harness:two'))).toBe('TAB_BUSY')

    // active 状态：不能重复 approve；他人 suspend 返 TAB_BUSY
    registry.approveLend(tab.tabId)
    expect(captureCode(() => registry.approveLend(tab.tabId))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.suspendLend(tab.tabId, 'harness:two'))).toBe('TAB_BUSY')

    // active 直接 finishReclaim 合法（转移表允许 active → returned）
    expect(registry.finishReclaim(tab.tabId).lend).toBeUndefined()

    // suspended 不能直接 finishReclaim（转移表不允许 suspended → returned）
    registry.requestLend(tab.tabId, 'harness:one')
    registry.approveLend(tab.tabId)
    registry.suspendLend(tab.tabId, 'harness:one')
    expect(captureCode(() => registry.finishReclaim(tab.tabId))).toBe('INVALID_INPUT')
    // 但可 beginReclaim 后结清
    registry.beginReclaim(tab.tabId)
    expect(registry.finishReclaim(tab.tabId).lend).toBeUndefined()
  })

  it('requested 可直接 finishReclaim（人拒绝借用，等价 returned 并清空）', () => {
    const { registry, sessionA } = setup()
    const tab = registry.openHumanTab(sessionA, { url: 'https://a.com' })
    const firstRequest = registry.requestLend(tab.tabId, 'harness:one')
    expect(firstRequest.lend?.lendGen).toBe(1)
    const cleared = registry.finishReclaim(tab.tabId)
    expect(cleared.lend).toBeUndefined()
    // 清空后同一标签可再次申借；借出代次跨借出周期继续单调递增（旧确认卡永不复活）
    const secondRequest = registry.requestLend(tab.tabId, 'harness:two')
    expect(secondRequest.lend?.status).toBe('requested')
    expect(secondRequest.lend?.lendGen).toBe(3)
  })
})

// ── 4. 断连宽限过期 ────────────────────────────────────────────────────────

describe('断连宽限到期：suspended → expired 并交还给人', () => {
  it('宽限内不回收，到期后 expireSuspended 转 expired 且清空 lend', () => {
    const { registry, leases, clock, sessionA, events } = setup({ limits: { LEND_GRACE_MS: 5_000 } })
    const tab = registry.openHumanTab(sessionA, { url: 'https://a.com' })
    registry.requestLend(tab.tabId, 'harness:one')
    registry.approveLend(tab.tabId)
    leases.acquire(tab.tabId, 'harness:one')
    registry.suspendLend(tab.tabId, 'harness:one')

    clock.advance(4_999)
    expect(registry.expireSuspended()).toEqual([])
    expect(registry.lendOf(tab.tabId)?.status).toBe('suspended')

    clock.advance(1)
    const expired = registry.expireSuspended()
    expect(expired).toHaveLength(1)
    expect(expired[0]?.tabId).toBe(tab.tabId)
    expect(expired[0]?.lend).toBeUndefined()
    expect(registry.lendOf(tab.tabId)).toBeNull()
    expect(registry.canClientOperate('harness:one', tab.tabId)).toBe('read')
    expect(registry.canClientOperate('harness:two', tab.tabId)).toBe('read')
    expect(events.map((event) => event.type)).toContain('lend.expired')

    // 到期条目不会重复返回
    expect(registry.expireSuspended()).toEqual([])
  })

  it('恢复 active 后清 expiresAt，不再被宽限清扫', () => {
    const { registry, clock, sessionA } = setup({ limits: { LEND_GRACE_MS: 5_000 } })
    const tab = registry.openHumanTab(sessionA, { url: 'https://a.com' })
    registry.requestLend(tab.tabId, 'harness:one')
    registry.approveLend(tab.tabId)
    registry.suspendLend(tab.tabId, 'harness:one')
    registry.resumeLend(tab.tabId, 'harness:one')
    clock.advance(60_000)
    expect(registry.expireSuspended()).toEqual([])
    expect(registry.lendOf(tab.tabId)?.status).toBe('active')
  })

  it('只清扫 suspended，active 借出不受影响', () => {
    const { registry, clock, sessionA } = setup({ limits: { LEND_GRACE_MS: 1_000 } })
    const active = registry.openHumanTab(sessionA, { url: 'https://a.com/active' })
    registry.requestLend(active.tabId, 'harness:one')
    registry.approveLend(active.tabId)
    const suspended = registry.openHumanTab(sessionA, { url: 'https://a.com/suspended' })
    registry.requestLend(suspended.tabId, 'harness:two')
    registry.approveLend(suspended.tabId)
    registry.suspendLend(suspended.tabId, 'harness:two')
    clock.advance(2_000)
    const expired = registry.expireSuspended()
    expect(expired.map((record) => record.tabId)).toEqual([suspended.tabId])
    expect(registry.lendOf(active.tabId)?.status).toBe('active')
  })
})

// ── 5. recently_closed ─────────────────────────────────────────────────────

describe('关闭与最近关闭：recently_closed 上限 20、恢复 LIFO', () => {
  it('人关闭未借出的人标签入栈，超过上限丢最旧并保持 position 连续', () => {
    const { registry, store, sessionA } = setup()
    const total = RECENTLY_CLOSED_MAX_PER_SESSION + 2
    const urls: string[] = []
    for (let index = 0; index < total; index += 1) {
      const url = `https://a.com/page-${index}`
      urls.push(url)
      const tab = registry.openHumanTab(sessionA, { url })
      registry.closeTab(tab.tabId)
    }
    const closed = store.listSessionTabsState(sessionA, 'recently_closed')
    expect(closed).toHaveLength(RECENTLY_CLOSED_MAX_PER_SESSION)
    expect(closed.map((row) => row.url)).toEqual(urls.slice(2))
    expect(closed.map((row) => row.position)).toEqual(
      Array.from({ length: RECENTLY_CLOSED_MAX_PER_SESSION }, (_, index) => index),
    )
    expect(closed.every((row) => row.closedAt !== null && row.closedAt >= 10_000)).toBe(true)
    // 同时 open 栈已被清空
    expect(store.listSessionTabsState(sessionA, 'open')).toHaveLength(0)
    expect(registry.list(sessionA)).toHaveLength(0)
  })

  it('restoreRecentlyClosed 弹出最近一条并以新 tabId 变回 open', () => {
    const { registry, store, sessionA } = setup()
    const first = registry.openHumanTab(sessionA, { url: 'https://a.com/one' })
    const second = registry.openHumanTab(sessionA, { url: 'https://a.com/two' })
    registry.closeTab(first.tabId)
    registry.closeTab(second.tabId)

    const restoredSecond = registry.restoreRecentlyClosed(sessionA)
    expect(restoredSecond.url).toBe('https://a.com/two')
    expect(restoredSecond.tabId).not.toBe(second.tabId)
    expect(restoredSecond.owner).toBe('human')
    expect(restoredSecond.mount).toBe('active_in_window')
    expect(store.listSessionTabsState(sessionA, 'open')).toHaveLength(1)
    expect(store.listSessionTabsState(sessionA, 'recently_closed')).toHaveLength(1)

    const restoredFirst = registry.restoreRecentlyClosed(sessionA)
    expect(restoredFirst.url).toBe('https://a.com/one')
    expect(store.listSessionTabsState(sessionA, 'recently_closed')).toHaveLength(0)
    expect(captureCode(() => registry.restoreRecentlyClosed(sessionA))).toBe('NOT_FOUND')
  })

  it('恢复最近关闭回到关闭前的标签位置（进程内）', () => {
    const { registry, store, sessionA } = setup()
    const a = registry.openHumanTab(sessionA, { url: 'https://a.com/a' })
    const b = registry.openHumanTab(sessionA, { url: 'https://a.com/b' })
    const c = registry.openHumanTab(sessionA, { url: 'https://a.com/c' })
    registry.closeTab(b.tabId)
    registry.restoreRecentlyClosed(sessionA)
    expect(store.listSessionTabsState(sessionA, 'open').map((row) => row.url)).toEqual([
      'https://a.com/a',
      'https://a.com/b',
      'https://a.com/c',
    ])
    expect(a.tabId).not.toBe(b.tabId)
    expect(c.tabId).not.toBe(b.tabId)
  })

  it('关闭时保留固定 / 静音标记，恢复后写回 open 行', () => {
    const { registry, store, sessionA } = setup()
    const tab = registry.openHumanTab(sessionA, { url: 'https://a.com/pinned' })
    registry.closeTab(tab.tabId, { pinned: true, muted: true })
    const [closed] = store.listSessionTabsState(sessionA, 'recently_closed')
    expect(closed).toMatchObject({ pinned: true, muted: true })
    registry.restoreRecentlyClosed(sessionA)
    const [open] = store.listSessionTabsState(sessionA, 'open')
    expect(open).toMatchObject({ pinned: true, muted: true })
  })

  it('暂停借出超过宽限期后不可恢复（resume 前先收口为 expired）', () => {
    const { registry, clock, sessionA } = setup()
    const tab = registry.openHumanTab(sessionA, { url: 'https://a.com/x' })
    registry.requestLend(tab.tabId, 'harness:one')
    registry.approveLend(tab.tabId)
    const suspended = registry.suspendLend(tab.tabId, 'harness:one')
    expect(suspended.lend?.status).toBe('suspended')
    clock.advance((suspended.lend?.expiresAt ?? 0) - clock.now() + 1)
    expect(captureCode(() => registry.resumeLend(tab.tabId, 'harness:one'))).toBe('INVALID_INPUT')
    expect(registry.get(tab.tabId)?.lend).toBeUndefined()
  })

  it('借出中的标签必须先 finishReclaim；客户端标签需先 revoke', () => {
    const { registry, leases, store, sessionA } = setup()
    const human = registry.openHumanTab(sessionA, { url: 'https://a.com/human' })
    registry.requestLend(human.tabId, 'harness:one')
    registry.approveLend(human.tabId)
    expect(captureCode(() => registry.closeTab(human.tabId))).toBe('INVALID_INPUT')
    registry.beginReclaim(human.tabId)
    registry.finishReclaim(human.tabId)
    const closed = registry.closeTab(human.tabId)
    expect(closed.recentlyClosedId).toBe(human.tabId)
    expect(store.listSessionTabsState(sessionA, 'recently_closed')[0]?.id).toBe(human.tabId)

    const clientTab = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/client',
      render: 'background',
    })
    leases.acquire(clientTab.tabId, 'harness:one')
    expect(captureCode(() => registry.closeTab(clientTab.tabId))).toBe('INVALID_INPUT')
    leases.revoke(clientTab.tabId)
    const clientClosed = registry.closeTab(clientTab.tabId)
    expect(clientClosed.recentlyClosedId).toBeNull()
    // 客户端标签不进入人的最近关闭栈
    expect(store.listSessionTabsState(sessionA, 'recently_closed')).toHaveLength(1)
  })

  it('客户端 tab.close 仅允许关闭自己拥有的标签（GRANT_DENIED）', () => {
    const { registry, sessionA } = setup()
    const human = registry.openHumanTab(sessionA, { url: 'https://a.com/human' })
    const owned = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/owned',
      render: 'visible',
    })
    expect(captureCode(() => registry.closeClientTab(human.tabId, 'harness:one'))).toBe('GRANT_DENIED')
    expect(captureCode(() => registry.closeClientTab(owned.tabId, 'harness:two'))).toBe('GRANT_DENIED')
    expect(registry.closeClientTab(owned.tabId, 'harness:one').recentlyClosedId).toBeNull()
    expect(registry.has(owned.tabId)).toBe(false)
    expect(registry.has(human.tabId)).toBe(true)
  })
})

// ── 6. 后台容量 ────────────────────────────────────────────────────────────

describe('后台容量：MAX_BACKGROUND_TABS_GLOBAL 全应用硬上限', () => {
  it('达到上限后新建后台标签抛 CAPACITY（含当前占用指标），可见标签不计数', () => {
    const { registry, sessionA, sessionB } = setup({ limits: { MAX_BACKGROUND_TABS_GLOBAL: 2 } })
    const bg1 = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/bg1',
      render: 'background',
    })
    registry.openClientTab(sessionB, 'harness:two', { url: 'https://b.com/bg2', render: 'background' })
    expect(registry.countBackgroundTabs()).toBe(2)
    expect(registry.capacitySnapshot()).toEqual({ backgroundTabs: 2, backgroundLimit: 2 })
    // 可见标签不占后台配额
    registry.openClientTab(sessionA, 'harness:one', { url: 'https://a.com/visible', render: 'visible' })

    expect(
      captureCode(() =>
        registry.openClientTab(sessionA, 'harness:one', {
          url: 'https://a.com/bg3',
          render: 'background',
        }),
      ),
    ).toBe('CAPACITY')

    registry.closeTab(bg1.tabId)
    expect(registry.countBackgroundTabs()).toBe(1)
    const bg3 = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/bg3',
      render: 'background',
    })
    expect(bg3.render).toBe('background')
    expect(registry.countBackgroundTabs()).toBe(2)
  })

  it('单会话可见容量 MAX_VISIBLE_TABS_PER_SESSION：统管 ①+②，满额时接管 ② 转 ① 仍零死锁放行', () => {
    const { registry, sessionA, sessionB } = setup({ limits: { MAX_VISIBLE_TABS_PER_SESSION: 3 } })
    const h1 = registry.openHumanTab(sessionA, { url: 'https://a.com/1' })
    registry.openHumanTab(sessionA, { url: 'https://a.com/2' })
    const c1 = registry.openClientTab(sessionA, 'harness:one', { url: 'https://a.com/c1', render: 'visible' })
    expect(registry.countVisibleTabsInSession(sessionA)).toBe(3)

    // 第 4 个可见标签（无论是人还是客户端）一律 CAPACITY
    expect(captureCode(() => registry.openHumanTab(sessionA, { url: 'https://a.com/3' }))).toBe('CAPACITY')
    expect(
      captureCode(() =>
        registry.openClientTab(sessionA, 'harness:one', { url: 'https://a.com/c2', render: 'visible' }),
      ),
    ).toBe('CAPACITY')

    // 后台标签 ③ 与另一会话 sessionB 不受本会话可见上限影响
    const bg = registry.openClientTab(sessionA, 'harness:one', { url: 'https://a.com/bg', render: 'background' })
    expect(bg.render).toBe('background')
    const otherSessionTab = registry.openHumanTab(sessionB, { url: 'https://b.com/1' })
    expect(otherSessionTab.sessionId).toBe(sessionB)

    // 满额状态下人接管 ②：原地翻转 owner，可见总数恒为 3，绝不触发 CAPACITY 死锁
    const taken = registry.takeOverByHuman(c1.tabId)
    expect(taken.convertedToHuman).toBe(true)
    expect(taken.tab.owner).toBe('human')
    expect(registry.countVisibleTabsInSession(sessionA)).toBe(3)

    // 关闭一个后即可再开
    registry.closeTab(h1.tabId)
    expect(registry.countVisibleTabsInSession(sessionA)).toBe(2)
    expect(registry.openHumanTab(sessionA, { url: 'https://a.com/4' }).render).toBe('visible')
  })
})

// ── 7. 可见性矩阵与 mount / 保活 ───────────────────────────────────────────

describe('可见性矩阵（tab-model §2）', () => {
  it('人看本会话全部；客户端只看人的标签 + 自己拥有的标签', () => {
    const { registry, sessionA, sessionB } = setup()
    const human = registry.openHumanTab(sessionA, { url: 'https://a.com/human' })
    const client1Visible = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/c1v',
      render: 'visible',
    })
    const client1Background = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/c1b',
      render: 'background',
    })
    const client2Visible = registry.openClientTab(sessionA, 'harness:two', {
      url: 'https://a.com/c2v',
      render: 'visible',
    })
    registry.openHumanTab(sessionB, { url: 'https://b.com/human' })

    const humanView = registry.listVisibleTo('human', sessionA)
    expect(humanView.map((tab) => tab.tabId).sort()).toEqual(
      [human.tabId, client1Visible.tabId, client1Background.tabId, client2Visible.tabId].sort(),
    )
    const client1View = registry.listVisibleTo('harness:one', sessionA)
    expect(client1View.map((tab) => tab.tabId).sort()).toEqual(
      [human.tabId, client1Visible.tabId, client1Background.tabId].sort(),
    )
    const client2View = registry.listVisibleTo('harness:two', sessionA)
    expect(client2View.map((tab) => tab.tabId).sort()).toEqual([human.tabId, client2Visible.tabId].sort())
    // 不会串到其他会话
    expect(client1View.every((tab) => tab.sessionId === sessionA)).toBe(true)
  })

  it('canClientOperate：自己的 ②/③ = act，人的 ① 未借出 = read，借给自己 = act，他人的 ② = none', () => {
    const { registry, sessionA } = setup()
    const human = registry.openHumanTab(sessionA, { url: 'https://a.com/human' })
    const ownVisible = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/c1v',
      render: 'visible',
    })
    const ownBackground = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/c1b',
      render: 'background',
    })
    const otherVisible = registry.openClientTab(sessionA, 'harness:two', {
      url: 'https://a.com/c2v',
      render: 'visible',
    })

    expect(registry.canClientOperate('harness:one', human.tabId)).toBe('read')
    expect(registry.canClientOperate('harness:one', ownVisible.tabId)).toBe('act')
    expect(registry.canClientOperate('harness:one', ownBackground.tabId)).toBe('act')
    expect(registry.canClientOperate('harness:one', otherVisible.tabId)).toBe('none')
    expect(registry.canClientOperate('harness:two', human.tabId)).toBe('read')

    // 借给 harness:one 生效后：借入方 act，其他客户端仍只有 read（读快照可，输入返 TAB_BUSY）
    registry.requestLend(human.tabId, 'harness:one')
    registry.approveLend(human.tabId)
    expect(registry.canClientOperate('harness:one', human.tabId)).toBe('act')
    expect(registry.canClientOperate('harness:two', human.tabId)).toBe('read')
  })
})

describe('mount 与承载保活（tab-model §4）', () => {
  it('后台标签禁止 mount；未借出人的标签不可保活；借出 ① 与 ② 可 park / unpark', () => {
    const { registry, sessionA } = setup()
    const background = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/bg',
      render: 'background',
    })
    expect(captureCode(() => registry.setMount(background.tabId, 'parked_keepalive'))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.parkKeepalive(background.tabId))).toBe('INVALID_INPUT')

    const human = registry.openHumanTab(sessionA, { url: 'https://a.com/human' })
    expect(captureCode(() => registry.parkKeepalive(human.tabId))).toBe('INVALID_INPUT')
    // 未借出人的标签切页走 detached_idle
    expect(registry.setMount(human.tabId, 'detached_idle').mount).toBe('detached_idle')
    expect(registry.activeVisibleTabs(sessionA)).toHaveLength(0)
    expect(registry.unparkToWindow(human.tabId).mount).toBe('active_in_window')

    // 借出后允许离屏保活（切会话 / 切左轨不中断客户端操作）
    registry.requestLend(human.tabId, 'harness:one')
    registry.approveLend(human.tabId)
    const parked = registry.parkKeepalive(human.tabId)
    expect(parked.mount).toBe('parked_keepalive')
    expect(registry.parkedKeepaliveTabs(sessionA).map((tab) => tab.tabId)).toEqual([human.tabId])
    expect(registry.activeVisibleTabs(sessionA)).toHaveLength(0)
    expect(registry.unparkToWindow(human.tabId).mount).toBe('active_in_window')

    // ② 客户端可见标签始终可保活
    const clientVisible = registry.openClientTab(sessionA, 'harness:one', {
      url: 'https://a.com/c1v',
      render: 'visible',
    })
    expect(registry.parkKeepalive(clientVisible.tabId).mount).toBe('parked_keepalive')
  })
})

// ── 8. 展示状态更新（事件驱动壳层快照）──────────────────────────────────────

describe('展示状态更新与读取提示', () => {
  it('updateTabState 更新 url/title/loading 并同步 open 行；markReadBy 记录读取角标', () => {
    const { registry, store, clock, sessionA, events } = setup()
    const tab = registry.openHumanTab(sessionA, { url: 'https://a.com/one' })
    const updated = registry.updateTabState(tab.tabId, {
      url: 'https://a.com/two',
      title: '第二页',
      loading: false,
      crashed: false,
    })
    expect(updated.url).toBe('https://a.com/two')
    expect(updated.title).toBe('第二页')
    const openRow = store.listSessionTabsState(sessionA, 'open')[0]
    expect(openRow).toMatchObject({ url: 'https://a.com/two', title: '第二页' })

    const eventCountBefore = events.length
    registry.updateTabState(tab.tabId, { url: 'https://a.com/two' })
    expect(events.length).toBe(eventCountBefore) // 无变化不产生事件

    const read = registry.markReadBy(tab.tabId, 'harness:one')
    expect(read.lastReadBy).toEqual({ clientId: 'harness:one', at: clock.now() })
    expect(events.map((event) => event.type)).toContain('tab.read')
  })
})

// ── 9. 默认常量护栏 ────────────────────────────────────────────────────────

describe('默认常量与注册表快照一致', () => {
  it('limitsSnapshot 与 limits.ts 单一真源一致', () => {
    const { registry } = setup()
    expect(registry.limitsSnapshot).toEqual({
      MAX_VISIBLE_TABS_PER_SESSION,
      MAX_BACKGROUND_TABS_GLOBAL,
      RECENTLY_CLOSED_MAX_PER_SESSION,
      LEND_GRACE_MS,
    })
  })
})
