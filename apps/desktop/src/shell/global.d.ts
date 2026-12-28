import type { ShellBridge } from '@ginko/desktop-contracts'

declare global {
  interface Window {
    /** preload 注入的唯一桥（I9：窄通道 + 快照订阅）。 */
    ginko: ShellBridge
  }
}

export {}
