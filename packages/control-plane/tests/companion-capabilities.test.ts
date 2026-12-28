import { describe, expect, it } from 'vitest'

import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type { CapabilitySpec } from '@ginko/desktop-contracts'
import {
  ALL_CAPABILITY_SCHEMAS,
  COMPANION_COLLECT_CAPABILITIES,
  COMPANION_HEARTBEAT_CAPABILITIES,
  evaluatePolicy,
  GrantService,
  M1_CAPABILITY_SPECS,
  TOOL_INPUT_SCHEMAS,
} from '../src'

const SPECS: readonly CapabilitySpec[] = M1_CAPABILITY_SPECS

describe('companion-rpa capabilities & minimal collect grant（0026 Phase 1）', () => {
  it('能力目录为 162 条、目录非 human/view 49 条（含 5 条 companionOnly + 20 条默认外部 MCP + 24 条 mcpHidden），包含 7 条伴生与声明式只读能力且零内置 data.*', () => {
    expect(SPECS).toHaveLength(162)
    const exposed = SPECS.filter((spec) => spec.humanOnly !== true && spec.viewAction !== true)
    expect(exposed).toHaveLength(49)
    expect(exposed.filter((spec) => spec.companionOnly === true)).toHaveLength(5)
    expect(exposed.filter((spec) => spec.companionOnly !== true && spec.mcpHidden !== true)).toHaveLength(20)
    expect(Object.keys(TOOL_INPUT_SCHEMAS)).toHaveLength(49)

    const byId = new Map<string, CapabilitySpec>(SPECS.map((spec) => [spec.id, spec]))
    expect(byId.get('platform_identityProbe')?.tier).toBe('read')
    expect(byId.get('platform_signedFetch')?.tier).toBe('act')
    expect(byId.get('platform_downloadFile')?.tier).toBe('act')
    expect(byId.get('rpa_companion_reportState')?.tier).toBe('act')
    expect(byId.get('rpa_companion_syncBindings')?.tier).toBe('act')
    expect(byId.get('rpa_companion_control')?.humanOnly).toBe(true)
    expect(byId.get('rpa_companion_status')?.humanOnly).toBe(true)

    for (const id of [
      'platform_identityProbe',
      'platform_signedFetch',
      'platform_downloadFile',
      'rpa_companion_reportState',
      'rpa_companion_syncBindings',
      'rpa_companion_control',
      'rpa_companion_status',
    ] as const) {
      expect(ALL_CAPABILITY_SCHEMAS[id]).toBeDefined()
    }
  })

  it('COMPANION_COLLECT_CAPABILITIES 守最小权限红线：零 page_evaluate、零 platform.write、零系统写、零 humanOnly', () => {
    const byId = new Map<string, CapabilitySpec>(SPECS.map((spec) => [spec.id, spec]))

    expect(COMPANION_COLLECT_CAPABILITIES).not.toContain('page_evaluate')
    expect(COMPANION_COLLECT_CAPABILITIES).not.toContain('settings_update')
    expect(COMPANION_COLLECT_CAPABILITIES).not.toContain('history_clear')
    expect(COMPANION_COLLECT_CAPABILITIES).not.toContain('rpa_companion_control')
    expect(COMPANION_COLLECT_CAPABILITIES).not.toContain('rpa_companion_status')

    for (const capId of COMPANION_COLLECT_CAPABILITIES) {
      const spec = byId.get(capId)
      expect(spec, `unknown capability in preset: ${capId}`).toBeDefined()
      expect(spec?.humanOnly, `preset must not include humanOnly: ${capId}`).not.toBe(true)
      expect(spec?.tier, `preset must not include platform.write: ${capId}`).not.toBe('platform.write')
      expect(spec?.tier, `preset must not include system tier: ${capId}`).not.toBe('system')
    }
  })

  it('GrantService.createCompanionCollectGrant 仅放行目标身份/白名单站点/绑定实体且拒绝越界与高危能力', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const grants = new GrantService({ store, clock })

    expect(() =>
      grants.createCompanionCollectGrant({
        clientId: 'harness:comp1',
        sessions: ['*'],
        origins: ['https://compass.portal-alpha.com'],
        entities: ['workspace:alpha:shop_1'],
      }),
    ).toThrow(/sessionId/)

    expect(() =>
      grants.createCompanionCollectGrant({
        clientId: 'harness:comp1',
        sessions: ['ses_1'],
        origins: [],
        entities: ['workspace:alpha:shop_1'],
      }),
    ).toThrow(/origin/)

    expect(() =>
      grants.createCompanionCollectGrant({
        clientId: 'harness:comp1',
        sessions: ['ses_1'],
        origins: ['https://compass.portal-alpha.com'],
        entities: [],
      }),
    ).toThrow(/entityRef/)

    const grant = grants.createCompanionCollectGrant({
      clientId: 'harness:comp1',
      sessions: ['ses_1'],
      origins: ['https://compass.portal-alpha.com', 'https://adcenter.portal-alpha.com'],
      entities: ['workspace:alpha:shop_1'],
    })
    const active = grants.listForClient('harness:comp1')
    expect(active).toHaveLength(1)
    expect(grant.capabilities).toEqual([...COMPANION_COLLECT_CAPABILITIES])

    expect(
      evaluatePolicy(
        {
          clientId: 'harness:comp1',
          clientKind: 'harness',
          capability: 'platform_signedFetch',
          tier: 'act',
          requiresTarget: true,
          target: { sessionId: 'ses_1', origin: 'https://compass.portal-alpha.com' },
          now: clock.now(),
        },
        active,
      ).decision,
    ).toBe('allow')

    expect(
      evaluatePolicy(
        {
          clientId: 'harness:comp1',
          clientKind: 'harness',
          capability: 'rpa_companion_syncBindings',
          tier: 'act',
          requiresTarget: false,
          now: clock.now(),
        },
        active,
      ).decision,
    ).toBe('allow')

    expect(
      evaluatePolicy(
        {
          clientId: 'harness:comp1',
          clientKind: 'harness',
          capability: 'page_evaluate',
          tier: 'act',
          requiresTarget: true,
          target: { sessionId: 'ses_1', origin: 'https://compass.portal-alpha.com' },
          now: clock.now(),
        },
        active,
      ).decision,
    ).toBe('confirmation')

    expect(
      evaluatePolicy(
        {
          clientId: 'harness:comp1',
          clientKind: 'harness',
          capability: 'platform_signedFetch',
          tier: 'act',
          requiresTarget: true,
          target: { sessionId: 'ses_other', origin: 'https://compass.portal-alpha.com' },
          now: clock.now(),
        },
        active,
      ).decision,
    ).toBe('confirmation')
  })

  it('GrantService.createCompanionHeartbeatGrant 放行 reportState 与 syncBindings 且零会话/站点/实体权限', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const grants = new GrantService({ store, clock })

    expect(COMPANION_HEARTBEAT_CAPABILITIES).toEqual(['rpa_companion_reportState', 'rpa_companion_syncBindings'])
    grants.createCompanionHeartbeatGrant('harness:comp_hb')
    const active = grants.listForClient('harness:comp_hb')

    expect(
      evaluatePolicy(
        {
          clientId: 'harness:comp_hb',
          clientKind: 'harness',
          capability: 'rpa_companion_reportState',
          tier: 'act',
          requiresTarget: false,
          now: clock.now(),
        },
        active,
      ).decision,
    ).toBe('allow')

    expect(
      evaluatePolicy(
        {
          clientId: 'harness:comp_hb',
          clientKind: 'harness',
          capability: 'rpa_companion_syncBindings',
          tier: 'act',
          requiresTarget: false,
          now: clock.now(),
        },
        active,
      ).decision,
    ).toBe('allow')

    expect(
      evaluatePolicy(
        {
          clientId: 'harness:comp_hb',
          clientKind: 'harness',
          capability: 'platform_identityProbe',
          tier: 'read',
          requiresTarget: true,
          target: { sessionId: 'ses_1' },
          now: clock.now(),
        },
        active,
      ).decision,
    ).toBe('deny')
  })
})
