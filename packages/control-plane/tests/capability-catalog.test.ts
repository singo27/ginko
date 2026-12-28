/**
 * 纯净底座能力目录与审计字段契约测试：
 * - 148 条内置静态能力，零内置 `data.*` 静态能力；
 * - 全量静态能力均有运行期 Schema，且显式声明的 `auditFields` 均属于各自 `inputSchema.properties`；
 * - 伴生上报与实体会话绑定同步能力元数据完整。
 */
import { describe, expect, it } from 'vitest'
import type { CapabilitySpec } from '@ginko/desktop-contracts'

import { M1_CAPABILITY_SPECS } from '../src/capability-catalog'
import { ALL_CAPABILITY_SCHEMAS, assertAllCapabilitySchemas } from '../src/tool-schemas'

describe('能力静态目录与审计字段', () => {
  it('底座目录精确 161 条且不含任何静态 data.* 能力（含 bookmark_manage，移除 pkg_draft/pkg_trial，rpa_companion_syncBindings 收归 human-only）', () => {
    const specs: readonly CapabilitySpec[] = M1_CAPABILITY_SPECS
    expect(specs).toHaveLength(161)
    expect(specs.filter((spec) => spec.id.startsWith('data.'))).toEqual([])
    expect(specs.find((spec) => spec.id === 'confirmation_execute')).toMatchObject({
      id: 'confirmation_execute',
      tier: 'read',
      targetKind: 'none',
      auditFields: ['confirmationId'],
    })
    expect(specs.find((spec) => spec.id === 'pkg_draft')).toBeUndefined()
    expect(specs.find((spec) => spec.id === 'pkg_trial')).toBeUndefined()
    const tabLend = specs.find((spec) => spec.id === 'tab_lend')
    expect(tabLend).toMatchObject({
      id: 'tab_lend',
      tier: 'human-only',
      humanOnly: true,
      targetKind: 'tab',
      auditFields: ['tabId', 'clientId', 'ttlMs'],
    })
    for (const feedCap of [
      'pkg_feed_list',
      'pkg_feed_add',
      'pkg_feed_update',
      'pkg_feed_remove',
      'pkg_feed_reset_official',
    ] as const) {
      const spec = specs.find((item) => item.id === feedCap)
      expect(spec, feedCap).toMatchObject({
        id: feedCap,
        tier: 'human-only',
        humanOnly: true,
        targetKind: 'none',
      })
      expect(spec?.auditFields ?? []).not.toContain('authToken')
    }
  })

  it('全量能力目录的显式 auditFields 均属于各自 inputSchema.properties，且伴生同步能力审计关键标识', () => {
    const specs: readonly CapabilitySpec[] = M1_CAPABILITY_SPECS
    expect(() => assertAllCapabilitySchemas(specs)).not.toThrow()
    for (const spec of specs) {
      const props = ALL_CAPABILITY_SCHEMAS[spec.id]?.properties ?? {}
      for (const field of spec.auditFields ?? []) {
        expect(Object.hasOwn(props, field), `${spec.id}.auditFields.${field}`).toBe(true)
      }
    }
    const byId = new Map<string, CapabilitySpec>(specs.map((spec) => [spec.id, spec]))
    expect(byId.get('rpa_companion_reportState')?.auditFields).toEqual(['companionId', 'packageId'])
    expect(byId.get('rpa_companion_syncBindings')).toMatchObject({
      id: 'rpa_companion_syncBindings',
      tier: 'human-only',
      humanOnly: true,
      targetKind: 'none',
      auditFields: ['packageId'],
    })
  })

  it('page_read / page_snapshot / page_act 目录元数据与审计字段符合 Spec 0016 §2.2', () => {
    const byId = new Map<string, CapabilitySpec>(M1_CAPABILITY_SPECS.map((spec) => [spec.id, spec]))
    expect(byId.get('page_read')).toMatchObject({
      id: 'page_read',
      tier: 'read',
      humanOnly: false,
      targetKind: 'tab',
      tabAccess: 'any-visible',
      auditFields: ['tabId', 'mode'],
    })
    expect(byId.get('page_snapshot')?.auditFields).toEqual(['tabId', 'mode'])
    expect(byId.get('page_act')?.auditFields).toEqual(['tabId', 'kind', 'ref', 'value', 'clickCount'])
  })
})
