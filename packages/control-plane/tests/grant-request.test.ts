/**
 * grant.request 六要素、intent/traceId、非法能力、once 拒绝、拒绝卡闭合 audit.result。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import { AuditLog } from '../src/audit-log'
import { CapabilityRegistry } from '../src/capabilities'
import { M1_CAPABILITY_SPECS } from '../src/capability-catalog'
import { appendConfirmationResolution, ConfirmationService, openGrantRequestConfirmation } from '../src/confirmations'
import { ControlGate } from '../src/control-gate'
import { GrantService } from '../src/grants'
import { getCurrentCause, newRootCause, runCapabilityFrame, runSystemEventFrame } from '../src/cause'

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
  const dir = mkdtempSync(join(tmpdir(), 'ginko-grant-'))
  tempDirs.push(dir)
  return join(dir, 'audit')
}

function setup() {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const grants = new GrantService({ store, clock })
  const hmacKey = Buffer.alloc(32, 7)
  const confirmations = new ConfirmationService({ store, clock, grants, hmacKey })
  const audit = new AuditLog({ dir: auditDir(), clock })
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
  for (const spec of M1_CAPABILITY_SPECS) {
    registry.bind(spec.id, ((input: unknown, ctx: { clientId: string; windowId: string }) => {
      if (spec.id === 'grant.request') {
        const requested = input as {
          capabilities: string[]
          scope: { sessions: string[]; origins: string[] }
          reason: string
          constraints?: Record<string, unknown>
        }
        return openGrantRequestConfirmation({
          confirmations,
          audit,
          clientId: ctx.clientId,
          clientDisplayName: 'Harness',
          capabilities: requested.capabilities,
          sessions: requested.scope.sessions,
          origins: requested.scope.origins,
          reason: requested.reason,
          ...(requested.constraints !== undefined ? { constraints: requested.constraints } : {}),
        })
      }
      if (spec.id === 'confirmation.approve') {
        const args = input as { confirmationId: string; mode: 'once' | 'day' | 'forever' }
        confirmations.approve(args.confirmationId, args.mode)
        return { ok: true }
      }
      if (spec.id === 'confirmation.reject') {
        const confirmationId = (input as { confirmationId: string }).confirmationId
        const record = confirmations.get(confirmationId)
        confirmations.reject(confirmationId)
        if (record !== null && record.originAuditId !== '') {
          appendConfirmationResolution(
            audit,
            record,
            { resultCode: 'GRANT_DENIED', resultState: 'cancelled' },
            getCurrentCause(),
          )
        }
        return { ok: true }
      }
      return { ok: true }
    }) as never)
  }
  const gate = new ControlGate({
    registry,
    grants,
    confirmations,
    audit,
    clock,
    lookups: {
      resolveWindowActiveTarget: () => ({ sessionId: SES_A, tabId: TAB_OWNED }),
      lookupTab: () => null,
      lookupBookmark: () => null,
      lookupDownload: () => null,
      lookupSession: (id) => id === SES_A,
      windowIdForSession: () => WINDOW,
      lookupConfirmationTraceId: (id) => confirmations.traceIdOf(id) ?? null,
    },
  })
  return { store, confirmations, audit, gate }
}

describe('grant.request 确认卡与审计闭环', () => {
  it('六要素列出 capabilities / sessions / origins，并写 intent 与 traceId', () => {
    const { store, confirmations, audit } = setup()
    const cause = newRootCause(1_700_000_000_000)
    const opened = runCapabilityFrame(cause, () =>
      openGrantRequestConfirmation({
        confirmations,
        audit,
        clientId: CLIENT,
        clientDisplayName: '运营主力',
        capabilities: ['page.snapshot', 'tab.list'],
        sessions: [SES_A],
        origins: ['https://example.com'],
        reason: '对照页面结构',
      }),
    )
    const record = store.getConfirmation(opened.confirmationId)
    expect(record).not.toBeNull()
    if (record === null) return
    const six = JSON.parse(record.sixElementsJson) as {
      paramsRedacted: string
      targetScope: string
    }
    expect(six.paramsRedacted).toContain('page.snapshot')
    expect(six.paramsRedacted).toContain('tab.list')
    expect(six.paramsRedacted).toContain(SES_A)
    expect(six.paramsRedacted).toContain('https://example.com')
    expect(six.targetScope).toContain(SES_A)
    expect(six.targetScope).toContain('https://example.com')
    expect(six.targetScope).not.toContain('不限定目标')
    expect(record.originAuditId).toBe(opened.originAuditId)
    expect(confirmations.traceIdOf(record.id)).toBe(cause.traceId)
    const intent = audit.readAll().find((line) => line.phase === 'intent' && line.capability === 'grant.request')
    expect(intent).toBeDefined()
    expect(intent?.traceId).toBe(cause.traceId)
    expect(intent?.callId).toBe(cause.callId)
    expect(intent?.auditId).toBe(opened.originAuditId)
  })

  it('非法能力名 / 空 sessions / 不存在的 sessionId 被 INVALID_INPUT 拒绝', async () => {
    const { gate } = setup()
    const unknown = await gate.execute({
      caller: { kind: 'client', clientId: CLIENT, displayName: 'Harness' },
      capabilityId: 'grant.request',
      rawInput: {
        capabilities: ['not.a.capability'],
        scope: { sessions: [SES_A], origins: ['https://example.com'] },
        reason: 'x',
      },
    })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.error.code).toBe('INVALID_INPUT')
      expect(unknown.error.message).toContain('不可申请的能力')
    }

    const humanOnly = await gate.execute({
      caller: { kind: 'client', clientId: CLIENT, displayName: 'Harness' },
      capabilityId: 'grant.request',
      rawInput: {
        capabilities: ['nav.go'],
        scope: { sessions: [SES_A], origins: ['https://example.com'] },
        reason: 'x',
      },
    })
    expect(humanOnly.ok).toBe(false)
    if (!humanOnly.ok) expect(humanOnly.error.code).toBe('INVALID_INPUT')

    const missingSession = await gate.execute({
      caller: { kind: 'client', clientId: CLIENT, displayName: 'Harness' },
      capabilityId: 'grant.request',
      rawInput: {
        capabilities: ['page.snapshot'],
        scope: { sessions: ['ses_does_not_exist'], origins: ['https://example.com'] },
        reason: 'x',
      },
    })
    expect(missingSession.ok).toBe(false)
    if (!missingSession.ok) {
      expect(missingSession.error.code).toBe('INVALID_INPUT')
      expect(missingSession.error.message).toContain('身份不存在')
    }

    const companionOnlyReq = await gate.execute({
      caller: { kind: 'client', clientId: CLIENT, displayName: 'Harness', clientRole: 'external' },
      capabilityId: 'grant.request',
      rawInput: {
        capabilities: ['rpa.companion.reportState'],
        scope: { sessions: [SES_A], origins: ['https://example.com'] },
        reason: 'try companion tool',
      },
    })
    expect(companionOnlyReq.ok).toBe(false)
    if (!companionOnlyReq.ok) expect(companionOnlyReq.error.code).toBe('INVALID_INPUT')

    const schedulerCompanionCall = await gate.execute({
      caller: { kind: 'scheduler', planId: 'plan_1' },
      capabilityId: 'rpa.companion.reportState',
      rawInput: {
        companionId: 'comp_1',
        packageId: 'demo',
        version: '1.0.0',
        heartbeatAt: 1_700_000_000_000,
        plans: [],
      },
    })
    expect(schedulerCompanionCall.ok).toBe(false)
    if (!schedulerCompanionCall.ok) expect(schedulerCompanionCall.error.code).toBe('GRANT_DENIED')
  })

  it('点 once 被 INVALID_INPUT 拒绝；拒绝卡闭合 audit.result 且 traceId 一致', async () => {
    const { confirmations, audit, gate } = setup()
    const requested = await gate.execute({
      caller: { kind: 'client', clientId: CLIENT, displayName: 'Harness' },
      capabilityId: 'grant.request',
      rawInput: {
        capabilities: ['page.snapshot'],
        scope: { sessions: [SES_A], origins: ['https://example.com'] },
        reason: '看快照',
      },
    })
    expect(requested.ok).toBe(true)
    if (!requested.ok) return
    const confirmationId = (requested.data as { confirmationId: string }).confirmationId
    const once = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'overlay' },
      capabilityId: 'confirmation.approve',
      rawInput: { confirmationId, mode: 'once' },
    })
    expect(once.ok).toBe(false)
    if (!once.ok) expect(once.error.code).toBe('INVALID_INPUT')
    expect(confirmations.get(confirmationId)?.status).toBe('pending')

    const rejected = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'overlay' },
      capabilityId: 'confirmation.reject',
      rawInput: { confirmationId },
    })
    expect(rejected.ok).toBe(true)
    expect(confirmations.get(confirmationId)?.status).toBe('rejected')
    const lines = audit.readAll()
    const intent = lines.find((line) => line.phase === 'intent' && line.capability === 'grant.request')
    const result = lines.find((line) => line.phase === 'result' && line.originAuditId === intent?.auditId)
    expect(intent).toBeDefined()
    expect(result).toBeDefined()
    expect(result?.resultCode).toBe('GRANT_DENIED')
    expect(result?.resultState).toBe('cancelled')
    expect(result?.traceId).toBe(intent?.traceId)
  })
})

describe('写闸门审计链与单一 AsyncLocalStorage', () => {
  it('拦截 → 批准 / 拒绝全链路 traceId 一致', () => {
    const { confirmations, audit } = setup()
    runSystemEventFrame('Fetch.requestPaused', { tabId: TAB_OWNED }, () => {
      const cause = getCurrentCause()
      expect(cause).toBeDefined()
      if (cause === undefined) return
      expect(cause.source).toBe('Fetch.requestPaused')
      expect(cause.parentEventId).toBeUndefined()
      const intent = audit.appendIntent({
        clientId: CLIENT,
        capability: 'endpoint:fixture.write',
        tier: 'platform.write',
        tabId: TAB_OWNED,
        sessionId: SES_A,
        paramsRedacted: { method: 'POST', origin: 'http://127.0.0.1' },
        authBasis: 'gate',
        traceId: cause.traceId,
        callId: cause.callId,
      })
      const created = confirmations.create({
        clientId: CLIENT,
        clientDisplayName: 'Harness',
        capability: 'endpoint:fixture.write',
        tier: 'platform.write',
        description: '写端点',
        args: { method: 'POST', origin: 'http://127.0.0.1', path: '/x', bodyHash: 'ab', requestId: 'r1' },
        target: { sessionId: SES_A, tabId: TAB_OWNED, origin: 'http://127.0.0.1' },
        originAuditId: intent.auditId,
        traceId: cause.traceId,
        mode: 'gate_request',
        gate: {
          requestId: 'r1',
          method: 'POST',
          origin: 'http://127.0.0.1',
          path: '/x',
          bodyHash: 'ab',
        },
      })
      expect(confirmations.traceIdOf(created.record.id)).toBe(cause.traceId)

      runCapabilityFrame({ traceId: cause.traceId, callId: cause.callId }, () => {
        confirmations.approve(created.record.id, 'once')
        appendConfirmationResolution(
          audit,
          created.record,
          { resultCode: 'OK', resultState: 'succeeded' },
          getCurrentCause(),
        )
      })

      const lines = audit.readAll()
      const intentLine = lines.find((line) => line.phase === 'intent')
      const resultLine = lines.find((line) => line.phase === 'result')
      expect(intentLine?.traceId).toBe(cause.traceId)
      expect(resultLine?.traceId).toBe(cause.traceId)
      expect(resultLine?.originAuditId).toBe(intent.auditId)
    })
  })

  it('拒绝闸门卡同样继承根 traceId', () => {
    const { confirmations, audit } = setup()
    const root = runSystemEventFrame('Fetch.requestPaused', {}, () => getCurrentCause())
    expect(root).toBeDefined()
    if (root === undefined) return
    const intent = audit.appendIntent({
      clientId: CLIENT,
      capability: 'endpoint:fixture.write',
      tier: 'platform.write',
      paramsRedacted: {},
      authBasis: 'gate',
      traceId: root.traceId,
      callId: root.callId,
    })
    const created = confirmations.create({
      clientId: CLIENT,
      clientDisplayName: 'Harness',
      capability: 'endpoint:fixture.write',
      tier: 'platform.write',
      description: '写端点',
      args: { method: 'POST' },
      target: { sessionId: SES_A, tabId: TAB_OWNED },
      originAuditId: intent.auditId,
      traceId: root.traceId,
      mode: 'gate_request',
    })
    runCapabilityFrame({ traceId: root.traceId, callId: root.callId }, () => {
      confirmations.reject(created.record.id)
      appendConfirmationResolution(
        audit,
        created.record,
        { resultCode: 'GRANT_DENIED', resultState: 'cancelled' },
        getCurrentCause(),
      )
    })
    const result = audit.readAll().find((line) => line.phase === 'result')
    expect(result?.traceId).toBe(root.traceId)
    expect(result?.resultCode).toBe('GRANT_DENIED')
  })
})

describe('grant.request 去重不产生孤儿审计', () => {
  it('同键重复申请复用同一张卡，且只写一条 intent', () => {
    const { confirmations, audit } = setup()
    const input = {
      confirmations,
      audit,
      clientId: CLIENT,
      clientDisplayName: '运营主力',
      capabilities: ['page.snapshot'],
      sessions: [SES_A],
      origins: ['https://shop.example.com'],
      reason: '对照页面结构',
    }
    const first = openGrantRequestConfirmation(input)
    const second = openGrantRequestConfirmation(input)
    expect(second.confirmationId).toBe(first.confirmationId)
    expect(confirmations.listPending()).toHaveLength(1)
    const intents = audit.readAll().filter((line) => line.phase === 'intent' && line.capability === 'grant.request')
    expect(intents).toHaveLength(1)
  })
})
