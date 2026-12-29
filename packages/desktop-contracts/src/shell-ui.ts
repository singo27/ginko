/**
 * 壳层高频纯 UI / 几何 / 指针 / 拖拽 / omnibox / 原生右键菜单轻量 IPC 契约。
 *
 * 纪律：
 * - 这些动作不承载业务权限决策、不对 MCP 暴露、不写安全审计，走 `ginko:shell-ui` 轻量直通路由；
 * - 仍受两层 `viewKind` 白名单与已知窗口 `webContents.id` 校验保护，外部网页与未注册渲染器不可调用；
 * - 原生右键菜单内触发的真实业务变更（如关闭标签、删书签）仍由 main 经 `ControlGate` 执行并落审计。
 */
import type { ViewKind } from './events'
import type { DipDelta, OverlayAnchorRect, Size, ViewportRect } from './geometry'
import type { BookmarkScope } from './protocol'
import type { OmniboxDropdownProps } from './surface'
import type { DevToolsDockMode } from './window'
import type { WindowControlAction } from './window-chrome'

export type ShellUiCommandMap = {
  /** 壳层上报主内容承载矩形与侧栏桥接相位（附 `scaleEpoch` 防缩放竞态）。 */
  layout_reportViewport: {
    input: {
      rect: ViewportRect
      transition?: 'capture' | 'hold' | 'commit'
      scaleEpoch?: number
    }
    output: { ok: true; snapshotDataUrl?: string | null }
  }
  /** 壳层上报标题栏主题配色，main 同步系统窗口按钮 Overlay（仅 Windows）。 */
  layout_updateWindowControls: {
    input: { color: string; symbolColor: string }
    output: { ok: true }
  }
  /** 壳层自绘窗口控制按钮动作（Linux 无边框窗口：最小化 / 最大化·还原 / 关闭）。 */
  window_control: {
    input: { action: WindowControlAction }
    output: { ok: true; maximized: boolean }
  }
  /** 浮层渲染器上报内在尺寸，main 就地重算 overlay 平面（不重建 chrome 全量快照）。 */
  ui_reportSurfaceMetrics: {
    input: { surfaceId: string; intrinsicSize: Size }
    output: { ok: true }
  }
  /** 非模态浮层拖拽增量（DIP），main 就地重算 overlay 平面（不重建 chrome 全量快照）。 */
  ui_moveSurface: {
    input: { surfaceId: string; delta: DipDelta }
    output: { ok: true }
  }
  /** chrome / overlay catcher 指针按下：关闭点外轻浮层，并在借出态同 tick 触发 shield 收回。 */
  ui_pointerDown: {
    input: { region: 'chrome' | 'catcher' }
    output: { ok: true }
  }
  /** 地址栏 omnibox 就地创建 / 刷新候选浮层（仅推 overlay 轻量增量，零全量 ShellSnapshot 重建）。 */
  omnibox_sync: {
    input: {
      origin: { x: number; y: number }
      size: Size
      props: OmniboxDropdownProps
    }
    output: { ok: true; surfaceId: string }
  }
  /** 关闭地址栏 omnibox 浮层（仅推 overlay 轻量增量）。 */
  omnibox_close: {
    input: { surfaceId?: string }
    output: { ok: true }
  }
  /** 壳层拖拽调整停靠开发者工具面板尺寸（高频拖拽直通 shell-ipc，不进 ControlGate）。 */
  devtools_resize: {
    input: { sizePx: number; commit?: boolean }
    output: { open: boolean; dock: DevToolsDockMode; sizePx: number; tabId: string | null }
  }
  /** 打开标签原生右键菜单。 */
  tab_showMenu: { input: { tabId: string }; output: { ok: true } }
  /** 打开地址栏输入框或标签栏空白区原生右键菜单。 */
  nav_showAddressMenu: {
    input: {
      target: 'address' | 'tabstrip'
      currentText?: string
      selectedText?: string
      activeUrl?: string
    }
    output: { ok: true }
  }
  /** 打开侧栏身份行原生右键菜单。 */
  session_showMenu: { input: { sessionId: string }; output: { ok: true } }
  /** 打开书签文件夹原生递归菜单。 */
  bookmark_openFolderMenu: {
    input: { bookmarkId: string; x: number; y: number }
    output: { ok: true }
  }
  /** 打开书签栏 / 书签管理器 / 书签气泡原生右键菜单。 */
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
  /** 打开浏览历史条目原生右键菜单。 */
  history_showMenu: {
    input: {
      entryId: number
      url: string
      title?: string
      surface?: 'manager' | 'popover'
    }
    output: { ok: true }
  }
  /** 打开下载记录原生右键菜单。 */
  download_showMenu: { input: { downloadId: string }; output: { ok: true } }
  /** 打开已保存密码行原生右键菜单。 */
  password_showMenu: { input: { credentialId: string; revealed?: boolean }; output: { ok: true } }
}

export type ShellUiCommandName = keyof ShellUiCommandMap
export type ShellUiInput<C extends ShellUiCommandName> = ShellUiCommandMap[C]['input']
export type ShellUiOutput<C extends ShellUiCommandName> = ShellUiCommandMap[C]['output']

const OVERLAY_SHELL_UI_OPS = [
  'ui_reportSurfaceMetrics',
  'ui_moveSurface',
  'ui_pointerDown',
  'bookmark_showMenu',
  'history_showMenu',
  'download_showMenu',
  'password_showMenu',
] as const satisfies readonly ShellUiCommandName[]

export const SHELL_UI_VIEW_ALLOWLIST: Record<ViewKind, ReadonlySet<string> | 'all'> = {
  chrome: 'all',
  overlay: new Set<string>(OVERLAY_SHELL_UI_OPS),
}

export function isShellUiAllowedForViewKind(viewKind: ViewKind, op: string): boolean {
  if (!Object.hasOwn(SHELL_UI_VIEW_ALLOWLIST, viewKind)) return false
  const allow = SHELL_UI_VIEW_ALLOWLIST[viewKind]
  if (allow === 'all') return true
  return allow.has(op)
}
