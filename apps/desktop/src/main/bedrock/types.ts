/**
 * Bedrock 服务 / Seam / 事件词汇（纯类型定义，供 `HostContainer` 与插件共享）。
 */
import type { AppliedProxyConfig, BrowserStore, Clock, PermissionKind, Session } from '@ginko/browser-core'
import type {
  ChromeProjection,
  CloseBehavior,
  CommandInput,
  CommandName,
  CommandOutput,
  DiagnosticQueryInput,
  DiagnosticQueryResult,
  InvokeResult,
  LogSink,
  OverlayProjection,
  PackageSkillEntry,
  ShellPreferences,
  ShellSnapshot,
  ShellUiCommandName,
  ShellUiInput,
  ShellUiOutput,
  SkillSummary,
  ThemePreference,
  ViewKind,
  WindowLifecycle,
} from '@ginko/desktop-contracts'
import type {
  AuditLog,
  CapabilityBindOptions,
  CapabilityDefinition,
  CapabilityHandler,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  GateRequestDetails,
  GrantService,
  PairingService,
  WriteGateRule,
} from '@ginko/control-plane'
import type { DownloadItem, NativeImage, Session as ElectronSession } from 'electron'
import type { ChromeImporter } from '../../adapters/electron/chrome-import'
import type { PlanTraceEntry, ShellEntry, WindowHost } from '../../adapters/electron/window-host'
import type { DiagnosticService } from '../diagnostics/service'
import type { PasswordVault } from '../password-vault'
import type { SessionHostService, ViewBinding, WindowManagerService, WindowState } from './types-host'

export type { ShellEntry, ViewBinding, WindowState }

export type ShellUiInvocation = {
  windowId: string
  viewKind: ViewKind
}

export type ShellUiHandler<C extends ShellUiCommandName> = (
  input: ShellUiInput<C>,
  invocation: ShellUiInvocation,
) => ShellUiOutput<C> | Promise<ShellUiOutput<C>>

export interface ShellUiService {
  handle<C extends ShellUiCommandName>(op: C, handler: ShellUiHandler<C>): () => void
  isHandled(op: string): boolean
  dispatch(op: string, rawInput: unknown, windowId: string, viewKind: ViewKind): Promise<InvokeResult<unknown>>
}
export type { CreateWindowOptions, SessionHostService, WindowManagerService } from './types-host'
export type { BeforeRequestDetails } from '../../adapters/partition'

export type ProxySource = 'session' | 'software' | 'system'

export type EffectiveProxy = {
  /** 实际传给 Electron `Session.setProxy` 的归一化配置（不含 `inherit` / `profile`）。 */
  config: AppliedProxyConfig
  source: ProxySource
  label?: string
}

export type ResolvedProxyCredential = {
  username: string
  password: string
}

export interface ProxyResolverProvider {
  resolve(session: Session): EffectiveProxy
  /** 为 HTTP/HTTPS 带账密代理提供 `app.on('login')` 407 凭据（绝不拼进 Chromium `proxyRules`）。 */
  lookupProxyCredential?(session: Session, host: string, port: number): ResolvedProxyCredential | null
  onDidChange?(listener: () => void): () => void
}

export type PermissionCheckArgs = {
  sessionId: string
  origin: string
  permission: PermissionKind
  webContentsId?: number
}

export type PermissionRequestArgs = PermissionCheckArgs

/** 启动期权限端口：先 fail-closed，`createBedrockContext` 再接到 `ctx.permissionBroker`。 */
export type PermissionPort = {
  check: (args: PermissionCheckArgs) => boolean
  request: (args: PermissionRequestArgs) => Promise<boolean>
}

export interface PermissionBrokerProvider {
  check(args: PermissionCheckArgs): boolean
  request(args: PermissionRequestArgs): Promise<boolean>
}

export type DownloadBrokerHandler = (sessionId: string, item: DownloadItem) => void

export type WriteGateCardResolver = {
  hasPending(confirmationId: string): boolean
  approve(confirmationId: string): boolean
  deny(confirmationId: string): void
  sweep(): void
  supersedeForTab(tabId: string): void
  handleGatedRequest(tabId: string, details: GateRequestDetails): Promise<'continue' | 'hold'>
}

export type EntityLookup = {
  sessionId: string
  sessionIds?: readonly string[]
  packageId?: string
}
export type EntityResolverFn = (id: string) => EntityLookup | null

export type CorePaths = {
  userDataDir: string
  sessionDataDir: string
  shellEntry: ShellEntry
  preloadPath: string
  pluginPreloadPath?: string
  probePreloadPath?: string
  shieldPreloadPath?: string
  mcpSocketPath: string
  mcpBridgePath: string
  /** 轻量 `ginko` CLI 脚本路径（打包态在 `app.asar.unpacked/dist/mcp/ginko-cli.cjs`）。 */
  mcpCliPath?: string
  /** Electron 可执行文件路径（用于 `ELECTRON_RUN_AS_NODE=1` CLI 包装与按需唤醒）。 */
  appExecPath?: string
  /** 应用路径（打包态为 `app.asar`，开发态为 `apps/desktop` 根目录）。 */
  appPath?: string
  /** 本机回环 Streamable HTTP 优先端口（`null` / 未传表示不启 HTTP；0 表示随机端口）。 */
  mcpHttpPort?: number | null
  /** 是否被环境变量 `GINKO_MCP_HTTP_PORT=off` 强制禁用。 */
  mcpHttpDisabledByEnv?: boolean
  /** 是否由环境变量 `GINKO_MCP_HTTP_PORT` 显式覆写（设置页端口只读）。 */
  mcpHttpOverriddenByEnv?: boolean
  /** 本机回环 Streamable HTTP 实际监听地址（`control-mcp` 启动后回填，未启为空串）。 */
  mcpHttpUrl?: string
  /** 托盘图标真实路径（开发态 `dist/build/icon.png`，打包态 `resources/tray-icon.png`）。 */
  trayIconPath: string
}

export type CoreBootFlags = {
  lastRunClean: boolean
  bookmarksTreeUpgraded: boolean
}

export type CoreService = {
  store: BrowserStore
  clock: Clock
  logger?: LogSink
  diagnostics?: DiagnosticService
  auditLog: AuditLog
  registry: CapabilityRegistry
  pairing: PairingService
  grants: GrantService
  confirmations: ConfirmationService
  controlGate: ControlGate
  chromeImporter: ChromeImporter
  passwords: PasswordVault
  paths: CorePaths
  bootFlags: CoreBootFlags
  appVersion: string
  /** 是否运行在已打包发布态（缺省按 true 严格 fail-closed 处理）。 */
  readonly isPackaged?: boolean
  /** 是否处于 `pnpm run dev` 开发态（仅 `!isPackaged && GINKO_DEV === '1'`）。 */
  readonly isDev?: boolean
  quitting: boolean
  recentAuditTypes: readonly string[]
  onAudit(event: { type: string; [key: string]: unknown }): void
  onWarning(message: string, details?: Record<string, unknown>): void
  invokeHuman(
    capabilityId: string,
    payload: unknown,
    windowId: string,
    viewKind?: ViewKind,
  ): Promise<InvokeResult<unknown>>
  invokePluginUi(
    capabilityId: string,
    payload: unknown,
    windowId: string,
    packageId: string,
  ): Promise<InvokeResult<unknown>>
  runHuman(capabilityId: string, payload: unknown, windowId: string): void
}

export interface CapabilitiesFacet {
  bind<C extends CommandName>(id: C, handler: CapabilityHandler<C>, options?: CapabilityBindOptions): () => void
  register<C extends string = string>(definition: CapabilityDefinition<C>): () => void
}

export type BookmarkLookup = { scope: 'session'; sessionId: string } | { scope: 'global'; sessionId: null }

export interface EntityResolverRegistry {
  useBookmarkResolver(fn: (id: string) => BookmarkLookup | EntityLookup | null): () => void
  useDownloadResolver(fn: EntityResolverFn): () => void
  /** 业务实体反查（`docs/design/03-packages/companion-rpa.md` §5）：`entityRef → 绑定会话`；未挂载返回 `null`。 */
  useDataEntityResolver(fn: EntityResolverFn): () => void
  lookupBookmark(id: string): BookmarkLookup | EntityLookup | null
  lookupDownload(id: string): EntityLookup | null
  lookupEntity(entityRef: string): EntityLookup | null
}

export interface ProxyResolverService {
  resolve(session: Session): EffectiveProxy
  lookupProxyCredential(session: Session, host: string, port: number): ResolvedProxyCredential | null
  useProvider(provider: ProxyResolverProvider): () => void
  onDidChange(listener: () => void): () => void
}

export interface PermissionBrokerService {
  check(args: PermissionCheckArgs): boolean
  request(args: PermissionRequestArgs): Promise<boolean>
  useProvider(provider: PermissionBrokerProvider): () => void
}

export interface DownloadBrokerService {
  useProvider(handler: DownloadBrokerHandler): () => void
  dispatchWillDownload(sessionId: string, item: DownloadItem): void
}

export interface WriteGateSourceService {
  addRules(rules: readonly WriteGateRule[]): () => void
  getRules(): readonly WriteGateRule[]
  useCardResolver(resolver: WriteGateCardResolver): () => void
  hasPendingCard(confirmationId: string): boolean
  approveCard(confirmationId: string): boolean
  denyCard(confirmationId: string): void
  sweepCards(): void
  supersedeForTab(tabId: string): void
  handleGatedRequest(tabId: string, details: GateRequestDetails): Promise<'continue' | 'hold'>
}

export type AppSliceFn = () => Partial<ShellSnapshot['app']>
export type WindowSliceFn = (
  windowId: string,
  sessionId: string | null,
  activeTabUrl: string | null,
) => Partial<ShellSnapshot['window']>
export type SessionSummarySliceFn = (
  session: Session,
  summary: import('@ginko/desktop-contracts').SessionSummary,
) => import('@ginko/desktop-contracts').SessionSummary

export interface ProjectionComposerService {
  contributeApp(fn: AppSliceFn): () => void
  contributeWindow(fn: WindowSliceFn): () => void
  contributeSessionSummary(fn: SessionSummarySliceFn): () => void
  getPreferences(): ShellPreferences
  storedThemePreference(): ThemePreference
  buildSnapshot(state: WindowState): ShellSnapshot
  buildChromeProjection(state: WindowState, snapshot?: ShellSnapshot): ChromeProjection
  buildOverlayProjection(
    state: WindowState,
    precomputed?: { snapshot?: ShellSnapshot; plan?: import('@ginko/desktop-contracts').ViewPlan | null },
  ): OverlayProjection
}

export type {
  AgentAction,
  FoundHostTab,
  LendRequestView,
  MirrorStateResolver,
  NeedsHumanItem,
  SessionCreateInputLite,
  SessionWriteGateInfo,
  ShieldInputResult,
} from './types-host'

export type StartPageService = {
  urlForSession(sessionId: string): string
  isStartPageUrl(url: string): boolean
  isInternalPageUrl(url: string): boolean
  errorPageUrl(input: { code: number; description: string; url: string }): string
  proxyBlockedPageUrl(input: {
    code: number
    description: string
    url: string
    sessionId?: string
    identity?: string
    blocked?: boolean
  }): string
  crashPageUrl(input: { reason: string; url: string }): string
  close(): Promise<void>
}

export type McpServerService = {
  disconnectClient(clientId: string): void
  stop(): Promise<void>
  rebindHttpPort?(
    port: number,
  ): Promise<{ url: string; actualPort: number; configuredPort: number; portFallback: boolean }>
  httpPort?: number | null
  httpConfiguredPort?: number
  httpPortFallback?: boolean
  httpUrl?: string
  activeClientIds?(): string[]
  syncPackageSkills?(entries: readonly PackageSkillEntry[]): void
  listSkills?(): SkillSummary[]
}

export type TestHarnessService = {
  windowManager: WindowManagerService
  sessionHost: SessionHostService
  closeAllClientTabs(): Promise<number>
  evaluateInTab(tabId: string, expression: string): Promise<unknown>
  diagnosticQuery(input: DiagnosticQueryInput): DiagnosticQueryResult
  auditTypes(): string[]
  isCdpAttached(tabId: string): boolean
  closeWindow(windowId: string): Promise<{ ok: true }>
  openTabAs(clientId: string, windowId: string, input: CommandInput<'tab_open'>): Promise<{ tabId: string }>
  pageSnapshot(tabId: string, mode?: 'interactive' | 'full'): Promise<CommandOutput<'page_snapshot'>>
  pageRead(
    tabId: string,
    options?: { mode?: 'text' | 'outline'; maxChars?: number },
  ): Promise<CommandOutput<'page_read'>>
  requestLend(
    clientId: string,
    windowId: string,
    input: { tabId: string; reason?: string },
  ): Promise<{ tabId: string; requestId: string | null; status: string }>
  approveLend(windowId: string, tabId: string): Promise<{ ok: true }>
  pageAct(clientId: string, windowId: string, input: CommandInput<'page_act'>): Promise<CommandOutput<'page_act'>>
  reclaimTab(
    windowId: string,
    tabId: string,
    reason?: 'human_input' | 'shortcut' | 'menu' | 'client_release' | 'window_close',
  ): Promise<{ ok: true }>
  sandboxFlagsFor(windowId: string): ReturnType<WindowHost['sandboxFlagsForTest']> | null
  planTraceFor(windowId: string): readonly PlanTraceEntry[]
  lifecycleTraceFor(windowId: string): readonly WindowLifecycle[]
  setWindowFocusState(windowId: string, focused: boolean): void
}

export interface HostServices {
  core: CoreService
  capabilities: CapabilitiesFacet
  shellUi: ShellUiService
  entityResolvers: EntityResolverRegistry
  proxyResolver: ProxyResolverService
  permissionBroker: PermissionBrokerService
  downloadBroker: DownloadBrokerService
  writeGateSource: WriteGateSourceService
  projection: ProjectionComposerService
  sessionHost: SessionHostService
  windowManager: WindowManagerService
  startPage?: StartPageService
  mcpServer?: McpServerService
  testHarness?: TestHarnessService
}

export interface HostEvents {
  'ginko:session/created': (session: Session) => void
  'ginko:session/updated': (session: Session, prev: Session) => void
  'ginko:session/mounted': (sessionId: string, electronSession: ElectronSession) => void
  'ginko:session/will-delete': (sessionId: string) => void | Promise<void>
  'ginko:session/deleted': (sessionId: string) => void
  'ginko:tab/activated': (windowId: string, tabId: string) => void
  'ginko:tab/changed': (sessionId: string, tabId?: string) => void
  'ginko:tab/did-navigate': (sessionId: string, tabId: string, url: string, title: string, isTopLevel: boolean) => void
  'ginko:tab/title-updated': (sessionId: string, tabId: string, url: string, title: string) => void
  'ginko:tab/internal-link': (sessionId: string, action: string) => void
  'ginko:tab/mirror-frame': (sessionId: string, tabId: string, image: NativeImage) => void
  'ginko:tab/open-in-other-identity': (url: string, fromSessionId: string) => void
  'ginko:window/created': (windowId: string) => void
  'ginko:window/closed': (windowId: string) => void
  'ginko:window/session-switched': (windowId: string, sessionId: string) => void
  'ginko:client/connected': (clientId: string) => void
  'ginko:client/disconnected': (clientId: string) => void
  'ginko:pairing/revoked': (clientId: string) => void
  'ginko:packages/changed': (startedPackageIds: readonly string[]) => void
  'ginko:packages/bindings-changed': () => void
  'ginko:bookmarks/changed': (sessionId: string | null) => void
  'ginko:proxy/profiles-changed': () => void
  'ginko:app/close-behavior-changed': (behavior: CloseBehavior) => void
  'ginko:app/before-quit': () => void
}
