/**
 * 决定服务：内核 + TTL 定时器 + 呈现绑定 + 终态审计。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §6。
 */
import type { AuditLog, AuditTier, DecisionPort } from '@ginko/control-plane'
import { getCurrentCause, newRootCause } from '../event/cause'
import { GinkoError, type Clock } from '@ginko/browser-core'
import type {
  Cause,
  DecisionInput,
  DecisionKind,
  DecisionRecord,
  DecisionResolution,
  DecisionView,
  ResolutionSummary,
} from '@ginko/contracts'
import { DecisionKernel } from './kernel'

export type DecisionServiceOptions = {
  clock: Clock
  audit?: AuditLog
  onChanged?: (windowId: string | null) => void
  onResolved?: (resolution: DecisionResolution, record: DecisionRecord) => void
  onAuditError?: (error: unknown) => void
}

export class DecisionService implements DecisionPort {
  private readonly kernel: DecisionKernel
  private readonly clock: Clock
  private readonly audit?: AuditLog
  private readonly onChanged?: (windowId: string | null) => void
  private readonly onResolved?: (resolution: DecisionResolution, record: DecisionRecord) => void
  private readonly onAuditError?: (error: unknown) => void
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly continuations = new Map<string, (resolution: DecisionResolution) => Promise<void> | void>()
  private readonly auditContext = new Map<
    string,
    { capability: string; tier: AuditTier; intentAuditId?: string; paramsRedacted?: Record<string, unknown> }
  >()

  constructor(options: DecisionServiceOptions) {
    this.clock = options.clock
    this.kernel = new DecisionKernel({ clock: options.clock })
    if (options.audit !== undefined) this.audit = options.audit
    if (options.onChanged !== undefined) this.onChanged = options.onChanged
    if (options.onResolved !== undefined) this.onResolved = options.onResolved
    if (options.onAuditError !== undefined) this.onAuditError = options.onAuditError
  }

  create(
    input: DecisionInput,
    continuation?: (resolution: DecisionResolution) => Promise<void> | void,
    audit?: { capability: string; tier: AuditTier; intentAuditId?: string; paramsRedacted?: Record<string, unknown> },
    cause?: Cause,
  ): DecisionRecord {
    const record = this.kernel.create(input, cause ?? getCurrentCause() ?? newRootCause())
    if (continuation !== undefined) this.continuations.set(record.decisionId, continuation)
    if (audit !== undefined) this.auditContext.set(record.decisionId, audit)
    const delay = Math.max(0, record.expiresAt - record.createdAt)
    const timer = setTimeout(() => {
      this.timers.delete(record.decisionId)
      this.finishExpire(record.decisionId, 'expired')
    }, delay)
    timer.unref?.()
    this.timers.set(record.decisionId, timer)
    this.onChanged?.(record.scope.windowId ?? null)
    return record
  }

  get(decisionId: string): DecisionRecord | null {
    return this.kernel.get(decisionId)
  }

  viewOf(decisionId: string): DecisionView | null {
    return this.kernel.viewOf(decisionId)
  }

  listPending(): DecisionRecord[] {
    return this.kernel.listPending()
  }

  listPendingViewsForWindow(windowId: string): DecisionView[] {
    return this.kernel
      .listPending()
      .filter((record) => record.presentation?.windowId === windowId || record.scope.windowId === windowId)
      .map((record) => this.kernel.viewOf(record.decisionId))
      .filter((view): view is DecisionView => view !== null)
  }

  attachIntent(decisionId: string, context: { intentAuditId: string; capability: string; tier: AuditTier }): void {
    const existing = this.auditContext.get(decisionId)
    this.auditContext.set(decisionId, {
      capability: existing?.capability ?? context.capability,
      tier: existing?.tier ?? context.tier,
      intentAuditId: context.intentAuditId,
      ...(existing?.paramsRedacted !== undefined ? { paramsRedacted: existing.paramsRedacted } : {}),
    })
  }

  bindPresentation(decisionId: string, windowId: string, surfaceId: string): void {
    this.kernel.bindPresentation(decisionId, { windowId, surfaceId })
    this.onChanged?.(windowId)
  }

  unbindPresentation(decisionId: string): void {
    const record = this.kernel.get(decisionId)
    // BR-DEC2：先捕获解绑前的呈现窗口 ID，避免 kernel.unbindPresentation 清空后再读恒为 undefined。
    const windowId = record?.presentation?.windowId ?? record?.scope.windowId ?? null
    this.kernel.unbindPresentation(decisionId)
    this.onChanged?.(windowId)
  }

  getTraceId(decisionId: string): string | null {
    return this.kernel.traceIdOf(decisionId)
  }

  resolve(decisionId: string, actionId: string, reason?: string): DecisionResolution {
    this.expireIfDue(decisionId)
    const before = this.kernel.get(decisionId)
    const resolution = this.kernel.resolve(decisionId, actionId, reason)
    this.clearTimer(decisionId)
    this.emitTerminal(before, resolution)
    return resolution
  }

  cancel(decisionId: string, reason?: string): DecisionResolution {
    this.expireIfDue(decisionId)
    const before = this.kernel.get(decisionId)
    const resolution = this.kernel.cancel(decisionId, reason)
    this.clearTimer(decisionId)
    this.emitTerminal(before, resolution)
    return resolution
  }

  supersede(decisionId: string, reason = 'superseded'): DecisionResolution | null {
    const before = this.kernel.get(decisionId)
    const resolution = this.kernel.supersede(decisionId, reason)
    if (resolution === null) return null
    this.clearTimer(decisionId)
    this.emitTerminal(before, resolution)
    return resolution
  }

  /** 按标签 / 会话作用域批量取代未决决定（如删会话、关标签或顶层导航时，window-and-surface.md §6）。 */
  supersedeByScope(filter: { tabId?: string; sessionId?: string }, reason = 'superseded'): DecisionResolution[] {
    if (filter.tabId === undefined && filter.sessionId === undefined) return []
    const out: DecisionResolution[] = []
    for (const record of this.kernel.listPending()) {
      if (filter.tabId !== undefined && record.scope.tabId !== filter.tabId) continue
      if (filter.sessionId !== undefined && record.scope.sessionId !== filter.sessionId) continue
      const resolution = this.supersede(record.decisionId, reason)
      if (resolution !== null) out.push(resolution)
    }
    return out
  }

  expireAll(reason: string): DecisionResolution[] {
    const pending = this.kernel.listPending()
    const resolutions = this.kernel.expireAll(reason)
    for (const record of pending) this.clearTimer(record.decisionId)
    for (let index = 0; index < resolutions.length; index += 1) {
      const resolution = resolutions[index]
      const record = pending[index]
      if (resolution !== undefined) this.emitTerminal(record ?? null, resolution)
    }
    return resolutions
  }

  listPendingSummaries(): ResolutionSummary[] {
    return this.kernel.listPending().map((record) => ({
      id: record.decisionId,
      kind: 'decision' as const,
      state: record.state,
      title: record.title,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      traceId: record.cause.traceId,
    }))
  }

  /**
   * 窗口关闭：安全类决定解绑呈现、保留 pending；纯 UI 决定取消。
   */
  onWindowClosed(windowId: string): void {
    for (const record of this.kernel.listPending()) {
      if (record.presentation?.windowId !== windowId && record.scope.windowId !== windowId) continue
      if (record.kind === 'security' || record.kind === 'grant' || record.kind === 'gate') {
        this.kernel.unbindPresentation(record.decisionId)
        continue
      }
      try {
        this.cancel(record.decisionId, 'window_closed')
      } catch {
        // BR-DEC2：不可取消的 UI 决定也必须解绑已关闭窗口的呈现。
        this.kernel.unbindPresentation(record.decisionId)
      }
    }
    // 窗口已销毁，通知全部存活窗口（null）刷新收件箱/决定状态。
    this.onChanged?.(null)
  }

  /** overlay 崩溃：drop 浮层的 UI 决定转无呈现 pending，安全决定保留。 */
  onOverlayCrashed(windowId: string, dropDecisionIds: string[]): void {
    for (const decisionId of dropDecisionIds) {
      const record = this.kernel.get(decisionId)
      if (record === null || record.state !== 'pending') continue
      this.kernel.unbindPresentation(decisionId)
    }
    this.onChanged?.(windowId)
  }

  private expireIfDue(decisionId: string): void {
    const record = this.kernel.get(decisionId)
    if (record === null || record.state !== 'pending' || record.expiresAt > this.clock.now()) return
    this.finishExpire(decisionId, 'expired')
    throw new GinkoError('CONFIRMATION_EXPIRED', '该决定已过期')
  }

  private finishExpire(decisionId: string, reason: string): void {
    const before = this.kernel.get(decisionId)
    const resolution = this.kernel.expire(decisionId, reason)
    if (resolution === null) return
    this.clearTimer(decisionId)
    this.emitTerminal(before, resolution)
  }

  private emitTerminal(before: DecisionRecord | null, resolution: DecisionResolution): void {
    const record = before ?? this.kernel.get(resolution.decisionId)
    this.writeTerminalAudit(record, resolution)
    const continuation = this.continuations.get(resolution.decisionId)
    this.continuations.delete(resolution.decisionId)
    this.auditContext.delete(resolution.decisionId)
    if (record !== null && record !== undefined) this.onResolved?.(resolution, record)
    else this.onResolved?.(resolution, before as DecisionRecord)
    if (continuation !== undefined) {
      try {
        void Promise.resolve(continuation(resolution)).catch(() => {})
      } catch {
        // BR-DEC2：隔离 continuation 同步抛错，避免中断 emitTerminal / expireAll 循环。
      }
    }
    this.onChanged?.(resolution.windowId ?? record?.scope.windowId ?? null)
  }

  private writeTerminalAudit(record: DecisionRecord | null, resolution: DecisionResolution): void {
    if (this.audit === undefined) return
    const ctx = this.auditContext.get(resolution.decisionId)
    const capability = ctx?.capability ?? 'decision'
    const tier = ctx?.tier ?? 'human-only'
    const actionId = resolution.actionId ?? resolution.reason ?? 'cancelled'
    let intent: { auditId: string } | null = null
    try {
      intent = this.audit.appendIntent({
        clientId: 'human',
        capability: `${capability}.confirmed`,
        tier,
        paramsRedacted: {
          decisionId: resolution.decisionId,
          actionId,
          ...(ctx?.paramsRedacted ?? {}),
        },
        authBasis: 'human',
        traceId: record?.cause.traceId ?? null,
        callId: record?.cause.callId ?? null,
        decisionId: resolution.decisionId,
        ...(ctx?.intentAuditId !== undefined ? { extra: { originAuditId: ctx.intentAuditId } } : {}),
      })
    } catch (error) {
      this.onAuditError?.(error)
      return
    }
    try {
      this.audit.appendResult({
        originAuditId: intent.auditId,
        clientId: 'human',
        capability: `${capability}.confirmed`,
        tier,
        resultCode: 'OK',
        resultState:
          resolution.actionId === null
            ? resolution.reason === 'expired' || resolution.reason === 'app_exit'
              ? 'expired'
              : 'cancelled'
            : 'succeeded',
        traceId: record?.cause.traceId ?? null,
        callId: record?.cause.callId ?? null,
        decisionId: resolution.decisionId,
      })
    } catch (error) {
      this.audit.markResultUnknown(intent.auditId, error instanceof Error ? error.message : String(error))
      this.onAuditError?.(error)
    }
  }

  private clearTimer(decisionId: string): void {
    const timer = this.timers.get(decisionId)
    if (timer !== undefined) clearTimeout(timer)
    this.timers.delete(decisionId)
  }
}

export function isSecurityKind(kind: DecisionKind): boolean {
  return kind === 'security' || kind === 'grant' || kind === 'gate'
}
