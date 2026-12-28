/**
 * 三个壳层入口共用的运行时内核（`docs/design/01-browser/window-and-surface.md` §9）：
 * hello → 等待 welcome 拿到首帧切片与游标 → 再挂载根组件。就绪前不渲染半成品。
 */
import { createApp, type App, type Component } from 'vue'
import { createPinia } from 'pinia'
import type { Outbound, ViewKind } from '@ginko/desktop-contracts'
import { getBridge } from './bridge'
import ChromeApp from './App.vue'
import NoticeApp from './NoticeApp.vue'
import OverlayApp from './OverlayApp.vue'
import { isCompatibleShellProtocol, protocolMismatchMessage } from './protocol-guard'
import { useShellStore } from './store'
import './styles.css'

const ROOT_BY_KIND: Record<ViewKind, Component> = {
  chrome: ChromeApp,
  overlay: OverlayApp,
  notice: NoticeApp,
}

function resolveViewKind(): ViewKind {
  try {
    const kind = getBridge().viewKind
    if (kind === 'overlay' || kind === 'notice' || kind === 'chrome') return kind
  } catch {
    // preload 尚未注入时退回 chrome（构建/接线错误会在 getBridge 再抛）
  }
  return 'chrome'
}

function cursorKey(viewKind: ViewKind): string {
  return `ginko:shell-cursor:${viewKind}`
}

function readStoredCursor(viewKind: ViewKind): number | undefined {
  try {
    const raw = sessionStorage.getItem(cursorKey(viewKind))
    if (raw === null) return undefined
    const value = Number(raw)
    return Number.isFinite(value) && value >= 0 ? value : undefined
  } catch {
    return undefined
  }
}

function persistCursor(viewKind: ViewKind, afterSeq: number): void {
  try {
    sessionStorage.setItem(cursorKey(viewKind), String(afterSeq))
  } catch {
    // 沙箱无 sessionStorage 时忽略
  }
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
      if (outbound.t === 'welcome' || outbound.t === 'reset') {
        if (outbound.t === 'welcome' && !isCompatibleShellProtocol(outbound.protocolVersion)) {
          onMismatch(outbound.protocolVersion)
        }
        resolve()
      }
    })
    try {
      const afterSeq = readStoredCursor(viewKind)
      bridge.hello({ viewKind, ...(afterSeq !== undefined ? { afterSeq } : {}) })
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

export async function bootShell(viewKind: ViewKind = resolveViewKind()): Promise<App> {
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
      if (outbound.t === 'welcome' || outbound.t === 'reset') persistCursor(viewKind, outbound.cursor.afterSeq)
      if (outbound.t === 'event') persistCursor(viewKind, outbound.event.seq)
      if (outbound.t === 'command' && viewKind !== 'chrome') return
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
  const app = createApp(ROOT_BY_KIND[viewKind])
  app.config.errorHandler = (error, _instance, info) => {
    reportRendererIssue('error', `vue-${String(info)}`, error)
  }
  app.use(pinia)
  app.mount('#app')
  return app
}
