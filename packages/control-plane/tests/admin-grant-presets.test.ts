/**
 * 0025 四范围 × 二深度权限预设与五条隐形护栏单测（`packages/control-plane`）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GinkoError, GRANT_TEMPLATE_TTL_DAYS, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import { AuditLog } from '../src/audit-log'
import { CapabilityRegistry } from '../src/capabilities'
import { M1_CAPABILITY_SPECS } from '../src/capability-catalog'
import { ConfirmationService } from '../src/confirmations'
import { ControlGate } from '../src/control-gate'
import { ADMIN_GRANT_PRESET_CAPABILITIES, endOfLocalDay, GrantService } from '../src/grants'
import {
  PLUGIN_READ_CAPABILITY,
  evaluatePolicy,
  isPublicHostingDomain,
  normalizeOriginPattern,
  validateGrantShape,
  type Grant,
} from '../src/policy'

const DAY_MS = 86_400_000

function setup() {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const grants = new GrantService({ store, clock })
  return { store, clock, grants }
}

describe('0025 人工权限预设与护栏', () => {
  it('操作深度不含 page.evaluate、系统写、资金写、数据写与 human-only 能力', () => {
    const operate = ADMIN_GRANT_PRESET_CAPABILITIES.operate
    for (const forbidden of [
      'page.evaluate',
      'history.clear',
      'settings.update',
      'session.create',
      'session.update',
      'session.delete',
      'bookmark.add',
      'bookmark.remove',
      'data.import.file',
      'data.entity.create',
      'grant.admin.create',
      'grant.admin.revoke',
      'mcp.setHttpPort',
    ]) {
      expect(operate, `operate 预设绝不应包含 ${forbidden}`).not.toContain(forbidden)
    }
    expect(operate).toContain('tab.open')
    expect(operate).toContain('page.act')
    expect(operate.some((id) => id.startsWith('data.'))).toBe(false)
    expect(ADMIN_GRANT_PRESET_CAPABILITIES.readonly.some((id) => id.startsWith('data.'))).toBe(false)
    expect(ADMIN_GRANT_PRESET_CAPABILITIES.readonly).not.toContain('tab.open')
    expect(ADMIN_GRANT_PRESET_CAPABILITIES.readonly).not.toContain('page.act')
  })

  it('单站点 / 单身份 / 全浏览器（含排除隐私身份）作用域精确生效', () => {
    const { grants, clock } = setup()
    const siteGrant = grants.createAdminPreset({
      clientId: 'harness:site',
      scopeKind: 'site',
      depth: 'readonly',
      sessionId: 'ses_shop_a',
      origin: 'https://FXG.Portal-Alpha.com:443/orders',
      ttl: 'today',
    })
    expect(siteGrant.scope.origins).toEqual(['https://fxg.portal-alpha.com'])
    expect(siteGrant.expiresAt).toBe(endOfLocalDay(clock.now()))

    // 单站点：同站点读放行，跨站点拒绝，写动作弹确认卡
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:site',
          clientKind: 'harness',
          capability: 'page.snapshot',
          tier: 'read',
          requiresTarget: true,
          target: { sessionId: 'ses_shop_a', origin: 'https://fxg.portal-alpha.com' },
          now: clock.now(),
        },
        grants.listForClient('harness:site'),
      ).decision,
    ).toBe('allow')
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:site',
          clientKind: 'harness',
          capability: 'page.snapshot',
          tier: 'read',
          requiresTarget: true,
          target: { sessionId: 'ses_shop_a', origin: 'https://mail.google.com' },
          now: clock.now(),
        },
        grants.listForClient('harness:site'),
      ).decision,
    ).toBe('deny')

    // 单身份：任意站点与该身份关联实体只读放行，其他身份拒绝
    const sessionGrant = grants.createAdminPreset({
      clientId: 'harness:ses',
      scopeKind: 'session',
      depth: 'operate',
      sessionId: 'ses_shop_a',
      ttl: '30d',
    })
    expect(sessionGrant.expiresAt).toBe(clock.now() + GRANT_TEMPLATE_TTL_DAYS * DAY_MS)
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:ses',
          clientKind: 'harness',
          capability: 'page.act',
          tier: 'act',
          requiresTarget: true,
          target: { sessionId: 'ses_shop_a', origin: 'https://anything.example.com' },
          now: clock.now(),
        },
        grants.listForClient('harness:ses'),
      ).decision,
    ).toBe('allow')
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:ses',
          clientKind: 'harness',
          capability: 'page.snapshot',
          tier: 'read',
          requiresTarget: true,
          target: { sessionId: 'ses_shop_a', entityRef: 'workspace.shop:shp_1' },
          now: clock.now(),
        },
        grants.listForClient('harness:ses'),
      ).decision,
    ).toBe('allow')
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:ses',
          clientKind: 'harness',
          capability: 'page.snapshot',
          tier: 'read',
          requiresTarget: true,
          target: { sessionId: 'ses_bank', origin: 'https://bank.example.com' },
          now: clock.now(),
        },
        grants.listForClient('harness:ses'),
      ).decision,
    ).toBe('deny')

    // 全浏览器：覆盖任意未排除身份，严格排除隐私身份
    const allGrant = grants.createAdminPreset({
      clientId: 'harness:all',
      scopeKind: 'all_sessions',
      depth: 'operate',
      excludeSessions: ['ses_bank'],
      ttl: 'forever',
    })
    expect(allGrant.expiresAt).toBeNull()
    expect(allGrant.scope.allSessions).toBe(true)
    expect(allGrant.scope.excludeSessions).toEqual(['ses_bank'])

    const allList = grants.listForClient('harness:all')
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:all',
          clientKind: 'harness',
          capability: 'page.act',
          tier: 'act',
          requiresTarget: true,
          target: { sessionId: 'ses_new_shop', origin: 'https://shop.example.com' },
          now: clock.now(),
        },
        allList,
      ).decision,
    ).toBe('allow')
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:all',
          clientKind: 'harness',
          capability: 'page.snapshot',
          tier: 'read',
          requiresTarget: true,
          target: { sessionId: 'ses_bank', origin: 'https://bank.example.com' },
          now: clock.now(),
        },
        allList,
      ).decision,
    ).toBe('deny')
    // 全浏览器操作也不自动放行全局书签写操作或 page.evaluate
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:all',
          clientKind: 'harness',
          capability: 'page.evaluate',
          tier: 'act',
          requiresTarget: true,
          target: { sessionId: 'ses_new_shop', origin: 'https://shop.example.com' },
          now: clock.now(),
        },
        allList,
      ).decision,
    ).toBe('confirmation')
  })

  it('防提权：非 manual 来源（如 card/template）禁止创建 allSessions Grant', () => {
    const forged: Grant = {
      id: 'grant_forged',
      clientId: 'harness:x',
      scope: { sessions: [], allSessions: true, origins: 'all', entities: [] },
      capabilities: ['page.snapshot'],
      constraints: {},
      presence: 'none',
      expiresAt: null,
      source: 'card',
      createdAt: 1,
    }
    expect(() => validateGrantShape(forged)).toThrow(/source=manual/)
  })

  it('listActive 自动过滤已撤销与已过期 Grant', () => {
    const { grants, clock } = setup()
    const g1 = grants.createAdminPreset({
      clientId: 'harness:one',
      scopeKind: 'session',
      depth: 'readonly',
      sessionId: 'ses_1',
      ttl: 'today',
    })
    const g2 = grants.createAdminPreset({
      clientId: 'harness:two',
      scopeKind: 'session',
      depth: 'operate',
      sessionId: 'ses_2',
      ttl: 'forever',
    })
    expect(grants.listActive()).toHaveLength(2)
    grants.revoke(g1.id)
    expect(grants.listActive().map((g) => g.id)).toEqual([g2.id])
    expect(grants.listActive('harness:one')).toHaveLength(0)
    // 推进时钟后永久授权仍在
    clock.advance(40 * DAY_MS)
    expect(grants.listActive('harness:two')).toHaveLength(1)
  })

  it('单站点默认禁止通配符；仅显式 allowSubdomains 且非公共托管域允许子域通配', () => {
    const { grants, clock } = setup()
    // 未勾选 allowSubdomains 直接传通配符 → INVALID_INPUT
    expect(() =>
      grants.createAdminPreset({
        clientId: 'harness:site',
        scopeKind: 'site',
        depth: 'readonly',
        sessionId: 'ses_1',
        origin: 'https://*.example.com',
        ttl: '30d',
      }),
    ).toThrow(GinkoError)

    // 显式开启 allowSubdomains：私有根域规范化为 *.example.com
    const wildcardGrant = grants.createAdminPreset({
      clientId: 'harness:site',
      scopeKind: 'site',
      depth: 'readonly',
      sessionId: 'ses_1',
      origin: 'https://portal-alpha.com/path',
      allowSubdomains: true,
      ttl: '30d',
    })
    expect(wildcardGrant.scope.origins).toEqual(['https://*.portal-alpha.com'])
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:site',
          clientKind: 'harness',
          capability: 'page.snapshot',
          tier: 'read',
          requiresTarget: true,
          target: { sessionId: 'ses_1', origin: 'https://fxg.portal-alpha.com' },
          now: clock.now(),
        },
        grants.listForClient('harness:site'),
      ).decision,
    ).toBe('allow')

    // 公共托管域 / 二级公共后缀 / localhost / IP / 单段 TLD 一律禁止通配
    expect(isPublicHostingDomain('github.io')).toBe(true)
    expect(isPublicHostingDomain('vercel.app')).toBe(true)
    expect(isPublicHostingDomain('com.cn')).toBe(true)
    expect(isPublicHostingDomain('portal-alpha.com')).toBe(false)
    for (const blocked of [
      'https://github.io',
      'https://vercel.app',
      'https://com.cn',
      'http://localhost:3000',
      'https://127.0.0.1',
    ]) {
      expect(() =>
        grants.createAdminPreset({
          clientId: 'harness:site',
          scopeKind: 'site',
          depth: 'readonly',
          sessionId: 'ses_1',
          origin: blocked,
          allowSubdomains: true,
          ttl: '30d',
        }),
      ).toThrow(GinkoError)
    }
    expect(() => normalizeOriginPattern('https://*.com')).toThrow(GinkoError)
  })

  it('未知 ttl 拒绝而非静默落成永久；显式 scope.entities 不被 manual + origins:all 绕过', () => {
    const { grants, clock } = setup()
    expect(() =>
      grants.createAdminPreset({
        clientId: 'harness:x',
        scopeKind: 'session',
        depth: 'readonly',
        sessionId: 'ses_1',
        ttl: 'invalid' as never,
      }),
    ).toThrow(GinkoError)

    // 显式指定实体白名单时，只放行白名单内实体，不放行同身份其他实体
    const scoped = grants.createAdminPreset({
      clientId: 'harness:ent',
      scopeKind: 'session',
      depth: 'readonly',
      sessionId: 'ses_1',
      entities: ['workspace.shop:shp_1'],
      ttl: '30d',
    })
    expect(scoped.scope.allSessionEntities).toBeUndefined()
    const scopedWithPluginQuery: Grant = {
      ...scoped,
      capabilities: [...scoped.capabilities, 'alpha-workspace.query'],
    }
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:ent',
          clientKind: 'harness',
          capability: 'alpha-workspace.query',
          tier: 'read',
          requiresTarget: true,
          target: { sessionId: 'ses_1', entityRef: 'workspace.shop:shp_1' },
          now: clock.now(),
        },
        [scopedWithPluginQuery],
      ).decision,
    ).toBe('allow')
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:ent',
          clientKind: 'harness',
          capability: 'alpha-workspace.query',
          tier: 'read',
          requiresTarget: true,
          target: { sessionId: 'ses_1', entityRef: 'workspace.shop:shp_2' },
          now: clock.now(),
        },
        [scopedWithPluginQuery],
      ).decision,
    ).toBe('deny')

    // 非 manual 来源禁止 allSessionEntities；allSessionEntities 与显式 entities 互斥
    expect(() =>
      validateGrantShape({
        id: 'grant_bad_ent',
        clientId: 'harness:x',
        scope: { sessions: ['ses_1'], origins: 'all', entities: [], allSessionEntities: true },
        capabilities: ['alpha-workspace.query'],
        constraints: {},
        presence: 'none',
        expiresAt: null,
        source: 'card',
        createdAt: 1,
      }),
    ).toThrow(/allSessionEntities/)
    expect(() =>
      validateGrantShape({
        id: 'grant_conflict_ent',
        clientId: 'harness:x',
        scope: { sessions: ['ses_1'], origins: 'all', entities: ['workspace.shop:shp_1'], allSessionEntities: true },
        capabilities: ['alpha-workspace.query'],
        constraints: {},
        presence: 'none',
        expiresAt: null,
        source: 'manual',
        createdAt: 1,
      }),
    ).toThrow(/不能同时使用/)
  })

  it('ControlGate 拒绝 grant.request 注入 allSessions 或 sessions=["*"]（一律 INVALID_INPUT）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-0025-gate-'))
    try {
      const store = new MemoryBrowserStore()
      const clock = new ManualClock(1_700_000_000_000)
      const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
      registry.bind('grant.request', (() => ({ confirmationId: 'conf_stub' })) as never)
      const grants = new GrantService({ store, clock })
      const audit = new AuditLog({ dir, clock })
      const confirmations = new ConfirmationService({ store, clock, grants })
      const gate = new ControlGate({
        registry,
        grants,
        confirmations,
        audit,
        clock,
        lookups: {
          lookupSession: (id) => id === 'ses_1',
          lookupTab: () => null,
          lookupBookmark: () => null,
          lookupDownload: () => null,
          resolveWindowActiveTarget: () => null,
        },
      })

      const withAllSessions = await gate.execute({
        caller: { kind: 'client', clientId: 'harness:evil', displayName: 'Evil' },
        capabilityId: 'grant.request',
        rawInput: {
          capabilities: ['page.snapshot'],
          scope: { sessions: ['ses_1'], allSessions: true, origins: ['https://example.com'] },
          reason: 'escalate',
        },
      })
      expect(withAllSessions.ok).toBe(false)
      if (!withAllSessions.ok) expect(withAllSessions.error.code).toBe('INVALID_INPUT')

      const withWildcardSession = await gate.execute({
        caller: { kind: 'client', clientId: 'harness:evil', displayName: 'Evil' },
        capabilityId: 'grant.request',
        rawInput: {
          capabilities: ['page.snapshot'],
          scope: { sessions: ['*'], origins: ['https://example.com'] },
          reason: 'wildcard',
        },
      })
      expect(withWildcardSession.ok).toBe(false)
      if (!withWildcardSession.ok) expect(withWildcardSession.error.code).toBe('INVALID_INPUT')

      // grant.request 同样禁止直接申请 plugin:*:read
      const withPluginRead = await gate.execute({
        caller: { kind: 'client', clientId: 'harness:evil', displayName: 'Evil' },
        capabilityId: 'grant.request',
        rawInput: {
          capabilities: [PLUGIN_READ_CAPABILITY],
          scope: { sessions: ['ses_1'], origins: ['https://example.com'] },
          reason: 'escalate plugin read',
        },
      })
      expect(withPluginRead.ok).toBe(false)
      if (!withPluginRead.ok) expect(withPluginRead.error.code).toBe('INVALID_INPUT')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('单身份 / 全浏览器只读与操作预设放行动态 <pkg>.* 只读工具，拒绝 data.write / 单站点 / 隐私排除会话与非 manual 提权', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-0025-plugin-read-'))
    try {
      const store = new MemoryBrowserStore()
      const clock = new ManualClock(1_700_000_000_000)
      const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
      registry.bind('platform.identityProbe', (() => ({ ok: true })) as never)
      registry.bind('platform.downloadFile', (() => ({ ok: true })) as never)
      registry.register({
        id: 'alpha.query',
        tier: 'read',
        targetKind: 'entity',
        description: '查询示例甲经营指标',
        inputSchema: {
          type: 'object',
          properties: { entityRef: { type: 'string' } },
          required: ['entityRef'],
          additionalProperties: false,
        },
        handler: () => ({ rows: [{ gmv: 100 }] }),
      })
      registry.register({
        id: 'alpha.health',
        tier: 'read',
        targetKind: 'session',
        description: '查询示例甲健康状态',
        inputSchema: {
          type: 'object',
          properties: { sessionId: { type: 'string' } },
          required: ['sessionId'],
          additionalProperties: false,
        },
        handler: () => ({ healthy: true }),
      })
      registry.register({
        id: 'alpha.import.file',
        tier: 'data.write',
        targetKind: 'entity',
        description: '导入示例甲数据文件',
        inputSchema: {
          type: 'object',
          properties: { entityRef: { type: 'string' }, path: { type: 'string' } },
          required: ['entityRef', 'path'],
          additionalProperties: false,
        },
        handler: () => ({ imported: true }),
      })

      const grants = new GrantService({ store, clock })
      const audit = new AuditLog({ dir, clock })
      const confirmations = new ConfirmationService({ store, clock, grants })
      const entities: Record<string, { sessionId: string; sessionIds: string[]; packageId: string }> = {
        'workspace.shop:shp_a': { sessionId: 'ses_shop_a', sessionIds: ['ses_shop_a'], packageId: 'alpha' },
        'workspace.shop:shp_bank': { sessionId: 'ses_bank', sessionIds: ['ses_bank'], packageId: 'alpha' },
        'workspace.shop:shp_mixed': {
          sessionId: 'ses_shop_a',
          sessionIds: ['ses_shop_a', 'ses_bank'],
          packageId: 'alpha',
        },
      }
      const gate = new ControlGate({
        registry,
        grants,
        confirmations,
        audit,
        clock,
        lookups: {
          lookupSession: (id) => id === 'ses_shop_a' || id === 'ses_bank',
          lookupTab: (tabId) =>
            tabId === 'tab_a'
              ? { tabId: 'tab_a', sessionId: 'ses_shop_a', origin: 'https://fxg.portal-alpha.com', owner: 'human' }
              : null,
          lookupBookmark: () => null,
          lookupDownload: () => null,
          lookupEntity: (ref) => entities[ref] ?? null,
          resolveWindowActiveTarget: () => null,
        },
      })

      // 1. 单身份只读 & 单身份操作：均放行动态 alpha.query / alpha.health，拒绝 alpha.import.file 与其他身份实体
      for (const depth of ['readonly', 'operate'] as const) {
        const clientId = `harness:ses:${depth}`
        grants.createAdminPreset({
          clientId,
          scopeKind: 'session',
          depth,
          sessionId: 'ses_shop_a',
          ttl: '30d',
        })
        const queryOk = await gate.execute({
          caller: { kind: 'client', clientId, displayName: clientId },
          capabilityId: 'alpha.query',
          rawInput: { entityRef: 'workspace.shop:shp_a' },
        })
        expect(queryOk).toEqual({ ok: true, data: { rows: [{ gmv: 100 }] } })

        const healthOk = await gate.execute({
          caller: { kind: 'client', clientId, displayName: clientId },
          capabilityId: 'alpha.health',
          rawInput: { sessionId: 'ses_shop_a' },
        })
        expect(healthOk).toEqual({ ok: true, data: { healthy: true } })

        const otherEntityDenied = await gate.execute({
          caller: { kind: 'client', clientId, displayName: clientId },
          capabilityId: 'alpha.query',
          rawInput: { entityRef: 'workspace.shop:shp_bank' },
        })
        expect(otherEntityDenied.ok).toBe(false)
        if (!otherEntityDenied.ok) expect(otherEntityDenied.error.code).toBe('GRANT_DENIED')

        const writeNeedsConfirm = await gate.execute({
          caller: { kind: 'client', clientId, displayName: clientId },
          capabilityId: 'alpha.import.file',
          rawInput: { entityRef: 'workspace.shop:shp_a', path: '/tmp/a.csv' },
        })
        expect(writeNeedsConfirm.ok).toBe(false)
        if (!writeNeedsConfirm.ok) expect(writeNeedsConfirm.error.code).toBe('CONFIRMATION_REQUIRED')

        // 绝不借 plugin:*:read 放行静态内置非预设只读能力（如伴生专用 platform.identityProbe / platform.downloadFile）
        const staticReadDenied = await gate.execute({
          caller: { kind: 'client', clientId, displayName: clientId },
          capabilityId: 'platform.identityProbe',
          rawInput: { sessionId: 'ses_shop_a', packageId: 'alpha', platformId: 'compass' },
        })
        expect(staticReadDenied.ok).toBe(false)
        if (!staticReadDenied.ok) expect(staticReadDenied.error.code).toBe('GRANT_DENIED')

        const staticDownloadDenied = await gate.execute({
          caller: { kind: 'client', clientId, displayName: clientId },
          capabilityId: 'platform.downloadFile',
          rawInput: { sessionId: 'ses_shop_a', packageId: 'alpha', url: 'https://fxg.portal-alpha.com/a.csv' },
        })
        expect(staticDownloadDenied.ok).toBe(false)
        if (!staticDownloadDenied.ok) expect(staticDownloadDenied.error.code).toBe('CONFIRMATION_REQUIRED')
      }

      // 2. 全浏览器只读 & 全浏览器操作（排除 ses_bank）：放行非排除实体，严格拒绝隐私排除会话与跨隐私会话实体，拒绝 data.write
      for (const depth of ['readonly', 'operate'] as const) {
        const clientId = `harness:all:${depth}`
        grants.createAdminPreset({
          clientId,
          scopeKind: 'all_sessions',
          depth,
          excludeSessions: ['ses_bank'],
          ttl: '30d',
        })
        const queryOk = await gate.execute({
          caller: { kind: 'client', clientId, displayName: clientId },
          capabilityId: 'alpha.query',
          rawInput: { entityRef: 'workspace.shop:shp_a' },
        })
        expect(queryOk.ok).toBe(true)

        const excludedDenied = await gate.execute({
          caller: { kind: 'client', clientId, displayName: clientId },
          capabilityId: 'alpha.query',
          rawInput: { entityRef: 'workspace.shop:shp_bank' },
        })
        expect(excludedDenied.ok).toBe(false)
        if (!excludedDenied.ok) expect(excludedDenied.error.code).toBe('GRANT_DENIED')

        const mixedDenied = await gate.execute({
          caller: { kind: 'client', clientId, displayName: clientId },
          capabilityId: 'alpha.query',
          rawInput: { entityRef: 'workspace.shop:shp_mixed' },
        })
        expect(mixedDenied.ok).toBe(false)
        if (!mixedDenied.ok) expect(mixedDenied.error.code).toBe('GRANT_DENIED')

        const writeNeedsConfirm = await gate.execute({
          caller: { kind: 'client', clientId, displayName: clientId },
          capabilityId: 'alpha.import.file',
          rawInput: { entityRef: 'workspace.shop:shp_a', path: '/tmp/a.csv' },
        })
        expect(writeNeedsConfirm.ok).toBe(false)
        if (!writeNeedsConfirm.ok) expect(writeNeedsConfirm.error.code).toBe('CONFIRMATION_REQUIRED')
      }

      // 3. 单站点预设不自动赋予实体/插件动态工具
      const siteGrant = grants.createAdminPreset({
        clientId: 'harness:site_only',
        scopeKind: 'site',
        depth: 'operate',
        sessionId: 'ses_shop_a',
        origin: 'https://fxg.portal-alpha.com',
        ttl: '30d',
      })
      expect(siteGrant.capabilities).not.toContain(PLUGIN_READ_CAPABILITY)
      const siteEntityDenied = await gate.execute({
        caller: { kind: 'client', clientId: 'harness:site_only', displayName: 'SiteOnly' },
        capabilityId: 'alpha.query',
        rawInput: { entityRef: 'workspace.shop:shp_a' },
      })
      expect(siteEntityDenied.ok).toBe(false)
      if (!siteEntityDenied.ok) expect(siteEntityDenied.error.code).toBe('GRANT_DENIED')

      const siteSessionPluginDenied = await gate.execute({
        caller: { kind: 'client', clientId: 'harness:site_only', displayName: 'SiteOnly' },
        capabilityId: 'alpha.health',
        rawInput: { sessionId: 'ses_shop_a' },
      })
      expect(siteSessionPluginDenied.ok).toBe(false)
      if (!siteSessionPluginDenied.ok) expect(siteSessionPluginDenied.error.code).toBe('GRANT_DENIED')

      // 4. 非 manual 来源禁止携带 plugin:*:read
      for (const source of ['card', 'template', 'wizard'] as const) {
        expect(() =>
          validateGrantShape({
            id: `grant_forged_${source}`,
            clientId: 'harness:evil',
            scope: { sessions: ['ses_shop_a'], origins: 'all', entities: [] },
            capabilities: [PLUGIN_READ_CAPABILITY],
            constraints: {},
            presence: 'none',
            expiresAt: null,
            source,
            createdAt: 1,
          }),
        ).toThrow(/source=manual/)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
