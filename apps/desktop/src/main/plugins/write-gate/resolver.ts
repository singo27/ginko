/**
 * 网络层写端点闸门（Electron `session.webRequest` 快速取消型）：
 * - 覆盖受控标签主框架 / 子框架 / OOPIF / Web Worker / Service Worker / WebSocket；
 * - 未授权写请求同步立即 `cancel: true` 并生成确认卡（绝不挂起网络线程 60s）；
 * - 人批准后发放一次性短时凭证（`WriteGatePassRegistry`），客户端/页面重试时原子消费凭证并在实际在途期持有
 *   `EntityWriteLockHandle`，于 `onCompleted` / `onErrorOccurred` 立即释放。
 */
import type { BeforeRequestDetails, Context, WriteGateCardResolver } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import {
  DEFAULT_WRITE_GATE_PASS_TTL_MS,
  EntityWriteLockRegistry,
  getCurrentCause,
  isReadMethod,
  isWebSocketUpgrade,
  matchWriteGateRule,
  matchWriteGateWebSocketRule,
  newRootCause,
  normalizeRequest,
  WATCH_REQUIRED_REASON,
  WriteGatePassRegistry,
  type EntityWriteLockHandle,
  type GateRequestDetails,
  type NormalizedRequest,
  type WriteGateRule,
} from '@ginko/control-plane'
import {
  acquireGateWriteLock,
  assertGateApprovalWatched,
  isTabOrSessionActivelyWatched,
  resolveBoundEntityRefsForSession,
  supersedeGateCardsForTabImpl,
  sweepGateCardsImpl,
  type GatePending,
} from './watch-and-lock'

export type { GatePending, GatePendingEntry } from './watch-and-lock'

const MAX_UPLOAD_HASH_BYTES = 64 * 1024

export type WriteGateController = {
  readonly resolver: WriteGateCardResolver
  readonly passRegistry: WriteGatePassRegistry
  handleBeforeRequest(sessionId: string, details: BeforeRequestDetails): { cancel: boolean }
  handleRequestSettled(details: { id: number }): void
  dispose(): void
}

function extractPostDataForHash(uploadData: BeforeRequestDetails['uploadData']): string | undefined {
  if (uploadData === undefined || uploadData.length === 0) return undefined
  const chunks: string[] = []
  let totalBytes = 0
  for (const part of uploadData) {
    if (part.bytes !== undefined && part.bytes.byteLength > 0) {
      const remaining = MAX_UPLOAD_HASH_BYTES - totalBytes
      if (remaining > 0) {
        const slice = part.bytes.byteLength > remaining ? part.bytes.subarray(0, remaining) : part.bytes
        chunks.push(Buffer.from(slice).toString('utf8'))
        totalBytes += slice.byteLength
      }
      if (part.bytes.byteLength > remaining) {
        chunks.push(`[truncated:${part.bytes.byteLength}]`)
        break
      }
    } else if (typeof part.file === 'string' && part.file !== '') {
      chunks.push(`[file:${part.file}]`)
    } else if (typeof part.blobUUID === 'string' && part.blobUUID !== '') {
      chunks.push(`[blob:${part.blobUUID}]`)
    }
  }
  return chunks.length > 0 ? chunks.join('') : undefined
}

function normalizeWebSocketUrl(rawUrl: string): { origin: string; path: string } | null {
  const httpEquiv = /^wss:\/\//i.test(rawUrl)
    ? `https://${rawUrl.slice(6)}`
    : /^ws:\/\//i.test(rawUrl)
      ? `http://${rawUrl.slice(5)}`
      : rawUrl
  try {
    const parsed = new URL(httpEquiv)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const stripped = parsed.pathname.replace(/\/+$/, '')
    return { origin: parsed.origin.toLowerCase(), path: stripped === '' ? '/' : stripped }
  } catch {
    return null
  }
}

export function createWriteGateController(ctx: Context, gatePending: GatePending): WriteGateController {
  const fallbackLocks = new EntityWriteLockRegistry()
  const passRegistry = new WriteGatePassRegistry()
  const inFlightLocks = new Map<number, EntityWriteLockHandle>()
  let syntheticReqSeq = 0

  const evaluateGated = (input: {
    sessionId: string
    tabId: string
    clientId: string
    isWorker: boolean
    numericRequestId?: number
    requestId: string
    rule: WriteGateRule
    normalized: NormalizedRequest
  }): { cancel: boolean } => {
    const { sessionId, tabId, clientId, isWorker, numericRequestId, requestId, rule, normalized } = input
    const now = ctx.core.clock?.now?.() ?? Date.now()

    // 1. 若存在已批准的一次性放行凭证，则先抢占实体互斥写锁；锁竞争直接 fail-fast 拦截（零并发写）
    const consumedPass = passRegistry.consume({
      sessionId,
      capability: rule.capability,
      method: normalized.method,
      origin: normalized.origin,
      path: normalized.path,
      bodyHash: normalized.bodyHash,
      now,
    })
    if (consumedPass !== null) {
      let writeLock: EntityWriteLockHandle
      try {
        writeLock = acquireGateWriteLock(ctx, fallbackLocks, sessionId, rule.capability, clientId)
      } catch (error) {
        ctx.core.onAudit({
          type: 'write_gate_busy_rejected',
          tabId,
          sessionId,
          capability: rule.capability,
          isWorker,
          reason: error instanceof GinkoError ? (error.details?.['reason'] ?? error.code) : 'WRITE_LOCK_HELD',
        })
        return { cancel: true }
      }
      if (numericRequestId !== undefined) {
        const previous = inFlightLocks.get(numericRequestId)
        previous?.release()
        inFlightLocks.set(numericRequestId, writeLock)
      }
      ctx.core.onAudit({
        type: 'write_gate_pass_consumed',
        tabId,
        sessionId,
        capability: rule.capability,
        passId: consumedPass.passId,
        confirmationId: consumedPass.confirmationId,
        isWorker,
      })
      return { cancel: false }
    }

    // 2. 未持有效凭证：若当前实体/会话（含跨关联会话绑定的同一业务实体）已有在途平台写锁，快速拒绝并审计 busy
    const sharedLocks = ctx.core.controlGate?.writeLocks ?? fallbackLocks
    const boundEntityRefs = resolveBoundEntityRefsForSession(ctx, sessionId)
    if (
      sharedLocks.isLocked(
        { sessionId, ...(boundEntityRefs.length > 0 ? { extraEntityRefs: boundEntityRefs } : {}) },
        now,
      )
    ) {
      ctx.core.onAudit({
        type: 'write_gate_busy_rejected',
        tabId,
        sessionId,
        capability: rule.capability,
        isWorker,
        reason: 'WRITE_LOCK_HELD',
      })
      return { cancel: true }
    }

    // 3. 快速取消本次请求并生成/复用 gate_request 确认卡（零网络线程阻塞）
    const cause = getCurrentCause() ?? newRootCause()
    const gate = {
      requestId,
      method: normalized.method,
      origin: normalized.origin,
      path: normalized.path,
      bodyHash: normalized.bodyHash,
    }
    const target = { sessionId, tabId, origin: normalized.origin }
    const cardArgs = {
      method: normalized.method,
      origin: normalized.origin,
      path: normalized.path,
      bodyHash: normalized.bodyHash,
      requestId,
      ...(isWorker ? { workerContext: true } : {}),
    }

    const duplicate = ctx.core.confirmations.findPendingDuplicate({
      clientId,
      capability: rule.capability,
      args: cardArgs,
      target,
      mode: 'gate_request',
      gate,
    })
    if (duplicate !== null) {
      gatePending.set(duplicate.id, {
        tabId,
        sessionId,
        requestId,
        capability: rule.capability,
        method: normalized.method,
        origin: normalized.origin,
        path: normalized.path,
        bodyHash: normalized.bodyHash,
      })
      ctx.core.onAudit({
        type: 'write_gate_reused',
        tabId,
        sessionId,
        capability: rule.capability,
        confirmationId: duplicate.id,
        isWorker,
      })
      ctx.windowManager.broadcastAll()
      return { cancel: true }
    }

    const watchMissing = rule.requiresWatch === true && !isTabOrSessionActivelyWatched(ctx, sessionId, tabId)
    const originAuditId = ctx.core.auditLog.appendIntent({
      clientId,
      capability: rule.capability,
      tier: 'platform.write',
      tabId,
      sessionId,
      paramsRedacted: {
        method: normalized.method,
        origin: normalized.origin,
        path: normalized.path,
        bodyHash: normalized.bodyHash,
        ...(isWorker ? { workerContext: true } : {}),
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
        description: watchMissing
          ? `受控标签试图调用平台写端点 ${rule.endpointId}（${WATCH_REQUIRED_REASON}）`
          : `受控标签试图调用平台写端点 ${rule.endpointId}`,
        args: cardArgs,
        target,
        originAuditId,
        traceId: cause.traceId,
        mode: 'gate_request',
        gate,
        ...(rule.requiresWatch === true ? { watchRequired: true } : {}),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        ctx.core.auditLog.appendResult({
          originAuditId,
          clientId,
          capability: rule.capability,
          tier: 'platform.write',
          tabId,
          sessionId,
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
        sessionId,
        capability: rule.capability,
        message,
      })
      return { cancel: true }
    }

    gatePending.set(created.record.id, {
      tabId,
      sessionId,
      requestId,
      capability: rule.capability,
      method: normalized.method,
      origin: normalized.origin,
      path: normalized.path,
      bodyHash: normalized.bodyHash,
    })
    if (watchMissing) {
      ctx.core.onAudit({
        type: 'write_gate_watch_required',
        tabId,
        sessionId,
        capability: rule.capability,
        confirmationId: created.record.id,
        reason: WATCH_REQUIRED_REASON,
      })
    }
    ctx.core.onAudit({
      type: 'write_gate_intercepted',
      tabId,
      sessionId,
      capability: rule.capability,
      confirmationId: created.record.id,
      isWorker,
    })
    ctx.windowManager.broadcastAll()
    return { cancel: true }
  }

  const handleBeforeRequest = (sessionId: string, details: BeforeRequestDetails): { cancel: boolean } => {
    const rules = ctx.writeGateSource.getRules()
    if (rules.length === 0) return { cancel: false }

    const owner = ctx.sessionHost.findControlledRequestOwner(sessionId, details.webContentsId)
    if (owner === null) return { cancel: false }

    if (isWebSocketUpgrade(details)) {
      const wsRule = matchWriteGateWebSocketRule(rules, details.url)
      if (wsRule === null) return { cancel: false }
      if (wsRule.wsPolicy === 'deny') {
        ctx.core.onAudit({
          type: 'write_gate_ws_blocked',
          tabId: owner.tabId,
          sessionId,
          capability: wsRule.capability,
          policy: 'deny',
          isWorker: owner.isWorker,
        })
        return { cancel: true }
      }
      const wsParsed = normalizeWebSocketUrl(details.url)
      if (wsParsed === null) return { cancel: true }
      syntheticReqSeq += 1
      const reqId = details.id !== undefined ? `wr_${details.id}` : `wr_ws_${syntheticReqSeq}`
      const verdict = evaluateGated({
        sessionId,
        tabId: owner.tabId,
        clientId: owner.clientId,
        isWorker: owner.isWorker,
        ...(details.id !== undefined ? { numericRequestId: details.id } : {}),
        requestId: reqId,
        rule: wsRule,
        normalized: {
          method: 'WEBSOCKET',
          origin: wsParsed.origin,
          path: wsParsed.path,
          bodyHash: '',
          resourceType: 'webSocket',
        },
      })
      if (verdict.cancel) {
        ctx.core.onAudit({
          type: 'write_gate_ws_blocked',
          tabId: owner.tabId,
          sessionId,
          capability: wsRule.capability,
          policy: 'confirm',
          isWorker: owner.isWorker,
        })
      }
      return verdict
    }

    const method = details.method ?? 'GET'
    if (isReadMethod(method)) return { cancel: false }

    syntheticReqSeq += 1
    const reqId = details.id !== undefined ? `wr_${details.id}` : `wr_${syntheticReqSeq}`
    const postData = extractPostDataForHash(details.uploadData)
    const normalized = normalizeRequest({
      requestId: reqId,
      method,
      url: details.url,
      resourceType: details.resourceType,
      ...(postData !== undefined ? { postData } : {}),
    })
    if (normalized === null) return { cancel: false }

    const rule = matchWriteGateRule(rules, normalized)
    if (rule === null) {
      ctx.core.onAudit({
        type: 'unclassified_non_get',
        tabId: owner.tabId,
        sessionId,
        method: normalized.method,
        origin: normalized.origin,
        path: normalized.path,
        isWorker: owner.isWorker,
      })
      return { cancel: false }
    }

    return evaluateGated({
      sessionId,
      tabId: owner.tabId,
      clientId: owner.clientId,
      isWorker: owner.isWorker,
      ...(details.id !== undefined ? { numericRequestId: details.id } : {}),
      requestId: reqId,
      rule,
      normalized,
    })
  }

  const handleRequestSettled = (details: { id: number }): void => {
    const lock = inFlightLocks.get(details.id)
    if (lock === undefined) return
    inFlightLocks.delete(details.id)
    lock.release()
  }

  const handleGatedRequest = async (tabId: string, details: GateRequestDetails): Promise<'continue' | 'hold'> => {
    if (isReadMethod(details.method)) return 'continue'
    const normalized = normalizeRequest(details)
    if (normalized === null) return 'continue'
    const rule = matchWriteGateRule(ctx.writeGateSource.getRules(), normalized)
    if (rule === null) {
      ctx.core.onAudit({
        type: 'unclassified_non_get',
        tabId,
        method: normalized.method,
        origin: normalized.origin,
        path: normalized.path,
      })
      return 'continue'
    }
    const record = ctx.sessionHost.tabs.get(tabId)
    const clientId = record.owner === 'human' ? (record.lend?.clientId ?? 'human') : record.owner.clientId
    const parsedNum = /^wr_(\d+)$/.exec(details.requestId)
    const numericId = parsedNum !== null ? Number(parsedNum[1]) : undefined
    const verdict = evaluateGated({
      sessionId: record.sessionId,
      tabId,
      clientId,
      isWorker: false,
      ...(numericId !== undefined ? { numericRequestId: numericId } : {}),
      requestId: details.requestId,
      rule,
      normalized,
    })
    return verdict.cancel ? 'hold' : 'continue'
  }

  const approveGateCard = (confirmationId: string): boolean => {
    const pending = gatePending.get(confirmationId)
    if (pending === undefined) return false
    const record = ctx.core.confirmations.get(confirmationId)
    if (record === null || record.status !== 'approved_once') return false
    const now = ctx.core.clock.now()
    if (record.expiresAt <= now) {
      gatePending.delete(confirmationId)
      return false
    }
    const matchedRule = ctx.writeGateSource.getRules().find((item) => item.capability === record.capability)
    if (matchedRule?.requiresWatch === true) {
      assertGateApprovalWatched(ctx, true, pending.sessionId, pending.tabId)
    }
    const pass = passRegistry.issue({
      confirmationId,
      sessionId: pending.sessionId,
      tabId: pending.tabId,
      capability: pending.capability,
      method: pending.method,
      origin: pending.origin,
      path: pending.path,
      bodyHash: pending.bodyHash,
      expiresAt: now + DEFAULT_WRITE_GATE_PASS_TTL_MS,
    })
    gatePending.delete(confirmationId)
    ctx.core.onAudit({
      type: 'write_gate_approved',
      confirmationId,
      passId: pass.passId,
      sessionId: pending.sessionId,
      tabId: pending.tabId,
      capability: pending.capability,
    })
    return true
  }

  const denyGateCard = (confirmationId: string): void => {
    const pending = gatePending.get(confirmationId)
    if (pending === undefined) return
    gatePending.delete(confirmationId)
    passRegistry.revokeByConfirmationId(confirmationId)
    ctx.core.onAudit({ type: 'write_gate_denied', confirmationId })
  }

  const resolver: WriteGateCardResolver = {
    hasPending: (confirmationId) => gatePending.has(confirmationId),
    approve: approveGateCard,
    deny: denyGateCard,
    sweep: () => sweepGateCardsImpl(ctx, gatePending, passRegistry),
    supersedeForTab: (tabId) => supersedeGateCardsForTabImpl(ctx, gatePending, passRegistry, tabId),
    handleGatedRequest,
  }

  const dispose = (): void => {
    for (const lock of inFlightLocks.values()) lock.release()
    inFlightLocks.clear()
    passRegistry.clear()
    gatePending.clear()
  }

  return {
    resolver,
    passRegistry,
    handleBeforeRequest,
    handleRequestSettled,
    dispose,
  }
}

export function createWriteGateResolver(ctx: Context, gatePending: GatePending): WriteGateCardResolver {
  return createWriteGateController(ctx, gatePending).resolver
}
