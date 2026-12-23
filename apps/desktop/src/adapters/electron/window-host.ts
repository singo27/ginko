/**
 * 窗口宿主：`applyViewPlan` 纯 diff 执行器。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §4。
 */
import { BaseWindow, nativeTheme, WebContentsView } from 'electron'
import { newId } from '@ginko/browser-core'
import { maskAndEncodePngBase64OffThread } from '../image-codec'
import {
  ACTIVATION_GRACE_MS,
  MACOS_TRAFFIC_LIGHT_POSITION,
  THEME_CHROME_PALETTE,
  THEME_WINDOW_BACKGROUND,
  type EffectiveTheme,
  buildWindowChromeOptions,
  titleBarOverlayHeight,
  WINDOW_TOP_ROW_HEIGHT,
  type WindowControlsPayload,
  IPC_OUTBOUND_CHANNEL,
  IPC_PLUGIN_STATE_CHANNEL,
  PLUGIN_ID_ARG_PREFIX,
  VIEW_KIND_ARG_PREFIX,
  type FocusOwner,
  type Outbound,
  type PluginHostState,
  type ViewKind,
  type ViewPlan,
  type ViewportRect,
  type WindowLifecycle,
} from '@ginko/contracts'

/** 主卡片 `rounded-[12px]` 减去 `1px` 描边的同心圆角（`decisions/0056`）。 */
const VIEWPORT_CONCENTRIC_RADIUS_PX = 11

export type ShellEntry = { type: 'file'; path: string } | { type: 'url'; url: string }

export type WindowGeometry = { x: number; y: number; width: number; height: number }

/** 仅自测收集的 `page` 槽位矩形序列（首帧即稳态验收用）。 */
export type PlanTraceEntry = { generation: number; pageVisible: boolean; rect: ViewportRect }

export type ShieldStatePayload = { clientName?: string; action?: string; visible: boolean }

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
  onPlaneReloaded?: (windowId: string, viewKind: ViewKind) => void
  onPlaneCrashed?: (windowId: string, plane: 'overlay' | 'notice') => void
  onViewCreated?: (windowId: string, viewKind: ViewKind, webContents: Electron.WebContents, generation: number) => void
  onViewGeneration?: (windowId: string, viewKind: ViewKind, generation: number) => void
  onPluginViewCreated?: (windowId: string, packageId: string, webContents: Electron.WebContents) => void
  onPluginViewDisposed?: (windowId: string, packageId: string, webContentsId: number) => void
  preparePluginSession?: (packageId: string) => void
  onEscapeKey?: (windowId: string, source: 'chrome' | 'overlay' | 'page' | 'plugin' | 'shield') => boolean
  onCopyShortcut?: (windowId: string, source: 'chrome' | 'page') => void
  onDevToolsShortcut?: (windowId: string) => void
  onDevToolsClosed?: (windowId: string) => void
  onViewFocus?: (windowId: string, source: 'chrome' | 'overlay' | 'page' | 'plugin' | 'shield') => void
  onWindowFocus?: (windowId: string) => void
  /** 窗口真正显窗后回调（用于清理 fail-open 定时器）。 */
  onRevealed?: (windowId: string) => void
  shieldPreloadPath?: string
  pluginPreloadPath?: string
  /** 初始拼写检查开关偏好（缺省 false；运行期可由 `setSpellcheckEnabled` 动态同步）。 */
  spellcheck?: boolean
}

function isSilentTestWindowMode(): boolean {
  return process.env.GINKO_SELF_TEST === '1' || process.env.GINKO_BENCH === '1'
}

function emptyRect(): ViewportRect {
  return { x: 0, y: 0, width: 0, height: 0 }
}

function sameRect(a: ViewportRect | null | undefined, b: ViewportRect): boolean {
  return a !== null && a !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** 读取 Chromium 真实 WebPreferences.sandbox（类型定义未暴露 getLastWebPreferences）。 */
export function readSandboxFlag(contents: Electron.WebContents): boolean {
  const reader = contents as Electron.WebContents & {
    getLastWebPreferences?: () => { sandbox?: boolean }
  }
  return reader.getLastWebPreferences?.()?.sandbox === true
}

export class WindowHost {
  readonly windowId: string
  readonly window: BaseWindow
  private readonly shellView: WebContentsView
  private readonly overlayView: WebContentsView
  private noticeView: WebContentsView | null = null
  private readonly preloadPath: string
  private readonly shieldPreloadPath?: string
  private readonly pluginPreloadPath?: string
  private readonly shellEntry: ShellEntry
  private readonly titlePrefix: string
  private readonly initialBounds?: WindowGeometry
  private readonly onViewCreated?: WindowHostOptions['onViewCreated']
  private readonly onViewGeneration?: WindowHostOptions['onViewGeneration']
  private readonly onPluginViewCreated?: WindowHostOptions['onPluginViewCreated']
  private readonly onPluginViewDisposed?: WindowHostOptions['onPluginViewDisposed']
  private readonly preparePluginSession?: WindowHostOptions['preparePluginSession']
  private readonly onPlaneReloaded?: WindowHostOptions['onPlaneReloaded']
  private readonly onPlaneCrashed?: WindowHostOptions['onPlaneCrashed']
  private revealedOnce = false
  /** 未满足就绪条件时挂起显窗；就绪后由 `maybeReveal()` 统一放行。 */
  private pendingReveal = false
  private revealGate: (() => boolean) | null = null
  private readonly lifecycleTrace: WindowLifecycle[] = []
  private lastLifecycle: WindowLifecycle | null = null
  private readonly planTrace: PlanTraceEntry[] = []
  /** 窗口激活首击宽限（0042）：focus/blur 时间与「本激活周期是否已消费」。 */
  private wasFocused = false
  private lastFocusAt = 0
  private activationGraceConsumed = false
  private pageView: WebContentsView | null = null
  private readonly pluginViews = new Map<string, WebContentsView>()
  private readonly pluginWebContentsIds = new Map<string, number>()
  private activePluginId: string | null = null
  private activePluginView: WebContentsView | null = null
  private devtoolsView: WebContentsView | null = null
  private dockedDevToolsTarget: Electron.WebContents | null = null
  private shieldView: WebContentsView | null = null
  private pooledShieldView: WebContentsView | null = null
  private pooledShieldLoaded = false
  private latestShieldState: ShieldStatePayload | null = null
  private shieldTabId: string | null = null
  private lastPlan: ViewPlan | null = null
  private lastFocusedContents: Electron.WebContents | null = null
  private readonly appliedViewState = new WeakMap<WebContentsView, { rect: ViewportRect | null; visible: boolean }>()
  private zOrderDirty = true
  private closed = false
  private readonly generation: Record<ViewKind, number> = { chrome: 1, overlay: 1, notice: 0 }
  private readonly onEscapeKey?: WindowHostOptions['onEscapeKey']
  private readonly onCopyShortcut?: WindowHostOptions['onCopyShortcut']
  private readonly onDevToolsShortcut?: WindowHostOptions['onDevToolsShortcut']
  private readonly onDevToolsClosed?: WindowHostOptions['onDevToolsClosed']
  private readonly onViewFocus?: WindowHostOptions['onViewFocus']
  private readonly onRevealed?: WindowHostOptions['onRevealed']
  /** 已应用的界面缩放（WCO 高度与三视图 zoomFactor 的唯一来源）。 */
  private appliedUiScale = 1
  /** 当前拼写检查开关（新建视图 webPreferences 与动态 session 同步共用）。 */
  private spellcheckEnabled: boolean

  constructor(options: WindowHostOptions) {
    this.windowId = options.windowId ?? newId('win')
    this.spellcheckEnabled = options.spellcheck === true
    this.preloadPath = options.preloadPath
    this.shellEntry = options.shellEntry
    this.titlePrefix = options.titlePrefix ?? ''
    this.shieldPreloadPath = options.shieldPreloadPath
    this.pluginPreloadPath = options.pluginPreloadPath
    this.initialBounds = options.initialBounds
    this.onViewCreated = options.onViewCreated
    this.onViewGeneration = options.onViewGeneration
    this.onPluginViewCreated = options.onPluginViewCreated
    this.onPluginViewDisposed = options.onPluginViewDisposed
    this.preparePluginSession = options.preparePluginSession
    this.onPlaneReloaded = options.onPlaneReloaded
    this.onPlaneCrashed = options.onPlaneCrashed
    this.onEscapeKey = options.onEscapeKey
    this.onCopyShortcut = options.onCopyShortcut
    this.onDevToolsShortcut = options.onDevToolsShortcut
    this.onDevToolsClosed = options.onDevToolsClosed
    this.onViewFocus = options.onViewFocus
    this.onRevealed = options.onRevealed
    const initial = options.initialBounds
    const initialTheme: EffectiveTheme = options.initialTheme ?? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
    this.currentChromePalette = THEME_CHROME_PALETTE[initialTheme]
    const isMac = process.platform === 'darwin'
    this.window = new BaseWindow({
      x: initial?.x,
      y: initial?.y,
      width: initial?.width ?? 1280,
      height: initial?.height ?? 860,
      minWidth: 960,
      minHeight: 620,
      title: options.title,
      backgroundColor: isMac ? '#00000000' : THEME_WINDOW_BACKGROUND[initialTheme],
      ...(isMac ? { vibrancy: 'hud' as const, visualEffectState: 'followWindow' as const } : {}),
      ...buildWindowChromeOptions(process.platform, this.currentChromePalette),
      show: false,
    })

    this.shellView = this.createPrivilegedView('chrome')
    if (isMac) this.shellView.setBackgroundColor('#00000000')
    this.window.contentView.addChildView(this.shellView)
    this.overlayView = this.createPrivilegedView('overlay')
    this.overlayView.setBackgroundColor('#00000000')
    this.window.contentView.addChildView(this.overlayView)

    this.wireView(this.shellView, 'chrome', options)
    this.wireView(this.overlayView, 'overlay', options)
    this.wireInput(this.shellView, 'chrome')
    this.wireInput(this.overlayView, 'overlay')
    this.loadView(this.shellView, 'chrome')
    this.loadView(this.overlayView, 'overlay')
    this.emitCreated('chrome', this.shellView)
    this.emitCreated('overlay', this.overlayView)

    this.window.on('resize', () => {
      options.onGeometryChanged?.(this.windowId)
    })
    this.window.on('move', () => {
      options.onGeometryChanged?.(this.windowId)
    })
    this.window.on('focus', () => {
      this.noteFocusState(true)
      this.applyFocus(this.lastPlan?.focusOwner)
      options.onWindowFocus?.(this.windowId)
    })
    this.window.on('blur', () => {
      this.noteFocusState(false)
      this.lastFocusedContents = null
    })
    if (process.platform === 'darwin') {
      this.window.on('leave-full-screen', () => {
        if (this.closed || this.window.isDestroyed()) return
        this.window.setWindowButtonPosition({
          x: MACOS_TRAFFIC_LIGHT_POSITION.x,
          y: MACOS_TRAFFIC_LIGHT_POSITION.y,
        })
      })
    }
    this.window.on('close', (event) => {
      if (this.closed) return
      if (options.onCloseRequested?.(this.windowId) === true) event.preventDefault()
    })
    this.window.on('closed', () => {
      this.closed = true
      this.unwirePageInput()
      void this.detachDevToolsView()
      this.destroyPooledShield()
      this.destroyAllPluginViews()
      options.onClosed(this.windowId)
    })
  }

  private privilegedPrefs(viewKind: ViewKind | 'shield'): Electron.WebPreferences {
    const kind = viewKind === 'shield' ? undefined : viewKind
    return {
      preload: viewKind === 'shield' ? (this.shieldPreloadPath ?? this.preloadPath) : this.preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: viewKind === 'shield' ? false : this.spellcheckEnabled,
      ...(kind !== undefined ? { additionalArguments: [`${VIEW_KIND_ARG_PREFIX}${kind}`] } : {}),
    }
  }

  private createPrivilegedView(viewKind: ViewKind): WebContentsView {
    const view = new WebContentsView({ webPreferences: this.privilegedPrefs(viewKind) })
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    return view
  }

  private loadView(view: WebContentsView, viewKind: ViewKind): void {
    if (this.shellEntry.type === 'file') {
      void view.webContents.loadFile(this.shellEntry.path)
      return
    }
    void view.webContents.loadURL(this.shellEntry.url)
    void viewKind
  }

  private applyViewZoom(view: WebContentsView | null): void {
    if (view === null || view.webContents.isDestroyed()) return
    try {
      view.webContents.setZoomFactor(this.appliedUiScale)
    } catch {
      // 视图正在销毁时忽略
    }
  }

  private dispatchShellResize(): void {
    if (this.shellView.webContents.isDestroyed()) return
    try {
      void this.shellView.webContents
        .executeJavaScript('window.dispatchEvent(new Event("resize"))', true)
        .catch(() => {})
    } catch {
      // 视图尚未加载完成：首次 reportViewport 会自然到达
    }
  }

  private wireView(view: WebContentsView, viewKind: ViewKind, options: WindowHostOptions): void {
    view.webContents.on('did-finish-load', () => {
      if (this.closed) return
      this.applyViewZoom(view)
      if (viewKind === 'chrome' && this.appliedUiScale !== 1) this.dispatchShellResize()
      this.onPlaneReloaded?.(this.windowId, viewKind)
    })
    view.webContents.on('render-process-gone', () => {
      if (this.closed) return
      this.generation[viewKind] += 1
      this.onViewGeneration?.(this.windowId, viewKind, this.generation[viewKind])
      if (viewKind === 'chrome') options.onRendererGone(this.windowId)
      if (viewKind === 'overlay' || viewKind === 'notice') this.onPlaneCrashed?.(this.windowId, viewKind)
      this.appliedViewState.delete(view)
      if (viewKind === 'overlay' || viewKind === 'notice') {
        try {
          view.webContents.setBackgroundThrottling?.(false)
        } catch {
          // 忽略已销毁状态
        }
      }
      this.applyViewZoom(view)
      if (this.generation[viewKind] <= 3) view.webContents.reload()
    })
  }

  private emitCreated(viewKind: ViewKind, view: WebContentsView): void {
    this.onViewCreated?.(this.windowId, viewKind, view.webContents, this.generation[viewKind])
  }

  private isSandboxed(view: WebContentsView | null): boolean | null {
    if (view === null) return null
    try {
      return readSandboxFlag(view.webContents)
    } catch {
      return false
    }
  }

  private wireInput(view: WebContentsView, source: 'chrome' | 'overlay' | 'page' | 'plugin' | 'shield'): () => void {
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
        this.onCopyShortcut?.(this.windowId, source)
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
        if (this.onDevToolsShortcut !== undefined) {
          event.preventDefault()
          this.onDevToolsShortcut(this.windowId)
        }
        return
      }
      if (input.key !== 'Escape') return
      if (input.alt || input.control || input.meta) return
      if ('isComposing' in input && input.isComposing === true) return
      if (this.onEscapeKey?.(this.windowId, source) === true) event.preventDefault()
    }
    const onFocus = (): void => {
      // BR-SH4：同步记录真实 Chromium 焦点，避免后续 applyFocus('shield') 误判 lastFocusedContents 短路。
      this.lastFocusedContents = wc
      this.onViewFocus?.(this.windowId, source)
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

  ensureNoticeView(): WebContentsView | null {
    if (this.closed) return null
    if (this.noticeView !== null) return this.noticeView
    this.generation.notice = 1
    const view = this.createPrivilegedView('notice')
    view.setBackgroundColor('#00000000')
    this.noticeView = view
    this.zOrderDirty = true
    this.window.contentView.addChildView(view)
    this.wireView(view, 'notice', {
      shellEntry: this.shellEntry,
      preloadPath: this.preloadPath,
      title: '',
      onClosed: () => {},
      onRendererGone: () => {},
    })
    this.loadView(view, 'notice')
    this.applyViewZoom(view)
    this.emitCreated('notice', view)
    return view
  }

  get shellWebContents(): Electron.WebContents {
    return this.shellView.webContents
  }

  get overlayWebContents(): Electron.WebContents {
    return this.overlayView.webContents
  }

  get noticeWebContents(): Electron.WebContents | null {
    return this.noticeView?.webContents ?? null
  }

  get isClosed(): boolean {
    return this.closed
  }

  generationOf(viewKind: ViewKind): number {
    return this.generation[viewKind]
  }

  sandboxFlagsForTest(): { chrome: boolean; overlay: boolean; notice: boolean | null; shield: boolean | null } {
    return {
      chrome: this.isSandboxed(this.shellView) === true,
      overlay: this.isSandboxed(this.overlayView) === true,
      notice: this.noticeView === null ? null : this.isSandboxed(this.noticeView) === true,
      shield: this.shieldView === null ? null : this.isSandboxed(this.shieldView) === true,
    }
  }

  get pageWebContents(): Electron.WebContents | null {
    return this.pageView?.webContents ?? null
  }

  getGeometry(): WindowGeometry {
    return this.window.getBounds()
  }

  /** 普通（未最大化 / 未全屏）几何：持久化恢复用它，避免最大化 bounds 污染普通窗口尺寸。 */
  getNormalGeometry(): WindowGeometry {
    return this.window.getNormalBounds()
  }

  /** 显窗门控：未就绪只挂起；就绪后由 `maybeReveal()` 或下一次 `reveal()` 放行。 */
  reveal(): void {
    if (this.closed || this.revealedOnce) return
    if (this.revealGate !== null && !this.revealGate()) {
      this.pendingReveal = true
      return
    }
    this.revealNow()
  }

  /** fail-open 专用：跳过就绪门控（`reason` 由调用方记录告警）。 */
  revealForced(_reason: string): void {
    if (this.closed || this.revealedOnce) return
    this.revealNow()
  }

  maybeReveal(): void {
    if (!this.pendingReveal || this.revealedOnce || this.closed) return
    if (this.revealGate !== null && !this.revealGate()) return
    this.revealNow()
  }

  setRevealGate(gate: () => boolean): void {
    this.revealGate = gate
  }

  private noteFocusState(focused: boolean): void {
    if (focused) {
      this.wasFocused = true
      this.lastFocusAt = Date.now()
      return
    }
    this.wasFocused = false
    this.activationGraceConsumed = false
  }

  /**
   * 窗口激活首击判定（`decisions/0042`）：失焦后 400ms 内的第一次 `pointerdown`
   * 只提示、不收回；每个激活周期只消费一次，`blur` 重置。
   */
  consumeActivationGrace(at: number): boolean {
    const activationClick = !this.wasFocused || at - this.lastFocusAt < ACTIVATION_GRACE_MS
    if (!activationClick || this.activationGraceConsumed) return false
    this.activationGraceConsumed = true
    return true
  }

  /** 自测：确定性地模拟窗口聚焦态（真实 focus/blur 在 headless 下不稳定）。 */
  noteFocusStateForTest(focused: boolean): void {
    this.noteFocusState(focused)
  }

  private revealNow(): void {
    if (this.closed || this.revealedOnce) return
    this.revealedOnce = true
    this.pendingReveal = false
    if (isSilentTestWindowMode()) this.window.showInactive()
    else this.window.show()
    if (this.initialBounds !== undefined) this.window.setBounds(this.initialBounds)
    this.onRevealed?.(this.windowId)
    this.applyCurrentPlan()
  }

  /** 记录生命周期迁移（仅迁移时追加，供自测断言 creating → ready → visible）。 */
  noteLifecycle(next: WindowLifecycle): void {
    if (this.lastLifecycle === next) return
    this.lastLifecycle = next
    this.lifecycleTrace.push(next)
    if (this.lifecycleTrace.length > 16) this.lifecycleTrace.shift()
  }

  lifecycleTraceForTest(): readonly WindowLifecycle[] {
    return this.lifecycleTrace
  }

  planTraceForTest(): readonly PlanTraceEntry[] {
    return this.planTrace
  }

  applyTheme(theme: EffectiveTheme): void {
    if (this.closed) return
    this.currentChromePalette = THEME_CHROME_PALETTE[theme]
    // macOS 原生毛玻璃（vibrancy: 'hud'）随 nativeTheme.themeSource 自动切换深浅，
    // 若覆盖为不透明 backgroundColor 会遮断系统磨砂材质。
    if (process.platform !== 'darwin') {
      this.window.setBackgroundColor(THEME_WINDOW_BACKGROUND[theme])
    }
    this.syncTitleBarOverlay()
  }

  /**
   * 对三个特权视图应用界面缩放（`decisions/0039`）。
   * 只作用于 chrome / overlay / notice；`page` 的网页缩放仍由 `nav_zoom` 独立控制。
   */
  applyUiScale(scale: number): void {
    if (this.closed) return
    const normalized = Number.isFinite(scale) && scale > 0 ? scale : 1
    this.appliedUiScale = normalized
    for (const view of [this.shellView, this.overlayView, this.noticeView]) {
      this.applyViewZoom(view)
    }
    for (const view of this.pluginViews.values()) {
      this.applyViewZoom(view)
      this.applyViewportRadius(view)
    }
    this.syncTitleBarOverlay()
    this.applyViewportRadius(this.pageView)
    this.applyViewportRadius(this.activePluginView)
    this.applyViewportRadius(this.devtoolsView)
    this.applyViewportRadius(this.shieldView)
    // `setZoomFactor` 在部分平台上不触发布局 observer：显式触发一次 resize，让壳层重新上报 CSS 度量。
    this.dispatchShellResize()
  }

  /** 动态同步窗口已挂载视图与后续新建视图的拼写检查开关。 */
  setSpellcheckEnabled(enabled: boolean): void {
    this.spellcheckEnabled = enabled
    if (this.closed) return
    const views = [this.shellView, this.overlayView, this.noticeView, this.pageView, ...this.pluginViews.values()]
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

  private currentChromePalette: Omit<WindowControlsPayload, 'height'>

  private syncTitleBarOverlay(): void {
    if (this.closed || process.platform === 'darwin') return
    this.window.setTitleBarOverlay({
      height: Math.max(
        0,
        Math.min(120, titleBarOverlayHeight(Math.round(WINDOW_TOP_ROW_HEIGHT * this.appliedUiScale))),
      ),
      color: this.currentChromePalette.color,
      symbolColor: this.currentChromePalette.symbolColor,
    })
  }

  updateWindowControls(payload: Omit<WindowControlsPayload, 'height'>): void {
    if (this.closed) return
    this.currentChromePalette = { color: payload.color, symbolColor: payload.symbolColor }
    this.syncTitleBarOverlay()
  }

  applyViewPlan(plan: ViewPlan): void {
    if (this.closed || this.window.isDestroyed()) return
    this.lastPlan = plan
    const chrome = plan.layers.find((layer) => layer.slot === 'chrome')
    const page = plan.layers.find((layer) => layer.slot === 'page')
    const plugin = plan.layers.find((layer) => layer.slot === 'plugin')
    const devtools = plan.layers.find((layer) => layer.slot === 'devtools')
    const shield = plan.layers.find((layer) => layer.slot === 'shield')
    const overlay = plan.layers.find((layer) => layer.slot === 'overlay')
    const notice = plan.layers.find((layer) => layer.slot === 'notice')
    if (isSilentTestWindowMode()) {
      this.planTrace.push({
        generation: plan.generation,
        pageVisible: page?.visible === true,
        rect: page?.rect ?? emptyRect(),
      })
      if (this.planTrace.length > 128) this.planTrace.shift()
    }
    try {
      if (chrome !== undefined) this.applyBoundsLayer(this.shellView, chrome.rect)
      this.applyVisibilityLayer(this.pageView, page)
      this.applyVisibilityLayer(this.activePluginView, plugin, true)
      this.applyVisibilityLayer(this.devtoolsView, devtools, true)
      this.applyVisibilityLayer(this.shieldView, shield, true)
      if (overlay !== undefined) {
        this.applyBoundsLayer(this.overlayView, overlay.visible ? overlay.rect : emptyRect(), true)
      }
      if (notice?.visible === true) this.ensureNoticeView()
      if (this.noticeView !== null) {
        this.applyBoundsLayer(
          this.noticeView,
          notice?.visible === true ? (notice.rect ?? emptyRect()) : emptyRect(),
          true,
        )
      }
      if (this.zOrderDirty) {
        this.ensureZOrder()
        this.zOrderDirty = false
      }
      this.applyFocus(plan.focusOwner)
    } catch {
      // 视图已销毁时忽略几何同步
    }
  }

  private applyBoundsLayer(view: WebContentsView | null, rect: ViewportRect, dormantWhenEmpty = false): void {
    if (view === null) return
    try {
      if (view.webContents.isDestroyed()) return
      const prev = this.appliedViewState.get(view)
      const nextVisible = rect.width > 0 && rect.height > 0
      if (prev !== undefined && sameRect(prev.rect, rect) && prev.visible === nextVisible) return
      view.setBounds(rect)
      if (dormantWhenEmpty && prev?.visible !== nextVisible) {
        if (nextVisible) {
          view.webContents.setBackgroundThrottling?.(false)
          if (typeof view.setVisible === 'function') view.setVisible(true)
        } else {
          if (typeof view.setVisible === 'function') view.setVisible(false)
          view.webContents.setBackgroundThrottling?.(true)
        }
      }
      this.appliedViewState.set(view, { rect: { ...rect }, visible: nextVisible })
    } catch {
      // 已销毁
    }
  }

  /**
   * 网页 / 拦截层专用 diff 执行器：隐藏时用 `setVisible(false)` 保留上次有效矩形，
   * 避免把网页 resize 到 `0×0` 触发额外重排与图表/布局破坏；显示时先落定新矩形再 `setVisible(true)`。
   */
  private applyVisibilityLayer(
    view: WebContentsView | null,
    layer: { rect: ViewportRect; visible: boolean } | undefined,
    throttleWhenHidden = false,
  ): void {
    if (view === null || layer === undefined) return
    try {
      if (view.webContents.isDestroyed()) return
      const prev = this.appliedViewState.get(view)
      if (!layer.visible) {
        if (prev?.visible === false) return
        if (typeof view.setVisible === 'function') {
          view.setVisible(false)
          this.appliedViewState.set(view, { rect: prev?.rect ?? null, visible: false })
        } else {
          const empty = emptyRect()
          view.setBounds(empty)
          this.appliedViewState.set(view, { rect: empty, visible: false })
        }
        if (throttleWhenHidden) view.webContents.setBackgroundThrottling?.(true)
        return
      }
      if (!sameRect(prev?.rect, layer.rect)) {
        view.setBounds(layer.rect)
      }
      if (prev?.visible !== true) {
        if (throttleWhenHidden) view.webContents.setBackgroundThrottling?.(false)
        if (typeof view.setVisible === 'function') view.setVisible(true)
      }
      this.appliedViewState.set(view, { rect: { ...layer.rect }, visible: true })
    } catch {
      // 已销毁
    }
  }

  /**
   * 捕获当前可见网页视口位图（JPEG Data URL），用于侧栏展开/收起过渡桥接。
   * 超时、静默自测、无可见页面或捕获为空时返回 `null`，由壳层自动回退实时缩放。
   */
  async capturePageSnapshot(timeoutMs = 80): Promise<string | null> {
    if (this.closed || isSilentTestWindowMode()) return null
    const pluginVisible = this.lastPlan?.layers.find((layer) => layer.slot === 'plugin')?.visible === true
    const view =
      this.lastPlan?.pageVisibility.visible === true ? this.pageView : pluginVisible ? this.activePluginView : null
    if (view === null || view.webContents.isDestroyed()) return null
    const contents = view.webContents
    const budget = Math.max(16, Math.min(250, Math.round(timeoutMs)))
    const deadline = Date.now() + budget
    let timer: NodeJS.Timeout | undefined
    let encodeTimer: NodeJS.Timeout | undefined
    try {
      const image = await Promise.race([
        contents.capturePage(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), budget)
          timer.unref?.()
        }),
      ])
      if (image === null || image.isEmpty()) return null
      const size = image.getSize()
      const scale = image.getScaleFactors()[0] ?? 1
      const pixelWidth = Math.round(size.width * scale)
      const pixelHeight = Math.round(size.height * scale)
      const bitmap = image.toBitmap({ scaleFactor: scale })
      if (pixelWidth > 0 && pixelHeight > 0 && bitmap.length === pixelWidth * pixelHeight * 4) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) return null
        const base64 = await Promise.race([
          maskAndEncodePngBase64OffThread({ bitmap, width: pixelWidth, height: pixelHeight }),
          new Promise<null>((resolve) => {
            encodeTimer = setTimeout(() => resolve(null), remaining)
            encodeTimer.unref?.()
          }),
        ])
        return base64 !== null && base64.length > 0 ? `data:image/png;base64,${base64}` : null
      }
      const jpeg = image.toJPEG(92)
      if (jpeg.length === 0) return null
      return `data:image/jpeg;base64,${jpeg.toString('base64')}`
    } catch {
      return null
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (encodeTimer !== undefined) clearTimeout(encodeTimer)
    }
  }

  private applyCurrentPlan(): void {
    if (this.lastPlan === null) {
      const { width, height } = this.window.getContentBounds()
      this.applyBoundsLayer(this.shellView, { x: 0, y: 0, width, height })
      return
    }
    this.applyViewPlan(this.lastPlan)
  }

  private ensureZOrder(): void {
    if (this.closed) return
    if (this.devtoolsView !== null) this.window.contentView.addChildView(this.devtoolsView)
    if (this.shieldView !== null) this.window.contentView.addChildView(this.shieldView)
    this.window.contentView.addChildView(this.overlayView)
    if (this.noticeView !== null) this.window.contentView.addChildView(this.noticeView)
  }

  /** 当前窗内停靠 DevTools 的 WebContents（未挂载时为 null）。 */
  get devtoolsWebContents(): Electron.WebContents | null {
    return this.devtoolsView !== null && !this.devtoolsView.webContents.isDestroyed()
      ? this.devtoolsView.webContents
      : null
  }

  private pendingDevToolsTeardown: Promise<void> | null = null
  private devToolsAttachGen = 0

  /**
   * 为目标网页创建全新的未导航 `WebContentsView` 并绑定为窗内停靠 DevTools。
   * Electron 契约要求 `setDevToolsWebContents` 必须接收从未导航过的 `WebContents`，
   * 因此每次重新绑定前都会先销毁旧的 `devtoolsView`，并等待旧视图彻底销毁后再绑定（BR-WM7）。
   */
  attachDevToolsView(target: Electron.WebContents): WebContentsView | null {
    if (this.closed || target.isDestroyed()) return null
    const priorTeardown = this.devtoolsView !== null ? this.detachDevToolsView() : this.pendingDevToolsTeardown
    const attachGen = ++this.devToolsAttachGen
    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    })
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    view.webContents.on('focus', () => {
      this.lastFocusedContents = view.webContents
    })
    view.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      const isF12 = input.key === 'F12' && !input.alt && !input.control && !input.meta && !input.shift
      const isCtrlShiftI =
        process.platform !== 'darwin' &&
        (input.key === 'i' || input.key === 'I') &&
        input.control &&
        input.shift &&
        !input.alt &&
        !input.meta
      if ((isF12 || isCtrlShiftI) && this.onDevToolsShortcut !== undefined) {
        event.preventDefault()
        this.onDevToolsShortcut(this.windowId)
      }
    })
    view.webContents.once('destroyed', () => {
      if (this.devtoolsView !== view) return
      this.devtoolsView = null
      this.dockedDevToolsTarget = null
      this.appliedViewState.delete(view)
      if (!this.closed) this.onDevToolsClosed?.(this.windowId)
    })
    this.devtoolsView = view
    this.dockedDevToolsTarget = target
    this.appliedViewState.delete(view)
    this.applyViewportRadius(view)
    this.window.contentView.addChildView(view)
    this.zOrderDirty = true
    this.ensureZOrder()
    this.zOrderDirty = false
    const bindTarget = (): void => {
      if (this.closed || this.devToolsAttachGen !== attachGen || this.devtoolsView !== view) return
      if (target.isDestroyed() || view.webContents.isDestroyed()) return
      target.setDevToolsWebContents(view.webContents)
    }
    if (priorTeardown !== null) {
      void priorTeardown.then(bindTarget)
    } else {
      bindTarget()
    }
    return view
  }

  /**
   * 解除并销毁窗内停靠 DevTools 视图：同时关闭原绑定目标的 DevTools 并等待外部 `devtoolsView`
   * 完成销毁（`destroyed`），确保 Electron 彻底解绑 `devToolsWebContents` 后再弹独立窗或换目标。
   */
  detachDevToolsView(): Promise<void> {
    this.devToolsAttachGen += 1
    const view = this.devtoolsView
    const target = this.dockedDevToolsTarget
    this.devtoolsView = null
    this.dockedDevToolsTarget = null
    if (target !== null) {
      try {
        if (!target.isDestroyed()) target.closeDevTools()
      } catch {
        // 目标页可能已销毁
      }
    }
    if (view === null) return this.pendingDevToolsTeardown ?? Promise.resolve()
    try {
      if (this.lastFocusedContents === view.webContents) this.lastFocusedContents = null
      this.appliedViewState.delete(view)
      if (!this.window.isDestroyed()) {
        this.window.contentView.removeChildView(view)
      }
      if (view.webContents.isDestroyed()) return this.pendingDevToolsTeardown ?? Promise.resolve()
      const prev = this.pendingDevToolsTeardown
      const currentTeardown = new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(done, 500)
        timer.unref?.()
        // 必须退到下一个宏任务再 resolve：Chromium 在同步 `WebContentsDestroyed()` 栈内发射
        // `destroyed`，同微任务立刻调用 `openDevTools()` 会触发 Electron 45 C++ SIGTRAP。
        view.webContents.once('destroyed', () => {
          const defer = setTimeout(done, 0)
          defer.unref?.()
        })
        try {
          view.webContents.close()
        } catch {
          done()
        }
      })
      const combined = prev !== null ? Promise.all([prev, currentTeardown]).then(() => undefined) : currentTeardown
      this.pendingDevToolsTeardown = combined
      void combined.finally(() => {
        if (this.pendingDevToolsTeardown === combined) this.pendingDevToolsTeardown = null
      })
      return combined
    } catch {
      return this.pendingDevToolsTeardown ?? Promise.resolve()
    }
  }

  private applyViewportRadius(view: WebContentsView | null): void {
    if (view === null || typeof view.setBorderRadius !== 'function') return
    try {
      if (view.webContents.isDestroyed()) return
      view.setBorderRadius(Math.max(0, Math.round(VIEWPORT_CONCENTRIC_RADIUS_PX * this.appliedUiScale)))
    } catch {
      // 视图已销毁时忽略
    }
  }

  private pageInputDispose: (() => void) | null = null

  private unwirePageInput(): void {
    const dispose = this.pageInputDispose
    this.pageInputDispose = null
    dispose?.()
  }

  private createPluginView(packageId: string): WebContentsView {
    this.preparePluginSession?.(packageId)
    const view = new WebContentsView({
      webPreferences: {
        preload: this.pluginPreloadPath ?? this.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: this.spellcheckEnabled,
        partition: `ginko-pkg:${packageId}`,
        additionalArguments: [`${PLUGIN_ID_ARG_PREFIX}${packageId}`],
      },
    })
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const allowedPrefix = `ginko-pkg://${packageId}/`
    view.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith(allowedPrefix)) event.preventDefault()
    })
    view.webContents.on('did-finish-load', () => {
      if (!this.closed) this.applyViewZoom(view)
    })
    this.wireInput(view, 'plugin')
    const wcId = view.webContents.id
    this.pluginViews.set(packageId, view)
    this.pluginWebContentsIds.set(packageId, wcId)
    view.webContents.once('destroyed', () => {
      if (this.pluginViews.get(packageId) === view) {
        this.pluginViews.delete(packageId)
        this.pluginWebContentsIds.delete(packageId)
      }
      if (this.activePluginView === view) {
        this.activePluginView = null
        this.activePluginId = null
      }
      this.onPluginViewDisposed?.(this.windowId, packageId, wcId)
    })
    this.applyViewZoom(view)
    this.applyViewportRadius(view)
    this.onPluginViewCreated?.(this.windowId, packageId, view.webContents)
    void view.webContents.loadURL(`ginko-pkg://${packageId}/index.html`)
    return view
  }

  /** 切换 Layer 1 激活插件视图（缓存保活已启动包视图，保持 `overlayView`/`noticeView` Z 序置顶）。 */
  setActivePlugin(packageId: string | null): void {
    if (this.closed) return
    if (packageId === this.activePluginId) return
    if (this.activePluginView !== null) {
      const prev = this.activePluginView
      try {
        if (this.lastFocusedContents === prev.webContents) this.lastFocusedContents = null
        this.appliedViewState.delete(prev)
        if (typeof prev.setVisible === 'function') prev.setVisible(false)
        prev.webContents.setBackgroundThrottling?.(true)
        if (!this.window.isDestroyed()) this.window.contentView.removeChildView(prev)
      } catch {
        // 已销毁时忽略
      }
      this.activePluginView = null
    }
    this.activePluginId = packageId
    if (packageId === null) {
      this.zOrderDirty = true
      return
    }
    let view = this.pluginViews.get(packageId)
    if (view === undefined || view.webContents.isDestroyed()) {
      view = this.createPluginView(packageId)
    }
    this.activePluginView = view
    this.appliedViewState.delete(view)
    this.applyViewZoom(view)
    this.applyViewportRadius(view)
    this.window.contentView.addChildView(view)
    this.zOrderDirty = true
    this.ensureZOrder()
    this.zOrderDirty = false
  }

  cachedPluginPackageIds(): string[] {
    return [...this.pluginViews.keys()]
  }

  sendPluginState(packageId: string, state: PluginHostState): void {
    if (this.closed) return
    const view = this.pluginViews.get(packageId)
    if (view === undefined || view.webContents.isDestroyed()) return
    try {
      view.webContents.send(IPC_PLUGIN_STATE_CHANNEL, state)
    } catch {
      // 视图已销毁时忽略
    }
  }

  pruneStoppedPlugins(startedIds: ReadonlySet<string>): void {
    for (const [packageId, view] of [...this.pluginViews.entries()]) {
      if (startedIds.has(packageId)) continue
      this.destroySinglePluginView(packageId, view)
    }
  }

  private destroySinglePluginView(packageId: string, view: WebContentsView): void {
    const wcId = this.pluginWebContentsIds.get(packageId)
    this.pluginViews.delete(packageId)
    this.pluginWebContentsIds.delete(packageId)
    if (this.activePluginView === view) {
      this.activePluginView = null
      this.activePluginId = null
    }
    try {
      if (this.lastFocusedContents === view.webContents) this.lastFocusedContents = null
      this.appliedViewState.delete(view)
      if (!this.window.isDestroyed()) this.window.contentView.removeChildView(view)
    } catch {
      // 忽略已移除状态
    }
    if (wcId !== undefined) this.onPluginViewDisposed?.(this.windowId, packageId, wcId)
    try {
      if (!view.webContents.isDestroyed()) view.webContents.close()
    } catch {
      // 忽略已销毁状态
    }
  }

  private destroyAllPluginViews(): void {
    for (const [packageId, view] of [...this.pluginViews.entries()]) {
      this.destroySinglePluginView(packageId, view)
    }
  }

  attachPage(view: WebContentsView): void {
    if (this.closed) return
    if (this.pageView && this.pageView !== view) {
      this.unwirePageInput()
      this.window.contentView.removeChildView(this.pageView)
    }
    if (this.pageView !== view || this.pageInputDispose === null) {
      this.unwirePageInput()
      this.pageInputDispose = this.wireInput(view, 'page')
    }
    this.pageView = view
    this.appliedViewState.delete(view)
    this.zOrderDirty = true
    this.applyViewportRadius(view)
    this.window.contentView.addChildView(view)
    if (this.shieldView !== null) this.window.contentView.addChildView(this.shieldView)
    this.ensureZOrder()
    this.zOrderDirty = false
    this.applyCurrentPlan()
  }

  detachPage(): void {
    this.detachShield()
    this.unwirePageInput()
    if (this.closed || !this.pageView) return
    if (this.lastFocusedContents === this.pageView.webContents) this.lastFocusedContents = null
    this.appliedViewState.delete(this.pageView)
    this.window.contentView.removeChildView(this.pageView)
    this.pageView = null
    this.zOrderDirty = true
  }

  private ensurePooledShieldView(): WebContentsView {
    if (this.pooledShieldView !== null && !this.pooledShieldView.webContents.isDestroyed()) {
      return this.pooledShieldView
    }
    this.pooledShieldLoaded = false
    const view = new WebContentsView({ webPreferences: this.privilegedPrefs('shield') })
    view.setBackgroundColor('#00000000')
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    this.wireInput(view, 'shield')
    view.webContents.once('did-finish-load', () => {
      if (this.closed || this.pooledShieldView !== view || view.webContents.isDestroyed()) return
      this.pooledShieldLoaded = true
      if (this.latestShieldState !== null) {
        try {
          view.webContents.send('ginko:shield-state', this.latestShieldState)
        } catch {
          // 已销毁时忽略
        }
      }
    })
    void view.webContents.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(
        '<!doctype html><html><head><meta charset="utf-8"><title>ginko-shield</title></head><body style="margin:0;height:100vh;background:transparent"></body></html>',
      )}`,
    )
    this.pooledShieldView = view
    return view
  }

  private destroyPooledShield(): void {
    const pooled = this.pooledShieldView
    this.pooledShieldView = null
    this.pooledShieldLoaded = false
    this.latestShieldState = null
    this.shieldView = null
    this.shieldTabId = null
    if (pooled === null) return
    try {
      if (!pooled.webContents.isDestroyed()) pooled.webContents.close()
    } catch {
      // 已销毁时忽略
    }
  }

  updateShieldState(payload: ShieldStatePayload): void {
    this.latestShieldState = { ...payload }
    if (this.closed || !this.pooledShieldLoaded) return
    const target = this.shieldView ?? this.pooledShieldView
    if (target === null) return
    try {
      if (!target.webContents.isDestroyed()) {
        target.webContents.send('ginko:shield-state', this.latestShieldState)
      }
    } catch {
      // 已销毁时忽略
    }
  }

  attachShield(tabId: string): void {
    if (this.closed) return
    const preloadPath = this.shieldPreloadPath
    if (preloadPath === undefined) throw new Error('shieldPreloadPath 未配置，无法挂载透明拦截层')
    if (this.shieldView !== null) this.detachShield()
    const view = this.ensurePooledShieldView()
    this.shieldView = view
    this.shieldTabId = tabId
    this.appliedViewState.delete(view)
    this.updateShieldState({ visible: true })
    this.zOrderDirty = true
    this.applyViewportRadius(view)
    this.window.contentView.addChildView(view)
    this.ensureZOrder()
    this.zOrderDirty = false
    // BR-SH4：新挂载拦截层时按当前 page 槽位同步显示 shield，禁止回放 shield.visible===false 的陈旧 lastPlan。
    if (this.lastPlan !== null) {
      const pageLayer = this.lastPlan.layers.find((layer) => layer.slot === 'page')
      const pageVisible = pageLayer?.visible === true
      const nextPlan: ViewPlan = {
        ...this.lastPlan,
        layers: this.lastPlan.layers.map((layer) =>
          layer.slot === 'shield'
            ? { ...layer, rect: pageVisible ? pageLayer.rect : emptyRect(), visible: pageVisible }
            : layer,
        ),
        focusOwner:
          pageVisible && (this.lastPlan.focusOwner === undefined || this.lastPlan.focusOwner === 'page')
            ? 'shield'
            : this.lastPlan.focusOwner,
      }
      this.applyViewPlan(nextPlan)
    } else {
      this.applyCurrentPlan()
    }
  }

  detachShield(): void {
    if (this.closed || this.shieldView === null) return
    const activeShield = this.shieldView
    try {
      if (this.lastFocusedContents === activeShield.webContents) this.lastFocusedContents = null
      this.appliedViewState.delete(activeShield)
      this.updateShieldState({ visible: false })
      if (typeof activeShield.setVisible === 'function') activeShield.setVisible(false)
      activeShield.webContents.setBackgroundThrottling?.(true)
      this.window.contentView.removeChildView(activeShield)
    } catch {
      // 已销毁时忽略
    }
    this.shieldView = null
    this.shieldTabId = null
    this.zOrderDirty = true
    if (this.lastPlan !== null) {
      const pageLayer = this.lastPlan.layers.find((layer) => layer.slot === 'page')
      const pageVisible = pageLayer?.visible === true
      const nextPlan: ViewPlan = {
        ...this.lastPlan,
        layers: this.lastPlan.layers.map((layer) =>
          layer.slot === 'shield' ? { ...layer, rect: emptyRect(), visible: false } : layer,
        ),
        focusOwner:
          this.lastPlan.focusOwner === 'shield' ? (pageVisible ? 'page' : 'chrome') : this.lastPlan.focusOwner,
      }
      this.applyViewPlan(nextPlan)
    } else {
      this.applyCurrentPlan()
    }
  }

  get shieldTab(): string | null {
    return this.shieldTabId
  }

  get shieldWebContents(): Electron.WebContents | null {
    return this.shieldView?.webContents ?? null
  }

  getSurfacePlaneBounds(): ViewportRect {
    return this.overlayView.getBounds()
  }

  getNoticePlaneBounds(): ViewportRect {
    return this.noticeView?.getBounds() ?? emptyRect()
  }

  webContentsFor(viewKind: ViewKind): Electron.WebContents | null {
    if (viewKind === 'chrome') return this.shellView.webContents
    if (viewKind === 'overlay') return this.overlayView.webContents
    return this.noticeView?.webContents ?? null
  }

  sendOutbound(viewKind: ViewKind, outbound: Outbound, generation: number): void {
    if (this.closed) return
    if (this.generation[viewKind] !== generation) return
    const contents = this.webContentsFor(viewKind)
    if (contents === null || contents.isDestroyed()) return
    contents.send(IPC_OUTBOUND_CHANNEL, outbound)
  }

  setTitle(sessionName: string | null, pageTitle: string): void {
    if (this.closed) return
    const cleanPageTitle = pageTitle.trim() === '' ? '新标签页' : pageTitle.trim()
    const base = sessionName ? `[${sessionName}] — ${cleanPageTitle}` : cleanPageTitle
    this.window.setTitle(this.titlePrefix ? `${this.titlePrefix}${base}` : base)
  }

  private applyFocus(owner: FocusOwner | undefined): void {
    if (this.closed || owner === undefined) return
    if (isSilentTestWindowMode()) return
    if (this.window.isDestroyed() || this.window.isFocused() !== true) return
    if (owner === 'notice') return
    // 用户正在窗内停靠的 DevTools 控制台输入时，后台广播不得把焦点抢回页面。
    if (
      owner === 'page' &&
      this.devtoolsView !== null &&
      !this.devtoolsView.webContents.isDestroyed() &&
      this.devtoolsView.webContents.isFocused()
    ) {
      return
    }
    const contents =
      typeof owner === 'object'
        ? this.overlayView.webContents
        : owner === 'shield'
          ? this.shieldView?.webContents
          : owner === 'page'
            ? this.pageView?.webContents
            : owner === 'plugin'
              ? this.activePluginView?.webContents
              : this.shellView.webContents
    if (contents === undefined || contents.isDestroyed()) return
    // 目标焦点未变化时不反复强抢焦点，避免后台广播打断用户在展开通知体内的划词复制。
    if (contents === this.lastFocusedContents) return
    this.lastFocusedContents = contents
    try {
      contents.focus()
    } catch {
      // 视图已销毁时忽略
    }
  }

  focus(): void {
    if (this.closed || isSilentTestWindowMode()) return
    this.window.focus()
  }

  close(): void {
    if (this.closed) return
    this.window.close()
  }
}
