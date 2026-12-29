/**
 * `WindowHost` 公共选项类型、键盘/焦点输入接线与会话拼写检查同步辅助。
 */
import type { WebContentsView } from 'electron'
import type { EffectiveTheme, ViewKind, ViewportRect } from '@ginko/desktop-contracts'

export type ShellEntry = { type: 'file'; path: string } | { type: 'url'; url: string }

export type WindowGeometry = { x: number; y: number; width: number; height: number }

/** 仅自测收集的 `page` 槽位矩形序列（首帧即稳态验收用）。 */
export type PlanTraceEntry = { generation: number; pageVisible: boolean; rect: ViewportRect }

export type ViewInputSource = 'chrome' | 'overlay' | 'page' | 'plugin' | 'shield'

export type WindowHostOptions = {
  shellEntry: ShellEntry
  preloadPath: string
  title: string
  /** 开发态标题前缀（如 `[DEV] `），仅用于本机与安装版视觉区分。 */
  titlePrefix?: string
  windowId?: string
  initialBounds?: WindowGeometry
  initialTheme?: EffectiveTheme
  onClosed: (windowId: string) => void
  /** 返回 `true` 时 `preventDefault()`，窗口不销毁。 */
  onCloseRequested?: (windowId: string) => boolean
  onRendererGone: (windowId: string) => void
  onGeometryChanged?: (windowId: string) => void
  onWindowStateChanged?: (windowId: string) => void
  onPlaneReloaded?: (windowId: string, viewKind: ViewKind) => void
  onPlaneCrashed?: (windowId: string, plane: 'overlay') => void
  /** 渲染进程异常退出后的退避重载间隔表（ms，默认 `[500, 1500, 4000, 10000, 30000]`）。 */
  crashBackoffMs?: readonly number[]
  /** 崩溃重载后稳定运行满该时长重置连续崩溃计数（ms，默认 `60000`）。 */
  crashStableResetMs?: number
  onViewCreated?: (windowId: string, viewKind: ViewKind, webContents: Electron.WebContents, generation: number) => void
  onViewGeneration?: (windowId: string, viewKind: ViewKind, generation: number) => void
  onPluginViewCreated?: (windowId: string, packageId: string, webContents: Electron.WebContents) => void
  onPluginViewDisposed?: (windowId: string, packageId: string, webContentsId: number) => void
  preparePluginSession?: (packageId: string) => void
  onEscapeKey?: (windowId: string, source: ViewInputSource) => boolean
  onCopyShortcut?: (windowId: string, source: 'chrome' | 'page') => void
  onDevToolsShortcut?: (windowId: string) => void
  onDevToolsClosed?: (windowId: string) => void
  onViewFocus?: (windowId: string, source: ViewInputSource) => void
  onWindowFocus?: (windowId: string) => void
  /** 窗口真正显窗后回调（用于清理 fail-open 定时器）。 */
  onRevealed?: (windowId: string) => void
  shieldPreloadPath?: string
  pluginPreloadPath?: string
  /** 初始拼写检查开关偏好（缺省 false；运行期可由 `setSpellcheckEnabled` 动态同步）。 */
  spellcheck?: boolean
}

export type WireViewInputDeps = {
  windowId: string
  onCopyShortcut?: (windowId: string, source: 'chrome' | 'page') => void
  onDevToolsShortcut?: (windowId: string) => void
  onEscapeKey?: (windowId: string, source: ViewInputSource) => boolean
  onFocus: (wc: Electron.WebContents, source: ViewInputSource) => void
}

export function wireViewInput(view: WebContentsView, source: ViewInputSource, deps: WireViewInputDeps): () => void {
  const wc = view.webContents
  const onBeforeInput = (event: Electron.Event, input: Electron.Input): void => {
    if (source === 'overlay') return
    if (input.type !== 'keyDown') return
    if (
      (source === 'chrome' || source === 'page') &&
      (input.key === 'c' || input.key === 'C') &&
      !input.alt &&
      (process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta)
    ) {
      deps.onCopyShortcut?.(deps.windowId, source)
      return
    }
    if (
      (source === 'chrome' || source === 'page') &&
      input.key === 'F12' &&
      !input.alt &&
      !input.control &&
      !input.meta &&
      !input.shift
    ) {
      if (deps.onDevToolsShortcut !== undefined) {
        event.preventDefault()
        deps.onDevToolsShortcut(deps.windowId)
      }
      return
    }
    if (input.key !== 'Escape') return
    if (input.alt || input.control || input.meta) return
    if ('isComposing' in input && input.isComposing === true) return
    if (deps.onEscapeKey?.(deps.windowId, source) === true) event.preventDefault()
  }
  const onFocus = (): void => {
    deps.onFocus(wc, source)
  }
  wc.on('before-input-event', onBeforeInput)
  wc.on('focus', onFocus)
  return () => {
    try {
      if (!wc.isDestroyed()) {
        wc.removeListener('before-input-event', onBeforeInput)
        wc.removeListener('focus', onFocus)
      }
    } catch {
      // 视图已销毁时忽略
    }
  }
}

export function syncViewsSpellcheck(views: readonly (WebContentsView | null)[], enabled: boolean): void {
  const seen = new Set<unknown>()
  for (const view of views) {
    if (view === null) continue
    try {
      if (view.webContents.isDestroyed()) continue
      const ses = (
        view.webContents as Electron.WebContents & {
          session?: { setSpellCheckerEnabled?: (value: boolean) => void }
        }
      ).session
      if (ses !== undefined && !seen.has(ses)) {
        seen.add(ses)
        ses.setSpellCheckerEnabled?.(enabled)
      }
    } catch {
      // 视图已销毁时忽略
    }
  }
}
