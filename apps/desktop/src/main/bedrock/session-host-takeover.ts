/**
 * Bedrock 物理接管与收回挂起表（I4：同 tick 同步吊销租约，不绕行插件能力）。
 */
import type { Context } from './container'
import { GinkoError } from '@ginko/browser-core'
import { getCurrentCause } from '@ginko/control-plane'
import { setBaseFocus } from '../window-focus'
import type { SessionHostService } from './types'

const inFlightTakeOvers = new WeakMap<SessionHostService, Map<string, Promise<{ ok: true; newTabId: string | null }>>>()
const reclaimStuckTabs = new WeakMap<SessionHostService, Set<string>>()

function inFlightTakeOverMapFor(host: SessionHostService): Map<string, Promise<{ ok: true; newTabId: string | null }>> {
  let map = inFlightTakeOvers.get(host)
  if (map === undefined) {
    map = new Map()
    inFlightTakeOvers.set(host, map)
  }
  return map
}

export function stuckSetFor(host: SessionHostService): Set<string> {
  let set = reclaimStuckTabs.get(host)
  if (set === undefined) {
    set = new Set()
    reclaimStuckTabs.set(host, set)
  }
  return set
}

export function releaseParkedHumanTab(host: SessionHostService, sessionId: string, tabId: string): void {
  const entry = host.sessionRuntime.get(sessionId)?.peekEntry?.(tabId)
  if (entry?.view == null || !host.tabs.has(tabId)) return
  if (host.tabs.get(tabId).mount === 'parked_keepalive') {
    host.keepalive?.unpark(entry.view)
    entry.view.webContents.setBackgroundThrottling?.(true)
    host.tabs.setMount(tabId, 'detached_idle')
  }
}

function lockAgentsOnTakeOverAuditFailure(ctx: Context, originAuditId: string, reason: string): void {
  ctx.core.auditLog.markResultUnknown(originAuditId, reason)
  if (typeof ctx.core.controlGate?.recordResultUnknown === 'function') {
    ctx.core.controlGate.recordResultUnknown({
      clientId: '*',
      tabId: null,
      capability: 'tab_takeOver',
      reason,
    })
    return
  }
  const targetWin = ctx.windowManager.focusedWindowId?.() ?? ctx.windowManager.listWindowIds?.()[0] ?? null
  if (targetWin !== null) {
    ctx.windowManager.notices?.raise?.(targetWin, {
      severity: 'error',
      message: '审计落盘失败（tab_takeOver），已放行人类接管并停止客户端自动重试',
      ttlMs: 0,
    })
  }
}

export async function takeOverTab(
  host: SessionHostService,
  ctx: Context,
  windowId: string,
  tabId: string,
): Promise<{ ok: true; newTabId: string | null }> {
  const inFlight = inFlightTakeOverMapFor(host)
  const existing = inFlight.get(tabId)
  if (existing !== undefined) return existing
  const state = ctx.windowManager.requireWindow(windowId)
  const record = host.tabs.get(tabId)
  if (record.owner === 'human') throw new GinkoError('INVALID_INPUT', '该标签已经是人的标签')
  if (record.render === 'background') {
    const limit = host.tabs.limitsSnapshot.MAX_VISIBLE_TABS_PER_SESSION
    const current = host.tabs.countVisibleTabsInSession(record.sessionId)
    if (current >= limit) {
      throw new GinkoError('CAPACITY', `当前身份可见标签已达上限 ${limit}，请先关闭一个标签再接管后台标签`, {
        reason: 'visible_tab_capacity',
        sessionId: record.sessionId,
        current,
        limit,
      })
    }
  }
  const task = (async (): Promise<{ ok: true; newTabId: string | null }> => {
    const previousClientId = record.owner === 'human' ? '' : record.owner.clientId
    const needDirectAudit = getCurrentCause()?.auditId === undefined
    let directAuditId: string | null = null
    let auditIntentFailed = false

    const tryWriteTakeOverIntent = async (): Promise<void> => {
      if (!needDirectAudit || directAuditId !== null || auditIntentFailed) return
      const intentInput = {
        clientId: 'human',
        capability: 'tab_takeOver',
        tier: 'system' as const,
        tabId,
        sessionId: record.sessionId,
        paramsRedacted: { render: record.render },
        authBasis: 'human' as const,
      }
      try {
        const intentLine =
          typeof ctx.core.auditLog.appendIntentAsync === 'function'
            ? await ctx.core.auditLog.appendIntentAsync(intentInput)
            : ctx.core.auditLog.appendIntent(intentInput)
        directAuditId = intentLine.auditId
      } catch (error) {
        auditIntentFailed = true
        const errMsg = error instanceof Error ? error.message : String(error)
        ctx.core.onWarning('紧急接管审计 intent 落盘失败（已放行人类接管并熔断后续 Agent 调用）', {
          tabId,
          render: record.render,
          error: errMsg,
        })
        lockAgentsOnTakeOverAuditFailure(ctx, `takeover_intent_${tabId}`, errMsg)
      }
    }

    // 第一段（I4 最高优先级）：先无条件同 tick 同步吊销租约、翻转 owner / 摘盾 / 排空写 / 退镜像 / 归还焦点，
    // 绝不先 await 也不允许审计写盘故障阻断人类紧急接管。
    let newTabId: string | null = null
    let resultCode = 'OK'
    let resultState: 'succeeded' | 'failed' = 'succeeded'
    try {
      const runtime = host.sessionRuntime.ensure(record.sessionId)
      const entry = runtime.getEntry(tabId)
      const url = entry.url
      const result = host.tabs.takeOverByHuman(tabId)
      void host.setControlledPolicy(tabId, false)
      const cdp = host.tabGuard.cdp(tabId)
      cdp?.beginDrain()
      ctx.writeGateSource.supersedeForTab(tabId)
      const showingId = ctx.windowManager.windowIdShowingSession(record.sessionId)
      const showingState = showingId === null ? undefined : ctx.windowManager.windows.get(showingId)
      if (result.convertedToHuman) {
        entry.owner = 'human'
        runtime.registerOrder?.(record.sessionId, tabId)
        if (state.host.shieldTab === tabId) state.host.detachShield()
        if (showingState !== undefined && showingState !== state && showingState.host.shieldTab === tabId) {
          showingState.host.detachShield()
        }
        if (showingState?.record !== undefined) setBaseFocus(showingState, 'page')
        if (record.mount === 'parked_keepalive') releaseParkedHumanTab(host, record.sessionId, tabId)
        else if (entry.render === 'visible') {
          runtime.activateTab(tabId)
          try {
            const wc = runtime.webContentsFor(tabId)
            wc.setBackgroundThrottling?.(true)
            wc.focus()
          } catch {
            // 视图未挂载
          }
        }
        runtime.persistOpenTabs(record.sessionId)
      } else {
        if (runtime.mirroringTabId === tabId) runtime.stopMirror()
        newTabId = runtime.openTab(record.sessionId, url === '' ? 'about:blank' : url).tabId
        if (showingState !== undefined && typeof runtime.attachActiveToWindow === 'function') {
          host.sessionRuntime.acquireActiveView(record.sessionId, ctx.windowManager.boundHost(showingState))
        }
      }
      const pendingWait = cdp !== undefined ? host.tabGuard.waitForPendingWrites(cdp) : null
      pendingWait?.catch(() => undefined)
      ctx.windowManager.broadcastAll()
      await Promise.resolve()
      await tryWriteTakeOverIntent()

      // 第二段：有界网络结清后卸 CDP；接管 ③ 时在同一同步块成对移除注册表与 OSR 视图。
      const settled = pendingWait !== null ? await pendingWait : true
      const stuck = stuckSetFor(host)
      if (!settled) {
        resultCode = 'STAGE_UNAVAILABLE'
        resultState = 'failed'
        if (result.convertedToHuman) {
          stuck.add(tabId)
          // 盾牌已摘除、控制权已归还人类：立刻解除 Fetch 拦截放行人类后续正常流量，仅保留旧挂起写追踪。
          cdp?.releaseHumanTrafficOnStuck?.()
          ctx.core.onWarning('接管结清挂起写请求超时：已解除 Fetch 拦截放行人类流量并记录 reclaim_stuck', {
            tabId,
            pendingWrites: cdp?.pendingWriteCount ?? 0,
          })
          ctx.core.onAudit({ type: 'reclaim_stuck', tabId })
        } else {
          // ③ 必须销毁 OSR 以释放 MAX_BACKGROUND_TABS_GLOBAL，不能像 ①② 那样保持 CDP 进 reclaim_stuck。
          ctx.core.onWarning('接管后台标签结清挂起写请求超时：销毁离屏视图并释放后台配额', {
            tabId,
            pendingWrites: cdp?.pendingWriteCount ?? 0,
          })
          ctx.core.onAudit({ type: 'takeover_background_unsettled', tabId })
        }
      }
      if (!result.convertedToHuman) {
        if (settled) host.tabGuard.disposeTab(tabId)
        // 结清等待期间客户端可能并发调用 tab_close；已关闭则幂等跳过注册表删除，避免抛错中断视图清理。
        if (host.tabs.has(tabId)) {
          host.tabs.closeClientTab(tabId, previousClientId)
        }
        runtime.closeClientTabView(tabId)
        if (!settled) host.tabGuard.disposeTab(tabId)
        stuck.delete(tabId)
      } else if (settled) {
        stuck.delete(tabId)
        host.tabGuard.disposeTab(tabId)
      }
      ctx.windowManager.broadcastAll()
      return { ok: true, newTabId }
    } catch (error) {
      resultCode = error instanceof GinkoError ? error.code : 'STAGE_UNAVAILABLE'
      resultState = 'failed'
      throw error
    } finally {
      await tryWriteTakeOverIntent()
      if (directAuditId !== null) {
        try {
          ctx.core.auditLog.appendResult({
            originAuditId: directAuditId,
            clientId: 'human',
            capability: 'tab_takeOver',
            tier: 'system',
            tabId,
            sessionId: record.sessionId,
            resultCode,
            resultState,
          })
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error)
          lockAgentsOnTakeOverAuditFailure(ctx, directAuditId, errMsg)
        }
      }
    }
  })()
  inFlight.set(tabId, task)
  try {
    return await task
  } finally {
    inFlight.delete(tabId)
  }
}
