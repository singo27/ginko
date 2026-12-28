/**
 * `SessionHost` 查询面：会话摘要、借出收件箱、标签反查。
 */
import type { Context } from './container'
import { sortSessionsForDisplay, type BrowserStore, type PermissionKind, type Session } from '@ginko/browser-core'
import type { SessionSummary } from '@ginko/desktop-contracts'
import type { TabLookup } from '@ginko/control-plane'
import { safeOrigin } from './tab-summary'
import type { FoundHostTab, LendRequestView, NeedsHumanItem, SessionHostService, SessionWriteGateInfo } from './types'

/**
 * I21：判断会话是否绑定了任意插件业务实体（优先读通用锁表 `pkg.entityBindings`，双读兼容旧 `data.bindings`）。
 */
export function hasEntityBindingOf(store: BrowserStore, sessionId: string): boolean {
  const pkgRaw = store.getSetting('pkg.entityBindings')
  if (
    Array.isArray(pkgRaw) &&
    pkgRaw.some((item) => {
      const rec = item as { primarySessionId?: unknown; sessionIds?: unknown } | null
      return (
        rec?.primarySessionId === sessionId ||
        (Array.isArray(rec?.sessionIds) && rec.sessionIds.some((sid) => sid === sessionId))
      )
    })
  ) {
    return true
  }
  const legacyRaw = store.getSetting('data.bindings')
  return (
    Array.isArray(legacyRaw) &&
    legacyRaw.some((item) => {
      const rec = item as { sessionId?: unknown; adAccounts?: Array<{ sessionId?: unknown }> } | null
      return (
        rec?.sessionId === sessionId ||
        (Array.isArray(rec?.adAccounts) && rec.adAccounts.some((ad) => ad?.sessionId === sessionId))
      )
    })
  )
}

export function lookupTabOf(host: SessionHostService, ctx: Context, tabId: string): TabLookup | null {
  if (!host.tabs.has(tabId)) return null
  const record = host.tabs.get(tabId)
  const found = host.findTab(tabId)
  const origin = record.url.startsWith('http') ? safeOrigin(record.url) : undefined
  return {
    tabId,
    sessionId: record.sessionId,
    owner: record.owner,
    ...(record.lend !== undefined
      ? { lend: { status: record.lend.status, clientId: record.lend.clientId, lendGen: record.lend.lendGen } }
      : {}),
    windowId: found?.windowId ?? ctx.windowManager.windowIdShowingSession(record.sessionId),
    ...(origin !== undefined ? { origin } : {}),
  }
}

export function listSessionsOf(
  host: SessionHostService,
  ctx: Context,
  preloadedSessions?: readonly Session[],
): SessionSummary[] {
  const pending = new Map<string, number>()
  const add = (sessionId: string | null | undefined): void => {
    if (sessionId === null || sessionId === undefined) return
    pending.set(sessionId, (pending.get(sessionId) ?? 0) + 1)
  }
  try {
    for (const record of ctx.core.confirmations.listPending()) {
      const target = JSON.parse(record.targetJson) as { sessionId?: string }
      add(target.sessionId)
    }
    for (const request of host.listLendRequests().requests) add(host.lookupTab(request.tabId)?.sessionId)
    for (const item of host.listNeedsHuman().items) add(item.sessionId)
  } catch {
    // 收件箱未就绪
  }
  return sortSessionsForDisplay(preloadedSessions ?? ctx.core.store.listSessions()).map((session) => {
    const summary: SessionSummary = {
      id: session.id,
      name: session.name,
      color: session.color,
      platform: session.platform,
      health: session.health,
      lastUsedAt: session.lastUsedAt,
      pinned: session.pinned,
      pendingCount: pending.get(session.id) ?? 0,
    }
    if (session.accountHint !== undefined) summary.accountHint = session.accountHint
    if (session.boundPackageId !== undefined) summary.boundPackageId = session.boundPackageId
    summary.proxy = session.proxy
    try {
      const effective = ctx.proxyResolver.resolve(session)
      summary.proxySource = effective.source
      if (effective.label !== undefined) summary.proxyLabel = effective.label
    } catch {
      summary.proxyBlocked = true
    }
    if (host.proxyBlocked.has(session.id)) summary.proxyBlocked = true
    if (session.userAgent !== undefined) summary.userAgent = session.userAgent
    return summary
  })
}

/**
 * 统一判定会话当前写端点闸门保护态与生效规则数（0063）。
 * 注：当前 `writeGateSource` 仅持有全局规则集合（现阶段主要是夹具规则），
 * 凡已绑定实体且存在任意规则即报 `active`；后续多平台包挂载独立 `endpoints.yaml` 时
 * 只需在此单点按会话绑定平台 / 包过滤规则。
 */
export function getWriteGateStatusOf(host: SessionHostService, ctx: Context, sessionId: string): SessionWriteGateInfo {
  try {
    if (!host.sessions.isBound(sessionId)) return { status: 'unprotected', ruleCount: 0 }
    const ruleCount = ctx.writeGateSource.getRules().length
    return {
      status: ruleCount > 0 ? 'active' : 'entity_bound_no_endpoints',
      ruleCount,
    }
  } catch {
    return { status: 'unprotected', ruleCount: 0 }
  }
}

export function listLendRequestsOf(host: SessionHostService, ctx: Context): { requests: LendRequestView[] } {
  const requests: LendRequestView[] = []
  for (const runtime of host.sessionRuntime.allRuntimes()) {
    for (const entry of runtime.list()) {
      if (entry.owner !== 'human' || !host.tabs.has(entry.tabId)) continue
      const lend = host.tabs.get(entry.tabId).lend
      if (lend === undefined || lend.status !== 'requested') continue
      const writeGateStatus = host.getWriteGateStatus(entry.sessionId).status
      requests.push({
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        title: entry.title,
        url: entry.url,
        clientId: lend.clientId,
        clientDisplayName: ctx.core.pairing.get(lend.clientId)?.displayName ?? lend.clientId,
        ...(lend.reason !== undefined ? { reason: lend.reason } : {}),
        requestedAt: lend.requestedAt ?? ctx.core.clock.now(),
        writeGateStatus,
      })
    }
  }
  return { requests: requests.sort((a, b) => a.requestedAt - b.requestedAt) }
}

export function listNeedsHumanOf(host: SessionHostService, ctx: Context): { items: NeedsHumanItem[] } {
  const items: NeedsHumanItem[] = []
  for (const runtime of host.sessionRuntime.allRuntimes()) {
    for (const entry of runtime.list()) {
      if (entry.needsHuman === null) continue
      const clientId = entry.owner === 'human' ? null : entry.owner.clientId
      items.push({
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        title: entry.title,
        url: entry.url,
        reason: entry.needsHuman,
        flaggedAt: entry.needsHumanAt ?? 0,
        clientId,
        clientName: clientId === null ? null : (ctx.core.pairing.get(clientId)?.displayName ?? clientId),
      })
    }
  }
  return { items }
}

export function persistDevicePermissionOf(
  host: SessionHostService,
  ctx: Context,
  sessionId: string,
  origin: string,
  permission: PermissionKind,
): void {
  try {
    const session = host.sessions.get(sessionId)
    const current = session.policy.devicePermissions[origin] ?? []
    if (current.includes(permission)) return
    host.sessions.update(sessionId, {
      policy: {
        ...session.policy,
        devicePermissions: { ...session.policy.devicePermissions, [origin]: [...current, permission] },
      },
    })
  } catch (error) {
    ctx.windowManager.reportError(ctx.windowManager.windowIdShowingSession(sessionId), error)
  }
}

export async function openHumanTabInSessionOf(
  host: SessionHostService,
  ctx: Context,
  sessionId: string,
  url: string,
): Promise<string> {
  await host.ensurePartition(host.sessions.get(sessionId))
  const tab = host.sessionRuntime.ensure(sessionId).openTab(sessionId, url)
  const windowId = ctx.windowManager.windowIdShowingSession(sessionId)
  if (windowId !== null) ctx.windowManager.broadcast(windowId)
  else ctx.windowManager.broadcastAll()
  return tab.tabId
}

export function isControlledWebContentsOf(host: SessionHostService, webContentsId: number): boolean {
  for (const runtime of host.sessionRuntime.allRuntimes()) {
    for (const entry of runtime.entries.values()) {
      const target = entry.view?.webContents ?? entry.osrWindow?.webContents
      if (target === undefined || target.id !== webContentsId) continue
      if (entry.owner !== 'human') return true
      if (!host.tabs.has(entry.tabId)) return false
      const lend = host.tabs.get(entry.tabId).lend
      return lend !== undefined && (lend.status === 'active' || lend.status === 'reclaiming')
    }
  }
  return false
}

/**
 * 识别 `session.webRequest.onBeforeRequest` 的请求是否归属受控标签、借出标签或受控会话内的 Worker / Service Worker。
 * - 若有合法 `webContentsId > 0`：精确匹配对应标签；未借出人标签返回 `null`；
 * - 若无 `webContentsId`（或 `< 0`，即 Worker / SharedWorker / Service Worker）：只要该会话内存在任一受控或活跃借出标签即按受控拦截。
 */
export function findControlledRequestOwnerOf(
  host: SessionHostService,
  sessionId: string,
  webContentsId?: number,
): { tabId: string; clientId: string; isWorker: boolean } | null {
  const runtime = host.sessionRuntime.get(sessionId)
  const runtimes = runtime !== null ? [runtime] : [...host.sessionRuntime.allRuntimes()]

  const controlledClientForEntry = (entry: { tabId: string; owner: 'human' | { clientId: string } }): string | null => {
    if (entry.owner !== 'human') return entry.owner.clientId
    if (!host.tabs.has(entry.tabId)) return null
    const lend = host.tabs.get(entry.tabId).lend
    if (lend !== undefined && (lend.status === 'active' || lend.status === 'reclaiming')) {
      return lend.clientId
    }
    return null
  }

  if (typeof webContentsId === 'number' && webContentsId > 0) {
    for (const rt of runtimes) {
      for (const entry of rt.entries.values()) {
        const target = entry.view?.webContents ?? entry.osrWindow?.webContents
        if (target === undefined || target.id !== webContentsId) continue
        const clientId = controlledClientForEntry(entry)
        return clientId !== null ? { tabId: entry.tabId, clientId, isWorker: false } : null
      }
    }
    return null
  }

  // Worker / Service Worker（无绑定 webContentsId）：按会话内活跃受控标签兜底归属
  if (runtime !== null) {
    for (const entry of runtime.entries.values()) {
      const clientId = controlledClientForEntry(entry)
      if (clientId !== null) {
        return { tabId: entry.tabId, clientId, isWorker: true }
      }
    }
  }
  return null
}

export function findTabOf(host: SessionHostService, ctx: Context, tabId: string): FoundHostTab | null {
  const found = host.sessionRuntime.findTab(tabId)
  if (found === null) return null
  return { ...found, windowId: ctx.windowManager.windowIdShowingSession(found.sessionId) }
}
