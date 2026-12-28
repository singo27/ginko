/**
 * 投影 / 窗口共用的纯辅助（零运行时 `electron` 导入，可供 Node vitest 直接加载）。
 */
import {
  isAllowedNavigationUrl,
  type AppliedProxyConfig,
  type PermissionKind,
  type TabRecord,
} from '@ginko/browser-core'
import {
  DEFAULT_ADDRESS_BAR_PINS,
  DEFAULT_CLOSE_BEHAVIOR,
  DEFAULT_SEARCH_ENGINE_TEMPLATE,
  DEFAULT_SHELL_TRANSPARENCY,
  DEFAULT_THEME_PREFERENCE,
  isSettingsSectionView,
  normalizeAddressBarPins,
  normalizeCloseBehavior,
  normalizeShellTransparency,
  normalizeUiScale,
  type DevToolsDockMode,
  type DevToolsStateView,
  type SettingsSectionView,
  type ShellPreferences,
  type TabSummary,
  type ThemePreference,
  type UiScale,
  type ViewportRect,
} from '@ginko/desktop-contracts'

export type WindowGeometry = { x: number; y: number; width: number; height: number }

/** Electron `session.setProxy` 入参（不依赖运行时 electron 模块）。 */
export type ElectronProxyConfig =
  | { mode: 'direct' }
  | { mode: 'system' }
  | { mode: 'fixed_servers'; proxyRules: string; proxyBypassRules: string }

/** 壳层快照推送去抖窗口（同一 tick 内多个事件只推一次）。 */
export const SNAPSHOT_DEBOUNCE_MS = 16
/** 窗口几何 / 会话持久化去抖。 */
export const WINDOW_PERSIST_DEBOUNCE_MS = 300
/** 启动时最多恢复的窗口数（防止异常数据一次拉起过多窗口）。 */
export const MAX_RESTORED_WINDOWS = 4
/** 默认非敏感 UI 偏好（settings_update 的基线）。 */
export const DEFAULT_PREFERENCES: ShellPreferences & { spellcheck?: boolean } = {
  bookmarkBarVisible: false,
  defaultBookmarkScope: 'global',
  addressBarPins: { ...DEFAULT_ADDRESS_BAR_PINS },
  searchEngineTemplate: DEFAULT_SEARCH_ENGINE_TEMPLATE,
  themePreference: DEFAULT_THEME_PREFERENCE,
  shellTransparency: DEFAULT_SHELL_TRANSPARENCY,
  homeUrl: '',
  uiScale: 1,
  closeBehavior: DEFAULT_CLOSE_BEHAVIOR,
  hideClientUserAgent: false,
  spellcheck: false,
}
/** 主页地址上限（防止把超长字符串写进 app_settings 快照）。 */
export const HOME_URL_MAX_CHARS = 2048
/** 已启动平台包 id 的持久化键（`decisions/0032`；值归一化后写回）。 */
export const STARTED_PACKAGES_SETTING_KEY = 'packages.started'

/** 读取界面缩放（app_settings 独立键 `ui.scale`，非法值回退 1x）。 */
export function readUiScale(store: { getSetting(key: string): unknown }): UiScale {
  return normalizeUiScale(store.getSetting('ui.scale'))
}

/** 读取持久化的主页地址：非法值静默回退为「内置起始页」（空串）。 */
export function readHomeUrl(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_PREFERENCES.homeUrl
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > HOME_URL_MAX_CHARS || !isAllowedNavigationUrl(trimmed)) {
    return DEFAULT_PREFERENCES.homeUrl
  }
  return trimmed
}

/** 读取持久化「隐藏 Ginko 浏览器标识」开关（非布尔或缺省一律回退 false）。 */
export function readHideClientUserAgent(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_PREFERENCES.hideClientUserAgent === true
  return (raw as Partial<ShellPreferences>).hideClientUserAgent === true
}

/** 读取持久化「网页输入拼写检查」开关（非布尔或缺省一律回退 false）。 */
export function readSpellcheckPreference(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_PREFERENCES.spellcheck === true
  return (raw as { spellcheck?: unknown }).spellcheck === true
}

/** 归一化持久化 `preferences` 记录，缺省或非法字段一律回退 DEFAULT_PREFERENCES。 */
export function normalizeStoredPreferences(
  raw: unknown,
  themePreference: ThemePreference,
  uiScale: UiScale,
): ShellPreferences & { spellcheck?: boolean } {
  const value = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<ShellPreferences>
  return {
    bookmarkBarVisible:
      typeof value.bookmarkBarVisible === 'boolean' ? value.bookmarkBarVisible : DEFAULT_PREFERENCES.bookmarkBarVisible,
    defaultBookmarkScope: value.defaultBookmarkScope === 'session' ? 'session' : 'global',
    addressBarPins: normalizeAddressBarPins(value.addressBarPins),
    searchEngineTemplate:
      typeof value.searchEngineTemplate === 'string' &&
      value.searchEngineTemplate.startsWith('https://') &&
      value.searchEngineTemplate.includes('%s')
        ? value.searchEngineTemplate
        : DEFAULT_PREFERENCES.searchEngineTemplate,
    themePreference,
    shellTransparency: normalizeShellTransparency(value.shellTransparency),
    homeUrl: readHomeUrl(value.homeUrl),
    uiScale,
    closeBehavior: normalizeCloseBehavior(value.closeBehavior),
    hideClientUserAgent: readHideClientUserAgent(raw),
    spellcheck: readSpellcheckPreference(raw),
  }
}

/** fail-closed 黑洞：无 `direct://` 故障转移，连不上即 ERR_PROXY_*。 */
export const PROXY_SINKHOLE_RULES = 'socks5://127.0.0.1:1'

export const PROXY_SINKHOLE: AppliedProxyConfig = { mode: 'fixed_servers', rules: PROXY_SINKHOLE_RULES }

/** 把已解析的代理配置映射成 Electron `session.setProxy` 需要的形状。 */
export function toElectronProxy(proxy: AppliedProxyConfig): ElectronProxyConfig {
  if (proxy.mode === 'fixed_servers') {
    return {
      mode: 'fixed_servers',
      proxyRules: proxy.rules,
      proxyBypassRules: proxy.bypassList ?? '',
    }
  }
  return { mode: proxy.mode }
}

export function toElectronSinkhole(): ElectronProxyConfig {
  return toElectronProxy(PROXY_SINKHOLE)
}

/** 解析或 setProxy 失败时改挂黑洞并切断旧连接，禁止保留上一份直连 PAC。 */
export async function applyProxySinkhole(target: {
  setProxy(config: unknown): Promise<unknown>
  closeAllConnections?(): Promise<unknown> | void
}): Promise<void> {
  try {
    await target.setProxy(toElectronSinkhole())
  } catch {
    // 黑洞本身失败也不得改回 direct
  }
  try {
    await target.closeAllConnections?.()
  } catch {
    // 结清失败不掩盖阻断
  }
}

/** 安全取 origin（非法 URL 返回 undefined）。 */
export function safeOrigin(raw: string): string | undefined {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : undefined
  } catch {
    return undefined
  }
}

/** 新窗口叠放偏移（并排对照时避免完全重合）。 */
export function offsetGeometry(geometry: WindowGeometry): WindowGeometry {
  return {
    x: Math.max(0, geometry.x + 28),
    y: Math.max(0, geometry.y + 28),
    width: geometry.width,
    height: geometry.height,
  }
}

/** 设置分栏白名单（viewMode 校验，直连 `@ginko/desktop-contracts` 单一真源）。 */
export function isSettingsSection(value: unknown): value is SettingsSectionView {
  return isSettingsSectionView(value)
}

/** 设备权限的中文名（决定浮层文案）。 */
export function permissionLabel(permission: PermissionKind): string {
  if (permission === 'camera') return '使用摄像头'
  if (permission === 'microphone') return '使用麦克风'
  if (permission === 'notifications') return '发送系统通知'
  if (permission === 'clipboard-read') return '读取剪贴板'
  if (permission === 'geolocation') return '获取地理位置'
  return '使用设备权限'
}

/** 为人的标签补齐 `lend` / `lastReadBy`（`tab_list` 与窗口快照共用）。 */
export function enrichHumanTabSummary(
  tab: TabSummary,
  record: Pick<TabRecord, 'lend' | 'lastReadBy'>,
  clientNameOf: (clientId: string) => string,
): TabSummary {
  const lend = record.lend
  const visibleLend =
    lend !== undefined &&
    (lend.status === 'requested' ||
      lend.status === 'active' ||
      lend.status === 'suspended' ||
      lend.status === 'reclaiming')
      ? {
          lendStatus: lend.status,
          lendClientId: lend.clientId,
          lendClientName: clientNameOf(lend.clientId),
        }
      : undefined
  const lastReadBy = record.lastReadBy
  if (visibleLend === undefined && lastReadBy === undefined) return tab
  return {
    ...tab,
    ...(lastReadBy !== undefined
      ? {
          lastReadBy: {
            clientId: lastReadBy.clientId,
            clientName: clientNameOf(lastReadBy.clientId),
            at: lastReadBy.at,
          },
        }
      : {}),
    ...visibleLend,
  }
}

/** 读取持久化的窗口开发者工具停靠偏好（非法值回退默认右侧 420px）。 */
export function readStoredDevToolsPrefs(raw: unknown): {
  dock: DevToolsDockMode
  sizePx: number
  openTabId: string | null
  openGen: number
} {
  const rec = raw !== null && typeof raw === 'object' ? (raw as { dock?: unknown; sizePx?: unknown }) : {}
  const dock: DevToolsDockMode = rec.dock === 'bottom' || rec.dock === 'detach' ? rec.dock : 'right'
  const min = dock === 'bottom' ? 160 : 240
  const fallback = dock === 'bottom' ? 300 : 420
  const sizePx =
    typeof rec.sizePx === 'number' && Number.isFinite(rec.sizePx)
      ? Math.max(min, Math.min(1600, Math.round(rec.sizePx)))
      : fallback
  return { dock, sizePx, openTabId: null, openGen: 0 }
}

/** 合成窗口 DevTools 投影状态（含停靠夹取后的真实 DIP 尺寸）。 */
export function buildWindowDevToolsProjection(args: {
  devTools: { dock: DevToolsDockMode; sizePx: number; openTabId: string | null } | undefined
  activeTabId: string | null
  activeWebContents?: { isDevToolsOpened?: () => boolean } | null
  canShowDocked: boolean
  contentRect: ViewportRect
  solveAppliedSize: (rect: ViewportRect, dock: 'right' | 'bottom', sizePx: number) => number
}): DevToolsStateView {
  let activeTabDetachedOpen = false
  try {
    activeTabDetachedOpen = args.activeWebContents?.isDevToolsOpened?.() === true
  } catch {
    // 忽略已销毁视图
  }
  const dt = args.devTools ?? { dock: 'right' as const, sizePx: 420, openTabId: null }
  const dockedForActive = dt.openTabId !== null && dt.openTabId === args.activeTabId && dt.dock !== 'detach'
  const open = activeTabDetachedOpen || dockedForActive
  const appliedSizePx =
    dockedForActive && args.canShowDocked && dt.dock !== 'detach'
      ? args.solveAppliedSize(args.contentRect, dt.dock, dt.sizePx)
      : 0
  return { open, dock: dt.dock, sizePx: dt.sizePx, appliedSizePx, tabId: open ? args.activeTabId : null }
}

/** URL 的 origin（审计用；不记录路径 / 查询串等可能含敏感信息的部分）。 */
export function originOf(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}
