/**
 * 壳层全局状态（Pinia）：main 推送投影的只读镜像 + 纯 ephemeral UI。
 *
 * 规则（`docs/design/01-browser/window-and-surface.md` §9、W1 / W2、I9）：
 * - 视图模式、浮层栈、主题偏好、一次性提示全部由 main 持有；壳层只读投影、只发意图；
 * - 组件直接读 `ui.surfaces` / `viewMode`，禁止 `LegacyOverlay` 与 `*Open` 布尔派生。
 */
import { markRaw } from 'vue'
import { defineStore } from 'pinia'
import type {
  AgentTabSummary,
  BookmarkScope,
  CloseBehavior,
  CommandInput,
  CommandName,
  CommandOutput,
  DataPanelId,
  DecisionView,
  EffectiveTheme,
  FindStateView,
  FocusOwner,
  InstalledPackageView,
  InvokeResult,
  MirrorFrame,
  NoticeEvent,
  NoticeSeverity,
  NoticeSpec,
  Outbound,
  OverlayAnchorRect,
  SessionSummary,
  PointDelta,
  SettingsSectionView,
  ShellSnapshot,
  SurfaceRequest,
  SurfaceSpec,
  TabSummary,
  ThemePreference,
  UiCommand,
  ViewportRect,
  WindowProjection,
  WindowViewModeView,
} from '@ginko/contracts'
import {
  DEFAULT_DATA_PANEL_ID,
  DEFAULT_THEME_PREFERENCE,
  isKnownDomainEventType,
  resolveEffectiveTheme,
} from '@ginko/contracts'
import { getBridge } from './bridge'

export type RightViewMode = 'session' | 'package' | 'settings'
export type PersonalDataSection = 'downloads' | 'history' | 'bookmarks'
export type PackageId = string
export type SettingsSection = SettingsSectionView
export type ShellTheme = EffectiveTheme

export type UiState = {
  rightView: RightViewMode
  activePackageId: PackageId | null
  settingsSection: SettingsSection
  /** 平台工作台一级经营视角或自定义路由（main 的 viewMode 是权威）。 */
  dataPanel: DataPanelId | string
  sidebarCollapsed: boolean
  /** 侧栏展开/收起过渡期间捕获的网页视口快照（JPEG Data URL）；由 PageViewport 1:1 左上贴合渲染。 */
  viewportSnapshotUrl: string | null
  /** 侧栏正在执行快照桥接过渡（抑制中间帧 ResizeObserver 上报）。 */
  sidebarBridging: boolean
  themePreference: ThemePreference
  theme: ShellTheme
  /** main 权威浮层栈的只读投影。 */
  surfaces: SurfaceSpec[]
  addressBarFocusedAt: number
  /** 由 `ginko://pkg/install` 深度链接带入的待预览安装请求（壳层瞬态）。 */
  pendingPackageInstall: { packageId: string; version?: string } | null
  /** 原生右键菜单派发给书签管理器的待消费局部 UI 指令。 */
  pendingBookmarkManagerCommand: {
    seq: number
    command: Extract<
      UiCommand,
      { type: 'bookmarks-manager-action' | 'bookmarks-manager-create' | 'bookmarks-manager-tree' }
    >
  } | null
  /** 原生右键菜单派发给地址栏输入框的剪切 / 粘贴 / 全选指令。 */
  pendingAddressBarCommand: {
    seq: number
    command: Extract<UiCommand, { type: 'address-bar-edit' }>
  } | null
  /** 原生右键菜单派发给密码管理分栏的查看 / 编辑 / 刷新指令。 */
  pendingPasswordManagerCommand: {
    seq: number
    command: Extract<UiCommand, { type: 'passwords-manager-action' }>
  } | null
  /** 浏览历史列表刷新序号（供主进程右键删除后即时同步）。 */
  historyReloadToken: number
}

/** 系统当前是否偏好深色（仅用于乐观渲染；权威是 main 的 effectiveTheme）。 */
function systemPrefersDark(): boolean {
  try {
    return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true
  } catch {
    return true
  }
}

/** 快捷键打开气泡而无点击按钮元素时的右上默认锚点。 */
function defaultToolbarAnchorRect(): OverlayAnchorRect {
  const width = globalThis.innerWidth ?? 1280
  return { x: Math.max(240, width - 84), y: 74, width: 26, height: 26 }
}

const SIDEBAR_COLLAPSED_KEY = 'ginko.sidebarCollapsed'
const SIDEBAR_TRANSITION_MS = 220
const SIDEBAR_FALLBACK_COMMIT_MS = SIDEBAR_TRANSITION_MS + 90
/** 出站事件渲染侧去重 LRU 上限（event-plane.md §4）。 */
export const MAX_SEEN_EVENT_IDS = 256

function rememberSeenEventId(seen: Set<string>, id: string): boolean {
  if (seen.has(id)) {
    seen.delete(id)
    seen.add(id)
    return false
  }
  seen.add(id)
  if (seen.size > MAX_SEEN_EVENT_IDS) {
    const oldest = seen.values().next().value
    if (oldest !== undefined) seen.delete(oldest)
  }
  return true
}

let sidebarTransitionSeq = 0
let uiCommandDispatchSeq = 0
let sidebarFallbackTimer: ReturnType<typeof setTimeout> | null = null
let viewportMeasureFn: (() => ViewportRect | null) | null = null

function prefersReducedMotion(): boolean {
  try {
    return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  } catch {
    return false
  }
}

async function waitNextPaintFrames(count = 2): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') return
  for (let i = 0; i < count; i += 1) {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    })
  }
}

async function waitImageDecodedAndPainted(url: string): Promise<void> {
  if (typeof Image !== 'undefined') {
    await new Promise<void>((resolve) => {
      const img = new Image()
      img.src = url
      if (typeof img.decode === 'function') {
        void img.decode().then(
          () => resolve(),
          () => resolve(),
        )
      } else {
        img.onload = () => resolve()
        img.onerror = () => resolve()
      }
    })
  }
  await waitNextPaintFrames(2)
}

function readSidebarCollapsed(): boolean {
  try {
    return globalThis.localStorage?.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

function persistSidebarCollapsed(collapsed: boolean): void {
  try {
    globalThis.localStorage?.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {
    // 隐私模式 / 存储不可用：只影响持久化，不影响本次折叠
  }
}

const initialUiState = (): UiState => {
  const themePreference: ThemePreference = DEFAULT_THEME_PREFERENCE
  return {
    rightView: 'session',
    activePackageId: null,
    settingsSection: 'pairing',
    dataPanel: DEFAULT_DATA_PANEL_ID,
    sidebarCollapsed: readSidebarCollapsed(),
    viewportSnapshotUrl: null,
    sidebarBridging: false,
    themePreference,
    theme: resolveEffectiveTheme(themePreference, systemPrefersDark()),
    surfaces: [],
    addressBarFocusedAt: 0,
    pendingPackageInstall: null,
    pendingBookmarkManagerCommand: null,
    pendingAddressBarCommand: null,
    pendingPasswordManagerCommand: null,
    historyReloadToken: 0,
  }
}

function pickStartedPackageId(startedPackageIds: readonly string[], current: string | null): string | null {
  if (current !== null && startedPackageIds.includes(current)) return current
  return startedPackageIds[0] ?? null
}

function applyDataView(ui: UiState, panel: DataPanelId, startedPackageIds: readonly string[]): void {
  if (ui.rightView !== 'package') ui.rightView = 'package'
  if (ui.dataPanel !== panel) ui.dataPanel = panel
  const nextPkg = pickStartedPackageId(startedPackageIds, ui.activePackageId)
  if (ui.activePackageId !== nextPkg) ui.activePackageId = nextPkg
}

function applyViewMode(ui: UiState, mode: WindowViewModeView, startedPackageIds: readonly string[] = []): void {
  if (mode.kind === 'browse' || mode.kind === 'theatre') {
    if (ui.rightView !== 'session') ui.rightView = 'session'
    return
  }
  if (mode.kind === 'workspace') {
    if (ui.rightView !== 'package') ui.rightView = 'package'
    if (ui.activePackageId !== mode.packageId) ui.activePackageId = mode.packageId
    const nextPanel = mode.panel ?? DEFAULT_DATA_PANEL_ID
    if (ui.dataPanel !== nextPanel) ui.dataPanel = nextPanel
    return
  }
  if (mode.kind === 'data') {
    applyDataView(ui, mode.panel, startedPackageIds)
    return
  }
  if (mode.kind === 'app') {
    if (mode.route === 'data') {
      applyDataView(ui, DEFAULT_DATA_PANEL_ID, startedPackageIds)
      return
    }
    const nextRight: RightViewMode = mode.route?.startsWith('pkg:')
      ? 'package'
      : mode.route?.startsWith('settings')
        ? 'settings'
        : 'session'
    if (ui.rightView !== nextRight) ui.rightView = nextRight
    return
  }
  if (ui.rightView !== 'settings') ui.rightView = 'settings'
  if (ui.settingsSection !== mode.section) ui.settingsSection = mode.section
}

function sameFocusOwner(a: FocusOwner, b: FocusOwner): boolean {
  if (a === b) return true
  if (typeof a === 'string' || typeof b === 'string') return false
  return a.surface === b.surface
}

function deriveFocusOwner(surfaces: SurfaceSpec[], shieldActive: boolean, rightView: RightViewMode): FocusOwner {
  const topModal = surfaces.findLast((surface) => surface.modality === 'window')
  if (topModal !== undefined) return { surface: topModal.surfaceId }
  if (shieldActive) return 'shield'
  if (rightView === 'package') return 'plugin'
  if (rightView === 'settings') return 'chrome'
  return 'page'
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

function lookupSessionById(sessions: readonly SessionSummary[], id: string | null | undefined): SessionSummary | null {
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

function lookupTabById(tabs: readonly TabSummary[], tabId: string | null | undefined): TabSummary | null {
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
  if (a === undefined || b === undefined) return false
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

type ShellStoreState = {
  snapshot: ShellSnapshot | null
  connected: boolean
  projectionRevision: number
  ui: UiState
  mirrorFrame: MirrorFrame | null
  notices: NoticeSpec[]
  seenEventIds: Set<string>
  overlayRect: ViewportRect | null
  overlayUiScale: number
  catcher: ViewportRect | null
  decisions: DecisionView[]
  focusOwner: FocusOwner
  sessionColor: string | null
  overlaySessions: SessionSummary[]
  overlayActiveSessionId: string | null
  overlayActiveTab: TabSummary | null
  overlayTabs: TabSummary[]
  overlayStartedPackageIds: string[]
  overlayInstalledPackages: InstalledPackageView[]
  overlayPlatform: 'macos' | 'windows' | 'linux'
  overlayMcpSocketPath: string
  overlayMcpBridgePath: string
  overlayMcpHttpUrl: string
  overlayBookmarksRevision: number
  overlayDefaultBookmarkScope: BookmarkScope
  overlayInboxCount: number
  overlayAgentTabs: AgentTabSummary[]
  overlayMirroringTabId: string | null
  overlayFind: FindStateView
}

const createInitialShellState = (): ShellStoreState => ({
  snapshot: null,
  connected: false,
  projectionRevision: 0,
  ui: initialUiState(),
  mirrorFrame: null,
  /** 通知平面镜像（仅 notice 渲染器使用；其他渲染器保持空数组）。 */
  notices: [],
  /** 已消费事件 id 有界 LRU 去重集（防重连回放重复执行副作用）。 */
  seenEventIds: markRaw(new Set<string>()),
  overlayRect: null,
  /** 浮层视图已应用的整体缩放；DIP→文档内 CSS px 的唯一换算因子（见 `overlay-geometry.ts`）。 */
  overlayUiScale: 1,
  catcher: null,
  decisions: [],
  focusOwner: 'page',
  sessionColor: null,
  /** 浮层投影的最小切片（overlay 渲染器拿不到 chrome 快照）。 */
  overlaySessions: [],
  overlayActiveSessionId: null,
  overlayActiveTab: null,
  overlayTabs: [],
  overlayStartedPackageIds: [],
  overlayInstalledPackages: [],
  overlayPlatform: 'macos',
  overlayMcpSocketPath: '',
  overlayMcpBridgePath: '',
  overlayMcpHttpUrl: '',
  overlayBookmarksRevision: 0,
  overlayDefaultBookmarkScope: 'global',
  overlayInboxCount: 0,
  overlayAgentTabs: [],
  overlayMirroringTabId: null,
  overlayFind: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
})

function applySnapshotState(state: ShellStoreState, snapshot: ShellSnapshot): void {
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

function applyProjectionState(state: ShellStoreState, projection: WindowProjection, force = false): void {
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
    return
  }
  if (!state.connected) state.connected = true
  state.projectionRevision = projection.revision
  if (state.ui.theme !== projection.effectiveTheme) state.ui.theme = projection.effectiveTheme
  state.notices = projection.notices
}

function applyNoticeEventState(state: ShellStoreState, event: NoticeEvent): void {
  if (event.v !== 1) return
  if (event.type === 'notice.show') {
    const index = state.notices.findIndex((notice) => notice.noticeId === event.notice.noticeId)
    if (index >= 0) state.notices.splice(index, 1, event.notice)
    else state.notices.push(event.notice)
    return
  }
  if (event.type === 'notice.hide') {
    state.notices = state.notices.filter((notice) => notice.noticeId !== event.noticeId)
  }
}

export const useShellStore = defineStore('shell', {
  state: createInitialShellState,
  getters: {
    sessions(state) {
      return state.snapshot?.sessions ?? state.overlaySessions
    },
    activeSession(state) {
      const id = state.snapshot?.window.activeSessionId ?? state.overlayActiveSessionId
      const sessions = state.snapshot?.sessions ?? state.overlaySessions
      return lookupSessionById(sessions, id)
    },
    tabs(state) {
      return state.snapshot?.window.tabs ?? state.overlayTabs
    },
    activeTab(state) {
      if (state.snapshot === null) return state.overlayActiveTab
      return lookupTabById(state.snapshot.window.tabs, state.snapshot.window.activeTabId)
    },
    maxVisibleTabsPerSession(state) {
      return state.snapshot?.window.maxVisibleTabsPerSession ?? 50
    },
    activeTabBookmarked(state) {
      return state.snapshot?.window.activeTabBookmarked ?? false
    },
    bookmarksRevision(state) {
      return state.snapshot?.window.bookmarksRevision ?? state.overlayBookmarksRevision
    },
    defaultBookmarkScope(state): BookmarkScope {
      return state.snapshot?.app.preferences.defaultBookmarkScope ?? state.overlayDefaultBookmarkScope
    },
    downloads(state) {
      return state.snapshot?.window.downloads ?? []
    },
    find(state) {
      return state.snapshot?.window.find ?? state.overlayFind
    },
    canGoBack(state) {
      return state.snapshot?.window.canGoBack ?? false
    },
    canGoForward(state) {
      return state.snapshot?.window.canGoForward ?? false
    },
    isDefaultBrowser(state) {
      return state.snapshot?.app.isDefaultBrowser ?? false
    },
    platform(state) {
      return state.snapshot?.app.platform ?? 'macos'
    },
    installedPackages(state) {
      return state.snapshot?.app.installedPackages ?? state.overlayInstalledPackages
    },
    packageStore(state) {
      return state.snapshot?.app.packageStore ?? null
    },
    startedPackageIds(state) {
      return state.snapshot?.app.startedPackageIds ?? state.overlayStartedPackageIds
    },
    /** 运行中的平台包图（配置态看 `startedPackageIds`，运行态看这里；两者差集即 degraded）。 */
    packageGraphs(state) {
      return state.snapshot?.app.packageGraphs ?? []
    },
    windows(state) {
      return state.snapshot?.windows ?? []
    },
    /** 栈顶浮层（按键路由 / 决定解析用）。 */
    topSurface(state): SurfaceSpec | null {
      const list = state.ui.surfaces
      return list[list.length - 1] ?? null
    },
  },
  actions: {
    applySnapshot(snapshot: ShellSnapshot) {
      applySnapshotState(this.$state, snapshot)
    },
    applyProjection(projection: WindowProjection, force = false) {
      applyProjectionState(this.$state, projection, force)
    },
    applyOutbound(outbound: Outbound) {
      const state = this.$state
      if (outbound.t === 'welcome' || outbound.t === 'reset') {
        state.projectionRevision = -1
        applyProjectionState(state, outbound.projection, true)
        return
      }
      if (outbound.t === 'projection') {
        applyProjectionState(state, outbound.projection)
        return
      }
      if (outbound.t === 'event') {
        if (!isKnownDomainEventType(outbound.event.type)) return
        const eventId = outbound.event.id
        if (typeof eventId === 'string' && eventId !== '' && !rememberSeenEventId(state.seenEventIds, eventId)) return
        if (outbound.event.type.startsWith('notice.')) {
          const payload = outbound.event.payload as NoticeEvent | null
          if (payload !== null && typeof payload === 'object' && 'type' in payload) {
            applyNoticeEventState(state, payload)
          }
        }
        return
      }
      if (outbound.t === 'command') {
        void this.handleUiCommand(outbound.command)
        return
      }
      if (outbound.t === 'latest' && outbound.channel === 'mirror') state.mirrorFrame = markRaw(outbound.frame)
    },
    /** 兼容旧代码的提示入口：统一交给 main 持有与投递（几何才准确）。 */
    pushNotice(kind: 'error' | 'info', message: string, dedupeKey?: string) {
      const severity: NoticeSeverity = kind === 'error' ? 'error' : 'info'
      void getBridge()
        .invoke('notice_raise', {
          severity,
          message,
          ...(dedupeKey !== undefined ? { dedupeKey } : {}),
        })
        .catch(() => {
          // 提示失败不阻塞业务；也不得反向触发提示（避免递归）
        })
    },
    dismissNotice(noticeId: string) {
      this.notices = this.notices.filter((notice) => notice.noticeId !== noticeId)
      void getBridge()
        .invoke('notice_dismiss', { noticeId })
        .catch(() => {})
    },
    setNoticeExpanded(noticeId: string, expanded: boolean) {
      // 主进程先行扩容后再下发展开态，避免壳层在旧视口高度内抢跑渲染导致顶部裁切。
      void getBridge()
        .invoke('notice_setExpanded', { noticeId, expanded })
        .catch(() => {})
    },
    applyNoticeEvent(event: NoticeEvent) {
      applyNoticeEventState(this.$state, event)
    },
    /**
     * 数据视图专用：返回完整信封（含错误码），供导入向导区分 `NEEDS_HUMAN(file_dialog_required)`
     * 与真实失败；普通业务动作仍用 {@link invoke}（统一提示）。
     */
    async invokeResult<C extends CommandName>(
      channel: C,
      payload: CommandInput<C>,
    ): Promise<InvokeResult<CommandOutput<C>>> {
      return getBridge().invoke(channel, payload)
    },
    async invoke<C extends CommandName>(channel: C, payload: CommandInput<C>): Promise<CommandOutput<C> | null> {
      const result: InvokeResult<CommandOutput<C>> = await getBridge().invoke(channel, payload)
      if (!result.ok) {
        // nextAction 是给 Agent 排错用的英文指令，不能糊到人脸上；code 留给诊断日志。
        this.pushNotice('error', result.error.message)
        return null
      }
      return result.data
    },
    async setViewMode(mode: WindowViewModeView): Promise<void> {
      const previous = {
        rightView: this.ui.rightView,
        activePackageId: this.ui.activePackageId,
        settingsSection: this.ui.settingsSection,
        dataPanel: this.ui.dataPanel,
      }
      applyViewMode(this.ui, mode, this.snapshot?.app.startedPackageIds ?? [])
      const result = await this.invoke('ui_setViewMode', { mode })
      // main 拒绝（未启动的包 / 未实现的沉浸模式 / 零启动看板）时回滚乐观投影，等下一次快照校正
      if (result === null) Object.assign(this.ui, previous)
    },
    /** 打开一个浮层（壳层只能开无决定浮层；安全决定由 main 发起）。 */
    async openSurface(request: SurfaceRequest): Promise<string | null> {
      const result = await this.invoke('ui_openSurface', { surface: request })
      return result?.surfaceId ?? null
    },
    async closeSurface(surfaceId: string): Promise<void> {
      await this.invoke('ui_closeSurface', { surfaceId })
    },
    async closeActiveOverlay(): Promise<void> {
      const top = this.topSurface
      if (top === null) return
      await this.closeSurface(top.surfaceId)
    },
    async closeSurfaceByKey(key: string): Promise<void> {
      const surface = this.ui.surfaces.find((item) => item.content.key === key)
      if (surface !== undefined) await this.closeSurface(surface.surfaceId)
    },
    async resolveDecision(decisionId: string, actionId: string, reason?: string): Promise<void> {
      await this.invoke('ui_resolveDecision', {
        decisionId,
        actionId,
        ...(reason !== undefined ? { reason } : {}),
      })
    },
    /** 方式 A：切到左上已启动平台包的工作台页（保留上次停留视角；首次打开落总览）。 */
    async selectPackageView(packageId: PackageId, panel?: DataPanelId | string): Promise<void> {
      if (!(this.snapshot?.app.startedPackageIds ?? []).includes(packageId)) return
      const resolvedPanel = panel ?? this.ui.dataPanel ?? DEFAULT_DATA_PANEL_ID
      await this.setViewMode({ kind: 'workspace', packageId, panel: resolvedPanel })
    },
    async startPackage(packageId: PackageId): Promise<boolean> {
      return (await this.invoke('pkg_start', { packageId })) !== null
    },
    async stopPackage(packageId: PackageId): Promise<boolean> {
      return (await this.invoke('pkg_stop', { packageId })) !== null
    },
    async refreshPackageStore(force = false) {
      if (!force) {
        const result = await this.invokeResult('pkg_store_refresh', { force: false })
        return result.ok ? result.data : null
      }
      return this.invoke('pkg_store_refresh', { force: true })
    },
    async previewPackageInstall(packageId: PackageId, version?: string) {
      return this.invoke('pkg_store_preview', {
        packageId,
        ...(version === undefined ? {} : { version }),
      })
    },
    async installPackage(packageId: PackageId, version?: string, expectedDirSha256?: string) {
      return this.invoke('pkg_install', {
        packageId,
        ...(version === undefined ? {} : { version }),
        ...(expectedDirSha256 === undefined ? {} : { expectedDirSha256 }),
      })
    },
    async upgradePackage(packageId: PackageId, version?: string, expectedDirSha256?: string) {
      return this.invoke('pkg_upgrade', {
        packageId,
        ...(version === undefined ? {} : { version }),
        ...(expectedDirSha256 === undefined ? {} : { expectedDirSha256 }),
      })
    },
    async rollbackPackage(packageId: PackageId, targetVersion: string) {
      return this.invoke('pkg_rollback', { packageId, targetVersion })
    },
    async uninstallPackage(packageId: PackageId): Promise<boolean> {
      return (await this.invoke('pkg_uninstall', { packageId })) !== null
    },
    clearPendingPackageInstall(): void {
      this.ui.pendingPackageInstall = null
    },
    async selectSessionView(): Promise<void> {
      await this.setViewMode({ kind: 'browse' })
    },
    /** 方式 A：打开已启动平台包的看板（`kind: 'data'` 映射到 package + dashboard）。 */
    async selectDataView(panel: DataPanelId = DEFAULT_DATA_PANEL_ID): Promise<void> {
      if ((this.snapshot?.app.startedPackageIds ?? []).length === 0) {
        this.pushNotice('info', '请先在设置启动平台包，再打开看板')
        return
      }
      await this.setViewMode({ kind: 'data', panel })
    },
    /** 工作台内切换一级经营视角（保留当前平台包归属，仍经 main 的 viewMode）。 */
    async selectDataPanel(panel: DataPanelId): Promise<void> {
      const started = this.snapshot?.app.startedPackageIds ?? []
      const packageId = pickStartedPackageId(started, this.ui.activePackageId)
      if (this.ui.rightView === 'package' && this.ui.dataPanel === panel && this.ui.activePackageId === packageId) {
        return
      }
      if (packageId !== null) {
        await this.setViewMode({ kind: 'workspace', packageId, panel })
        return
      }
      await this.selectDataView(panel)
    },
    async selectSettingsView(section: SettingsSection = 'pairing'): Promise<void> {
      await this.setViewMode({ kind: 'settings', section })
    },
    async openSettingsFromOverlay(section: SettingsSection): Promise<void> {
      await this.closeActiveOverlay()
      await this.selectSettingsView(section)
    },
    /** 打开个人数据设置分栏（下载 / 历史 / 书签）；先关浮层，避免 overlay 与设置页叠层。 */
    async openPersonalDataSection(section: PersonalDataSection): Promise<void> {
      await this.closeActiveOverlay()
      await this.selectSettingsView(section)
    },
    registerViewportMeasurer(fn: (() => ViewportRect | null) | null, expected?: () => ViewportRect | null): void {
      if (fn === null && expected !== undefined && viewportMeasureFn !== expected) return
      viewportMeasureFn = fn
    },
    async toggleSidebarCollapsed(): Promise<void> {
      const flip = (): void => {
        this.ui.sidebarCollapsed = !this.ui.sidebarCollapsed
        persistSidebarCollapsed(this.ui.sidebarCollapsed)
      }
      // 动画中途再次触发：复用当前已就位的快照直接反向，并续期主进程 hold 保护定时器。
      if (this.ui.sidebarBridging) {
        const seq = ++sidebarTransitionSeq
        if (sidebarFallbackTimer !== null) clearTimeout(sidebarFallbackTimer)
        flip()
        const rect = viewportMeasureFn?.()
        if (rect !== null && rect !== undefined) {
          void this.invoke('layout_reportViewport', { rect, transition: 'hold' }).catch(() => {})
        }
        sidebarFallbackTimer = setTimeout(() => {
          sidebarFallbackTimer = null
          void this.finishSidebarTransition(seq)
        }, SIDEBAR_FALLBACK_COMMIT_MS)
        return
      }
      const rect = viewportMeasureFn?.() ?? null
      const mirroring = (this.snapshot?.window.mirroringTabId ?? null) !== null
      const isBridgeableView =
        (this.ui.rightView === 'session' && !mirroring && this.activeTab !== null) ||
        (this.ui.rightView === 'package' && this.ui.activePackageId !== null)
      const canBridge =
        isBridgeableView && rect !== null && rect.width > 0 && rect.height > 0 && !prefersReducedMotion()
      if (!canBridge) {
        flip()
        return
      }
      const seq = ++sidebarTransitionSeq
      let snapshotDataUrl: string | null = null
      try {
        const captured = await this.invoke('layout_reportViewport', { rect, transition: 'capture' })
        snapshotDataUrl = captured?.snapshotDataUrl ?? null
      } catch {
        snapshotDataUrl = null
      }
      if (seq !== sidebarTransitionSeq) return
      const stillBridgeable = () =>
        (this.ui.rightView === 'session' && (this.snapshot?.window.mirroringTabId ?? null) === null) ||
        (this.ui.rightView === 'package' && this.ui.activePackageId !== null)
      if (snapshotDataUrl === null || !stillBridgeable()) {
        flip()
        return
      }
      this.ui.viewportSnapshotUrl = snapshotDataUrl
      await waitImageDecodedAndPainted(snapshotDataUrl)
      if (seq !== sidebarTransitionSeq || !stillBridgeable()) {
        if (seq === sidebarTransitionSeq) this.ui.viewportSnapshotUrl = null
        return
      }
      this.ui.sidebarBridging = true
      try {
        await this.invoke('layout_reportViewport', { rect, transition: 'hold' })
      } catch {
        this.ui.sidebarBridging = false
        this.ui.viewportSnapshotUrl = null
        flip()
        return
      }
      if (seq !== sidebarTransitionSeq) return
      flip()
      if (sidebarFallbackTimer !== null) clearTimeout(sidebarFallbackTimer)
      sidebarFallbackTimer = setTimeout(() => {
        sidebarFallbackTimer = null
        void this.finishSidebarTransition(seq)
      }, SIDEBAR_FALLBACK_COMMIT_MS)
    },
    async finishSidebarTransition(expectedSeq?: number): Promise<void> {
      if (expectedSeq !== undefined && expectedSeq !== sidebarTransitionSeq) return
      if (!this.ui.sidebarBridging) return
      const seq = sidebarTransitionSeq
      if (sidebarFallbackTimer !== null) {
        clearTimeout(sidebarFallbackTimer)
        sidebarFallbackTimer = null
      }
      this.ui.sidebarBridging = false
      const rect = viewportMeasureFn?.() ?? { x: 0, y: 0, width: 0, height: 0 }
      await this.invoke('layout_reportViewport', { rect, transition: 'commit' }).catch(() => {})
      await waitNextPaintFrames(2)
      if (seq === sidebarTransitionSeq) {
        this.ui.viewportSnapshotUrl = null
      }
    },
    abortSidebarBridge(): void {
      sidebarTransitionSeq += 1
      if (sidebarFallbackTimer !== null) {
        clearTimeout(sidebarFallbackTimer)
        sidebarFallbackTimer = null
      }
      const wasBridging = this.ui.sidebarBridging
      this.ui.sidebarBridging = false
      this.ui.viewportSnapshotUrl = null
      if (wasBridging) {
        const rect = viewportMeasureFn?.() ?? { x: 0, y: 0, width: 0, height: 0 }
        void this.invoke('layout_reportViewport', { rect, transition: 'commit' }).catch(() => {})
      }
    },
    async setThemePreference(preference: ThemePreference): Promise<void> {
      this.ui.themePreference = preference
      this.ui.theme = resolveEffectiveTheme(preference, systemPrefersDark())
      await this.invoke('ui_setThemePreference', { preference })
    },
    async setCloseBehavior(behavior: CloseBehavior): Promise<void> {
      await this.invoke('settings_update', { patch: { closeBehavior: behavior } })
    },
    /** 系统深浅变化（权威是 main；这里只做同帧乐观更新，随后被快照校正）。 */
    applySystemTheme(prefersDark: boolean): void {
      if (this.ui.themePreference !== 'system') return
      this.ui.theme = resolveEffectiveTheme('system', prefersDark)
    },
    async openIdentitySwitcher(): Promise<void> {
      await this.openSurface({ band: 'modal', content: { key: 'identity-switcher' } })
    },
    async closeIdentitySwitcher(): Promise<void> {
      await this.closeSurfaceByKey('identity-switcher')
    },
    async openCommandPalette(): Promise<void> {
      await this.openIdentitySwitcher()
    },
    async closeCommandPalette(): Promise<void> {
      await this.closeIdentitySwitcher()
    },
    async toggleCommandPalette(): Promise<void> {
      const existing = this.ui.surfaces.find((surface) => surface.content.key === 'identity-switcher')
      if (existing !== undefined) {
        await this.closeSurface(existing.surfaceId)
        return
      }
      await this.openIdentitySwitcher()
    },
    async openIdentityEditor(mode: 'create' | 'edit', sessionId?: string): Promise<void> {
      await this.openSurface({
        band: 'modal',
        content: {
          key: 'identity-editor',
          props: { mode, ...(sessionId !== undefined ? { sessionId } : {}) },
        },
      })
    },
    async closeIdentityEditor(): Promise<void> {
      await this.closeSurfaceByKey('identity-editor')
    },
    async openIdentityExposure(sessionId: string): Promise<void> {
      await this.openSurface({
        band: 'modal',
        content: {
          key: 'identity-exposure',
          props: { sessionId },
        },
      })
    },
    async closeIdentityExposure(): Promise<void> {
      await this.closeSurfaceByKey('identity-exposure')
    },
    async openAnchoredPopover(
      panel: 'agent-tabs' | 'bookmarks' | 'bookmark-star' | 'history' | 'downloads' | 'permissions',
      anchor: OverlayAnchorRect = defaultToolbarAnchorRect(),
    ): Promise<void> {
      const key = `popover:${panel}` as const
      const existing = this.ui.surfaces.find((surface) => surface.content.key === key)
      if (existing !== undefined) {
        await this.closeSurface(existing.surfaceId)
        return
      }
      await this.openSurface({
        band: 'float',
        geometry: { kind: 'anchored', anchor },
        content: { key },
        dismissal: { outside: 'close', esc: true },
      })
    },
    async openToolbarItemMenu(
      itemKey: import('@ginko/contracts').AddressBarPinKey,
      anchor: OverlayAnchorRect = defaultToolbarAnchorRect(),
    ): Promise<void> {
      await this.closeSurfaceByKey('popover:toolbar-item-menu')
      await this.openSurface({
        band: 'float',
        geometry: { kind: 'anchored', anchor },
        content: { key: 'popover:toolbar-item-menu', props: { itemKey } },
        dismissal: { outside: 'close', esc: true },
      })
    },
    /** 非模态收件箱拖拽：只报增量，main 夹取。 */
    async moveFloatingInbox(delta: PointDelta): Promise<void> {
      const surface = this.ui.surfaces.find((item) => item.content.key === 'inbox')
      if (surface === undefined) return
      await this.invoke('ui_moveSurface', { surfaceId: surface.surfaceId, delta })
    },
    async openPanel(
      panel:
        | 'migration'
        | 'settings'
        | 'history'
        | 'bookmarks'
        | 'bookmark-star'
        | 'downloads'
        | 'permissions'
        | 'inbox'
        | 'timeline',
      anchor?: OverlayAnchorRect,
    ): Promise<void> {
      if (panel === 'settings') return this.selectSettingsView('pairing')
      if (panel === 'migration') return this.selectSettingsView('migration')
      if (panel === 'timeline') return this.selectSettingsView('records')
      if (panel === 'inbox') {
        const existing = this.ui.surfaces.find((item) => item.content.key === 'inbox')
        if (existing !== undefined) return
        await this.openSurface({
          band: 'float',
          geometry: { kind: 'floating', dock: 'top-right' },
          content: { key: 'inbox' },
        })
        return
      }
      await this.openAnchoredPopover(panel, anchor ?? defaultToolbarAnchorRect())
    },
    async closePanel(
      panel:
        | 'migration'
        | 'settings'
        | 'history'
        | 'bookmarks'
        | 'bookmark-star'
        | 'downloads'
        | 'permissions'
        | 'inbox'
        | 'timeline',
    ): Promise<void> {
      if (panel === 'settings' || panel === 'migration' || panel === 'timeline') {
        await this.selectSessionView()
        return
      }
      await this.closeSurfaceByKey(panel === 'inbox' ? 'inbox' : `popover:${panel}`)
    },
    async reportPointerDown(region: 'chrome' | 'catcher'): Promise<void> {
      await this.invoke('ui_pointerDown', { region })
    },
    async handleUiCommand(command: UiCommand): Promise<void> {
      switch (command.type) {
        case 'open-identity-switcher':
          await this.openIdentitySwitcher()
          break
        case 'open-find':
          await this.selectSessionView()
          await this.invoke('find_start', {})
          break
        case 'find-next':
          // 查找条未打开时 Cmd/Ctrl+G 不应制造一条「查找未开启」错误提示。
          if (this.find.open) await this.invoke('find_next', { forward: true })
          break
        case 'find-prev':
          if (this.find.open) await this.invoke('find_next', { forward: false })
          break
        case 'open-downloads':
          await this.openPanel('downloads')
          break
        case 'open-bookmarks':
          await this.openPanel('bookmarks')
          break
        case 'open-history':
          await this.openPanel('history')
          break
        case 'open-downloads-page':
          await this.openPersonalDataSection('downloads')
          break
        case 'open-history-page':
          await this.openPersonalDataSection('history')
          break
        case 'open-bookmarks-page':
          await this.openPersonalDataSection('bookmarks')
          break
        case 'open-settings':
          await this.selectSettingsView(command.section ?? 'pairing')
          break
        case 'open-package-install':
          this.ui.pendingPackageInstall = {
            packageId: command.packageId,
            ...(command.version === undefined ? {} : { version: command.version }),
          }
          await this.selectSettingsView('packages')
          break
        case 'open-migration':
          await this.selectSettingsView('migration')
          break
        case 'focus-address-bar':
          if (this.ui.rightView !== 'session') await this.selectSessionView()
          this.ui.addressBarFocusedAt = Date.now()
          break
        case 'new-tab':
          await this.selectSessionView()
          await this.invoke('tab_open', {})
          break
        case 'close-tab': {
          const tabId = this.activeTab?.tabId
          if (tabId !== undefined) await this.invoke('tab_close', { tabId })
          break
        }
        case 'restore-tab':
          await this.selectSessionView()
          await this.invoke('tab_restoreRecentlyClosed', {})
          break
        case 'reload':
          await this.invoke('nav_reload', {})
          break
        case 'zoom':
          await this.invoke('nav_zoom', { action: command.action })
          break
        case 'toggle-mute': {
          const tabId = this.activeTab?.tabId
          if (tabId !== undefined) await this.invoke('tab_toggleMute', { tabId })
          break
        }
        case 'toggle-sidebar':
          await this.toggleSidebarCollapsed()
          break
        case 'toggle-bookmark-bar': {
          const current = this.snapshot?.app.preferences.bookmarkBarVisible ?? false
          await this.invoke('settings_update', { patch: { bookmarkBarVisible: !current } })
          break
        }
        case 'bookmarks-manager-action':
        case 'bookmarks-manager-create':
        case 'bookmarks-manager-tree':
          this.ui.pendingBookmarkManagerCommand = { seq: (uiCommandDispatchSeq += 1), command }
          break
        case 'address-bar-edit':
          if (this.ui.rightView !== 'session') await this.selectSessionView()
          this.ui.pendingAddressBarCommand = { seq: (uiCommandDispatchSeq += 1), command }
          break
        case 'passwords-manager-action':
          this.ui.pendingPasswordManagerCommand = { seq: (uiCommandDispatchSeq += 1), command }
          break
        case 'history-reload':
          this.ui.historyReloadToken += 1
          break
      }
    },
    async refreshSnapshot(): Promise<void> {
      const result = await this.invoke('session_list', {})
      void result
    },
  },
})
