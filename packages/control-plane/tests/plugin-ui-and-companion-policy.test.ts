/**
 * L4 安全控制面回归测试：`plugin_ui` 独立调用方隔离、`rpa_companion_syncBindings` 收归 human-only、
 * 以及确认 `source: 'peer'` 跨包特权豁免已彻底移除。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import {
  AuditLog,
  CapabilityRegistry,
  COMPANION_COLLECT_CAPABILITIES,
  COMPANION_HEARTBEAT_CAPABILITIES,
  ConfirmationService,
  ControlGate,
  GrantService,
  M1_CAPABILITY_SPECS,
  TOOL_INPUT_SCHEMAS,
} from '../src'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function setupGate() {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-cp-l4-'))
  tempDirs.push(dir)
  const clock = new ManualClock(1_750_000_000_000)
  const store = new MemoryBrowserStore()
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
  const grants = new GrantService({ store, clock })
  const confirmations = new ConfirmationService({ store, clock, grants })
  const audit = new AuditLog({ dir: join(dir, 'audit'), clock })

  const seenContexts: Array<{ capability: string; clientId: string; callerPackageId?: string }> = []
  registry.bind('session_list', (_input, ctx) => {
    seenContexts.push({ capability: 'session_list', clientId: ctx.clientId, callerPackageId: ctx.callerPackageId })
    return { sessions: [] }
  })
  registry.bind('tab_list', (_input, ctx) => {
    seenContexts.push({ capability: 'tab_list', clientId: ctx.clientId, callerPackageId: ctx.callerPackageId })
    return { tabs: [] }
  })
  registry.bind('tab_close', (_input, ctx) => {
    seenContexts.push({ capability: 'tab_close', clientId: ctx.clientId, callerPackageId: ctx.callerPackageId })
    return { ok: true }
  })
  registry.bind('rpa_companion_syncBindings', (input, ctx) => {
    seenContexts.push({
      capability: 'rpa_companion_syncBindings',
      clientId: ctx.clientId,
      callerPackageId: ctx.callerPackageId,
    })
    return { ok: true, synced: input.bindings.length }
  })
  registry.bind('platform_signedFetch', (_input, ctx) => {
    seenContexts.push({
      capability: 'platform_signedFetch',
      clientId: ctx.clientId,
      callerPackageId: ctx.callerPackageId,
    })
    return {
      status: 200,
      contentType: 'application/json',
      finalOrigin: 'https://example.com',
      bytes: 2,
      untrusted: true,
      data: {},
    }
  })
  registry.register({
    id: 'demo_query',
    tier: 'read',
    description: 'demo query',
    targetKind: 'none',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    handler: (_input, ctx) => {
      seenContexts.push({ capability: 'demo_query', clientId: ctx.clientId, callerPackageId: ctx.callerPackageId })
      return { rows: [] }
    },
  })
  registry.register({
    id: 'other_query',
    tier: 'read',
    description: 'other query',
    targetKind: 'none',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    handler: () => ({ rows: [] }),
  })

  const gate = new ControlGate({
    registry,
    grants,
    confirmations,
    audit,
    clock,
    store,
    lookups: {
      resolveWindowActiveTarget: () => ({ sessionId: 'sess_1', tabId: 'tab_human' }),
      lookupTab: (tabId) =>
        tabId === 'tab_human'
          ? { tabId: 'tab_human', sessionId: 'sess_1', origin: 'https://example.com', owner: 'human' }
          : null,
      lookupBookmark: () => null,
      lookupDownload: () => null,
      lookupSession: (sid) => sid === 'sess_1',
    },
  })

  return { gate, grants, registry, audit, seenContexts, cleanup: () => store.close() }
}

describe('L4 控制面安全硬化：plugin_ui 独立身份与实体绑定收归 human-only', () => {
  it('rpa_companion_syncBindings 不在伴生能力集与 MCP 暴露工具面中，伴生调用被拒', async () => {
    expect(COMPANION_HEARTBEAT_CAPABILITIES).not.toContain('rpa_companion_syncBindings')
    expect(COMPANION_COLLECT_CAPABILITIES).not.toContain('rpa_companion_syncBindings')
    expect(Object.hasOwn(TOOL_INPUT_SCHEMAS, 'rpa_companion_syncBindings')).toBe(false)
    expect(Object.hasOwn(TOOL_INPUT_SCHEMAS, 'pkg_draft')).toBe(false)
    expect(Object.hasOwn(TOOL_INPUT_SCHEMAS, 'pkg_trial')).toBe(false)

    const { gate, cleanup } = setupGate()
    try {
      const companionRes = await gate.execute({
        caller: { kind: 'client', clientId: 'comp_1', displayName: 'Comp', clientRole: 'companion' },
        capabilityId: 'rpa_companion_syncBindings',
        rawInput: { packageId: 'demo', bindings: [] },
      })
      expect(companionRes.ok).toBe(false)
      if (!companionRes.ok) expect(companionRes.error.code).toBe('GRANT_DENIED')

      const humanRes = await gate.execute({
        caller: { kind: 'human', windowId: 'w1', viewKind: 'chrome' },
        capabilityId: 'rpa_companion_syncBindings',
        rawInput: { packageId: 'demo', bindings: [] },
      })
      expect(humanRes.ok).toBe(true)
    } finally {
      cleanup()
    }
  })

  it('plugin_ui 使用独立 clientId 与 callerPackageId，禁止越权调 tab_list / tab_close / 跨包工具 / 绕过 I4', async () => {
    const { gate, seenContexts, cleanup } = setupGate()
    try {
      // 允许调本包动态工具与白名单安全能力，且 clientId 为 plugin_ui:demo（绝非 human）
      const okOwn = await gate.execute({
        caller: { kind: 'plugin_ui', windowId: 'w1', packageId: 'demo' },
        capabilityId: 'demo_query',
        rawInput: {},
      })
      expect(okOwn.ok).toBe(true)
      expect(seenContexts.at(-1)).toEqual({
        capability: 'demo_query',
        clientId: 'plugin_ui:demo',
        callerPackageId: 'demo',
      })

      // 允许调本包 syncBindings
      const okBind = await gate.execute({
        caller: { kind: 'plugin_ui', windowId: 'w1', packageId: 'demo' },
        capabilityId: 'rpa_companion_syncBindings',
        rawInput: { packageId: 'demo', bindings: [] },
      })
      expect(okBind.ok).toBe(true)

      // 拒绝跨包 syncBindings
      const denyCrossBind = await gate.execute({
        caller: { kind: 'plugin_ui', windowId: 'w1', packageId: 'demo' },
        capabilityId: 'rpa_companion_syncBindings',
        rawInput: { packageId: 'other', bindings: [] },
      })
      expect(denyCrossBind.ok).toBe(false)
      if (!denyCrossBind.ok) expect(denyCrossBind.error.code).toBe('GRANT_DENIED')

      // 拒绝跨包动态工具
      const denyOtherTool = await gate.execute({
        caller: { kind: 'plugin_ui', windowId: 'w1', packageId: 'demo' },
        capabilityId: 'other_query',
        rawInput: {},
      })
      expect(denyOtherTool.ok).toBe(false)
      if (!denyOtherTool.ok) expect(denyOtherTool.error.code).toBe('GRANT_DENIED')

      // 拒绝跨会话 tab_list 与 tab_close
      const denyTabList = await gate.execute({
        caller: { kind: 'plugin_ui', windowId: 'w1', packageId: 'demo' },
        capabilityId: 'tab_list',
        rawInput: { sessionId: 'sess_1' },
      })
      expect(denyTabList.ok).toBe(false)
      if (!denyTabList.ok) expect(denyTabList.error.code).toBe('GRANT_DENIED')

      const denyTabClose = await gate.execute({
        caller: { kind: 'plugin_ui', windowId: 'w1', packageId: 'demo' },
        capabilityId: 'tab_close',
        rawInput: { tabId: 'tab_human' },
      })
      expect(denyTabClose.ok).toBe(false)
      if (!denyTabClose.ok) expect(denyTabClose.error.code).toBe('GRANT_DENIED')

      // 拒绝借 platform_signedFetch 触碰未借出人类标签（守 I4）
      const denyHumanTab = await gate.execute({
        caller: { kind: 'plugin_ui', windowId: 'w1', packageId: 'demo' },
        capabilityId: 'platform_signedFetch',
        rawInput: { tabId: 'tab_human', packageId: 'demo', endpointId: 'ep.read' },
      })
      expect(denyHumanTab.ok).toBe(false)
      if (!denyHumanTab.ok) expect(denyHumanTab.error.code).toBe('NOT_LENT')
    } finally {
      cleanup()
    }
  })
})
