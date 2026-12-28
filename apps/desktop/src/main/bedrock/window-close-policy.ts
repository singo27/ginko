/**
 * 关闭 / 空闲退出的纯判定（零 electron），供 close-ops 与单测共用。
 */
import type { CloseBehavior } from '@ginko/desktop-contracts'

export type QuitWhenIdleInput = {
  quitting: boolean
  selfTest: boolean
  windowCount: number
  closeBehavior: CloseBehavior
  trayAvailable: boolean
  isDarwin: boolean
  hasBackgroundWork: boolean
}

export function isWindowOsVisible(window: { isVisible(): boolean; isMinimized(): boolean }): boolean {
  return window.isVisible() && !window.isMinimized()
}

export function shouldQuitWhenIdle(input: QuitWhenIdleInput): boolean {
  if (input.quitting || input.selfTest || input.windowCount > 0) return false
  if (input.closeBehavior === 'quit' || !input.trayAvailable) return true
  if (input.isDarwin) return false
  if (input.hasBackgroundWork) return false
  return true
}
