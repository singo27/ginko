/**
 * 客户端断连与重连处置（① 借出挂起/恢复、② 可见客户端标签标已断开、③ 后台 OSR 标签空闲/延迟释放）。
 *
 * 权威出处：`docs/design/01-browser/tab-model.md` §7。
 */
import type { Context } from '../../bedrock/api'
import { tryNormalizeOrigin } from '@ginko/browser-core'

export type ClientLendTracker = {
  disconnectedClients: Set<string>
  bgReleaseTimers: Map<string, { timer: ReturnType<typeof setTimeout>; clientId: string }>
  lendTtlTimers: Map<string, { timer: ReturnType<typeof setTimeout>; lendGen: number }>
}

export function createClientLendTracker(): ClientLendTracker {
  return {
    disconnectedClients: new Set(),
    bgReleaseTimers: new Map(),
    lendTtlTimers: new Map(),
  }
}

export function disposeClientLendTracker(tracker: ClientLendTracker): void {
  for (const item of tracker.bgReleaseTimers.values()) clearTimeout(item.timer)
  tracker.bgReleaseTimers.clear()
  for (const item of tracker.lendTtlTimers.values()) clearTimeout(item.timer)
  tracker.lendTtlTimers.clear()
  tracker.disconnectedClients.clear()
}

export function clearLendTtlTimer(tracker: ClientLendTracker | undefined, tabId: string): void {
  const existing = tracker?.lendTtlTimers.get(tabId)
  if (existing !== undefined) {
    clearTimeout(existing.timer)
    tracker?.lendTtlTimers.delete(tabId)
  }
}

async function releaseBackgroundClientTab(
  ctx: Context,
  runtime: { closeClientTabView(tabId: string): void },
  tabId: string,
  clientId: string,
  reason: 'disconnected_idle' | 'disconnected_after_lease' | 'disconnected_timeout',
): Promise<void> {
  if (ctx.sessionHost.tabs.has(tabId)) {
    const current = ctx.sessionHost.tabs.get(tabId)
    if (current.owner === 'human' || current.owner.clientId !== clientId || current.render !== 'background') return
  }
  ctx.writeGateSource.supersedeForTab(tabId)
  const cdp = ctx.sessionHost.tabGuard?.cdp?.(tabId)
  cdp?.beginDrain()
  const settled = cdp !== undefined ? await ctx.sessionHost.tabGuard.waitForPendingWrites(cdp) : true
  try {
    if (settled) ctx.sessionHost.tabGuard?.disposeTab?.(tabId)
    if (ctx.sessionHost.tabs.has(tabId)) ctx.sessionHost.tabs.closeClientTab(tabId, clientId)
  } finally {
    runtime.closeClientTabView(tabId)
    if (!settled) ctx.sessionHost.tabGuard?.disposeTab?.(tabId)
  }
  ctx.core.onAudit({ type: 'client_tab.background_released', tabId, clientId, reason })
  ctx.windowManager.broadcastAll()
}

function scheduleDeferredBackgroundRelease(
  ctx: Context,
  runtime: { closeClientTabView(tabId: string): void },
  tabId: string,
  clientId: string,
  leaseExpiresAt: number,
  tracker?: ClientLendTracker,
): void {
  const existing = tracker?.bgReleaseTimers.get(tabId)
  if (existing !== undefined) {
    clearTimeout(existing.timer)
    tracker?.bgReleaseTimers.delete(tabId)
  }
  const now = ctx.core.clock?.now?.() ?? Date.now()
  const hardDeadline = Math.max(leaseExpiresAt, now) + 1_000
  const poll = (): void => {
    tracker?.bgReleaseTimers.delete(tabId)
    if (tracker !== undefined && !tracker.disconnectedClients.has(clientId)) return
    if (!ctx.sessionHost.tabs.has(tabId)) return
    const lease = ctx.sessionHost.leases?.current?.(tabId) ?? null
    if (lease === null) {
      void releaseBackgroundClientTab(ctx, runtime, tabId, clientId, 'disconnected_after_lease').catch((error) => {
        ctx.core.onWarning('断连后台标签释放失败', { tabId, clientId, error: String(error) })
      })
      return
    }
    const currentNow = ctx.core.clock?.now?.() ?? Date.now()
    if (currentNow >= hardDeadline) {
      void releaseBackgroundClientTab(ctx, runtime, tabId, clientId, 'disconnected_timeout').catch((error) => {
        ctx.core.onWarning('断连后台标签超时释放失败', { tabId, clientId, error: String(error) })
      })
      return
    }
    const remaining = Math.max(20, Math.min(200, hardDeadline - currentNow))
    const timer = setTimeout(poll, remaining)
    timer.unref?.()
    tracker?.bgReleaseTimers.set(tabId, { timer, clientId })
  }
  const initialDelay = Math.max(20, Math.min(200, Math.max(leaseExpiresAt - now, 20)))
  const timer = setTimeout(poll, initialDelay)
  timer.unref?.()
  tracker?.bgReleaseTimers.set(tabId, { timer, clientId })
}

/**
 * 客户端断连（tab-model §7）：
 * - ① 借出标签：转 `suspended`（宽限内重连可恢复），摘除拦截层并作废在途闸门卡；
 * - ② 可见客户端标签：标记「已断开」、作废挂起写闸门卡并发轻通知，保留供重连或人接管/关闭；
 * - ③ 后台 OSR 标签：空闲立即优雅释放回收 OSR 配额，存在活跃租约则等待操作结束或超时后释放。
 */
export function suspendClientLends(ctx: Context, clientId: string, tracker?: ClientLendTracker): void {
  tracker?.disconnectedClients.add(clientId)
  const noticedVisibleSessions = new Set<string>()
  for (const runtime of ctx.sessionHost.sessionRuntime.allRuntimes()) {
    for (const entry of [...runtime.list()]) {
      let record
      try {
        record = ctx.sessionHost.tabs.get(entry.tabId)
      } catch {
        continue
      }
      if (record.lend?.status === 'active' && record.lend.clientId === clientId) {
        try {
          ctx.sessionHost.tabs.suspendLend(entry.tabId, clientId)
          ctx.writeGateSource.supersedeForTab(entry.tabId)
          const windowId = ctx.windowManager.windowIdShowingSession(entry.sessionId)
          if (windowId !== null && ctx.windowManager.windows.get(windowId)?.host.shieldTab === entry.tabId) {
            ctx.windowManager.windows.get(windowId)?.host.detachShield()
          }
          ctx.core.onAudit({ type: 'lend.suspended', tabId: entry.tabId, clientId })
        } catch (error) {
          ctx.core.onWarning('借出转 suspended 失败', { tabId: entry.tabId, error: String(error) })
        }
        continue
      }
      if (record.owner === 'human' || record.owner.clientId !== clientId) continue
      if (record.render === 'visible') {
        ctx.writeGateSource.supersedeForTab(entry.tabId)
        ctx.sessionHost.noteAgentAction?.(entry.tabId, '已断开')
        if (!noticedVisibleSessions.has(entry.sessionId)) {
          noticedVisibleSessions.add(entry.sessionId)
          const windowId = ctx.windowManager.windowIdShowingSession(entry.sessionId)
          if (windowId !== null) {
            const clientName = ctx.core.pairing?.get?.(clientId)?.displayName ?? clientId
            ctx.windowManager.notices?.raise?.(windowId, {
              severity: 'info',
              message: `${clientName} 已断开，其可见标签已保留，可等待重连或手动接管`,
              dedupeKey: `client-disconnected-visible:${clientId}:${entry.sessionId}`,
            })
          }
        }
        ctx.core.onAudit({ type: 'client_tab.disconnected', tabId: entry.tabId, clientId, render: 'visible' })
        continue
      }
      const activeLease = ctx.sessionHost.leases?.current?.(entry.tabId) ?? null
      if (activeLease === null) {
        void releaseBackgroundClientTab(ctx, runtime, entry.tabId, clientId, 'disconnected_idle').catch((error) => {
          ctx.core.onWarning('断连空闲后台标签释放失败', { tabId: entry.tabId, clientId, error: String(error) })
        })
      } else {
        scheduleDeferredBackgroundRelease(ctx, runtime, entry.tabId, clientId, activeLease.expiresAt, tracker)
        ctx.core.onAudit({
          type: 'client_tab.background_release_deferred',
          tabId: entry.tabId,
          clientId,
          leaseExpiresAt: activeLease.expiresAt,
        })
      }
    }
  }
  ctx.windowManager.broadcastAll()
}

/** 客户端重连：恢复其 `suspended` 借出（宽限内）；同步恢复 ② 断开标记并取消未执行的 ③ 延后释放。 */
export function resumeClientLends(ctx: Context, clientId: string, tracker?: ClientLendTracker): void {
  tracker?.disconnectedClients.delete(clientId)
  if (tracker !== undefined) {
    for (const [tabId, pending] of [...tracker.bgReleaseTimers.entries()]) {
      if (pending.clientId === clientId) {
        clearTimeout(pending.timer)
        tracker.bgReleaseTimers.delete(tabId)
      }
    }
  }
  for (const runtime of ctx.sessionHost.sessionRuntime.allRuntimes()) {
    for (const entry of runtime.list()) {
      let record
      try {
        record = ctx.sessionHost.tabs.get(entry.tabId)
      } catch {
        continue
      }
      if (record.owner !== 'human' && record.owner.clientId === clientId && record.render === 'visible') {
        if (ctx.sessionHost.getAgentAction?.(entry.tabId)?.action === '已断开') {
          ctx.sessionHost.noteAgentAction?.(entry.tabId, '操作中')
          ctx.core.onAudit({ type: 'client_tab.reconnected', tabId: entry.tabId, clientId, render: 'visible' })
        }
        continue
      }
      if (record.lend?.status === 'suspended' && record.lend.clientId === clientId) {
        const lentOrigin = record.lend.lentOrigin
        const currentOrigin = tryNormalizeOrigin(entry.url)
        if (lentOrigin !== undefined && lentOrigin !== '' && currentOrigin !== lentOrigin) {
          const winId = ctx.windowManager.windowIdShowingSession(entry.sessionId) ?? ''
          void ctx.sessionHost
            .reclaimTab(winId, entry.tabId, 'menu')
            .then(() => {
              ctx.core.onAudit({
                type: 'lend.cross_origin_reclaimed',
                tabId: entry.tabId,
                clientId,
                fromOrigin: lentOrigin,
                toOrigin: currentOrigin ?? entry.url,
                onResume: true,
              })
              if (winId !== '') {
                ctx.windowManager.notices.raise(winId, {
                  severity: 'warning',
                  message: '借出页面在断开期间已离开原站点，已自动收回控制权',
                })
              }
            })
            .catch((error: unknown) => {
              ctx.core.onWarning('借出重连跨域自动收回失败', { tabId: entry.tabId, error: String(error) })
            })
          continue
        }
        const expectedLendGen = record.lend.lendGen
        void (async () => {
          try {
            await ctx.sessionHost.ensureCdp(entry.tabId, runtime.webContentsFor(entry.tabId), true)
            await ctx.sessionHost.setControlledPolicy(entry.tabId, true)
            if (tracker?.disconnectedClients.has(clientId) === true) return
            const latest = ctx.sessionHost.tabs.get(entry.tabId)
            if (
              latest.lend?.status !== 'suspended' ||
              latest.lend.clientId !== clientId ||
              latest.lend.lendGen !== expectedLendGen
            ) {
              return
            }
            const latestUrl =
              (runtime as { getEntry?: (id: string) => { url: string } }).getEntry?.(entry.tabId)?.url ?? entry.url
            const latestOrigin = tryNormalizeOrigin(latestUrl)
            if (lentOrigin !== undefined && lentOrigin !== '' && latestOrigin !== lentOrigin) {
              const winId = ctx.windowManager.windowIdShowingSession(entry.sessionId) ?? ''
              await ctx.sessionHost.reclaimTab(winId, entry.tabId, 'menu')
              return
            }
            ctx.sessionHost.tabs.resumeLend(entry.tabId, clientId)
            const windowId = ctx.windowManager.windowIdShowingSession(entry.sessionId)
            if (windowId !== null && runtime.getActiveEntry()?.tabId === entry.tabId) {
              ctx.sessionHost.attachShieldFor(windowId, entry.tabId)
            }
            ctx.core.onAudit({ type: 'lend.resumed', tabId: entry.tabId, clientId })
            ctx.windowManager.broadcastAll()
          } catch (error: unknown) {
            ctx.core.onWarning('借出重连恢复 CDP/闸门失败，强制收回', { tabId: entry.tabId, error: String(error) })
            const winId = ctx.windowManager.windowIdShowingSession(entry.sessionId) ?? ''
            void ctx.sessionHost.reclaimTab(winId, entry.tabId, 'menu').catch(() => {})
          }
        })()
      }
    }
  }
  ctx.windowManager.broadcastAll()
}
