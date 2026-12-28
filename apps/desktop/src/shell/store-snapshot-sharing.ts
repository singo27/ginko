/**
 * 壳层快照结构共享、WeakMap 索引缓存与双渲染器投影落态（纯状态变换，无 IPC 副作用）。
 */
import { markRaw } from 'vue'
import type {
  AgentTabSummary,
  DecisionView,
  NoticeSpec,
  SessionSummary,
  ShellSnapshot,
  SurfaceSpec,
  TabSummary,
  ViewportRect,
  WindowProjection,
} from '@ginko/desktop-contracts'
import { applyViewMode, deriveFocusOwner, sameFocusOwner, type ShellStoreState } from './store-types'

function sameRect(a: ViewportRect | null, b: ViewportRect | null): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return (proto === Object.prototype || proto === null) && !(Symbol.toStringTag in value)
}

function sameValue(a: unknown, b: unknown): boolean {
  return a === b ? a !== 0 || 1 / (a as number) === 1 / (b as number) : a !== a && b !== b
}

function shallowEqualFlatRecord(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a === b) return true
  let countA = 0
  for (const key in a) {
    if (!Object.hasOwn(a, key)) continue
    countA += 1
    if (!Object.hasOwn(b, key) || !sameValue(a[key], b[key])) return false
  }
  let countB = 0
  for (const key in b) {
    if (Object.hasOwn(b, key)) countB += 1
  }
  return countA === countB
}

export function shallowEqualRecord(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a === b) return true
  let countA = 0
  for (const key in a) {
    if (!Object.hasOwn(a, key)) continue
    countA += 1
    if (!Object.hasOwn(b, key)) return false
    const valA = a[key]
    const valB = b[key]
    if (sameValue(valA, valB)) continue
    if (isPlainObject(valA) && isPlainObject(valB) && shallowEqualFlatRecord(valA, valB)) continue
    return false
  }
  let countB = 0
  for (const key in b) {
    if (Object.hasOwn(b, key)) countB += 1
  }
  return countA === countB
}

const sessionSeenOnce = new WeakSet<readonly SessionSummary[]>()
const sessionLookupCache = new WeakMap<readonly SessionSummary[], Map<string, SessionSummary>>()
const tabSeenOnce = new WeakSet<readonly TabSummary[]>()
const tabLookupCache = new WeakMap<readonly TabSummary[], Map<string, TabSummary>>()

export function lookupSessionById(
  sessions: readonly SessionSummary[],
  id: string | null | undefined,
): SessionSummary | null {
  if (id === null || id === undefined) return null
  const len = sessions.length
  if (len === 0) return null
  if (len < 32) {
    for (let i = 0; i < len; i += 1) {
      const s = sessions[i]!
      if (s.id === id) return s
    }
    return null
  }
  let map = sessionLookupCache.get(sessions)
  if (map !== undefined) return map.get(id) ?? null
  if (!sessionSeenOnce.has(sessions)) {
    sessionSeenOnce.add(sessions)
    for (let i = 0; i < len; i += 1) {
      const s = sessions[i]!
      if (s.id === id) return s
    }
    return null
  }
  map = new Map()
  for (let i = 0; i < len; i += 1) {
    const s = sessions[i]!
    map.set(s.id, s)
  }
  sessionLookupCache.set(sessions, map)
  return map.get(id) ?? null
}

export function lookupTabById(tabs: readonly TabSummary[], tabId: string | null | undefined): TabSummary | null {
  if (tabId === null || tabId === undefined) return null
  const len = tabs.length
  if (len === 0) return null
  if (len < 32) {
    for (let i = 0; i < len; i += 1) {
      const t = tabs[i]!
      if (t.tabId === tabId) return t
    }
    return null
  }
  let map = tabLookupCache.get(tabs)
  if (map !== undefined) return map.get(tabId) ?? null
  if (!tabSeenOnce.has(tabs)) {
    tabSeenOnce.add(tabs)
    for (let i = 0; i < len; i += 1) {
      const t = tabs[i]!
      if (t.tabId === tabId) return t
    }
    return null
  }
  map = new Map()
  for (let i = 0; i < len; i += 1) {
    const t = tabs[i]!
    map.set(t.tabId, t)
  }
  tabLookupCache.set(tabs, map)
  return map.get(tabId) ?? null
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function equalProxyInput(a: SessionSummary['proxy'], b: SessionSummary['proxy']): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  if (a.mode !== b.mode) return false
  if (a.mode === 'profile' && b.mode === 'profile') return a.profileId === b.profileId
  if (a.mode === 'fixed_servers' && b.mode === 'fixed_servers') {
    return a.rules === b.rules && a.bypassList === b.bypassList
  }
  return true
}

function equalSessionSummary(a: SessionSummary, b: SessionSummary): boolean {
  if (a === b) return true
  return (
    a.id === b.id &&
    a.lastUsedAt === b.lastUsedAt &&
    a.pendingCount === b.pendingCount &&
    a.name === b.name &&
    a.color === b.color &&
    a.platform === b.platform &&
    a.health === b.health &&
    a.pinned === b.pinned &&
    a.accountHint === b.accountHint &&
    a.boundPackageId === b.boundPackageId &&
    a.proxySource === b.proxySource &&
    a.proxyLabel === b.proxyLabel &&
    a.proxyBlocked === b.proxyBlocked &&
    a.userAgent === b.userAgent &&
    equalProxyInput(a.proxy, b.proxy)
  )
}

function equalLastReadBy(a: TabSummary['lastReadBy'], b: TabSummary['lastReadBy']): boolean {
  if (a === b) return true
  if (a === undefined || a === null || b === undefined || b === null) return false
  return a.clientId === b.clientId && a.clientName === b.clientName && a.at === b.at
}

function equalTabSummary(a: TabSummary, b: TabSummary): boolean {
  if (a === b) return true
  return (
    a.title === b.title &&
    a.loading === b.loading &&
    a.active === b.active &&
    a.url === b.url &&
    a.tabId === b.tabId &&
    a.sessionId === b.sessionId &&
    a.pinned === b.pinned &&
    a.muted === b.muted &&
    a.audible === b.audible &&
    a.crashed === b.crashed &&
    a.zoomFactor === b.zoomFactor &&
    a.faviconUrl === b.faviconUrl &&
    a.agentAction === b.agentAction &&
    a.lendStatus === b.lendStatus &&
    a.lendClientId === b.lendClientId &&
    a.lendClientName === b.lendClientName &&
    equalLastReadBy(a.lastReadBy, b.lastReadBy)
  )
}

function equalAgentTabSummary(a: AgentTabSummary, b: AgentTabSummary): boolean {
  if (a === b) return true
  return (
    a.title === b.title &&
    a.loading === b.loading &&
    a.active === b.active &&
    a.url === b.url &&
    a.tabId === b.tabId &&
    a.sessionId === b.sessionId &&
    a.clientId === b.clientId &&
    a.clientName === b.clientName &&
    a.render === b.render &&
    a.needsHuman === b.needsHuman &&
    a.agentAction === b.agentAction
  )
}

function shareKeyedList<T extends object>(
  previous: readonly T[],
  incoming: readonly T[],
  keyOf: (item: T) => string,
  equalOf: (a: T, b: T) => boolean = shallowEqualRecord as unknown as (a: T, b: T) => boolean,
): T[] {
  const inLen = incoming.length
  const prevLen = previous.length
  if (inLen === 0) return prevLen === 0 ? (previous as T[]) : markRaw([])
  if (prevLen === 0) {
    const out = new Array<T>(inLen)
    for (let i = 0; i < inLen; i += 1) out[i] = markRaw(incoming[i]!)
    return markRaw(out)
  }
  let prevByKey: Map<string, T> | null = null
  const lookupPrev = (key: string, idx: number): T | undefined => {
    if (idx < prevLen) {
      const candidate = previous[idx]!
      if (keyOf(candidate) === key) return candidate
    }
    if (prevByKey === null) {
      prevByKey = new Map<string, T>()
      for (let i = 0; i < prevLen; i += 1) {
        const p = previous[i]!
        prevByKey.set(keyOf(p), p)
      }
    }
    return prevByKey.get(key)
  }

  let allSame = prevLen === inLen
  const next = new Array<T>(inLen)
  for (let idx = 0; idx < inLen; idx += 1) {
    const item = incoming[idx]!
    const key = keyOf(item)
    const prev = lookupPrev(key, idx)
    if (prev !== undefined && equalOf(prev, item)) {
      if (previous[idx] !== prev) allSame = false
      next[idx] = prev
    } else {
      allSame = false
      next[idx] = markRaw(item)
    }
  }
  return allSame ? (previous as T[]) : markRaw(next)
}

function shareSnapshot(previous: ShellSnapshot | null, incoming: ShellSnapshot): ShellSnapshot {
  const sessions = shareKeyedList(previous?.sessions ?? [], incoming.sessions, (item) => item.id, equalSessionSummary)
  const tabs = shareKeyedList(previous?.window.tabs ?? [], incoming.window.tabs, (item) => item.tabId, equalTabSummary)
  const agentTabs = shareKeyedList(
    previous?.window.agentTabs ?? [],
    incoming.window.agentTabs,
    (item) => item.tabId,
    equalAgentTabSummary,
  )
  return markRaw({
    ...incoming,
    sessions,
    window: {
      ...incoming.window,
      tabs,
      agentTabs,
    },
  })
}

export function applySnapshotState(state: ShellStoreState, snapshot: ShellSnapshot): void {
  if (!state.connected) state.connected = true
  const shared = shareSnapshot(state.snapshot, snapshot)
  state.snapshot = shared
  if (state.projectionRevision !== shared.revision) state.projectionRevision = shared.revision
  const ui = state.ui
  if (ui.themePreference !== shared.app.preferences.themePreference) {
    ui.themePreference = shared.app.preferences.themePreference
  }
  if (ui.theme !== shared.app.effectiveTheme) {
    ui.theme = shared.app.effectiveTheme
  }
  applyViewMode(ui, shared.window.viewMode, shared.app.startedPackageIds)
  const incomingSurfaces = shared.window.surfaces ?? []
  if (incomingSurfaces.length > 0 || ui.surfaces.length > 0) {
    const nextSurfaces = shareKeyedList(
      ui.surfaces as unknown as Array<Record<string, unknown>>,
      incomingSurfaces as unknown as Array<Record<string, unknown>>,
      (item) => String(item['surfaceId'] ?? ''),
    ) as unknown as SurfaceSpec[]
    if (ui.surfaces !== nextSurfaces) ui.surfaces = nextSurfaces
  }
  const settingsSurface = ui.surfaces.find((surface) => surface.content.key === 'settings')
  if (settingsSurface !== undefined && settingsSurface.content.key === 'settings') {
    if (ui.settingsSection !== settingsSurface.content.props.section) {
      ui.settingsSection = settingsSurface.content.props.section
    }
  }
  const incomingDecisions = shared.window.decisions ?? []
  if (incomingDecisions.length > 0 || state.decisions.length > 0) {
    const nextDecisions = shareKeyedList(
      state.decisions as unknown as Array<Record<string, unknown>>,
      incomingDecisions as unknown as Array<Record<string, unknown>>,
      (item) => String(item['decisionId'] ?? ''),
    ) as unknown as DecisionView[]
    if (state.decisions !== nextDecisions) state.decisions = nextDecisions
  }
  const nextFocus = deriveFocusOwner(ui.surfaces, false, ui.rightView)
  if (!sameFocusOwner(state.focusOwner, nextFocus)) {
    state.focusOwner = nextFocus
  }
  if (shared.window.mirroringTabId === null && state.mirrorFrame !== null) state.mirrorFrame = null
}

export function applyProjectionState(state: ShellStoreState, projection: WindowProjection, force = false): void {
  if (!force && projection.revision <= state.projectionRevision && state.connected) return
  if (projection.viewKind === 'chrome') {
    applySnapshotState(state, {
      revision: projection.revision,
      app: projection.app,
      sessions: projection.sessions,
      windows: projection.windows,
      window: projection.window,
    })
    return
  }
  if (projection.viewKind === 'overlay') {
    if (!state.connected) state.connected = true
    if (state.projectionRevision !== projection.revision) state.projectionRevision = projection.revision
    const ui = state.ui
    if (ui.theme !== projection.effectiveTheme) ui.theme = projection.effectiveTheme
    const rect = state.overlayRect
    if (
      rect === null ||
      rect.x !== projection.overlayRect.x ||
      rect.y !== projection.overlayRect.y ||
      rect.width !== projection.overlayRect.width ||
      rect.height !== projection.overlayRect.height
    ) {
      state.overlayRect = projection.overlayRect
    }
    if (state.overlayUiScale !== projection.uiScale) state.overlayUiScale = projection.uiScale
    if (state.catcher !== projection.catcher) state.catcher = projection.catcher
    if (projection.decisions.length > 0 || state.decisions.length > 0) {
      const nextDecisions = shareKeyedList(
        state.decisions as unknown as Array<Record<string, unknown>>,
        projection.decisions as unknown as Array<Record<string, unknown>>,
        (item) => String(item['decisionId'] ?? ''),
      ) as unknown as DecisionView[]
      if (state.decisions !== nextDecisions) state.decisions = nextDecisions
    }
    if (projection.surfaces.length > 0 || ui.surfaces.length > 0) {
      const nextSurfaces = shareKeyedList(
        ui.surfaces as unknown as Array<Record<string, unknown>>,
        projection.surfaces as unknown as Array<Record<string, unknown>>,
        (item) => String(item['surfaceId'] ?? ''),
      ) as unknown as SurfaceSpec[]
      if (ui.surfaces !== nextSurfaces) ui.surfaces = nextSurfaces
    }
    if (projection.snapshot !== undefined) {
      const shared = shareSnapshot(state.snapshot, projection.snapshot)
      state.snapshot = shared
      if (ui.themePreference !== shared.app.preferences.themePreference) {
        ui.themePreference = shared.app.preferences.themePreference
      }
    } else if (state.snapshot !== null) {
      state.snapshot = null
    }
    const settingsSurface = ui.surfaces.find((surface) => surface.content.key === 'settings')
    if (settingsSurface !== undefined && settingsSurface.content.key === 'settings') {
      if (ui.settingsSection !== settingsSurface.content.props.section) {
        ui.settingsSection = settingsSurface.content.props.section
      }
    }
    state.notices = projection.notices
    if (!sameRect(state.noticeRect, projection.noticeRect)) state.noticeRect = projection.noticeRect
    if (!sameFocusOwner(state.focusOwner, projection.focusOwner)) state.focusOwner = projection.focusOwner
    const nextColor = projection.sessionColor ?? null
    if (state.sessionColor !== nextColor) state.sessionColor = nextColor
    const nextSessions = shareKeyedList(
      state.overlaySessions,
      projection.sessions,
      (item) => item.id,
      equalSessionSummary,
    )
    if (state.overlaySessions !== nextSessions) state.overlaySessions = nextSessions
    if (state.overlayActiveSessionId !== projection.activeSessionId) {
      state.overlayActiveSessionId = projection.activeSessionId
    }
    const nextTabs = shareKeyedList(state.overlayTabs, projection.tabs ?? [], (item) => item.tabId, equalTabSummary)
    if (state.overlayTabs !== nextTabs) state.overlayTabs = nextTabs
    const nextStarted = projection.startedPackageIds ?? []
    if (!sameStringList(state.overlayStartedPackageIds, nextStarted)) {
      state.overlayStartedPackageIds = [...nextStarted]
    }
    const nextInstalled = projection.installedPackages ?? []
    if (nextInstalled.length > 0 || state.overlayInstalledPackages.length > 0) {
      state.overlayInstalledPackages = [...nextInstalled]
    }
    const nextActiveTab =
      projection.activeTab !== null
        ? state.overlayActiveTab !== null && equalTabSummary(state.overlayActiveTab, projection.activeTab)
          ? state.overlayActiveTab
          : markRaw(projection.activeTab)
        : null
    if (state.overlayActiveTab !== nextActiveTab) state.overlayActiveTab = nextActiveTab
    if (state.overlayPlatform !== projection.platform) state.overlayPlatform = projection.platform
    if (state.overlayMcpSocketPath !== projection.mcpSocketPath) {
      state.overlayMcpSocketPath = projection.mcpSocketPath
    }
    if (state.overlayMcpBridgePath !== projection.mcpBridgePath) {
      state.overlayMcpBridgePath = projection.mcpBridgePath
    }
    const nextHttpUrl = projection.mcpHttpUrl ?? ''
    if (state.overlayMcpHttpUrl !== nextHttpUrl) state.overlayMcpHttpUrl = nextHttpUrl
    if (state.overlayBookmarksRevision !== projection.bookmarksRevision) {
      state.overlayBookmarksRevision = projection.bookmarksRevision
    }
    if (
      projection.defaultBookmarkScope !== undefined &&
      state.overlayDefaultBookmarkScope !== projection.defaultBookmarkScope
    ) {
      state.overlayDefaultBookmarkScope = projection.defaultBookmarkScope
    }
    if (state.overlayInboxCount !== projection.inboxCount) state.overlayInboxCount = projection.inboxCount
    const nextAgentTabs = shareKeyedList(
      state.overlayAgentTabs,
      projection.agentTabs,
      (item) => item.tabId,
      equalAgentTabSummary,
    )
    if (state.overlayAgentTabs !== nextAgentTabs) state.overlayAgentTabs = nextAgentTabs
    if (state.overlayMirroringTabId !== projection.mirroringTabId) {
      state.overlayMirroringTabId = projection.mirroringTabId
    }
    const find = state.overlayFind
    if (
      find.open !== projection.find.open ||
      find.query !== projection.find.query ||
      find.matches !== projection.find.matches ||
      find.activeMatchOrdinal !== projection.find.activeMatchOrdinal
    ) {
      state.overlayFind = projection.find
    }
    if (projection.downloadsRevision !== undefined && state.overlayDownloadsRevision !== projection.downloadsRevision) {
      state.overlayDownloadsRevision = projection.downloadsRevision
    }
    if (
      projection.hasActiveDownloads !== undefined &&
      state.overlayHasActiveDownloads !== projection.hasActiveDownloads
    ) {
      state.overlayHasActiveDownloads = projection.hasActiveDownloads
    }
    if (
      projection.activeDownloadCount !== undefined &&
      state.overlayActiveDownloadCount !== projection.activeDownloadCount
    ) {
      state.overlayActiveDownloadCount = projection.activeDownloadCount
    }
  }
}

export function applyOverlayNoticesState(
  state: ShellStoreState,
  payload: {
    effectiveTheme: 'dark' | 'light'
    uiScale: number
    overlayRect: ViewportRect
    noticeRect: ViewportRect | null
    notices: NoticeSpec[]
  },
): void {
  if (!state.connected) state.connected = true
  if (state.ui.theme !== payload.effectiveTheme) state.ui.theme = payload.effectiveTheme
  if (state.overlayUiScale !== payload.uiScale) state.overlayUiScale = payload.uiScale
  if (!sameRect(state.overlayRect, payload.overlayRect)) state.overlayRect = payload.overlayRect
  if (!sameRect(state.noticeRect, payload.noticeRect)) state.noticeRect = payload.noticeRect
  state.notices = payload.notices
}

export function applyOverlaySurfacesState(
  state: ShellStoreState,
  payload: {
    overlayRect: ViewportRect
    catcher: ViewportRect | null
    surfaces: SurfaceSpec[]
    noticeRect: ViewportRect | null
  },
): void {
  if (!state.connected) state.connected = true
  if (!sameRect(state.overlayRect, payload.overlayRect)) state.overlayRect = payload.overlayRect
  if (!sameRect(state.catcher, payload.catcher)) state.catcher = payload.catcher
  if (!sameRect(state.noticeRect, payload.noticeRect)) state.noticeRect = payload.noticeRect
  if (payload.surfaces.length > 0 || state.ui.surfaces.length > 0) {
    const nextSurfaces = shareKeyedList(
      state.ui.surfaces as unknown as Array<Record<string, unknown>>,
      payload.surfaces as unknown as Array<Record<string, unknown>>,
      (item) => String(item['surfaceId'] ?? ''),
    ) as unknown as SurfaceSpec[]
    if (state.ui.surfaces !== nextSurfaces) state.ui.surfaces = nextSurfaces
  }
}
