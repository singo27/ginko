/**
 * `WindowHost` 透明拦截层（Layer 2 Shield）池化控制器：
 * 复用单个透明 `WebContentsView`、同步状态胶囊并按 BR-SH4 同步更新当前 `ViewPlan`。
 */
import { type BaseWindow, WebContentsView } from 'electron'
import type { ViewPlan } from '@ginko/desktop-contracts'
import { emptyRect } from './window-host-layers'

export type ShieldStatePayload = { clientName?: string; action?: string; visible: boolean }

export type ShieldControllerDeps = {
  window: BaseWindow
  shieldPreloadPath?: string
  isClosed: () => boolean
  buildWebPreferences: () => Electron.WebPreferences
  wireInput: (view: WebContentsView) => void
  applyViewportRadius: (view: WebContentsView) => void
  onViewRemoved: (view: WebContentsView) => void
  onAttached: () => void
  onDetached: () => void
}

export class WindowHostShieldController {
  private activeViewRef: WebContentsView | null = null
  private pooledView: WebContentsView | null = null
  private pooledLoaded = false
  private latestState: ShieldStatePayload | null = null
  private activeTabId: string | null = null

  constructor(private readonly deps: ShieldControllerDeps) {}

  get activeView(): WebContentsView | null {
    return this.activeViewRef
  }

  get tabId(): string | null {
    return this.activeTabId
  }

  get webContents(): Electron.WebContents | null {
    return this.activeViewRef?.webContents ?? null
  }

  private ensurePooledView(): WebContentsView {
    if (this.pooledView !== null && !this.pooledView.webContents.isDestroyed()) {
      return this.pooledView
    }
    this.pooledLoaded = false
    const view = new WebContentsView({ webPreferences: this.deps.buildWebPreferences() })
    view.setBackgroundColor('#00000000')
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    this.deps.wireInput(view)
    view.webContents.once('did-finish-load', () => {
      if (this.deps.isClosed() || this.pooledView !== view || view.webContents.isDestroyed()) return
      this.pooledLoaded = true
      if (this.latestState !== null) {
        try {
          view.webContents.send('ginko:shield-state', this.latestState)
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
    this.pooledView = view
    return view
  }

  updateState(payload: ShieldStatePayload): void {
    this.latestState = { ...payload }
    if (this.deps.isClosed() || !this.pooledLoaded) return
    const target = this.activeViewRef ?? this.pooledView
    if (target === null) return
    try {
      if (!target.webContents.isDestroyed()) {
        target.webContents.send('ginko:shield-state', this.latestState)
      }
    } catch {
      // 已销毁时忽略
    }
  }

  attach(tabId: string, lastPlan: ViewPlan | null): ViewPlan | null {
    if (this.deps.isClosed()) return null
    if (this.deps.shieldPreloadPath === undefined) {
      throw new Error('shieldPreloadPath 未配置，无法挂载透明拦截层')
    }
    if (this.activeViewRef !== null) this.detach(lastPlan)
    const view = this.ensurePooledView()
    this.activeViewRef = view
    this.activeTabId = tabId
    this.deps.onViewRemoved(view)
    this.updateState({ visible: true })
    this.deps.applyViewportRadius(view)
    this.deps.window.contentView.addChildView(view)
    this.deps.onAttached()
    // BR-SH4：新挂载拦截层时按当前 page 槽位同步显示 shield，禁止回放 shield.visible===false 的陈旧 lastPlan。
    if (lastPlan === null) return null
    const pageLayer = lastPlan.layers.find((layer) => layer.slot === 'page')
    const pageVisible = pageLayer?.visible === true
    return {
      ...lastPlan,
      layers: lastPlan.layers.map((layer) =>
        layer.slot === 'shield'
          ? { ...layer, rect: pageVisible ? pageLayer.rect : emptyRect(), visible: pageVisible }
          : layer,
      ),
      focusOwner:
        pageVisible && (lastPlan.focusOwner === undefined || lastPlan.focusOwner === 'page')
          ? 'shield'
          : lastPlan.focusOwner,
    }
  }

  detach(lastPlan: ViewPlan | null): ViewPlan | null {
    if (this.deps.isClosed() || this.activeViewRef === null) return null
    const activeShield = this.activeViewRef
    try {
      this.deps.onViewRemoved(activeShield)
      this.updateState({ visible: false })
      if (typeof activeShield.setVisible === 'function') activeShield.setVisible(false)
      activeShield.webContents.setBackgroundThrottling?.(true)
      this.deps.window.contentView.removeChildView(activeShield)
    } catch {
      // 已销毁时忽略
    }
    this.activeViewRef = null
    this.activeTabId = null
    this.deps.onDetached()
    if (lastPlan === null) return null
    const pageLayer = lastPlan.layers.find((layer) => layer.slot === 'page')
    const pageVisible = pageLayer?.visible === true
    return {
      ...lastPlan,
      layers: lastPlan.layers.map((layer) =>
        layer.slot === 'shield' ? { ...layer, rect: emptyRect(), visible: false } : layer,
      ),
      focusOwner: lastPlan.focusOwner === 'shield' ? (pageVisible ? 'page' : 'chrome') : lastPlan.focusOwner,
    }
  }

  destroy(): void {
    const pooled = this.pooledView
    this.pooledView = null
    this.pooledLoaded = false
    this.latestState = null
    this.activeViewRef = null
    this.activeTabId = null
    if (pooled === null) return
    try {
      if (!pooled.webContents.isDestroyed()) pooled.webContents.close()
    } catch {
      // 已销毁时忽略
    }
  }
}
