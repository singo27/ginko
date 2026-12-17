/**
 * 授权策略引擎单测（control-plane §2/§3/§5；0028 M1 边界）。
 * 覆盖：七档决策矩阵、Grant 作用域匹配、origin 通配、有效期/撤销、safeDegrade、形状校验。
 */
import { describe, expect, it } from 'vitest'
import {
  evaluatePolicy,
  matchOriginPattern,
  normalizeOriginPattern,
  SAFE_DEGRADE_CAPABILITIES,
  validateGrantShape,
  type Grant,
  type PolicyRequest,
} from '../src/policy'
import { GinkoError } from '@ginko/browser-core'

const NOW = 1_700_000_000_000

function makeGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: 'grant_1',
    clientId: 'harness:one',
    scope: {
      sessions: ['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'],
      origins: ['https://*.portal-alpha.com'],
      entities: [],
    },
    capabilities: ['page.navigate', 'tab.requestLend', 'session.status'],
    constraints: {},
    presence: 'none',
    expiresAt: null,
    source: 'template',
    createdAt: NOW - 1_000,
    ...overrides,
  }
}

function makeRequest(overrides: Partial<PolicyRequest> = {}): PolicyRequest {
  return {
    clientId: 'harness:one',
    clientKind: 'harness',
    capability: 'page.navigate',
    tier: 'act',
    requiresTarget: true,
    target: {
      sessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      origin: 'https://fxg.portal-alpha.com',
    },
    now: NOW,
    ...overrides,
  }
}

describe('策略引擎：决策矩阵', () => {
  it('壳层（human）持有全部档位，human-only 也不在可编程通道', () => {
    expect(evaluatePolicy(makeRequest({ clientKind: 'human', clientId: 'human', tier: 'system' }), [])).toEqual({
      decision: 'allow',
      reason: 'human_client',
    })
    expect(evaluatePolicy(makeRequest({ clientKind: 'human', clientId: 'human', tier: 'human-only' }), [])).toEqual({
      decision: 'deny',
      reason: 'human_only',
    })
  })

  it('缺显式目标 -> 直接拒绝（I2）', () => {
    const decision = evaluatePolicy(makeRequest({ target: undefined, requiresTarget: true }), [makeGrant()])
    expect(decision).toEqual({ decision: 'deny', reason: 'no_target' })
  })

  it('read 越界立即拒绝（不弹卡），命中 Grant 则放行', () => {
    const request = makeRequest({ tier: 'read', capability: 'session.status' })
    expect(evaluatePolicy(request, [])).toEqual({ decision: 'deny', reason: 'no_grant_read' })
    expect(evaluatePolicy(request, [makeGrant()])).toEqual({
      decision: 'allow',
      reason: 'grant_match',
      grantId: 'grant_1',
    })
  })

  it('非 read 越界 -> 生成确认卡', () => {
    expect(evaluatePolicy(makeRequest(), [])).toEqual({
      decision: 'confirmation',
      reason: 'out_of_scope',
    })
  })

  it('safeDegrade 白名单免卡直通', () => {
    for (const capability of SAFE_DEGRADE_CAPABILITIES) {
      expect(evaluatePolicy(makeRequest({ capability, tier: 'system' }), []).decision).toBe('allow')
    }
    // 不在白名单的写类仍出卡
    expect(evaluatePolicy(makeRequest({ capability: 'platform.write.x', tier: 'platform.write' }), []).decision).toBe(
      'confirmation',
    )
  })

  it('Grant 过期 / 撤销 / 他人 / 能力不符均不命中', () => {
    const base = makeRequest()
    expect(evaluatePolicy(base, [makeGrant({ expiresAt: NOW - 1 })])).toEqual({
      decision: 'confirmation',
      reason: 'out_of_scope',
    })
    expect(evaluatePolicy(base, [makeGrant({ revokedAt: NOW - 1 })])).toEqual({
      decision: 'confirmation',
      reason: 'out_of_scope',
    })
    expect(evaluatePolicy(base, [makeGrant({ clientId: 'harness:two' })])).toEqual({
      decision: 'confirmation',
      reason: 'out_of_scope',
    })
    expect(evaluatePolicy(base, [makeGrant({ capabilities: ['session.status'] })])).toEqual({
      decision: 'confirmation',
      reason: 'out_of_scope',
    })
  })

  it('会话 / origin / 实体作用域必须全部覆盖', () => {
    const grant = makeGrant()
    expect(
      evaluatePolicy(makeRequest({ target: { sessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb' } }), [grant]).decision,
    ).toBe('confirmation')
    expect(
      evaluatePolicy(
        makeRequest({ target: { sessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa', origin: 'https://example.com' } }),
        [grant],
      ).decision,
    ).toBe('confirmation')
    expect(
      evaluatePolicy(
        makeRequest({
          target: { sessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa', entityRef: 'workspace.shop:shp_01' },
        }),
        [grant],
      ).decision,
    ).toBe('confirmation')
    expect(
      evaluatePolicy(
        makeRequest({
          target: { sessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa', entityRef: 'workspace.shop:shp_01' },
        }),
        [
          makeGrant({
            scope: {
              sessions: ['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'],
              origins: 'all',
              entities: ['workspace.shop:shp_01'],
            },
          }),
        ],
      ).decision,
    ).toBe('allow')
  })

  it('origins 语义：[] 不授予任何站点；all 显式放行；模式支持最左通配', () => {
    const target = { sessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa', origin: 'https://compass.portal-alpha.com' }
    expect(
      evaluatePolicy(makeRequest({ target }), [
        makeGrant({ scope: { sessions: ['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'], origins: [], entities: [] } }),
      ]).decision,
    ).toBe('confirmation')
    expect(
      evaluatePolicy(makeRequest({ target }), [
        makeGrant({ scope: { sessions: ['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'], origins: 'all', entities: [] } }),
      ]).decision,
    ).toBe('allow')
    expect(evaluatePolicy(makeRequest({ target }), [makeGrant()]).decision).toBe('allow')
    expect(
      evaluatePolicy(makeRequest({ target: { ...target, origin: 'https://fxg.portal-alpha.com.evil.com' } }), [
        makeGrant(),
      ]).decision,
    ).toBe('confirmation')
  })

  it('scheduler 只持有计划专属 Grant 时按普通客户端求值', () => {
    const grant = makeGrant({
      clientId: 'scheduler:plan_1',
      capabilities: ['script.run'],
      scope: { sessions: ['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'], origins: 'all', entities: [] },
      source: 'plan',
      plan: { planId: 'plan_1', scriptIds: ['alpha.compass-goods-daily'], maxLookbackDays: 7 },
    })
    expect(
      evaluatePolicy(
        makeRequest({
          clientId: 'scheduler:plan_1',
          clientKind: 'scheduler',
          capability: 'script.run',
          tier: 'act',
          target: { sessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
        }),
        [grant],
      ).decision,
    ).toBe('allow')
  })
})

describe('策略引擎：origin 模式与 Grant 形状校验', () => {
  it('origin 模式规范化与匹配', () => {
    expect(normalizeOriginPattern('HTTPS://*.Portal-Alpha.com')).toBe('https://*.portal-alpha.com')
    expect(matchOriginPattern('https://*.portal-alpha.com', 'https://fxg.portal-alpha.com')).toBe(true)
    expect(matchOriginPattern('https://*.portal-alpha.com', 'https://a.b.portal-alpha.com')).toBe(true)
    expect(matchOriginPattern('https://*.portal-alpha.com', 'https://portal-alpha.com')).toBe(false)
    expect(matchOriginPattern('https://fxg.portal-alpha.com', 'https://fxg.portal-alpha.com:443')).toBe(true)
    expect(matchOriginPattern('http://localhost:3000', 'http://localhost:3000')).toBe(true)
    expect(matchOriginPattern('https://a.com', 'http://a.com')).toBe(false)
  })

  it('非法 origin 模式被拒绝', () => {
    expect(() => normalizeOriginPattern('http://example.com')).toThrow(GinkoError)
    expect(() => normalizeOriginPattern('https://a.*.com')).toThrow(GinkoError)
    expect(() => normalizeOriginPattern('ftp://a.com')).toThrow(GinkoError)
    expect(() => normalizeOriginPattern('')).toThrow(GinkoError)
  })

  it('Grant 形状校验：禁通配 sessions、空能力、plan 缺字段、非法 presence', () => {
    expect(() => validateGrantShape(makeGrant())).not.toThrow()
    expect(() => validateGrantShape(makeGrant({ scope: { sessions: ['*'], origins: 'all', entities: [] } }))).toThrow(
      GinkoError,
    )
    expect(() => validateGrantShape(makeGrant({ capabilities: [] }))).toThrow(GinkoError)
    expect(() => validateGrantShape(makeGrant({ source: 'plan' }))).toThrow(GinkoError)
    expect(() => validateGrantShape(makeGrant({ presence: 'sometimes' as unknown as 'none' }))).toThrow(GinkoError)
    expect(() =>
      validateGrantShape(makeGrant({ scope: { sessions: [], origins: ['http://a.com'], entities: [] } })),
    ).toThrow(GinkoError)
  })
})
