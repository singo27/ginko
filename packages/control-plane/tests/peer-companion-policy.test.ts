/**
 * 0033 P0 跨包伴生 Peer Grant 与 ControlGate / Policy 极窄特例单测：
 * - `GrantService.createCompanionPeerGrant` (`source: 'peer'`) 仅授予显式交集动态工具与命中作用域；
 * - 外部请求 / 卡片 / 预设仍严禁创建任何写档位长期 Grant；
 * - `policy.ts` 仅对 `clientRole === 'companion' && grant.source === 'peer' && tier === 'data.write'`
 *   命中显式工具与作用域时免确认卡，绝不放宽 `platform.write` / `system` / 外部客户端 / 非 peer Grant；
 * - `ControlGate` 端到端执行保持两阶段审计（intent + result）完好，停包吊销后立即 fail-closed；
 * - `pkg_feed_*` 全量 `human-only`，伴生与外部客户端均物理不可调用。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GinkoError, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  evaluatePolicy,
  GrantService,
  M1_CAPABILITY_SPECS,
  validateGrantShape,
  type Grant,
} from '../src'

const NOW = 1_700_000_000_000
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeAuditDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-peer-policy-'))
  tempDirs.push(dir)
  return join(dir, 'audit')
}

function setupGate() {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(NOW)
  const audit = new AuditLog({ dir: makeAuditDir(), clock })
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
  const grants = new GrantService({
    store,
    clock,
    lookupCapabilityTier: (id) => registry.tierOf(id),
  })
  const confirmations = new ConfirmationService({ store, clock, grants })

  const executed: Array<{ capability: string; args: Record<string, unknown> }> = []
  registry.register({
    id: 'example_data_import_file',
    tier: 'data.write',
    description: '动态数据写入工具（测试用）',
    targetKind: 'entity',
    inputSchema: {
      type: 'object',
      properties: {
        entityRef: { type: 'string' },
        artifactPath: { type: 'string' },
      },
      required: ['entityRef', 'artifactPath'],
      additionalProperties: false,
    },
    auditFields: ['entityRef'],
    handler: (args: Record<string, unknown>) => {
      executed.push({ capability: 'example_data_import_file', args })
      return { ok: true, imported: 1 }
    },
  })
  registry.register({
    id: 'example_data_entity_list',
    tier: 'read',
    description: '动态数据只读查询（测试用）',
    targetKind: 'none',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    handler: () => ({ entities: ['workspace.item:ent_1'] }),
  })
  registry.register({
    id: 'example_platform_publish',
    tier: 'platform.write',
    description: '动态平台写动作（测试用）',
    targetKind: 'entity',
    inputSchema: {
      type: 'object',
      properties: { entityRef: { type: 'string' } },
      required: ['entityRef'],
      additionalProperties: false,
    },
    handler: () => ({ published: true }),
  })
  registry.register({
    id: 'example_system_reset',
    tier: 'system',
    description: '动态系统写动作（测试用）',
    targetKind: 'entity',
    inputSchema: {
      type: 'object',
      properties: { entityRef: { type: 'string' } },
      required: ['entityRef'],
      additionalProperties: false,
    },
    handler: () => ({ reset: true }),
  })

  registry.bind('pkg_feed_list', () => ({ feeds: [] }))
  registry.bind('pkg_feed_add', () => ({
    feed: {
      id: 'feed-1',
      name: 'Test',
      url: 'https://example.org/store/v1',
      enabled: true,
      trustMode: 'official',
    },
  }))
  registry.bind('pkg_feed_update', () => ({
    feed: {
      id: 'feed-1',
      name: 'Test',
      url: 'https://example.org/store/v1',
      enabled: true,
      trustMode: 'official',
    },
  }))
  registry.bind('pkg_feed_remove', () => ({ ok: true }))
  registry.bind('pkg_feed_reset_official', () => ({
    feed: {
      id: 'official-public',
      name: 'Official',
      url: 'https://ginko.tapi.fun/store/v1',
      enabled: true,
      trustMode: 'official',
      builtin: true,
    },
  }))

  const gate = new ControlGate({
    registry,
    grants,
    confirmations,
    audit,
    clock,
    lookups: {
      resolveWindowActiveTarget: () => ({ sessionId: 'ses_1' }),
      lookupTab: () => null,
      lookupBookmark: () => null,
      lookupDownload: () => null,
      lookupSession: (sid) => sid === 'ses_1' || sid === 'ses_2',
      lookupEntity: (ref) => {
        if (ref === 'workspace.item:ent_1') return { sessionId: 'ses_1', sessionIds: ['ses_1'] }
        if (ref === 'workspace.item:ent_2') return { sessionId: 'ses_2', sessionIds: ['ses_2'] }
        return null
      },
    },
  })

  return { store, clock, audit, registry, grants, confirmations, gate, executed }
}

describe('GrantService.createCompanionPeerGrant（0033 §3.2）', () => {
  it('创建 source=peer 的显式工具与作用域 Grant，并往返序列化保留 source=peer', () => {
    const { grants } = setupGate()
    const grant = grants.createCompanionPeerGrant({
      clientId: 'harness:peer_comp',
      tools: ['example_data_entity_list', 'example_data_import_file', 'example_data_entity_list'],
      sessions: ['ses_1', 'ses_1'],
      entities: ['workspace.item:ent_1'],
    })
    expect(grant.source).toBe('peer')
    expect(grant.expiresAt).toBeNull()
    expect(grant.capabilities).toEqual(['example_data_entity_list', 'example_data_import_file'])
    expect(grant.scope).toEqual({
      sessions: ['ses_1'],
      origins: [],
      entities: ['workspace.item:ent_1'],
    })
    expect(grants.listForClient('harness:peer_comp')[0]?.source).toBe('peer')
  })

  it('拒绝内置静态能力、通配符、platform.write / system / human-only 与非法作用域', () => {
    const { grants } = setupGate()
    const badToolCases: string[][] = [
      [],
      [''],
      ['*'],
      ['plugin:*:read'],
      ['endpoint:alpha.write'],
      ['page_evaluate'],
      ['settings_update'],
      ['tab_open'],
      ['pkg_feed_add'],
      ['example_platform_publish'],
      ['example_system_reset'],
      ['platform.write.budget'],
    ]
    for (const tools of badToolCases) {
      expect(
        () =>
          grants.createCompanionPeerGrant({
            clientId: 'harness:peer_comp',
            tools,
            sessions: ['ses_1'],
            entities: ['workspace.item:ent_1'],
          }),
        `tools=${JSON.stringify(tools)}`,
      ).toThrow(GinkoError)
    }

    expect(() =>
      grants.createCompanionPeerGrant({
        clientId: 'harness:peer_comp',
        tools: ['example_data_import_file'],
        sessions: ['*'],
        entities: ['workspace.item:ent_1'],
      }),
    ).toThrow(GinkoError)

    expect(() =>
      grants.createCompanionPeerGrant({
        clientId: 'harness:peer_comp',
        tools: ['example_data_import_file'],
        sessions: ['ses_1'],
        entities: ['*'],
      }),
    ).toThrow(GinkoError)
  })

  it('validateGrantShape 拒绝 source=peer 的越界字段（origins=all / global / allSessions / wildcard）', () => {
    const basePeerGrant: Grant = {
      id: 'grant_peer_1',
      clientId: 'harness:peer_comp',
      scope: { sessions: ['ses_1'], origins: [], entities: ['workspace.item:ent_1'] },
      capabilities: ['example_data_import_file'],
      constraints: {},
      presence: 'none',
      expiresAt: null,
      source: 'peer',
      createdAt: NOW,
    }
    expect(() => validateGrantShape(basePeerGrant)).not.toThrow()
    expect(() => validateGrantShape({ ...basePeerGrant, scope: { ...basePeerGrant.scope, origins: 'all' } })).toThrow(
      GinkoError,
    )
    expect(() => validateGrantShape({ ...basePeerGrant, scope: { ...basePeerGrant.scope, global: true } })).toThrow(
      GinkoError,
    )
    expect(() =>
      validateGrantShape({ ...basePeerGrant, scope: { ...basePeerGrant.scope, allSessions: true } }),
    ).toThrow(GinkoError)
    expect(() =>
      validateGrantShape({
        ...basePeerGrant,
        scope: { ...basePeerGrant.scope, allSessionEntities: true, entities: [] },
      }),
    ).toThrow(GinkoError)
    expect(() => validateGrantShape({ ...basePeerGrant, capabilities: ['plugin:*:read'] })).toThrow(GinkoError)
    expect(() => validateGrantShape({ ...basePeerGrant, capabilities: ['page_evaluate'] })).toThrow(GinkoError)
  })

  it('外部请求 / 卡片 / 预设仍严禁创建 data.write 与 platform.write 长期 Grant', () => {
    const { grants } = setupGate()
    expect(() =>
      grants.createFromCard({
        clientId: 'harness:ext',
        capability: 'example_data_import_file',
        tier: 'data.write',
        sessionId: 'ses_1',
        entityRef: 'workspace.item:ent_1',
        mode: 'forever',
      }),
    ).toThrow(GinkoError)
    expect(() =>
      grants.createFromRequest({
        clientId: 'harness:ext',
        capabilities: ['example_data_import_file'],
        sessions: ['ses_1'],
        origins: [],
        entities: ['workspace.item:ent_1'],
        expiresAt: null,
      }),
    ).toThrow(GinkoError)
  })
})

describe('policy.ts 极窄特例：companion + peer + data.write', () => {
  const peerGrant: Grant = {
    id: 'grant_peer_1',
    clientId: 'harness:peer_comp',
    scope: { sessions: ['ses_1'], origins: [], entities: ['workspace.item:ent_1'] },
    capabilities: ['example_data_import_file', 'example_platform_publish', 'example_system_reset'],
    constraints: {},
    presence: 'none',
    expiresAt: null,
    source: 'peer',
    createdAt: NOW - 100,
  }

  it('仅当 clientRole=companion && source=peer && tier=data.write 且工具/作用域全命中时放行', () => {
    const allowed = evaluatePolicy(
      {
        clientId: 'harness:peer_comp',
        clientKind: 'harness',
        clientRole: 'companion',
        capability: 'example_data_import_file',
        tier: 'data.write',
        requiresTarget: true,
        isDynamicCapability: true,
        target: { sessionId: 'ses_1', entityRef: 'workspace.item:ent_1' },
        now: NOW,
      },
      [peerGrant],
    )
    expect(allowed).toEqual({ decision: 'allow', reason: 'grant_match', grantId: 'grant_peer_1' })
  })

  it('严禁放宽外部客户端、非 peer Grant、platform.write、system 与越界工具/作用域', () => {
    // 1. 外部客户端（external 或省略 clientRole）即使持有 peer grant 也绝不免卡
    for (const role of ['external', undefined] as const) {
      expect(
        evaluatePolicy(
          {
            clientId: 'harness:peer_comp',
            clientKind: 'harness',
            ...(role === undefined ? {} : { clientRole: role }),
            capability: 'example_data_import_file',
            tier: 'data.write',
            requiresTarget: true,
            target: { sessionId: 'ses_1', entityRef: 'workspace.item:ent_1' },
            now: NOW,
          },
          [peerGrant],
        ).decision,
      ).toBe('confirmation')
    }

    // 2. platform.write 与 system 即使 companion + peer 也绝不放宽
    for (const tier of ['platform.write', 'system'] as const) {
      const cap = tier === 'platform.write' ? 'example_platform_publish' : 'example_system_reset'
      expect(
        evaluatePolicy(
          {
            clientId: 'harness:peer_comp',
            clientKind: 'harness',
            clientRole: 'companion',
            capability: cap,
            tier,
            requiresTarget: true,
            target: { sessionId: 'ses_1', entityRef: 'workspace.item:ent_1' },
            now: NOW,
          },
          [peerGrant],
        ).decision,
      ).toBe('confirmation')
    }

    // 3. 非 peer source（template / card / manual / wizard）绝不免卡 data.write
    for (const source of ['template', 'card', 'manual', 'wizard'] as const) {
      expect(
        evaluatePolicy(
          {
            clientId: 'harness:peer_comp',
            clientKind: 'harness',
            clientRole: 'companion',
            capability: 'example_data_import_file',
            tier: 'data.write',
            requiresTarget: true,
            target: { sessionId: 'ses_1', entityRef: 'workspace.item:ent_1' },
            now: NOW,
          },
          [{ ...peerGrant, source }],
        ).decision,
      ).toBe('confirmation')
    }

    // 4. 工具不在白名单 / 会话或实体越界
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:peer_comp',
          clientKind: 'harness',
          clientRole: 'companion',
          capability: 'example_data_other_write',
          tier: 'data.write',
          requiresTarget: true,
          target: { sessionId: 'ses_1', entityRef: 'workspace.item:ent_1' },
          now: NOW,
        },
        [peerGrant],
      ).decision,
    ).toBe('confirmation')

    expect(
      evaluatePolicy(
        {
          clientId: 'harness:peer_comp',
          clientKind: 'harness',
          clientRole: 'companion',
          capability: 'example_data_import_file',
          tier: 'data.write',
          requiresTarget: true,
          target: { sessionId: 'ses_2', entityRef: 'workspace.item:ent_2' },
          now: NOW,
        },
        [peerGrant],
      ).decision,
    ).toBe('confirmation')

    // 5. 纵深防御：即使持久化行被篡改塞入内置静态能力，evaluatePolicy 对 source=peer 仍拒绝放行
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:peer_comp',
          clientKind: 'harness',
          clientRole: 'companion',
          capability: 'page_evaluate',
          tier: 'act',
          requiresTarget: true,
          target: { sessionId: 'ses_1' },
          now: NOW,
        },
        [{ ...peerGrant, capabilities: ['page_evaluate'] }],
      ).decision,
    ).toBe('confirmation')
  })
})

describe('ControlGate 端到端集成：peer data.write 两阶段审计与 human-only 隔离', () => {
  it('companion 凭 peer Grant 执行 data.write 免卡但落完整两阶段审计，吊销后立即 fail-closed', async () => {
    const { gate, grants, audit, executed } = setupGate()
    const peerGrant = grants.createCompanionPeerGrant({
      clientId: 'harness:peer_comp',
      tools: ['example_data_import_file', 'example_data_entity_list'],
      sessions: ['ses_1'],
      entities: ['workspace.item:ent_1'],
    })

    const res = await gate.execute({
      caller: { kind: 'client', clientId: 'harness:peer_comp', displayName: 'Peer Companion', clientRole: 'companion' },
      capabilityId: 'example_data_import_file',
      rawInput: { entityRef: 'workspace.item:ent_1', artifactPath: '/runs/rpa-peer/report.csv' },
    })
    expect(res.ok).toBe(true)
    expect(executed).toHaveLength(1)

    // 校验两阶段审计（intent + result）完整落盘
    const lines = audit.readRecent(10)
    const intent = lines.find((line) => line.phase === 'intent' && line.capability === 'example_data_import_file')
    const result = lines.find((line) => line.phase === 'result' && line.capability === 'example_data_import_file')
    expect(intent).toBeDefined()
    expect(intent?.tier).toBe('data.write')
    expect(intent?.authBasis).toBe(`grant:${peerGrant.id}`)
    expect(result).toBeDefined()
    expect(result?.originAuditId).toBe(intent?.auditId)
    expect(result?.resultState).toBe('succeeded')

    // 外部客户端调同一能力仍强制出确认卡
    const extRes = await gate.execute({
      caller: { kind: 'client', clientId: 'harness:peer_comp', displayName: 'External', clientRole: 'external' },
      capabilityId: 'example_data_import_file',
      rawInput: { entityRef: 'workspace.item:ent_1', artifactPath: '/runs/rpa-peer/report.csv' },
    })
    expect(extRes.ok).toBe(false)
    if (!extRes.ok) expect(extRes.error.code).toBe('CONFIRMATION_REQUIRED')

    // 越界实体即使 companion 仍强制出确认卡
    const oobRes = await gate.execute({
      caller: { kind: 'client', clientId: 'harness:peer_comp', displayName: 'Peer Companion', clientRole: 'companion' },
      capabilityId: 'example_data_import_file',
      rawInput: { entityRef: 'workspace.item:ent_2', artifactPath: '/runs/rpa-peer/report.csv' },
    })
    expect(oobRes.ok).toBe(false)
    if (!oobRes.ok) expect(oobRes.error.code).toBe('CONFIRMATION_REQUIRED')

    // 吊销 peer Grant（模拟任一方停包）后立即 fail-closed
    grants.revoke(peerGrant.id)
    const afterRevoke = await gate.execute({
      caller: { kind: 'client', clientId: 'harness:peer_comp', displayName: 'Peer Companion', clientRole: 'companion' },
      capabilityId: 'example_data_import_file',
      rawInput: { entityRef: 'workspace.item:ent_1', artifactPath: '/runs/rpa-peer/report.csv' },
    })
    expect(afterRevoke.ok).toBe(false)
    if (!afterRevoke.ok) expect(afterRevoke.error.code).toBe('CONFIRMATION_REQUIRED')
  })

  it('pkg_feed_* 全量 human-only：外部客户端与伴生进程均返回 GRANT_DENIED，人类壳层放行', async () => {
    const { gate } = setupGate()
    for (const role of ['external', 'companion'] as const) {
      const denied = await gate.execute({
        caller: { kind: 'client', clientId: `harness:${role}`, displayName: role, clientRole: role },
        capabilityId: 'pkg_feed_list',
        rawInput: {},
      })
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.error.code).toBe('GRANT_DENIED')
    }

    const humanAllowed = await gate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'pkg_feed_list',
      rawInput: {},
    })
    expect(humanAllowed.ok).toBe(true)
  })
})
