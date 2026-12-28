/**
 * 插件可见的 Bedrock API 白名单（`docs/design/host-composition.md` §8.1 / A2）。
 *
 * 纪律：`apps/desktop/src/main/plugins/<id>/` 只允许从本文件 import 宿主侧的
 * **纯函数、常量与窄类型**；宿主服务与内部模块（Seam 实现、Boot/WM/SessionHost）
 * 一律经 `ctx` 服务词汇访问，不得直接 import `main/bedrock/` 其它模块
 * （由 `.dependency-cruiser.cjs` 的 `plugins-use-bedrock-api-only` 强制）。
 */
export { Context, FiberState, HostContainer, HostScope } from './container'
export type { Disposer, Fiber, Plugin, PluginFunction, PluginObject, ServiceName } from './container'
export type {
  BeforeRequestDetails,
  EffectiveProxy,
  McpServerService,
  TestHarnessService,
  WindowState,
  WriteGateCardResolver,
} from './types'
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
  readSpellcheckPreference,
  readUiScale,
  safeOrigin,
  applyProxySinkhole,
  PROXY_SINKHOLE,
  PROXY_SINKHOLE_RULES,
  toElectronProxy,
} from './tab-summary'
