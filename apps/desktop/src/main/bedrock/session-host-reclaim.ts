/**
 * Bedrock 紧急收回 / 物理接管 / 拦截层（I4：同 tick 同步吊销，不绕行插件能力）。
 */
import type { Context } from './container'
import { GinkoError } from '@ginko/browser-core'
import { setBaseFocus } from '../window-focus'
import { releaseParkedHumanTab, stuckSetFor, takeOverTab } from './session-host-takeover'
import type { SessionHostService } from './types'

export { attachShieldFor, handleActiveTabChanged, handleShieldInput, pushShieldState } from './session-host-shield'
export { takeOverTab }

const inFlightReclaims = new WeakMap<SessionHostService, Map<string, Promise<{ ok: true }>>>()

function inFlightMapFor(host: SessionHostService): Map<string, Promise<{ ok: true }>> {
  let map = inFlightReclaims.get(host)
  if (map === undefined) {
    map = new Map()
    inFlightReclaims.set(host, map)
  }
  return map
}

function lockAgentsOnAuditFailure(ctx: Context, capability: string, originAuditId: string, reason: string): void {
  ctx.core.auditLog.markResultUnknown(originAuditId, reason)
  if (typeof ctx.core.controlGate?.recordResultUnknown === 'function') {
    ctx.core.controlGate.recordResultUnknown({
      clientId: '*',
      tabId: null,
      capability,
      reason,
    })
    return
  }
  const targetWin = ctx.windowManager.focusedWindowId?.() ?? ctx.windowManager.listWindowIds?.()[0] ?? null
  if (targetWin !== null) {
    ctx.windowManager.notices?.raise?.(targetWin, {
      severity: 'error',
      message: `审计落盘失败（${capability}），已放行人类收回并停止客户端自动重试`,
      ttlMs: 0,
    })
  }
}

export async function reclaimTab(
  host: SessionHostService,
  ctx: Context,
  windowId: string,
  tabId: string,
  reason: 'human_input' | 'shortcut' | 'menu' | 'client_release' | 'window_close',
): Promise<{ ok: true }> {
  void windowId
  const inFlight = inFlightMapFor(host)
  const existing = inFlight.get(tabId)
  if (existing !== undefined) return existing
  const stuck = stuckSetFor(host)
  const found = host.requireFoundTab(tabId)
  const record = host.tabs.get(tabId)
  const lend = record.lend
  if (stuck.has(tabId) && (lend === undefined || lend.status === 'reclaiming')) {
    stuck.delete(tabId)
    host.tabGuard.disposeTab(tabId)
    releaseParkedHumanTab(host, record.sessionId, tabId)
    if (lend?.status === 'reclaiming') host.tabs.finishReclaim(tabId)
    ctx.core.onAudit({ type: 'reclaim_done', tabId, forced: true })
    ctx.windowManager.broadcastAll()
    return { ok: true }
  }
  if (lend !== undefined && lend.status === 'reclaiming') return { ok: true }
  if (lend === undefined || (lend.status !== 'active' && lend.status !== 'suspended')) {
    throw new GinkoError('INVALID_INPUT', `当前借出状态不可收回：${lend?.status ?? 'none'}`)
  }
  const task = (async (): Promise<{ ok: true }> => {
    // I4 绝对最高优先级：先无条件同步收回人类控制权（吊销租约、停受控策略、排空在途 Agent 写、摘盾牌、归还焦点），
    // 再尝试记审计；磁盘满/审计故障绝不可阻断人类收回，仅触发告警并熔断后续 Agent 自动调用。
    host.tabs.beginReclaim(tabId)
    void host.setControlledPolicy(tabId, false)
    const cdp = host.tabGuard.cdp(tabId)
    cdp?.beginDrain()
    ctx.writeGateSource.supersedeForTab(tabId)
    const showingId = ctx.windowManager.windowIdShowingSession(record.sessionId)
    if (showingId !== null) {
      const showingState = ctx.windowManager.windows.get(showingId)
      if (showingState !== undefined) {
        showingState.host.detachShield()
        if (showingState.record !== undefined) setBaseFocus(showingState, 'page')
      }
    }
    try {
      found.runtime.webContentsFor(tabId).focus()
    } catch {
      // 标签可能已不在窗口内
    }

    let reclaimAuditId: string | null = null
    const pendingWait = cdp !== undefined ? host.tabGuard.waitForPendingWrites(cdp) : null
    pendingWait?.catch(() => undefined)
    // 先把收回后的状态同步给壳层并立即启动在途写排空，再在微任务边界异步记录审计；审计失败绝不阻断人类收回，并立即锁死后续 Agent 调用。
    ctx.windowManager.broadcastAll()
    await Promise.resolve()
    try {
      const intentInput = {
        clientId: 'human',
        capability: 'tab_reclaim',
        tier: 'system' as const,
        tabId,
        sessionId: record.sessionId,
        paramsRedacted: { reason },
        authBasis: 'human' as const,
      }
      const intentLine =
        typeof ctx.core.auditLog.appendIntentAsync === 'function'
          ? await ctx.core.auditLog.appendIntentAsync(intentInput)
          : ctx.core.auditLog.appendIntent(intentInput)
      reclaimAuditId = intentLine.auditId
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      ctx.core.onWarning('紧急收回审计 intent 落盘失败（已放行人类收回并熔断后续 Agent 调用）', {
        tabId,
        reason,
        error: errMsg,
      })
      lockAgentsOnAuditFailure(ctx, 'tab_reclaim', `reclaim_intent_${tabId}`, errMsg)
    }

    ctx.core.onAudit({ type: 'reclaim_intent', tabId, reason })
    let settled = true
    let resultCode = 'OK'
    let resultState: 'succeeded' | 'failed' = 'succeeded'
    try {
      if (cdp !== undefined && pendingWait !== null) {
        settled = await pendingWait
        if (settled) {
          stuck.delete(tabId)
          host.tabGuard.disposeTab(tabId)
        } else {
          resultCode = 'STAGE_UNAVAILABLE'
          resultState = 'failed'
          stuck.add(tabId)
          // 盾牌已摘除、控制权已归还人类：立刻解除 Fetch 拦截放行人类后续正常流量，仅保留旧挂起写追踪。
          cdp.releaseHumanTrafficOnStuck?.()
          ctx.core.onWarning('收回第二段超时：已解除 Fetch 拦截放行人类流量并进入 reclaim_stuck', {
            tabId,
            pendingWrites: cdp.pendingWriteCount,
          })
          ctx.core.onAudit({ type: 'reclaim_stuck', tabId })
        }
      }
      if (settled) {
        if (host.tabs.has(tabId)) {
          releaseParkedHumanTab(host, record.sessionId, tabId)
          host.tabs.finishReclaim(tabId)
        }
        ctx.core.onAudit({ type: 'reclaim_done', tabId })
      }
      return { ok: true }
    } catch (error) {
      resultCode = error instanceof GinkoError ? error.code : 'STAGE_UNAVAILABLE'
      resultState = 'failed'
      throw error
    } finally {
      if (reclaimAuditId !== null) {
        try {
          ctx.core.auditLog.appendResult({
            originAuditId: reclaimAuditId,
            clientId: 'human',
            capability: 'tab_reclaim',
            tier: 'system',
            tabId,
            sessionId: record.sessionId,
            resultCode,
            resultState,
          })
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error)
          lockAgentsOnAuditFailure(ctx, 'tab_reclaim', reclaimAuditId, errMsg)
        }
      }
      ctx.windowManager.broadcastAll()
    }
  })()
  inFlight.set(tabId, task)
  try {
    return await task
  } finally {
    inFlight.delete(tabId)
  }
}

export function reclaimFocusedWindowTab(
  host: SessionHostService,
  ctx: Context,
  reason: 'shortcut' | 'menu' = 'shortcut',
): void {
  const windowId = ctx.windowManager.focusedWindowId()
  if (windowId === null) return
  // B5 / A3：紧急收回路径零 optional 插件依赖，直接 O(1) 读取窗口当前激活标签。
  const state = ctx.windowManager.windows.get(windowId)
  if (state === undefined || state.sessionId === null) return
  const activeEntry = host.sessionRuntime.get(state.sessionId)?.getActiveEntry()
  if (activeEntry === null || activeEntry === undefined) return
  let record
  try {
    record = host.tabs.get(activeEntry.tabId)
  } catch {
    return
  }
  if (record.owner !== 'human') {
    void host.takeOverTab(windowId, activeEntry.tabId).catch((error: unknown) => {
      ctx.windowManager.reportError(windowId, error)
    })
    return
  }
  const status = record.lend?.status
  if (
    status !== 'active' &&
    status !== 'suspended' &&
    status !== 'reclaiming' &&
    !stuckSetFor(host).has(activeEntry.tabId)
  ) {
    return
  }
  void host.reclaimTab(windowId, activeEntry.tabId, reason).catch((error: unknown) => {
    ctx.windowManager.reportError(windowId, error)
  })
}

export function cleanupExpiredLend(
  host: SessionHostService,
  ctx: Context,
  tab: { tabId: string; sessionId: string },
): void {
  const { tabId, sessionId } = tab
  void host.setControlledPolicy(tabId, false)
  ctx.writeGateSource.supersedeForTab(tabId)
  releaseParkedHumanTab(host, sessionId, tabId)
  const showingId = ctx.windowManager.windowIdShowingSession(sessionId)
  if (showingId !== null) {
    const win = ctx.windowManager.windows.get(showingId)
    if (win?.host.shieldTab === tabId) win.host.detachShield()
    if (win?.record !== undefined) setBaseFocus(win, 'page')
  }
  const cdp = host.tabGuard.cdp(tabId)
  if (cdp === undefined) {
    ctx.windowManager.broadcastAll()
    return
  }
  cdp.beginDrain()
  if (cdp.pendingWriteCount === 0) {
    stuckSetFor(host).delete(tabId)
    host.tabGuard.disposeTab(tabId)
    ctx.windowManager.broadcastAll()
    return
  }
  ctx.windowManager.broadcastAll()
  void host.tabGuard.waitForPendingWrites(cdp).then((settled) => {
    if (host.tabGuard.cdp(tabId) !== cdp) return
    const current = host.tabs.has(tabId) ? host.tabs.get(tabId) : null
    if (current?.lend?.status === 'active') return
    if (settled) {
      stuckSetFor(host).delete(tabId)
      host.tabGuard.disposeTab(tabId)
    } else {
      stuckSetFor(host).add(tabId)
      cdp.releaseHumanTrafficOnStuck?.()
      ctx.core.onWarning('借出宽限到期结清挂起写请求超时：已解除 Fetch 拦截放行人类流量并进入 reclaim_stuck', {
        tabId,
        pendingWrites: cdp.pendingWriteCount,
      })
      ctx.core.onAudit({ type: 'reclaim_stuck', tabId })
    }
  })
}
