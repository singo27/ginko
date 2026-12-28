/**
 * `tabs-navigation` 受控读写能力单测（`page-read.ts` / `page-inspect-act.ts` / `bedrock/context.ts`）：
 * - `page_read` 零 CDP attach（I12）、透传 `mode`/`maxChars`、只读审计与未借出标签 3 秒提示；
 * - `page_snapshot` 透传 `mode`；
 * - `page_act` 7 原语动作映射：`hover`、`click`（`clickCount`）、`fill`（`select-all` + 回读校验）、
 *   `type`（`focus` 不清空）、`scroll`、`select`、`press`、`allowHeal` 边界；
 * - `ELEMENT_NOT_ACTIONABLE`（`element_not_visible` / `element_occluded` + `occludedBy`）映射。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import { GinkoError, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type {
  CommandInput,
  CommandName,
  ProbeReadResult,
  ProbeResolveResult,
  ProbeSnapshot,
} from '@ginko/desktop-contracts'
import type { CapabilityHandler } from '@ginko/control-plane'
import { createBedrockContext } from '../../src/main/bedrock/context'
import type { SessionPartitionHost } from '../../src/adapters/partition'
import { bindPageRead } from '../../src/main/plugins/tabs-navigation/page-read'
import { bindPageInspectAct } from '../../src/main/plugins/tabs-navigation/page-inspect-act'

vi.mock('electron', () => ({
  ipcMain: {
    on: () => {},
    removeListener: () => {},
  },
  nativeTheme: {
    shouldUseDarkColors: false,
    themeSource: 'system',
    on: () => {},
    off: () => {},
  },
  nativeImage: {
    createFromBitmap: () => ({}),
  },
}))

type TabOwner = 'human' | { clientId: string }

type MockTab = {
  tabId: string
  sessionId: string
  owner: TabOwner
  lend?: { status: string; clientId: string; lendGen: number }
}

function createHarness(tab: MockTab, options: { boundSession?: boolean; writeGateRuleCount?: number } = {}) {
  const handlers = new Map<CommandName, CapabilityHandler<CommandName>>()
  const audits: Array<{ type: string; [key: string]: unknown }> = []
  const notes: Array<{ tabId: string; phrase: string }> = []
  const markReadCalls: Array<{ tabId: string; clientId: string }> = []
  const releasedLeases: Array<{ tabId: string; clientId: string; callId: string; generation: number }> = []
  const fakeWebContents = { id: 7, getURL: () => 'https://example.com/page' }

  const probe = {
    snapshot: vi.fn(async (): Promise<ProbeSnapshot> => ({
      docGen: 'g1',
      url: 'https://example.com/page',
      origin: 'https://example.com',
      title: '测试页',
      nodes: [{ ref: 'g1:e1', tag: 'button', role: 'button', name: '提交', sensitivity: 'none' }],
      truncated: false,
      omitted: { nodes: 0, chars: 0 },
    })),
    read: vi.fn(async (): Promise<ProbeReadResult> => ({
      docGen: 'g1',
      url: 'https://example.com/page',
      origin: 'https://example.com',
      title: '测试页',
      mode: 'text',
      content: '可见正文内容',
      headings: [{ level: 1, text: '主标题' }],
      truncated: false,
      omittedChars: 0,
    })),
    resolve: vi.fn(async (): Promise<ProbeResolveResult> => ({
      found: true,
      rect: { x: 100, y: 200, width: 80, height: 40 },
    })),
    verifyValue: vi.fn(async () => ({ found: true, matched: true })),
    selectOption: vi.fn(async () => ({ found: true, matched: true })),
    sensitiveRects: vi.fn(async () => ({ rects: [] })),
  }

  const cdp = {
    click: vi.fn(async () => {}),
    hover: vi.fn(async () => {}),
    insertText: vi.fn(async () => {}),
    press: vi.fn(async () => {}),
    scroll: vi.fn(async () => {}),
  }

  const ensureCdp = vi.fn(async () => cdp)

  const ctx = {
    emit: vi.fn(),
    capabilities: {
      bind: <C extends CommandName>(id: C, handler: CapabilityHandler<C>) => {
        handlers.set(id, handler as CapabilityHandler<CommandName>)
        return () => handlers.delete(id)
      },
    },
    windowManager: {
      scheduleBroadcast: vi.fn(),
      broadcastAll: vi.fn(),
    },
    writeGateSource: {
      getRules: () => Array.from({ length: options.writeGateRuleCount ?? 0 }, (_, idx) => ({ endpointId: `r${idx}` })),
    },
    core: {
      onAudit: (event: { type: string; [key: string]: unknown }) => {
        audits.push(event)
      },
    },
    sessionHost: {
      sessions: {
        isBound: () => options.boundSession === true,
      },
      getWriteGateStatus: () => {
        if (options.boundSession !== true) return { status: 'unprotected' as const, ruleCount: 0 }
        const ruleCount = options.writeGateRuleCount ?? 0
        return {
          status: ruleCount > 0 ? ('active' as const) : ('entity_bound_no_endpoints' as const),
          ruleCount,
        }
      },
      noteAgentAction: (tabId: string, phrase: string) => {
        notes.push({ tabId, phrase })
      },
      findTab: (tabId: string) =>
        tabId === tab.tabId
          ? {
              sessionId: tab.sessionId,
              windowId: 'win_1',
              runtime: { webContentsFor: () => fakeWebContents },
            }
          : null,
      requireFoundTab: (tabId: string) => {
        if (tabId !== tab.tabId) throw new GinkoError('NOT_FOUND', `标签不存在：${tabId}`)
        return {
          sessionId: tab.sessionId,
          windowId: 'win_1',
          runtime: { webContentsFor: () => fakeWebContents },
        }
      },
      tabs: {
        get: (tabId: string) => {
          if (tabId !== tab.tabId) throw new GinkoError('NOT_FOUND', `标签不存在：${tabId}`)
          return tab
        },
        markReadBy: (tabId: string, clientId: string) => {
          markReadCalls.push({ tabId, clientId })
        },
      },
      leases: {
        acquire: () => ({ callId: 'call_1', generation: 1 }),
        release: (tabId: string, clientId: string, callId: string, generation: number) => {
          releasedLeases.push({ tabId, clientId, callId, generation })
        },
      },
      ensureCdp,
      tabGuard: { probe },
    },
  } as unknown as Context

  bindPageRead(ctx)
  bindPageInspectAct(ctx)

  const call = async <C extends CommandName>(
    id: C,
    input: CommandInput<C>,
    clientId = 'harness:1',
  ): Promise<unknown> => {
    const handler = handlers.get(id)
    if (handler === undefined) throw new Error(`未绑定能力：${id}`)
    return handler(input as never, { clientId, windowId: 'win_1' })
  }

  return { call, probe, cdp, ensureCdp, audits, notes, markReadCalls, releasedLeases, fakeWebContents }
}

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('page_snapshot 与 page_read（只读通道）', () => {
  it('page_snapshot 透传 mode 到探针，不附着 CDP', async () => {
    const h = createHarness({ tabId: 'tab_1', sessionId: 'ses_1', owner: 'human' })

    const full = await h.call('page_snapshot', { tabId: 'tab_1', mode: 'full' }, 'harness:1')
    expect(h.probe.snapshot).toHaveBeenCalledWith(h.fakeWebContents, { mode: 'full' })
    expect(h.ensureCdp).not.toHaveBeenCalled()
    expect(full).toMatchObject({ untrusted: true, docGen: 'g1' })

    await h.call('page_snapshot', { tabId: 'tab_1' }, 'harness:1')
    expect(h.probe.snapshot).toHaveBeenLastCalledWith(h.fakeWebContents, undefined)
  })

  it('page_read 在未借出人标签上零 CDP attach、记只读审计与已被读取提示', async () => {
    const h = createHarness({ tabId: 'tab_1', sessionId: 'ses_1', owner: 'human' })

    const output = await h.call('page_read', { tabId: 'tab_1', mode: 'outline', maxChars: 2048 }, 'harness:1')
    expect(h.probe.read).toHaveBeenCalledWith(h.fakeWebContents, { mode: 'outline', maxChars: 2048 })
    expect(h.ensureCdp).not.toHaveBeenCalled()
    expect(h.notes).toContainEqual({ tabId: 'tab_1', phrase: '读取页面正文' })
    expect(h.markReadCalls).toEqual([{ tabId: 'tab_1', clientId: 'harness:1' }])
    expect(h.audits).toEqual([
      {
        type: 'page_read',
        tabId: 'tab_1',
        clientId: 'harness:1',
        sessionId: 'ses_1',
        origin: 'https://example.com',
      },
    ])
    expect(output).toEqual({
      untrusted: true,
      origin: 'https://example.com',
      url: 'https://example.com/page',
      title: '测试页',
      mode: 'text',
      content: '可见正文内容',
      headings: [{ level: 1, text: '主标题' }],
      truncated: false,
      omittedChars: 0,
    })
  })

  it('page_read 在其他客户端标签上被拒绝（GRANT_DENIED）', async () => {
    const h = createHarness({ tabId: 'tab_1', sessionId: 'ses_1', owner: { clientId: 'harness:other' } })
    await expect(h.call('page_read', { tabId: 'tab_1' }, 'harness:1')).rejects.toMatchObject({
      code: 'GRANT_DENIED',
    })
    expect(h.probe.read).not.toHaveBeenCalled()
  })

  it('Bedrock 审计白名单持久化 page_read 为 read 档事件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-page-read-audit-'))
    tempDirs.push(dir)
    const bedrock = createBedrockContext({
      store: new MemoryBrowserStore(),
      clock: new ManualClock(1_700_000_000_000),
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
    })
    bedrock.core.onAudit({ type: 'page_read', tabId: 'tab_1', clientId: 'harness:1', origin: 'https://example.com' })
    const entry = bedrock.core.auditLog.readAll().find((line) => line.capability === 'event.page_read')
    expect(entry).toBeDefined()
    expect(entry?.tier).toBe('read')
    expect(entry?.tabId).toBe('tab_1')
    expect(entry?.clientId).toBe('harness:1')
  })
})

describe('page_act 动作闭环、可动作性错误码与自愈边界', () => {
  const ownedTab: MockTab = { tabId: 'tab_1', sessionId: 'ses_1', owner: { clientId: 'harness:1' } }

  it('hover 传 focusMode=none、allowHeal=true 并调用 cdp.hover', async () => {
    const h = createHarness(ownedTab)
    await h.call('page_act', { tabId: 'tab_1', kind: 'hover', ref: 'g1:e1' })
    expect(h.notes).toContainEqual({ tabId: 'tab_1', phrase: '悬停页面元素' })
    expect(h.probe.resolve).toHaveBeenCalledWith(h.fakeWebContents, 'g1:e1', {
      focusMode: 'none',
      allowHeal: true,
    })
    expect(h.cdp.hover).toHaveBeenCalledWith(140, 220)
    expect(h.releasedLeases).toHaveLength(1)
  })

  it('click 传 allowHeal=true 并透传 clickCount（默认 1 / 双击 2）', async () => {
    const h = createHarness(ownedTab)
    await h.call('page_act', { tabId: 'tab_1', kind: 'click', ref: 'g1:e1' })
    expect(h.probe.resolve).toHaveBeenCalledWith(h.fakeWebContents, 'g1:e1', {
      focusMode: 'none',
      allowHeal: true,
    })
    expect(h.cdp.click).toHaveBeenCalledWith(140, 220, 1)

    await h.call('page_act', { tabId: 'tab_1', kind: 'click', ref: 'g1:e2', clickCount: 2 })
    expect(h.cdp.click).toHaveBeenLastCalledWith(140, 220, 2)
  })

  it('fill 传 focusMode=select-all、allowHeal=false 并强制回读校验', async () => {
    const h = createHarness(ownedTab)
    await h.call('page_act', { tabId: 'tab_1', kind: 'fill', ref: 'g1:e3', value: '新值' })
    expect(h.probe.resolve).toHaveBeenCalledWith(h.fakeWebContents, 'g1:e3', {
      focusMode: 'select-all',
      allowHeal: false,
    })
    expect(h.cdp.insertText).toHaveBeenCalledWith('新值')
    expect(h.probe.verifyValue).toHaveBeenCalledWith(h.fakeWebContents, 'g1:e3', '新值')

    h.probe.verifyValue.mockResolvedValueOnce({ found: true, matched: false })
    await expect(
      h.call('page_act', { tabId: 'tab_1', kind: 'fill', ref: 'g1:e3', value: '改写失败' }),
    ).rejects.toMatchObject({
      code: 'STAGE_UNAVAILABLE',
      details: { reason: 'fill_readback_mismatch', ref: 'g1:e3' },
    })
  })

  it('type 传 focusMode=focus、allowHeal=false（不清空、不触发 verifyValue）', async () => {
    const h = createHarness(ownedTab)
    await h.call('page_act', { tabId: 'tab_1', kind: 'type', ref: 'g1:e4', value: '追加' })
    expect(h.probe.resolve).toHaveBeenCalledWith(h.fakeWebContents, 'g1:e4', {
      focusMode: 'focus',
      allowHeal: false,
    })
    expect(h.cdp.insertText).toHaveBeenCalledWith('追加')
    expect(h.probe.verifyValue).not.toHaveBeenCalled()
  })

  it('scroll 传 allowHeal=true，press 传 ref 时 focusMode=focus、allowHeal=false，select 不走 resolve', async () => {
    const h = createHarness(ownedTab)

    await h.call('page_act', { tabId: 'tab_1', kind: 'scroll', ref: 'g1:e5', value: '240' })
    expect(h.probe.resolve).toHaveBeenLastCalledWith(h.fakeWebContents, 'g1:e5', {
      focusMode: 'none',
      allowHeal: true,
    })
    expect(h.cdp.scroll).toHaveBeenCalledWith(140, 220, 240)

    await h.call('page_act', { tabId: 'tab_1', kind: 'press', ref: 'g1:e6', value: 'Control+a' })
    expect(h.probe.resolve).toHaveBeenLastCalledWith(h.fakeWebContents, 'g1:e6', {
      focusMode: 'focus',
      allowHeal: false,
    })
    expect(h.cdp.press).toHaveBeenCalledWith('Control+a')

    h.probe.resolve.mockClear()
    await h.call('page_act', { tabId: 'tab_1', kind: 'select', ref: 'g1:e7', value: '直播' })
    expect(h.probe.resolve).not.toHaveBeenCalled()
    expect(h.probe.selectOption).toHaveBeenCalledWith(h.fakeWebContents, 'g1:e7', '直播')
  })

  it('zeroSize 与 occluded 在 click/hover/fill/type 上一律映射为 ELEMENT_NOT_ACTIONABLE（含 occludedBy）', async () => {
    const actionableKinds = ['click', 'hover', 'fill', 'type'] as const
    for (const kind of actionableKinds) {
      const h = createHarness(ownedTab)
      h.probe.resolve.mockResolvedValueOnce({
        found: true,
        rect: { x: 0, y: 0, width: 0, height: 0 },
        zeroSize: true,
      })
      try {
        await h.call('page_act', { tabId: 'tab_1', kind, ref: 'g1:e1', value: 'abc' })
        expect.unreachable(`${kind} zeroSize 应抛 ELEMENT_NOT_ACTIONABLE`)
      } catch (error) {
        expect(error).toBeInstanceOf(GinkoError)
        const ginko = error as GinkoError
        expect(ginko.code).toBe('ELEMENT_NOT_ACTIONABLE')
        expect(ginko.retryable).toBe(true)
        expect(ginko.details).toEqual({ reason: 'element_not_visible', ref: 'g1:e1' })
      }
      expect(h.cdp.click).not.toHaveBeenCalled()
      expect(h.cdp.hover).not.toHaveBeenCalled()
      expect(h.cdp.insertText).not.toHaveBeenCalled()

      const occludedBy = { tag: 'div', role: 'dialog', name: '确认弹窗' }
      h.probe.resolve.mockResolvedValueOnce({
        found: true,
        rect: { x: 10, y: 10, width: 100, height: 30 },
        occluded: true,
        occludedBy,
      })
      try {
        await h.call('page_act', { tabId: 'tab_1', kind, ref: 'g1:e2', value: 'abc' })
        expect.unreachable(`${kind} occluded 应抛 ELEMENT_NOT_ACTIONABLE`)
      } catch (error) {
        expect(error).toBeInstanceOf(GinkoError)
        const ginko = error as GinkoError
        expect(ginko.code).toBe('ELEMENT_NOT_ACTIONABLE')
        expect(ginko.retryable).toBe(true)
        expect(ginko.details).toEqual({
          reason: 'element_occluded',
          ref: 'g1:e2',
          occludedBy,
        })
      }
    }
  })

  it('page_act(select) 报错绝不回显明文 value；press 带 ref 遵守可动作性；OOPIF 解析期收回立即拒绝（I4 / S1）', async () => {
    // 1) select 未匹配选项时错误消息不包含明文 value
    const hSelect = createHarness(ownedTab)
    hSelect.probe.selectOption.mockResolvedValueOnce({ found: true, matched: false })
    try {
      await hSelect.call('page_act', { tabId: 'tab_1', kind: 'select', ref: 'g1:e1', value: 'CANARY_SECRET_OPT' })
      expect.unreachable('select 未匹配应抛 INVALID_INPUT')
    } catch (error) {
      expect(error).toBeInstanceOf(GinkoError)
      const ginko = error as GinkoError
      expect(ginko.code).toBe('INVALID_INPUT')
      expect(ginko.message).not.toContain('CANARY_SECRET_OPT')
      expect(JSON.stringify(ginko.details)).not.toContain('CANARY_SECRET_OPT')
    }

    // 2) press 带 ref 且元素被遮挡时拒返 ELEMENT_NOT_ACTIONABLE，不派发按键
    const hPress = createHarness(ownedTab)
    hPress.probe.resolve.mockResolvedValueOnce({
      found: true,
      rect: { x: 10, y: 10, width: 100, height: 30 },
      occluded: true,
      occludedBy: { tag: 'div', role: 'dialog', name: '确认框' },
    })
    await expect(
      hPress.call('page_act', { tabId: 'tab_1', kind: 'press', ref: 'g1:e2', value: 'Enter' }),
    ).rejects.toMatchObject({ code: 'ELEMENT_NOT_ACTIONABLE' })
    expect(hPress.cdp.press).not.toHaveBeenCalled()

    // 3) OOPIF resolveSubframeSessionId 异步期间用户收回借出标签 → 立即抛 LEASE_LOST 且不点击
    const lentTab: MockTab = {
      ...ownedTab,
      owner: 'human',
      lend: { clientId: 'harness:1', status: 'active', lendGen: 3 },
    }
    const hReclaim = createHarness(lentTab)
    hReclaim.probe.resolve.mockResolvedValueOnce({
      found: true,
      rect: { x: 100, y: 100, width: 80, height: 30 },
      frameTarget: {
        url: 'https://frame.test/pay',
        origin: 'https://frame.test',
        localRect: { x: 10, y: 10, width: 80, height: 30 },
        frameRect: { x: 90, y: 90, width: 300, height: 200 },
      },
    })
    ;(hReclaim.cdp as Record<string, unknown>).resolveSubframeSessionId = vi.fn(async () => {
      lentTab.lend = { clientId: 'harness:1', status: 'reclaiming', lendGen: 3 }
      return 'sub_session_1'
    })
    await expect(hReclaim.call('page_act', { tabId: 'tab_1', kind: 'click', ref: 'f2:g1:e1' })).rejects.toMatchObject({
      code: 'LEASE_LOST',
    })
    expect(hReclaim.cdp.click).not.toHaveBeenCalled()

    // 4) fill 空字符串改发 Backspace 清空选区，不调 insertText('')
    const hEmptyFill = createHarness(ownedTab)
    await hEmptyFill.call('page_act', { tabId: 'tab_1', kind: 'fill', ref: 'g1:e1', value: '' })
    expect(hEmptyFill.cdp.press).toHaveBeenCalledWith('Backspace')
    expect(hEmptyFill.cdp.insertText).not.toHaveBeenCalled()
    expect(hEmptyFill.probe.verifyValue).toHaveBeenCalledWith(hEmptyFill.fakeWebContents, 'g1:e1', '')

    // 5) 绑店无端点会话返回 writeGateWarning: 'entity_bound_no_endpoints'；有规则或未绑定时省略
    const hBoundNoRules = createHarness(ownedTab, { boundSession: true, writeGateRuleCount: 0 })
    const boundOut = await hBoundNoRules.call('page_act', { tabId: 'tab_1', kind: 'press', ref: 'Enter' })
    expect(boundOut).toEqual({
      ok: true,
      interceptedWrites: [],
      writeGateWarning: 'entity_bound_no_endpoints',
    })
    const hBoundWithRules = createHarness(ownedTab, { boundSession: true, writeGateRuleCount: 1 })
    const guardedOut = await hBoundWithRules.call('page_act', { tabId: 'tab_1', kind: 'press', ref: 'Enter' })
    expect(guardedOut).toEqual({ ok: true, interceptedWrites: [] })
  })
})
