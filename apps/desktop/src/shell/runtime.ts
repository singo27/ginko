/**
 * 双壳层入口共用的运行时内核（`chrome` / `overlay`）：
 * hello → 等待 welcome 拿到首帧投影 → 挂载传入的独立根组件（避免双入口互相打包）。
 */
import { createApp, type App, type Component } from 'vue'
import { createPinia } from 'pinia'
import type { Outbound, ViewKind } from '@ginko/desktop-contracts'
import { getBridge } from './bridge'
import { isCompatibleShellProtocol, protocolMismatchMessage } from './protocol-guard'
import { useShellStore } from './store'
import './styles.css'

function resolveViewKind(fallback: ViewKind): ViewKind {
  try {
    const kind = getBridge().viewKind
    if (kind === 'overlay' || kind === 'chrome') return kind
  } catch {
    // preload 尚未注入时使用入口默认 viewKind（构建/接线错误会在 getBridge 再抛）
  }
  return fallback
}

function renderProtocolMismatch(actual: number): void {
  const root = globalThis.document?.getElementById('app')
  if (root === null || root === undefined) return
  root.replaceChildren()
  const box = globalThis.document.createElement('div')
  box.setAttribute('data-testid', 'protocol-mismatch')
  box.textContent = protocolMismatchMessage(actual)
  root.appendChild(box)
}

function waitForWelcome(
  viewKind: ViewKind,
  apply: (outbound: Outbound) => void,
  onMismatch: (version: number) => void,
): Promise<void> {
  const bridge = getBridge()
  return new Promise((resolve, reject) => {
    const off = bridge.onOutbound((outbound) => {
      apply(outbound)
      if (outbound.t === 'welcome') {
        if (!isCompatibleShellProtocol(outbound.protocolVersion)) {
          onMismatch(outbound.protocolVersion)
        }
        resolve()
      }
    })
    try {
      bridge.hello({ viewKind })
    } catch (error) {
      off()
      reject(error)
    }
  })
}

let lastRendererReportAt = 0

/** 渲染错误窄通道：≥100ms 合并，只报固定事件名与摘要；main 侧再脱敏一次。 */
function reportRendererIssue(level: 'warn' | 'error', event: string, error: unknown): void {
  const now = Date.now()
  if (now - lastRendererReportAt < 100) return
  lastRendererReportAt = now
  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error ? error.stack?.split('\n').slice(1, 4).join('\n') : undefined
  try {
    void getBridge()
      .invoke('shell_reportError', {
        level,
        event,
        message: message.slice(0, 500),
        ...(stack !== undefined && stack !== '' ? { stack: stack.slice(0, 1_500) } : {}),
      })
      .catch(() => {})
  } catch {
    // 桥未就绪（协议不匹配等）：静默
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('unhandledrejection', (event) => {
    reportRendererIssue('error', 'unhandledrejection', event.reason)
  })
}

export async function bootShell(entryViewKind: ViewKind, rootComponent: Component): Promise<App> {
  const viewKind = resolveViewKind(entryViewKind)
  if (viewKind !== 'chrome') {
    globalThis.document?.documentElement.classList.add('shell-overlay-document')
  }
  const pinia = createPinia()
  const store = useShellStore(pinia)
  let mismatch: number | null = null
  await waitForWelcome(
    viewKind,
    (outbound) => {
      if (outbound.t === 'welcome' && !isCompatibleShellProtocol(outbound.protocolVersion)) {
        mismatch = outbound.protocolVersion
        return
      }
      if (mismatch !== null) return
      // 双渲染器均可接收其需要的 command（overlay 消费历史刷新与设置弹窗内的书签/密码/插件安装指令）。
      if (
        outbound.t === 'command' &&
        viewKind === 'overlay' &&
        outbound.command.type !== 'history-reload' &&
        outbound.command.type !== 'bookmarks-manager-action' &&
        outbound.command.type !== 'bookmarks-manager-create' &&
        outbound.command.type !== 'bookmarks-manager-tree' &&
        outbound.command.type !== 'passwords-manager-action' &&
        outbound.command.type !== 'open-package-install'
      ) {
        return
      }
      store.applyOutbound(outbound)
    },
    (version) => {
      mismatch = version
    },
  )
  if (mismatch !== null) {
    renderProtocolMismatch(mismatch)
    return createApp({ render: () => null })
  }
  const app = createApp(rootComponent)
  app.config.errorHandler = (error, _instance, info) => {
    reportRendererIssue('error', `vue-${String(info)}`, error)
  }
  app.use(pinia)
  app.mount('#app')
  return app
}
