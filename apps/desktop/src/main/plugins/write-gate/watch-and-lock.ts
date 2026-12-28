/**
 * S12 写端点闸门在场观看（watch-mode）检测、会话/业务实体互斥写锁与确认卡生命周期清理辅助。
 *
 * 零横向插件 import：直接经 `ctx.windowManager` 与 `ctx.core.store.getSetting('pkg.entityBindings' / 'data.bindings')`
 * 读取可见窗口激活态/镜像态及实体会话关联表。
 */
import type { Context } from '../../bedrock/api'
import {
  assertWriteWatchSatisfied,
  EntityWriteLockRegistry,
  type EntityWriteLockHandle,
  type WriteGatePassRegistry,
} from '@ginko/control-plane'

export type GatePendingEntry = {
  tabId: string
  sessionId: string
  clientId: string
  requestId: string
  capability: string
  method: string
  origin: string
  path: string
  bodyHash: string
  originAuditId: string
}

export type GatePending = Map<string, GatePendingEntry>

const PKG_ENTITY_BINDINGS_KEY = 'pkg.entityBindings'
const LEGACY_DATA_BINDINGS_KEY = 'data.bindings'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isWindowVisiblyShown(win: {
  hiddenByClose?: boolean
  host?: { window?: { isMinimized?: () => boolean; isVisible?: () => boolean } }
}): boolean {
  if (win.hiddenByClose) return false
  const nativeWin = win.host?.window
  if (nativeWin !== undefined) {
    if (typeof nativeWin.isMinimized === 'function' && nativeWin.isMinimized()) return false
    if (typeof nativeWin.isVisible === 'function' && !nativeWin.isVisible()) return false
  }
  return true
}

/**
 * 判定目标会话/标签当前是否处于人类在场观看态（S12 `watch`）：
 * 1) 任意未隐藏且未最小化的可见窗口正处于 `browse` 模式且展示该 `sessionId` 的当前激活 `tabId`；或
 * 2) 任意未隐藏且未最小化的可见窗口正在对该后台 OSR `tabId` 执行实时镜像（`mirroringTabId`）。
 */
export function isTabOrSessionActivelyWatched(ctx: Context, sessionId: string, tabId?: string): boolean {
  const windows = ctx.windowManager?.windows
  if (windows === undefined) return false
  for (const win of windows.values()) {
    if (!isWindowVisiblyShown(win)) continue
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

/**
 * 从 `app_settings['pkg.entityBindings']`（双读兼容旧 `data.bindings`）反查指定 `sessionId` 关联的全部 `entityRef`
 * （跨主会话与关联会话共享互斥写锁）。
 */
export function resolveBoundEntityRefsForSession(ctx: Context, sessionId: string): string[] {
  const out: string[] = []
  const pushUnique = (ref: string): void => {
    const trimmed = ref.trim()
    if (trimmed !== '' && !out.includes(trimmed)) out.push(trimmed)
  }

  const raw = ctx.core.store?.getSetting?.(PKG_ENTITY_BINDINGS_KEY)
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item)) continue
      const entityRef = typeof item['entityRef'] === 'string' ? item['entityRef'].trim() : ''
      if (entityRef === '') continue
      const primary = typeof item['primarySessionId'] === 'string' ? item['primarySessionId'].trim() : ''
      const sessions = Array.isArray(item['sessionIds'])
        ? item['sessionIds'].filter((s): s is string => typeof s === 'string')
        : []
      if (primary === sessionId || sessions.includes(sessionId)) {
        pushUnique(entityRef)
      }
    }
  }

  const legacyRaw = ctx.core.store?.getSetting?.(LEGACY_DATA_BINDINGS_KEY)
  if (Array.isArray(legacyRaw)) {
    for (const item of legacyRaw) {
      if (!isRecord(item)) continue
      const refCandidate =
        typeof item['entityRef'] === 'string'
          ? item['entityRef']
          : typeof item['shopId'] === 'string'
            ? item['shopId']
            : typeof item['id'] === 'string'
              ? item['id']
              : ''
      if (refCandidate.trim() === '') continue
      const mainSession = typeof item['sessionId'] === 'string' ? item['sessionId'].trim() : ''
      const adAccounts = Array.isArray(item['adAccounts']) ? item['adAccounts'] : []
      const matchesAd = adAccounts.some(
        (ad) => isRecord(ad) && typeof ad['sessionId'] === 'string' && ad['sessionId'].trim() === sessionId,
      )
      if (mainSession === sessionId || matchesAd) {
        pushUnique(refCandidate)
      }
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
  // 由 ConfirmationService.expireStale(now) 统一经 SQLite CAS 置 expired 并原子闭合全部模式（含 gate_request）的 originAuditId，
  // 杜绝竞态丢闭合或双写终态审计。
  ctx.core.confirmations.expireStale(now)
  for (const [confirmationId] of [...gatePending.entries()]) {
    const record = ctx.core.confirmations.get(confirmationId)
    if (
      record === null ||
      (record.status !== 'pending' && record.status !== 'approved_once') ||
      record.expiresAt <= now
    ) {
      gatePending.delete(confirmationId)
    }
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
    // ConfirmationService.supersede 内部已做 CAS + originAuditId 闭合
    ctx.core.confirmations.supersede(confirmationId)
  }
}
