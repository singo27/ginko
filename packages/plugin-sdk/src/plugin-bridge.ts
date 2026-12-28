/**
 * `ginko-pkg://` 插件视图 ↔ main 宿主的窄桥契约（零 `node:` / `electron` / `vue` 依赖）。
 */
import type { ErrorPayloadView, SessionHealthView, ThemeMode } from './common'
import type { CompanionRuntimeState } from './companion'
import type { PlatformPackageDisplayPortal, PlatformPackagePlatform, StorePackageDisplay } from './manifest'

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

/** 官方已验签进程内扩展模块投影（声明 `extendsPackage: <hostPackageId>` 且已启动）。 */
export type ExtensionPackageRuntimeView = {
  packageId: string
  version: string
  display: {
    name?: string
    shortBadge?: string
    portals: readonly PlatformPackageDisplayPortal[]
  }
  origins: readonly string[]
  platforms: readonly PlatformPackagePlatform[]
}

/** @deprecated 过渡别名，将在 L6 切换为 `ExtensionPackageRuntimeView` 后移除。 */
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
  /** 已启动且扩展本主包的官方进程内扩展模块列表。 */
  extensionPackages?: readonly ExtensionPackageRuntimeView[]
  /** @deprecated 过渡字段，将在 L6 移除。 */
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
