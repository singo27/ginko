/**
 * Stage L1 底层浏览器运行时与安全硬化回归测试：
 * - HTTP 407 代理认证自动回填与 2 次防死循环保护；
 * - I4 紧急人类收回与物理接管在审计落盘失败（磁盘满）时仍无条件放行并触发 result_unknown 熔断；
 * - `CdpSession.releaseHumanTrafficOnStuck()` 解除 Fetch 拦截不掐断人类后续正常流量（reclaim 与 takeOver）；
 * - Shield `immediate: true` 跳过激活宽限；
 * - CSS 独立 `rotate` / `scale` 非轴对齐变换检测（I20）；
 * - 截图后二次 `sensitiveRects` 位移检测、缩放变化检测与并集遮罩（TOCTOU 防护）；
 * - OSR 镜像帧 worker JPEG 编码、色彩通道保真与单槽背压合并；
 * - `HostContainer` 作用域隔离、fail/dispose 并发串行化与 `scopedCaches` 失效；
 * - `ProbeTransport.dispose()` 清理与 `WindowHost` 零 `*ForTest` 接口守卫。
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import jpeg from 'jpeg-js'
import {
  ManualClock,
  MemoryBrowserStore,
  TabLeaseManager,
  TabRegistry,
  createDefaultSessionPolicy,
  newId,
  partitionKeyForSession,
} from '@ginko/browser-core'
import {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  GrantService,
  M1_CAPABILITY_SPECS,
} from '@ginko/control-plane'

const { ipcBus } = vi.hoisted(() => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const bus = {
    on: (ch: string, fn: (...args: unknown[]) => void) => {
      let set = listeners.get(ch)
      if (set === undefined) {
        set = new Set()
        listeners.set(ch, set)
      }
      set.add(fn)
      return bus
    },
    off: (ch: string, fn: (...args: unknown[]) => void) => {
      listeners.get(ch)?.delete(fn)
      return bus
    },
    removeListener: (ch: string, fn: (...args: unknown[]) => void) => {
      listeners.get(ch)?.delete(fn)
      return bus
    },
  }
  return { ipcBus: bus }
})

vi.mock('electron', () => ({
  ipcMain: ipcBus,
  nativeTheme: {
    shouldUseDarkColors: false,
    themeSource: 'system',
    on: () => {},
    off: () => {},
  },
  nativeImage: {
    createFromBitmap: () => ({
      isEmpty: () => false,
      toPNG: () => Buffer.from('png'),
    }),
  },
  BaseWindow: class {},
  WebContentsView: class {},
}))

import { CdpSession } from '../../src/adapters/electron/cdp-session'
import { ProbeTransport } from '../../src/adapters/electron/probe-transport'
import { WindowHost, getWindowHostInspector } from '../../src/adapters/electron/window-host'
import {
  disposeImageCodecWorker,
  encodeMirrorFrameOffThread,
  maskAndEncodePngBase64Sync,
} from '../../src/adapters/image-codec'
import { Context, FiberState } from '../../src/main/bedrock/container'
import { reclaimTab } from '../../src/main/bedrock/session-host-reclaim'
import { handleShieldInput } from '../../src/main/bedrock/session-host-shield'
import { takeOverTab } from '../../src/main/bedrock/session-host-takeover'
import type { SessionHostService } from '../../src/main/bedrock/types-host'
import { HttpAuthManager } from '../../src/main/http-auth'
import { createMirrorFrameQueue } from '../../src/main/plugins/tab-lending/mirror'
import { bindPageRead } from '../../src/main/plugins/tabs-navigation/page-read'
import { isNonAxisAlignedStandaloneTransform } from '../../src/probe/probe-frame'

afterAll(async () => {
  await disposeImageCodecWorker()
})

describe('L1 底层安全与运行时硬化回归', () => {
  it('HTTP 407 代理认证自动回填金库凭据（含受控标签）且同一作用域最多自动尝试 2 次防死循环', () => {
    const clock = new ManualClock(10_000)
    const callbacks: Array<Array<string | undefined>> = []
    const audits: Array<Record<string, unknown>> = []
    const openedSurfaces: unknown[] = []

    const manager = new HttpAuthManager({
      clock,
      resolveTarget: () => ({
        tabId: 'tab_1',
        sessionId: 'ses_1',
        windowId: 'win_1',
        owner: { clientId: 'cli_1' },
        controlled: true,
      }),
      resolveProxyCredential: (sessionId, host, port) =>
        sessionId === 'ses_1' && host === '10.0.0.1' && port === 7890
          ? { username: 'proxy-user', password: 'proxy-secret' }
          : null,
      openSurface: (_windowId, props) => {
        openedSurfaces.push(props)
        return { surfaceId: 'surf_1' } as never
      },
      closeSurface: () => {},
      onAudit: (ev) => audits.push(ev),
    })

    const loginInput = {
      webContentsId: 42,
      url: 'https://target.example.com',
      authInfo: { isProxy: true, scheme: 'basic', host: '10.0.0.1', port: 7890, realm: 'corp-proxy' },
      callback: (u?: string, p?: string) => callbacks.push([u, p]),
    }

    // 第 1、2 次自动填充
    manager.handleLogin(loginInput)
    manager.handleLogin(loginInput)
    // 第 3 次触发防死循环上限，退回受控标签拒绝（空 callback）
    manager.handleLogin(loginInput)

    expect(callbacks).toEqual([
      ['proxy-user', 'proxy-secret'],
      ['proxy-user', 'proxy-secret'],
      [undefined, undefined],
    ])
    expect(audits.filter((a) => a.type === 'http_proxy_auth_auto')).toHaveLength(2)
    expect(audits.at(-1)?.type).toBe('http_auth_denied')
    expect(openedSurfaces).toHaveLength(0)
    manager.dispose()
  })

  it('I4 紧急人类收回在 auditLog.appendIntent 抛磁盘满异常时仍无条件摘盾牌/吊销租约，并标记 result_unknown', async () => {
    const clock = new ManualClock(20_000)
    const store = new MemoryBrowserStore()
    const sessionId = newId('ses', 1)
    store.insertSession({
      id: sessionId,
      name: '默认',
      color: 'indigo',
      platform: 'generic',
      proxy: { mode: 'system' },
      partitionKey: partitionKeyForSession(sessionId),
      storagePath: `/tmp/${sessionId}`,
      health: 'valid',
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
      pinned: false,
      position: 0,
    })
    const tabs = new TabRegistry({ store, clock, leases: new TabLeaseManager(clock) })
    const tab = tabs.openHumanTab(sessionId, { url: 'https://shop.example.com' })
    const tabId = tab.tabId
    tabs.requestLend(tabId, 'cli_1')
    tabs.approveLend(tabId)

    const detachShield = vi.fn()
    const focus = vi.fn()
    const beginDrain = vi.fn()
    const supersedeForTab = vi.fn()
    const markResultUnknown = vi.fn()
    const recordResultUnknown = vi.fn()
    const onWarning = vi.fn()
    const broadcastAll = vi.fn()

    const host = {
      tabs,
      requireFoundTab: () => ({
        tabId,
        sessionId,
        windowId: 'win_1',
        runtime: { webContentsFor: () => ({ focus }) },
      }),
      setControlledPolicy: vi.fn(async () => {}),
      tabGuard: {
        cdp: () => ({ beginDrain, pendingWriteCount: 0, releaseHumanTrafficOnStuck: vi.fn() }),
        waitForPendingWrites: vi.fn(async () => true),
        disposeTab: vi.fn(),
      },
      sessionRuntime: { get: () => undefined },
      keepalive: undefined,
    } as unknown as SessionHostService

    const ctx = new Context().extend({
      core: {
        auditLog: {
          appendIntent: () => {
            throw new Error('ENOSPC: no space left on device')
          },
          appendResult: vi.fn(),
          markResultUnknown,
        },
        controlGate: {
          recordResultUnknown,
        },
        onWarning,
        onAudit: vi.fn(),
      } as never,
      writeGateSource: { supersedeForTab } as never,
      windowManager: {
        windowIdShowingSession: () => 'win_1',
        windows: new Map([['win_1', { host: { detachShield }, record: { focus: ['shield'] } }]]),
        broadcastAll,
      } as never,
    })

    const res = await reclaimTab(host, ctx, 'win_1', tabId, 'human_input')
    expect(res).toEqual({ ok: true })
    expect(detachShield).toHaveBeenCalledTimes(1)
    expect(beginDrain).toHaveBeenCalledTimes(1)
    expect(supersedeForTab).toHaveBeenCalledWith(tabId)
    expect(focus).toHaveBeenCalledTimes(1)
    expect(markResultUnknown).toHaveBeenCalledWith(`reclaim_intent_${tabId}`, expect.stringContaining('ENOSPC'))
    expect(recordResultUnknown).toHaveBeenCalledWith({
      clientId: '*',
      tabId: null,
      capability: 'tab_reclaim',
      reason: expect.stringContaining('ENOSPC'),
    })
    expect(onWarning).toHaveBeenCalled()
    expect(tabs.get(tabId).lend).toBeUndefined()
  })

  it('P0-08 端到端：reclaimTab 遇审计 ENOSPC 联动真实 ControlGate 熔断后续 Agent 非只读调用，绝不阻断人类', async () => {
    const clock = new ManualClock(25_000)
    const store = new MemoryBrowserStore()
    const sessionId = newId('ses', 3)
    store.insertSession({
      id: sessionId,
      name: '默认',
      color: 'indigo',
      platform: 'generic',
      proxy: { mode: 'system' },
      partitionKey: partitionKeyForSession(sessionId),
      storagePath: `/tmp/${sessionId}`,
      health: 'valid',
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
      pinned: false,
      position: 0,
    })
    const tabs = new TabRegistry({ store, clock, leases: new TabLeaseManager(clock) })
    const tab = tabs.openHumanTab(sessionId, { url: 'https://shop.example.com' })
    tabs.requestLend(tab.tabId, 'cli_1')
    tabs.approveLend(tab.tabId)

    const auditDir = mkdtempSync(join(tmpdir(), 'ginko-l1-audit-'))
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    registry.bind('tab_open', async () => ({ tabId: 'tab_opened' }))
    const grants = new GrantService(store, clock)
    const confirmations = new ConfirmationService(clock)
    const auditLog = new AuditLog({ dir: auditDir, clock })
    try {
      const controlGate = new ControlGate({
        registry,
        grants,
        confirmations,
        audit: auditLog,
        clock,
        store,
        lookups: {
          resolveWindowActiveTarget: () => ({ sessionId, tabId: tab.tabId }),
          lookupSession: (id) => store.getSession(id) !== null,
          lookupTab: () => null,
          lookupBookmark: () => null,
          lookupDownload: () => null,
        },
      })
      // 模拟收回时磁盘满：仅让本次 appendIntentAsync 抛 ENOSPC（验证走异步审计路径而非主线程同步 fsync）
      const appendIntentSpy = vi
        .spyOn(auditLog, 'appendIntentAsync')
        .mockRejectedValueOnce(new Error('ENOSPC: disk full'))

      const host = {
        tabs,
        requireFoundTab: () => ({
          tabId: tab.tabId,
          sessionId,
          windowId: 'win_1',
          runtime: { webContentsFor: () => ({ focus: vi.fn() }) },
        }),
        setControlledPolicy: vi.fn(async () => {}),
        tabGuard: {
          cdp: () => ({ beginDrain: vi.fn(), pendingWriteCount: 0, releaseHumanTrafficOnStuck: vi.fn() }),
          waitForPendingWrites: vi.fn(async () => true),
          disposeTab: vi.fn(),
        },
        sessionRuntime: { get: () => undefined },
        keepalive: undefined,
      } as unknown as SessionHostService

      const ctx = new Context().extend({
        core: {
          auditLog,
          controlGate,
          onWarning: vi.fn(),
          onAudit: vi.fn(),
        } as never,
        writeGateSource: { supersedeForTab: vi.fn() } as never,
        windowManager: {
          windowIdShowingSession: () => 'win_1',
          windows: new Map([['win_1', { host: { detachShield: vi.fn() }, record: { focus: ['shield'] } }]]),
          broadcastAll: vi.fn(),
        } as never,
      })

      const reclaimRes = await reclaimTab(host, ctx, 'win_1', tab.tabId, 'human_input')
      expect(reclaimRes).toEqual({ ok: true })
      expect(appendIntentSpy).toHaveBeenCalledTimes(1)
      expect(controlGate.listResultUnknownBlocks()).toEqual([{ clientId: '*', tabId: null }])

      // 后续任意 Agent 非只读能力被真实 ControlGate 熔断阻断
      const agentBlocked = await controlGate.execute({
        caller: { kind: 'client', clientId: 'cli_other', displayName: 'Other' },
        capabilityId: 'tab_open',
        rawInput: { sessionId, url: 'https://shop.example.com/new' },
      })
      expect(agentBlocked.ok).toBe(false)
      if (!agentBlocked.ok) {
        expect(agentBlocked.error.code).toBe('STAGE_UNAVAILABLE')
        expect(agentBlocked.error.details?.resultUnknownBlocked).toBe(true)
      }

      // 人类自身操作仍完全畅通，永不被熔断锁死
      const humanOk = await controlGate.execute({
        caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
        capabilityId: 'tab_open',
        rawInput: { sessionId, url: 'https://shop.example.com/human' },
      })
      expect(humanOk.ok).toBe(true)
    } finally {
      auditLog.close()
      rmSync(auditDir, { recursive: true, force: true })
    }
  })

  it('I4 紧急接管 takeOverTab 在磁盘满写审计失败时仍无条件归还控制权并触发全 Agent 熔断；超时进 reclaim_stuck 放行人类流量', async () => {
    const clock = new ManualClock(30_000)
    const store = new MemoryBrowserStore()
    const sessionId = newId('ses', 2)
    store.insertSession({
      id: sessionId,
      name: '默认',
      color: 'indigo',
      platform: 'generic',
      proxy: { mode: 'system' },
      partitionKey: partitionKeyForSession(sessionId),
      storagePath: `/tmp/${sessionId}`,
      health: 'valid',
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
      pinned: false,
      position: 0,
    })
    const leases = new TabLeaseManager(clock)
    const tabs = new TabRegistry({ store, clock, leases })
    const tab = tabs.openClientTab(sessionId, 'cli_agent', { url: 'https://shop.example.com', render: 'visible' })
    const tabId = tab.tabId

    const detachShield = vi.fn()
    const focus = vi.fn()
    const beginDrain = vi.fn()
    const releaseHumanTrafficOnStuck = vi.fn()
    const supersedeForTab = vi.fn()
    const markResultUnknown = vi.fn()
    const recordResultUnknown = vi.fn()
    const onWarning = vi.fn()
    const onAudit = vi.fn()
    const broadcastAll = vi.fn()

    const fakeEntry = {
      tabId,
      sessionId,
      owner: { clientId: 'cli_agent' } as 'human' | { clientId: string },
      render: 'visible' as const,
      url: 'https://shop.example.com',
    }
    const host = {
      tabs,
      setControlledPolicy: vi.fn(async () => {}),
      tabGuard: {
        cdp: () => ({ beginDrain, pendingWriteCount: 2, releaseHumanTrafficOnStuck }),
        waitForPendingWrites: vi.fn(async () => false),
        disposeTab: vi.fn(),
      },
      sessionRuntime: {
        ensure: () => ({
          getEntry: () => fakeEntry,
          registerOrder: vi.fn(),
          activateTab: vi.fn(),
          webContentsFor: () => ({ focus, setBackgroundThrottling: vi.fn() }),
          persistOpenTabs: vi.fn(),
        }),
        get: () => undefined,
      },
      keepalive: undefined,
    } as unknown as SessionHostService

    const winState = {
      sessionId,
      host: { windowId: 'win_1', shieldTab: tabId, detachShield },
      record: { focus: ['shield'] },
    }
    const ctx = new Context().extend({
      core: {
        auditLog: {
          appendIntent: () => {
            throw new Error('ENOSPC: disk full on takeover')
          },
          appendResult: vi.fn(),
          markResultUnknown,
        },
        controlGate: {
          recordResultUnknown,
        },
        onWarning,
        onAudit,
      } as never,
      writeGateSource: { supersedeForTab } as never,
      windowManager: {
        requireWindow: () => winState,
        windowIdShowingSession: () => 'win_1',
        windows: new Map([['win_1', winState]]),
        broadcastAll,
      } as never,
    })

    // 同步段立即完成人类接管，不阻塞也不被审计 ENOSPC 异常中断
    const pending = takeOverTab(host, ctx, 'win_1', tabId)
    expect(tabs.get(tabId).owner).toBe('human')
    expect(fakeEntry.owner).toBe('human')
    expect(detachShield).toHaveBeenCalledTimes(1)
    expect(beginDrain).toHaveBeenCalledTimes(1)
    expect(supersedeForTab).toHaveBeenCalledWith(tabId)
    expect(focus).toHaveBeenCalledTimes(1)

    const res = await pending
    expect(res).toEqual({ ok: true, newTabId: null })
    expect(markResultUnknown).toHaveBeenCalledWith(`takeover_intent_${tabId}`, expect.stringContaining('ENOSPC'))
    expect(recordResultUnknown).toHaveBeenCalledWith({
      clientId: '*',
      tabId: null,
      capability: 'tab_takeOver',
      reason: expect.stringContaining('ENOSPC'),
    })
    // 第二段超时进 reclaim_stuck 时必须解除 Fetch 拦截放行人类后续流量
    expect(releaseHumanTrafficOnStuck).toHaveBeenCalledTimes(1)
    expect(onAudit).toHaveBeenCalledWith({ type: 'reclaim_stuck', tabId })
  })

  it('CdpSession.releaseHumanTrafficOnStuck() 停用 Fetch 拦截并清除 draining，放行人类后续流量', async () => {
    const dbg = new EventEmitter() as EventEmitter & {
      attach: ReturnType<typeof vi.fn>
      detach: ReturnType<typeof vi.fn>
      sendCommand: ReturnType<typeof vi.fn>
    }
    dbg.attach = vi.fn()
    dbg.detach = vi.fn()
    dbg.sendCommand = vi.fn(async () => ({}))
    const fakeWc = {
      debugger: dbg,
      getURL: () => 'https://example.com',
      isDestroyed: () => false,
    } as unknown as Electron.WebContents

    const cdp = new CdpSession(fakeWc)
    cdp.attach()
    await cdp.enableRequestInterception(async () => 'continue')
    cdp.beginDrain()
    expect(cdp.isDraining).toBe(true)

    cdp.releaseHumanTrafficOnStuck()
    expect(cdp.isDraining).toBe(false)
    expect(dbg.sendCommand).toHaveBeenCalledWith('Fetch.disable', {})
    // 解除后不再监听 Fetch.requestPaused
    expect(dbg.listenerCount('message')).toBe(1) // 仅剩 targetListener（若有），无 fetchListener
    cdp.detach()
  })

  it('handleShieldInput 传入 immediate: true 时直接跳过 400ms 激活宽限立即收回', () => {
    const consumeActivationGrace = vi.fn(() => true)
    const reclaimTabSpy = vi.fn(async () => ({ ok: true as const }))
    const host = {
      tabs: { get: () => ({ owner: 'human' as const, lend: { status: 'active', clientId: 'cli_1' } }) },
      reclaimTab: reclaimTabSpy,
    } as unknown as SessionHostService
    const ctx = new Context().extend({
      core: {
        pairing: { get: () => ({ displayName: 'Claude' }) },
        onAudit: vi.fn(),
      } as never,
      windowManager: {
        windows: new Map([
          [
            'win_1',
            {
              host: {
                shieldTab: 'tab_1',
                consumeActivationGrace,
                shieldWebContents: { send: vi.fn() },
              },
            },
          ],
        ]),
        reportError: vi.fn(),
      } as never,
    })

    // 普通首击命中激活宽限 -> 返回 hint，不收回
    const hinted = handleShieldInput(host, ctx, 'win_1', 'pointerdown', 1_000)
    expect(hinted.action).toBe('hint')
    expect(reclaimTabSpy).not.toHaveBeenCalled()

    // 「立即收回」按钮 immediate: true -> 跳过宽限直接收回
    const immediate = handleShieldInput(host, ctx, 'win_1', 'pointerdown', 1_001, { immediate: true })
    expect(immediate.action).toBe('proceed')
    expect(reclaimTabSpy).toHaveBeenCalledWith('win_1', 'tab_1', 'human_input')
  })

  it('CSS 独立 rotate / scale 非轴对齐变换准确拦截旋转与负/零缩放（I20）', () => {
    expect(isNonAxisAlignedStandaloneTransform('none', 'none')).toBe(false)
    expect(isNonAxisAlignedStandaloneTransform('0deg', '1')).toBe(false)
    expect(isNonAxisAlignedStandaloneTransform('0rad', '1.5 2')).toBe(false)
    expect(isNonAxisAlignedStandaloneTransform('15deg', 'none')).toBe(true)
    expect(isNonAxisAlignedStandaloneTransform('x 45deg', 'none')).toBe(true)
    expect(isNonAxisAlignedStandaloneTransform('none', '-1')).toBe(true)
    expect(isNonAxisAlignedStandaloneTransform('none', '1 -1')).toBe(true)
    expect(isNonAxisAlignedStandaloneTransform('none', '0')).toBe(true)
  })

  it('page_screenshot 截图后二次校验 sensitiveRects 位移：持续漂移时 fail-closed 拒返未对齐图像', async () => {
    const handlers = new Map<string, (input: unknown, inv: unknown) => Promise<unknown>>()
    let callCount = 0
    const fakeWc = {
      id: 99,
      getURL: () => 'https://bank.example.com/pay',
      getZoomFactor: () => 1,
      capturePage: vi.fn(async () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 10, height: 10 }),
        getScaleFactors: () => [1],
        toBitmap: () => Buffer.alloc(10 * 10 * 4, 255),
        toPNG: () => Buffer.from('png'),
      })),
    }

    const ctx = new Context().extend({
      capabilities: {
        bind: (id: string, fn: (input: unknown, inv: unknown) => Promise<unknown>) => {
          handlers.set(id, fn)
          return () => handlers.delete(id)
        },
        register: () => () => {},
      } as never,
      sessionHost: {
        tabs: {
          has: () => true,
          get: () => ({ owner: 'human', sessionId: 'ses_1', lend: undefined }),
        },
        findTab: () => ({
          tabId: 'tab_1',
          sessionId: 'ses_1',
          windowId: 'win_1',
          runtime: {
            isTabHydrated: () => true,
            ensureTabPainting: () => false,
            webContentsFor: () => fakeWc,
          },
        }),
        noteAgentAction: vi.fn(),
        tabGuard: {
          probe: {
            // 每次查询 x 坐标偏移 20px，模拟动画/滚动导致截图前后敏感区位移
            sensitiveRects: vi.fn(async () => {
              callCount += 1
              return { rects: [{ x: callCount * 20, y: 10, width: 100, height: 30 }] }
            }),
          },
        },
      } as never,
    })

    bindPageRead(ctx)
    const screenshotHandler = handlers.get('page_screenshot')!
    await expect(
      screenshotHandler({ tabId: 'tab_1', maskSensitive: true }, { clientId: 'human' }),
    ).rejects.toMatchObject({
      code: 'SCREENSHOT_UNAVAILABLE',
      details: { reason: 'sensitive_rects_shifted' },
    })
    // 2 次尝试 × (前检 + 后检) = 4 次 sensitiveRects 查询
    expect(callCount).toBe(4)
  })

  it('page_screenshot 截图期缩放比例变化时 fail-closed；容差内 1px 微移取前后敏感矩形并集遮罩', async () => {
    const handlers = new Map<string, (input: unknown, inv: unknown) => Promise<unknown>>()
    let zoom = 1
    let mutateZoom = true
    let rectCalls = 0
    const whiteBitmap = () => {
      const buf = Buffer.alloc(10 * 10 * 4)
      buf.fill(255)
      return buf
    }
    const fakeWc = {
      id: 101,
      getURL: () => 'https://bank.example.com/pay',
      getZoomFactor: () => zoom,
      capturePage: vi.fn(async () => {
        if (mutateZoom) {
          // 测试 1：模拟每次截图期用户均更改页面缩放比例（含自动重试）
          zoom += 0.25
        }
        return {
          isEmpty: () => false,
          getSize: () => ({ width: 10, height: 10 }),
          getScaleFactors: () => [1],
          toBitmap: () => whiteBitmap(),
          toPNG: () => Buffer.from('png'),
        }
      }),
    }

    const ctx = new Context().extend({
      capabilities: {
        bind: (id: string, fn: (input: unknown, inv: unknown) => Promise<unknown>) => {
          handlers.set(id, fn)
          return () => handlers.delete(id)
        },
        register: () => () => {},
      } as never,
      sessionHost: {
        tabs: {
          has: () => true,
          get: () => ({ owner: 'human', sessionId: 'ses_1', lend: undefined }),
        },
        findTab: () => ({
          tabId: 'tab_1',
          sessionId: 'ses_1',
          windowId: 'win_1',
          runtime: {
            isTabHydrated: () => true,
            ensureTabPainting: () => false,
            webContentsFor: () => fakeWc,
          },
        }),
        noteAgentAction: vi.fn(),
        tabGuard: {
          probe: {
            sensitiveRects: vi.fn(async () => {
              rectCalls += 1
              if (mutateZoom) return { rects: [{ x: 2, y: 1, width: 4, height: 4 }] }
              // 测试 2：前检 x=2, 后检 x=3（容差 1px 内），并集应为 x=2..7 (width=5)
              return { rects: [{ x: rectCalls === 1 ? 2 : 3, y: 1, width: 4, height: 4 }] }
            }),
          },
        },
      } as never,
    })

    bindPageRead(ctx)
    const screenshotHandler = handlers.get('page_screenshot')!

    // 1. 缩放变化拒绝返回未对齐图像
    await expect(
      screenshotHandler({ tabId: 'tab_1', maskSensitive: true }, { clientId: 'human' }),
    ).rejects.toMatchObject({
      code: 'SCREENSHOT_UNAVAILABLE',
      details: { reason: 'zoom_changed_during_capture' },
    })

    // 2. 容差内 1px 偏移：取并集遮罩（与同步编码并集矩形 100% 字节一致）
    mutateZoom = false
    zoom = 1
    rectCalls = 0
    const result = (await screenshotHandler({ tabId: 'tab_1', maskSensitive: true }, { clientId: 'human' })) as {
      base64: string
    }
    const expectedUnion = maskAndEncodePngBase64Sync({
      bitmap: whiteBitmap(),
      width: 10,
      height: 10,
      rects: [{ x: 2, y: 1, width: 5, height: 4 }],
    })
    expect(result.base64).toBe(expectedUnion)
  })

  it('OSR 镜像帧在 worker 线程完成降采样与 JPEG 编码（BGRA->RGBA 保真），且单槽队列合并突发帧', async () => {
    // 构造 1200x600 BGRA 纯红图像：[B=10, G=20, R=240, A=255]
    const width = 1200
    const height = 600
    const bgra = new Uint8Array(width * height * 4)
    for (let i = 0; i < bgra.length; i += 4) {
      bgra[i] = 10
      bgra[i + 1] = 20
      bgra[i + 2] = 240
      bgra[i + 3] = 255
    }
    const encoded = await encodeMirrorFrameOffThread({
      bitmap: bgra,
      width,
      height,
      maxWidth: 960,
      quality: 78,
      transferBitmap: false,
    })
    expect(encoded.mimeType).toBe('image/jpeg')
    expect(encoded.width).toBe(960)
    expect(encoded.height).toBe(480)
    // JPEG SOI 魔数 0xFF 0xD8
    expect(encoded.bytes[0]).toBe(0xff)
    expect(encoded.bytes[1]).toBe(0xd8)
    // transferBitmap: false 保护原 buffer 不被 detach
    expect(bgra.byteLength).toBe(width * height * 4)

    // 解码 JPEG 验证红蓝通道未颠倒
    const decoded = jpeg.decode(encoded.bytes, { useTArray: true })
    expect(decoded.width).toBe(960)
    expect(decoded.height).toBe(480)
    const center = (240 * 960 + 480) * 4
    expect(decoded.data[center]!).toBeGreaterThan(200) // R
    expect(decoded.data[center + 2]!).toBeLessThan(50) // B

    // 验证 createMirrorFrameQueue 单槽合并背压并输出 image/jpeg
    const sentFrames: Array<{ mimeType: string; width: number; height: number; bytes: Uint8Array }> = []
    const mirrors = new Map<string, string>([['win_1', 'tab_bg']])
    const clock = new ManualClock(50_000)
    const ctx = new Context().extend({
      core: { clock } as never,
      windowManager: {
        windowIdShowingSession: () => 'win_1',
        viewBindings: new Map([[1, { windowId: 'win_1', viewKind: 'chrome', hello: true }]]),
        windows: new Map([
          [
            'win_1',
            {
              host: {
                windowId: 'win_1',
                isClosed: false,
                generationOf: () => 1,
                sendOutbound: (
                  _view: string,
                  msg: { frame?: { mimeType: string; width: number; height: number; bytes: Uint8Array } },
                ) => {
                  if (msg.frame !== undefined) sentFrames.push(msg.frame)
                },
              },
            },
          ],
        ]),
      } as never,
    })

    const queue = createMirrorFrameQueue()
    const makeFakeImage = (w: number, h: number) =>
      ({
        getSize: () => ({ width: w, height: h }),
        getScaleFactors: () => [1],
        toBitmap: () => {
          const buf = Buffer.alloc(w * h * 4, 180)
          return buf
        },
      }) as unknown as Electron.NativeImage

    // 同 tick 连续推入 4 帧，仅最新帧被调度编码
    queue.push(ctx, mirrors, 'ses_1', 'tab_bg', makeFakeImage(64, 32))
    queue.push(ctx, mirrors, 'ses_1', 'tab_bg', makeFakeImage(80, 40))
    queue.push(ctx, mirrors, 'ses_1', 'tab_bg', makeFakeImage(96, 48))
    queue.push(ctx, mirrors, 'ses_1', 'tab_bg', makeFakeImage(128, 64))

    await vi.waitFor(() => expect(sentFrames.length).toBeGreaterThanOrEqual(1))
    expect(sentFrames).toHaveLength(1)
    expect(sentFrames[0]?.mimeType).toBe('image/jpeg')
    expect(sentFrames[0]?.width).toBe(128)
    expect(sentFrames[0]?.height).toBe(64)
    expect(sentFrames[0]?.bytes[0]).toBe(0xff)
    expect(sentFrames[0]?.bytes[1]).toBe(0xd8)
    queue.dispose()
  })

  it('HostContainer extend 隔离父域、fail/dispose 并发串行 LIFO 清理且 re-provide 失效 scopedCaches', async () => {
    const root = new Context()
    root.provide('core', { tag: 'root' } as never)
    const child = root.extend({ core: { tag: 'child' } as never })
    expect((root.get('core') as unknown as { tag: string }).tag).toBe('root')
    expect((child.get('core') as unknown as { tag: string }).tag).toBe('child')
    expect(root.get('windowManager')).toBeUndefined()
    const child2 = root.extend({ windowManager: { tag: 'wm' } as never })
    expect((child2.get('windowManager') as unknown as { tag: string }).tag).toBe('wm')
    expect(root.get('windowManager')).toBeUndefined()
    let child2Applied = false
    let rootApplied = false
    child2.plugin({
      name: 'needs-wm-child',
      inject: ['windowManager'],
      apply() {
        child2Applied = true
      },
    })
    const pendingOnRoot = root.plugin({
      name: 'needs-wm-root',
      inject: ['windowManager'],
      apply() {
        rootApplied = true
      },
    })
    expect(child2Applied).toBe(true)
    expect(rootApplied).toBe(false)
    expect(pendingOnRoot.state).toBe(FiberState.PENDING)

    // provideScoped 二次替换使 scopedCaches 失效
    let factoryCalls = 0
    const scopedScope = root.extend({})
    root.provideScoped('startPage', { base: 1 } as never, () => {
      factoryCalls += 1
      return { rev: factoryCalls } as never
    })
    expect((scopedScope.get('startPage') as unknown as { rev: number }).rev).toBe(1)
    expect((scopedScope.get('startPage') as unknown as { rev: number }).rev).toBe(1)
    root.provideScoped('startPage', { base: 2 } as never, () => {
      factoryCalls += 1
      return { rev: factoryCalls } as never
    })
    expect((scopedScope.get('startPage') as unknown as { rev: number }).rev).toBe(2)

    // fail() 与并发 dispose() 串行共享一次 LIFO 异步清理，且不产生 unhandledRejection
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const fiber = root.plugin({
        name: 'async-cleanup-plugin',
        apply(scope) {
          scope.effect(() => () => {
            order.push('first-sync')
          })
          scope.effect(() => async () => {
            order.push('second-async-start')
            await firstGate
            order.push('second-async-end')
          })
        },
      })
      const failPromise = fiber.fail(new Error('boom'))
      expect(fiber.state).toBe(FiberState.FAILED)
      expect(fiber.inertia).toBeDefined()
      const disposePromise = fiber.dispose()
      releaseFirst()
      await Promise.all([failPromise, disposePromise])
      expect(order).toEqual(['second-async-start', 'second-async-end', 'first-sync'])
      expect(fiber.state).toBe(FiberState.DISPOSED)

      // 单独 fail() 保持 FAILED 且 fiber.await() 向上传播错误
      const failedOnly = root.plugin({ name: 'failed-only-plugin', apply() {} })
      await failedOnly.fail(new Error('isolated-boom'))
      expect(failedOnly.state).toBe(FiberState.FAILED)
      await expect(failedOnly.await()).rejects.toThrow('isolated-boom')

      // 再次对已 DISPOSED 的 fiber 调 fail() 不覆盖状态
      const cleanFiber = root.plugin({ name: 'clean-plugin', apply() {} })
      await cleanFiber.dispose()
      expect(cleanFiber.state).toBe(FiberState.DISPOSED)
      await cleanFiber.fail(new Error('late'))
      expect(cleanFiber.state).toBe(FiberState.DISPOSED)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
    await root.dispose()
  })

  it('ProbeTransport.dispose() 清理全部在途 WebContents 事件监听；WindowHost 零 *ForTest 生产方法', async () => {
    const transport = new ProbeTransport({ clock: new ManualClock(1_000), timeoutMs: 5_000 })
    const added = new Map<string, (...args: unknown[]) => void>()
    const removed: string[] = []
    const fakeWc = {
      id: 777,
      isDestroyed: () => false,
      send: vi.fn(),
      once: (ev: string, fn: (...args: unknown[]) => void) => {
        added.set(ev, fn)
      },
      removeListener: (ev: string, fn: (...args: unknown[]) => void) => {
        if (added.get(ev) === fn) removed.push(ev)
      },
    } as unknown as Electron.WebContents

    const pending = transport.sendRequest(
      fakeWc,
      null,
      (requestId) => ({ requestId, kind: 'read', maxChars: 100 }),
      () => true,
      { timeoutMessage: 'timeout', mismatchMessage: 'mismatch' },
    )
    expect(added.size).toBe(2)
    transport.dispose()
    await expect(pending).rejects.toThrow(/探针桥已关闭/)
    expect(removed.sort()).toEqual(['destroyed', 'render-process-gone'])

    const forTestMethods = Object.getOwnPropertyNames(WindowHost.prototype).filter((name) => name.endsWith('ForTest'))
    expect(forTestMethods).toEqual([])
    expect(getWindowHostInspector(null)).toBeNull()
  })
})
