/**
 * 壳层全局状态的类型、初始态与纯视角投影转换（供 `store.ts` 及子模块共用，零循环依赖）。
 */
import type {
  AgentTabSummary,
  BookmarkScope,
  DataPanelId,
  DecisionView,
  EffectiveTheme,
  FindStateView,
  FocusOwner,
  InstalledPackageView,
  MirrorFrame,
  NoticeSpec,
  OverlayAnchorRect,
  SessionSummary,
  SettingsSectionView,
  ShellSnapshot,
  SurfaceSpec,
  TabSummary,
  ThemePreference,
  UiCommand,
  ViewportRect,
  WindowViewModeView,
} from '@ginko/desktop-contracts'
import { DEFAULT_DATA_PANEL_ID, DEFAULT_THEME_PREFERENCE, resolveEffectiveTheme } from '@ginko/desktop-contracts'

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
  /** 主进程侧（Esc / 互斥浮层 / 点外）关闭 omnibox 时递增，供 AddressBar 收起本地展开态。 */
  omniboxClosedSeq: number
}

export type ShellStoreState = {
  snapshot: ShellSnapshot | null
  connected: boolean
  projectionRevision: number
  ui: UiState
  mirrorFrame: MirrorFrame | null
  notices: NoticeSpec[]
  noticeRect: ViewportRect | null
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
  overlayDownloadsRevision: number
  overlayHasActiveDownloads: boolean
  overlayActiveDownloadCount: number
}

const SIDEBAR_COLLAPSED_KEY = 'ginko.sidebarCollapsed'

/** 系统当前是否偏好深色（仅用于乐观渲染；权威是 main 的 effectiveTheme）。 */
export function systemPrefersDark(): boolean {
  try {
    return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true
  } catch {
    return true
  }
}

/** 快捷键打开气泡而无点击按钮元素时的右上默认锚点。 */
export function defaultToolbarAnchorRect(): OverlayAnchorRect {
  const width = globalThis.innerWidth ?? 1280
  return { x: Math.max(240, width - 84), y: 74, width: 26, height: 26 }
}

export function readSidebarCollapsed(): boolean {
  try {
    return globalThis.localStorage?.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export function persistSidebarCollapsed(collapsed: boolean): void {
  try {
    globalThis.localStorage?.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {
    // 隐私模式 / 存储不可用：只影响持久化，不影响本次折叠
  }
}

export function initialUiState(): UiState {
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
    omniboxClosedSeq: 0,
  }
}

export function createInitialShellState(): ShellStoreState {
  return {
    snapshot: null,
    connected: false,
    projectionRevision: 0,
    ui: initialUiState(),
    mirrorFrame: null,
    /** 合并进 overlay 渲染器的一次性提示栈镜像及其 DIP 区域。 */
    notices: [],
    noticeRect: null,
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
    overlayDownloadsRevision: 0,
    overlayHasActiveDownloads: false,
    overlayActiveDownloadCount: 0,
  }
}

export function pickStartedPackageId(startedPackageIds: readonly string[], current: string | null): string | null {
  if (current !== null && startedPackageIds.includes(current)) return current
  return startedPackageIds[0] ?? null
}

function applyDataView(ui: UiState, panel: DataPanelId, startedPackageIds: readonly string[]): void {
  if (ui.rightView !== 'package') ui.rightView = 'package'
  if (ui.dataPanel !== panel) ui.dataPanel = panel
  const nextPkg = pickStartedPackageId(startedPackageIds, ui.activePackageId)
  if (ui.activePackageId !== nextPkg) ui.activePackageId = nextPkg
}

export function applyViewMode(ui: UiState, mode: WindowViewModeView, startedPackageIds: readonly string[] = []): void {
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

export function sameFocusOwner(a: FocusOwner, b: FocusOwner): boolean {
  if (a === b) return true
  if (typeof a === 'string' || typeof b === 'string') return false
  return a.surface === b.surface
}

export function deriveFocusOwner(surfaces: SurfaceSpec[], shieldActive: boolean, rightView: RightViewMode): FocusOwner {
  const topModal = surfaces.findLast((surface) => surface.modality === 'window')
  if (topModal !== undefined) return { surface: topModal.surfaceId }
  if (shieldActive) return 'shield'
  if (rightView === 'package') return 'plugin'
  if (rightView === 'settings') return 'chrome'
  return 'page'
}
