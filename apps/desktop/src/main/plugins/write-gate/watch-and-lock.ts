/**
 * S12 写端点闸门在场观看（watch-mode）检测、会话/业务实体互斥写锁与确认卡生命周期清理辅助。
 *
 * 零横向插件 import：直接经 `ctx.windowManager` 与 `ctx.core.store.getSetting('pkg.entityBindings')`
 * 读取可见窗口激活态/镜像态及实体会话关联表。
 */
import type { Context } from '../../bedrock/api'
import type { ConfirmationRecord } from '@ginko/browser-core'
import {
  appendConfirmationResolution,
  assertWriteWatchSatisfied,
  EntityWriteLockRegistry,
  getCurrentCause,
  type EntityWriteLockHandle,
  type WriteGatePassRegistry,
} from '@ginko/control-plane'

export type GatePendingEntry = {
  tabId: string
  sessionId: string
  requestId: string
  capability: string
  method: string
  origin: string
  path: string
  bodyHash: string
}

export type GatePending = Map<string, GatePendingEntry>

const PKG_ENTITY_BINDINGS_KEY = 'pkg.entityBindings'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 判定目标会话/标签当前是否处于人类在场观看态（S12 `watch`）：
 * 1) 任意未隐藏到托盘的可见窗口正处于 `browse` 模式且展示该 `sessionId` 的当前激活 `tabId`；或
 * 2) 任意未隐藏到托盘的可见窗口正在对该后台 OSR `tabId` 执行实时镜像（`mirroringTabId`）。
 */
export function isTabOrSessionActivelyWatched(ctx: Context, sessionId: string, tabId?: string): boolean {
  const windows = ctx.windowManager?.windows
  if (windows === undefined) return false
  for (const win of windows.values()) {
    if (win.hiddenByClose) continue
    if (tabId !== undefined && ctx.windowManager.mirroringTabId?.(win.host.windowId) === tabId) {
      return true
    }
    if (win.viewMode?.kind === 'browse' && win.sessionId === sessionId) {
      if (tabId === undefined) return true
      const activeTarget = ctx.windowManager.windowActiveTarget?.(win.host.windowId)
      if (activeTarget?.tabId === tabId) return true
    }
  }
  return false
}

/** 从 `app_settings['pkg.entityBindings']` 反查指定 `sessionId` 关联的全部 `entityRef`（跨主会话与关联会话共享写锁）。 */
export function resolveBoundEntityRefsForSession(ctx: Context, sessionId: string): string[] {
  const raw = ctx.core.store?.getSetting?.(PKG_ENTITY_BINDINGS_KEY)
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const entityRef = typeof item['entityRef'] === 'string' ? item['entityRef'].trim() : ''
    if (entityRef === '') continue
    const primary = typeof item['primarySessionId'] === 'string' ? item['primarySessionId'].trim() : ''
    const sessions = Array.isArray(item['sessionIds'])
      ? item['sessionIds'].filter((s): s is string => typeof s === 'string')
      : []
    if (primary === sessionId || sessions.includes(sessionId)) {
      out.push(entityRef)
    }
  }
  return out
}

export function getSharedWriteLockRegistry(ctx: Context, fallback: EntityWriteLockRegistry): EntityWriteLockRegistry {
  return ctx.core.controlGate?.writeLocks ?? fallback
}

export function acquireGateWriteLock(
  ctx: Context,
  fallback: EntityWriteLockRegistry,
  sessionId: string,
  capability: string,
  clientId: string,
): EntityWriteLockHandle {
  const registry = getSharedWriteLockRegistry(ctx, fallback)
  const extraEntityRefs = resolveBoundEntityRefsForSession(ctx, sessionId)
  const now = ctx.core.clock?.now?.() ?? Date.now()
  return registry.acquireOrThrow(
    {
      sessionId,
      ...(extraEntityRefs.length > 0 ? { extraEntityRefs } : {}),
    },
    { capability, holderId: clientId, now },
  )
}

export function assertGateApprovalWatched(
  ctx: Context,
  requiresWatch: boolean | undefined,
  sessionId: string,
  tabId: string,
): void {
  if (requiresWatch !== true) return
  assertWriteWatchSatisfied(isTabOrSessionActivelyWatched(ctx, sessionId, tabId), { sessionId, tabId })
}

export function sweepGateCardsImpl(ctx: Context, gatePending: GatePending, passRegistry: WriteGatePassRegistry): void {
  const now = ctx.core.clock.now()
  passRegistry.sweep(now)
  const expired: Array<{ record: ConfirmationRecord; traceId?: string }> = []
  for (const [confirmationId] of [...gatePending.entries()]) {
    const record = ctx.core.confirmations.get(confirmationId)
    const stale =
      record === null || record.status === 'expired' || record.status === 'rejected' || record.status === 'superseded'
    const timedOut = record !== null && record.expiresAt <= now
    if (!stale && !timedOut) continue
    if (record !== null && timedOut && record.status === 'pending') {
      const traceId = ctx.core.confirmations.traceIdOf(confirmationId)
      expired.push(traceId !== undefined ? { record, traceId } : { record })
    }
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

export function supersedeGateCardsForTabImpl(
  ctx: Context,
  gatePending: GatePending,
  passRegistry: WriteGatePassRegistry,
  tabId: string,
): void {
  passRegistry.revokeForTab(tabId)
  for (const [confirmationId, pending] of [...gatePending.entries()]) {
    if (pending.tabId !== tabId) continue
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
