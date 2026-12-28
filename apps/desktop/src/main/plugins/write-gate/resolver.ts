/**
 * 网络层写端点闸门（Electron `session.webRequest` 快速取消型）：
 * - 覆盖受控标签主框架 / 子框架 / OOPIF / Web Worker / Service Worker / WebSocket；
 * - 未授权写请求同步立即 `cancel: true` 并生成/复用确认卡（绝不挂起网络线程 60s）；
 * - 人批准后发放绑定 `(clientId, sessionId, tabId, capability, method, origin, path, bodyHash)` 的一次性短时凭证；
 * - 客户端/页面重试时先验 `details.id`、复验 `requiresWatch`、先抢占 `EntityWriteLockHandle` 再原子消费凭证，
 *   于 `onCompleted` / `onErrorOccurred` / 超时清扫 / 标签收回时立即释放写锁。
 */
import { createHash } from 'node:crypto'
import type { BeforeRequestDetails, Context, WriteGateCardResolver } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import {
  DEFAULT_WRITE_GATE_PASS_TTL_MS,
  DEFAULT_ENTITY_WRITE_LOCK_TTL_MS,
  EntityWriteLockRegistry,
  getCurrentCause,
  isReadMethod,
  isWebSocketUpgrade,
  matchWriteGateRule,
  matchWriteGateWebSocketRule,
  newRootCause,
  normalizeRequest,
  normalizeWriteGateRequestPath,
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

const INLINE_UPLOAD_HASH_THRESHOLD_BYTES = 64 * 1024

type InFlightLockEntry = {
  lock: EntityWriteLockHandle
  tabId: string
  sessionId: string
  clientId: string
  capability: string
  confirmationId: string
  expiresAt: number
}

export type WriteGateController = {
  readonly resolver: WriteGateCardResolver
  readonly passRegistry: WriteGatePassRegistry
  handleBeforeRequest(sessionId: string, details: BeforeRequestDetails): { cancel: boolean }
  handleRequestSettled(details: { id: number }, isError?: boolean): void
  dispose(): void
}

/**
 * 完整摘要所有 `uploadData` 分块（零 64 KiB 截断碰撞）：
 * - 小体积纯 bytes 负载（<=64 KiB）直接转 UTF-8，与 `normalizeRequest({ postData })` 完全同口径；
 * - 超大体积或含 file/blob 负载经流式 SHA-256 哈希全部字节，杜绝 64 KiB 之后篡改字段的哈希碰撞。
 */
function extractPostDataForHash(uploadData: BeforeRequestDetails['uploadData']): string | undefined {
  if (uploadData === undefined || uploadData.length === 0) return undefined
  let totalBytes = 0
  let hasNonBytes = false
  for (const part of uploadData) {
    if (part.bytes !== undefined && part.bytes.byteLength > 0) {
      totalBytes += part.bytes.byteLength
    } else if (typeof part.file === 'string' && part.file !== '') {
      hasNonBytes = true
    } else if (typeof part.blobUUID === 'string' && part.blobUUID !== '') {
      hasNonBytes = true
    }
  }
  if (totalBytes === 0 && !hasNonBytes) return undefined

  if (!hasNonBytes && totalBytes <= INLINE_UPLOAD_HASH_THRESHOLD_BYTES) {
    const buffers: Buffer[] = []
    for (const part of uploadData) {
      if (part.bytes !== undefined && part.bytes.byteLength > 0) {
        buffers.push(Buffer.from(part.bytes.buffer, part.bytes.byteOffset, part.bytes.byteLength))
      }
    }
    return Buffer.concat(buffers).toString('utf8')
  }

  const hash = createHash('sha256')
  for (const part of uploadData) {
    if (part.bytes !== undefined && part.bytes.byteLength > 0) {
      hash.update('B:').update(String(part.bytes.byteLength)).update(':')
      hash.update(part.bytes)
      hash.update('\0')
    } else if (typeof part.file === 'string' && part.file !== '') {
      hash.update('F:').update(part.file).update('\0')
    } else if (typeof part.blobUUID === 'string' && part.blobUUID !== '') {
      hash.update('U:').update(part.blobUUID).update('\0')
    }
  }
  return `__upload_sha256__:${totalBytes}:${hash.digest('hex')}`
}

function normalizeWebSocketUrl(
  rawUrl: string,
): { origin: string; path: string; pathNormalizationUnsafe: boolean } | null {
  const httpEquiv = /^wss:\/\//i.test(rawUrl)
    ? `https://${rawUrl.slice(6)}`
    : /^ws:\/\//i.test(rawUrl)
      ? `http://${rawUrl.slice(5)}`
      : rawUrl
  try {
    const parsed = new URL(httpEquiv)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const pathInfo = normalizeWriteGateRequestPath(parsed.pathname)
    return {
      origin: parsed.origin.toLowerCase(),
      path: pathInfo.path,
      pathNormalizationUnsafe: pathInfo.unsafe,
    }
  } catch {
    return null
  }
}

function deterministicGateFingerprint(normalized: NormalizedRequest): string {
  return `gate_${normalized.method}_${normalized.origin}_${normalized.path}_${normalized.bodyHash.slice(0, 16)}`
}

export function createWriteGateController(ctx: Context, gatePending: GatePending): WriteGateController {
  const fallbackLocks = new EntityWriteLockRegistry()
  const passRegistry = new WriteGatePassRegistry()
  const inFlightLocks = new Map<number, InFlightLockEntry>()
  let syntheticReqSeq = 0

  const sweepExpiredInFlightLocks = (now: number): void => {
    for (const [reqId, entry] of [...inFlightLocks.entries()]) {
      if (entry.expiresAt > now) continue
      inFlightLocks.delete(reqId)
      entry.lock.release()
      ctx.core.onAudit({
        type: 'write_gate_lock_expired',
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        capability: entry.capability,
        confirmationId: entry.confirmationId,
      })
    }
  }

  const releaseInFlightLocksForTab = (tabId: string): void => {
    for (const [reqId, entry] of [...inFlightLocks.entries()]) {
      if (entry.tabId !== tabId) continue
      inFlightLocks.delete(reqId)
      entry.lock.release()
      ctx.core.onAudit({
        type: 'write_gate_lock_reclaimed',
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        capability: entry.capability,
        confirmationId: entry.confirmationId,
      })
    }
  }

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
    sweepExpiredInFlightLocks(now)

    // 路径规范化异常（双编码 / %00 / %2f / %5c / 非法 % 转义）：一律 fail-closed 拦截且不放行凭证
    if (normalized.pathNormalizationUnsafe === true) {
      ctx.core.onAudit({
        type: 'write_gate_handler_error',
        tabId,
        sessionId,
        capability: rule.capability,
        isWorker,
        message: 'path_normalization_unsafe',
      })
      return { cancel: true }
    }

    // 1. 先查匹配的一次性放行凭证（严格绑定 clientId + sessionId + tabId + capability + method + origin + path + bodyHash）
    const matchedPass = passRegistry.peek({
      clientId,
      sessionId,
      tabId,
      capability: rule.capability,
      method: normalized.method,
      origin: normalized.origin,
      path: normalized.path,
      bodyHash: normalized.bodyHash,
      now,
    })
    if (matchedPass !== null) {
      // 若底层未提供可回调释放的 numericRequestId，fail-closed 拦截，防止 60s 幽灵写锁泄漏
      if (numericRequestId === undefined) {
        ctx.core.onAudit({
          type: 'write_gate_handler_error',
          tabId,
          sessionId,
          capability: rule.capability,
          isWorker,
          message: 'missing_request_id_for_lock_release',
        })
        return { cancel: true }
      }
      // 放行消费瞬间复验 requiresWatch（防止批准时在场、重试瞬间切走窗口/最小化绕过 S12）
      if (rule.requiresWatch === true && !isTabOrSessionActivelyWatched(ctx, sessionId, tabId)) {
        ctx.core.onAudit({
          type: 'write_gate_watch_required',
          tabId,
          sessionId,
          capability: rule.capability,
          confirmationId: matchedPass.confirmationId,
          reason: WATCH_REQUIRED_REASON,
        })
        return { cancel: true }
      }
      // 先抢占实体互斥写锁，锁竞争失败时保留用户已批准凭证不误销毁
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
      // 锁到手后再原子消费凭证（防并发消费同一 passId）
      const consumedPass = passRegistry.consumeById(matchedPass.passId, now)
      if (consumedPass === null) {
        writeLock.release()
        return { cancel: true }
      }
      const previous = inFlightLocks.get(numericRequestId)
      previous?.lock.release()
      inFlightLocks.set(numericRequestId, {
        lock: writeLock,
        tabId,
        sessionId,
        clientId,
        capability: rule.capability,
        confirmationId: consumedPass.confirmationId,
        expiresAt: now + DEFAULT_ENTITY_WRITE_LOCK_TTL_MS,
      })
      ctx.core.onAudit({
        type: 'write_gate_pass_consumed',
        tabId,
        sessionId,
        clientId,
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

    // 3. 快速取消本次请求并生成/复用 gate_request 确认卡（零网络线程阻塞，使用稳定指纹保证重试正确去重）
    const cause = getCurrentCause() ?? newRootCause()
    const dedupRequestId = deterministicGateFingerprint(normalized)
    const gate = {
      requestId: dedupRequestId,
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
        clientId,
        requestId,
        capability: rule.capability,
        method: normalized.method,
        origin: normalized.origin,
        path: normalized.path,
        bodyHash: normalized.bodyHash,
        originAuditId: duplicate.originAuditId,
      })
      ctx.core.onAudit({
        type: 'write_gate_reused',
        tabId,
        sessionId,
        clientId,
        capability: rule.capability,
        confirmationId: duplicate.id,
        isWorker,
      })
      ctx.windowManager.broadcastAll()
      return { cancel: true }
    }

    const watchMissing = rule.requiresWatch === true && !isTabOrSessionActivelyWatched(ctx, sessionId, tabId)
    let originAuditId: string
    try {
      originAuditId = ctx.core.auditLog.appendIntent({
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
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.core.controlGate?.recordResultUnknown?.({
        clientId,
        tabId,
        capability: rule.capability,
        reason: message,
      })
      ctx.core.onAudit({
        type: 'write_gate_handler_error',
        tabId,
        sessionId,
        capability: rule.capability,
        message,
      })
      return { cancel: true }
    }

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
        ctx.core.controlGate?.recordResultUnknown?.({
          clientId,
          tabId,
          capability: rule.capability,
          reason: message,
        })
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
      clientId,
      requestId,
      capability: rule.capability,
      method: normalized.method,
      origin: normalized.origin,
      path: normalized.path,
      bodyHash: normalized.bodyHash,
      originAuditId: created.record.originAuditId,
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
      clientId,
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
          clientId: owner.clientId,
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
          ...(wsParsed.pathNormalizationUnsafe ? { pathNormalizationUnsafe: true } : {}),
        },
      })
      if (verdict.cancel) {
        ctx.core.onAudit({
          type: 'write_gate_ws_blocked',
          tabId: owner.tabId,
          sessionId,
          clientId: owner.clientId,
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

  const handleRequestSettled = (details: { id: number }, isError = false): void => {
    const entry = inFlightLocks.get(details.id)
    if (entry === undefined) return
    inFlightLocks.delete(details.id)
    entry.lock.release()
    ctx.core.onAudit({
      type: 'write_gate_request_completed',
      tabId: entry.tabId,
      sessionId: entry.sessionId,
      clientId: entry.clientId,
      capability: entry.capability,
      confirmationId: entry.confirmationId,
      isError,
    })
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
      clientId: pending.clientId,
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
      clientId: pending.clientId,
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
    sweep: () => {
      sweepExpiredInFlightLocks(ctx.core.clock?.now?.() ?? Date.now())
      sweepGateCardsImpl(ctx, gatePending, passRegistry)
    },
    supersedeForTab: (tabId) => {
      releaseInFlightLocksForTab(tabId)
      supersedeGateCardsForTabImpl(ctx, gatePending, passRegistry, tabId)
    },
    handleGatedRequest,
  }

  const dispose = (): void => {
    for (const entry of inFlightLocks.values()) entry.lock.release()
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
