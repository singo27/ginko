/**
 * 借出申请 / 人主动交出 / 审批 / 跨域自动收回（断连与重连见 `./disconnect`）。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError, tryNormalizeOrigin } from '@ginko/browser-core'
import { matchOriginPattern } from '@ginko/control-plane'
import {
  clearLendTtlTimer,
  createClientLendTracker,
  disposeClientLendTracker,
  resumeClientLends,
  suspendClientLends,
  type ClientLendTracker,
} from './disconnect'

type FoundHostTab = ReturnType<Context['sessionHost']['requireFoundTab']>

export {
  clearLendTtlTimer,
  createClientLendTracker,
  disposeClientLendTracker,
  resumeClientLends,
  suspendClientLends,
  type ClientLendTracker,
}

export function lendOriginsForClient(ctx: Context, clientId: string): string[] {
  const origins: string[] = []
  for (const grant of ctx.core.grants.listForClient(clientId)) {
    if (grant.scope.origins === 'all') return ['all']
    origins.push(...grant.scope.origins)
  }
  return [...new Set(origins)]
}

export async function requestLend(
  ctx: Context,
  clientId: string,
  windowId: string,
  input: { tabId: string; reason?: string },
): Promise<{ tabId: string; requestId: string | null; status: string }> {
  void windowId
  ctx.sessionHost.requireFoundTab(input.tabId)
  const allowedOrigins = lendOriginsForClient(ctx, clientId)
  const next = ctx.sessionHost.tabs.requestLend(input.tabId, clientId, input.reason, allowedOrigins)
  ctx.core.onAudit({ type: 'lend.requested', tabId: input.tabId, clientId })
  ctx.windowManager.broadcastAll()
  return {
    tabId: next.tabId,
    requestId: next.lend?.requestId ?? null,
    status: next.lend?.status ?? 'requested',
  }
}

async function activateAndAttachLend(
  ctx: Context,
  windowId: string,
  tabId: string,
  found: FoundHostTab,
  clientId: string | undefined,
  failureAuditType: 'lend.approve_failed' | 'tab.lend_failed',
): Promise<void> {
  found.runtime.ensureTabHydrated?.(tabId)
  found.runtime.activateTab(tabId)
  const targetWebContents = found.runtime.webContentsFor(tabId)
  // CDP 独占保护：若该标签正开着 DevTools（含窗内停靠与独立窗），先温和关闭并轻提示，避免借出期 CDP 冲突。
  try {
    let closedDevTools = false
    for (const [winId, winState] of ctx.windowManager.windows ?? []) {
      if (winState.devTools?.openTabId === tabId) {
        winState.devTools.openGen += 1
        winState.devTools.openTabId = null
        const detachableHost = winState.host as { detachDevToolsView?: () => void | Promise<void> }
        await detachableHost.detachDevToolsView?.()
        closedDevTools = true
        if (!winState.host.isClosed) ctx.windowManager.applyPlan(winId)
      }
    }
    if (targetWebContents.isDevToolsOpened?.() === true) {
      targetWebContents.closeDevTools()
      closedDevTools = true
    }
    if (closedDevTools && windowId !== '') {
      ctx.windowManager.notices?.raise?.(windowId, {
        severity: 'info',
        message: '已暂闭开发者工具以交出标签控制权，收回后可按 F12 重新打开',
        dedupeKey: `devtools-paused-for-lend:${tabId}`,
      })
    }
  } catch {
    // 忽略关闭异常，后续 ensureCdp 会兜底 fail-closed
  }
  try {
    await ctx.sessionHost.ensureCdp(tabId, targetWebContents, true)
    await ctx.sessionHost.setControlledPolicy(tabId, true)
    if (windowId !== '') ctx.sessionHost.attachShieldFor(windowId, tabId)
  } catch (error) {
    // 写端点闸门 fail-closed：挂闸失败即回滚借出，绝不留下「已借出但未受控」的标签。
    ctx.writeGateSource.supersedeForTab(tabId)
    ctx.sessionHost.tabGuard.disposeTab(tabId)
    ctx.sessionHost.tabs.finishReclaim(tabId)
    ctx.core.onAudit({
      type: failureAuditType,
      tabId,
      clientId,
      message: error instanceof Error ? error.message : String(error),
    })
    ctx.windowManager.broadcastAll()
    throw error
  }
}

export async function approveLend(ctx: Context, windowId: string, tabId: string): Promise<{ ok: true }> {
  ctx.windowManager.requireWindow(windowId)
  const found = ctx.sessionHost.requireFoundTab(tabId)
  const pending = ctx.sessionHost.tabs.get(tabId).lend
  const currentUrl = found.runtime.getEntry(tabId).url
  const currentOrigin = tryNormalizeOrigin(currentUrl)
  if (currentOrigin === null && (pending === undefined || pending.allowedOrigins.length === 0)) {
    throw new GinkoError('INVALID_INPUT', '当前标签无有效 http(s) 站点且未限定授权站点，禁止借出', {
      tabId,
      url: currentUrl,
    })
  }
  if (pending !== undefined && pending.allowedOrigins.length > 0 && !pending.allowedOrigins.includes('all')) {
    if (
      currentOrigin === null ||
      !pending.allowedOrigins.some((pattern) => matchOriginPattern(pattern, currentOrigin))
    ) {
      throw new GinkoError('GRANT_DENIED', '当前页面不在该客户端的借出授权范围内', {
        tabId,
        origin: currentOrigin,
        allowedOrigins: pending.allowedOrigins,
      })
    }
  }
  const approved = ctx.sessionHost.tabs.approveLend(tabId, 'human', currentOrigin ?? undefined)
  await activateAndAttachLend(ctx, windowId, tabId, found, approved.lend?.clientId, 'lend.approve_failed')
  ctx.core.onAudit({ type: 'lend.approved', tabId, clientId: approved.lend?.clientId })
  ctx.windowManager.broadcastAll()
  return { ok: true }
}

/**
 * 人主动交出标签（`tab_lend`，human-only，tab-model §3.1）：
 * 校验调用方为 `human`、目标为未借出人类 ① 标签、目标 `clientId` 为有效未吊销配对客户端，
 * 直接进入 `active` 借出态（同步冻结 `lentOrigin`、挂 `shield`、递增 `lendGen`、记审计、广播快照）。
 */
export async function lendTabDirectly(
  ctx: Context,
  callerClientId: string,
  windowId: string,
  input: { tabId: string; clientId: string; ttlMs?: number },
  tracker?: ClientLendTracker,
): Promise<{ ok: true }> {
  if (callerClientId !== 'human') {
    throw new GinkoError('GRANT_DENIED', 'tab_lend 仅允许人主动发起')
  }
  const targetClientId = typeof input.clientId === 'string' ? input.clientId.trim() : ''
  if (targetClientId === '') {
    throw new GinkoError('INVALID_INPUT', 'clientId 必须是非空字符串')
  }
  if (
    input.ttlMs !== undefined &&
    (typeof input.ttlMs !== 'number' || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0)
  ) {
    throw new GinkoError('INVALID_INPUT', 'ttlMs 必须是大于 0 的有限毫秒数', { ttlMs: input.ttlMs })
  }
  const pairing = ctx.core.pairing.get(targetClientId)
  if (pairing === null || pairing.revokedAt !== null) {
    throw new GinkoError('PAIRING_INVALID', '目标客户端未配对或已被吊销', { clientId: targetClientId })
  }
  if (windowId !== '') ctx.windowManager.requireWindow(windowId)
  const found = ctx.sessionHost.requireFoundTab(input.tabId)
  const record = ctx.sessionHost.tabs.get(input.tabId)
  if (record.owner !== 'human' || record.render !== 'visible') {
    throw new GinkoError('INVALID_INPUT', '仅人类可见标签可主动交给 Agent', { tabId: input.tabId })
  }
  if (record.lend !== undefined && record.lend.status !== 'returned' && record.lend.status !== 'expired') {
    throw new GinkoError('TAB_BUSY', '标签已处于借出流程中', {
      tabId: input.tabId,
      lendStatus: record.lend.status,
    })
  }
  const currentUrl = found.runtime.getEntry(input.tabId).url
  const currentOrigin = tryNormalizeOrigin(currentUrl)
  const inheritedOrigins = lendOriginsForClient(ctx, targetClientId)
  const allowedOrigins =
    inheritedOrigins.includes('all') || currentOrigin === null
      ? inheritedOrigins
      : [...new Set([...inheritedOrigins, currentOrigin])]
  if (currentOrigin === null && allowedOrigins.length === 0) {
    throw new GinkoError('INVALID_INPUT', '当前标签无有效 http(s) 站点且目标客户端无授权站点，禁止借出', {
      tabId: input.tabId,
      url: currentUrl,
    })
  }
  ctx.sessionHost.tabs.requestLend(input.tabId, targetClientId, '人主动交出', allowedOrigins)
  const approved = ctx.sessionHost.tabs.approveLend(input.tabId, 'human', currentOrigin ?? undefined)
  const effectiveWindowId =
    windowId !== '' ? windowId : (ctx.windowManager.windowIdShowingSession(found.sessionId) ?? '')
  await activateAndAttachLend(ctx, effectiveWindowId, input.tabId, found, targetClientId, 'tab.lend_failed')
  clearLendTtlTimer(tracker, input.tabId)
  if (input.ttlMs !== undefined && tracker !== undefined) {
    const expectedGen = approved.lend?.lendGen ?? 0
    const timer = setTimeout(() => {
      tracker.lendTtlTimers.delete(input.tabId)
      if (!ctx.sessionHost.tabs.has(input.tabId)) return
      const current = ctx.sessionHost.tabs.get(input.tabId)
      if (
        current.lend?.lendGen !== expectedGen ||
        (current.lend.status !== 'active' && current.lend.status !== 'suspended')
      ) {
        return
      }
      const winId = ctx.windowManager.windowIdShowingSession(current.sessionId) ?? ''
      void ctx.sessionHost
        .reclaimTab(winId, input.tabId, 'menu')
        .then(() => {
          ctx.core.onAudit({
            type: 'lend.ttl_expired',
            tabId: input.tabId,
            clientId: targetClientId,
            ttlMs: input.ttlMs,
          })
        })
        .catch((error: unknown) => {
          ctx.core.onWarning('主动借出到期自动收回失败', { tabId: input.tabId, error: String(error) })
        })
    }, input.ttlMs)
    timer.unref?.()
    tracker.lendTtlTimers.set(input.tabId, { timer, lendGen: expectedGen })
  }
  ctx.core.onAudit({
    type: 'tab_lend',
    tabId: input.tabId,
    clientId: targetClientId,
    ...(currentOrigin !== null ? { lentOrigin: currentOrigin } : {}),
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
  })
  ctx.windowManager.broadcastAll()
  return { ok: true }
}

export async function rejectLend(ctx: Context, windowId: string, tabId: string): Promise<{ ok: true }> {
  ctx.windowManager.requireWindow(windowId)
  ctx.sessionHost.tabs.finishReclaim(tabId)
  ctx.core.onAudit({ type: 'lend.rejected', tabId })
  ctx.windowManager.broadcastAll()
  return { ok: true }
}

export async function releaseLend(
  ctx: Context,
  clientId: string,
  windowId: string,
  tabId: string,
): Promise<{ ok: true }> {
  const lend = ctx.sessionHost.tabs.get(tabId).lend
  if (lend === undefined || lend.clientId !== clientId) {
    throw new GinkoError('NOT_LENT', '该标签没有借给此客户端')
  }
  return ctx.sessionHost.reclaimTab(windowId, tabId, 'client_release')
}

/**
 * 单页借出（①）跨域保护（0025）：顶层主框架导航至不同 origin 时，自动按 tab-model §3.3 两段收回并轻提示。
 * 子帧导航、同源 SPA 路由/哈希变化均放行不打断。
 */
export async function reclaimOnCrossOriginNavigation(
  ctx: Context,
  sessionId: string,
  tabId: string,
  url: string,
  title: string,
  isTopLevel: boolean,
): Promise<void> {
  if (!isTopLevel) return
  let record
  try {
    record = ctx.sessionHost.tabs.get(tabId)
  } catch {
    return
  }
  if (record.owner !== 'human' || (record.lend?.status !== 'active' && record.lend?.status !== 'suspended')) return
  const lentOrigin = record.lend.lentOrigin
  if (lentOrigin === undefined || lentOrigin === '') return
  const nextOrigin = tryNormalizeOrigin(url)
  if (nextOrigin === null || nextOrigin === lentOrigin) return
  const windowId = ctx.windowManager.windowIdShowingSession(sessionId) ?? ''
  const clientId = record.lend.clientId
  try {
    await ctx.sessionHost.reclaimTab(windowId, tabId, 'menu')
  } catch (error) {
    ctx.core.onWarning('单页借出跨域自动收回失败', {
      tabId,
      fromOrigin: lentOrigin,
      toOrigin: nextOrigin,
      error: String(error),
    })
    return
  }
  ctx.core.onAudit({
    type: 'lend.cross_origin_reclaimed',
    tabId,
    clientId,
    fromOrigin: lentOrigin,
    toOrigin: nextOrigin,
  })
  if (windowId !== '') {
    const label = title.trim() !== '' ? title.trim() : nextOrigin
    ctx.windowManager.notices.raise(windowId, {
      severity: 'warning',
      message: `借出页面已跳转至 ${label}（${nextOrigin}），已自动收回控制权`,
    })
  }
}
