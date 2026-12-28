/**
 * Wave 2B 回归单测：
 * 1. `tab_lend` 人主动交出（校验 human/①/未吊销配对、冻结 lentOrigin、挂 shield、失败回滚、ttlMs 自动收回）；
 * 2. 客户端断连对 ②（标已断开+轻通知+重连恢复）与 ③（空闲即释 / 有活跃租约等待释放或重连取消）；
 * 3. 非输入态 600ms 内连按两次 `Esc` 紧急收回借出页。
 */
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import {
  createDefaultSessionPolicy,
  GinkoError,
  ManualClock,
  MemoryBrowserStore,
  TabLeaseManager,
  TabRegistry,
} from '@ginko/browser-core'
import {
  createClientLendTracker,
  disposeClientLendTracker,
  lendTabDirectly,
  resumeClientLends,
  suspendClientLends,
} from '../../src/main/plugins/tab-lending/lend'
import { createDoubleEscReclaimTracker } from '../../src/shell/composables/useShellKeyboard'

function setupStoreAndRegistry(clock: ManualClock) {
  const store = new MemoryBrowserStore()
  store.insertSession({
    id: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    name: '主身份',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: 'session:ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    storagePath: '/tmp/ses_a',
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: 1,
    lastUsedAt: 1,
    pinned: false,
    position: 0,
  })
  const leases = new TabLeaseManager({ clock })
  const tabs = new TabRegistry({ store, clock, leases })
  return { store, leases, tabs, sessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' }
}

describe('tab_lend 人主动交出', () => {
  it('校验 human 调用方、目标人类未借出 ① 标签与有效未吊销配对，直接进入 active 并冻结 lentOrigin', async () => {
    const clock = new ManualClock(10_000)
    const { tabs, leases, sessionId } = setupStoreAndRegistry(clock)
    const tab = tabs.openHumanTab(sessionId, { url: 'https://shop.example.com/orders' })

    const pairings = new Map<string, { clientId: string; displayName: string; revokedAt: number | null }>([
      ['harness:ok', { clientId: 'harness:ok', displayName: 'Claude', revokedAt: null }],
      ['harness:revoked', { clientId: 'harness:revoked', displayName: 'Old', revokedAt: 9_000 }],
    ])
    const audits: Array<{ type: string; [k: string]: unknown }> = []
    const calls: string[] = []
    const tracker = createClientLendTracker()

    const ctx = {
      core: {
        clock,
        pairing: { get: (id: string) => pairings.get(id) ?? null },
        grants: { listForClient: () => [] },
        onAudit: (ev: { type: string }) => audits.push(ev),
        onWarning: vi.fn(),
      },
      windowManager: {
        windows: new Map(),
        requireWindow: () => ({ host: {} }),
        windowIdShowingSession: () => 'win_1',
        applyPlan: vi.fn(),
        notices: { raise: vi.fn() },
        broadcastAll: () => calls.push('broadcast'),
      },
      sessionHost: {
        tabs,
        leases,
        requireFoundTab: (tabId: string) => ({
          sessionId,
          windowId: 'win_1',
          runtime: {
            getEntry: () => ({ tabId, url: 'https://shop.example.com/orders' }),
            ensureTabHydrated: () => calls.push('hydrate'),
            activateTab: () => calls.push('activate'),
            webContentsFor: () => ({}),
          },
        }),
        ensureCdp: async () => {
          calls.push('ensureCdp')
        },
        setControlledPolicy: async () => {
          calls.push('controlled')
        },
        attachShieldFor: () => calls.push('shield'),
        tabGuard: { disposeTab: () => calls.push('disposeTab') },
        reclaimTab: vi.fn(async () => ({ ok: true as const })),
      },
      writeGateSource: { supersedeForTab: () => calls.push('supersede') },
    } as unknown as Context

    // 非 human 调用拒绝
    await expect(
      lendTabDirectly(ctx, 'harness:ok', 'win_1', { tabId: tab.tabId, clientId: 'harness:ok' }, tracker),
    ).rejects.toMatchObject({ code: 'GRANT_DENIED' })

    // 未配对 / 已吊销客户端拒绝
    await expect(
      lendTabDirectly(ctx, 'human', 'win_1', { tabId: tab.tabId, clientId: 'harness:missing' }, tracker),
    ).rejects.toMatchObject({ code: 'PAIRING_INVALID' })
    await expect(
      lendTabDirectly(ctx, 'human', 'win_1', { tabId: tab.tabId, clientId: 'harness:revoked' }, tracker),
    ).rejects.toMatchObject({ code: 'PAIRING_INVALID' })

    // 合法主动交出
    await expect(
      lendTabDirectly(ctx, 'human', 'win_1', { tabId: tab.tabId, clientId: 'harness:ok' }, tracker),
    ).resolves.toEqual({ ok: true })

    const updated = tabs.get(tab.tabId)
    expect(updated.lend?.status).toBe('active')
    expect(updated.lend?.clientId).toBe('harness:ok')
    expect(updated.lend?.lentOrigin).toBe('https://shop.example.com')
    expect(updated.lend?.lendGen).toBeGreaterThanOrEqual(2)
    expect(calls).toEqual(['hydrate', 'activate', 'ensureCdp', 'controlled', 'shield', 'broadcast'])
    expect(audits.some((ev) => ev.type === 'tab_lend' && ev.clientId === 'harness:ok')).toBe(true)

    // 已借出不可重复交出
    await expect(
      lendTabDirectly(ctx, 'human', 'win_1', { tabId: tab.tabId, clientId: 'harness:ok' }, tracker),
    ).rejects.toMatchObject({ code: 'TAB_BUSY' })

    disposeClientLendTracker(tracker)
  })

  it('带 ttlMs 的主动借出在到期后自动触发两段收回并写审计', async () => {
    vi.useFakeTimers()
    try {
      const clock = new ManualClock(10_000)
      const { tabs, leases, sessionId } = setupStoreAndRegistry(clock)
      const tab = tabs.openHumanTab(sessionId, { url: 'https://example.com/' })
      const tracker = createClientLendTracker()
      const audits: Array<{ type: string }> = []
      const reclaimTab = vi.fn(async () => ({ ok: true as const }))

      const ctx = {
        core: {
          clock,
          pairing: { get: () => ({ clientId: 'harness:ok', displayName: 'Claude', revokedAt: null }) },
          grants: { listForClient: () => [] },
          onAudit: (ev: { type: string }) => audits.push(ev),
          onWarning: vi.fn(),
        },
        windowManager: {
          windows: new Map(),
          requireWindow: () => ({ host: {} }),
          windowIdShowingSession: () => 'win_1',
          notices: { raise: vi.fn() },
          broadcastAll: vi.fn(),
        },
        sessionHost: {
          tabs,
          leases,
          requireFoundTab: () => ({
            sessionId,
            windowId: 'win_1',
            runtime: {
              getEntry: () => ({ tabId: tab.tabId, url: 'https://example.com/' }),
              activateTab: vi.fn(),
              webContentsFor: () => ({}),
            },
          }),
          ensureCdp: vi.fn(async () => undefined),
          setControlledPolicy: vi.fn(async () => undefined),
          attachShieldFor: vi.fn(),
          tabGuard: { disposeTab: vi.fn() },
          reclaimTab,
        },
        writeGateSource: { supersedeForTab: vi.fn() },
      } as unknown as Context

      await lendTabDirectly(ctx, 'human', 'win_1', { tabId: tab.tabId, clientId: 'harness:ok', ttlMs: 500 }, tracker)
      await vi.advanceTimersByTimeAsync(500)
      expect(reclaimTab).toHaveBeenCalledWith('win_1', tab.tabId, 'menu')
      expect(audits.some((ev) => ev.type === 'lend.ttl_expired')).toBe(true)
      disposeClientLendTracker(tracker)
    } finally {
      vi.useRealTimers()
    }
  })

  it('CDP/闸门挂载失败时回滚 tab_lend，绝不留下未受控的借出标签', async () => {
    const clock = new ManualClock(10_000)
    const { tabs, leases, sessionId } = setupStoreAndRegistry(clock)
    const tab = tabs.openHumanTab(sessionId, { url: 'https://example.com/' })
    const audits: Array<{ type: string }> = []
    const ctx = {
      core: {
        clock,
        pairing: { get: () => ({ clientId: 'harness:ok', displayName: 'Claude', revokedAt: null }) },
        grants: { listForClient: () => [] },
        onAudit: (ev: { type: string }) => audits.push(ev),
        onWarning: vi.fn(),
      },
      windowManager: {
        windows: new Map(),
        requireWindow: () => ({ host: {} }),
        windowIdShowingSession: () => 'win_1',
        notices: { raise: vi.fn() },
        broadcastAll: vi.fn(),
      },
      sessionHost: {
        tabs,
        leases,
        requireFoundTab: () => ({
          sessionId,
          windowId: 'win_1',
          runtime: {
            getEntry: () => ({ tabId: tab.tabId, url: 'https://example.com/' }),
            activateTab: vi.fn(),
            webContentsFor: () => ({}),
          },
        }),
        ensureCdp: async () => {
          throw new GinkoError('STAGE_UNAVAILABLE', 'CDP 挂载失败')
        },
        setControlledPolicy: vi.fn(),
        attachShieldFor: vi.fn(),
        tabGuard: { disposeTab: vi.fn() },
      },
      writeGateSource: { supersedeForTab: vi.fn() },
    } as unknown as Context

    await expect(lendTabDirectly(ctx, 'human', 'win_1', { tabId: tab.tabId, clientId: 'harness:ok' })).rejects.toThrow(
      /CDP/,
    )
    expect(tabs.get(tab.tabId).lend).toBeUndefined()
    expect(audits.some((ev) => ev.type === 'tab.lend_failed')).toBe(true)
  })
})

describe('客户端断连处置 ②/③ 标签（tab-model §7）', () => {
  it('断连标 ② 已断开并发轻通知，空闲 ③ 立即释放，活跃 ③ 等租约释放后回收', async () => {
    vi.useFakeTimers()
    try {
      const clock = new ManualClock(10_000)
      const { tabs, leases, sessionId } = setupStoreAndRegistry(clock)
      const clientId = 'harness:c1'
      const visibleTab = tabs.openClientTab(sessionId, clientId, { url: 'https://a.example/', render: 'visible' })
      const idleBgTab = tabs.openClientTab(sessionId, clientId, { url: 'https://b.example/', render: 'background' })
      const busyBgTab = tabs.openClientTab(sessionId, clientId, { url: 'https://c.example/', render: 'background' })
      const activeLease = leases.acquire(busyBgTab.tabId, clientId)

      const entries = [
        { tabId: visibleTab.tabId, sessionId, url: 'https://a.example/' },
        { tabId: idleBgTab.tabId, sessionId, url: 'https://b.example/' },
        { tabId: busyBgTab.tabId, sessionId, url: 'https://c.example/' },
      ]
      const closedViews: string[] = []
      const runtime = {
        list: () => entries.filter((e) => !closedViews.includes(e.tabId)),
        closeClientTabView: (tabId: string) => closedViews.push(tabId),
        getActiveEntry: () => null,
      }
      const actions = new Map<string, { action: string; at: number }>()
      const notices: Array<{ message: string }> = []
      const audits: Array<{ type: string; [k: string]: unknown }> = []
      const tracker = createClientLendTracker()

      const ctx = {
        core: {
          clock,
          pairing: { get: () => ({ clientId, displayName: 'Codex', revokedAt: null }) },
          onAudit: (ev: { type: string }) => audits.push(ev),
          onWarning: vi.fn(),
        },
        windowManager: {
          windows: new Map(),
          windowIdShowingSession: () => 'win_1',
          notices: { raise: (_winId: string, input: { message: string }) => notices.push(input) },
          broadcastAll: vi.fn(),
        },
        sessionHost: {
          tabs,
          leases,
          sessionRuntime: { allRuntimes: () => [runtime] },
          noteAgentAction: (tabId: string, action: string) => actions.set(tabId, { action, at: clock.now() }),
          getAgentAction: (tabId: string) => actions.get(tabId),
          tabGuard: { cdp: () => undefined, disposeTab: vi.fn(), waitForPendingWrites: vi.fn(async () => true) },
        },
        writeGateSource: { supersedeForTab: vi.fn() },
      } as unknown as Context

      suspendClientLends(ctx, clientId, tracker)
      await Promise.resolve()

      // ② 保留、标已断开并弹出轻通知
      expect(tabs.has(visibleTab.tabId)).toBe(true)
      expect(actions.get(visibleTab.tabId)?.action).toBe('已断开')
      expect(notices).toHaveLength(1)
      expect(notices[0]?.message).toContain('Codex')

      // 空闲 ③ 立即释放并关闭 OSR 视图
      expect(tabs.has(idleBgTab.tabId)).toBe(false)
      expect(closedViews).toContain(idleBgTab.tabId)

      // 忙碌 ③ 暂未释放（存在活跃租约）
      expect(tabs.has(busyBgTab.tabId)).toBe(true)
      expect(
        audits.some((ev) => ev.type === 'client_tab.background_release_deferred' && ev.tabId === busyBgTab.tabId),
      ).toBe(true)

      // 租约释放后，轮询检测到空闲即自动回收 ③
      leases.release(busyBgTab.tabId, clientId, activeLease.callId, activeLease.generation)
      await vi.advanceTimersByTimeAsync(250)
      expect(tabs.has(busyBgTab.tabId)).toBe(false)
      expect(closedViews).toContain(busyBgTab.tabId)

      // 重连恢复 ② 断开标记
      resumeClientLends(ctx, clientId, tracker)
      expect(actions.get(visibleTab.tabId)?.action).toBe('操作中')
      expect(audits.some((ev) => ev.type === 'client_tab.reconnected' && ev.tabId === visibleTab.tabId)).toBe(true)

      disposeClientLendTracker(tracker)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('连按两次 Esc 紧急收回借出页（tab-model §3.3 / browser-shell §2.4）', () => {
  it('600ms 内非输入态连按两次 Escape 触发收回，超时/输入态/IME/其他键打断不触发', () => {
    let now = 1_000
    let lentTabId: string | null = 'tab_lent_1'
    const reclaimed: string[] = []
    const onKey = createDoubleEscReclaimTracker({
      activeLentTabId: () => lentTabId,
      onReclaim: (tabId) => reclaimed.push(tabId),
      now: () => now,
    })

    // 单次 Esc 不触发
    expect(onKey({ key: 'Escape' })).toBe(false)
    expect(reclaimed).toEqual([])

    // 600ms 内第二次 Esc 触发收回
    now += 400
    const preventDefault = vi.fn()
    expect(onKey({ key: 'Escape', preventDefault })).toBe(true)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(reclaimed).toEqual(['tab_lent_1'])

    // 超过 600ms 不触发
    now += 100
    expect(onKey({ key: 'Escape' })).toBe(false)
    now += 650
    expect(onKey({ key: 'Escape' })).toBe(false)
    expect(reclaimed).toEqual(['tab_lent_1'])

    // 中间插入其他键重置窗口
    now += 100
    expect(onKey({ key: 'a' })).toBe(false)
    now += 100
    expect(onKey({ key: 'Escape' })).toBe(false)
    expect(reclaimed).toEqual(['tab_lent_1'])

    // IME 组合态 / repeat / 输入框目标均不触发
    now += 100
    expect(onKey({ key: 'Escape', isComposing: true })).toBe(false)
    expect(onKey({ key: 'Escape', repeat: true })).toBe(false)
    expect(onKey({ key: 'Escape', target: { tagName: 'INPUT' } })).toBe(false)
    expect(onKey({ key: 'Escape', target: { tagName: 'DIV', isContentEditable: true } })).toBe(false)
    expect(reclaimed).toEqual(['tab_lent_1'])

    // 非借出标签不触发
    lentTabId = null
    now += 100
    expect(onKey({ key: 'Escape' })).toBe(false)
    now += 100
    expect(onKey({ key: 'Escape' })).toBe(false)
    expect(reclaimed).toEqual(['tab_lent_1'])
  })
})
