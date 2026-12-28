/**
 * Stage L1 底层浏览器运行时与安全硬化回归测试：
 * - HTTP 407 代理认证自动回填与 2 次防死循环保护；
 * - I4 紧急人类收回在审计落盘失败（磁盘满）时仍无条件放行并触发 result_unknown 熔断；
 * - `CdpSession.releaseHumanTrafficOnStuck()` 解除 Fetch 拦截不掐断人类后续正常流量；
 * - Shield `immediate: true` 跳过激活宽限；
 * - CSS 独立 `rotate` / `scale` 非轴对齐变换检测（I20）；
 * - 截图后二次 `sensitiveRects` 位移检测（TOCTOU 防护，重试一次仍偏移则 fail-closed）。
 */
import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import {
  ManualClock,
  MemoryBrowserStore,
  TabLeaseManager,
  TabRegistry,
  createDefaultSessionPolicy,
  newId,
  partitionKeyForSession,
} from '@ginko/browser-core'
import { CdpSession } from '../../src/adapters/electron/cdp-session'
import { Context } from '../../src/main/bedrock/container'
import { reclaimTab } from '../../src/main/bedrock/session-host-reclaim'
import { handleShieldInput } from '../../src/main/bedrock/session-host-shield'
import type { SessionHostService } from '../../src/main/bedrock/types-host'
import { HttpAuthManager } from '../../src/main/http-auth'
import { bindPageRead } from '../../src/main/plugins/tabs-navigation/page-read'
import { isNonAxisAlignedStandaloneTransform } from '../../src/probe/probe-frame'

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
    expect(onWarning).toHaveBeenCalled()
    expect(tabs.get(tabId).lend).toBeUndefined()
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
})
