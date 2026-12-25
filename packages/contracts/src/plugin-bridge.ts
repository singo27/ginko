/**
 * `ginko-pkg://` 插件视图 ↔ main 宿主的窄桥契约。
 *
 * 纪律（`docs/decisions/0033`）：零 `node:` / `electron` / `vue` 依赖，纯类型、常量与纯函数。
 */
import type { CompanionRuntimeState } from './companion-rpa'
import type { StorePackageDisplay } from './packages'
import type { PlatformPackageDisplayPortal, PlatformPackagePlatform } from './platform-package'
import type { ErrorPayloadView, SessionHealthView } from './protocol'
import type { ThemeMode } from './theme'

export const IPC_PLUGIN_INVOKE_CHANNEL = 'ginko:pkg-invoke'
export const IPC_PLUGIN_STATE_CHANNEL = 'ginko:pkg-state'
export const IPC_PLUGIN_PICK_FILE_CHANNEL = 'ginko:pkg-pick-file'
export const IPC_PLUGIN_TOGGLE_INBOX_CHANNEL = 'ginko:pkg-toggle-inbox'
export const PLUGIN_ID_ARG_PREFIX = '--ginko-plugin-id='

export function parsePluginIdArg(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (!arg.startsWith(PLUGIN_ID_ARG_PREFIX)) continue
    const value = arg.slice(PLUGIN_ID_ARG_PREFIX.length).trim()
    if (value.length > 0) return value
  }
  return null
}

export type PluginHostSessionView = {
  id: string
  name: string
  color: string
  platform: string
  health: SessionHealthView
}

/** 已启动的双向关联伴生包运行时投影（供主插件视图通过 `PluginHostState.peerPackages` 消费，`0033` §3.2）。 */
export type PeerPackageRuntimeView = {
  packageId: string
  display: {
    name?: string
    shortBadge?: string
    portals: readonly PlatformPackageDisplayPortal[]
  }
  origins: readonly string[]
  platforms: readonly PlatformPackagePlatform[]
  companion: CompanionRuntimeState | null
}

export type PluginHostState = {
  packageId: string
  theme: ThemeMode
  identityColor: string
  inboxCount: number
  inboxOpen: boolean
  sessions: PluginHostSessionView[]
  display: StorePackageDisplay | null
  companion: CompanionRuntimeState | null
  /** 可选：已启动的关联伴生包运行时投影列表（含 `display.portals`/`origins`/`platforms`/`companion` 及 `meta`）。 */
  peerPackages?: readonly PeerPackageRuntimeView[]
  activeRoute: string | null
}

export type PluginFilePickOptions = {
  title?: string
  extensions?: readonly string[]
}

export type PluginFilePickResult = { canceled: true } | { canceled: false; path: string; name: string }

export type PluginInvokeResult<T = unknown> = { ok: true; data: T } | { ok: false; error: ErrorPayloadView }

export type GinkoPluginBridge = {
  readonly packageId: string
  getHostState(): Promise<PluginHostState>
  onHostState(listener: (state: PluginHostState) => void): () => void
  invoke<T = unknown>(capability: string, input?: Record<string, unknown>): Promise<PluginInvokeResult<T>>
  pickFile(options?: PluginFilePickOptions): Promise<PluginFilePickResult>
  toggleInbox(): Promise<void>
}
