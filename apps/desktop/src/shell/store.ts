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
  }
}

function pickStartedPackageId(startedPackageIds: readonly string[], current: string | null): string | null {
  if (current !== null && startedPackageIds.includes(current)) return current
  return startedPackageIds[0] ?? null
}

function applyDataView(ui: UiState, panel: DataPanelId, startedPackageIds: readonly string[]): void {
  ui.rightView = 'package'
  ui.dataPanel = panel
  ui.activePackageId = pickStartedPackageId(startedPackageIds, ui.activePackageId)
}

function applyViewMode(ui: UiState, mode: WindowViewModeView, startedPackageIds: readonly string[] = []): void {
  if (mode.kind === 'browse' || mode.kind === 'theatre') {
    ui.rightView = 'session'
    return
  }
  if (mode.kind === 'workspace') {
    ui.rightView = 'package'
    ui.activePackageId = mode.packageId
    ui.dataPanel = mode.panel ?? DEFAULT_DATA_PANEL_ID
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
    ui.rightView = mode.route?.startsWith('pkg:')
      ? 'package'
      : mode.route?.startsWith('settings')
        ? 'settings'
        : 'session'
    return
  }
  ui.rightView = 'settings'
  ui.settingsSection = mode.section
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
  return (
    (proto === null || Object.getPrototypeOf(proto) === null) &&
    Object.prototype.toString.call(value) === '[object Object]'
  )
}

function shallowEqualFlatRecord(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !Object.is(a[key], b[key])) return false
  }
  return true
}

export function shallowEqualRecord(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key)) return false
    const valA = a[key]
    const valB = b[key]
    if (Object.is(valA, valB)) continue
    if (isPlainObject(valA) && isPlainObject(valB) && shallowEqualFlatRecord(valA, valB)) continue
    return false
  }
  return true
}

function shareKeyedList<T extends Record<string, unknown>>(
  previous: readonly T[],
  incoming: readonly T[],
  keyOf: (item: T) => string,
): T[] {
  if (incoming.length === 0) return previous.length === 0 ? (previous as T[]) : []
  if (previous.length === 0) return incoming.map((item) => markRaw(item))
  const prevByKey = new Map<string, T>()
  for (const item of previous) prevByKey.set(keyOf(item), item)
  let allSame = previous.length === incoming.length
  const next = incoming.map((item, idx) => {
    const key = keyOf(item)
    const prev = prevByKey.get(key)
    if (prev !== undefined && shallowEqualRecord(prev, item)) {
      if (previous[idx] !== prev) allSame = false
      return prev
    }
    allSame = false
    return markRaw(item)
  })
  return allSame ? (previous as T[]) : next
}

function shareSnapshot(previous: ShellSnapshot | null, incoming: ShellSnapshot): ShellSnapshot {
  const sessions = shareKeyedList(
    (previous?.sessions ?? []) as unknown as Array<Record<string, unknown>>,
    incoming.sessions as unknown as Array<Record<string, unknown>>,
    (item) => String(item['id'] ?? ''),
  ) as unknown as SessionSummary[]
  const tabs = shareKeyedList(
    (previous?.window.tabs ?? []) as unknown as Array<Record<string, unknown>>,
    incoming.window.tabs as unknown as Array<Record<string, unknown>>,
    (item) => String(item['tabId'] ?? ''),
  ) as unknown as TabSummary[]
  const agentTabs = shareKeyedList(
    (previous?.window.agentTabs ?? []) as unknown as Array<Record<string, unknown>>,
    incoming.window.agentTabs as unknown as Array<Record<string, unknown>>,
    (item) => String(item['tabId'] ?? ''),
  ) as unknown as AgentTabSummary[]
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

export const useShellStore = defineStore('shell', {
  state: () => ({
    snapshot: null as ShellSnapshot | null,
    connected: false,
    projectionRevision: 0,
    ui: initialUiState(),
    mirrorFrame: null as MirrorFrame | null,
    /** 通知平面镜像（仅 notice 渲染器使用；其他渲染器保持空数组）。 */
    notices: [] as NoticeSpec[],
    /** 已消费事件 id 有界 LRU 去重集（防重连回放重复执行副作用）。 */
    seenEventIds: markRaw(new Set<string>()),
    overlayRect: null as ViewportRect | null,
    /** 浮层视图已应用的整体缩放；DIP→文档内 CSS px 的唯一换算因子（见 `overlay-geometry.ts`）。 */
    overlayUiScale: 1 as number,
    catcher: null as ViewportRect | null,
    decisions: [] as DecisionView[],
    focusOwner: 'page' as FocusOwner,
    sessionColor: null as string | null,
    /** 浮层投影的最小切片（overlay 渲染器拿不到 chrome 快照）。 */
    overlaySessions: [] as SessionSummary[],
    overlayActiveSessionId: null as string | null,
    overlayActiveTab: null as TabSummary | null,
    overlayTabs: [] as TabSummary[],
    overlayStartedPackageIds: [] as string[],
    overlayInstalledPackages: [] as InstalledPackageView[],
    overlayPlatform: 'macos' as 'macos' | 'windows' | 'linux',
    overlayMcpSocketPath: '',
    overlayMcpBridgePath: '',
    overlayMcpHttpUrl: '',
    overlayBookmarksRevision: 0,
    overlayDefaultBookmarkScope: 'global' as BookmarkScope,
    overlayInboxCount: 0,
    overlayAgentTabs: [] as AgentTabSummary[],
    overlayMirroringTabId: null as string | null,
    overlayFind: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 } as FindStateView,
  }),
  getters: {
    sessions(state) {
      return state.snapshot?.sessions ?? state.overlaySessions
    },
    activeSession(state) {
      const id = state.snapshot?.window.activeSessionId ?? state.overlayActiveSessionId
      const sessions = state.snapshot?.sessions ?? state.overlaySessions
      return sessions.find((session) => session.id === id) ?? null
    },
    tabs(state) {
      return state.snapshot?.window.tabs ?? state.overlayTabs
    },
    activeTab(state) {
      if (state.snapshot === null) return state.overlayActiveTab
      const id = state.snapshot.window.activeTabId
      return state.snapshot.window.tabs.find((tab) => tab.tabId === id) ?? null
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
      this.connected = true
      const shared = shareSnapshot(this.snapshot, snapshot)
      this.snapshot = shared
      this.projectionRevision = shared.revision
      this.ui.themePreference = shared.app.preferences.themePreference
      this.ui.theme = shared.app.effectiveTheme
      applyViewMode(this.ui, shared.window.viewMode, shared.app.startedPackageIds)
      this.ui.surfaces = (shared.window.surfaces ?? []).map((item) => markRaw(item))
      this.decisions = (shared.window.decisions ?? []).map((item) => markRaw(item))
      this.focusOwner = deriveFocusOwner(this.ui.surfaces, false, this.ui.rightView)
      if (shared.window.mirroringTabId === null) this.mirrorFrame = null
    },
    applyProjection(projection: WindowProjection, force = false) {
      if (!force && projection.revision <= this.projectionRevision && this.connected) return
      if (projection.viewKind === 'chrome') {
        this.applySnapshot({
          revision: projection.revision,
          app: projection.app,
          sessions: projection.sessions,
          windows: projection.windows,
          window: projection.window,
        })
        return
      }
      if (projection.viewKind === 'overlay') {
        this.connected = true
        this.projectionRevision = projection.revision
        this.ui.theme = projection.effectiveTheme
        this.overlayRect = projection.overlayRect
        this.overlayUiScale = projection.uiScale
        this.catcher = projection.catcher
        this.decisions = projection.decisions.map((item) => markRaw(item))
        this.ui.surfaces = projection.surfaces.map((item) => markRaw(item))
        this.focusOwner = projection.focusOwner
        this.sessionColor = projection.sessionColor ?? null
        this.overlaySessions = shareKeyedList(
          this.overlaySessions as unknown as Array<Record<string, unknown>>,
          projection.sessions as unknown as Array<Record<string, unknown>>,
          (item) => String(item['id'] ?? ''),
        ) as unknown as SessionSummary[]
        this.overlayActiveSessionId = projection.activeSessionId
        this.overlayTabs = shareKeyedList(
          this.overlayTabs as unknown as Array<Record<string, unknown>>,
          (projection.tabs ?? []) as unknown as Array<Record<string, unknown>>,
          (item) => String(item['tabId'] ?? ''),
        ) as unknown as TabSummary[]
        this.overlayStartedPackageIds = [...(projection.startedPackageIds ?? [])]
        this.overlayInstalledPackages = [...(projection.installedPackages ?? [])]
        this.overlayActiveTab =
          projection.activeTab !== null
            ? this.overlayActiveTab !== null &&
              this.overlayActiveTab.tabId === projection.activeTab.tabId &&
              shallowEqualRecord(
                this.overlayActiveTab as unknown as Record<string, unknown>,
                projection.activeTab as unknown as Record<string, unknown>,
              )
              ? this.overlayActiveTab
              : markRaw(projection.activeTab)
            : null
        this.overlayPlatform = projection.platform
        this.overlayMcpSocketPath = projection.mcpSocketPath
        this.overlayMcpBridgePath = projection.mcpBridgePath
        this.overlayMcpHttpUrl = projection.mcpHttpUrl ?? ''
        this.overlayBookmarksRevision = projection.bookmarksRevision
        if (projection.defaultBookmarkScope !== undefined) {
          this.overlayDefaultBookmarkScope = projection.defaultBookmarkScope
        }
        this.overlayInboxCount = projection.inboxCount
        this.overlayAgentTabs = shareKeyedList(
          this.overlayAgentTabs as unknown as Array<Record<string, unknown>>,
          projection.agentTabs as unknown as Array<Record<string, unknown>>,
          (item) => String(item['tabId'] ?? ''),
        ) as unknown as AgentTabSummary[]
        this.overlayMirroringTabId = projection.mirroringTabId
        this.overlayFind = projection.find
        return
      }
      this.connected = true
      this.projectionRevision = projection.revision
      this.ui.theme = projection.effectiveTheme
      this.notices = projection.notices
    },
    applyOutbound(outbound: Outbound) {
      if (outbound.t === 'welcome' || outbound.t === 'reset') {
        this.projectionRevision = -1
        this.applyProjection(outbound.projection, true)
        return
      }
      if (outbound.t === 'projection') {
        this.applyProjection(outbound.projection)
        return
      }
      if (outbound.t === 'event') {
        if (!isKnownDomainEventType(outbound.event.type)) return
        const eventId = outbound.event.id
        if (typeof eventId === 'string' && eventId !== '' && !rememberSeenEventId(this.seenEventIds, eventId)) return
        if (outbound.event.type.startsWith('notice.')) {
          const payload = outbound.event.payload as NoticeEvent | null
          if (payload !== null && typeof payload === 'object' && 'type' in payload) this.applyNoticeEvent(payload)
        }
        return
      }
      if (outbound.t === 'command') {
        void this.handleUiCommand(outbound.command)
        return
      }
      if (outbound.t === 'latest' && outbound.channel === 'mirror') this.mirrorFrame = markRaw(outbound.frame)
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
      if (event.v !== 1) return
      if (event.type === 'notice.show') {
        const index = this.notices.findIndex((notice) => notice.noticeId === event.notice.noticeId)
        if (index >= 0) this.notices.splice(index, 1, event.notice)
        else this.notices.push(event.notice)
        return
      }
      if (event.type === 'notice.hide') {
        this.notices = this.notices.filter((notice) => notice.noticeId !== event.noticeId)
      }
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
      }
    },
    async refreshSnapshot(): Promise<void> {
      const result = await this.invoke('session_list', {})
      void result
    },
  },
})
