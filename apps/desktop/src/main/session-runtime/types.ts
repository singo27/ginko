/**
 * 会话标签运行态的共享类型（窗口借还窄接口 + 标签视图条目 + 依赖）。
 *
 * 权威出处：`docs/design/01-browser/tab-model.md` §1–§7、
 * `docs/design/02-control/control-plane.md`。
 */
import type { BrowserWindow, WebContentsView } from 'electron'
import type {
  BrowserStore,
  ClipboardOriginRegistry,
  Clock,
  SessionRegistry,
  TabOwner,
  TabRegistry,
  TabRender,
} from '@ginko/browser-core'

/** 窗口向会话运行态借用 / 归还页面视图的窄接口（不持有 TabHost）。 */
export type BoundWindowHost = {
  windowId: string
  attachPage(view: WebContentsView): void
  detachPage(): void
  setTitle(sessionName: string | null, title: string): void
  popupWindow(): BrowserWindow | null
}

export type TabViewEntry = {
  tabId: string
  sessionId: string
  /** 拥有者：`'human'` 或客户端；渲染方式见 `render`。 */
  owner: TabOwner
  render: TabRender
  /** ① / ② 的窗口视图；③ 后台标签为 null（由 osrWindow 承载）。 */
  view: WebContentsView | null
  /** ③ 后台标签的离屏 BrowserWindow（② / ① 为 null）。 */
  osrWindow: BrowserWindow | null
  /** 后台标签遇到登录 / 验证 / 接管 / 原生 UI 时置位（进全局收件箱「在此处理」）。 */
  needsHuman: 'login' | 'challenge' | 'takeover' | 'window_open' | 'file_chooser' | null
  /** 进入 needsHuman 的时间（收件箱展示；null 表示正常）。 */
  needsHumanAt: number | null
  /** 当前地址（含重定向后的最终 URL）。 */
  url: string
  title: string
  loading: boolean
  crashed: boolean
  audible: boolean
  muted: boolean
  pinned: boolean
  /** 该标签记住的缩放系数（按身份 × 站点持久化）。 */
  zoomFactor: number
  /** 当前页面站点的光栅图标 `data:` URL（无则 null）。 */
  faviconUrl: string | null
  createdAt: number
  /** 最近一次活跃或水合的时间戳（用于空闲视图 LRU / TTL 回收）。 */
  lastActiveAt?: number
  /** 以外部 URL 打开且尚未提交任何页面导航；若首跳转为文件下载则自动关闭此临时空白标签。 */
  closeOnInitialDownload?: boolean
  /** 打开临时外链标签前的原活跃标签 ID，用于首跳下载自动关闭后把焦点归还原标签。 */
  openerTabId?: string | null
}

export type SessionTabRuntimeDeps = {
  sessionId: string
  store: BrowserStore
  clock: Clock
  sessions: SessionRegistry
  tabs: TabRegistry
  clipboard: ClipboardOriginRegistry
  /** 取该身份真实的 Electron `Session` 对象（用于 webPreferences.session）。 */
  getElectronSession: (sessionId: string) => Electron.Session
  /** 标签状态变化（标题 / URL / loading / 关闭等）——由 bridge 去抖后推送快照。 */
  onChanged: () => void
  /** 跨身份右键菜单「在其他身份中打开」。 */
  openInOtherIdentity: (url: string, fromSessionId: string) => void
  /** 新窗口打开（window.open / target=_blank 的统一路由）。人类动作须走闸门。 */
  openUrlInNewTab: (sessionId: string, url: string, options?: { activate?: boolean }) => void
  /** 网页右键菜单业务动作走 ControlGate（由 bridge.runHuman 注入）。 */
  invokeHumanCapability?: (capabilityId: string, payload: unknown, windowId: string) => void
  /** 该身份的新标签页 URL（内置本地起始页；缺省时退化为 about:blank）。 */
  startPageUrl?: (sessionId: string) => string | null
  /** 判断 URL 是否内置起始页（持久化归一为 about:blank，地址栏显示为空）。 */
  isStartPageUrl?: (url: string) => boolean
  /** 判断 URL 是否本机内置页面（起始页 / 错误页 / 代理阻断页 / 崩溃页）。 */
  isInternalPageUrl?: (url: string) => boolean
  /** 判断会话当前是否处于代理安全阻断（fail-closed 黑洞）状态。 */
  isSessionProxyBlocked?: (sessionId: string) => boolean
  /** 本地错误页 URL（走本机 http；缺省时退回 data: 页并启用递归保护）。 */
  errorPageUrl?: (input: { code: number; description: string; url: string }) => string | null
  /** 本地代理安全阻断专页 URL。 */
  proxyBlockedPageUrl?: (input: {
    code: number
    description: string
    url: string
    sessionId?: string
    identity?: string
    blocked?: boolean
  }) => string | null
  /** 本地标签崩溃恢复页 URL。 */
  crashPageUrl?: (input: { reason: string; url: string }) => string | null
  /** 新建空白标签后把焦点交给地址栏（壳层 UiCommand，不抢页面焦点）。 */
  focusAddressBar?: () => void
  /** 顶层导航发生（用于让「仅这次」的设备权限放行随页面刷新失效）。 */
  onNavigation?: (url: string) => void
  /** 导航完成（供 `plugin-history` 落库；Bedrock 转 `ginko:tab/did-navigate`）。 */
  onDidNavigate?: (info: { tabId: string; url: string; title: string; isTopLevel: boolean }) => void
  /** 页面标题更新（供 `plugin-history` 回写迟到标题；Bedrock 转 `ginko:tab/title-updated`）。 */
  onTitleUpdated?: (info: { tabId: string; url: string; title: string }) => void
  /** 站点图标缓存首次写入或变更（供 Bedrock 按需刷新书签投影）。 */
  onSiteFaviconUpdated?: (origin: string) => void
  /** 页面内 `ginko://` 内部链接（如迁移向导）转壳层 UI 指令。 */
  onInternalLink?: (action: string) => void
  /** 页面探针 preload 的绝对路径（隔离世界；零 exposeInMainWorld）。 */
  probePreloadPath?: string
  /** 激活标签变化（main 据此挂载 / 摘除透明拦截层）。 */
  onTabActivated?: (tabId: string) => void
  /** 承载保活容器：切身份 / 切视图时把借出 / 客户端可见标签挪进离屏容器，不销毁、不断流。 */
  keepalive?: { park(view: WebContentsView): void; unpark(view: WebContentsView): void }
  /** 后台 OSR 标签镜像帧（桥按单槽位推给壳层 canvas）。 */
  onMirrorFrame?: (tabId: string, image: Electron.NativeImage) => void
  /** 受控标签（②③ / 借出中的 ①）加载完成：桥据此在隔离世界开启拖放阻断。 */
  onControlledTabReady?: (tabId: string) => void
  onAudit?: (event: { type: string; [key: string]: unknown }) => void
  /** 该身份生效代理 mode，供新建 webContents 设 WebRTC 策略。 */
  webRtcProxyMode?: (sessionId: string) => string
  /** 读取该身份可选的自定义 UA 覆盖，供新建或水合 webContents 应用。 */
  resolveSessionUserAgent?: (sessionId: string) => string | undefined
  /** 读取全局网页输入拼写检查偏好（缺省 false）。 */
  isSpellcheckEnabled?: () => boolean
  /** 空闲人的可见标签视图池变动回调（切标签 / 水合后按水位触发异步回收）。 */
  onIdlePoolChanged?: () => void
  /** 页面控制台消息回调（零 CDP 观测，供 `page_console` 有界环形缓冲）。 */
  onConsoleMessage?: (info: {
    tabId: string
    webContentsId: number
    level: number
    message: string
    line: number
    sourceId: string
    origin: string
  }) => void
  /** 顶层跨域导航通知（清理旧 origin 观测缓冲，防 Grant 跨站点越权）。 */
  onTabOriginChanged?: (webContentsId: number, nextOrigin: string) => void
  /** 标签底层 WebContents 关闭或休眠销毁通知（释放控制台与网络观测缓冲）。 */
  onTabWebContentsDisposed?: (webContentsId: number, tabId: string) => void
  /** 标签登记 / 移除钩子（维护跨身份 O(1) tabId -> runtime 全局反查索引）。 */
  onTabRegistered?: (tabId: string) => void
  onTabUnregistered?: (tabId: string) => void
}

export type PersistedTabState = {
  tabId: string
  url: string
  title: string
  pinned: boolean
  muted: boolean
}

export const ZOOM_SETTING_KEY = 'pageZoom'
export const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]
