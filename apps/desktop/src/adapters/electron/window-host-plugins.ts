/**
 * `WindowHost` 插件工作台视图控制器：按包缓存隔离的 `ginko-pkg://` 视图、导航白名单与状态推送。
 */
import { type BaseWindow, WebContentsView } from 'electron'
import { IPC_PLUGIN_STATE_CHANNEL, PLUGIN_ID_ARG_PREFIX, type PluginHostState } from '@ginko/desktop-contracts'

export type PluginControllerDeps = {
  window: BaseWindow
  windowId: string
  preloadPath: string
  isClosed: () => boolean
  getSpellcheckEnabled: () => boolean
  preparePluginSession?: (packageId: string) => void
  onPluginViewCreated?: (windowId: string, packageId: string, webContents: Electron.WebContents) => void
  onPluginViewDisposed?: (windowId: string, packageId: string, webContentsId: number) => void
  wireInput: (view: WebContentsView) => void
  applyViewZoom: (view: WebContentsView) => void
  applyViewportRadius: (view: WebContentsView) => void
  onViewRemoved: (view: WebContentsView) => void
  onActiveChanged: (hasActive: boolean) => void
}

export class WindowHostPluginController {
  private readonly views = new Map<string, WebContentsView>()
  private readonly webContentsIds = new Map<string, number>()
  private activeId: string | null = null
  private activeViewRef: WebContentsView | null = null

  constructor(private readonly deps: PluginControllerDeps) {}

  get activeView(): WebContentsView | null {
    return this.activeViewRef
  }

  allViews(): IterableIterator<WebContentsView> {
    return this.views.values()
  }

  private createView(packageId: string): WebContentsView {
    this.deps.preparePluginSession?.(packageId)
    const view = new WebContentsView({
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: this.deps.getSpellcheckEnabled(),
        partition: `ginko-pkg:${packageId}`,
        additionalArguments: [`${PLUGIN_ID_ARG_PREFIX}${packageId}`],
      },
    })
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const allowedPrefix = `ginko-pkg://${packageId}/`
    view.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith(allowedPrefix)) event.preventDefault()
    })
    view.webContents.on('will-redirect', (event, url) => {
      if (!url.startsWith(allowedPrefix)) event.preventDefault()
    })
    view.webContents.on('did-finish-load', () => {
      if (!this.deps.isClosed()) this.deps.applyViewZoom(view)
    })
    this.deps.wireInput(view)
    const wcId = view.webContents.id
    this.views.set(packageId, view)
    this.webContentsIds.set(packageId, wcId)
    view.webContents.once('destroyed', () => {
      if (this.views.get(packageId) === view) {
        this.views.delete(packageId)
        this.webContentsIds.delete(packageId)
      }
      if (this.activeViewRef === view) {
        this.activeViewRef = null
        this.activeId = null
      }
      this.deps.onPluginViewDisposed?.(this.deps.windowId, packageId, wcId)
    })
    this.deps.applyViewZoom(view)
    this.deps.applyViewportRadius(view)
    this.deps.onPluginViewCreated?.(this.deps.windowId, packageId, view.webContents)
    void view.webContents.loadURL(`ginko-pkg://${packageId}/index.html`)
    return view
  }

  /** 切换 Layer 1 激活插件视图（缓存保活已启动包视图，保持 `overlayView`/`noticeView` Z 序置顶）。 */
  setActive(packageId: string | null): void {
    if (this.deps.isClosed()) return
    if (packageId === this.activeId) return
    if (this.activeViewRef !== null) {
      const prev = this.activeViewRef
      try {
        this.deps.onViewRemoved(prev)
        if (typeof prev.setVisible === 'function') prev.setVisible(false)
        prev.webContents.setBackgroundThrottling?.(true)
        if (!this.deps.window.isDestroyed()) this.deps.window.contentView.removeChildView(prev)
      } catch {
        // 已销毁时忽略
      }
      this.activeViewRef = null
    }
    this.activeId = packageId
    if (packageId === null) {
      this.deps.onActiveChanged(false)
      return
    }
    let view = this.views.get(packageId)
    if (view === undefined || view.webContents.isDestroyed()) {
      view = this.createView(packageId)
    }
    this.activeViewRef = view
    this.deps.onViewRemoved(view)
    this.deps.applyViewZoom(view)
    this.deps.applyViewportRadius(view)
    this.deps.window.contentView.addChildView(view)
    this.deps.onActiveChanged(true)
  }

  cachedPackageIds(): string[] {
    return [...this.views.keys()]
  }

  sendState(packageId: string, state: PluginHostState): void {
    if (this.deps.isClosed()) return
    const view = this.views.get(packageId)
    if (view === undefined || view.webContents.isDestroyed()) return
    try {
      view.webContents.send(IPC_PLUGIN_STATE_CHANNEL, state)
    } catch {
      // 视图已销毁时忽略
    }
  }

  pruneStopped(startedIds: ReadonlySet<string>): void {
    for (const [packageId, view] of [...this.views.entries()]) {
      if (startedIds.has(packageId)) continue
      this.destroySingle(packageId, view)
    }
  }

  /**
   * 销毁并按需重建指定插件的缓存视图（用于安装/升级/回滚/卸载后的缓存刷新）。
   * 若该包当前处于激活态，销毁后立即重建并重新加载最新静态资产。
   */
  reloadPackage(packageId: string): void {
    if (this.deps.isClosed()) return
    const wasActive = this.activeId === packageId
    const existing = this.views.get(packageId)
    if (existing !== undefined) {
      this.destroySingle(packageId, existing)
    }
    if (wasActive) {
      this.setActive(packageId)
    }
  }

  destroyAll(): void {
    for (const [packageId, view] of [...this.views.entries()]) {
      this.destroySingle(packageId, view)
    }
  }

  private destroySingle(packageId: string, view: WebContentsView): void {
    const wcId = this.webContentsIds.get(packageId)
    this.views.delete(packageId)
    this.webContentsIds.delete(packageId)
    if (this.activeViewRef === view) {
      this.activeViewRef = null
      this.activeId = null
    }
    try {
      this.deps.onViewRemoved(view)
      if (!this.deps.window.isDestroyed()) this.deps.window.contentView.removeChildView(view)
    } catch {
      // 忽略已移除状态
    }
    if (wcId !== undefined) this.deps.onPluginViewDisposed?.(this.deps.windowId, packageId, wcId)
    try {
      if (!view.webContents.isDestroyed()) view.webContents.close()
    } catch {
      // 忽略已销毁状态
    }
  }
}
