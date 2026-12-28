/**
 * Section 3 主进程 Bedrock / Runtime / Decision / Event / Notice / Auth 隐式不变量回归测试。
 * 覆盖：BR-SH1, BR-SH2, BR-SH3, BR-SH4, BR-SH6, BR-WM1, BR-WM2, BR-WM4, BR-WM5,
 *       BR-PRJ2, BR-SHUT1, BR-AUTH1, BR-EVT2, BR-DEC2, BR-SR1, BR-SR4。
 */
import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Context } from '../../src/main/bedrock/api'
import {
  createDefaultSessionPolicy,
  ManualClock,
  MemoryBrowserStore,
  newId,
  partitionKeyForSession,
  SessionRegistry,
  TabLeaseManager,
  TabRegistry,
  type Session,
} from '@ginko/browser-core'
import type { SurfaceSpec } from '@ginko/desktop-contracts'
import type { AuditLog, CapabilityRegistry } from '@ginko/control-plane'

const { appEmitter, appQuitMock } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: EE } = require('node:events') as typeof import('node:events')
  return { appEmitter: new EE(), appQuitMock: vi.fn() }
})

vi.mock('electron', () => ({
  app: Object.assign(appEmitter, {
    quit: appQuitMock,
    exit: vi.fn(),
    isPackaged: false,
    focus: vi.fn(),
  }),
  globalShortcut: { unregisterAll: vi.fn() },
  nativeTheme: { shouldUseDarkColors: false, themeSource: 'system' },
  dialog: { showMessageBox: vi.fn() },
  clipboard: { readText: vi.fn(() => '') },
  screen: {
    getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    getAllDisplays: () => [{ id: 1, workArea: { x: 0, y: 0, width: 1440, height: 900 } }],
  },
}))

import { installSeams } from '../../src/main/bedrock/seams'
import {
  createSessionInternalOf,
  ensurePartitionOf,
  reapplyProxiesOf,
  type SessionMountHost,
} from '../../src/main/bedrock/session-host-mount'
import { reclaimFocusedWindowTab, reclaimTab } from '../../src/main/bedrock/session-host-reclaim'
import { handleActiveTabChanged } from '../../src/main/bedrock/session-host-shield'
import { activateSession, switchSession } from '../../src/main/bedrock/window-lifecycle-ops'
import { hideWindowToTray } from '../../src/main/bedrock/window-close-ops'
import { attachAppLifecycle, shutdownAll, type ShutdownTarget } from '../../src/main/bedrock/shutdown'
import { WindowManager } from '../../src/main/bedrock/window-manager'
import type { ProxyResolverProvider, WindowManagerService, WindowState } from '../../src/main/bedrock/types-host'
import { DecisionService } from '../../src/main/decision/service'
import { EventHub } from '../../src/main/event/hub'
import { HttpAuthManager, type HttpAuthTarget } from '../../src/main/http-auth'
import { NoticeCenter } from '../../src/main/notice-center'
import { NetworkActivityTracker } from '../../src/main/session-runtime/network-activity-tracker'
import { find } from '../../src/main/session-runtime/tab-features'
import {
  activateTab,
  attachActiveToWindow,
  type TabBindingHost,
} from '../../src/main/session-runtime/tab-window-binding'
import { normalizeSurfaceRequest, SurfaceManager } from '../../src/main/surface-model'
import { createWindowRecord } from '../../src/main/window-focus'
import { planWindowViews } from '../../src/main/window-runtime/plan'

function makeSession(overrides: Partial<Session> = {}): Session {
  const id = overrides.id ?? newId('ses', 1)
  return {
    id,
    name: '身份',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: partitionKeyForSession(id),
    storagePath: `/tmp/Partitions/session/${id}`,
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: 1,
    lastUsedAt: 1,
    ...overrides,
  }
}

describe('Section 3 主进程隐式不变量回归（BR-SH* / BR-WM* / BR-PRJ2 / BR-SHUT1 / BR-AUTH1 / BR-EVT2 / BR-DEC2 / BR-SR*）', () => {
  it('BR-SH1：并发 reapplyProxiesOf 序列化不回写旧代理，ensurePartitionOf 挂载期间代理变更自动补算', async () => {
    const store = new MemoryBrowserStore()
    const s1 = makeSession({ id: 'ses_01jz5r2k7m8n9p0q1r2s3t4v5a' })
    const s2 = makeSession({ id: 'ses_01jz5r2k7m8n9p0q1r2s3t4v5b' })
    store.insertSession(s1)
    store.insertSession(s2)

    let currentRules = 'http://127.0.0.1:10001'
    let appliedS1: string[] = []
    let releaseFirstSetProxy!: () => void
    let firstSetProxyStarted!: () => void
    const firstSetProxyReady = new Promise<void>((r) => {
      firstSetProxyStarted = r
    })
    let callIdx = 0
    const s1Electron = {
      setProxy: vi.fn(async (cfg: { proxyRules?: string }) => {
        callIdx += 1
        if (callIdx === 1) {
          firstSetProxyStarted()
          await new Promise<void>((r) => {
            releaseFirstSetProxy = r
          })
        }
        appliedS1.push(cfg.proxyRules ?? 'direct')
      }),
      closeAllConnections: vi.fn(async () => undefined),
    }

    const host = {
      electronSessions: new Map([[s1.id, s1Electron]]),
      proxyBlocked: new Set<string>(),
      downloadWired: new Set<string>(),
      sessionDataDir: '/tmp',
      sessionRuntime: { get: () => null },
      partitions: {
        mount: vi.fn(),
        getLiveStoragePath: () => null,
      },
      onAuditFn: vi.fn(),
    } as unknown as SessionMountHost

    const ctx = {
      core: { store, clock: new ManualClock(100), onAudit: vi.fn(), onWarning: vi.fn() },
      proxyResolver: {
        resolve: () => ({
          config: { mode: 'fixed_servers' as const, rules: currentRules },
          source: 'software' as const,
        }),
      },
      windowManager: { broadcastAll: vi.fn() },
      emit: vi.fn(),
    } as unknown as Context

    // 1) 并发 reapplyProxiesOf：c1 正在慢速 setProxy(A) 时触发 c2(B)，最终代理必为 B
    const p1 = reapplyProxiesOf(host, ctx)
    await firstSetProxyReady
    currentRules = 'http://127.0.0.1:20002'
    const p2 = reapplyProxiesOf(host, ctx)
    releaseFirstSetProxy()
    await Promise.all([p1, p2])
    expect(appliedS1).toEqual(['http://127.0.0.1:10001', 'http://127.0.0.1:20002'])

    // 2) ensurePartitionOf 正在挂载 s2(rules=20002) 时触发 reapplyProxiesOf(rules=30003) → 挂载完成立即补算为 30003
    let releaseMount!: () => void
    let mountStarted!: () => void
    const mountReady = new Promise<void>((r) => {
      mountStarted = r
    })
    const s2Applied: string[] = []
    const s2Electron = {
      setProxy: vi.fn(async (cfg: { proxyRules?: string }) => {
        s2Applied.push(cfg.proxyRules ?? 'direct')
      }),
      closeAllConnections: vi.fn(async () => undefined),
    }
    ;(host.partitions.mount as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      mountStarted()
      await new Promise<void>((r) => {
        releaseMount = r
      })
      return { electronSession: s2Electron, storagePath: s2.storagePath }
    })

    const mountPromise = ensurePartitionOf(host, ctx, s2)
    await mountReady
    currentRules = 'http://127.0.0.1:30003'
    await reapplyProxiesOf(host, ctx)
    releaseMount()
    await mountPromise
    expect(s2Applied.at(-1)).toBe('http://127.0.0.1:30003')
  })

  it('BR-SH2：createSessionInternalOf 先落库再发 ginko:session/mounted；create 失败时回滚不泄漏挂载', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(10_000)
    const sessions = new SessionRegistry({ store, clock, sessionDataDir: '/tmp/ginko' })
    const unmounted: string[] = []
    const mountedSawSession: boolean[] = []

    const host = {
      sessions,
      electronSessions: new Map(),
      proxyBlocked: new Set<string>(),
      downloadWired: new Set<string>(),
      sessionDataDir: '/tmp/ginko',
      partitions: {
        mount: vi.fn(async (ses: Session) => ({
          electronSession: { setProxy: vi.fn(async () => undefined), on: vi.fn() },
          storagePath: ses.storagePath,
        })),
        getLiveStoragePath: (id: string) => `/tmp/ginko/Partitions/session/${id}`,
        unmount: (id: string) => unmounted.push(id),
      },
      onAuditFn: vi.fn(),
    } as unknown as SessionMountHost

    const ctx = {
      core: { store, clock, onAudit: vi.fn(), onWarning: vi.fn() },
      proxyResolver: { resolve: () => ({ config: { mode: 'system' as const }, source: 'system' as const }) },
      emit: vi.fn((event: string, sessionId: string) => {
        if (event === 'ginko:session/mounted') {
          // 监听者收到 mounted 时 sessions.get 必须成功
          mountedSawSession.push(sessions.get(sessionId).id === sessionId)
        }
      }),
    } as unknown as Context

    const created = await createSessionInternalOf(host, ctx, { name: 'A店' })
    expect(mountedSawSession).toEqual([true])
    expect(host.electronSessions.has(created.id)).toBe(true)

    // sessions.create 抛错时，electronSessions / downloadWired / proxyBlocked 不泄漏且不发 mounted
    const spyCreate = vi.spyOn(sessions, 'create').mockImplementationOnce(() => {
      throw new Error('db write boom')
    })
    const prevEmitCount = (ctx.emit as ReturnType<typeof vi.fn>).mock.calls.length
    await expect(createSessionInternalOf(host, ctx, { name: 'B店' })).rejects.toThrow('db write boom')
    spyCreate.mockRestore()
    expect(host.electronSessions.size).toBe(1)
    expect(host.downloadWired.size).toBe(1)
    expect(unmounted).toHaveLength(1)
    expect((ctx.emit as ReturnType<typeof vi.fn>).mock.calls.length).toBe(prevEmitCount)
  })

  it('BR-SH3：等待结清期间标签关闭仍闭环审计并广播；forced reclaim_stuck 释放 keepalive；快捷键覆盖 suspended', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(50_000)
    const leases = new TabLeaseManager({ clock })
    const tabs = new TabRegistry({ store, clock, leases })
    const sessionId = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5a'
    store.insertSession(makeSession({ id: sessionId }))
    const tab1 = tabs.openHumanTab(sessionId, { url: 'https://a.test' })
    tabs.requestLend(tab1.tabId, 'cli_1', 'r1')
    tabs.approveLend(tab1.tabId, 'human')

    const auditResults: Array<{ originAuditId: string; resultState: string }> = []
    const broadcasts: number[] = []
    const unparked: unknown[] = []
    const fakeView = { webContents: { focus: vi.fn(), setBackgroundThrottling: vi.fn() } }
    let releaseWait!: (settled: boolean) => void

    const cdp = { beginDrain: vi.fn(), pendingWriteCount: 1 }
    const host = {
      tabs,
      keepalive: { unpark: (v: unknown) => unparked.push(v) },
      tabGuard: {
        cdp: () => cdp,
        waitForPendingWrites: () =>
          new Promise<boolean>((resolve) => {
            releaseWait = resolve
          }),
        disposeTab: vi.fn(),
      },
      sessionRuntime: {
        get: () => ({
          peekEntry: (id: string) =>
            id === tab1.tabId || id === tab2.tabId ? { tabId: id, view: fakeView } : undefined,
          getActiveEntry: () => ({ tabId: tab3.tabId }),
        }),
      },
      requireFoundTab: () => ({ runtime: { webContentsFor: () => fakeView.webContents } }),
      setControlledPolicy: vi.fn(async () => undefined),
      reclaimTab: vi.fn(async () => ({ ok: true as const })),
      takeOverTab: vi.fn(async () => ({ ok: true as const, newTabId: null })),
    }

    const winState = {
      sessionId,
      record: createWindowRecord('w1', { x: 0, y: 0, width: 1000, height: 800 }),
      host: { detachShield: vi.fn() },
    }
    const ctx = {
      core: {
        auditLog: {
          appendIntent: () => ({ auditId: 'aud_1' }),
          appendResult: (e: { originAuditId: string; resultState: string }) => auditResults.push(e),
          markResultUnknown: vi.fn(),
        },
        onAudit: vi.fn(),
        onWarning: vi.fn(),
      },
      writeGateSource: { supersedeForTab: vi.fn() },
      windowManager: {
        windowIdShowingSession: () => 'w1',
        focusedWindowId: () => 'w1',
        windows: new Map([['w1', winState]]),
        broadcastAll: () => broadcasts.push(1),
        reportError: vi.fn(),
      },
    } as unknown as Context

    // (1) 等待结清期间 tab1 被并发收回并关闭 → 不抛 NOT_FOUND，写完 appendResult 并 broadcastAll
    const pReclaim = reclaimTab(host as never, ctx, 'w1', tab1.tabId, 'shortcut')
    tabs.finishReclaim(tab1.tabId)
    tabs.closeTab(tab1.tabId)
    releaseWait(true)
    await expect(pReclaim).resolves.toEqual({ ok: true })
    expect(auditResults).toHaveLength(1)
    expect(broadcasts.length).toBeGreaterThanOrEqual(1)

    // (2) forced reclaim_stuck 分支释放 parked_keepalive
    const tab2 = tabs.openHumanTab(sessionId, { url: 'https://b.test' })
    tabs.requestLend(tab2.tabId, 'cli_1', 'r2')
    tabs.approveLend(tab2.tabId, 'human')
    tabs.parkKeepalive(tab2.tabId)
    expect(tabs.get(tab2.tabId).mount).toBe('parked_keepalive')
    const pStuck = reclaimTab(host as never, ctx, 'w1', tab2.tabId, 'shortcut')
    releaseWait(false)
    await pStuck
    // 二次强收走 stuck 分支
    await reclaimTab(host as never, ctx, 'w1', tab2.tabId, 'shortcut')
    expect(unparked).toHaveLength(1)
    expect(tabs.get(tab2.tabId).mount).toBe('detached_idle')

    // (3) reclaimFocusedWindowTab 支持 status === 'suspended'
    const tab3 = tabs.openHumanTab(sessionId, { url: 'https://c.test' })
    tabs.requestLend(tab3.tabId, 'cli_1', 'r3')
    tabs.approveLend(tab3.tabId, 'human')
    tabs.suspendLend(tab3.tabId, 'cli_1')
    expect(tabs.get(tab3.tabId).lend?.status).toBe('suspended')
    reclaimFocusedWindowTab(host as never, ctx, 'shortcut')
    expect(host.reclaimTab).toHaveBeenCalledWith('w1', tab3.tabId, 'shortcut')
  })

  it('BR-SH4：受控标签激活不抢焦点给 pageView；planWindowViews 在非借出态清洗陈旧 shield 焦点；切回普通标签重置 baseFocus', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1000)
    const leases = new TabLeaseManager({ clock })
    const tabs = new TabRegistry({ store, clock, leases })
    const sessionId = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5a'
    store.insertSession(makeSession({ id: sessionId }))
    const humanTab = tabs.openHumanTab(sessionId, { url: 'https://a.test' })
    tabs.requestLend(humanTab.tabId, 'cli_1', 'operate')
    tabs.approveLend(humanTab.tabId, 'human')

    const pageFocus = vi.fn()
    const fakeWc = { focus: pageFocus, setAudioMuted: vi.fn(), setBackgroundThrottling: vi.fn() }
    const entry = {
      tabId: humanTab.tabId,
      sessionId,
      owner: 'human' as const,
      render: 'visible' as const,
      url: 'https://a.test',
      title: 'A',
      view: { webContents: fakeWc },
      osrWindow: null,
      muted: false,
      lastActiveAt: 0,
    }
    const bindingHost = {
      deps: {
        sessionId,
        clock,
        tabs,
        sessions: { setLastActiveTabUrl: vi.fn(), touch: vi.fn() },
        onTabActivated: vi.fn(),
        onChanged: vi.fn(),
      },
      boundWindow: { windowId: 'w1', attachPage: vi.fn(), detachPage: vi.fn(), setTitle: vi.fn() },
      activeTabId: null,
      mirrorTabId: null,
      mirrorLastFrameAt: new Map(),
      mirrorListeners: new Map(),
      getEntry: () => entry,
      peekEntry: () => entry,
      getActiveEntry: () => null,
      webContentsOf: () => fakeWc,
      listForSession: () => [entry],
      listClientTabs: () => [],
      applyZoom: vi.fn(),
      updateWindowTitle: vi.fn(),
      persistOpenTabs: vi.fn(),
      stopFind: vi.fn(),
    } as unknown as TabBindingHost

    activateTab(bindingHost, humanTab.tabId)
    expect(pageFocus).not.toHaveBeenCalled()

    attachActiveToWindow(bindingHost, bindingHost.boundWindow!)
    expect(pageFocus).not.toHaveBeenCalled()

    // planWindowViews：lendingActive === false 时，focus=['shield'] 必须清洗为 'page'
    const plan = planWindowViews({
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      contentRect: { x: 200, y: 80, width: 1000, height: 720 },
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [],
      noticeCount: 0,
      focus: ['shield'],
      generation: 1,
    })
    expect(plan.focusOwner).toBe('page')

    // handleActiveTabChanged 切回未借出普通标签时重置 baseFocus 为 'page'
    const normalTab = tabs.openHumanTab(sessionId, { url: 'https://normal.test' })
    const winState = {
      sessionId,
      record: { ...createWindowRecord('w1', { x: 0, y: 0, width: 1200, height: 800 }), focus: ['shield'] as const },
      host: { shieldTab: humanTab.tabId, detachShield: vi.fn() },
    }
    handleActiveTabChanged(
      { tabs } as never,
      {
        windowManager: {
          windows: new Map([['w1', winState]]),
          applyPlan: vi.fn(),
        },
      } as unknown as Context,
      'w1',
      normalTab.tabId,
    )
    expect(winState.record.focus[0]).toBe('page')
  })

  it('BR-SH6：所有 Seam 及 useMirrorStateResolver 支持任意乱序 dispose，A 先卸载时立即清理且 B 卸载后不复活 A', async () => {
    const ctx = new Context()
    installSeams(ctx, { bind: () => () => {}, register: () => () => {} } as unknown as CapabilityRegistry)

    const aUnsub = vi.fn()
    const bUnsub = vi.fn()
    let aTrigger: (() => void) | undefined
    const providerA: ProxyResolverProvider = {
      resolve: () => ({ config: { mode: 'direct' }, source: 'software', label: 'A' }),
      onDidChange: (cb) => {
        aTrigger = cb
        return aUnsub
      },
    }
    const providerB: ProxyResolverProvider = {
      resolve: () => ({ config: { mode: 'direct' }, source: 'software', label: 'B' }),
      onDidChange: () => bUnsub,
    }

    const changeEvents: string[] = []
    ctx.proxyResolver.onDidChange(() => {
      changeEvents.push(ctx.proxyResolver.resolve(makeSession()).label ?? 'default')
    })

    const disposeA = ctx.proxyResolver.useProvider(providerA)
    const disposeB = ctx.proxyResolver.useProvider(providerB)
    expect(ctx.proxyResolver.resolve(makeSession()).label).toBe('B')

    // A 先于 B 卸载：立即解绑 A 的 onDidChange 监听，且 B 仍生效
    disposeA()
    expect(aUnsub).toHaveBeenCalledTimes(1)
    expect(ctx.proxyResolver.resolve(makeSession()).label).toBe('B')
    // 即使 A 误触回调也不应触发 change
    const beforeTrigger = changeEvents.length
    aTrigger?.()
    expect(changeEvents.length).toBe(beforeTrigger)

    // B 后卸载：回退到默认 system，绝不复活已卸载的 A
    disposeB()
    expect(bUnsub).toHaveBeenCalledTimes(1)
    expect(ctx.proxyResolver.resolve(makeSession()).source).toBe('system')

    // EntityResolver / PermissionBroker / DownloadBroker / WriteGateSource 乱序卸载同样不复活 A
    const offBmA = ctx.entityResolvers.useBookmarkResolver(() => ({ sessionId: 'ses_A' }))
    const offBmB = ctx.entityResolvers.useBookmarkResolver(() => ({ sessionId: 'ses_B' }))
    offBmA()
    expect(ctx.entityResolvers.lookupBookmark('x')).toEqual({ sessionId: 'ses_B' })
    offBmB()
    expect(ctx.entityResolvers.lookupBookmark('x')).toBeNull()

    const offPermA = ctx.permissionBroker.useProvider({ check: () => true, request: async () => true })
    const offPermB = ctx.permissionBroker.useProvider({ check: () => true, request: async () => true })
    offPermA()
    offPermB()
    expect(ctx.permissionBroker.check({ sessionId: 's', origin: 'https://a.test', permission: 'camera' })).toBe(false)

    // WindowManager.useMirrorStateResolver 乱序卸载
    const clock = new ManualClock(1000)
    const wm = new WindowManager(ctx, {
      clock,
      auditLog: {} as AuditLog,
      confirmations: { list: () => [], get: () => null } as never,
      events: new EventHub({ clock }),
      onAudit: vi.fn(),
    })
    const offMirA = wm.useMirrorStateResolver(() => 'tab_A')
    const offMirB = wm.useMirrorStateResolver(() => 'tab_B')
    offMirA()
    expect(wm.mirroringTabId('w1')).toBe('tab_B')
    offMirB()
    expect(wm.mirroringTabId('w1')).toBeNull()
  })

  it('BR-WM1：并发 switchSession 保证 1-to-1 窗口-会话独占，activateSession 在窗口关闭或代次覆盖后中止', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1000)
    const sA = makeSession({ id: 'ses_01jz5r2k7m8n9p0q1r2s3t4v5a' })
    const sB = makeSession({ id: 'ses_01jz5r2k7m8n9p0q1r2s3t4v5b' })
    store.insertSession(sA)
    store.insertSession(sB)

    const makeWinState = (windowId: string, closed = false) =>
      ({
        host: {
          windowId,
          isClosed: closed,
          focus: vi.fn(),
          detachShield: vi.fn(),
          window: { isMaximized: () => false, isFullScreen: () => false },
          getGeometry: () => ({ x: 0, y: 0, width: 1200, height: 800, maximized: false, fullScreen: false }),
        },
        sessionId: null as string | null,
        viewMode: { kind: 'browse' as const },
      }) as unknown as WindowState

    const w1 = makeWinState('w1')
    const w2 = makeWinState('w2')
    const resolvers = new Map<string, () => void>()

    const fakeRuntime = {
      listForSession: () => [{ tabId: 't1' }],
      activateTab: vi.fn(),
      persistOpenTabs: vi.fn(),
    }
    const wm = {
      windows: new Map([
        ['w1', w1],
        ['w2', w2],
      ]),
      requireWindow: (id: string) => (id === 'w1' ? w1 : w2),
      activateSession: (state: WindowState, sid: string) => activateSession(wm, ctx, state, sid),
      boundHost: (s: WindowState) => ({ windowId: s.host.windowId }),
      broadcast: vi.fn(),
      broadcastAll: vi.fn(),
      showWindow: vi.fn(),
      notices: { raise: vi.fn() },
    } as unknown as WindowManagerService

    const ctx = {
      core: { store, clock, onWarning: vi.fn() },
      sessionHost: {
        sessions: {
          get: (id: string) => (id === sA.id ? sA : sB),
          touch: vi.fn(),
          getLastActiveTabUrl: () => null,
        },
        tabs: { limitsSnapshot: { MAX_VISIBLE_TABS_PER_SESSION: 50 } },
        ensurePartition: vi.fn(
          (ses: Session) =>
            new Promise<Electron.Session>((resolve) => {
              resolvers.set(ses.id, () => resolve({} as Electron.Session))
            }),
        ),
        sessionRuntime: {
          ensure: () => fakeRuntime,
          releaseWindowViews: vi.fn(),
          silenceSession: vi.fn(),
          acquireActiveView: vi.fn(),
        },
      },
      emit: vi.fn(),
    } as unknown as Context

    // 1) W1 和 W2 并发 switchSession 到同一 sA → W2 聚焦 W1 而不是双绑
    const pW1 = switchSession(wm, ctx, 'w1', sA.id)
    const pW2 = switchSession(wm, ctx, 'w2', sA.id)
    resolvers.get(sA.id)?.()
    await Promise.all([pW1, pW2])
    expect(w1.sessionId).toBe(sA.id)
    expect(w2.sessionId).toBeNull()
    expect(w1.host.focus).toHaveBeenCalled()

    // 2) W2 在 await ensurePartition(sB) 期间被关闭 → 中止，不写回 sessionId
    const pCloseRace = activateSession(wm, ctx, w2, sB.id)
    ;(w2.host as { isClosed: boolean }).isClosed = true
    resolvers.get(sB.id)?.()
    await pCloseRace
    expect(w2.sessionId).toBeNull()
  })

  it('BR-WM2：macOS 全屏窗口 hideWindowToTray 退全屏过渡期间不被 syncWindowRecord 清除 hiddenByClose', () => {
    const origPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try {
      const winEmitter = new EventEmitter()
      let visible = true
      const hideMock = vi.fn(() => {
        visible = false
      })
      const setFullScreenMock = vi.fn()
      const state = {
        host: {
          windowId: 'w1',
          isClosed: false,
          window: Object.assign(winEmitter, {
            isFullScreen: () => true,
            isVisible: () => visible,
            setFullScreen: setFullScreenMock,
            hide: hideMock,
            getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
          }),
          noteLifecycle: vi.fn(),
        },
        sessionId: 'ses_1',
        viewMode: { kind: 'browse' as const },
        contentRect: { x: 0, y: 80, width: 1200, height: 720 },
        record: createWindowRecord('w1', { x: 0, y: 0, width: 1200, height: 800 }),
        hiddenByClose: false,
      } as unknown as WindowState
      const wm = {
        windows: new Map([['w1', state]]),
        viewBindings: new Map(),
        surfaces: { list: () => [], close: () => null },
        decisions: { get: () => null },
        contentModeOf: () => ({ kind: 'browse' as const }),
        applyPlan: vi.fn(),
        releaseDecisionOnSurfaceClose: vi.fn(),
        broadcast: vi.fn(),
      } as unknown as WindowManagerService
      const ctx = { core: { logger: undefined } } as unknown as Context

      hideWindowToTray(wm, ctx, 'w1')
      expect(setFullScreenMock).toHaveBeenCalledWith(false)
      // 同步 syncWindowRecord 不得清掉 hiddenByClose
      expect(state.hiddenByClose).toBe(true)
      expect(hideMock).not.toHaveBeenCalled()
      // 退全屏完成事件到达后必调 window.hide()
      winEmitter.emit('leave-full-screen')
      expect(hideMock).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
    }
  })

  it('BR-WM4 & BR-WM5：关闭父浮层级联关子浮层；浮层替换/清退释放 DecisionRecord；拖拽浮层夹在 overlayRect 内', () => {
    const clock = new ManualClock(1000)
    const ctx = new Context()
    const wm = new WindowManager(ctx, {
      clock,
      auditLog: {} as AuditLog,
      confirmations: { list: () => [], get: () => null } as never,
      events: new EventHub({ clock }),
      onAudit: vi.fn(),
    })

    // 1) 父子浮层级联关闭
    const parent = wm.surfaces.open('w1', { band: 'float', content: { key: 'inbox' } })
    const child = wm.surfaces.open('w1', {
      band: 'float',
      parentId: parent.surfaceId,
      content: { key: 'popover:bookmarks' },
    })
    expect(wm.surfaces.list('w1')).toHaveLength(2)
    wm.surfaces.close('w1', parent.surfaceId)
    expect(wm.surfaces.list('w1')).toHaveLength(0)
    expect(wm.surfaces.list('w1').find((s) => s.surfaceId === child.surfaceId)).toBeUndefined()

    // 2) 同键替换 / closeDisjointFloats 自动释放绑定的 DecisionRecord
    const decId = wm.openDecision(
      'w1',
      {
        band: 'float',
        geometry: { kind: 'floating', origin: { x: 100, y: 120 } },
        content: { key: 'inbox' },
        decision: { kind: 'ui', title: '确认', actions: [{ id: 'ok', label: '确定' }] },
      },
      () => {},
    )
    expect(wm.decisions.get(decId)?.state).toBe('pending')
    // 用同 key float 替换触发 onDidClose('replace') → 决定自动取消
    wm.surfaces.open('w1', { band: 'float', content: { key: 'inbox' } })
    expect(wm.decisions.get(decId)?.state).toBe('cancelled')

    // 3) BR-WM5：拖拽 float 到 origin.y = 0 < contentRect.y，surfaceRect 必须落在 overlayRect 内
    const dragged: SurfaceSpec = {
      ...normalizeSurfaceRequest({
        band: 'float',
        geometry: { kind: 'floating', size: { width: 320, height: 240 }, origin: { x: 240, y: 0 } },
        content: { key: 'inbox' },
      }),
      surfaceId: 'surf_drag',
      windowId: 'w1',
      openedAt: 1,
    }
    const plan = planWindowViews({
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      contentRect: { x: 224, y: 82, width: 1056, height: 718 },
      contentMode: { kind: 'browse' },
      layoutReady: true,
      uiScale: 1,
      lendingActive: false,
      mirroring: false,
      surfaces: [dragged],
      noticeCount: 0,
      focus: [],
      generation: 1,
    })
    const sr = plan.overlay.surfaceRects['surf_drag']!
    const ov = plan.overlay.rect!
    expect(sr.y).toBeGreaterThanOrEqual(ov.y)
    expect(sr.y + sr.height).toBeLessThanOrEqual(ov.y + ov.height)
  })

  it('BR-PRJ2：常驻 error 与展开中通知在限流合并与容量淘汰下绝不被降级或顶掉', () => {
    const clock = new ManualClock(1000)
    const center = new NoticeCenter({ clock, maxPerWindow: 2, rateLimitMaxPerWindow: 2 })
    const permErr = center.raise('w1', { severity: 'error', message: '关键故障', ttlMs: 0 })
    const permErr2 = center.raise('w1', { severity: 'error', message: '关键故障2', ttlMs: 0 })

    // 触发限流：非 error 通知不得覆写/降级任何常驻 error
    center.raise('w1', { severity: 'info', message: '普通提示', ttlMs: 6000 })
    const list = center.list('w1')
    expect(list.map((n) => n.noticeId)).toEqual([permErr.noticeId, permErr2.noticeId])
    expect(list.every((n) => n.severity === 'error' && n.ttlMs === 0)).toBe(true)

    // 滑窗过后容量已满（全是常驻 error）：新普通 info 不得淘汰常驻 error
    clock.advance(61_000)
    center.raise('w1', { severity: 'info', message: '普通提示2', ttlMs: 6000 })
    expect(center.list('w1').map((n) => n.noticeId)).toEqual([permErr.noticeId, permErr2.noticeId])
  })

  it('BR-SHUT1：重入 before-quit 不重复调用 disposeHostFiber；shutdownAll / quit 关闭 store 句柄', async () => {
    appEmitter.removeAllListeners()
    appQuitMock.mockClear()
    let releaseDispose!: () => void
    const disposeMock = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseDispose = resolve
        }),
    )
    const storeClose = vi.fn()
    const target = {
      ctx: { emit: vi.fn() },
      core: {
        quitting: false,
        clock: new ManualClock(1000),
        store: { setSetting: vi.fn(), close: storeClose },
        auditLog: { close: vi.fn() },
      },
      windowManager: {
        resolution: { expireAll: vi.fn() },
        persistAllWindowStates: vi.fn(),
        surfaces: { dispose: vi.fn() },
        notices: { dispose: vi.fn() },
      },
      sessionHost: {
        sessionRuntime: { persistAll: vi.fn(), shutdown: vi.fn() },
        tabGuard: { dispose: vi.fn() },
      },
      keepalive: { destroy: vi.fn() },
      logger: { write: vi.fn(), flushSync: vi.fn(), closeSync: vi.fn() },
      hostFiber: { uid: 1, dispose: disposeMock },
    } as unknown as ShutdownTarget

    attachAppLifecycle(() => target, {} as never)
    const ev1 = { preventDefault: vi.fn() }
    const ev2 = { preventDefault: vi.fn() }
    appEmitter.emit('before-quit', ev1)
    appEmitter.emit('before-quit', ev2)
    expect(disposeMock).toHaveBeenCalledTimes(1)
    expect(ev1.preventDefault).toHaveBeenCalledTimes(1)
    expect(ev2.preventDefault).toHaveBeenCalledTimes(1)

    releaseDispose()
    await new Promise((r) => setTimeout(r, 10))
    appEmitter.emit('will-quit')
    expect(storeClose).toHaveBeenCalledTimes(0)
    appEmitter.emit('quit')
    expect(storeClose).toHaveBeenCalledTimes(1)

    // shutdownAll 同样关闭 store
    const storeClose2 = vi.fn()
    await shutdownAll({
      ...target,
      core: { ...target.core, store: { setSetting: vi.fn(), close: storeClose2 } as never },
      hostFiber: { uid: null, dispose: vi.fn() } as never,
    })
    expect(storeClose2).toHaveBeenCalledTimes(1)
    appEmitter.removeAllListeners()
  })

  it('BR-AUTH1：pumpWindow 复核受控/切身份状态，invalidateTab 与 onWindowSessionSwitched 立即取消活跃及排队质询', () => {
    const clock = new ManualClock(1000)
    const surfaces = new SurfaceManager({ clock, onChanged: () => {} })
    let targetState: HttpAuthTarget = {
      tabId: 'tab_1',
      sessionId: 'ses_1',
      windowId: 'win_1',
      owner: 'human',
      controlled: false,
    }
    const manager = new HttpAuthManager({
      clock,
      resolveTarget: () => targetState,
      openSurface: (wid, props) => surfaces.open(wid, { band: 'modal', content: { key: 'http-auth', props } }),
      closeSurface: (wid, sid) => {
        surfaces.close(wid, sid)
      },
    })
    const cb1 = vi.fn()
    const cb2 = vi.fn()
    const authInfo = { isProxy: false, scheme: 'basic', host: 'a.test', port: 443, realm: 'R' }
    manager.handleLogin({ webContentsId: 1, url: 'https://a.test/1', authInfo, callback: cb1 })
    manager.handleLogin({
      webContentsId: 1,
      url: 'https://b.test/2',
      authInfo: { ...authInfo, host: 'b.test' },
      callback: cb2,
    })
    expect(surfaces.list('win_1')).toHaveLength(1)

    // 标签进入受控态后，第 1 个完成后出队第 2 个必须取消而非弹窗
    targetState = { ...targetState, controlled: true }
    const activeId = (surfaces.list('win_1')[0]!.content.props as { challengeId: string }).challengeId
    manager.submit('win_1', { challengeId: activeId, action: 'submit', username: 'u', password: 'p' })
    expect(cb1).toHaveBeenCalledWith('u', 'p')
    expect(cb2).toHaveBeenCalledWith()
    expect(surfaces.list('win_1')).toHaveLength(0)

    // 活跃质询在窗口切身份时立即取消并关浮层
    targetState = { ...targetState, controlled: false }
    const cb3 = vi.fn()
    manager.handleLogin({ webContentsId: 1, url: 'https://a.test/3', authInfo, callback: cb3 })
    expect(surfaces.list('win_1')).toHaveLength(1)
    manager.onWindowSessionSwitched('win_1', 'ses_2')
    expect(cb3).toHaveBeenCalledWith()
    expect(surfaces.list('win_1')).toHaveLength(0)
  })

  it('BR-EVT2：跨流全局 seq 递增不得触发其他流的假阳性 reset', () => {
    const hub = new EventHub({ clock: new ManualClock(1), capacity: 2 })
    const e1 = hub.emit({ type: 'tab.updated', scope: { windowId: 'w1' } })!
    expect(e1.seq).toBe(1)
    // w2 发射 5 条事件（seq 2..6）
    for (let i = 0; i < 5; i += 1) {
      hub.emit({ type: 'tab.updated', scope: { windowId: 'w2' }, stream: 'window:w2' })
    }
    // w1 发射 seq 7, 8（仅淘汰了 client 已见过的 seq 1）
    const e7 = hub.emit({ type: 'tab.updated', scope: { windowId: 'w1' } })!
    const e8 = hub.emit({ type: 'tab.updated', scope: { windowId: 'w1' } })!
    expect(e7.seq).toBe(7)
    expect(e8.seq).toBe(8)

    // 客户端持有 afterSeq=1，实际零漏事件 → 必须返回 [7, 8] 而非 reset
    const res = hub.read({ stream: 'window:w1', afterSeq: 1 })
    expect(res.kind).toBe('events')
    if (res.kind === 'events') {
      expect(res.events.map((e) => e.seq)).toEqual([7, 8])
    }
    // 客户端持有 afterSeq=0，确实漏了被淘汰的 seq 1 → 返回 reset
    expect(hub.read({ stream: 'window:w1', afterSeq: 0 }).kind).toBe('reset')
  })

  it('BR-DEC2：unbindPresentation 传出正确 windowId；onWindowClosed 解绑不可取消 UI 决定并全局广播；continuation 同步抛错不中断 expireAll', () => {
    const clock = new ManualClock(1000)
    const changed: Array<string | null> = []
    const service = new DecisionService({ clock, onChanged: (wid) => changed.push(wid) })

    // 1) unbindPresentation 在解绑前捕获 windowId
    const d1 = service.create({ kind: 'security', title: 'S', actions: [{ id: 'ok', label: 'ok' }] })
    service.bindPresentation(d1.decisionId, 'win_1', 'surf_1')
    changed.length = 0
    service.unbindPresentation(d1.decisionId)
    expect(changed).toEqual(['win_1'])

    // 2) onWindowClosed 解绑不可取消 UI 决定，并向全部窗口广播 null
    const d2 = service.create({
      kind: 'ui',
      title: '不可取消',
      cancelable: false,
      actions: [{ id: 'ok', label: 'ok' }],
      scope: { windowId: 'win_2' },
    })
    service.bindPresentation(d2.decisionId, 'win_2', 'surf_2')
    changed.length = 0
    service.onWindowClosed('win_2')
    expect(service.get(d2.decisionId)?.presentation).toBeNull()
    expect(changed.at(-1)).toBeNull()

    // 3) continuation 同步抛错不中断 expireAll 其余条目
    const called: string[] = []
    service.create({ kind: 'ui', title: 'A', actions: [{ id: 'ok', label: 'ok' }] }, () => {
      throw new Error('sync boom')
    })
    const d4 = service.create({ kind: 'ui', title: 'B', actions: [{ id: 'ok', label: 'ok' }] }, (res) => {
      called.push(res.decisionId)
    })
    expect(() => service.expireAll('app_exit')).not.toThrow()
    expect(called).toEqual([d4.decisionId])
  })

  it('BR-SR1 & BR-SR4：未提交 mainFrame 不改写 currentOrigin 防跨域 XHR 泄漏；受控标签 find(stop) 不抢 Shield 焦点', () => {
    const clock = new ManualClock(1000)
    const tracker = new NetworkActivityTracker({ clock })
    let onSend!: (d: Record<string, unknown>) => void
    let onCompleted!: (d: Record<string, unknown>) => void
    tracker.attachSession({
      webRequest: {
        onSendHeaders: (fn) => {
          if (fn) onSend = fn as never
        },
        onCompleted: (fn) => {
          if (fn) onCompleted = fn as never
        },
        onErrorOccurred: () => {},
      },
    })

    // 1) 已提交 bank.com，期间发生未提交的 mainFrame 导航到 evil.com/204
    tracker.setTabOrigin(42, 'https://bank.com')
    onSend({ id: 1, webContentsId: 42, url: 'https://evil.com/204', method: 'GET', resourceType: 'mainFrame' })
    onCompleted({ id: 1, webContentsId: 42, statusCode: 204 })
    // bank.com 继续发起 XHR，必须仍归属 bank.com 而非 evil.com
    onSend({ id: 2, webContentsId: 42, url: 'https://bank.com/api/balance', method: 'GET', resourceType: 'xhr' })
    onCompleted({ id: 2, webContentsId: 42, statusCode: 200 })

    // 之后真正提交到 evil.com：evil.com 授权视图绝不能读到 bank.com/api/balance
    tracker.setTabOrigin(42, 'https://evil.com')
    const evilView = tracker.listRecentRequests(42, { expectedOrigin: 'https://evil.com' })
    expect(evilView.entries.some((e) => e.url.includes('bank.com'))).toBe(false)

    // 2) BR-SR4：受控标签调用 find('stop') 不调用 webContents.focus()
    const store = new MemoryBrowserStore()
    const leases = new TabLeaseManager({ clock })
    const tabs = new TabRegistry({ store, clock, leases })
    const sesId = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5c'
    store.insertSession(makeSession({ id: sesId }))
    const tab = tabs.openHumanTab(sesId, { url: 'https://a.test' })
    tabs.requestLend(tab.tabId, 'cli_1', 'work')
    tabs.approveLend(tab.tabId, 'human')
    const focusMock = vi.fn()
    const wc = {
      isDestroyed: () => false,
      focus: focusMock,
      stopFindInPage: vi.fn(),
    }
    const featureHost = {
      deps: { tabs },
      findState: { open: true, query: 'abc', matches: 1, activeMatchOrdinal: 1 },
      getActiveEntry: () => ({
        tabId: tab.tabId,
        owner: 'human',
        render: 'visible',
        view: { webContents: wc },
        osrWindow: null,
      }),
      webContentsOf: () => wc,
    }
    find(featureHost as never, 'stop')
    expect(focusMock).not.toHaveBeenCalled()
  })
})
