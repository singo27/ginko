/**
 * Bedrock 紧急收回 / 物理接管 / 拦截层（I4：同 tick 同步吊销，不绕行插件能力）。
 */
import type { Context } from '@ginko/cordis'
import { GinkoError } from '@ginko/browser-core'
import { getCurrentCause } from '@ginko/control-plane'
import { setBaseFocus } from '../window-focus'
import type { SessionHostService } from './types'

export { attachShieldFor, handleActiveTabChanged, handleShieldInput, pushShieldState } from './session-host-shield'

const inFlightReclaims = new WeakMap<SessionHostService, Map<string, Promise<{ ok: true }>>>()
const inFlightTakeOvers = new WeakMap<SessionHostService, Map<string, Promise<{ ok: true; newTabId: string | null }>>>()
const reclaimStuckTabs = new WeakMap<SessionHostService, Set<string>>()

function inFlightMapFor(host: SessionHostService): Map<string, Promise<{ ok: true }>> {
  let map = inFlightReclaims.get(host)
  if (map === undefined) {
    map = new Map()
    inFlightReclaims.set(host, map)
  }
  return map
}

function inFlightTakeOverMapFor(host: SessionHostService): Map<string, Promise<{ ok: true; newTabId: string | null }>> {
  let map = inFlightTakeOvers.get(host)
  if (map === undefined) {
    map = new Map()
    inFlightTakeOvers.set(host, map)
  }
  return map
}

function stuckSetFor(host: SessionHostService): Set<string> {
  let set = reclaimStuckTabs.get(host)
  if (set === undefined) {
    set = new Set()
    reclaimStuckTabs.set(host, set)
  }
  return set
}

function releaseParkedHumanTab(host: SessionHostService, sessionId: string, tabId: string): void {
  const entry = host.sessionRuntime.get(sessionId)?.peekEntry?.(tabId)
  if (entry?.view == null || !host.tabs.has(tabId)) return
  if (host.tabs.get(tabId).mount === 'parked_keepalive') {
    host.keepalive?.unpark(entry.view)
    entry.view.webContents.setBackgroundThrottling?.(true)
    host.tabs.setMount(tabId, 'detached_idle')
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
    const reclaimAuditId = ctx.core.auditLog.appendIntent({
      clientId: 'human',
      capability: 'tab_reclaim',
      tier: 'system',
      tabId,
      sessionId: record.sessionId,
      paramsRedacted: { reason },
      authBasis: 'human',
    }).auditId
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
    ctx.core.onAudit({ type: 'reclaim_intent', tabId, reason })
    let settled = true
    let resultCode = 'OK'
    let resultState: 'succeeded' | 'failed' = 'succeeded'
    try {
      if (cdp !== undefined) {
        settled = await host.tabGuard.waitForPendingWrites(cdp)
        if (settled) {
          stuck.delete(tabId)
          host.tabGuard.disposeTab(tabId)
        } else {
          resultCode = 'STAGE_UNAVAILABLE'
          resultState = 'failed'
          stuck.add(tabId)
          ctx.core.onWarning('收回第二段超时：保持 CDP 附加并进入 reclaim_stuck', {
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
        ctx.core.auditLog.markResultUnknown(reclaimAuditId, error instanceof Error ? error.message : String(error))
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
    const directAuditId =
      getCurrentCause()?.auditId === undefined
        ? ctx.core.auditLog.appendIntent({
            clientId: 'human',
            capability: 'tab_takeOver',
            tier: 'system',
            tabId,
            sessionId: record.sessionId,
            paramsRedacted: { render: record.render },
            authBasis: 'human',
          }).auditId
        : null
    // 第一段：同 tick 同步吊销租约、翻转 owner / 摘盾 / 退镜像，绝不先 await（I4 / B5）。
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
      ctx.windowManager.broadcastAll()
      // 第二段：有界网络结清后卸 CDP；接管 ③ 时在同一同步块成对移除注册表与 OSR 视图。
      const settled = cdp !== undefined ? await host.tabGuard.waitForPendingWrites(cdp) : true
      const stuck = stuckSetFor(host)
      if (!settled) {
        resultCode = 'STAGE_UNAVAILABLE'
        resultState = 'failed'
        if (result.convertedToHuman) {
          stuck.add(tabId)
          ctx.core.onWarning('接管结清挂起写请求超时：保持 CDP 附加并记录 reclaim_stuck', {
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
          ctx.core.auditLog.markResultUnknown(directAuditId, error instanceof Error ? error.message : String(error))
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
      ctx.core.onWarning('借出宽限到期结清挂起写请求超时：保持 CDP 附加并进入 reclaim_stuck', {
        tabId,
        pendingWrites: cdp.pendingWriteCount,
      })
      ctx.core.onAudit({ type: 'reclaim_stuck', tabId })
    }
  })
}
