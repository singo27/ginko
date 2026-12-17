/**
 * 写端点闸门卡：挂起建卡、精确 requestId 核销、标签作废与超时扫表。
 */
import type { Context } from '@ginko/cordis'
import { GinkoError } from '@ginko/browser-core'
import type { ConfirmationRecord } from '@ginko/browser-core'
import {
  appendConfirmationResolution,
  createGateTicket,
  getCurrentCause,
  isReadMethod,
  matchWriteGateRule,
  newRootCause,
  normalizeRequest,
  type GateRequestDetails,
} from '@ginko/control-plane'
import type { WriteGateCardResolver } from '../../bedrock/api'

export type GatePending = Map<string, { tabId: string; requestId: string }>

export function createWriteGateResolver(ctx: Context, gatePending: GatePending): WriteGateCardResolver {
  const resolver: WriteGateCardResolver = {
    hasPending: (confirmationId) => gatePending.has(confirmationId),
    approve: (confirmationId) => approveGateCard(ctx, gatePending, confirmationId),
    deny: (confirmationId) => denyGateCard(ctx, gatePending, confirmationId),
    sweep: () => sweepGateCards(ctx, gatePending),
    supersedeForTab: (tabId) => supersedeGateCardsForTab(ctx, gatePending, tabId),
    handleGatedRequest: (tabId, details) => handleGatedRequest(ctx, gatePending, tabId, details),
  }
  return resolver
}

export function failRemainingPaused(ctx: Context, gatePending: GatePending): void {
  for (const pending of gatePending.values()) {
    void ctx.sessionHost.tabGuard.cdp(pending.tabId)?.failPausedRequest(pending.requestId)
  }
  gatePending.clear()
}

async function handleGatedRequest(
  ctx: Context,
  gatePending: GatePending,
  tabId: string,
  details: GateRequestDetails,
): Promise<'continue' | 'hold'> {
  const normalized = normalizeRequest(details)
  if (normalized === null) return 'continue'
  const rule = matchWriteGateRule(ctx.writeGateSource.getRules(), normalized)
  if (rule === null) {
    if (!isReadMethod(normalized.method)) {
      ctx.core.onAudit({
        type: 'unclassified_non_get',
        tabId,
        method: normalized.method,
        origin: normalized.origin,
        path: normalized.path,
      })
    }
    return 'continue'
  }
  const record = ctx.sessionHost.tabs.get(tabId)
  const clientId = record.owner === 'human' ? (record.lend?.clientId ?? 'human') : record.owner.clientId
  const cause = getCurrentCause() ?? newRootCause()
  const gate = {
    requestId: details.requestId,
    method: normalized.method,
    origin: normalized.origin,
    path: normalized.path,
    bodyHash: normalized.bodyHash,
  }
  const target = { sessionId: record.sessionId, tabId, origin: normalized.origin }
  const cardArgs = {
    method: normalized.method,
    origin: normalized.origin,
    path: normalized.path,
    bodyHash: normalized.bodyHash,
    requestId: details.requestId,
  }
  // 先去重：同 requestId 已有 pending 卡时复用，绝不新写 intent（防孤儿审计行）。
  const duplicate = ctx.core.confirmations.findPendingDuplicate({
    clientId,
    capability: rule.capability,
    args: cardArgs,
    target,
    mode: 'gate_request',
    gate,
  })
  if (duplicate !== null) {
    gatePending.set(duplicate.id, { tabId, requestId: details.requestId })
    ctx.core.onAudit({
      type: 'write_gate_reused',
      tabId,
      capability: rule.capability,
      confirmationId: duplicate.id,
    })
    ctx.windowManager.broadcastAll()
    return 'hold'
  }
  let originAuditId = ''
  originAuditId = ctx.core.auditLog.appendIntent({
    clientId,
    capability: rule.capability,
    tier: 'platform.write',
    tabId,
    sessionId: record.sessionId,
    paramsRedacted: {
      method: normalized.method,
      origin: normalized.origin,
      path: normalized.path,
      bodyHash: normalized.bodyHash,
    },
    authBasis: 'gate',
    traceId: cause.traceId,
    callId: cause.callId,
  }).auditId
  let created
  try {
    created = ctx.core.confirmations.create({
      clientId,
      clientDisplayName: ctx.core.pairing.get(clientId)?.displayName ?? (clientId === 'human' ? '人' : clientId),
      capability: rule.capability,
      tier: 'platform.write',
      description: `受控标签试图调用平台写端点 ${rule.endpointId}`,
      args: cardArgs,
      target,
      originAuditId,
      traceId: cause.traceId,
      mode: 'gate_request',
      gate,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 建卡失败（CAPACITY / 限速等）必须闭合 intent，否则留下永不结算的孤儿审计行。
    try {
      ctx.core.auditLog.appendResult({
        originAuditId,
        clientId,
        capability: rule.capability,
        tier: 'platform.write',
        tabId,
        sessionId: record.sessionId,
        resultCode: error instanceof GinkoError ? error.code : 'STAGE_UNAVAILABLE',
        resultState: 'failed',
        traceId: cause.traceId,
        callId: cause.callId,
      })
    } catch {
      ctx.core.auditLog.markResultUnknown(originAuditId, message)
    }
    ctx.core.onAudit({
      type: 'write_gate_handler_error',
      tabId,
      capability: rule.capability,
      message,
    })
    throw error
  }
  gatePending.set(created.record.id, { tabId, requestId: details.requestId })
  ctx.core.onAudit({
    type: 'write_gate_intercepted',
    tabId,
    capability: rule.capability,
    confirmationId: created.record.id,
  })
  ctx.windowManager.broadcastAll()
  return 'hold'
}

function sweepGateCards(ctx: Context, gatePending: GatePending): void {
  const now = ctx.core.clock.now()
  const expired: Array<{ record: ConfirmationRecord; traceId?: string }> = []
  for (const [confirmationId, pending] of [...gatePending.entries()]) {
    const record = ctx.core.confirmations.get(confirmationId)
    const stale =
      record === null || record.status === 'expired' || record.status === 'rejected' || record.status === 'superseded'
    const timedOut = record !== null && record.expiresAt <= now
    if (!stale && !timedOut) continue
    if (record !== null && timedOut && record.status === 'pending') {
      const traceId = ctx.core.confirmations.traceIdOf(confirmationId)
      expired.push(traceId !== undefined ? { record, traceId } : { record })
    }
    void ctx.sessionHost.tabGuard.cdp(pending.tabId)?.failPausedRequest(pending.requestId)
    gatePending.delete(confirmationId)
  }
  ctx.core.confirmations.expireStale(now)
  for (const item of expired) {
    if (item.record.originAuditId === '') continue
    appendConfirmationResolution(
      ctx.core.auditLog,
      item.record,
      { resultCode: 'CONFIRMATION_EXPIRED', resultState: 'failed' },
      item.traceId !== undefined ? { traceId: item.traceId, callId: item.traceId } : null,
    )
  }
}

function supersedeGateCardsForTab(ctx: Context, gatePending: GatePending, tabId: string): void {
  for (const [confirmationId, pending] of [...gatePending.entries()]) {
    if (pending.tabId !== tabId) continue
    void ctx.sessionHost.tabGuard.cdp(tabId)?.failPausedRequest(pending.requestId)
    gatePending.delete(confirmationId)
    const record = ctx.core.confirmations.get(confirmationId)
    const traceId = ctx.core.confirmations.traceIdOf(confirmationId)
    const superseded = ctx.core.confirmations.supersede(confirmationId, { skipAudit: true })
    if (superseded && record !== null && record.originAuditId !== '') {
      try {
        appendConfirmationResolution(
          ctx.core.auditLog,
          record,
          { resultCode: 'CONFIRMATION_EXPIRED', resultState: 'superseded' },
          traceId !== undefined ? { traceId, callId: traceId } : getCurrentCause(),
        )
      } catch {
        // 审计补写失败不阻断收回/关闭标签
      }
    }
  }
}

function approveGateCard(ctx: Context, gatePending: GatePending, confirmationId: string): boolean {
  const pending = gatePending.get(confirmationId)
  if (pending === undefined) return false
  const record = ctx.core.confirmations.get(confirmationId)
  if (record === null || record.status !== 'approved_once') return false
  if (record.expiresAt <= ctx.core.clock.now()) {
    void ctx.sessionHost.tabGuard.cdp(pending.tabId)?.failPausedRequest(pending.requestId)
    gatePending.delete(confirmationId)
    return false
  }
  const params = JSON.parse(record.paramsRedactedJson) as {
    method?: string
    origin?: string
    path?: string
    bodyHash?: string
  }
  if (
    typeof params.method !== 'string' ||
    typeof params.origin !== 'string' ||
    typeof params.path !== 'string' ||
    typeof params.bodyHash !== 'string'
  ) {
    gatePending.delete(confirmationId)
    return false
  }
  const cdp = ctx.sessionHost.tabGuard.cdp(pending.tabId)
  if (cdp === undefined) {
    gatePending.delete(confirmationId)
    return false
  }
  const ticket = createGateTicket({
    confirmationId,
    requestId: pending.requestId,
    rule: {
      capability: record.capability,
      endpointId: record.capability.replace(/^endpoint:/, ''),
      methods: [params.method],
      originPatterns: [params.origin],
    },
    normalized: {
      method: params.method,
      origin: params.origin,
      path: params.path,
      bodyHash: params.bodyHash,
      resourceType: 'fetch',
    },
    now: ctx.core.clock.now(),
    ttlMs: Math.max(0, record.expiresAt - ctx.core.clock.now()),
  })
  if (ticket.requestId !== pending.requestId) {
    gatePending.delete(confirmationId)
    return false
  }
  gatePending.delete(confirmationId)
  void cdp.continuePausedRequest(pending.requestId)
  ctx.core.onAudit({ type: 'write_gate_approved', confirmationId, ticketId: ticket.ticketId })
  return true
}

function denyGateCard(ctx: Context, gatePending: GatePending, confirmationId: string): void {
  const pending = gatePending.get(confirmationId)
  if (pending === undefined) return
  void ctx.sessionHost.tabGuard.cdp(pending.tabId)?.failPausedRequest(pending.requestId)
  gatePending.delete(confirmationId)
  ctx.core.onAudit({ type: 'write_gate_denied', confirmationId })
}
