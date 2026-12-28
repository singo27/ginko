/**
 * `control-mcp` 与 `write-gate` 插件隐式不变量回归测试（CP-C2, CP-C8, CP-C9, CP-C11b, CP-C15）。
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
  GrantService,
  M1_CAPABILITY_SPECS,
  PairingService,
  type WriteGateRule,
} from '@ginko/control-plane'
import type { Context } from '../../src/main/bedrock/api'
import { approveConfirmation } from '../../src/main/plugins/control-mcp/confirmations'
import { requestGrant, revokeGrant } from '../../src/main/plugins/control-mcp/grants'
import { createWriteGateResolver, type GatePending } from '../../src/main/plugins/write-gate/resolver'

const SES_A = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'
const TAB_1 = 'tab_1'
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function setupPluginCtx(options: { approveCardResult?: boolean; hasPendingCard?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-control-mcp-inv-'))
  tempDirs.push(dir)
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
  const pairing = new PairingService({ store, clock })
  const grants = new GrantService({
    store,
    clock,
    lookupCapabilityTier: (id) => registry.tierOf(id) as never,
  })
  const auditLog = new AuditLog({ dir: join(dir, 'audit'), clock })
  const confirmations = new ConfirmationService({
    store,
    clock,
    grants,
    audit: auditLog,
    lookupCapabilityTier: (id) => registry.tierOf(id) as never,
  })
  const created = pairing.create({ displayName: 'TestHarness', harnessKind: 'generic' })
  const clientId = created.pairing.clientId

  const audits: Array<Record<string, unknown>> = []
  let broadcasts = 0
  const failedRequests: string[] = []
  const continuedRequests: string[] = []
  const rules: WriteGateRule[] = [
    {
      capability: 'endpoint:fixture.write',
      endpointId: 'fixture.write',
      methods: ['POST'],
      originPatterns: ['http://127.0.0.1:*'],
    },
  ]

  const ctx = {
    core: {
      store,
      clock,
      registry,
      pairing,
      grants,
      confirmations,
      auditLog,
      onAudit: (ev: Record<string, unknown>) => audits.push(ev),
    },
    sessionHost: {
      sessions: { has: (id: string) => id === SES_A },
      getWriteGateStatus: () => ({ status: 'active' as const }),
      tabs: {
        get: (id: string) => ({
          tabId: id,
          sessionId: SES_A,
          owner: { clientId },
        }),
      },
      tabGuard: {
        cdp: () => ({
          failPausedRequest: (requestId: string) => {
            failedRequests.push(requestId)
            return Promise.resolve()
          },
          continuePausedRequest: (requestId: string) => {
            continuedRequests.push(requestId)
            return Promise.resolve()
          },
        }),
      },
    },
    writeGateSource: {
      getRules: () => rules,
      sweepCards: () => {},
      hasPendingCard: () => options.hasPendingCard ?? true,
      approveCard: () => options.approveCardResult ?? true,
      denyCard: () => {},
    },
    windowManager: {
      broadcastAll: () => {
        broadcasts += 1
      },
    },
  } as unknown as Context

  return {
    ctx,
    clientId,
    registry,
    grants,
    confirmations,
    auditLog,
    audits,
    failedRequests,
    continuedRequests,
    getBroadcasts: () => broadcasts,
  }
}

describe('CP-C2 & CP-C8（control-mcp/grants.ts）：requestGrant 拒绝写档位与公共托管域通配', () => {
  it('拒绝 data.write / platform.write 能力与公共托管域通配 / 非法 origin', async () => {
    const { ctx, clientId, registry } = setupPluginCtx()
    registry.register({
      id: 'alpha_import_file',
      tier: 'data.write',
      targetKind: 'entity',
      description: '导入数据',
      inputSchema: {
        type: 'object',
        properties: { entityRef: { type: 'string' } },
        required: ['entityRef'],
        additionalProperties: false,
      },
      handler: () => ({ ok: true }),
    })

    await expect(
      requestGrant(ctx, clientId, {
        capabilities: ['alpha_import_file'],
        scope: { sessions: [SES_A], origins: [], entities: ['workspace.shop:shp_1'] },
        reason: 'write',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    await expect(
      requestGrant(ctx, clientId, {
        capabilities: ['page_snapshot'],
        scope: { sessions: [SES_A], origins: ['https://*.github.io'] },
        reason: 'public wildcard',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    await expect(
      requestGrant(ctx, clientId, {
        capabilities: ['page_snapshot'],
        scope: { sessions: [SES_A], origins: ['http://localhost:80@evil.com'] },
        reason: 'userinfo',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})

describe('CP-C9（control-mcp 与 write-gate）：approved_grant 与 supersedeGateCardsForTab 闭合审计 intent', () => {
  it('普通 tool_call 卡按 day / forever 批准为 approved_grant 时写入闭合 audit.result', async () => {
    const { ctx, clientId, confirmations, auditLog } = setupPluginCtx()
    const intent = auditLog.appendIntent({
      clientId,
      capability: 'tab_open',
      tier: 'act',
      sessionId: SES_A,
    })
    const created = confirmations.create({
      clientId,
      clientDisplayName: 'TestHarness',
      capability: 'tab_open',
      tier: 'act',
      description: '开标签',
      args: { sessionId: SES_A, url: 'https://shop.example.com/' },
      target: { sessionId: SES_A, origin: 'https://shop.example.com' },
      originAuditId: intent.auditId,
    })

    const res = await approveConfirmation(ctx, created.record.id, 'day')
    expect(res).toEqual({ ok: true })
    expect(confirmations.get(created.record.id)?.status).toBe('approved_grant')

    const closed = auditLog.readAll().find((l) => l.phase === 'result' && l.originAuditId === intent.auditId)
    expect(closed).toBeDefined()
    expect(closed?.resultCode).toBe('OK')
    expect(closed?.resultState).toBe('succeeded')
  })

  it('write-gate supersedeGateCardsForTab 作废挂起闸门卡时写入闭合 audit.result（无孤儿 intent）', async () => {
    const { ctx, confirmations, auditLog, failedRequests } = setupPluginCtx()
    const gatePending: GatePending = new Map()
    const resolver = createWriteGateResolver(ctx, gatePending)

    const verdict = await resolver.handleGatedRequest(TAB_1, {
      requestId: 'req_gate_1',
      method: 'POST',
      url: 'http://127.0.0.1:80/api/submit',
      resourceType: 'fetch',
      postData: 'x=1',
    })
    expect(verdict).toBe('hold')
    expect(gatePending.size).toBe(1)
    const [confId] = [...gatePending.keys()]
    const record = confirmations.get(confId!)!
    expect(record.originAuditId).not.toBe('')

    resolver.supersedeForTab(TAB_1)
    expect(failedRequests).toEqual(['req_gate_1'])
    expect(confirmations.get(confId!)?.status).toBe('superseded')

    const results = auditLog.readAll().filter((l) => l.phase === 'result' && l.originAuditId === record.originAuditId)
    expect(results).toHaveLength(1)
    expect(results[0]?.resultCode).toBe('CONFIRMATION_EXPIRED')
    expect(results[0]?.resultState).toBe('superseded')
  })
})

describe('CP-C11(b)：gate_request 批准核销失败时不滞留 approved_once 且抛 STAGE_UNAVAILABLE', () => {
  it('writeGateSource.approveCard 返回 false 时自动 supersede 卡片、闭合审计并抛 STAGE_UNAVAILABLE', async () => {
    const { ctx, clientId, confirmations, auditLog } = setupPluginCtx({
      hasPendingCard: true,
      approveCardResult: false,
    })
    const intent = auditLog.appendIntent({
      clientId,
      capability: 'endpoint:fixture.write',
      tier: 'platform.write',
      sessionId: SES_A,
      tabId: TAB_1,
    })
    const created = confirmations.create({
      clientId,
      clientDisplayName: 'TestHarness',
      capability: 'endpoint:fixture.write',
      tier: 'platform.write',
      description: '写端点',
      args: { method: 'POST', origin: 'http://127.0.0.1', path: '/pay', bodyHash: 'abc', requestId: 'r1' },
      target: { sessionId: SES_A, tabId: TAB_1, origin: 'http://127.0.0.1' },
      originAuditId: intent.auditId,
      mode: 'gate_request',
      gate: { requestId: 'r1', method: 'POST', origin: 'http://127.0.0.1', path: '/pay', bodyHash: 'abc' },
    })

    await expect(approveConfirmation(ctx, created.record.id, 'once')).rejects.toSatisfy(
      (err: unknown) => err instanceof GinkoError && err.code === 'STAGE_UNAVAILABLE',
    )
    expect(confirmations.get(created.record.id)?.status).toBe('superseded')
    const closed = auditLog.readAll().find((l) => l.phase === 'result' && l.originAuditId === intent.auditId)
    expect(closed?.resultCode).toBe('CONFIRMATION_EXPIRED')
    expect(closed?.resultState).toBe('failed')
  })
})

describe('CP-C15：grant_revoke 必须留审计记录', () => {
  it('revokeGrant 吊销 Grant 时触发 ctx.core.onAudit(grant_revoked)', async () => {
    const { ctx, clientId, grants, audits } = setupPluginCtx()
    const grant = grants.createFromTemplate({
      clientId,
      template: 'readonly',
      sessions: [SES_A],
      origins: ['https://example.com'],
    })

    const res = await revokeGrant(ctx, clientId, grant.id)
    expect(res).toEqual({ ok: true })
    expect(grants.listForClient(clientId)).toHaveLength(0)
    expect(audits).toContainEqual({
      type: 'grant_revoked',
      grantId: grant.id,
      clientId,
    })
  })
})
