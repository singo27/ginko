/**
 * 确认卡：列表（先扫闸门卡）、批准 / 拒绝 / 状态查询。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError, type ConfirmationRecord } from '@ginko/browser-core'
import { appendConfirmationResolution, getCurrentCause } from '@ginko/control-plane'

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
        ctx.core.store?.updateConfirmation?.({ ...record, status: 'pending', resolvedAt: null })
      }
      throw error
    }
    if (!approved) {
      // CDP 断连 / 挂起请求消失导致核销失败：禁止滞留在 approved_once 或返回 ok: true（CP-C11）。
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
      { resultCode: 'OK', resultState: 'succeeded' },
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
