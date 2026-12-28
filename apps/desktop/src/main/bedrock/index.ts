/**
 * Bedrock 最小特权核入口：类型、Seam、投影、会话宿主、窗口管理与启动门。
 */
export type {
  AgentAction,
  AppSliceFn,
  CapabilitiesFacet,
  CoreBootFlags,
  CorePaths,
  CoreService,
  CreateWindowOptions,
  DownloadBrokerHandler,
  DownloadBrokerService,
  EffectiveProxy,
  EntityLookup,
  EntityResolverFn,
  EntityResolverRegistry,
  FoundHostTab,
  LendRequestView,
  MirrorStateResolver,
  McpServerService,
  NeedsHumanItem,
  PermissionBrokerProvider,
  PermissionBrokerService,
  PermissionCheckArgs,
  PermissionPort,
  PermissionRequestArgs,
  ProjectionComposerService,
  ProxyResolverProvider,
  ProxyResolverService,
  ProxySource,
  SessionCreateInputLite,
  SessionHostService,
  SessionSummarySliceFn,
  ShellEntry,
  ShellUiService,
  ShieldInputResult,
  StartPageService,
  TestHarnessService,
  ViewBinding,
  WindowManagerService,
  WindowSliceFn,
  WindowState,
  WriteGateCardResolver,
  WriteGateSourceService,
} from './types'

export { ShellUiRouterService, type ShellUiHandler, type ShellUiInvocation } from './shell-ipc'
export { installSeams } from './seams'
export {
  CapabilitiesFacetService,
  DownloadBrokerServiceImpl,
  EntityResolverRegistryService,
  PermissionBrokerServiceImpl,
  ProxyResolverServiceImpl,
  WriteGateSourceServiceImpl,
} from './seams'
export { ProjectionComposer } from './projection-composer'
export { SessionHost, type SessionHostDeps } from './session-host'
export { WindowManager, type WindowManagerDeps } from './window-manager'
export { bootBedrock, type BootBedrockOptions, type BootBedrockResult } from './boot-gate'
export { createBedrockContext, type BedrockHandle, type CreateBedrockContextDeps } from './context'
export {
  DEFAULT_PREFERENCES,
  HOME_URL_MAX_CHARS,
  MAX_RESTORED_WINDOWS,
  SNAPSHOT_DEBOUNCE_MS,
  STARTED_PACKAGES_SETTING_KEY,
  WINDOW_PERSIST_DEBOUNCE_MS,
  enrichHumanTabSummary,
  isSettingsSection,
  offsetGeometry,
  originOf,
  permissionLabel,
  readHomeUrl,
  readUiScale,
  safeOrigin,
  applyProxySinkhole,
  PROXY_SINKHOLE,
  PROXY_SINKHOLE_RULES,
  toElectronProxy,
} from './tab-summary'
