/**
 * Tier B `preferences` 运行期副作用辅助（界面缩放、默认 UA 同步、拼写检查同步）。
 */
import type { Context } from '../../bedrock/api'
import { resolveSessionUserAgent } from '@ginko/browser-core'
import type { normalizeUiScale } from '@ginko/desktop-contracts'
import { logRecord } from '../../diagnostics'

const UI_SCALE_TIMEOUT_MS = 300

export function setUiScale(ctx: Context, scale: ReturnType<typeof normalizeUiScale>): void {
  const windows = ctx.windowManager
  for (const [windowId, state] of windows.windows) {
    state.scaleEpoch = (state.scaleEpoch ?? 0) + 1
    state.pendingUiScale = scale
    state.host.applyUiScale(scale, state.scaleEpoch)
    const existing = windows.uiScaleTimers.get(windowId)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      windows.uiScaleTimers.delete(windowId)
      const current = windows.windows.get(windowId)
      if (current === undefined || current.pendingUiScale === null) return
      const previousScale = current.uiScale
      const nextScale = current.pendingUiScale
      if (current.contentRect !== null && previousScale > 0 && previousScale !== nextScale) {
        // 缩放切换时壳层边距（侧栏宽 x、顶栏高 y、右下边距）按 nextScale / previousScale 等比缩放，
        // 剩余网页内容区（width / height）由窗口内边界扣除缩放后的壳层边距反向求得，绝不反向放大溢出窗口。
        const ratio = nextScale / previousScale
        const rect = current.contentRect
        const winBounds = current.host.window.getContentBounds()
        const prevRightMargin = Math.max(0, winBounds.width - (rect.x + rect.width))
        const prevBottomMargin = Math.max(0, winBounds.height - (rect.y + rect.height))
        const nextX = Math.max(0, Math.min(winBounds.width, Math.round(rect.x * ratio)))
        const nextY = Math.max(0, Math.min(winBounds.height, Math.round(rect.y * ratio)))
        const nextRight = Math.max(0, Math.round(prevRightMargin * ratio))
        const nextBottom = Math.max(0, Math.round(prevBottomMargin * ratio))
        current.contentRect = {
          x: nextX,
          y: nextY,
          width: Math.max(0, winBounds.width - nextX - nextRight),
          height: Math.max(0, winBounds.height - nextY - nextBottom),
        }
      }
      current.uiScale = nextScale
      current.pendingUiScale = null
      ctx.core.logger?.write(
        logRecord(
          {
            level: 'warn',
            subsystem: 'window.runtime',
            event: 'ui-scale.timeout',
            msg: '界面缩放切换未在 300ms 内收到新度量，已按窗口边界反推内容矩形落地',
            data: { scale },
          },
          { windowId },
        ),
      )
      windows.applyPlan(windowId)
      windows.broadcast(windowId)
    }, UI_SCALE_TIMEOUT_MS)
    timer.unref?.()
    windows.uiScaleTimers.set(windowId, timer)
  }
  windows.broadcastAll()
}

export function reapplyDefaultUserAgents(ctx: Context, hideClientToken: boolean): void {
  const host = ctx.sessionHost
  if (host?.electronSessions === undefined || host.partitions === undefined) return
  for (const [sessionId, electronSession] of host.electronSessions.entries()) {
    let session: { userAgent?: string } | null = null
    try {
      session = host.sessions.get(sessionId)
    } catch {
      session = null
    }
    if (session === null) continue
    if (typeof session.userAgent === 'string' && session.userAgent.trim() !== '') continue
    const native = host.partitions.getNativeUserAgent(sessionId)
    if (native === null) continue
    const applied = resolveSessionUserAgent(undefined, native, { hideClientToken })
    if (applied === '') continue
    electronSession.setUserAgent(applied)
    host.sessionRuntime?.get(sessionId)?.applyUserAgentForSession(sessionId, applied)
  }
}

export function reapplySpellcheck(ctx: Context, enabled: boolean): void {
  const host = ctx.sessionHost
  if (host?.electronSessions !== undefined) {
    for (const electronSession of host.electronSessions.values()) {
      ;(electronSession as { setSpellCheckerEnabled?: (value: boolean) => void }).setSpellCheckerEnabled?.(enabled)
    }
  }
  const windows = ctx.windowManager?.windows
  if (windows !== undefined) {
    for (const state of windows.values()) {
      ;(state.host as { setSpellcheckEnabled?: (value: boolean) => void } | undefined)?.setSpellcheckEnabled?.(enabled)
    }
  }
}
