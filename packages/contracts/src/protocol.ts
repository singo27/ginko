/**
 * 壳层 ↔ main 进程的窄通道协议（唯一真源）。
 *
 * 架构纪律（docs/design/architecture.md §1 纪律 4、docs/design/invariants.md I9）：
 * - 壳层 renderer 零权威状态、零数据库句柄、零 `electron` / `node:*` 引用；
 *   它只能 `invoke(channel, payload)` 并订阅 main 推送的不可变快照；
 * - 本文件是**纯类型 + 常量**（零运行时依赖），可同时被 main / 壳层 / 测试引用；
 * - 通道按 `registerCapability` 的 id 命名（M1a 壳层即 `human` 客户端；M1b 起同一注册表
 *   同时派生 MCP 工具，能力对等，见 0028 / 0027）。
 */

/** 应用显示名（对外 UI；内部名「四杏」不进界面文案）。 */
import type { DecisionView } from './decision'
import type { DiagnosticQueryInput, DiagnosticQueryResult } from './diagnostics'
import type { OverlayAnchorRect } from './geometry'
import type {
  AppUpdateCheckInput,
  AppUpdateCheckOutput,
  InstalledPackageView,
  PackageDraftInput,
  PackageDraftOutput,
  PackageFeedAddInput,
  PackageFeedAddOutput,
  PackageFeedListOutput,
  PackageFeedRemoveInput,
  PackageFeedRemoveOutput,
  PackageFeedResetOfficialInput,
  PackageFeedResetOfficialOutput,
  PackageFeedUpdateInput,
  PackageFeedUpdateOutput,
  PackageInstallPreview,
  PackageStoreState,
  PackageTrialInput,
  PackageTrialOutput,
} from './packages'
import type {
  CompanionControlRequest,
  CompanionControlResult,
  CompanionRuntimeState,
  CompanionStateReport,
  CompanionSyncBindingsInput,
  CompanionSyncBindingsOutput,
  PlatformDownloadFileInput,
  PlatformDownloadFileOutput,
  PlatformIdentityProbeInput,
  PlatformIdentityProbeOutput,
  PlatformSignedFetchInput,
  PlatformSignedFetchOutput,
} from './companion-rpa'
import type { PlatformPackageSnapshot } from './platform-package'
import type { UiScale } from './ui-scale'
import type { DipDelta, Size, ViewportRect } from './geometry'
import type { ProbeFrameInfo, ProbeSnapshotNode } from './probe-protocol'
import type { NoticeSeverity, SurfaceRequest, SurfaceSpec } from './surface'
import type { CloseBehavior } from './system-integration'
import type {
  GinkoOverviewOutput,
  PkgSkillOutput,
  RouterSkillAgentId,
  RouterSkillSyncResult,
  RouterSkillTargetStatus,
  SkillSummary,
} from './skills'
import type { ShellTransparency, ThemePreference } from './theme'
import type { DevicePermissionKind } from './permissions'
import type { DevToolsDockMode, DevToolsStateView, WindowContentMode } from './window'

export const APP_DISPLAY_NAME = 'Ginko'

/** 壳层 → main 的能力调用通道。出站流与握手见 `events.ts` 的 `ginko:out` / `ginko:hello`。 */
export const IPC_INVOKE_CHANNEL = 'ginko:invoke'

/** 后台标签镜像帧（优先二进制 `bytes` 直传去 base64 化；保留 `dataUrl` 兼容）。 */
export type MirrorFrame = {
  tabId: string
  bytes?: Uint8Array
  mimeType?: 'image/jpeg' | 'image/png'
  dataUrl?: string
  width: number
  height: number
  at: number
}

export type UiCommand =
  | { type: 'open-identity-switcher' }
  | { type: 'open-find' }
  | { type: 'find-next' }
  | { type: 'find-prev' }
  | { type: 'open-downloads' }
  | { type: 'open-bookmarks' }
  | { type: 'open-history' }
  | { type: 'open-downloads-page' }
  | { type: 'open-history-page' }
  | { type: 'open-bookmarks-page' }
  | {
      type: 'open-settings'
      section?: SettingsSectionView
    }
  | { type: 'open-package-install'; packageId: string; version?: string }
  | { type: 'open-migration' }
  | { type: 'focus-address-bar' }
  | { type: 'new-tab' }
  | { type: 'close-tab' }
  | { type: 'restore-tab' }
  | { type: 'reload' }
  | { type: 'zoom'; action: 'in' | 'out' | 'reset' }
  | { type: 'toggle-mute' }
  | { type: 'toggle-bookmark-bar' }
  | { type: 'toggle-sidebar' }
  | {
      type: 'bookmarks-manager-action'
      action: 'edit' | 'reveal'
      bookmarkId: string
    }
  | {
      type: 'bookmarks-manager-create'
      kind: 'url' | 'folder'
      scope: BookmarkScope
      root: 'toolbar' | 'other'
      folderId: string
    }
  | {
      type: 'bookmarks-manager-tree'
      action: 'expand-all' | 'collapse-all' | 'import-html' | 'export-html'
      scope?: BookmarkScope
    }
  | {
      type: 'address-bar-edit'
      action: 'select-all' | 'cut' | 'paste'
      text?: string
    }
  | {
      type: 'passwords-manager-action'
      action: 'reveal-toggle' | 'edit' | 'delete' | 'reload'
      credentialId: string
    }
  | { type: 'history-reload' }

// ── 快照 DTO（main → 壳层，不可变轮询）────────────────────────────────────

export type SessionHealthView = 'unknown' | 'valid' | 'expired' | 'challenge'

/** 地址栏可配置常驻项（未常驻时安全类/活跃类仍按需自动浮现，不可彻底屏蔽）。 */
export const ADDRESS_BAR_PIN_KEYS = [
  'home',
  'agent',
  'inbox',
  'downloads',
  'permissions',
  'history',
  'bookmarks',
  'devtools',
] as const

export type AddressBarPinKey = (typeof ADDRESS_BAR_PIN_KEYS)[number]

export type AddressBarPins = Record<AddressBarPinKey, boolean>

export const DEFAULT_ADDRESS_BAR_PINS: AddressBarPins = {
  home: true,
  agent: false,
  inbox: false,
  downloads: false,
  permissions: true,
  history: true,
  bookmarks: true,
  devtools: false,
}

export function isAddressBarPinKey(value: unknown): value is AddressBarPinKey {
  return typeof value === 'string' && (ADDRESS_BAR_PIN_KEYS as readonly string[]).includes(value)
}

export function normalizeAddressBarPins(raw: unknown): AddressBarPins {
  const source = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  return {
    home: typeof source.home === 'boolean' ? source.home : DEFAULT_ADDRESS_BAR_PINS.home,
    agent: typeof source.agent === 'boolean' ? source.agent : DEFAULT_ADDRESS_BAR_PINS.agent,
    inbox: typeof source.inbox === 'boolean' ? source.inbox : DEFAULT_ADDRESS_BAR_PINS.inbox,
    downloads: typeof source.downloads === 'boolean' ? source.downloads : DEFAULT_ADDRESS_BAR_PINS.downloads,
    permissions: typeof source.permissions === 'boolean' ? source.permissions : DEFAULT_ADDRESS_BAR_PINS.permissions,
    history: typeof source.history === 'boolean' ? source.history : DEFAULT_ADDRESS_BAR_PINS.history,
    bookmarks: typeof source.bookmarks === 'boolean' ? source.bookmarks : DEFAULT_ADDRESS_BAR_PINS.bookmarks,
    devtools: typeof source.devtools === 'boolean' ? source.devtools : DEFAULT_ADDRESS_BAR_PINS.devtools,
  }
}

/** 非敏感 UI 偏好（只允许这些键经 settings_update 修改，见 control-plane §2 `system` 档）。 */
export type ShellPreferences = {
  /** 标签条下方常驻书签栏（左全局 + 右当前身份）。 */
  bookmarkBarVisible: boolean
  /** 收藏小卡片默认作用域（初始 `'global'`，记忆上次选择）。 */
  defaultBookmarkScope?: BookmarkScope
  /** 地址栏工具常驻偏好（缺省按 DEFAULT_ADDRESS_BAR_PINS 归一化）。 */
  addressBarPins?: AddressBarPins
  /** 默认搜索引擎模板，`%s` 为查询占位符（内置 Bing / Google / 百度 / DuckDuckGo）。 */
  searchEngineTemplate: string
  /** 主页地址（地址栏主页按钮的目标）；空串 = 内置起始页（新标签页）。 */
  homeUrl: string
  /** 主题偏好：跟随系统 / 深色 / 浅色（main 唯一持有，壳层只读，`0034`）。 */
  themePreference: ThemePreference
  /** macOS 壳层毛玻璃透明度档位（缺省按 DEFAULT_SHELL_TRANSPARENCY 归一化）。 */
  shellTransparency?: ShellTransparency
  /** 界面整体缩放（六档；main 唯一持有，壳层只读，`0039`）。 */
  uiScale: UiScale
  /** 关闭最后一个可见窗口：托盘后台（A）或完全退出（B）；默认 A。 */
  closeBehavior: CloseBehavior
  /** 隐藏默认 User-Agent 中的 Ginko 客户端标识（缺省 false；开启后仅保留标准 Chromium UA）。 */
  hideClientUserAgent?: boolean
  /** 网页输入拼写检查开关（缺省 false）。 */
  spellcheck?: boolean
}

/** 设置页分栏闭集（viewMode 的一部分，main 持有）。 */
export const SETTINGS_SECTIONS = [
  'packages',
  'pairing',
  'identities',
  'appearance',
  'downloads',
  'history',
  'bookmarks',
  'passwords',
  'records',
  'migration',
  'diagnostics',
  'system',
  'about',
] as const

export type SettingsSectionView = (typeof SETTINGS_SECTIONS)[number]

/** 设置页分栏白名单校验。 */
export function isSettingsSectionView(value: unknown): value is SettingsSectionView {
  return typeof value === 'string' && (SETTINGS_SECTIONS as readonly string[]).includes(value)
}

/**
 * 插件工作台默认首屏面板标识与安全子路由规则（`docs/design/01-browser/window-and-surface.md` §3）：
 * 底座不绑定任何业务领域面板名，任意插件均可自定义符合安全标识符语法的一级面板路由（排除壳层保留路由词）。
 */
export const DEFAULT_DATA_PANEL_ID = 'overview'

const DATA_PANEL_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
const RESERVED_DATA_PANEL_IDS: ReadonlySet<string> = new Set(['browse', 'session', 'settings', 'theatre'])

export type DataPanelId = string

/** 插件工作台面板路由校验（main 的 `ui_setViewMode` 校验与壳层导航共用）。 */
export function isDataPanelId(value: unknown): value is DataPanelId {
  return typeof value === 'string' && DATA_PANEL_ID_PATTERN.test(value) && !RESERVED_DATA_PANEL_IDS.has(value)
}

/**
 * 窗口视图模式（main 权威，`docs/design/01-browser/window-and-surface.md` §3）：
 * 网页可见性与内容矩形只能由它推导，壳层只发 `ui_setViewMode` 意图。
 */
export type WindowViewModeView =
  | { kind: 'browse' }
  | { kind: 'workspace'; packageId: string; panel?: DataPanelId | string }
  | { kind: 'settings'; section: SettingsSectionView }
  | { kind: 'data'; panel: DataPanelId }
  | { kind: 'theatre'; returnTo: 'browse' }
  | { kind: 'app'; route: string | null }

/**
 * 解析 `window_sessions.content_json`：
 * 仅接受可安全恢复的浏览态 / 设置分栏 / 平台工作台 / 数据面板 / app 路由，非法或暂未实现的 `theatre` 回落 `{ kind: 'browse' }`。
 */
export function parseWindowContentJson(raw: string | null | undefined): WindowViewModeView {
  if (typeof raw !== 'string' || raw.trim() === '') return { kind: 'browse' }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { kind: 'browse' }
  }
  if (typeof parsed !== 'object' || parsed === null) return { kind: 'browse' }
  const obj = parsed as Record<string, unknown>
  switch (obj['kind']) {
    case 'browse':
      return { kind: 'browse' }
    case 'settings':
      return isSettingsSectionView(obj['section']) ? { kind: 'settings', section: obj['section'] } : { kind: 'browse' }
    case 'workspace': {
      const packageId = obj['packageId']
      if (typeof packageId !== 'string' || packageId.trim() === '') return { kind: 'browse' }
      const panel = obj['panel']
      return typeof panel === 'string' && panel.length > 0 && panel.length <= 64
        ? { kind: 'workspace', packageId, panel }
        : { kind: 'workspace', packageId }
    }
    case 'data':
      return isDataPanelId(obj['panel']) ? { kind: 'data', panel: obj['panel'] } : { kind: 'browse' }
    case 'app':
      return obj['route'] === null || (typeof obj['route'] === 'string' && obj['route'] !== 'theatre')
        ? { kind: 'app', route: obj['route'] as string | null }
        : { kind: 'browse' }
    default:
      return { kind: 'browse' }
  }
}

/** 窗口摘要（身份切换器「已在另一窗口」、通知与对话框寻址使用）。 */
export type WindowSummary = {
  windowId: string
  sessionId: string | null
  focused: boolean
  title: string
  viewMode: WindowViewModeView['kind']
}

/** 会话摘要（身份切换器 / 设置页使用）。 */
export type SessionSummary = {
  id: string
  name: string
  color: string
  platform: string
  accountHint?: string
  health: SessionHealthView
  boundPackageId?: string
  /** 代理配置（身份编辑表单回显；不是凭据）。 */
  proxy?: ProxyInput
  /** 生效代理来源（`EffectiveProxy.source`）。 */
  proxySource?: 'session' | 'software' | 'system'
  /** 生效代理标签（配置名等；`EffectiveProxy.label`）。 */
  proxyLabel?: string
  /** 运行时代理阻断（不落库；fail-closed，不得改 stored mode 为 direct）。 */
  proxyBlocked?: boolean
  /** UA 整串覆盖（身份编辑表单回显）。 */
  userAgent?: string
  /** 最后使用时间（毫秒）。 */
  lastUsedAt: number
  /** 是否固定在侧栏会话列表顶部分组。 */
  pinned: boolean
  /** 该身份的待处理项计数（待批确认卡 + 借用申请 + 需人工处理）。 */
  pendingCount: number
}

/** 人体标签摘要（标签条 / 窗口恢复使用）。 */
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
  /** 3 秒「已被〈客户端名〉读取」轻提示（读写未借出的人标签后短暂展示）。 */
  lastReadBy?: { clientId: string; clientName: string; at: number }
  /** 当前网页缩放（100 = 1.0；地址栏胶囊用）。 */
  zoomFactor: number
  /** 当前标签站点图标（经当前身份网络栈清洗后的光栅 `data:image/*;base64,...`；无则省略）。 */
  faviconUrl?: string
  /** Agent 最近动作的固定中文短语（main 生成，节流 ≥200ms；无则省略）。 */
  agentAction?: string
  /** 借出状态（仅人的标签可能有；M1b）。 */
  lendStatus?: 'requested' | 'active' | 'suspended' | 'reclaiming'
  lendClientId?: string
  lendClientName?: string
}

/** Agent 标签组里的客户端标签（② 可见 / ③ 后台）。 */
export type AgentTabSummary = {
  tabId: string
  sessionId: string
  clientId: string
  clientName: string
  render: 'visible' | 'background'
  title: string
  url: string
  loading: boolean
  active: boolean
  /** 需要人处理的原因（登录 / 验证 / 接管 / 原生 UI）；null 表示正常。 */
  needsHuman?: string | null
  /** 最近动作固定短语（main 生成；无则省略）。 */
  agentAction?: string
}

/** 页内查找状态（查找条渲染）。 */
export type FindStateView = {
  open: boolean
  query: string
  matches: number
  activeMatchOrdinal: number
}

export type DownloadStateView = 'progressing' | 'completed' | 'cancelled' | 'interrupted'

export type DownloadSummary = {
  id: string
  sessionId: string
  fileName: string
  url: string
  state: DownloadStateView
  receivedBytes: number
  totalBytes: number
  savePath: string
  startedAt: number
}

/** 单窗口 UI 状态快照。 */
export type WindowSnapshot = {
  windowId: string
  activeSessionId: string | null
  tabs: TabSummary[]
  activeTabId: string | null
  /** 单会话可见标签硬上限（来自 limits.MAX_VISIBLE_TABS_PER_SESSION，支持测试环境覆盖）。 */
  maxVisibleTabsPerSession: number
  /** 当前激活标签是否已收藏在当前身份书签内。 */
  activeTabBookmarked: boolean
  /** 窗口视图模式（main 权威；决定网页可见性与内容矩形）。 */
  viewMode: WindowViewModeView
  /** 当前窗口的浮层栈（main 权威，按 `plane` 升序 + `openedAt` 升序）。 */
  surfaces: SurfaceSpec[]
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  find: FindStateView
  /** Agent 标签组（每个客户端一组；人可点击接管）。 */
  agentTabs: AgentTabSummary[]
  downloads: DownloadSummary[]
  /** 书签数据代次：变化时壳层重新拉取书签（避免快照内嵌大数组）。 */
  bookmarksRevision: number
  /** 当前正在查看镜像的后台标签 id（null 表示未开启镜像）。 */
  mirroringTabId: string | null
  /** 全局收件箱待办数（M1b 起非零；M1a 恒 0）。 */
  inboxCount: number
  /** 正在运行的后台任务数（M1a 无借出/脚本，恒 0）。 */
  runningCount: number
  /** 本窗口绑定的未决决定只读视图（overlay / 自测使用）。 */
  decisions: DecisionView[]
  /** 当前窗口开发者工具停靠与开关状态（main 权威）。 */
  devTools?: DevToolsStateView
}

/** 零 CDP 控制台观测条目（`page_console` 返回项，已脱敏截断）。 */
export type PageConsoleLevel = 'verbose' | 'info' | 'warning' | 'error'

export type PageConsoleEntry = {
  level: PageConsoleLevel
  message: string
  source?: string
  line?: number
  at: number
}

/** 零 CDP 网络请求摘要条目（`page_network` 返回项，URL 敏感查询参已脱敏，零 Cookie/Header/Body）。 */
export type PageNetworkEntry = {
  method: string
  url: string
  resourceType: string
  statusCode: number | null
  failed: boolean
  error?: string
  durationMs: number
  startedAt: number
}

/** 宿主运行时版本信息（仅展示与诊断抄送用）。 */
export type AppRuntimeInfo = {
  arch: string
  electron?: string
  chromium?: string
  node?: string
}

/** 壳层全量快照（所有窗口共享会话列表；窗口部分按当前窗口）。 */
export type ShellSnapshot = {
  revision: number
  app: {
    name: string
    version: string
    platform: 'macos' | 'windows' | 'linux'
    /** 宿主运行时版本信息（可选：测试快照夹具可省略）。 */
    runtime?: AppRuntimeInfo
    /** 当前生效主题（同步给 Layer 4 浮层视图保持深浅一致）。 */
    effectiveTheme: 'dark' | 'light'
    isDefaultBrowser: boolean
    defaultBrowserPrompted: boolean
    /** 非敏感 UI 偏好（main 持久化于 app_settings，壳层只读渲染）。 */
    preferences: ShellPreferences
    /**
     * 已启动平台包 id（稳定排序；main 持久化于 app_settings `packages.started`）。
     * 壳层只渲染该列表中的平台包；为空时左侧「平台」分组整体隐藏（`decisions/0032`）。
     */
    startedPackageIds: string[]
    /**
     * 本机已安装平台包清单与展示元数据（`decisions/0064`：取代静态 `BUILTIN_PLATFORM_PACKAGES`）。
     * 可选：既有最小快照夹具可省略，壳层按 `?? []` 处理。
     */
    installedPackages?: readonly InstalledPackageView[]
    /**
     * 官方托管插件商店状态与目录缓存（`decisions/0064`）。
     */
    packageStore?: PackageStoreState
    /**
     * 已启动平台包的组件图快照（`packages.md` §10.3–§10.4）；未启动的包不产生条目。
     * 可选：M1 快照与既有字面量不携带该字段，壳层按 `?? []` 处理。
     */
    packageGraphs?: readonly PlatformPackageSnapshot[]
    /** 本机 MCP 端点与薄桥路径（配对向导写入客户端配置）。 */
    mcpSocketPath: string
    mcpBridgePath: string
    /** 本机回环 Streamable HTTP 主接入地址（如 `http://127.0.0.1:47821/mcp`；未启用时为空串或省略）。 */
    mcpHttpUrl?: string
    /** 本机回环 Streamable HTTP 运行态摘要（0025：端口自定义、冲突回退与启停状态）。 */
    mcpHttp?: McpHttpRuntimeStatus
    /** 当前存在活跃连接/会话的 MCP `clientId` 列表（0025：接入页实时接通状态）。 */
    activeMcpClientIds?: string[]
    /** 上次运行是否正常退出（false = 崩溃恢复引起了本次启动）。 */
    lastRunClean: boolean
    /** 系统托盘是否可用；false 时关闭行为 A 按 B 回退，设置页禁用 A。 */
    trayAvailable: boolean
    /** 伴生 RPA 采集器只读运行态与计划卡投影（`decisions/0065`、`companion-rpa.md` §5）。 */
    companionStates?: readonly CompanionRuntimeState[]
    /** 底座通用与已启用插件技能 L1 摘要目录（0032：设置页「AI 已掌握的技能」只读展示）。 */
    skills?: SkillSummary[]
  }
  sessions: SessionSummary[]
  /** 全应用窗口摘要（跨窗口寻址、身份「已在另一窗口」提示）。 */
  windows: WindowSummary[]
  window: WindowSnapshot
}

// ── 命令入参 / 出参 ───────────────────────────────────────────────────────

export type McpHttpRuntimeStatus = {
  enabled: boolean
  url: string
  configuredPort: number
  actualPort: number | null
  portFallback: boolean
  disabledByEnv: boolean
  overriddenByEnv: boolean
}

export type CliPathStatus = {
  supported: boolean
  targetPath: string
  installed: boolean
  conflict: boolean
  inPath: boolean
  pathHint?: string
  cliReady: boolean
}

export type GrantAdminScopeKind = 'site' | 'session' | 'all_sessions'
export type GrantAdminDepth = 'readonly' | 'operate'
export type GrantAdminTtl = 'today' | '30d' | 'forever'

export type AdminGrantView = {
  grantId: string
  clientId: string
  capabilities: string[]
  sessions: string[]
  allSessions?: boolean
  excludeSessions?: string[]
  origins: string[] | 'all'
  entities: string[]
  allSessionEntities?: boolean
  global?: boolean
  expiresAt: number | null
  createdAt: number
  source: string
}

export type ProxyInput =
  | { mode: 'direct' }
  | { mode: 'system' }
  | { mode: 'inherit' }
  | { mode: 'profile'; profileId: string }
  | { mode: 'fixed_servers'; rules: string; bypassList?: string }

export type SoftwareProxyInput = { mode: 'direct' } | { mode: 'system' } | { mode: 'profile'; profileId: string }

export type ProxyProfileSummary = {
  id: string
  name: string
  protocol: 'http' | 'https' | 'socks5'
  host: string
  port: number
  bypassList?: string
  hasCredential: boolean
}

/** 暴露面字段来源：页面 JS / 已挂载 Session / 本机 OS（无标签时）。 */
export type ExposureFieldSource = 'page' | 'session' | 'os'

export type ExposureField<T> = { value: T; from: ExposureFieldSource }

export type ExposureUserAgentData = {
  brands: Array<{ brand: string; version: string }>
  platform: string
  mobile: boolean
} | null

export type ExposureSharedSurface = {
  id: 'gpu' | 'canvas' | 'webgl' | 'font' | 'screen' | 'chromium' | 'tls'
  shared: true
  note: string
}

export type ExposureExitProbe =
  | { probed: true; ip?: string; colo?: string; loc?: string }
  | { probed: false; error: string }

/** `session_inspectExposure` 只读报告（0014 F；不含账密）。 */
export type SessionExposureReport = {
  sessionId: string
  proxySource?: 'session' | 'software' | 'system'
  proxyLabel?: string
  proxyMode?: 'direct' | 'system' | 'fixed_servers'
  proxyRules?: string
  proxyBypass?: string
  proxyBlocked: boolean
  unavailable: string[]
  userAgent: ExposureField<string | null>
  userAgentData: ExposureUserAgentData
  userAgentDataNote?: string
  timeZone: ExposureField<string>
  language: ExposureField<string>
  languages: ExposureField<string[]>
  webRtcPolicy: 'default' | 'disable_non_proxied_udp'
  sharedSurfaces: ExposureSharedSurface[]
  exit?: ExposureExitProbe
}

/** 地址栏提交结果：导航 / 搜索 / 被拦 / 跨身份粘贴需确认。 */
export type NavResult =
  | { kind: 'navigated'; url: string }
  | { kind: 'search'; url: string }
  | { kind: 'blocked'; value: string }
  /** 跨身份粘贴：main 已生成决定浮层，壳层无需再弹窗。 */
  | { kind: 'confirm-paste'; fromSessionId: string; url: string; decisionId?: string }

export type ChromeImportKind = 'bookmarks' | 'history' | 'passwords'

/** 密码作用域：`global` 全身份共享；`session` 归属单一身份（删身份级联删除）。 */
export type PasswordScope = 'global' | 'session'

/** 已保存密码摘要（零明文密码字段，供设置页与列表投影使用）。 */
export type SavedPasswordSummary = {
  credentialId: string
  scope: PasswordScope
  sessionId: string | null
  origin: string
  username: string
  createdAt: number
  updatedAt: number
}

export type ChromeImportResult = {
  kind: ChromeImportKind
  ok: boolean
  imported: number
  duplicates: number
  skipped: number
  /** 人类可读的失败 / 跳过原因（最多 10 条）。 */
  messages: string[]
}

/** 外部 AI Agent 的配对类型（不含内部伴生凭据）。 */
export type ExternalHarnessKind = 'claude-code' | 'codex' | 'cursor' | 'generic'

/** 配对（harness 接入）摘要；明文令牌只在创建当次返回一次。 */
export type PairingSummary = {
  clientId: string
  displayName: string
  harnessKind: ExternalHarnessKind | 'companion'
  createdAt: number
  lastSeenAt: number | null
  revokedAt: number | null
}

/** 确认卡六要素（机械计算，展示快照；不含明文）。 */
export type ConfirmationSixElements = {
  whatToDo: string
  targetScope: string
  tierAndSideEffect: string
  undoOrCompensate: string
  paramsRedacted: string
  triggeredBy: string
}

/** 全局收件箱里的待批确认卡。 */
export type ConfirmationSummary = {
  confirmationId: string
  clientId: string
  clientDisplayName: string
  capability: string
  tier: string
  status: string
  createdAt: number
  expiresAt: number
  sixElements: ConfirmationSixElements
  /** 仅写类长期授权在 M2 才出现；M1 恒为 false。 */
  longTermAllowed: boolean
  /** 目标身份（卡片顶栏身份锚点；会话已删时缺省）。 */
  sessionId?: string
  sessionName?: string
  sessionColor?: string
  tabId?: string
  /** 目标站点 origin（脱敏后）。 */
  origin?: string
  /**
   * 是否展示「仅这次」。缺省 true；`grant_request` 申请的是一段时间的授权范围，
   * 不存在单次冻结工具调用可重调，必须为 false。
   */
  onceAllowed?: boolean
  /** 目标会话当前写端点闸门保护态（0063；由结构化字段驱动收件箱提示，不从展示文案解析）。 */
  writeGateStatus?: 'active' | 'entity_bound_no_endpoints' | 'unprotected'
}

export type BookmarkScope = 'global' | 'session'

export type BookmarkSummary = {
  bookmarkId: string
  scope: BookmarkScope
  sessionId: string | null
  title: string
  url: string
  folder: string
}

export type HistorySummary = {
  id: number
  url: string
  title: string
  visitedAt: number
}

export type BookmarkListOutput = {
  bookmarks: BookmarkSummary[]
  /** 仅人侧调用附带按 origin 去重的已缓存图标，MCP 省略以防 base64 噪音。 */
  favicons?: Record<string, string>
}

/** 书签树节点视图（`bookmark_tree` / 管理页共用）。 */
export type BookmarkNodeView = {
  bookmarkId: string
  scope: BookmarkScope
  sessionId: string | null
  parentId: string
  root: 'toolbar' | 'other'
  kind: 'folder' | 'url'
  title: string
  url: string | null
  position: number
}

export type BookmarkTreeOutput = {
  nodes: BookmarkNodeView[]
  /** 仅人侧调用附带按 origin 去重的已缓存图标，MCP 省略以防 base64 噪音。 */
  favicons?: Record<string, string>
}

/** `page_wait` 的等待条件：文本/选择器出现与消失、`refGone`、URL 匹配、加载完成或真实网络静默（决策 `0060`）。 */
export type PageWaitUntil = {
  text?: string
  textGone?: string
  selector?: string
  selectorGone?: string
  refGone?: string
  url?: string
  load?: 'complete' | 'networkidle'
}

/** 全部壳层可调用的命令（M1a）。
 *  M1b 起同一份能力注册表会额外派生 MCP 工具（100% 能力对等，见 0028 / 0027 §2）。 */
export type CommandMap = {
  // 几何上报：壳层唯一允许的「非业务」通道（browser-shell §1.2）
  layout_reportViewport: {
    input: {
      rect: ViewportRect
      /**
       * 侧栏展开/收起等布局过渡的视口桥接相位：
       * - `'capture'`：仅抓取当前可见网页的视口位图并返回 `snapshotDataUrl`，暂不隐藏 `page` 槽位；
       * - `'hold'`：壳层已渲染快照就位，暂停 `page` 槽位（不触发布局重排，超时自动解除）；
       * - `'commit'`：过渡结束落定最终矩形并恢复 `page` 槽位（全程仅一次 resize）。
       */
      transition?: 'capture' | 'hold' | 'commit'
    }
    output: { ok: true; snapshotDataUrl?: string | null }
  }
  // 壳层上报主题配色，main 单点计算系统窗口按钮 Overlay 高度（browser-shell §1.1）
  layout_updateWindowControls: {
    input: { color: string; symbolColor: string }
    output: { ok: true }
  }
  // 窗口视图模式（浏览器 / 平台工作台 / 设置 / 沉浸）：main 推导网页可见性与内容矩形
  ui_setViewMode: { input: { mode: WindowViewModeView }; output: { ok: true } }
  // 内容模式（browse / 不透明 app route）；与 setViewMode 并存至 Phase 4
  ui_setContent: { input: { content: WindowContentMode }; output: { ok: true } }
  // 打开一个无决定浮层（带决定的浮层由 main 独占发起）
  ui_openSurface: { input: { surface: SurfaceRequest }; output: { surfaceId: string } }
  // 渲染器只报内在尺寸，main 求解最终矩形
  ui_reportSurfaceMetrics: {
    input: { surfaceId: string; intrinsicSize: Size }
    output: { ok: true }
  }
  // 拖拽只报 DIP / 屏幕域增量（不乘 uiScale），main 夹取并持久化窗口内位置
  ui_moveSurface: { input: { surfaceId: string; delta: DipDelta }; output: { ok: true } }
  // catcher / chrome 带指针按下（点外关闭轻浮层；shield 激活时同 tick 收回）
  ui_pointerDown: { input: { region: 'chrome' | 'catcher' }; output: { ok: true } }
  // 关闭浮层（缺省关栈顶）；关闭带决定的浮层等价于取消纯 UI 决定
  ui_closeSurface: { input: { surfaceId?: string }; output: { ok: true } }
  // 解析决定（CAS 一次；二次调用返回 CONFIRMATION_ALREADY_CONSUMED，过期返回 CONFIRMATION_EXPIRED）
  ui_resolveDecision: {
    input: { decisionId: string; actionId: string; reason?: string }
    output: { ok: true }
  }
  // 提交或取消页面 HTTP Basic / Digest / Proxy 认证弹窗（human-only，凭据绝不落审计）
  ui_submitHttpAuth: {
    input: { challengeId: string; action: 'submit' | 'cancel'; username?: string; password?: string }
    output: { ok: true }
  }
  /** 全局收件箱：未绑定窗口呈现的待决决定（human-only）。 */
  decision_listPending: {
    input: Record<string, never>
    output: { decisions: DecisionView[] }
  }
  // 主题偏好（main 持久化并同步 nativeTheme；壳层只读快照）
  ui_setThemePreference: {
    input: { preference: ThemePreference }
    output: { ok: true }
  }
  // 界面整体缩放（viewAction；main 落 app_settings + 三壳层视图 setZoomFactor）
  ui_setScale: {
    input: { scale: UiScale }
    output: { ok: true; scale: UiScale }
  }
  // 一次性提示：壳层发起（同样由 main 持有与投递，几何才准确）
  notice_raise: {
    input: {
      severity: NoticeSeverity
      message: string
      detail?: string
      ttlMs?: number
      dedupeKey?: string
      /** 文案含页面派生内容时置 true，渲染端标注不可信。 */
      untrusted?: boolean
    }
    output: { noticeId: string }
  }
  // 一次性提示：壳层主动关闭 / 展开全文（点击 / 手动）
  notice_dismiss: { input: { noticeId: string }; output: { ok: true } }
  notice_setExpanded: { input: { noticeId: string; expanded: boolean }; output: { ok: true } }
  // 会话（身份）
  session_create: {
    input: {
      name: string
      color?: string
      accountHint?: string
      proxy?: ProxyInput
      userAgent?: string
    }
    output: { sessionId: string }
  }
  session_update: {
    input: {
      sessionId: string
      patch: {
        name?: string
        color?: string
        accountHint?: string
        proxy?: ProxyInput
        userAgent?: string
      }
    }
    output: { ok: true }
  }
  // 删除是安全动作：main 先生成决定浮层，人确认后才落库并回收
  session_delete: { input: { sessionId: string }; output: { ok: true; pending?: boolean; decisionId?: string } }
  session_switch: { input: { sessionId: string }; output: { ok: true } }
  session_togglePin: { input: { sessionId: string }; output: { pinned: boolean } }
  session_reorder: { input: { sessionId: string; toIndex: number }; output: { ok: true } }
  session_showMenu: { input: { sessionId: string }; output: { ok: true } }
  /** 站点设备权限白名单（「身份 × 站点」；human-only：人查看与撤销）。 */
  permission_list: {
    input: { sessionId?: string }
    output: { grants: Array<{ origin: string; permissions: DevicePermissionKind[] }> }
  }
  permission_revoke: {
    input: { sessionId?: string; origin: string; permission?: DevicePermissionKind }
    output: { ok: true }
  }
  session_list: { input: Record<string, never>; output: { sessions: SessionSummary[] } }
  session_status: {
    input: { sessionId: string }
    output: {
      session: SessionSummary
      locks: { identityHeld: boolean; writeHeld: boolean; waiters: number }
      tabs: { human: number; clientVisible: number; clientBackground: number }
      evaluate: boolean
      writeGate: {
        status: 'active' | 'entity_bound_no_endpoints' | 'unprotected'
        ruleCount: number
      }
    }
  }
  /** 人显式开关 `page_evaluate`（human-only；绑定会话永久锁死）。 */
  session_setAllowEvaluate: { input: { sessionId: string; allow: boolean }; output: { ok: true } }
  /** 身份暴露面自检（human-only；0014 F；`probeExit` 默认 false，不进 MCP）。 */
  session_inspectExposure: {
    input: { sessionId: string; probeExit?: boolean }
    output: SessionExposureReport
  }
  proxy_profile_list: { input: Record<string, never>; output: { profiles: ProxyProfileSummary[] } }
  proxy_profile_create: {
    input: {
      name: string
      protocol: 'http' | 'https' | 'socks5'
      host: string
      port: number
      bypassList?: string
      credential?: { username: string; password: string }
    }
    output: { profile: ProxyProfileSummary }
  }
  proxy_profile_update: {
    input: {
      profileId: string
      patch: {
        name?: string
        protocol?: 'http' | 'https' | 'socks5'
        host?: string
        port?: number
        bypassList?: string | null
      }
      credential?: { username: string; password: string } | null
    }
    output: { profile: ProxyProfileSummary }
  }
  proxy_profile_delete: { input: { profileId: string }; output: { ok: true } }
  // 标签
  tab_list: { input: { sessionId: string }; output: { tabs: TabSummary[] } }
  tab_open: {
    input: {
      url?: string
      activate?: boolean
      /** 渲染方式：人的标签恒为 visible；客户端可用 background（OSR）。 */
      render?: 'visible' | 'background'
      /** 显式目标身份（MCP 客户端必须传；壳层缺省为当前身份）。 */
      sessionId?: string
    }
    output: { tabId: string }
  }
  /** 人接管客户端标签（② 原地转人标签；③ 停止客户端并在此处理新开人的标签）。 */
  tab_takeOver: { input: { tabId: string }; output: { ok: true; newTabId: string | null } }
  tab_close: { input: { tabId: string; sessionId?: string }; output: { ok: true } }
  tab_activate: { input: { tabId: string; sessionId?: string }; output: { ok: true } }
  tab_togglePin: { input: { tabId: string }; output: { pinned: boolean } }
  tab_toggleMute: { input: { tabId: string }; output: { muted: boolean } }
  tab_reorder: { input: { tabId: string; toIndex: number }; output: { ok: true } }
  tab_closeOthers: { input: { tabId: string }; output: { ok: true } }
  tab_restoreRecentlyClosed: { input: Record<string, never>; output: { tabId: string | null } }
  /** 人主动交出标签（human-only）→ 直接进入 active 借出态，挂透明拦截层 + 附加 CDP。 */
  tab_lend: { input: { tabId: string; clientId: string; ttlMs?: number }; output: { ok: true } }
  /** 客户端申请借用人的标签（read 档；批准后获该标签临时 act.lent）。 */
  tab_requestLend: {
    input: { tabId: string; sessionId?: string; reason?: string }
    output: { tabId: string; requestId: string | null; status: string }
  }
  /** 人批准借用（human-only）→ active，并挂透明拦截层 + 附加 CDP。 */
  tab_approveLend: { input: { tabId: string }; output: { ok: true } }
  /** 人拒绝借用申请（human-only）。 */
  tab_rejectLend: { input: { tabId: string }; output: { ok: true } }
  /** 人收回借出（human-only，两段式）。 */
  tab_reclaim: { input: { tabId: string }; output: { ok: true } }
  /** 客户端主动释放借出的标签（act.lent；safeDegrade 免卡）。 */
  tab_release: { input: { tabId: string; sessionId?: string }; output: { ok: true } }
  /** 动作时间线（只追加审计的只读视图；human-only）。 */
  audit_list: {
    input: { limit?: number; beforeSeq?: number; tier?: string }
    output: {
      lines: Array<{
        auditId: string
        auditSeq: number
        phase: string
        ts: number
        clientId: string
        capability: string
        tier: string
        resultCode: string | null
        resultState: string
        paramsRedacted: Record<string, unknown>
        traceId?: string | null
        callId?: string | null
        decisionId?: string | null
      }>
      hasMore?: boolean
      nextBeforeSeq?: number
    }
  }
  /** 壳层渲染错误经受控窄通道上报（viewAction；main 侧限流 + 二次脱敏）。 */
  shell_reportError: {
    input: { level: 'warn' | 'error'; event: string; message: string; stack?: string }
    output: { ok: true }
  }
  /** 诊断日志查询（human-only；main 侧分页，不把全量日志推给渲染器）。 */
  diagnostic_query: { input: DiagnosticQueryInput; output: DiagnosticQueryResult }
  /** 导出脱敏诊断包（human-only；系统保存对话框）。 */
  diagnostic_export: { input: Record<string, never>; output: { ok: boolean; path?: string } }
  /** 按需检查客户端更新（human-only 只读；零后台遥测）。 */
  app_checkUpdate: { input: AppUpdateCheckInput; output: AppUpdateCheckOutput }
  /** 收件箱：待批准的借用申请列表（human-only 读取）。 */
  lend_listRequests: {
    input: Record<string, never>
    output: {
      requests: Array<{
        tabId: string
        sessionId: string
        title: string
        url: string
        clientId: string
        clientDisplayName: string
        reason?: string
        requestedAt: number
        writeGateStatus?: 'active' | 'entity_bound_no_endpoints' | 'unprotected'
      }>
    }
  }
  /** 开始 / 停止查看后台 OSR 标签的只读镜像（人 watch；升帧 / 降帧）。 */
  tab_startMirror: { input: { tabId: string }; output: { ok: true } }
  tab_stopMirror: { input: Record<string, never>; output: { ok: true } }
  /** 收件箱：需要人处理的后台标签（登录 / 验证 / 接管 / 文件选择器）。 */
  needsHuman_list: {
    input: Record<string, never>
    output: {
      items: Array<{
        tabId: string
        sessionId: string
        title: string
        url: string
        reason: string
        clientId: string | null
        clientName: string | null
        /** 进入「需人工处理」的时间（epoch ms）。 */
        flaggedAt: number
      }>
    }
  }
  /** 「在此处理」：同身份新开人的标签完成登录 / 验证。 */
  needsHuman_handle: { input: { tabId: string }; output: { newTabId: string } }
  /** 读取标签截图（敏感元素矩形默认遮罩；空白 / 无帧返回 SCREENSHOT_UNAVAILABLE）。 */
  page_screenshot: {
    input: { tabId: string; sessionId?: string; maskSensitive?: boolean }
    output: {
      untrusted: true
      origin: string
      mimeType: 'image/png'
      base64: string
      width: number
      height: number
      masked: boolean
      maskedCount: number
    }
  }
  /** 在标签上执行可信输入（点击 / 悬浮 / 填表 / 输入 / 按键 / 滚动 / 下拉选择；需要自有标签或借出授权）。 */
  page_act: {
    input: {
      tabId: string
      sessionId?: string
      kind: 'click' | 'hover' | 'fill' | 'type' | 'press' | 'scroll' | 'select'
      ref: string
      value?: string
      clickCount?: 1 | 2
    }
    output: {
      ok: true
      interceptedWrites: unknown[]
      writeGateWarning?: 'entity_bound_no_endpoints'
    }
  }
  /** 打开标签原生右键菜单（固定 / 静音 / 复制 / 关闭其他 / 关闭 / 恢复）。 */
  tab_showMenu: { input: { tabId: string }; output: { ok: true } }
  /** 打开地址栏输入框或标签栏空白区原生右键菜单（粘贴并前往 / 复制完整网址 / 新建恢复标签）。 */
  nav_showAddressMenu: {
    input: {
      target: 'address' | 'tabstrip'
      currentText?: string
      selectedText?: string
      activeUrl?: string
    }
    output: { ok: true }
  }
  /** 按序号激活标签（`0..8`，`-1` 表示最后一个；Cmd/Ctrl+1..9）。 */
  tab_activateIndex: { input: { index: number }; output: { tabId: string | null } }
  /** 在当前身份的标签间循环切换（Ctrl+Tab / Ctrl+Shift+Tab）。 */
  tab_cycle: { input: { step: 1 | -1 }; output: { tabId: string | null } }
  // 导航
  nav_go: { input: { input: string }; output: NavResult }
  /** 在指定标签内导航（客户端只能操作自有标签 / 借出标签；替代暴露 nav_go 的越权面）。 */
  page_navigate: {
    input: { tabId: string; url: string; sessionId?: string }
    output: { url: string; title: string }
  }
  page_back: { input: { tabId: string; sessionId?: string }; output: { url: string; title: string } }
  page_forward: { input: { tabId: string; sessionId?: string }; output: { url: string; title: string } }
  page_reload: { input: { tabId: string; sessionId?: string; ignoreCache?: boolean }; output: { ok: true } }
  page_findInPage: {
    input: { tabId: string; sessionId?: string; query: string }
    output: { matches: number; activeMatchOrdinal: number }
  }
  page_wait: {
    input: { tabId: string; sessionId?: string; until: PageWaitUntil; timeoutMs?: number }
    output: { ok: true }
  }
  page_evaluate: {
    input: { tabId: string; sessionId?: string; expression: string }
    output: { untrusted: true; origin: string; result: unknown }
  }
  nav_back: { input: Record<string, never>; output: { ok: true } }
  nav_forward: { input: Record<string, never>; output: { ok: true } }
  nav_reload: { input: { ignoreCache?: boolean }; output: { ok: true } }
  nav_stop: { input: Record<string, never>; output: { ok: true } }
  /** 主页：优先导航到已设置的主页地址，未设置时回到内置起始页（新标签页）。 */
  nav_home: { input: Record<string, never>; output: { url: string } }
  nav_zoom: { input: { action: 'in' | 'out' | 'reset' }; output: { zoomFactor: number } }
  /** 开关或调整当前窗口激活网页的开发者工具（human-only；支持右侧/底部停靠与独立窗口）。 */
  devtools_toggle: {
    input: {
      action?: 'toggle' | 'open' | 'close' | 'set-dock' | 'resize'
      dock?: DevToolsDockMode
      sizePx?: number
      tabId?: string
    }
    output: { open: boolean; dock: DevToolsDockMode; sizePx: number; tabId: string | null }
  }
  /** 打开开发者工具并定位指定坐标或进入元素检查（human-only）。 */
  devtools_inspect: {
    input: { x?: number; y?: number; tabId?: string }
    output: { open: boolean; dock: DevToolsDockMode; tabId: string }
  }
  /** 零 CDP 读取标签近期控制台日志（已脱敏，页面内容不可信）。 */
  page_console: {
    input: { tabId: string; sessionId?: string; levels?: PageConsoleLevel[]; limit?: number; sinceTs?: number }
    output: {
      untrusted: true
      origin: string
      entries: PageConsoleEntry[]
      totalBuffered: number
      truncated: boolean
    }
  }
  /** 零 CDP 读取标签近期网络请求摘要（URL 敏感参数已脱敏，零凭据/请求体）。 */
  page_network: {
    input: {
      tabId: string
      sessionId?: string
      status?: 'all' | 'failed' | 'slow'
      limit?: number
      sinceTs?: number
      slowThresholdMs?: number
    }
    output: {
      untrusted: true
      origin: string
      entries: PageNetworkEntry[]
      totalBuffered: number
      truncated: boolean
    }
  }
  /** 读取标签页面快照（隔离世界探针；敏感元素值已脱敏，支持同源与跨源子帧聚合、子树裁剪与增量 Diff）。 */
  page_snapshot: {
    input: {
      tabId: string
      sessionId?: string
      mode?: 'interactive' | 'full'
      sinceSnapshotId?: string
      rootRef?: string
      maxDepth?: number
    }
    output: {
      untrusted: true
      origin: string
      url: string
      docGen: string
      title: string
      snapshotId?: string
      nodes: ProbeSnapshotNode[]
      frames?: ProbeFrameInfo[]
      truncated: boolean
      truncatedChildren?: number
      omitted: { nodes: number; chars: number }
      diff?: {
        baseSnapshotId: string
        added: ProbeSnapshotNode[]
        removed: string[]
        changed: ProbeSnapshotNode[]
        unchangedCount: number
      }
      diffFallbackReason?: 'base_not_found' | 'navigated'
    }
  }
  /** 读取标签可见正文或标题大纲（隔离世界探针；敏感元素原地脱敏，支持多帧聚合，不挂 CDP）。 */
  page_read: {
    input: { tabId: string; sessionId?: string; mode?: 'text' | 'outline'; maxChars?: number }
    output: {
      untrusted: true
      origin: string
      url: string
      title: string
      mode: 'text' | 'outline'
      content: string
      headings?: Array<{ level: number; text: string }>
      frames?: ProbeFrameInfo[]
      truncated: boolean
      omittedChars: number
    }
  }
  // 页内查找
  find_start: { input: { query?: string }; output: FindStateView }
  find_update: { input: { query: string }; output: FindStateView }
  find_next: { input: { forward: boolean }; output: FindStateView }
  find_stop: { input: Record<string, never>; output: FindStateView }
  // 书签 / 历史 / 下载（业务能力去窗口化：目标 ID 由 MCP Schema 必填，人侧省略时由 ControlGate 补齐）
  bookmark_list: { input: { scope?: BookmarkScope; sessionId?: string }; output: BookmarkListOutput }
  bookmark_tree: { input: { scope?: BookmarkScope; sessionId?: string }; output: BookmarkTreeOutput }
  bookmark_createFolder: {
    input: { scope?: BookmarkScope; sessionId?: string; parentId?: string; root: 'toolbar' | 'other'; title: string }
    output: { node: BookmarkNodeView }
  }
  bookmark_update: {
    input: { bookmarkId: string; title?: string; url?: string }
    output: { node: BookmarkNodeView }
  }
  bookmark_move: {
    input: {
      bookmarkId: string
      parentId: string
      root: 'toolbar' | 'other'
      position?: number
      targetScope?: BookmarkScope
      targetSessionId?: string
    }
    output: { node: BookmarkNodeView }
  }
  bookmark_exportHtml: {
    input: { scope?: BookmarkScope; sessionId?: string }
    output: { ok: boolean; path?: string }
  }
  bookmark_openFolderMenu: {
    input: { bookmarkId: string; x: number; y: number }
    output: { ok: true }
  }
  bookmark_showMenu: {
    input: {
      surface: 'bar' | 'manager' | 'popover'
      target: 'node' | 'root' | 'blank'
      bookmarkId?: string
      scope?: BookmarkScope
      root?: 'toolbar' | 'other'
      inSearch?: boolean
      anchor?: OverlayAnchorRect
    }
    output: { ok: true }
  }
  bookmark_add: {
    input: {
      scope?: BookmarkScope
      sessionId?: string
      title: string
      url: string
      folder?: string
      parentId?: string
      root?: 'toolbar' | 'other'
    }
    output: { bookmark: BookmarkSummary }
  }
  bookmark_remove: { input: { bookmarkId: string; sessionId?: string }; output: { ok: true } }
  history_search: {
    input: { sessionId?: string; query?: string; limit?: number; beforeTs?: number; beforeId?: number }
    output: { entries: HistorySummary[] }
  }
  history_clear: { input: { sessionId?: string; fromTs?: number }; output: { deletedCount: number } }
  history_remove: { input: { entryId: number; sessionId?: string }; output: { ok: true } }
  history_showMenu: {
    input: {
      entryId: number
      url: string
      title?: string
      surface?: 'manager' | 'popover'
    }
    output: { ok: true }
  }
  download_list: { input: { sessionId?: string }; output: { downloads: DownloadSummary[] } }
  download_open: { input: { downloadId: string }; output: { ok: true } }
  download_showInFolder: { input: { downloadId: string }; output: { ok: true } }
  download_cancel: { input: { downloadId: string }; output: { ok: true } }
  download_retry: { input: { downloadId: string }; output: { ok: true } }
  download_clear: { input: { sessionId?: string }; output: { deletedCount: number } }
  download_showMenu: { input: { downloadId: string }; output: { ok: true } }
  // 密码记忆、自动填充与设置管理（全量 human-only；MCP 物理不可见，密码零落日志）
  password_list: {
    input: { query?: string; scope?: PasswordScope | 'all'; sessionId?: string }
    output: { items: SavedPasswordSummary[]; available: boolean }
  }
  password_save: {
    input: { scope: PasswordScope; sessionId?: string; origin: string; username: string; password: string }
    output: { item: SavedPasswordSummary; updated: boolean }
  }
  password_update: {
    input: {
      credentialId: string
      origin?: string
      username?: string
      password?: string
      scope?: PasswordScope
      sessionId?: string
    }
    output: { item: SavedPasswordSummary }
  }
  password_remove: { input: { credentialId: string }; output: { ok: true } }
  password_reveal: { input: { credentialId: string }; output: { password: string } }
  password_resolvePrompt: {
    input: {
      promptId: string
      action: 'save' | 'dismiss'
      scope?: PasswordScope
      username?: string
      password?: string
    }
    output: { ok: true; saved: boolean }
  }
  password_applyAutofill: {
    input: { requestId: string; credentialId: string }
    output: { ok: true }
  }
  password_showMenu: {
    input: { credentialId: string; revealed?: boolean }
    output: { ok: true }
  }
  // Chrome 迁移（M1a 刚需，0029 §2）
  migrate_chromeBookmarks: {
    input: { mode: 'html' | 'json'; scope?: BookmarkScope; sessionId?: string }
    output: ChromeImportResult
  }
  migrate_chromeHistory: { input: Record<string, never>; output: ChromeImportResult }
  migrate_chromePasswords: {
    input: { mode?: 'direct' | 'csv'; scope?: PasswordScope; sessionId?: string }
    output: ChromeImportResult
  }
  // 应用 / 窗口
  // 配对与收件箱（human-only；MCP 工具面物理不存在）
  pairing_list: { input: Record<string, never>; output: { pairings: PairingSummary[] } }
  pairing_create: {
    input: { displayName: string; harnessKind: ExternalHarnessKind }
    output: { clientId: string; token: string; tokenSha256: string }
  }
  pairing_revoke: { input: { clientId: string }; output: { ok: true } }
  pairing_delete: { input: { clientId: string }; output: { ok: true } }
  confirmation_list: {
    input: Record<string, never>
    output: { confirmations: ConfirmationSummary[] }
  }
  confirmation_approve: {
    input: { confirmationId: string; mode: 'once' | 'day' | 'forever' }
    output: { ok: true }
  }
  confirmation_reject: { input: { confirmationId: string }; output: { ok: true } }
  // 平台包生命周期与官方托管商店（human-only，设置内人工操作；`decisions/0032`、`0064`）
  pkg_start: { input: { packageId: string }; output: { ok: true } }
  pkg_stop: { input: { packageId: string }; output: { ok: true } }
  pkg_store_refresh: { input: { force?: boolean; feedId?: string }; output: { store: PackageStoreState } }
  pkg_store_preview: { input: { packageId: string; version?: string }; output: { preview: PackageInstallPreview } }
  pkg_install: {
    input: { packageId: string; version?: string; expectedDirSha256?: string }
    output: { ok: true; installed: InstalledPackageView }
  }
  pkg_upgrade: {
    input: { packageId: string; version?: string; expectedDirSha256?: string }
    output: { ok: true; installed: InstalledPackageView; upgradedFrom?: string }
  }
  pkg_rollback: {
    input: { packageId: string; targetVersion: string }
    output: { ok: true; installed: InstalledPackageView; previousVersion?: string }
  }
  pkg_uninstall: { input: { packageId: string }; output: { ok: true } }
  // 插件商店多签名订阅源管理（全量 human-only，MCP 物理不可见，`0033` §2.1）
  pkg_feed_list: { input: Record<string, never>; output: PackageFeedListOutput }
  pkg_feed_add: { input: PackageFeedAddInput; output: PackageFeedAddOutput }
  pkg_feed_update: { input: PackageFeedUpdateInput; output: PackageFeedUpdateOutput }
  pkg_feed_remove: { input: PackageFeedRemoveInput; output: PackageFeedRemoveOutput }
  pkg_feed_reset_official: { input: PackageFeedResetOfficialInput; output: PackageFeedResetOfficialOutput }
  // M3 本地插件草稿起草与只读试跑（零安装至生产包目录，守 I24）
  pkg_draft: { input: PackageDraftInput; output: PackageDraftOutput }
  pkg_trial: { input: PackageTrialInput; output: PackageTrialOutput }
  settings_get: {
    input: Record<string, never>
    output: {
      searchEngineTemplate: string
      themePreference: ThemePreference
      shellTransparency: ShellTransparency
      bookmarkBarVisible: boolean
      defaultBookmarkScope?: BookmarkScope
      addressBarPins: AddressBarPins
      homeUrl: string
      closeBehavior: CloseBehavior
      hideClientUserAgent: boolean
      spellcheck?: boolean
      maxVisibleTabsPerSession: number
      maxBackgroundTabsGlobal: number
      softwareProxy: SoftwareProxyInput
    }
  }
  settings_update: {
    input: {
      patch: {
        bookmarkBarVisible?: boolean
        defaultBookmarkScope?: BookmarkScope
        addressBarPins?: Partial<AddressBarPins>
        searchEngineTemplate?: string
        homeUrl?: string
        shellTransparency?: ShellTransparency
        closeBehavior?: CloseBehavior
        hideClientUserAgent?: boolean
        spellcheck?: boolean
        softwareProxy?: SoftwareProxyInput
      }
    }
    output: { ok: true }
  }
  grant_list: {
    input: Record<string, never>
    output: {
      grants: Array<{
        grantId: string
        capabilities: string[]
        sessions: string[]
        allSessions?: boolean
        excludeSessions?: string[]
        origins: string[] | 'all'
        allSessionEntities?: boolean
        global?: boolean
        expiresAt: number | null
        source: string
      }>
    }
  }
  grant_capabilities: {
    input: Record<string, never>
    output: {
      capabilities: Array<{
        id: string
        tier: string
        description: string
        targetKind: string
      }>
    }
  }
  ginko_overview: {
    input: Record<string, never>
    output: GinkoOverviewOutput
  }
  pkg_skill: {
    input: { skillId: string }
    output: PkgSkillOutput
  }
  grant_request: {
    input: {
      capabilities: string[]
      scope: { sessions: string[]; origins: string[]; entities?: string[]; global?: boolean }
      reason: string
      constraints?: Record<string, unknown>
    }
    output: { confirmationId: string }
  }
  grant_revoke: { input: { grantId: string }; output: { ok: true } }
  grant_admin_list: {
    input: { clientId?: string }
    output: { grants: AdminGrantView[] }
  }
  grant_admin_create: {
    input: {
      clientId: string
      scopeKind: GrantAdminScopeKind
      depth: GrantAdminDepth
      sessionId?: string
      origin?: string
      allowSubdomains?: boolean
      excludeSessions?: string[]
      ttl: GrantAdminTtl
    }
    output: { grant: AdminGrantView }
  }
  grant_admin_revoke: { input: { grantId: string }; output: { ok: true } }
  mcp_setHttpPort: {
    input: { port: number }
    output: { mcpHttp: McpHttpRuntimeStatus }
  }
  cli_status: {
    input: Record<string, never>
    output: { cli: CliPathStatus }
  }
  cli_installPath: {
    input: Record<string, never>
    output: { cli: CliPathStatus }
  }
  cli_uninstallPath: {
    input: Record<string, never>
    output: { cli: CliPathStatus }
  }
  skill_sync_status: {
    input: Record<string, never>
    output: { targets: RouterSkillTargetStatus[] }
  }
  skill_sync_apply: {
    input: { agentIds: RouterSkillAgentId[] }
    output: { results: RouterSkillSyncResult[]; targets: RouterSkillTargetStatus[] }
  }
  confirmation_status: {
    input: { confirmationId: string }
    output: { status: string; resultingGrantId?: string; errorCode?: string }
  }
  app_setDefaultBrowser: { input: { enable: boolean }; output: { isDefault: boolean } }
  app_clearSiteData: { input: { sessionId?: string; origin: string }; output: { ok: true } }
  app_newWindow: { input: { sessionId: string }; output: { windowId: string } }
  app_closeWindow: { input: Record<string, never>; output: { ok: true } }

  // ── 声明式平台只读三原语与伴生 RPA 托管桥（0065 / 0026） ─────────────────────────
  platform_identityProbe: {
    input: PlatformIdentityProbeInput
    output: PlatformIdentityProbeOutput
  }
  platform_signedFetch: {
    input: PlatformSignedFetchInput
    output: PlatformSignedFetchOutput
  }
  platform_downloadFile: {
    input: PlatformDownloadFileInput
    output: PlatformDownloadFileOutput
  }
  rpa_companion_reportState: {
    input: CompanionStateReport
    output: { ok: true; receivedAt: number }
  }
  rpa_companion_syncBindings: {
    input: CompanionSyncBindingsInput
    output: CompanionSyncBindingsOutput
  }
  rpa_companion_control: {
    input: CompanionControlRequest
    output: CompanionControlResult
  }
  rpa_companion_status: {
    input: { companionId?: string }
    output: { companions: CompanionRuntimeState[] }
  }
}

export type CommandName = keyof CommandMap
export type CommandInput<C extends CommandName> = CommandMap[C]['input']
export type CommandOutput<C extends CommandName> = CommandMap[C]['output']

// ── 结果信封 ──────────────────────────────────────────────────────────────

export type ErrorPayloadView = {
  code: string
  message: string
  retryable: boolean
  nextAction: string
  details?: Record<string, unknown>
}

export type InvokeResult<T> = { ok: true; data: T } | { ok: false; error: ErrorPayloadView }
