/**
 * 安全与收回止血回归测试（P0-01 / P0-02 / P0-03 / P2-02 / P2-04⑥）：
 * - P0-01：`revokePairing` 必须真正撤销该客户端库内全部活跃 Grant（`revokedAt !== undefined`）；
 * - P0-02：`takeOverTab` 同 tick 同步吊销租约 / 摘盾 / 转人（不阻塞在 `waitForPendingWrites`），
 *          接管 ③ 后台标签释放背景配额并销毁离屏视图，`reclaimFocusedWindowTab` 覆盖 ② 并透传 `menu`/`shortcut`；
 * - P0-03：借出 `suspended` 宽限到期（`expireSuspended`）自动卸 CDP、关受控策略、作废写闸门卡并摘盾；
 * - P2-02：`safeGinkoOn` 隔离 `async` 监听者 Promise rejection，不中断 `ctx.serial` 后续清理；
 * - P2-04⑥：`switchSession` 命中托盘隐藏窗（`hiddenByClose=true`）时调用 `showWindow` 唤醒。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GinkoError, ManualClock, MemoryBrowserStore, newId } from '@ginko/browser-core'
import { createBedrockContext } from '../../src/main/bedrock/context'
import { takeOverTab, reclaimFocusedWindowTab } from '../../src/main/bedrock/session-host-reclaim'
import { switchSession } from '../../src/main/bedrock/window-lifecycle-ops'
import { revokePairing } from '../../src/main/plugins/control-mcp/pairing'
import { confirmationStatus } from '../../src/main/plugins/control-mcp/confirmations'
import { listClientGrants, requestGrant } from '../../src/main/plugins/control-mcp/grants'
import { bindSessionCommands } from '../../src/main/plugins/sessions/session-commands'
import { bindPageInspectAct } from '../../src/main/plugins/tabs-navigation/page-inspect-act'
import { bindTabCommands } from '../../src/main/plugins/tabs-navigation/tab-commands'
import { tabLendingPlugin } from '../../src/main/plugins/tab-lending'
import { suspendClientLends } from '../../src/main/plugins/tab-lending/lend'
import { bindSurfaces } from '../../src/main/plugins/window-ui/surfaces'
import { SessionPartitionHost } from '../../src/adapters/partition'
import { ChromeImporter } from '../../src/adapters/electron/chrome-import'

vi.mock('electron', () => {
  const nativeTheme = {
    shouldUseDarkColors: false,
    themeSource: 'system' as string,
    on: () => nativeTheme,
    off: () => nativeTheme,
  }
  const ipcBus = {
    on: () => ipcBus,
    off: () => ipcBus,
    once: () => ipcBus,
    removeListener: () => ipcBus,
    handle: () => {},
    removeHandler: () => {},
  }
  return {
    app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', setName: () => {}, focus: () => {} },
    ipcMain: ipcBus,
    nativeTheme,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
    clipboard: { readText: () => '', writeText: () => {} },
  }
})

const cleanupDirs: string[] = []
const cleanupHandles: Array<{ stop: () => Promise<void>; closeAudit: () => void }> = []
afterEach(async () => {
  while (cleanupHandles.length > 0) {
    const h = cleanupHandles.pop()
    if (h !== undefined) {
      await h.stop().catch(() => undefined)
      h.closeAudit()
    }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

function createHostHarness() {
  const dir = makeTempDir('ginko-reclaim-hardening-')
  const clock = new ManualClock(1_700_000_000_000)
  const store = new MemoryBrowserStore()
  const warnings: string[] = []
  const partitions = new SessionPartitionHost({
    sessionDataDir: dir,
    factory: { fromPath: () => ({}) as never },
    isPermissionAllowed: () => false,
  })
  const handle = createBedrockContext({
    store,
    clock,
    partitions,
    paths: {
      userDataDir: dir,
      sessionDataDir: dir,
      shellEntry: { type: 'file', path: join(dir, 'index.html') },
      preloadPath: join(dir, 'preload.cjs'),
      mcpSocketPath: '',
      mcpBridgePath: '',
    },
    bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
    chromeImporter: new ChromeImporter({ store, clock }),
    auditDir: join(dir, 'audit'),
    onWarning: (msg) => warnings.push(msg),
  })
  const { pairing, grants, confirmations, auditLog } = handle.core
  cleanupHandles.push({
    stop: async () => {
      await handle.ctx.registry.delete(handle.sessionHost as never)
      handle.ctx.scope.dispose()
    },
    closeAudit: () => auditLog.close(),
  })
  const sessionId = newId('ses', 1)
  const session = handle.sessionHost.sessions.create(
    { name: '主身份', storagePath: join(dir, 'Partitions', 'session', sessionId) },
    { id: sessionId },
  )
  return { dir, clock, store, warnings, handle, pairing, grants, confirmations, auditLog, session }
}

describe('P0-01 / P0-02 / P0-03 / P2-02 / P2-04⑥ 安全与收回止血回归', () => {
  it('P0-01：revokePairing 立即级联撤销该客户端全部有效 Grant（库内 revokedAt 非空）', async () => {
    const { handle, store, pairing, grants, session } = createHostHarness()
    const created = pairing.create({ displayName: 'Harness A', harnessKind: 'generic' })
    const g1 = grants.createFromTemplate({
      clientId: created.pairing.clientId,
      template: 'readonly',
      sessions: [session.id],
      origins: 'all',
    })
    const g2 = grants.createFromRequest({
      clientId: created.pairing.clientId,
      capabilities: ['tab.open'],
      sessions: [session.id],
      origins: ['https://example.com'],
      expiresAt: null,
    })
    expect(grants.listForClient(created.pairing.clientId)).toHaveLength(2)

    const disconnected: string[] = []
    await revokePairing(
      handle.ctx,
      { disconnectClient: (id: string) => disconnected.push(id) } as never,
      created.pairing.clientId,
    )

    expect(disconnected).toEqual([created.pairing.clientId])
    expect(grants.listForClient(created.pairing.clientId)).toHaveLength(0)
    expect(store.getGrant(g1.id)?.revokedAt).not.toBeNull()
    expect(store.getGrant(g2.id)?.revokedAt).not.toBeNull()
  })

  it('P0-02：takeOverTab 第一段同 tick 同步吊销租约/摘盾/转人，且接管 ③ 销毁离屏视图并释放后台配额', async () => {
    const { handle, auditLog, session } = createHostHarness()
    const host = handle.sessionHost

    // 构造延迟结清的 CDP 桩，证明第一段绝不阻塞在 waitForPendingWrites 之后
    let resolveDrain!: (settled: boolean) => void
    const drainPromise = new Promise<boolean>((resolve) => {
      resolveDrain = resolve
    })
    const fakeCdp = { beginDrain: vi.fn(), pendingWriteCount: 1 }
    vi.spyOn(host.tabGuard, 'cdp').mockReturnValue(fakeCdp as never)
    vi.spyOn(host.tabGuard, 'waitForPendingWrites').mockReturnValue(drainPromise)
    const disposeSpy = vi.spyOn(host.tabGuard, 'disposeTab').mockImplementation(() => {})
    const policySpy = vi.spyOn(host, 'setControlledPolicy').mockResolvedValue()

    const visibleClientTab = host.tabs.openClientTab(session.id, 'harness:one', {
      url: 'https://example.com/a',
      render: 'visible',
    })
    const lease = host.leases.acquire(visibleClientTab.tabId, 'harness:one')

    const detachShield = vi.fn()
    const fakeEntry = {
      tabId: visibleClientTab.tabId,
      sessionId: session.id,
      owner: { clientId: 'harness:one' } as unknown,
      render: 'visible' as const,
      url: 'https://example.com/a',
    }
    const runtimeEntries = new Map<string, unknown>([[visibleClientTab.tabId, fakeEntry]])
    const registeredOrders: Array<[string, string]> = []
    const focusedTabs: string[] = []
    const fakeRuntime = {
      mirroringTabId: null as string | null,
      getEntry: vi.fn((id: string) => runtimeEntries.get(id)),
      registerOrder: vi.fn((sid: string, id: string) => {
        registeredOrders.push([sid, id])
      }),
      webContentsFor: vi.fn((id: string) => ({
        focus: () => focusedTabs.push(id),
        setBackgroundThrottling: vi.fn(),
      })),
      stopMirror: vi.fn(function (this: { mirroringTabId: string | null }) {
        this.mirroringTabId = null
      }),
      attachActiveToWindow: vi.fn(() => null),
      activateTab: vi.fn(),
      persistOpenTabs: vi.fn(),
      openTab: vi.fn(() => ({ tabId: 'tab_new_human_1' })),
      closeClientTabView: vi.fn((id: string) => {
        runtimeEntries.delete(id)
      }),
      getActiveEntry: vi.fn(() => fakeEntry),
    }
    vi.spyOn(host.sessionRuntime, 'ensure').mockReturnValue(fakeRuntime as never)
    vi.spyOn(host.sessionRuntime, 'get').mockReturnValue(fakeRuntime as never)

    handle.windowManager.windows.set('win_1', {
      sessionId: session.id,
      host: { windowId: 'win_1', shieldTab: visibleClientTab.tabId, detachShield },
    } as never)
    // 每次 broadcastAll 模拟 ProjectionComposer：runtime 中存活的每个客户端条目都必须在 host.tabs 可查（不抛 NOT_FOUND）
    vi.spyOn(handle.windowManager, 'broadcastAll').mockImplementation(() => {
      for (const id of runtimeEntries.keys()) {
        expect(host.tabs.has(id)).toBe(true)
      }
    })

    // 发起接管 ②：不 await，直接断言同 tick 已完成语义接管、注册排序与归还页面焦点！
    const pendingTakeOver = takeOverTab(host, handle.ctx, 'win_1', visibleClientTab.tabId)
    expect(host.tabs.get(visibleClientTab.tabId).owner).toBe('human')
    expect(fakeEntry.owner).toBe('human')
    expect(registeredOrders).toEqual([[session.id, visibleClientTab.tabId]])
    expect(focusedTabs).toEqual([visibleClientTab.tabId])
    expect(detachShield).toHaveBeenCalledTimes(1)
    expect(fakeCdp.beginDrain).toHaveBeenCalledTimes(1)
    expect(policySpy).toHaveBeenCalledWith(visibleClientTab.tabId, false)
    expect(() =>
      host.leases.verify(visibleClientTab.tabId, 'harness:one', lease.callId, lease.generation),
    ).toThrowError(GinkoError)
    expect(disposeSpy).not.toHaveBeenCalled()

    resolveDrain(true)
    await pendingTakeOver
    expect(disposeSpy).toHaveBeenCalledWith(visibleClientTab.tabId)
    // 直连路径必须写入两阶段持久审计
    const lines = auditLog.readAll().filter((line) => line.capability === 'tab.takeOver')
    expect(lines.map((line) => line.phase)).toEqual(['intent', 'result'])

    // 接管 ③ 后台标签（含镜像态与并发双击去重）：第一段立即退镜像且只开 1 个新标签，第二段先卸 CDP 再销毁 OSR 视图
    const bgTab = host.tabs.openClientTab(session.id, 'harness:one', {
      url: 'https://example.com/bg',
      render: 'background',
    })
    const bgEntry = {
      tabId: bgTab.tabId,
      sessionId: session.id,
      owner: { clientId: 'harness:one' },
      render: 'background' as const,
      url: 'https://example.com/bg',
    }
    runtimeEntries.set(bgTab.tabId, bgEntry)
    fakeRuntime.mirroringTabId = bgTab.tabId
    fakeRuntime.openTab.mockClear()
    const callOrder: string[] = []
    disposeSpy.mockImplementation((id) => {
      callOrder.push(`disposeTab:${id}`)
    })
    fakeRuntime.closeClientTabView.mockImplementation((id: string) => {
      callOrder.push(`closeClientTabView:${id}`)
      runtimeEntries.delete(id)
    })
    let resolveBgDrain!: (settled: boolean) => void
    vi.spyOn(host.tabGuard, 'waitForPendingWrites').mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveBgDrain = resolve
      }),
    )
    expect(host.tabs.countBackgroundTabs()).toBe(1)
    const firstBgCall = takeOverTab(host, handle.ctx, 'win_1', bgTab.tabId)
    const duplicateBgCall = takeOverTab(host, handle.ctx, 'win_1', bgTab.tabId)
    expect(fakeRuntime.stopMirror).toHaveBeenCalledTimes(1)
    expect(fakeRuntime.openTab).toHaveBeenCalledTimes(1)
    resolveBgDrain(true)
    const [bgRes1, bgRes2] = await Promise.all([firstBgCall, duplicateBgCall])
    expect(bgRes1.newTabId).toBe('tab_new_human_1')
    expect(bgRes2.newTabId).toBe('tab_new_human_1')
    expect(host.tabs.countBackgroundTabs()).toBe(0)
    expect(callOrder).toEqual([`disposeTab:${bgTab.tabId}`, `closeClientTabView:${bgTab.tabId}`])
  })

  it('P0-02：接管 ③ 结清超时仍销毁 OSR，审计 takeover_background_unsettled 而非 reclaim_stuck', async () => {
    const { handle, auditLog, session, warnings } = createHostHarness()
    const host = handle.sessionHost
    const fakeCdp = { beginDrain: vi.fn(), pendingWriteCount: 2 }
    vi.spyOn(host.tabGuard, 'cdp').mockReturnValue(fakeCdp as never)
    vi.spyOn(host.tabGuard, 'disposeTab').mockImplementation(() => {})
    vi.spyOn(host, 'setControlledPolicy').mockResolvedValue()

    handle.windowManager.windows.set('win_1', {
      sessionId: session.id,
      host: { windowId: 'win_1', shieldTab: null, detachShield: vi.fn() },
    } as never)
    const bgTab = host.tabs.openClientTab(session.id, 'harness:one', {
      url: 'https://example.com/bg-timeout',
      render: 'background',
    })
    const runtimeEntries = new Map<string, unknown>([
      [
        bgTab.tabId,
        {
          tabId: bgTab.tabId,
          sessionId: session.id,
          owner: { clientId: 'harness:one' },
          render: 'background' as const,
          url: 'https://example.com/bg-timeout',
        },
      ],
    ])
    const fakeRuntime = {
      mirroringTabId: bgTab.tabId as string | null,
      getEntry: vi.fn((id: string) => runtimeEntries.get(id)),
      registerOrder: vi.fn(),
      webContentsFor: vi.fn(() => ({ focus: vi.fn(), setBackgroundThrottling: vi.fn() })),
      stopMirror: vi.fn(function (this: { mirroringTabId: string | null }) {
        this.mirroringTabId = null
      }),
      attachActiveToWindow: vi.fn(() => null),
      activateTab: vi.fn(),
      persistOpenTabs: vi.fn(),
      openTab: vi.fn(() => ({ tabId: 'tab_human_from_bg' })),
      closeClientTabView: vi.fn((id: string) => {
        runtimeEntries.delete(id)
      }),
      getActiveEntry: vi.fn(() => null),
    }
    vi.spyOn(host.sessionRuntime, 'ensure').mockReturnValue(fakeRuntime as never)
    vi.spyOn(host.sessionRuntime, 'get').mockReturnValue(fakeRuntime as never)
    vi.spyOn(handle.windowManager, 'broadcastAll').mockImplementation(() => {
      for (const id of runtimeEntries.keys()) expect(host.tabs.has(id)).toBe(true)
    })
    let resolveBgDrain!: (settled: boolean) => void
    vi.spyOn(host.tabGuard, 'waitForPendingWrites').mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveBgDrain = resolve
      }),
    )

    const pending = takeOverTab(host, handle.ctx, 'win_1', bgTab.tabId)
    expect(fakeRuntime.stopMirror).toHaveBeenCalledTimes(1)
    resolveBgDrain(false)
    await pending
    expect(host.tabs.countBackgroundTabs()).toBe(0)
    expect(fakeRuntime.closeClientTabView).toHaveBeenCalledWith(bgTab.tabId)
    expect(warnings.some((line) => line.includes('销毁离屏视图并释放后台配额'))).toBe(true)
    const events = auditLog.readAll().map((line) => line.capability)
    expect(events).toContain('event.takeover_background_unsettled')
    expect(events).not.toContain('event.reclaim_stuck')
  })

  it('P0-02：reclaimFocusedWindowTab 同时覆盖 ② 客户端可见标签与 ① 借出标签（透传 menu / shortcut）', () => {
    const { handle, session } = createHostHarness()
    const host = handle.sessionHost
    vi.spyOn(handle.windowManager, 'focusedWindowId').mockReturnValue('win_1')

    const clientTab = host.tabs.openClientTab(session.id, 'harness:one', {
      url: 'https://example.com/c',
      render: 'visible',
    })
    let activeTabId = clientTab.tabId
    vi.spyOn(host.sessionRuntime, 'get').mockReturnValue({
      getActiveEntry: () => ({ tabId: activeTabId }),
    } as never)
    handle.windowManager.windows.set('win_1', { sessionId: session.id, host: { windowId: 'win_1' } } as never)

    const takeOverSpy = vi.spyOn(host, 'takeOverTab').mockResolvedValue({ ok: true, newTabId: null })
    const reclaimSpy = vi.spyOn(host, 'reclaimTab').mockResolvedValue({ ok: true })

    reclaimFocusedWindowTab(host, handle.ctx, 'shortcut')
    expect(takeOverSpy).toHaveBeenCalledWith('win_1', clientTab.tabId)

    const humanTab = host.tabs.openHumanTab(session.id, { url: 'https://example.com/h' })
    host.tabs.requestLend(humanTab.tabId, 'harness:one')
    host.tabs.approveLend(humanTab.tabId, 'human')
    activeTabId = humanTab.tabId

    reclaimFocusedWindowTab(host, handle.ctx, 'menu')
    expect(reclaimSpy).toHaveBeenCalledWith('win_1', humanTab.tabId, 'menu')
  })

  it('P0-03：断连作废写闸门卡，且 suspended 宽限到期自动卸 CDP、关受控策略并摘盾', async () => {
    const { handle, clock, session } = createHostHarness()
    const host = handle.sessionHost
    const humanTab = host.tabs.openHumanTab(session.id, { url: 'https://example.com/lent' })
    host.tabs.requestLend(humanTab.tabId, 'harness:one')
    host.tabs.approveLend(humanTab.tabId, 'human')

    const fakeCdp = { beginDrain: vi.fn(), pendingWriteCount: 0 }
    vi.spyOn(host.tabGuard, 'cdp').mockReturnValue(fakeCdp as never)
    vi.spyOn(host.tabGuard, 'waitForPendingWrites').mockResolvedValue(true)
    const disposeSpy = vi.spyOn(host.tabGuard, 'disposeTab').mockImplementation(() => {})
    const policySpy = vi.spyOn(host, 'setControlledPolicy').mockResolvedValue()
    const supersedeSpy = vi.spyOn(handle.ctx.writeGateSource, 'supersedeForTab')
    const detachShield = vi.fn()

    vi.spyOn(host.sessionRuntime, 'allRuntimes').mockReturnValue([
      { list: () => [{ tabId: humanTab.tabId, sessionId: session.id }] } as never,
    ])
    vi.spyOn(handle.windowManager, 'windowIdShowingSession').mockReturnValue('win_1')
    vi.spyOn(handle.windowManager, 'broadcastAll').mockImplementation(() => {})
    handle.windowManager.windows.set('win_1', {
      sessionId: session.id,
      host: { windowId: 'win_1', shieldTab: humanTab.tabId, detachShield },
    } as never)

    suspendClientLends(handle.ctx, 'harness:one')
    expect(host.tabs.get(humanTab.tabId).lend?.status).toBe('suspended')
    expect(supersedeSpy).toHaveBeenCalledWith(humanTab.tabId)

    // 模拟宽限期届满（包括被 requestLend 内联惰性触发的场景）
    handle.windowManager.windows.set('win_1', {
      sessionId: session.id,
      host: { windowId: 'win_1', shieldTab: humanTab.tabId, detachShield },
    } as never)
    clock.advance(host.tabs.limitsSnapshot.LEND_GRACE_MS + 1)
    const expired = host.tabs.expireSuspended()
    expect(expired).toHaveLength(1)
    await Promise.resolve()

    expect(policySpy).toHaveBeenCalledWith(humanTab.tabId, false)
    expect(fakeCdp.beginDrain).toHaveBeenCalledTimes(1)
    expect(disposeSpy).toHaveBeenCalledWith(humanTab.tabId)
    expect(detachShield).toHaveBeenCalled()
  })

  it('P2-02 & P2-04⑥：safeGinkoOn 隔离异步 reject 不阻断 serial；switchSession 唤醒托盘隐藏窗', async () => {
    const { handle, warnings, session } = createHostHarness()
    const steps: string[] = []
    handle.ctx.on('ginko:session/will-delete', async () => {
      steps.push('plugin-a-reject')
      throw new Error('async listener boom')
    })
    handle.ctx.on('ginko:session/will-delete', async () => {
      steps.push('plugin-b-ran')
    })
    await handle.ctx.serial('ginko:session/will-delete', session.id)
    expect(steps).toEqual(['plugin-a-reject', 'plugin-b-ran'])
    expect(warnings.some((msg) => msg.includes('ginko:session/will-delete'))).toBe(true)

    // switchSession 命中 hiddenByClose 窗口必须走 showWindow 唤醒
    const focusSpy = vi.fn()
    const showWindowSpy = vi.spyOn(handle.windowManager, 'showWindow').mockImplementation(() => {})
    handle.windowManager.windows.set('win_active', { sessionId: 'other', hiddenByClose: false, host: {} } as never)
    handle.windowManager.windows.set('win_hidden', {
      sessionId: session.id,
      hiddenByClose: true,
      host: { focus: focusSpy },
    } as never)

    await switchSession(handle.windowManager, handle.ctx, 'win_active', session.id)
    expect(showWindowSpy).toHaveBeenCalledWith('win_hidden')
    expect(focusSpy).not.toHaveBeenCalled()
  })

  it('0063：绑店无端点会话在 session.status / page.act 诚实披露 entity_bound_no_endpoints，且纯全局 grant.request 闭环', async () => {
    const { handle, store, session } = createHostHarness()
    const host = handle.sessionHost
    bindSessionCommands(handle.ctx)
    bindPageInspectAct(handle.ctx)

    // 1. 未绑定时为 unprotected
    const unboundStatus = await handle.ctx.core.registry.invoke(
      'session.status',
      { sessionId: session.id },
      { clientId: 'human', windowId: '' },
    )
    expect(unboundStatus).toMatchObject({
      ok: true,
      data: { writeGate: { status: 'unprotected', ruleCount: 0 } },
    })

    // 2. 写入实体绑定且无平台包写端点规则 → entity_bound_no_endpoints
    store.setSetting('data.bindings', [{ sessionId: session.id, entityRef: 'workspace.shop:shp_1' }], 100)
    const boundStatus = await handle.ctx.core.registry.invoke(
      'session.status',
      { sessionId: session.id },
      { clientId: 'human', windowId: '' },
    )
    expect(boundStatus).toMatchObject({
      ok: true,
      data: { writeGate: { status: 'entity_bound_no_endpoints', ruleCount: 0 } },
    })

    // 3. page.act 在绑店无端点会话返回 writeGateWarning: 'entity_bound_no_endpoints'
    const clientTab = host.tabs.openClientTab(session.id, 'harness:one', {
      url: 'https://fxg.portal-alpha.com/',
      render: 'background',
    })
    const fakeWc = {} as never
    vi.spyOn(host, 'findTab').mockReturnValue({
      sessionId: session.id,
      runtime: {
        ensureTabPainting: () => {},
        webContentsFor: () => fakeWc,
      },
    } as never)
    vi.spyOn(host, 'ensureCdp').mockResolvedValue({
      press: vi.fn().mockResolvedValue(undefined),
    } as never)
    const actRes = await handle.ctx.core.registry.invoke(
      'page.act',
      { tabId: clientTab.tabId, kind: 'press', ref: 'Enter' },
      { clientId: 'harness:one', windowId: '' },
    )
    expect(actRes).toEqual({
      ok: true,
      data: { ok: true, interceptedWrites: [], writeGateWarning: 'entity_bound_no_endpoints' },
    })

    // 4. requestGrant 支持纯全局 scope.global=true（sessions=[], origins=[]）并在 grant.list 回显
    const created = handle.ctx.core.pairing.create({ displayName: 'Codex', harnessKind: 'codex' })
    const req = await requestGrant(handle.ctx, created.pairing.clientId, {
      capabilities: ['bookmark.list'],
      scope: { sessions: [], origins: [], global: true },
      reason: '读取全局常用书签',
    })
    handle.ctx.core.confirmations.approve(req.confirmationId, 'forever')
    const listed = listClientGrants(handle.ctx, created.pairing.clientId)
    expect(listed.grants[0]).toMatchObject({
      capabilities: ['bookmark.list'],
      sessions: [],
      origins: [],
      global: true,
    })

    // 5. grant.request 申请含 page.act 的绑店无端点会话 → 结构化字段披露 entity_bound_no_endpoints，六要素中文提示不裸露内部枚举
    const actGrantReq = await requestGrant(handle.ctx, created.pairing.clientId, {
      capabilities: ['page.act'],
      scope: { sessions: [session.id], origins: ['https://fxg.portal-alpha.com'] },
      reason: '执行受控交互',
    })
    const actCardRecord = handle.core.confirmations.get(actGrantReq.confirmationId)
    expect(actCardRecord).not.toBeNull()
    expect(actCardRecord?.sixElementsJson).toContain('未挂载平台写端点闸门规则')
    expect(actCardRecord?.sixElementsJson).not.toContain('entity_bound_no_endpoints')
    expect(handle.core.confirmations.toSummary(actCardRecord!, 'Codex').writeGateStatus).toBe(
      'entity_bound_no_endpoints',
    )

    // 6. confirmation.status 跨客户端不泄露存在性（NOT_FOUND），且过期后惰性返回 expired + CONFIRMATION_EXPIRED
    expect(() => confirmationStatus(handle.ctx, 'other_client', actGrantReq.confirmationId)).toThrowError(GinkoError)
    try {
      confirmationStatus(handle.ctx, 'other_client', actGrantReq.confirmationId)
    } catch (error) {
      expect((error as GinkoError).code).toBe('NOT_FOUND')
    }
    handle.core.clock.advance(20 * 60_000)
    expect(confirmationStatus(handle.ctx, created.pairing.clientId, actGrantReq.confirmationId)).toEqual({
      status: 'expired',
      errorCode: 'CONFIRMATION_EXPIRED',
    })
  })

  it('接管后台标签 ③ 结清期间若客户端并发关闭标签，仍幂等完成且保证两阶段审计闭合', async () => {
    const { handle, auditLog, session } = createHostHarness()
    const host = handle.sessionHost
    const fakeCdp = { beginDrain: vi.fn(), pendingWriteCount: 1 }
    vi.spyOn(host.tabGuard, 'cdp').mockReturnValue(fakeCdp as never)
    const disposeSpy = vi.spyOn(host.tabGuard, 'disposeTab').mockImplementation(() => {})
    vi.spyOn(host, 'setControlledPolicy').mockResolvedValue()

    handle.windowManager.windows.set('win_1', {
      sessionId: session.id,
      host: { windowId: 'win_1', shieldTab: null, detachShield: vi.fn() },
    } as never)
    vi.spyOn(handle.windowManager, 'broadcastAll').mockImplementation(() => {})
    const bgTab = host.tabs.openClientTab(session.id, 'harness:one', {
      url: 'https://example.com/bg-race',
      render: 'background',
    })
    const runtimeEntries = new Map<string, unknown>([
      [
        bgTab.tabId,
        {
          tabId: bgTab.tabId,
          sessionId: session.id,
          owner: { clientId: 'harness:one' },
          render: 'background' as const,
          url: 'https://example.com/bg-race',
        },
      ],
    ])
    const fakeRuntime = {
      mirroringTabId: null as string | null,
      getEntry: vi.fn((id: string) => runtimeEntries.get(id)),
      registerOrder: vi.fn(),
      webContentsFor: vi.fn(() => ({ focus: vi.fn(), setBackgroundThrottling: vi.fn() })),
      stopMirror: vi.fn(),
      attachActiveToWindow: vi.fn(() => null),
      activateTab: vi.fn(),
      persistOpenTabs: vi.fn(),
      openTab: vi.fn(() => ({ tabId: 'tab_new_human_race' })),
      closeClientTabView: vi.fn((id: string) => {
        runtimeEntries.delete(id)
      }),
    }
    vi.spyOn(host.sessionRuntime, 'ensure').mockReturnValue(fakeRuntime as never)

    let resolveDrain!: (settled: boolean) => void
    vi.spyOn(host.tabGuard, 'waitForPendingWrites').mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveDrain = resolve
      }),
    )

    const pending = takeOverTab(host, handle.ctx, 'win_1', bgTab.tabId)
    // 结清期间客户端主动 tab.close 移除该后台标签
    host.tabs.closeClientTab(bgTab.tabId, 'harness:one')
    resolveDrain(true)
    const res = await pending
    expect(res).toEqual({ ok: true, newTabId: 'tab_new_human_race' })
    expect(disposeSpy).toHaveBeenCalledWith(bgTab.tabId)
    expect(fakeRuntime.closeClientTabView).toHaveBeenCalledWith(bgTab.tabId)
    const lines = auditLog.readAll().filter((line) => line.capability === 'tab.takeOver')
    expect(lines.map((line) => line.phase)).toEqual(['intent', 'result'])
    expect(lines[1]?.resultState).toBe('succeeded')

    // 若接管期间发生异常，finally 仍必须补齐 audit.result(failed)，不留孤儿 intent
    const bgTab2 = host.tabs.openClientTab(session.id, 'harness:one', {
      url: 'https://example.com/bg-boom',
      render: 'background',
    })
    runtimeEntries.set(bgTab2.tabId, {
      tabId: bgTab2.tabId,
      sessionId: session.id,
      owner: { clientId: 'harness:one' },
      render: 'background' as const,
      url: 'https://example.com/bg-boom',
    })
    fakeRuntime.openTab.mockImplementationOnce(() => {
      throw new Error('openTab boom')
    })
    await expect(takeOverTab(host, handle.ctx, 'win_1', bgTab2.tabId)).rejects.toThrow('openTab boom')
    const lines2 = auditLog
      .readAll()
      .filter((line) => line.capability === 'tab.takeOver' && line.tabId === bgTab2.tabId)
    expect(lines2.map((line) => line.phase)).toEqual(['intent', 'result'])
    expect(lines2[1]?.resultState).toBe('failed')
  })

  it('镜像查看中的后台标签被关闭（伴生自动关或人工关）时不触发重入 NOT_FOUND、不留僵尸条目且点击 Agent 气泡正常打开', async () => {
    const { handle, pairing, grants, session } = createHostHarness()
    const host = handle.sessionHost
    bindTabCommands(handle.ctx)
    bindSurfaces(handle.ctx)
    ;(tabLendingPlugin as { apply: (ctx: typeof handle.ctx) => void }).apply(handle.ctx)

    const client = pairing.create({ displayName: 'Alpha Companion', harnessKind: 'generic' })
    grants.createFromRequest({
      clientId: client.pairing.clientId,
      capabilities: ['tab.close'],
      sessions: [session.id],
      origins: ['https://compass.portal-alpha.com', 'https://adcenter.portal-alpha.com'],
      expiresAt: null,
    })

    // 挂载真实 WindowState（让 broadcast 真正跑完 ProjectionComposer.buildSnapshot -> inboxCountOf -> listLendRequestsOf）
    handle.windowManager.windows.set('win_1', {
      sessionId: session.id,
      uiScale: 1,
      contentRect: { x: 208, y: 100, width: 1000, height: 700 },
      viewportBridging: false,
      planGeneration: 0,
      revisions: { chrome: 0, overlay: 0, notice: 0 },
      viewMode: { kind: 'browse' },
      record: {
        windowId: 'win_1',
        sessionId: session.id,
        content: { kind: 'browse' },
        focus: [{ kind: 'chrome' }],
        lifecycle: 'ready',
        generation: 0,
      },
      host: {
        windowId: 'win_1',
        isClosed: false,
        shieldTab: null,
        window: {
          isFocused: () => true,
          isVisible: () => true,
          isMinimized: () => false,
          isDestroyed: () => false,
          isMaximized: () => false,
          isFullScreen: () => false,
          getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
        },
        detachShield: vi.fn(),
        noteLifecycle: vi.fn(),
        applyViewPlan: vi.fn(),
        setActivePlugin: vi.fn(),
        cachedPluginPackageIds: () => [],
        generationOf: () => 1,
        sendOutbound: vi.fn(),
        getSurfacePlaneBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
        getNoticePlaneBounds: () => ({ x: 900, y: 60, width: 360, height: 120 }),
        getNormalGeometry: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      },
    } as never)
    handle.windowManager.viewBindings.set(101, {
      windowId: 'win_1',
      viewKind: 'chrome',
      generation: 1,
      hello: true,
    })

    const runtime = host.sessionRuntime.ensure(session.id)

    function mountRealRuntimeBgTab(url: string) {
      const record = host.tabs.openClientTab(session.id, client.pairing.clientId, {
        url,
        render: 'background',
      })
      const paintListeners = new Set<(...args: unknown[]) => void>()
      const wcClose = vi.fn()
      const osrDestroy = vi.fn()
      const fakeWc = {
        id: Math.floor(Math.random() * 100_000) + 1_000,
        isDestroyed: () => false,
        isPainting: () => true,
        startPainting: vi.fn(),
        stopPainting: vi.fn(),
        setFrameRate: vi.fn(),
        invalidate: vi.fn(),
        on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
          if (event === 'paint') paintListeners.add(fn)
        }),
        removeListener: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
          if (event === 'paint') paintListeners.delete(fn)
        }),
        close: wcClose,
      }
      runtime.rememberEntry({
        tabId: record.tabId,
        sessionId: session.id,
        owner: { clientId: client.pairing.clientId },
        render: 'background',
        view: null,
        osrWindow: { webContents: fakeWc, destroy: osrDestroy } as never,
        url,
        title: '补采镜像页',
        loading: false,
        pinned: false,
        muted: false,
        audible: false,
        crashed: false,
        zoomFactor: 1,
        needsHuman: null,
        needsHumanAt: null,
        createdAt: 1,
        lastActiveAt: 1,
      })
      return { record, paintListeners, wcClose, osrDestroy }
    }

    // 场景 1：人正在查看补采镜像页，伴生任务结束自动调用 tab.close 关闭该后台标签
    const bg1 = mountRealRuntimeBgTab('https://compass.portal-alpha.com/shop')
    const startRes = await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'tab.startMirror',
      rawInput: { tabId: bg1.record.tabId },
    })
    expect(startRes).toEqual({ ok: true, data: { ok: true } })
    expect(runtime.mirroringTabId).toBe(bg1.record.tabId)
    expect(handle.windowManager.mirroringTabId('win_1')).toBe(bg1.record.tabId)
    expect(bg1.paintListeners.size).toBe(1)

    const closeRes = await handle.core.controlGate.execute({
      caller: { kind: 'client', clientId: client.pairing.clientId, displayName: 'Alpha Companion' },
      capabilityId: 'tab.close',
      rawInput: { tabId: bg1.record.tabId },
    })
    expect(closeRes).toEqual({ ok: true, data: { ok: true } })
    expect(host.tabs.has(bg1.record.tabId)).toBe(false)
    expect(runtime.peekEntry(bg1.record.tabId)).toBeUndefined()
    expect(runtime.listClientTabs(session.id)).toEqual([])
    expect(runtime.mirroringTabId).toBeNull()
    expect(handle.windowManager.mirroringTabId('win_1')).toBeNull()
    expect(bg1.paintListeners.size).toBe(0)
    expect(bg1.wcClose).toHaveBeenCalledTimes(1)
    expect(bg1.osrDestroy).toHaveBeenCalledTimes(1)

    // 紧接着下一轮补采再开新后台标签，人点击地址栏 Agent 托管图标（ui.openSurface -> broadcast），绝不抛「标签不存在」
    const bg2 = mountRealRuntimeBgTab('https://adcenter.portal-alpha.com/uni-prom')
    const openPopoverRes = await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'ui.openSurface',
      rawInput: {
        surface: {
          band: 'float',
          geometry: { kind: 'anchored', anchor: { x: 960, y: 40, width: 28, height: 28 } },
          content: { key: 'popover:agent-tabs' },
          dismissal: { outside: 'close', esc: true },
        },
      },
    })
    expect(openPopoverRes.ok).toBe(true)
    const snap = handle.windowManager.snapshotFor('win_1')
    expect(snap.window.agentTabs.map((t) => t.tabId)).toEqual([bg2.record.tabId])

    // 场景 2：镜像态下人直接点 × 关闭后台标签，且在 waitForPendingWrites 结清等待期并发发生注册表先行删除，仍干净清理 OSR 与 entries
    await handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'tab.startMirror',
      rawInput: { tabId: bg2.record.tabId },
    })
    let markEnteredDrain!: () => void
    const enteredDrain = new Promise<void>((resolve) => {
      markEnteredDrain = resolve
    })
    let resolveDrain!: (settled: boolean) => void
    vi.spyOn(host.tabGuard, 'cdp').mockReturnValue({ beginDrain: vi.fn(), pendingWriteCount: 1 } as never)
    vi.spyOn(host.tabGuard, 'disposeTab').mockImplementation(() => {})
    vi.spyOn(host.tabGuard, 'waitForPendingWrites').mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          markEnteredDrain()
          resolveDrain = resolve
        }),
    )
    const pendingHumanClose = handle.core.controlGate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'overlay' },
      capabilityId: 'tab.close',
      rawInput: { tabId: bg2.record.tabId },
    })
    await enteredDrain
    // 模拟结清等待期并发已将 TabRegistry 记录移除
    host.tabs.closeClientTab(bg2.record.tabId, client.pairing.clientId)
    resolveDrain(true)
    const humanCloseRes = await pendingHumanClose
    expect(humanCloseRes).toEqual({ ok: true, data: { ok: true } })
    expect(runtime.peekEntry(bg2.record.tabId)).toBeUndefined()
    expect(bg2.osrDestroy).toHaveBeenCalledTimes(1)
    expect(handle.windowManager.mirroringTabId('win_1')).toBeNull()
    expect(() => handle.windowManager.broadcast('win_1')).not.toThrow()
  })
})
