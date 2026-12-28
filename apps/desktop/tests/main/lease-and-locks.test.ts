/**
 * Wave 2A 单测：
 * - `TabLeaseManager` 接入全部 6 个 `page.*` 受控能力、心跳续租、围栏失效与 60s 过期清扫；
 * - `SessionLockManager`（`identity` 锁）串行化并发 `session_update`、`session_status` 锁观测、
 *   固定加锁序校验与删除会话不死锁。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import {
  GinkoError,
  ManualClock,
  MemoryBrowserStore,
  SessionLockManager,
  TabLeaseManager,
  createDefaultSessionPolicy,
  partitionKeyForSession,
  type Session,
} from '@ginko/browser-core'
import type { CommandInput, CommandName } from '@ginko/desktop-contracts'
import type { CapabilityHandler } from '@ginko/control-plane'
import { createBedrockContext } from '../../src/main/bedrock/context'
import type { SessionPartitionHost } from '../../src/adapters/partition'
import { bindPageNavWait } from '../../src/main/plugins/tabs-navigation/page-nav-wait'
import { bindPageInspectAct } from '../../src/main/plugins/tabs-navigation/page-inspect-act'
import { withTabLease } from '../../src/main/plugins/tabs-navigation/lease-helper'
import { bindSessionCommands } from '../../src/main/plugins/sessions/session-commands'

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  ipcMain: { on: () => {}, removeListener: () => {} },
  nativeTheme: {
    shouldUseDarkColors: false,
    themeSource: 'system',
    on: () => {},
    off: () => {},
  },
  nativeImage: { createFromBitmap: () => ({}) },
}))

const tempDirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

type Deferred<T = void> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createPageHarness(
  options: {
    owner?: 'human' | { clientId: string }
    evaluateEnabled?: boolean
    loadURL?: (url: string) => Promise<void>
    evaluate?: (expr: string) => Promise<unknown>
    leaseTtlMs?: number
    leaseHeartbeatMs?: number
  } = {},
) {
  const clock = new ManualClock(1_700_000_000_000)
  const leaseEvents: Array<{ type: string; [key: string]: unknown }> = []
  const leases = new TabLeaseManager({
    clock,
    limits: {
      LEASE_TTL_MS: options.leaseTtlMs ?? 30_000,
      LEASE_HEARTBEAT_MS: options.leaseHeartbeatMs ?? 10_000,
    },
    onEvent: (event) => leaseEvents.push(event),
  })
  const sessionLocks = new SessionLockManager()
  const handlers = new Map<CommandName, CapabilityHandler<CommandName>>()

  const tab = {
    tabId: 'tab_1',
    sessionId: 'ses_1',
    owner: options.owner ?? ({ clientId: 'harness:1' } as const),
  }
  const session: Session = {
    id: 'ses_1',
    name: '测试身份',
    color: 'azure',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: partitionKeyForSession('ses_1'),
    storagePath: '/tmp/Partitions/session/ses_1',
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: { ...createDefaultSessionPolicy(), evaluate: options.evaluateEnabled === true },
    createdAt: 1,
    lastUsedAt: 1,
    pinned: false,
    position: 0,
  }

  let currentUrl = 'https://example.com/start'
  const webContents = {
    id: 11,
    loadURL: vi.fn(async (url: string) => {
      if (options.loadURL !== undefined) await options.loadURL(url)
      currentUrl = url
    }),
    getURL: () => currentUrl,
    getTitle: () => '标题',
  }

  const runtime = {
    ensureTabPainting: vi.fn(),
    webContentsFor: () => webContents,
    goBackTab: vi.fn(() => ({ navigated: true, url: 'https://example.com/prev' })),
    goForwardTab: vi.fn(() => ({ navigated: true, url: 'https://example.com/next' })),
    reloadTab: vi.fn(),
  }

  const cdp = {
    click: vi.fn(async () => {}),
    hover: vi.fn(async () => {}),
    insertText: vi.fn(async () => {}),
    press: vi.fn(async () => {}),
    scroll: vi.fn(async () => {}),
  }

  const ctx = {
    emit: vi.fn(),
    capabilities: {
      bind: <C extends CommandName>(id: C, handler: CapabilityHandler<C>) => {
        handlers.set(id, handler as CapabilityHandler<CommandName>)
        return () => handlers.delete(id)
      },
    },
    windowManager: {
      broadcast: vi.fn(),
      scheduleBroadcast: vi.fn(),
      broadcastAll: vi.fn(),
    },
    core: {
      onAudit: vi.fn(),
    },
    sessionHost: {
      leases,
      sessionLocks,
      sessions: {
        get: () => session,
        isBound: () => false,
      },
      getWriteGateStatus: () => ({ status: 'unprotected' as const, ruleCount: 0 }),
      noteAgentAction: vi.fn(),
      findTab: (tabId: string) =>
        tabId === tab.tabId ? { sessionId: tab.sessionId, windowId: 'win_1', runtime } : null,
      requireFoundTab: (tabId: string) => {
        if (tabId !== tab.tabId) throw new GinkoError('NOT_FOUND', `标签不存在：${tabId}`)
        return { sessionId: tab.sessionId, windowId: 'win_1', runtime }
      },
      tabs: {
        get: (tabId: string) => {
          if (tabId !== tab.tabId) throw new GinkoError('NOT_FOUND', `标签不存在：${tabId}`)
          return tab
        },
        markReadBy: vi.fn(),
      },
      ensureCdp: vi.fn(async () => cdp),
      tabGuard: {
        probe: {
          resolve: vi.fn(async () => ({ found: true, rect: { x: 10, y: 20, width: 40, height: 20 } })),
          verifyValue: vi.fn(async () => ({ found: true, matched: true })),
          selectOption: vi.fn(async () => ({ found: true, matched: true })),
        },
        evaluate: vi.fn(async (_wc: unknown, expr: string) =>
          options.evaluate !== undefined ? options.evaluate(expr) : { value: 42 },
        ),
      },
    },
  } as unknown as Context

  bindPageNavWait(ctx)
  bindPageInspectAct(ctx)

  const call = <C extends CommandName>(id: C, input: CommandInput<C>, clientId = 'harness:1') => {
    const handler = handlers.get(id)
    if (handler === undefined) throw new Error(`未绑定能力：${id}`)
    return handler(input as never, { clientId, windowId: 'win_1' })
  }

  return { ctx, clock, leases, sessionLocks, leaseEvents, call, runtime, webContents, cdp }
}

describe('TabLeaseManager 接入、心跳续租与过期清扫', () => {
  it('6 个 page.* 受控能力均受租约互斥保护，human 调用不取租约', async () => {
    const gate = deferred()
    const h = createPageHarness({
      evaluateEnabled: true,
      loadURL: () => gate.promise,
    })

    // 1. page_navigate 持租约期间，同标签并发的 page_back/forward/reload/act/evaluate 一律 TAB_BUSY
    const navPending = h.call('page_navigate', { tabId: 'tab_1', url: 'https://example.com/a' }, 'harness:1')
    expect(h.leases.isHeld('tab_1', 'harness:1')).toBe(true)

    await expect(h.call('page_back', { tabId: 'tab_1' }, 'harness:1')).rejects.toMatchObject({ code: 'TAB_BUSY' })
    await expect(h.call('page_forward', { tabId: 'tab_1' }, 'harness:1')).rejects.toMatchObject({ code: 'TAB_BUSY' })
    await expect(h.call('page_reload', { tabId: 'tab_1' }, 'harness:1')).rejects.toMatchObject({ code: 'TAB_BUSY' })
    await expect(
      h.call('page_act', { tabId: 'tab_1', kind: 'press', ref: 'Enter' }, 'harness:1'),
    ).rejects.toMatchObject({ code: 'TAB_BUSY' })
    await expect(h.call('page_evaluate', { tabId: 'tab_1', expression: '1+1' }, 'harness:1')).rejects.toMatchObject({
      code: 'TAB_BUSY',
    })

    gate.resolve()
    await navPending
    expect(h.leases.current('tab_1')).toBeNull()

    // 2. 释放后 5 个动作依次获取并释放租约
    const beforeCount = h.leaseEvents.filter((e) => e.type === 'lease.acquired').length
    await h.call('page_back', { tabId: 'tab_1' }, 'harness:1')
    await h.call('page_forward', { tabId: 'tab_1' }, 'harness:1')
    await h.call('page_reload', { tabId: 'tab_1' }, 'harness:1')
    await h.call('page_act', { tabId: 'tab_1', kind: 'press', ref: 'Enter' }, 'harness:1')
    await h.call('page_evaluate', { tabId: 'tab_1', expression: '1+1' }, 'harness:1')
    const afterAcquired = h.leaseEvents.filter((e) => e.type === 'lease.acquired').length
    const afterReleased = h.leaseEvents.filter((e) => e.type === 'lease.released').length
    expect(afterAcquired - beforeCount).toBe(5)
    expect(afterReleased).toBe(afterAcquired)
    expect(h.leases.current('tab_1')).toBeNull()

    // 3. human 调用不取租约
    const hHuman = createPageHarness({ owner: 'human', evaluateEnabled: true })
    await hHuman.call('page_navigate', { tabId: 'tab_1', url: 'https://example.com/human' }, 'human')
    await hHuman.call('page_reload', { tabId: 'tab_1' }, 'human')
    expect(hHuman.leaseEvents).toHaveLength(0)
  })

  it('长调用期间定时心跳 renew 续租；中途 revoke 自动停表且 loadURL 后 verify 返 LEASE_LOST，不覆盖主异常', async () => {
    vi.useFakeTimers()
    const navGate = deferred()
    const h = createPageHarness({
      leaseTtlMs: 300,
      leaseHeartbeatMs: 100,
      loadURL: () => navGate.promise,
    })

    const navPromise = h.call('page_navigate', { tabId: 'tab_1', url: 'https://example.com/slow' }, 'harness:1')
    const initialExpires = h.leases.current('tab_1')?.expiresAt ?? 0

    // 推进 250ms（超过 2 次心跳），手动时钟同步推进：租约持续被 renew 仍有效
    h.clock.advance(100)
    await vi.advanceTimersByTimeAsync(100)
    h.clock.advance(100)
    await vi.advanceTimersByTimeAsync(100)
    const renewedCount = h.leaseEvents.filter((e) => e.type === 'lease.renewed').length
    expect(renewedCount).toBeGreaterThanOrEqual(2)
    expect(h.leases.current('tab_1')?.expiresAt ?? 0).toBeGreaterThan(initialExpires)

    // 中途吊销租约：心跳失败自动停表，loadURL 完成后 verify 立即抛出 LEASE_LOST
    h.leases.revoke('tab_1')
    h.clock.advance(100)
    await vi.advanceTimersByTimeAsync(100)
    const renewedAfterRevoke = h.leaseEvents.filter((e) => e.type === 'lease.renewed').length
    expect(renewedAfterRevoke).toBe(renewedCount)

    navGate.resolve()
    await expect(navPromise).rejects.toMatchObject({ code: 'LEASE_LOST' })

    // release 容错：主操作抛出自定义错误且租约已吊销，不覆盖主异常
    const hErr = createPageHarness({
      loadURL: async () => {
        hErr.leases.revoke('tab_1')
        throw new GinkoError('STAGE_UNAVAILABLE', '导航网络错误')
      },
    })
    await expect(
      hErr.call('page_navigate', { tabId: 'tab_1', url: 'https://example.com/err' }, 'harness:1'),
    ).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE', message: '导航网络错误' })

    // 同标签前端鉴权重定向触发 ERR_ABORTED (-3)：不误报 STAGE_UNAVAILABLE，正常返回落地 URL
    const hRedirect = createPageHarness({
      loadURL: async () => {
        const abortErr = Object.assign(new Error("ERR_ABORTED (-3) loading 'https://example.com/login'"), {
          errno: -3,
        })
        throw abortErr
      },
    })
    await expect(
      hRedirect.call('page_navigate', { tabId: 'tab_1', url: 'https://example.com/console' }, 'harness:1'),
    ).resolves.toEqual({ url: 'https://example.com/start', title: '标题' })

    // 若 ERR_ABORTED 同时伴随租约已被收回（如人点击遮罩收回），仍严格抛 LEASE_LOST
    const hReclaimAbort = createPageHarness({
      loadURL: async () => {
        hReclaimAbort.leases.revoke('tab_1')
        throw Object.assign(new Error('ERR_ABORTED (-3)'), { errno: -3 })
      },
    })
    await expect(
      hReclaimAbort.call('page_navigate', { tabId: 'tab_1', url: 'https://example.com/console' }, 'harness:1'),
    ).rejects.toMatchObject({ code: 'LEASE_LOST' })
  })

  it('SessionHost 60s 周期定时器自动清扫过期租约并审计 lease.expired', async () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), 'ginko-lease-sweep-'))
    tempDirs.push(dir)
    const clock = new ManualClock(1_700_000_000_000)
    const audits: Array<{ type: string; [key: string]: unknown }> = []
    const bedrock = createBedrockContext({
      store: new MemoryBrowserStore(),
      clock,
      partitions: {} as SessionPartitionHost,
      paths: {
        userDataDir: dir,
        sessionDataDir: join(dir, 'sessions'),
        shellEntry: { type: 'url', url: 'about:blank' },
        preloadPath: join(dir, 'preload.js'),
        mcpSocketPath: join(dir, 'mcp.sock'),
        mcpBridgePath: join(dir, 'mcp.js'),
        trayIconPath: join(dir, 'tray.png'),
      },
      bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
      chromeImporter: {} as never,
      onAudit: (ev) => audits.push(ev),
    })

    const lease = bedrock.sessionHost.leases.acquire('tab_stale', 'harness:crashed')
    expect(bedrock.sessionHost.leases.isHeld('tab_stale')).toBe(true)

    // 推进时钟越过 LEASE_TTL_MS，再触发 60s 周期扫除
    clock.advance(lease.expiresAt - clock.now() + 1_000)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(bedrock.sessionHost.leases.current('tab_stale')).toBeNull()
    expect(audits).toContainEqual({ type: 'lease.expired', tabId: 'tab_stale', holder: 'harness:crashed' })
  })
})

describe('SessionLockManager 身份锁接入与锁序约束', () => {
  function createSessionLockHarness() {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-ses-lock-'))
    tempDirs.push(dir)
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
    const bedrock = createBedrockContext({
      store,
      clock,
      partitions: {
        getNativeUserAgent: () => 'Mozilla/5.0 Chrome/130',
        getLiveStoragePath: () => null,
        destroyPartitionData: async () => {},
      } as unknown as SessionPartitionHost,
      paths: {
        userDataDir: dir,
        sessionDataDir: join(dir, 'sessions'),
        shellEntry: { type: 'url', url: 'about:blank' },
        preloadPath: join(dir, 'preload.js'),
        mcpSocketPath: join(dir, 'mcp.sock'),
        mcpBridgePath: join(dir, 'mcp.js'),
        trayIconPath: join(dir, 'tray.png'),
      },
      bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
      chromeImporter: {} as never,
    })

    const sessionA = bedrock.sessionHost.sessions.create(
      {
        name: '身份 A',
        storagePath: join(dir, 'sessions', 'Partitions', 'session', 'ses_a'),
      },
      { id: 'ses_a' },
    )
    const sessionB = bedrock.sessionHost.sessions.create(
      {
        name: '身份 B',
        storagePath: join(dir, 'sessions', 'Partitions', 'session', 'ses_b'),
      },
      { id: 'ses_b' },
    )

    bindSessionCommands(bedrock.ctx)
    return { bedrock, sessionA, sessionB }
  }

  it('并发 session_update 同会话严格 FIFO 串行且 session_status 实时反映锁状态；跨会话互不阻塞', async () => {
    const { bedrock, sessionA, sessionB } = createSessionLockHarness()
    const order: string[] = []
    const firstProxyGate = deferred()
    let proxyCallsA = 0

    bedrock.sessionHost.electronSessions.set(sessionA.id, {
      setProxy: vi.fn(async () => {
        proxyCallsA += 1
        const seq = proxyCallsA
        order.push(`a-start-${seq}`)
        if (seq === 1) await firstProxyGate.promise
        order.push(`a-end-${seq}`)
      }),
      closeAllConnections: vi.fn(async () => {}),
    } as never)

    bedrock.sessionHost.electronSessions.set(sessionB.id, {
      setProxy: vi.fn(async () => {
        order.push('b-done')
      }),
      closeAllConnections: vi.fn(async () => {}),
    } as never)

    const update1 = bedrock.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'session_update',
      rawInput: { sessionId: sessionA.id, patch: { name: 'A-1', proxy: { mode: 'direct' } } },
    })
    const update2 = bedrock.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'session_update',
      rawInput: { sessionId: sessionA.id, patch: { name: 'A-2', proxy: { mode: 'system' } } },
    })

    // 等微任务推进：第 1 个进入 setProxy 持锁，第 2 个在 FIFO 队列等待
    await vi.waitFor(() => {
      expect(bedrock.sessionHost.sessionLocks.stats(sessionA.id)).toEqual({
        identityHeld: true,
        writeHeld: false,
        waiters: 1,
      })
    })

    // session_status 返回实时锁统计
    const statusMid = await bedrock.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'session_status',
      rawInput: { sessionId: sessionA.id },
    })
    expect(statusMid.ok).toBe(true)
    if (statusMid.ok) {
      expect((statusMid.data as { locks: unknown }).locks).toEqual({
        identityHeld: true,
        writeHeld: false,
        waiters: 1,
      })
    }

    // 不同会话 B 并发更新不被 A 阻塞
    const updateB = await bedrock.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'session_update',
      rawInput: { sessionId: sessionB.id, patch: { name: 'B-1', proxy: { mode: 'direct' } } },
    })
    expect(updateB.ok).toBe(true)
    expect(order).toEqual(['a-start-1', 'b-done'])

    firstProxyGate.resolve()
    const [r1, r2] = await Promise.all([update1, update2])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect(order).toEqual(['a-start-1', 'b-done', 'a-end-1', 'a-start-2', 'a-end-2'])
    expect(bedrock.sessionHost.sessions.get(sessionA.id).name).toBe('A-2')
    expect(bedrock.sessionHost.sessionLocks.stats(sessionA.id)).toEqual({
      identityHeld: false,
      writeHeld: false,
      waiters: 0,
    })
  })

  it('已持会话锁时尝试逆序取标签租约立即拒绝（固定锁序 tab-lease → session-lock）；revokeSession 不死锁', async () => {
    const { bedrock, sessionA } = createSessionLockHarness()
    await bedrock.sessionHost.sessionLocks.withSessionLock(sessionA.id, 'identity', async () => {
      await expect(withTabLease(bedrock.ctx, 'tab_1', 'harness:1', () => 'nope')).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        details: { reason: 'lock_order_violation' },
      })
    })

    // 会话删除吊销：等待者收到 LEASE_LOST 而不死锁
    const holdGate = deferred()
    const holder = bedrock.sessionHost.sessionLocks.withSessionLock(sessionA.id, 'identity', () => holdGate.promise)
    const waiter = bedrock.sessionHost.sessionLocks.withSessionLock(sessionA.id, 'identity', () => 'should-fail')
    await vi.waitFor(() => expect(bedrock.sessionHost.sessionLocks.stats(sessionA.id).waiters).toBe(1))
    bedrock.sessionHost.sessionLocks.revokeSession(sessionA.id)
    await expect(waiter).rejects.toMatchObject({ code: 'LEASE_LOST' })
    holdGate.resolve()
    await holder
  })
})
