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
 * 统一判定会话当前写端点闸门保护态与生效规则数（0063）：
 * 若会话声明了 `boundPackageId`，按对应平台包规则（及夹具规则）精确计数，避免其他包的规则误标 `active`。
 */
export function getWriteGateStatusOf(host: SessionHostService, ctx: Context, sessionId: string): SessionWriteGateInfo {
  try {
    if (!host.sessions.isBound(sessionId)) return { status: 'unprotected', ruleCount: 0 }
    const session = host.sessions.get(sessionId)
    const allRules = ctx.writeGateSource.getRules()
    const matchingRules =
      session.boundPackageId !== undefined && session.boundPackageId !== ''
        ? allRules.filter(
            (rule) =>
              rule.capability.startsWith(`endpoint:${session.boundPackageId}.`) ||
              rule.capability.startsWith('endpoint:fixture.'),
          )
        : allRules
    return {
      status: matchingRules.length > 0 ? 'active' : 'entity_bound_no_endpoints',
      ruleCount: matchingRules.length,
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

type ControlledOwnerCache = {
  /** 本进程内曾存在受控/借出标签的会话污染表：防止关标签/收回后滞留 Service Worker 逃逸写闸门。 */
  taintedSessions: Map<string, { lastClientId: string; lastTabId: string }>
  /** 近期已观测到的受控 webContentsId 归属（覆盖标签刚关闭时 sendBeacon / keepalive 在途请求）。 */
  recentWebContents: Map<number, { sessionId: string; tabId: string; clientId: string; seenAt: number }>
}

const CONTROLLED_OWNER_CACHE = new WeakMap<SessionHostService, ControlledOwnerCache>()
const RECENT_CONTROLLED_WC_TTL_MS = 5 * 60 * 1_000
const MAX_RECENT_CONTROLLED_WC = 512

function ownerCacheOf(host: SessionHostService): ControlledOwnerCache {
  let cache = CONTROLLED_OWNER_CACHE.get(host)
  if (cache === undefined) {
    cache = { taintedSessions: new Map(), recentWebContents: new Map() }
    CONTROLLED_OWNER_CACHE.set(host, cache)
  }
  return cache
}

function recordControlledObservation(
  host: SessionHostService,
  sessionId: string,
  tabId: string,
  clientId: string,
  webContentsId?: number,
): void {
  const cache = ownerCacheOf(host)
  cache.taintedSessions.set(sessionId, { lastClientId: clientId, lastTabId: tabId })
  if (typeof webContentsId === 'number' && webContentsId > 0) {
    if (cache.recentWebContents.size >= MAX_RECENT_CONTROLLED_WC && !cache.recentWebContents.has(webContentsId)) {
      const oldest = cache.recentWebContents.keys().next().value
      if (oldest !== undefined) cache.recentWebContents.delete(oldest)
    }
    cache.recentWebContents.set(webContentsId, { sessionId, tabId, clientId, seenAt: Date.now() })
  }
}

export function isControlledWebContentsOf(host: SessionHostService, webContentsId: number): boolean {
  for (const runtime of host.sessionRuntime.allRuntimes()) {
    for (const entry of runtime.entries.values()) {
      const target = entry.view?.webContents ?? entry.osrWindow?.webContents
      if (target === undefined || target.id !== webContentsId) continue
      if (entry.owner !== 'human') {
        recordControlledObservation(host, entry.sessionId, entry.tabId, entry.owner.clientId, webContentsId)
        return true
      }
      if (!host.tabs.has(entry.tabId)) return false
      const lend = host.tabs.get(entry.tabId).lend
      if (lend !== undefined && (lend.status === 'active' || lend.status === 'reclaiming')) {
        recordControlledObservation(host, entry.sessionId, entry.tabId, lend.clientId, webContentsId)
        return true
      }
      return false
    }
  }
  return false
}

/**
 * 识别 `session.webRequest.onBeforeRequest` 的请求是否归属受控标签、借出标签或受控会话内的 Worker / Service Worker。
 * - 若有合法 `webContentsId > 0`：精确匹配对应标签（未借出人标签返回 `null`）；若标签刚关闭但 `webContentsId`
 *   近期属于受控标签（`sendBeacon`/`keepalive` 逃逸场景），仍按受控拦截；
 * - 若无 `webContentsId`（或 `<= 0`，即 Worker / SharedWorker / Service Worker）：
 *   1) 单一活跃受控客户端 → 归属该客户端；
 *   2) 多客户端并存 → 返回 `worker:ambiguous`（fail-closed，无法借用单一客户端的 WriteGatePass）；
 *   3) 0 活跃受控标签但该会话曾被受控/借出标签污染 → 返回 `worker:<lastTabId>` fail-closed（防滞留 SW 关标签后逃逸）。
 */
export function findControlledRequestOwnerOf(
  host: SessionHostService,
  sessionId: string,
  webContentsId?: number,
): { tabId: string; clientId: string; isWorker: boolean } | null {
  const runtime = host.sessionRuntime.get(sessionId)
  const runtimes = runtime !== null ? [runtime] : [...host.sessionRuntime.allRuntimes()]
  const cache = ownerCacheOf(host)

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
        if (clientId !== null) {
          recordControlledObservation(host, entry.sessionId, entry.tabId, clientId, webContentsId)
          return { tabId: entry.tabId, clientId, isWorker: false }
        }
        cache.recentWebContents.delete(webContentsId)
        return null
      }
    }
    const recent = cache.recentWebContents.get(webContentsId)
    if (recent !== undefined && recent.sessionId === sessionId) {
      if (Date.now() - recent.seenAt <= RECENT_CONTROLLED_WC_TTL_MS) {
        return { tabId: recent.tabId, clientId: recent.clientId, isWorker: false }
      }
      cache.recentWebContents.delete(webContentsId)
    }
    return null
  }

  // Worker / Service Worker（无绑定 webContentsId）
  if (runtime !== null) {
    const activeOwners: Array<{ tabId: string; clientId: string }> = []
    const distinctClients = new Set<string>()
    for (const entry of runtime.entries.values()) {
      const clientId = controlledClientForEntry(entry)
      if (clientId !== null) {
        const wcId = (entry.view?.webContents ?? entry.osrWindow?.webContents)?.id
        recordControlledObservation(host, sessionId, entry.tabId, clientId, wcId)
        activeOwners.push({ tabId: entry.tabId, clientId })
        distinctClients.add(clientId)
      }
    }
    if (distinctClients.size === 1) {
      const first = activeOwners[0]!
      return { tabId: first.tabId, clientId: first.clientId, isWorker: true }
    }
    if (distinctClients.size > 1) {
      // 多受控客户端共存于同一会话：SW 归属歧义，返回隔离身份确保无法冒领任一客户端的 WriteGatePass
      return { tabId: 'worker:ambiguous', clientId: 'worker:ambiguous', isWorker: true }
    }
  }

  // 0 活跃受控标签，但该会话本进程内曾被受控/借出标签污染：滞留 Service Worker 仍须 fail-closed 拦截
  const taint = cache.taintedSessions.get(sessionId)
  if (taint !== undefined) {
    return { tabId: `worker:${taint.lastTabId}`, clientId: taint.lastClientId, isWorker: true }
  }
  return null
}

export function findTabOf(host: SessionHostService, ctx: Context, tabId: string): FoundHostTab | null {
  const found = host.sessionRuntime.findTab(tabId)
  if (found === null) return null
  return { ...found, windowId: ctx.windowManager.windowIdShowingSession(found.sessionId) }
}
