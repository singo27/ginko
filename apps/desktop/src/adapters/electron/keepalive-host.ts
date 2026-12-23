/**
 * 承载保活容器：切身份 / 切左轨时，把「借出中的人标签」挪进进程内单实例隐藏窗口，
 * 不销毁、不断流、不报 TAB_NOT_ATTACHED（tab-model §4.1）。
 *
 * 注意（V13 待复核前提）：隐藏窗口内原生视图的合成器行为在 macOS / Linux 上可能不同；
 * 页面侧关闭 `backgroundThrottling` 以保证定时器与网络不冻结。
 */
import { BaseWindow, WebContentsView } from 'electron'
import { OSR_VIEWPORT } from '@ginko/browser-core'

export class KeepaliveHost {
  private readonly window: BaseWindow

  constructor() {
    this.window = new BaseWindow({
      show: false,
      width: OSR_VIEWPORT.width,
      height: OSR_VIEWPORT.height,
    })
  }

  /** 把视图移入离屏保活容器（视图必须先从其原窗口卸下）。 */
  park(view: WebContentsView): void {
    this.window.contentView.addChildView(view)
    view.setBounds({ x: 0, y: 0, width: OSR_VIEWPORT.width, height: OSR_VIEWPORT.height })
    if (typeof view.setVisible === 'function') view.setVisible(true)
    view.webContents.setBackgroundThrottling(false)
  }

  /** 从保活容器取回视图（调用方随后挂回真实窗口）。 */
  unpark(view: WebContentsView): void {
    try {
      this.window.contentView.removeChildView(view)
    } catch {
      // 不在容器中：忽略
    }
  }

  destroy(): void {
    this.window.destroy()
  }
}
