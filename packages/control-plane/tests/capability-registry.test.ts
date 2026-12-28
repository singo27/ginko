/**
 * 可逆能力注册表：静态目录、bind/register disposer、未绑定闸门短路（`docs/design/02-control/control-plane.md` §1）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GinkoError, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import { AuditLog } from '../src/audit-log'
import { CapabilityRegistry } from '../src/capabilities'
import { M1_CAPABILITY_SPECS } from '../src/capability-catalog'
import { ConfirmationService } from '../src/confirmations'
import { ControlGate } from '../src/control-gate'
import { GrantService } from '../src/grants'

const SES_A = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'
const TAB_OWNED = 'tab_owned_aaaaaaaaaaaaaaaaaa'
const CLIENT = 'harness:one'
const WINDOW = 'win_1'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function auditDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-registry-'))
  tempDirs.push(dir)
  return join(dir, 'audit')
}

const ctx = { clientId: CLIENT, windowId: WINDOW }

describe('CapabilityRegistry 可逆绑定', () => {
  it('loadCatalog 装载 161 条，初始全未绑定，目录暴露 49 个非 human/view 能力', () => {
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    expect(registry.list()).toHaveLength(161)
    expect(registry.listUnboundIds()).toHaveLength(161)
    expect(registry.listExposedCapabilities()).toHaveLength(49)
    expect(registry.listExposedCapabilities().map((capability) => capability.id)).not.toContain('tab_lend')
    expect(registry.listExposedCapabilities().map((capability) => capability.id)).toContain('page_read')
    expect(registry.listExposedCapabilities().map((capability) => capability.id)).toContain('page_console')
    expect(registry.listExposedCapabilities().map((capability) => capability.id)).toContain('page_network')
    expect(registry.listExposedCapabilities().map((capability) => capability.id)).not.toContain('devtools_toggle')
    expect(registry.listExposedCapabilities().map((capability) => capability.id)).not.toContain(
      'session_inspectExposure',
    )
    expect(registry.has('page_act')).toBe(true)
    expect(registry.has('page_read')).toBe(true)
    expect(registry.isBound('page_act')).toBe(false)
    expect(registry.isBound('not.a.capability')).toBe(false)
  })

  it('bind 绑定 handler，disposer 只解绑自己的注册，invoke 未绑定返 STAGE_UNAVAILABLE', async () => {
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    const first = registry.bind('session_list', (() => ({ sessions: [{ id: 'first' }] })) as never)
    expect(registry.isBound('session_list')).toBe(true)
    expect(registry.listUnboundIds()).toHaveLength(160)
    expect(registry.listUnboundIds((id) => id === 'session_list')).toEqual([])

    let thrown: unknown
    try {
      registry.bind('session_list', () => ({ sessions: [] }))
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(GinkoError)
    expect((thrown as GinkoError).code).toBe('INVALID_INPUT')

    const bound = await registry.invoke('session_list', {}, ctx)
    expect(bound.ok).toBe(true)
    if (bound.ok) expect(bound.data).toEqual({ sessions: [{ id: 'first' }] })

    first()
    expect(registry.isBound('session_list')).toBe(false)
    const unbound = await registry.invoke('session_list', {}, ctx)
    expect(unbound.ok).toBe(false)
    if (!unbound.ok) {
      expect(unbound.error.code).toBe('STAGE_UNAVAILABLE')
      expect(unbound.error.message).toContain('session_list')
    }
    const missing = await registry.invoke('not.a.capability', {}, ctx)
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('NOT_FOUND')

    const second = registry.bind('session_list', (() => ({ sessions: [{ id: 'second' }] })) as never)
    first()
    first()
    expect(registry.isBound('session_list')).toBe(true)
    const rebound = await registry.invoke('session_list', {}, ctx)
    expect(rebound.ok).toBe(true)
    if (rebound.ok) expect(rebound.data).toEqual({ sessions: [{ id: 'second' }] })
    second()
    second()
    expect(registry.isBound('session_list')).toBe(false)

    try {
      registry.bind('not.a.capability' as never, () => ({ ok: true }) as never)
      thrown = undefined
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(GinkoError)
    expect((thrown as GinkoError).code).toBe('INVALID_INPUT')
  })

  it('register 动态添加并随 disposer 一并撤销', async () => {
    const registry = new CapabilityRegistry()
    const dispose = registry.register({
      id: 'session_list',
      tier: 'read',
      description: '动态会话列表',
      handler: (() => ({ sessions: [{ id: 'dyn' }] })) as never,
    })
    expect(registry.has('session_list')).toBe(true)
    expect(registry.isBound('session_list')).toBe(true)
    expect(registry.listUnboundIds()).toEqual([])
    expect(registry.list()).toEqual([
      expect.objectContaining({ id: 'session_list', description: '动态会话列表', humanOnly: false }),
    ])
    const invoked = await registry.invoke('session_list', {}, ctx)
    expect(invoked.ok).toBe(true)

    let thrown: unknown
    try {
      registry.register({
        id: 'session_list',
        tier: 'read',
        description: '重复',
        handler: () => ({ sessions: [] }),
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(GinkoError)
    expect((thrown as GinkoError).code).toBe('INVALID_INPUT')

    dispose()
    expect(registry.has('session_list')).toBe(false)
    expect(registry.isBound('session_list')).toBe(false)
    const gone = await registry.invoke('session_list', {}, ctx)
    expect(gone.ok).toBe(false)
    if (!gone.ok) expect(gone.error.code).toBe('NOT_FOUND')
    dispose()
    expect(registry.has('session_list')).toBe(false)

    // 动态插件工具（不在静态 CommandName 闭集内的 `<packageId>_*`）同样支持注册、透传 taskSupport 并可逆卸载
    const disposePluginTool = registry.register({
      id: 'alpha-workspace.import.file',
      tier: 'data.write',
      targetKind: 'entity',
      taskSupport: 'optional',
      description: '动态插件导入工具',
      inputSchema: {
        type: 'object',
        properties: { entityRef: { type: 'string' } },
        required: ['entityRef'],
        additionalProperties: false,
      },
      handler: (input) => ({ imported: input.entityRef }),
    })
    expect(registry.has('alpha-workspace.import.file')).toBe(true)
    expect(registry.list()[0]?.taskSupport).toBe('optional')
    const pluginInvoked = await registry.invoke('alpha-workspace.import.file', { entityRef: 'shop_1' }, ctx)
    expect(pluginInvoked).toEqual({ ok: true, data: { imported: 'shop_1' } })
    disposePluginTool()
    expect(registry.has('alpha-workspace.import.file')).toBe(false)
  })

  it('loadCatalog 重复 id 抛 INVALID_INPUT', () => {
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    let thrown: unknown
    try {
      registry.loadCatalog(M1_CAPABILITY_SPECS)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(GinkoError)
    expect((thrown as GinkoError).code).toBe('INVALID_INPUT')
  })
})

describe('ControlGate 未绑定前置短路', () => {
  it('未绑定的 act/system 工具立即 STAGE_UNAVAILABLE，不建确认卡、不写 audit.intent', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock, grants })
    const audit = new AuditLog({ dir: auditDir(), clock })
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock,
      lookups: {
        resolveWindowActiveTarget: () => ({ sessionId: SES_A, tabId: TAB_OWNED }),
        lookupTab: (tabId) =>
          tabId === TAB_OWNED
            ? {
                tabId: TAB_OWNED,
                sessionId: SES_A,
                owner: { clientId: CLIENT },
                origin: 'https://example.com',
                windowId: WINDOW,
              }
            : null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: (id) => id === SES_A,
        windowIdForSession: () => WINDOW,
      },
    })

    const act = await gate.execute({
      caller: { kind: 'client', clientId: CLIENT, displayName: 'Harness' },
      capabilityId: 'page_act',
      rawInput: { tabId: TAB_OWNED, kind: 'click', ref: 'n1' },
    })
    expect(act.ok).toBe(false)
    if (!act.ok) {
      expect(act.error.code).toBe('STAGE_UNAVAILABLE')
      expect(act.error.message).toContain('page_act')
    }

    const created = await gate.execute({
      caller: { kind: 'client', clientId: CLIENT, displayName: 'Harness' },
      capabilityId: 'session_create',
      rawInput: { name: '机建身份' },
    })
    expect(created.ok).toBe(false)
    if (!created.ok) {
      expect(created.error.code).toBe('STAGE_UNAVAILABLE')
      expect(created.error.message).toContain('session_create')
    }

    expect(confirmations.listPending()).toEqual([])
    expect(audit.readAll()).toEqual([])
  })
})
