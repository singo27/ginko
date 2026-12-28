/**
 * 按 `viewKind` 裁剪的双渲染器窗口投影切片（`chrome` / `overlay`）。
 *
 * v0.6.0：一次性提示（notices）已合并进 `OverlayProjection`，壳层仅保留两个特权渲染器。
 */
import type { DecisionView } from './decision'
import type { ViewKind } from './events'
import type { ViewportRect } from './geometry'
import type { InstalledPackageView } from './packages'
import type {
  AgentTabSummary,
  BookmarkScope,
  FindStateView,
  SessionSummary,
  ShellSnapshot,
  TabSummary,
  WindowSnapshot,
  WindowSummary,
} from './protocol'
import type { NoticeSpec, SurfaceSpec } from './surface'
import type { UiScale } from './ui-scale'
import type { FocusOwner } from './window'

export type ChromeProjection = {
  viewKind: 'chrome'
  revision: number
  app: ShellSnapshot['app']
  sessions: SessionSummary[]
  windows: WindowSummary[]
  window: WindowSnapshot
}

export type OverlayProjection = {
  viewKind: 'overlay'
  revision: number
  effectiveTheme: 'dark' | 'light'
  windowId: string
  activeSessionId: string | null
  sessionColor?: string
  /**
   * 浮层视图已应用的整体缩放。`overlayRect` / `surfaces[].rect` / `noticeRect` 是 DIP；
   * 浮层文档被 `uiScale` 缩放，渲染前须除以它换算成文档内 CSS px（`ui-scale.ts` 三单位域）。
   */
  uiScale: UiScale
  overlayRect: ViewportRect
  catcher: ViewportRect | null
  surfaces: SurfaceSpec[]
  decisions: DecisionView[]
  /** 合并进浮层渲染器的一次性提示栈及其右下区域 DIP 矩形（无提示或关键告警暂停时为 `null`）。 */
  notices: NoticeSpec[]
  noticeRect: ViewportRect | null
  focusOwner: FocusOwner
  /** 浮层内对话框需要的最小会话切片（身份切换器 / 下载气泡 / 权限面板）。 */
  sessions: SessionSummary[]
  /** 当前激活标签（权限面板取 origin；下载明细仍按需 `download_list` 拉取）。 */
  activeTab: TabSummary | null
  /** 当前会话打开的人类标签列表（供 Layer 4 全局快速跳转 / 命令面板检索激活）。 */
  tabs?: TabSummary[]
  /** 已启动平台包 id 列表（供 Layer 4 命令面板跳转已启动插件工作台）。 */
  startedPackageIds?: string[]
  /** 已安装平台包展示元数据（供 Layer 4 命令面板与身份切换器显示插件名）。 */
  installedPackages?: readonly InstalledPackageView[]
  /** 配对向导在浮层里也要显示真实路径 / 平台，不能退回占位符。 */
  platform: 'macos' | 'windows' | 'linux'
  mcpSocketPath: string
  mcpBridgePath: string
  mcpHttpUrl?: string
  /** 书签数据代次：浮层里的书签气泡据此在别处增删后刷新。 */
  bookmarksRevision: number
  /** 下载数据代次：浮层里的下载气泡据此在开始/完成/清理后按需刷新，空闲零轮询。 */
  downloadsRevision?: number
  /** 当前会话是否存在进行中的下载（为 true 时下载气泡才按需刷新进度）。 */
  hasActiveDownloads?: boolean
  /** 当前会话进行中的下载条数。 */
  activeDownloadCount?: number
  /** 默认书签作用域偏好：供 Layer 4 收藏小卡片（`BookmarkStarDialog`）记住上次选择。 */
  defaultBookmarkScope?: BookmarkScope
  /** 收件箱待处理总数：浮层收件箱打开期间据此刷新列表。 */
  inboxCount: number
  /** 当前会话 Agent 受控标签列表：供 Layer 4 `popover:agent-tabs` 气泡渲染。 */
  agentTabs: AgentTabSummary[]
  /** 当前正在镜像的后台标签 id：供 Agent 气泡高亮镜像状态。 */
  mirroringTabId: string | null
  /** 当前页内查找态：供 Layer 4 悬浮查找胶囊实时显示匹配计数。 */
  find: FindStateView
  /**
   * 仅当 Layer 4 `settings` 设置弹窗打开时按需随帧附带的完整壳层快照，
   * 供弹窗内 13 个分栏响应式读取偏好 / MCP / 插件 / 技能 / 下载等状态；关闭后不附带。
   */
  snapshot?: ShellSnapshot
}

export type WindowProjection = ChromeProjection | OverlayProjection

export function projectionViewKind(projection: WindowProjection): ViewKind {
  return projection.viewKind
}
