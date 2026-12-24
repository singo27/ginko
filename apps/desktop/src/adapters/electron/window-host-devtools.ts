/**
 * `WindowHost` 窗内停靠 DevTools 控制器：未导航新视图绑定与安全异步解绑（规避 Electron 45 SIGTRAP）。
 */
import { type BaseWindow, WebContentsView } from 'electron'

export type DevToolsControllerDeps = {
  window: BaseWindow
  windowId: string
  isClosed: () => boolean
  applyViewportRadius: (view: WebContentsView) => void
  onFocus: (contents: Electron.WebContents) => void
  onShortcut?: (windowId: string) => void
  onClosed?: (windowId: string) => void
  onViewRemoved: (view: WebContentsView) => void
  onAttached: () => void
}

export class WindowHostDevToolsController {
  private view: WebContentsView | null = null
  private target: Electron.WebContents | null = null
  private pendingTeardown: Promise<void> | null = null
  private attachGen = 0

  constructor(private readonly deps: DevToolsControllerDeps) {}

  get currentView(): WebContentsView | null {
    return this.view
  }

  /** 当前窗内停靠 DevTools 的 WebContents（未挂载时为 null）。 */
  get webContents(): Electron.WebContents | null {
    return this.view !== null && !this.view.webContents.isDestroyed() ? this.view.webContents : null
  }

  isFocused(): boolean {
    return this.view !== null && !this.view.webContents.isDestroyed() && this.view.webContents.isFocused()
  }

  /**
   * 为目标网页创建全新的未导航 `WebContentsView` 并绑定为窗内停靠 DevTools。
   * Electron 契约要求 `setDevToolsWebContents` 必须接收从未导航过的 `WebContents`，
   * 因此每次重新绑定前都会先销毁旧的 `devtoolsView`，并等待旧视图彻底销毁后再绑定（BR-WM7）。
   */
  attach(target: Electron.WebContents): WebContentsView | null {
    if (this.deps.isClosed() || target.isDestroyed()) return null
    const priorTeardown = this.view !== null ? this.detach() : this.pendingTeardown
    const attachGen = ++this.attachGen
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
      this.deps.onFocus(view.webContents)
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
      if ((isF12 || isCtrlShiftI) && this.deps.onShortcut !== undefined) {
        event.preventDefault()
        this.deps.onShortcut(this.deps.windowId)
      }
    })
    view.webContents.once('destroyed', () => {
      if (this.view !== view) return
      this.view = null
      this.target = null
      this.deps.onViewRemoved(view)
      if (!this.deps.isClosed()) this.deps.onClosed?.(this.deps.windowId)
    })
    this.view = view
    this.target = target
    this.deps.onViewRemoved(view)
    this.deps.applyViewportRadius(view)
    this.deps.window.contentView.addChildView(view)
    this.deps.onAttached()
    const bindTarget = (): void => {
      if (this.deps.isClosed() || this.attachGen !== attachGen || this.view !== view) return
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
  detach(): Promise<void> {
    this.attachGen += 1
    const view = this.view
    const target = this.target
    this.view = null
    this.target = null
    if (target !== null) {
      try {
        if (!target.isDestroyed()) target.closeDevTools()
      } catch {
        // 目标页可能已销毁
      }
    }
    if (view === null) return this.pendingTeardown ?? Promise.resolve()
    try {
      this.deps.onViewRemoved(view)
      if (!this.deps.window.isDestroyed()) {
        this.deps.window.contentView.removeChildView(view)
      }
      if (view.webContents.isDestroyed()) return this.pendingTeardown ?? Promise.resolve()
      const prev = this.pendingTeardown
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
      this.pendingTeardown = combined
      void combined.finally(() => {
        if (this.pendingTeardown === combined) this.pendingTeardown = null
      })
      return combined
    } catch {
      return this.pendingTeardown ?? Promise.resolve()
    }
  }
}
