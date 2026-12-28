/**
 * 宿主与外部插件共享的最小基础值类型（错误信封、会话健康态、主题、代理配置、标签摘要）。
 * 严禁包含桌面壳层窗口/浮层/几何/投影/探针等内部协议。
 */

/** 生效主题（解析系统偏好之后，只有深/浅）。 */
export type EffectiveTheme = 'dark' | 'light'

/** 生效主题模式别名（供宿主与插件视图窄桥共享）。 */
export type ThemeMode = EffectiveTheme

/** 会话登录与风控健康态闭集。 */
export type SessionHealthView = 'unknown' | 'valid' | 'expired' | 'challenge'

/** 统一错误载荷视图（跨 IPC / MCP / 伴生进程一致）。 */
export type ErrorPayloadView = {
  code: string
  message: string
  retryable: boolean
  nextAction: string
  details?: Record<string, unknown>
}

/** 会话代理配置入参。 */
export type ProxyInput =
  | { mode: 'direct' }
  | { mode: 'system' }
  | { mode: 'inherit' }
  | { mode: 'profile'; profileId: string }
  | { mode: 'fixed_servers'; rules: string; bypassList?: string }

/** 命名代理配置只读摘要（绝不含明文账密）。 */
export type ProxyProfileSummary = {
  id: string
  name: string
  protocol: 'http' | 'https' | 'socks5'
  host: string
  port: number
  bypassList?: string
  hasCredential: boolean
}

/** 标签只读摘要（供插件视图与 MCP 共享）。 */
export type TabSummary = {
  tabId: string
  sessionId: string
  title: string
  url: string
  loading: boolean
  pinned: boolean
  muted: boolean
  audible: boolean
  crashed: boolean
  active: boolean
  lastReadBy?: { clientId: string; clientName: string; at: number }
  zoomFactor: number
  faviconUrl?: string
  agentAction?: string
  lendStatus?: 'requested' | 'active' | 'suspended' | 'reclaiming'
  lendClientId?: string
  lendClientName?: string
}
