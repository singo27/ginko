/**
 * Bedrock 宿主服务接口（`ctx.sessionHost` / `ctx.windowManager`）。
 */
import type {
  ClipboardOriginRegistry,
  PermissionKind,
  Session,
  SessionLockManager,
  SessionRegistry,
  TabLeaseManager,
  TabRegistry,
} from '@ginko/browser-core'
import type {
  DecisionInput,
  DecisionResolution,
  DevToolsDockMode,
  EffectiveTheme,
  HelloPayload,
  OverlayProjection,
  PluginHostState,
  ShellSnapshot,
  SurfaceRequest,
  ThemePreference,
  UiCommand,
  ViewKind,
  ViewportRect,
  WindowContentMode,
  WindowRecord,
  WindowViewModeView,
} from '@ginko/desktop-contracts'
import type { AuditTier, DecisionService, TabLookup, WindowActiveTarget } from '@ginko/control-plane'
import type { BaseWindow, Session as ElectronSession, WebContents } from 'electron'
import type { ChromeImporter } from '../../adapters/electron/chrome-import'
import type { KeepaliveHost } from '../../adapters/electron/keepalive-host'
import type { ShellEntry, ShieldStatePayload, WindowGeometry, WindowHost } from '../../adapters/electron/window-host'
import type { SessionPartitionHost } from '../../adapters/partition'
import type { NoticeCenter } from '../notice-center'
import type { BoundWindowHost, ControlledTabGuard, FoundTab, SessionRuntimeManager } from '../session-runtime'
import type { SurfaceManager } from '../surface-model'

export type AgentAction = { action: string; at: number }
export type FoundHostTab = FoundTab & { windowId: string | null }
export type ShieldInputResult = { action: 'hint' | 'proceed'; clientName?: string }
export type MirrorStateResolver = (windowId: string) => string | null
export type SessionCreateInputLite = {
  name: string
  color?: Session['color']
  accountHint?: string
  proxy?: Session['proxy']
  userAgent?: string
}
export type SessionWriteGateInfo = {
  status: 'active' | 'entity_bound_no_endpoints' | 'unprotected'
  ruleCount: number
}
export type LendRequestView = {
  tabId: string
  sessionId: string
  title: string
  url: string
  clientId: string
  clientDisplayName: string
  reason?: string
  requestedAt: number
  writeGateStatus?: SessionWriteGateInfo['status']
}
export type NeedsHumanItem = {
  tabId: string
  sessionId: string
  title: string
  url: string
  reason: string
  clientId: string | null
  clientName: string | null
  flaggedAt: number
}

export type WindowHostLike = Omit<
  WindowHost,
  | 'updateShieldState'
  | 'setActivePlugin'
  | 'cachedPluginPackageIds'
  | 'sendPluginState'
  | 'pruneStoppedPlugins'
  | 'reloadPluginPackage'
  | 'performWindowControl'
> & {
  updateShieldState?(payload: ShieldStatePayload): void
  setActivePlugin?(packageId: string | null): void
  cachedPluginPackageIds?(): string[]
  sendPluginState?(packageId: string, state: PluginHostState): void
  pruneStoppedPlugins?(startedIds: ReadonlySet<string>): void
  reloadPluginPackage?(packageId: string): void
  performWindowControl?(action: import('@ginko/desktop-contracts').WindowControlAction): boolean
}

export type WindowState = {
  host: WindowHostLike
  sessionId: string | null
  viewMode: WindowViewModeView
  contentRect: ViewportRect | null
  uiScale: number
  pendingUiScale: number | null
  /** 界面缩放代次：每次 `setUiScale` 递增，过滤陈旧缩放前的 `layout_reportViewport` 竞态上报。 */
  scaleEpoch: number
  /** 最近一次 `applyPlan` 求解出的通知区 DIP 矩形（用于诊断与测试查询）。 */
  lastNoticeRect?: ViewportRect | null
  planGeneration: number
  /** 渲染器重载代次（双渲染器重载时 +1，区别于 `planGeneration` 帧计数；window-and-surface.md §3）。 */
  viewGeneration?: number
  record: WindowRecord
  revisions: { chrome: number; overlay: number }
  /** 由关闭行为 A 隐藏到托盘；不是 `closed`，不得释放标签与视图。 */
  hiddenByClose: boolean
  /** macOS 全屏退场隐藏到托盘过渡态：退全屏完成前保持 `hiddenByClose`，避免 `syncWindowRecord` 误清（BR-WM2）。 */
  pendingFullscreenHide?: boolean
  /** 布局过渡（侧栏展开/收起）视口截图桥接期间暂停 `page` 槽位。 */
  viewportBridging: boolean
  /** 窗口级开发者工具停靠偏好与当前停靠标签（仅未借出人类可见标签生效）。 */
  devTools: {
    dock: DevToolsDockMode
    sizePx: number
    openTabId: string | null
    openGen: number
  }
}

export type ViewBinding = {
  windowId: string
  viewKind: ViewKind
  generation: number
  hello: boolean
}

export type PluginViewBinding = {
  windowId: string
  packageId: string
}

export interface SessionHostService {
  readonly sessions: SessionRegistry
  readonly tabs: TabRegistry
  readonly sessionLocks: SessionLockManager
  readonly leases: TabLeaseManager
  readonly clipboard: ClipboardOriginRegistry
  readonly partitions: SessionPartitionHost
  readonly keepalive?: KeepaliveHost
  readonly sessionRuntime: SessionRuntimeManager
  readonly tabGuard: ControlledTabGuard
  readonly electronSessions: Map<string, ElectronSession>
  /** 运行时代理阻断（不落库；成功 setProxy 后清除）。 */
  readonly proxyBlocked: Set<string>
  noteAgentAction(tabId: string, action: string): void
  getAgentAction(tabId: string): AgentAction | undefined
  noteMirrorFrame(): void
  mirrorFrameTotal(): number
  ensurePartition(session: Session): Promise<ElectronSession>
  createSessionInternal(input: SessionCreateInputLite): Promise<Session>
  reclaimTab(
    windowId: string,
    tabId: string,
    reason: 'human_input' | 'shortcut' | 'menu' | 'client_release' | 'window_close',
  ): Promise<{ ok: true }>
  takeOverTab(windowId: string, tabId: string): Promise<{ ok: true; newTabId: string | null }>
  handleShieldInput(
    windowId: string,
    kind: 'pointerdown' | 'keydown',
    at?: number,
    options?: { immediate?: boolean },
  ): ShieldInputResult
  reclaimFocusedWindowTab(reason?: 'shortcut' | 'menu'): void
  attachShieldFor(windowId: string, tabId: string): void
  pushShieldState(windowId: string): void
  handleActiveTabChanged(windowId: string, tabId: string): void
  isTabLentTo(clientId: string, tabId: string): boolean
  isControlledWebContents(webContentsId: number): boolean
  findControlledRequestOwner(
    sessionId: string,
    webContentsId?: number,
  ): { tabId: string; clientId: string; isWorker: boolean } | null
  ensureCdp(tabId: string, webContents: WebContents, controlled?: boolean): Promise<unknown>
  setControlledPolicy(tabId: string, controlled: boolean): Promise<void>
  findTab(tabId: string): FoundHostTab | null
  requireFoundTab(tabId: string): FoundHostTab
  lookupTab(tabId: string): TabLookup | null
  listSessions(): import('@ginko/desktop-contracts').SessionSummary[]
  listLendRequests(): { requests: LendRequestView[] }
  listNeedsHuman(): { items: NeedsHumanItem[] }
  getWriteGateStatus(sessionId: string): SessionWriteGateInfo
  persistDevicePermission(sessionId: string, origin: string, permission: PermissionKind): void
  openHumanTabInSession(sessionId: string, url: string): Promise<string>
}

export type CreateWindowOptions = {
  bounds?: WindowGeometry
  entry?: ShellEntry
}

export interface WindowManagerService {
  readonly windows: Map<string, WindowState>
  readonly viewBindings: Map<number, ViewBinding>
  readonly pluginViewBindings: Map<number, PluginViewBinding>
  readonly surfaces: SurfaceManager
  readonly notices: NoticeCenter
  readonly decisions: DecisionService
  readonly snapshotTimers: Map<string, NodeJS.Timeout>
  readonly windowPersistTimers: Map<string, NodeJS.Timeout>
  readonly revealDeadlineTimers: Map<string, NodeJS.Timeout>
  readonly uiScaleTimers: Map<string, NodeJS.Timeout>
  effectiveTheme: EffectiveTheme
  useMirrorStateResolver(fn: MirrorStateResolver): () => void
  isPackageStarted(packageId: string): boolean
  reloadPackageViews?(packageId: string): void
  mirroringTabId(windowId: string): string | null
  start(): Promise<void>
  createWindow(sessionId?: string, options?: CreateWindowOptions): Promise<string>
  activateSession(state: WindowState, sessionId: string): Promise<void>
  switchSession(windowId: string, sessionId: string): Promise<{ ok: true }>
  handleHello(webContentsId: number, payload?: HelloPayload): void
  applyPlan(windowId: string): import('@ginko/desktop-contracts').ViewPlan | null
  broadcast(windowId: string): void
  broadcastOverlaySurfaces(windowId: string): void
  scheduleBroadcast(windowId: string): void
  broadcastAll(): void
  broadcastSession(sessionId: string): void
  openDecision(
    windowId: string,
    request: SurfaceRequest & { decision: DecisionInput },
    continuation: (resolution: DecisionResolution) => Promise<void> | void,
    audit?: { capability: string; tier: AuditTier; paramsRedacted?: Record<string, unknown> },
  ): string
  closeDecisionSurface(decisionId: string): void
  releaseDecisionOnSurfaceClose(decisionId: string): void
  closeOutsideSurfaces(windowId: string): void
  sendUiCommand(windowId: string, command: UiCommand): void
  snapshotFor(windowId: string): ShellSnapshot
  focusedWindowId(): string | null
  windowIdShowingSession(sessionId: string): string | null
  windowIdForWebContents(webContentsId: number): string | null
  windowIdForShieldWebContents(webContentsId: number): string | null
  viewBindingFor(webContentsId: number): ViewBinding | null
  pluginBindingFor(webContentsId: number): PluginViewBinding | null
  reportError(windowId: string | null, error: unknown): void
  routeNoticeWindow(windowId: string): string
  maybeQuitWhenIdle(): void
  trayAvailable: boolean
  visibleWindowCount(): number
  hideWindowToTray(windowId: string): void
  showWindow(windowId: string): void
  showAllWindows(): void
  showMostRecentWindow(): void
  persistAllWindowStates(): void
  schedulePersistWindowState(windowId: string): void
  applyThemeSource(preference: ThemePreference): void
  windowActiveTarget(windowId: string): WindowActiveTarget
  listWindowIds(): string[]
  windowHandleFor(windowId: string): BaseWindow | null
  shellWebContentsFor(windowId: string): WebContents | null
  overlayWebContentsFor(windowId: string): WebContents | null
  pageWebContentsFor(windowId: string): WebContents | null
  shieldWebContentsFor(windowId: string): WebContents | null
  surfacePlaneBoundsFor(windowId: string): ViewportRect | null
  noticePlaneBoundsFor(windowId: string): ViewportRect | null
  overlayProjectionFor(windowId: string): OverlayProjection | null
  focusStackFor(windowId: string): WindowRecord['focus'] | null
  contentModeOf(state: WindowState): WindowContentMode
  defaultContentRect(state: WindowState): ViewportRect
  requireWindow(windowId: string): WindowState
  boundHost(state: WindowState): BoundWindowHost
}

export type { ChromeImporter, FoundTab, KeepaliveHost, ShellEntry, ShieldStatePayload }
