/**
 * 侧栏展开/收起视口快照桥接状态机（capture → hold → flip → commit）。
 *
 * 与 `PageViewport.vue` / `PackageWorkspace.vue` 的 `registerViewportMeasurer` 协作：
 * 220ms 宽度过渡期间用 1:1 网页快照替代原生视图实时 resize，结束时一次性 commit。
 */
import type {
  ShellSnapshot,
  ShellUiCommandName,
  ShellUiInput,
  ShellUiOutput,
  TabSummary,
  ViewportRect,
} from '@ginko/desktop-contracts'
import { registerShellComposableReset } from './composables/reset'
import { persistSidebarCollapsed, type UiState } from './store-types'

const SIDEBAR_TRANSITION_MS = 220
const SIDEBAR_FALLBACK_COMMIT_MS = SIDEBAR_TRANSITION_MS + 90

let sidebarTransitionSeq = 0
let sidebarFallbackTimer: ReturnType<typeof setTimeout> | null = null
let viewportMeasureFn: (() => ViewportRect | null) | null = null

export type SidebarBridgeHost = {
  ui: UiState
  snapshot: ShellSnapshot | null
  activeTab: TabSummary | null
  shellUi: <C extends ShellUiCommandName>(op: C, payload: ShellUiInput<C>) => Promise<ShellUiOutput<C> | null>
}

function prefersReducedMotion(): boolean {
  try {
    return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  } catch {
    return false
  }
}

async function waitNextPaintFrames(count = 2): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') return
  for (let i = 0; i < count; i += 1) {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    })
  }
}

async function waitImageDecodedAndPainted(url: string): Promise<void> {
  if (typeof Image !== 'undefined') {
    await new Promise<void>((resolve) => {
      const img = new Image()
      img.src = url
      if (typeof img.decode === 'function') {
        void img.decode().then(
          () => resolve(),
          () => resolve(),
        )
      } else {
        img.onload = () => resolve()
        img.onerror = () => resolve()
      }
    })
  }
  await waitNextPaintFrames(2)
}

export function resetSidebarBridgeRuntime(): void {
  sidebarTransitionSeq += 1
  if (sidebarFallbackTimer !== null) {
    clearTimeout(sidebarFallbackTimer)
    sidebarFallbackTimer = null
  }
  viewportMeasureFn = null
}

registerShellComposableReset(resetSidebarBridgeRuntime)

export function registerViewportMeasurer(
  fn: (() => ViewportRect | null) | null,
  expected?: () => ViewportRect | null,
): void {
  if (fn === null && expected !== undefined && viewportMeasureFn !== expected) return
  viewportMeasureFn = fn
}

export async function toggleSidebarCollapsed(host: SidebarBridgeHost): Promise<void> {
  const flip = (): void => {
    host.ui.sidebarCollapsed = !host.ui.sidebarCollapsed
    persistSidebarCollapsed(host.ui.sidebarCollapsed)
  }
  // 动画中途再次触发：复用当前已就位的快照直接反向，并续期主进程 hold 保护定时器。
  if (host.ui.sidebarBridging) {
    const seq = ++sidebarTransitionSeq
    if (sidebarFallbackTimer !== null) clearTimeout(sidebarFallbackTimer)
    flip()
    const rect = viewportMeasureFn?.()
    if (rect !== null && rect !== undefined) {
      void host.shellUi('layout_reportViewport', { rect, transition: 'hold' }).catch(() => {})
    }
    sidebarFallbackTimer = setTimeout(() => {
      sidebarFallbackTimer = null
      void finishSidebarTransition(host, seq)
    }, SIDEBAR_FALLBACK_COMMIT_MS)
    return
  }
  const rect = viewportMeasureFn?.() ?? null
  const mirroring = (host.snapshot?.window.mirroringTabId ?? null) !== null
  const isBridgeableView =
    (host.ui.rightView === 'session' && !mirroring && host.activeTab !== null) ||
    (host.ui.rightView === 'package' && host.ui.activePackageId !== null)
  const canBridge = isBridgeableView && rect !== null && rect.width > 0 && rect.height > 0 && !prefersReducedMotion()
  if (!canBridge) {
    flip()
    return
  }
  const seq = ++sidebarTransitionSeq
  let snapshotDataUrl: string | null = null
  try {
    const captured = await host.shellUi('layout_reportViewport', { rect, transition: 'capture' })
    snapshotDataUrl = captured?.snapshotDataUrl ?? null
  } catch {
    snapshotDataUrl = null
  }
  if (seq !== sidebarTransitionSeq) return
  const stillBridgeable = () =>
    (host.ui.rightView === 'session' && (host.snapshot?.window.mirroringTabId ?? null) === null) ||
    (host.ui.rightView === 'package' && host.ui.activePackageId !== null)
  if (snapshotDataUrl === null || !stillBridgeable()) {
    flip()
    return
  }
  host.ui.viewportSnapshotUrl = snapshotDataUrl
  await waitImageDecodedAndPainted(snapshotDataUrl)
  if (seq !== sidebarTransitionSeq || !stillBridgeable()) {
    if (seq === sidebarTransitionSeq) host.ui.viewportSnapshotUrl = null
    return
  }
  host.ui.sidebarBridging = true
  try {
    await host.shellUi('layout_reportViewport', { rect, transition: 'hold' })
  } catch {
    host.ui.sidebarBridging = false
    host.ui.viewportSnapshotUrl = null
    flip()
    return
  }
  if (seq !== sidebarTransitionSeq) return
  flip()
  if (sidebarFallbackTimer !== null) clearTimeout(sidebarFallbackTimer)
  sidebarFallbackTimer = setTimeout(() => {
    sidebarFallbackTimer = null
    void finishSidebarTransition(host, seq)
  }, SIDEBAR_FALLBACK_COMMIT_MS)
}

export async function finishSidebarTransition(host: SidebarBridgeHost, expectedSeq?: number): Promise<void> {
  if (expectedSeq !== undefined && expectedSeq !== sidebarTransitionSeq) return
  if (!host.ui.sidebarBridging) return
  const seq = sidebarTransitionSeq
  if (sidebarFallbackTimer !== null) {
    clearTimeout(sidebarFallbackTimer)
    sidebarFallbackTimer = null
  }
  host.ui.sidebarBridging = false
  const rect = viewportMeasureFn?.() ?? { x: 0, y: 0, width: 0, height: 0 }
  await host.shellUi('layout_reportViewport', { rect, transition: 'commit' }).catch(() => {})
  await waitNextPaintFrames(2)
  if (seq === sidebarTransitionSeq) {
    host.ui.viewportSnapshotUrl = null
  }
}

export function abortSidebarBridge(host: SidebarBridgeHost): void {
  sidebarTransitionSeq += 1
  if (sidebarFallbackTimer !== null) {
    clearTimeout(sidebarFallbackTimer)
    sidebarFallbackTimer = null
  }
  const wasBridging = host.ui.sidebarBridging
  host.ui.sidebarBridging = false
  host.ui.viewportSnapshotUrl = null
  if (wasBridging) {
    const rect = viewportMeasureFn?.() ?? { x: 0, y: 0, width: 0, height: 0 }
    void host.shellUi('layout_reportViewport', { rect, transition: 'commit' }).catch(() => {})
  }
}
