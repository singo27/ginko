/**
 * 确认卡：列表（先扫闸门卡）、批准 / 拒绝 / 状态查询。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError, type ConfirmationRecord, type ErrorCode } from '@ginko/browser-core'
import { appendConfirmationResolution, getCurrentCause, isCompanionPairing } from '@ginko/control-plane'

export async function listConfirmations(ctx: Context): Promise<{
  confirmations: import('@ginko/desktop-contracts').ConfirmationSummary[]
}> {
  ctx.writeGateSource.sweepCards()
  const confirmations = ctx.core.confirmations.listPending().map((record: ConfirmationRecord) => {
    const pairing = ctx.core.pairing.get(record.clientId)
    return ctx.core.confirmations.toSummary(record, pairing?.displayName ?? record.clientId)
  })
  return { confirmations }
}

export async function approveConfirmation(
  ctx: Context,
  confirmationId: string,
  mode: 'once' | 'day' | 'forever',
): Promise<{ ok: true }> {
  const record = ctx.core.confirmations.get(confirmationId)
  if (record !== null && record.mode === 'gate_request' && !ctx.writeGateSource.hasPendingCard(confirmationId)) {
    const superseded = ctx.core.confirmations.supersede(confirmationId, { skipAudit: true })
    if (superseded && record.originAuditId !== '') {
      appendConfirmationResolution(
        ctx.core.auditLog,
        record,
        { resultCode: 'CONFIRMATION_EXPIRED', resultState: 'superseded' },
        getCurrentCause(),
      )
    }
    ctx.windowManager.broadcastAll()
    throw new GinkoError('STAGE_UNAVAILABLE', '该写请求已随标签状态变化取消，请让客户端重新发起')
  }
  const approveResult = ctx.core.confirmations.approve(confirmationId, mode)
  if (record !== null && approveResult.grantId !== undefined) {
    ctx.core.onAudit({
      type: 'grant_persisted',
      clientId: record.clientId,
      capability: record.capability,
      mode,
      grantId: approveResult.grantId,
    })
  }
  if (record !== null && record.mode === 'gate_request' && mode === 'once') {
    let approved: boolean
    try {
      approved = ctx.writeGateSource.approveCard(confirmationId)
    } catch (error) {
      if (error instanceof GinkoError && error.code === 'PRESENCE_REQUIRED') {
        // 严格 CAS 回退 approved_once -> pending，避免覆盖并发状态变迁
        ctx.core.store?.transitionConfirmationStatus?.(
          { ...record, status: 'pending', resolvedAt: null },
          'approved_once',
        )
      }
      throw error
    }
    if (!approved) {
      // 挂起请求消失导致核销失败：禁止滞留在 approved_once 或返回 ok: true（CP-C11）。
      ctx.core.confirmations.supersede(confirmationId, { skipAudit: true })
      appendConfirmationResolution(
        ctx.core.auditLog,
        record,
        { resultCode: 'CONFIRMATION_EXPIRED', resultState: 'failed' },
        getCurrentCause(),
      )
      ctx.windowManager.broadcastAll()
      throw new GinkoError('STAGE_UNAVAILABLE', '该写请求已随标签状态变化取消，请让客户端重新发起')
    }
    ctx.core.confirmations.finishConsume(confirmationId)
    appendConfirmationResolution(
      ctx.core.auditLog,
      record,
      { resultCode: 'OK', resultState: 'pass_issued' },
      getCurrentCause(),
    )
  } else if (record !== null && (record.capability === 'grant_request' || approveResult.status === 'approved_grant')) {
    appendConfirmationResolution(
      ctx.core.auditLog,
      record,
      { resultCode: 'OK', resultState: 'succeeded' },
      getCurrentCause(),
    )
  }
  ctx.core.onAudit({ type: 'confirmation_approved', confirmationId, mode })
  ctx.windowManager.broadcastAll()
  return { ok: true }
}

export async function rejectConfirmation(ctx: Context, confirmationId: string): Promise<{ ok: true }> {
  const record = ctx.core.confirmations.get(confirmationId)
  ctx.core.confirmations.reject(confirmationId)
  if (record !== null && record.mode === 'gate_request') ctx.writeGateSource.denyCard(confirmationId)
  if (record !== null && record.originAuditId !== '') {
    appendConfirmationResolution(
      ctx.core.auditLog,
      record,
      { resultCode: 'GRANT_DENIED', resultState: 'cancelled' },
      getCurrentCause(),
    )
  }
  ctx.core.onAudit({ type: 'confirmation_rejected', confirmationId })
  ctx.windowManager.broadcastAll()
  return { ok: true }
}

export function confirmationStatus(
  ctx: Context,
  clientId: string,
  confirmationId: string,
): import('@ginko/desktop-contracts').CommandOutput<'confirmation_status'> {
  ctx.core.confirmations.expireStale()
  const record = ctx.core.confirmations.get(confirmationId)
  if (record === null || record.clientId !== clientId) {
    throw new GinkoError('NOT_FOUND', `确认卡不存在：${confirmationId}`)
  }
  const result: import('@ginko/desktop-contracts').CommandOutput<'confirmation_status'> = { status: record.status }
  if (record.resultingGrantId !== null) result.resultingGrantId = record.resultingGrantId
  if (record.status === 'rejected') result.errorCode = 'GRANT_DENIED'
  if (record.status === 'expired' || record.status === 'superseded') result.errorCode = 'CONFIRMATION_EXPIRED'
  return result
}

/**
 * 服务端续跑：直接按服务端冻结参数消费已批准确认卡，无需 LLM 逐字复述原 JSON。
 * 全程复走 `ControlGate.execute`，不绕过 CAS / requiresWatch / EntityWriteLock / result_unknown / 审计闭合。
 */
export async function executeConfirmation(
  ctx: Context,
  clientId: string,
  confirmationId: string,
  signal?: AbortSignal,
): Promise<import('@ginko/desktop-contracts').CommandOutput<'confirmation_execute'>> {
  ctx.core.confirmations.expireStale()
  const record = ctx.core.confirmations.get(confirmationId)
  if (record === null || record.clientId !== clientId) {
    throw new GinkoError('NOT_FOUND', `确认卡不存在：${confirmationId}`)
  }
  if (record.mode === 'gate_request') {
    throw new GinkoError('INVALID_INPUT', '网络写端点闸门卡批准后已发放一次性放行凭证，请重试触发对应页面操作')
  }
  if (record.status === 'pending') {
    throw new GinkoError('CONFIRMATION_REQUIRED', '确认卡尚未被人批准，请等待用户在收件箱批复', {
      confirmationId,
      cardStatus: record.status,
    })
  }
  if (record.status === 'rejected') {
    throw new GinkoError('GRANT_DENIED', '用户已拒绝该确认卡', { confirmationId })
  }
  if (record.status === 'expired' || record.status === 'superseded') {
    throw new GinkoError('CONFIRMATION_EXPIRED', '确认卡已过期或失效', { confirmationId })
  }
  if (record.status === 'consumed' || record.status === 'consuming') {
    throw new GinkoError('CONFIRMATION_ALREADY_CONSUMED', '确认卡已被消费', { confirmationId })
  }

  const pairing = ctx.core.pairing.get(clientId)
  const caller = {
    kind: 'client' as const,
    clientId,
    displayName: pairing?.displayName ?? clientId,
    clientRole: isCompanionPairing(pairing) ? ('companion' as const) : ('external' as const),
  }

  if (record.status === 'approved_grant') {
    if (record.expiresAt <= ctx.core.clock.now()) {
      ctx.core.confirmations.consumeGrantContinuation(confirmationId)
      throw new GinkoError('CONFIRMATION_EXPIRED', '该确认卡的续跑上下文已过期，请直接调用原工具', {
        confirmationId,
      })
    }
    if (record.capability === 'grant_request') {
      return {
        ok: true,
        capability: 'grant_request',
        result: { status: 'approved_grant', resultingGrantId: record.resultingGrantId },
      }
    }
    const frozenGrant = ctx.core.confirmations.consumeGrantContinuation(confirmationId)
    if (frozenGrant === null) {
      throw new GinkoError('CONFIRMATION_ALREADY_CONSUMED', '该确认卡的续跑上下文已消费或失效，请直接调用原工具', {
        confirmationId,
      })
    }
    const execRes = await ctx.core.controlGate.execute({
      caller,
      capabilityId: frozenGrant.capability,
      rawInput: frozenGrant.args,
      ...(signal !== undefined ? { signal } : {}),
    })
    if (!execRes.ok) {
      throw new GinkoError(execRes.error.code as ErrorCode, execRes.error.message, execRes.error.details)
    }
    return { ok: true, capability: frozenGrant.capability, result: execRes.data }
  }

  // status === 'approved_once'
  const frozen = ctx.core.confirmations.getFrozenCall(confirmationId)
  if (frozen === null) {
    throw new GinkoError('CONFIRMATION_EXPIRED', '确认卡冻结上下文已丢失（可能主进程已重启）', { confirmationId })
  }
  const execRes = await ctx.core.controlGate.execute({
    caller,
    capabilityId: frozen.capability,
    rawInput: frozen.args,
    confirmationId,
    ...(signal !== undefined ? { signal } : {}),
  })
  if (!execRes.ok) {
    throw new GinkoError(execRes.error.code as ErrorCode, execRes.error.message, execRes.error.details)
  }
  return { ok: true, capability: frozen.capability, result: execRes.data }
}
