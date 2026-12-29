/**
 * 窗口宿主：`applyViewPlan` 纯 diff 执行器与七槽位编排器。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §4。
 * 停靠 DevTools、插件视图、透明拦截层、层 diff 与快照捕获分别拆至 `window-host-*.ts`。
 */
import { dirname, join } from 'node:path'
import { BaseWindow, nativeTheme, WebContentsView } from 'electron'
import { newId } from '@ginko/browser-core'
import {
  ACTIVATION_GRACE_MS,
  MACOS_TRAFFIC_LIGHT_POSITION,
  THEME_CHROME_PALETTE,
  THEME_WINDOW_BACKGROUND,
  type EffectiveTheme,
  buildWindowChromeOptions,
  titleBarOverlayHeight,
  usesTitleBarOverlay,
  WINDOW_TOP_ROW_HEIGHT,
  type WindowControlAction,
  type WindowControlsPayload,
  IPC_OUTBOUND_CHANNEL,
  VIEW_KIND_ARG_PREFIX,
  type FocusOwner,
  type Outbound,
  type PluginHostState,
  type ViewKind,
  type ViewPlan,
  type ViewportRect,
  type WindowLifecycle,
} from '@ginko/desktop-contracts'
import { WindowHostDevToolsController } from './window-host-devtools'
import {
  syncViewsSpellcheck,
  wireViewInput,
  type PlanTraceEntry,
  type ShellEntry,
  type ViewInputSource,
  type WindowGeometry,
  type WindowHostOptions,
} from './window-host-input'
import {
  applyBoundsLayer,
  applyViewZoom,
  applyViewportRadius,
  applyVisibilityLayer,
  emptyRect,
  isSilentTestWindowMode,
  readSandboxFlag,
  type AppliedViewState,
} from './window-host-layers'
import { WindowHostPluginController } from './window-host-plugins'
import { WindowHostShieldController, type ShieldStatePayload } from './window-host-shield'
import { captureViewSnapshot } from './window-host-snapshot'

export { readSandboxFlag }
export type { PlanTraceEntry, ShellEntry, ShieldStatePayload, WindowGeometry, WindowHostOptions }

export type WindowHostSandboxFlags = { chrome: boolean; overlay: boolean; shield: boolean | null }

export type WindowHostInspector = {
  sandboxFlags(): WindowHostSandboxFlags
  lifecycleTrace(): readonly WindowLifecycle[]
  planTrace(): readonly PlanTraceEntry[]
  setFocusState(focused: boolean): void
}

const windowHostInspectors = new WeakMap<object, WindowHostInspector>()

/** 自测/诊断只读观察适配器（不侵入 `WindowHost` 生产类公共接口）。 */
export function getWindowHostInspector(host: object | null | undefined): WindowHostInspector | null {
  if (host === null || host === undefined) return null
  return windowHostInspectors.get(host) ?? null
}

const DEFAULT_CRASH_BACKOFF_MS: readonly number[] = [500, 1_500, 4_000, 10_000, 30_000]
const DEFAULT_CRASH_STABLE_RESET_MS = 60_000

type CrashRecoveryState = {
  consecutiveCrashes: number
  reloadTimer: NodeJS.Timeout | null
  stableTimer: NodeJS.Timeout | null
}

function resolveOverlayFilePath(entryPath: string): string {
  return join(dirname(entryPath), 'overlay.html')
}

function resolveOverlayUrl(entryUrl: string): string {
  try {
    const parsed = new URL(entryUrl)
    if (parsed.pathname.endsWith('/index.html')) {
      parsed.pathname = `${parsed.pathname.slice(0, -'/index.html'.length)}/overlay.html`
    } else if (parsed.pathname.endsWith('/')) {
      parsed.pathname = `${parsed.pathname}overlay.html`
    } else {
      parsed.pathname = `${parsed.pathname}/overlay.html`
    }
    return parsed.toString()
  } catch {
    return entryUrl
  }
}

export class WindowHost {
  readonly windowId: string
  readonly window: BaseWindow
  private readonly shellView: WebContentsView
  private readonly overlayView: WebContentsView
  private readonly preloadPath: string
  private readonly shieldPreloadPath?: string
  private readonly shellEntry: ShellEntry
  private readonly titlePrefix: string
  private readonly initialBounds?: WindowGeometry
  private readonly onViewCreated?: WindowHostOptions['onViewCreated']
  private readonly onViewGeneration?: WindowHostOptions['onViewGeneration']
  private readonly onPlaneReloaded?: WindowHostOptions['onPlaneReloaded']
  private readonly onPlaneCrashed?: WindowHostOptions['onPlaneCrashed']
  private readonly onEscapeKey?: WindowHostOptions['onEscapeKey']
  private readonly onCopyShortcut?: WindowHostOptions['onCopyShortcut']
  private readonly onDevToolsShortcut?: WindowHostOptions['onDevToolsShortcut']
  private readonly onViewFocus?: WindowHostOptions['onViewFocus']
  private readonly onRevealed?: WindowHostOptions['onRevealed']
  private readonly crashBackoffMs: readonly number[]
  private readonly crashStableResetMs: number
  private readonly devtools: WindowHostDevToolsController
  private readonly plugins: WindowHostPluginController
  private readonly shield: WindowHostShieldController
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
  private pageInputDispose: (() => void) | null = null
  private lastPlan: ViewPlan | null = null
  private lastFocusedContents: Electron.WebContents | null = null
  private readonly appliedViewState = new WeakMap<WebContentsView, AppliedViewState>()
  private zOrderDirty = true
  private closed = false
  private readonly generation: Record<ViewKind, number> = { chrome: 1, overlay: 1 }
  private readonly crashRecovery: Record<ViewKind, CrashRecoveryState> = {
    chrome: { consecutiveCrashes: 0, reloadTimer: null, stableTimer: null },
    overlay: { consecutiveCrashes: 0, reloadTimer: null, stableTimer: null },
  }
  /** 已应用的界面缩放（WCO 高度与双壳层视图 zoomFactor 的唯一来源）。 */
  private appliedUiScale = 1
  private appliedScaleEpoch = 0
  /** 当前拼写检查开关（新建视图 webPreferences 与动态 session 同步共用）。 */
  private spellcheckEnabled: boolean
  private currentChromePalette: Omit<WindowControlsPayload, 'height'>

  constructor(options: WindowHostOptions) {
    this.windowId = options.windowId ?? newId('win')
    this.spellcheckEnabled = options.spellcheck === true
    this.preloadPath = options.preloadPath
    this.shellEntry = options.shellEntry
    this.titlePrefix = options.titlePrefix ?? ''
    this.shieldPreloadPath = options.shieldPreloadPath
    this.initialBounds = options.initialBounds
    this.onViewCreated = options.onViewCreated
    this.onViewGeneration = options.onViewGeneration
    this.onPlaneReloaded = options.onPlaneReloaded
    this.onPlaneCrashed = options.onPlaneCrashed
    this.onEscapeKey = options.onEscapeKey
    this.onCopyShortcut = options.onCopyShortcut
    this.onDevToolsShortcut = options.onDevToolsShortcut
    this.onViewFocus = options.onViewFocus
    this.onRevealed = options.onRevealed
    this.crashBackoffMs =
      options.crashBackoffMs !== undefined && options.crashBackoffMs.length > 0
        ? options.crashBackoffMs
        : DEFAULT_CRASH_BACKOFF_MS
    this.crashStableResetMs = options.crashStableResetMs ?? DEFAULT_CRASH_STABLE_RESET_MS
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

    const clearViewTracking = (view: WebContentsView): void => {
      if (this.lastFocusedContents === view.webContents) this.lastFocusedContents = null
      this.appliedViewState.delete(view)
    }

    this.devtools = new WindowHostDevToolsController({
      window: this.window,
      windowId: this.windowId,
      isClosed: () => this.closed,
      applyViewportRadius: (view) => applyViewportRadius(view, this.appliedUiScale),
      onFocus: (contents) => {
        this.lastFocusedContents = contents
      },
      ...(options.onDevToolsShortcut !== undefined ? { onShortcut: options.onDevToolsShortcut } : {}),
      ...(options.onDevToolsClosed !== undefined ? { onClosed: options.onDevToolsClosed } : {}),
      onViewRemoved: clearViewTracking,
      onAttached: () => this.syncZOrderNow(),
    })

    this.plugins = new WindowHostPluginController({
      window: this.window,
      windowId: this.windowId,
      preloadPath: options.pluginPreloadPath ?? options.preloadPath,
      isClosed: () => this.closed,
      getSpellcheckEnabled: () => this.spellcheckEnabled,
      ...(options.preparePluginSession !== undefined ? { preparePluginSession: options.preparePluginSession } : {}),
      ...(options.onPluginViewCreated !== undefined ? { onPluginViewCreated: options.onPluginViewCreated } : {}),
      ...(options.onPluginViewDisposed !== undefined ? { onPluginViewDisposed: options.onPluginViewDisposed } : {}),
      wireInput: (view) => {
        this.wireInput(view, 'plugin')
      },
      applyViewZoom: (view) => applyViewZoom(view, this.appliedUiScale),
      applyViewportRadius: (view) => applyViewportRadius(view, this.appliedUiScale),
      onViewRemoved: clearViewTracking,
      onActiveChanged: (hasActive) => {
        if (hasActive) this.syncZOrderNow()
        else this.zOrderDirty = true
      },
    })

    this.shield = new WindowHostShieldController({
      window: this.window,
      ...(options.shieldPreloadPath !== undefined ? { shieldPreloadPath: options.shieldPreloadPath } : {}),
      isClosed: () => this.closed,
      buildWebPreferences: () => this.privilegedPrefs('shield'),
      wireInput: (view) => {
        this.wireInput(view, 'shield')
      },
      applyViewportRadius: (view) => applyViewportRadius(view, this.appliedUiScale),
      onViewRemoved: clearViewTracking,
      onAttached: () => this.syncZOrderNow(),
      onDetached: () => {
        this.zOrderDirty = true
      },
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

    this.window.on('resize', () => options.onGeometryChanged?.(this.windowId))
    this.window.on('move', () => options.onGeometryChanged?.(this.windowId))
    this.window.on('maximize', () => options.onWindowStateChanged?.(this.windowId))
    this.window.on('unmaximize', () => options.onWindowStateChanged?.(this.windowId))
    this.window.on('focus', () => {
      this.noteFocusState(true)
      this.applyFocus(this.lastPlan?.focusOwner)
      options.onWindowFocus?.(this.windowId)
    })
    this.window.on('blur', () => {
      this.noteFocusState(false)
      this.lastFocusedContents = null
    })
    if (isMac) {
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
    windowHostInspectors.set(this, {
      sandboxFlags: () => ({
        chrome: this.isSandboxed(this.shellView) === true,
        overlay: this.isSandboxed(this.overlayView) === true,
        shield: this.shield.activeView === null ? null : this.isSandboxed(this.shield.activeView) === true,
      }),
      lifecycleTrace: () => this.lifecycleTrace,
      planTrace: () => this.planTrace,
      setFocusState: (focused) => this.noteFocusState(focused),
    })

    this.window.on('closed', () => {
      this.closed = true
      windowHostInspectors.delete(this)
      this.clearCrashTimers()
      this.unwirePageInput()
      void this.devtools.detach()
      this.shield.destroy()
      this.plugins.destroyAll()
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
      const targetPath = viewKind === 'overlay' ? resolveOverlayFilePath(this.shellEntry.path) : this.shellEntry.path
      void view.webContents.loadFile(targetPath)
      return
    }
    const targetUrl = viewKind === 'overlay' ? resolveOverlayUrl(this.shellEntry.url) : this.shellEntry.url
    void view.webContents.loadURL(targetUrl)
  }

  private dispatchShellResize(scaleEpoch = this.appliedScaleEpoch): void {
    if (this.shellView.webContents.isDestroyed()) return
    const epoch = Number.isFinite(scaleEpoch) ? Math.trunc(scaleEpoch) : 0
    try {
      void this.shellView.webContents
        .executeJavaScript(`window.__ginkoScaleEpoch=${epoch};window.dispatchEvent(new Event("resize"))`, true)
        .catch(() => {})
    } catch {
      // 视图尚未加载完成：首次 reportViewport 会自然到达
    }
  }

  private clearCrashTimers(): void {
    for (const kind of ['chrome', 'overlay'] as const) {
      const state = this.crashRecovery[kind]
      if (state.reloadTimer !== null) {
        clearTimeout(state.reloadTimer)
        state.reloadTimer = null
      }
      if (state.stableTimer !== null) {
        clearTimeout(state.stableTimer)
        state.stableTimer = null
      }
    }
  }

  private wireView(view: WebContentsView, viewKind: ViewKind, options: WindowHostOptions): void {
    view.webContents.on('did-finish-load', () => {
      if (this.closed) return
      applyViewZoom(view, this.appliedUiScale)
      if (viewKind === 'chrome' && this.appliedUiScale !== 1) this.dispatchShellResize()
      const tracker = this.crashRecovery[viewKind]
      if (tracker.consecutiveCrashes > 0) {
        if (tracker.stableTimer !== null) clearTimeout(tracker.stableTimer)
        tracker.stableTimer = setTimeout(() => {
          tracker.stableTimer = null
          tracker.consecutiveCrashes = 0
        }, this.crashStableResetMs)
        tracker.stableTimer.unref?.()
      }
      this.onPlaneReloaded?.(this.windowId, viewKind)
    })
    view.webContents.on('render-process-gone', () => {
      if (this.closed) return
      this.generation[viewKind] += 1
      this.onViewGeneration?.(this.windowId, viewKind, this.generation[viewKind])
      if (viewKind === 'chrome') options.onRendererGone(this.windowId)
      if (viewKind === 'overlay') this.onPlaneCrashed?.(this.windowId, viewKind)
      this.appliedViewState.delete(view)
      if (viewKind === 'overlay') {
        try {
          view.webContents.setBackgroundThrottling?.(false)
        } catch {
          // 忽略已销毁状态
        }
      }
      applyViewZoom(view, this.appliedUiScale)
      const tracker = this.crashRecovery[viewKind]
      if (tracker.stableTimer !== null) {
        clearTimeout(tracker.stableTimer)
        tracker.stableTimer = null
      }
      if (tracker.reloadTimer !== null) {
        clearTimeout(tracker.reloadTimer)
        tracker.reloadTimer = null
      }
      tracker.consecutiveCrashes += 1
      const delayMs =
        this.crashBackoffMs[Math.min(tracker.consecutiveCrashes - 1, this.crashBackoffMs.length - 1)] ?? 30_000
      const triggerReload = (): void => {
        tracker.reloadTimer = null
        if (this.closed || view.webContents.isDestroyed()) return
        view.webContents.reload()
      }
      if (delayMs <= 0) {
        triggerReload()
      } else {
        tracker.reloadTimer = setTimeout(triggerReload, delayMs)
        tracker.reloadTimer.unref?.()
      }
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

  private wireInput(view: WebContentsView, source: ViewInputSource): () => void {
    return wireViewInput(view, source, {
      windowId: this.windowId,
      ...(this.onCopyShortcut !== undefined ? { onCopyShortcut: this.onCopyShortcut } : {}),
      ...(this.onDevToolsShortcut !== undefined ? { onDevToolsShortcut: this.onDevToolsShortcut } : {}),
      ...(this.onEscapeKey !== undefined ? { onEscapeKey: this.onEscapeKey } : {}),
      onFocus: (wc, src) => {
        // BR-SH4：同步记录真实 Chromium 焦点，避免后续 applyFocus('shield') 误判 lastFocusedContents 短路。
        this.lastFocusedContents = wc
        this.onViewFocus?.(this.windowId, src)
      },
    })
  }

  get shellWebContents(): Electron.WebContents {
    return this.shellView.webContents
  }

  get overlayWebContents(): Electron.WebContents {
    return this.overlayView.webContents
  }

  get isClosed(): boolean {
    return this.closed
  }

  generationOf(viewKind: ViewKind): number {
    return this.generation[viewKind]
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
   * 对双特权壳层视图及插件视图应用界面缩放（`decisions/0039`）。
   * `page` 的网页缩放仍由 `nav_zoom` 独立控制。
   */
  applyUiScale(scale: number, scaleEpoch?: number): void {
    if (this.closed) return
    const normalized = Number.isFinite(scale) && scale > 0 ? scale : 1
    this.appliedUiScale = normalized
    if (typeof scaleEpoch === 'number' && Number.isFinite(scaleEpoch)) {
      this.appliedScaleEpoch = Math.trunc(scaleEpoch)
    }
    for (const view of [this.shellView, this.overlayView]) {
      applyViewZoom(view, normalized)
    }
    for (const view of this.plugins.allViews()) {
      applyViewZoom(view, normalized)
      applyViewportRadius(view, normalized)
    }
    this.syncTitleBarOverlay()
    applyViewportRadius(this.pageView, normalized)
    applyViewportRadius(this.plugins.activeView, normalized)
    applyViewportRadius(this.devtools.currentView, normalized)
    applyViewportRadius(this.shield.activeView, normalized)
    // `setZoomFactor` 在部分平台上不触发布局 observer：显式写入最新 scaleEpoch 并触发一次 resize。
    this.dispatchShellResize(this.appliedScaleEpoch)
  }

  /** 动态同步窗口已挂载视图与后续新建视图的拼写检查开关。 */
  setSpellcheckEnabled(enabled: boolean): void {
    this.spellcheckEnabled = enabled
    if (this.closed) return
    syncViewsSpellcheck([this.shellView, this.overlayView, this.pageView, ...this.plugins.allViews()], enabled)
  }

  private syncTitleBarOverlay(): void {
    if (this.closed || !usesTitleBarOverlay(process.platform)) return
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

  /** 执行壳层自绘窗口控制动作（Linux 纯无边框窗口：最小化 / 最大化切换 / 关闭）。 */
  performWindowControl(action: WindowControlAction): boolean {
    if (this.closed || this.window.isDestroyed()) return false
    if (action === 'minimize') {
      this.window.minimize()
    } else if (action === 'toggleMaximize') {
      if (this.window.isMaximized()) this.window.unmaximize()
      else this.window.maximize()
    } else if (action === 'close') {
      this.window.close()
    }
    return this.window.isDestroyed() ? false : this.window.isMaximized()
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
    if (isSilentTestWindowMode()) {
      this.planTrace.push({
        generation: plan.generation,
        pageVisible: page?.visible === true,
        rect: page?.rect ?? emptyRect(),
      })
      if (this.planTrace.length > 128) this.planTrace.shift()
    }
    try {
      if (chrome !== undefined) applyBoundsLayer(this.appliedViewState, this.shellView, chrome.rect)
      applyVisibilityLayer(this.appliedViewState, this.pageView, page)
      applyVisibilityLayer(this.appliedViewState, this.plugins.activeView, plugin, true)
      applyVisibilityLayer(this.appliedViewState, this.devtools.currentView, devtools, true)
      applyVisibilityLayer(this.appliedViewState, this.shield.activeView, shield, true)
      if (overlay !== undefined) {
        applyBoundsLayer(this.appliedViewState, this.overlayView, overlay.visible ? overlay.rect : emptyRect(), true)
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

  async capturePageSnapshot(timeoutMs = 80): Promise<string | null> {
    if (this.closed || isSilentTestWindowMode()) return null
    const pluginVisible = this.lastPlan?.layers.find((layer) => layer.slot === 'plugin')?.visible === true
    const view =
      this.lastPlan?.pageVisibility.visible === true ? this.pageView : pluginVisible ? this.plugins.activeView : null
    return captureViewSnapshot(view, timeoutMs)
  }

  private applyCurrentPlan(): void {
    if (this.lastPlan === null) {
      const { width, height } = this.window.getContentBounds()
      applyBoundsLayer(this.appliedViewState, this.shellView, { x: 0, y: 0, width, height })
      return
    }
    this.applyViewPlan(this.lastPlan)
  }

  private ensureZOrder(): void {
    if (this.closed) return
    const devtoolsView = this.devtools.currentView
    const shieldView = this.shield.activeView
    if (devtoolsView !== null) this.window.contentView.addChildView(devtoolsView)
    if (shieldView !== null) this.window.contentView.addChildView(shieldView)
    this.window.contentView.addChildView(this.overlayView)
  }

  private syncZOrderNow(): void {
    this.zOrderDirty = true
    this.ensureZOrder()
    this.zOrderDirty = false
  }

  get devtoolsWebContents(): Electron.WebContents | null {
    return this.devtools.webContents
  }

  attachDevToolsView(target: Electron.WebContents): WebContentsView | null {
    return this.devtools.attach(target)
  }

  detachDevToolsView(): Promise<void> {
    return this.devtools.detach()
  }

  setActivePlugin(packageId: string | null): void {
    this.plugins.setActive(packageId)
  }

  cachedPluginPackageIds(): string[] {
    return this.plugins.cachedPackageIds()
  }

  sendPluginState(packageId: string, state: PluginHostState): void {
    this.plugins.sendState(packageId, state)
  }

  pruneStoppedPlugins(startedIds: ReadonlySet<string>): void {
    this.plugins.pruneStopped(startedIds)
  }

  reloadPluginPackage(packageId: string): void {
    this.plugins.reloadPackage(packageId)
  }

  private unwirePageInput(): void {
    const dispose = this.pageInputDispose
    this.pageInputDispose = null
    dispose?.()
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
    applyViewportRadius(view, this.appliedUiScale)
    this.window.contentView.addChildView(view)
    if (this.shield.activeView !== null) this.window.contentView.addChildView(this.shield.activeView)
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

  updateShieldState(payload: ShieldStatePayload): void {
    this.shield.updateState(payload)
  }

  attachShield(tabId: string): void {
    if (this.closed) return
    const nextPlan = this.shield.attach(tabId, this.lastPlan)
    if (nextPlan !== null) this.applyViewPlan(nextPlan)
    else this.applyCurrentPlan()
  }

  detachShield(): void {
    if (this.closed) return
    const hadShield = this.shield.activeView !== null
    const nextPlan = this.shield.detach(this.lastPlan)
    if (!hadShield) return
    if (nextPlan !== null) this.applyViewPlan(nextPlan)
    else this.applyCurrentPlan()
  }

  get shieldTab(): string | null {
    return this.shield.tabId
  }

  get shieldWebContents(): Electron.WebContents | null {
    return this.shield.webContents
  }

  getSurfacePlaneBounds(): ViewportRect {
    return this.overlayView.getBounds()
  }

  webContentsFor(viewKind: ViewKind): Electron.WebContents | null {
    if (viewKind === 'chrome') return this.shellView.webContents
    return this.overlayView.webContents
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
    // 用户正在窗内停靠的 DevTools 控制台输入时，后台广播不得把焦点抢回页面。
    if (owner === 'page' && this.devtools.isFocused()) return
    const contents =
      typeof owner === 'object'
        ? this.overlayView.webContents
        : owner === 'shield'
          ? this.shield.webContents
          : owner === 'page'
            ? this.pageView?.webContents
            : owner === 'plugin'
              ? this.plugins.activeView?.webContents
              : this.shellView.webContents
    if (contents === undefined || contents === null || contents.isDestroyed()) return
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
