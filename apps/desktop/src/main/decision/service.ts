/**
 * 决定服务：内核 + TTL 定时器 + 呈现绑定 + 跨重启持久化对账 + 终态审计。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §6、`docs/design/invariants.md` I19。
 */
import type { AuditLog, AuditTier, DecisionPort } from '@ginko/control-plane'
import { getCurrentCause, newRootCause } from '../event/cause'
import {
  GinkoError,
  type BrowserStore,
  type Clock,
  type DecisionAuditMeta,
  type DecisionListFilter,
  type PersistedDecisionRecord,
} from '@ginko/browser-core'
import type {
  Cause,
  DecisionInput,
  DecisionKind,
  DecisionRecord,
  DecisionResolution,
  DecisionView,
  ResolutionSummary,
} from '@ginko/desktop-contracts'
import { DECISION_TERMINAL_RECORD_LIMIT, DecisionKernel } from './kernel'

export type DecisionServiceOptions = {
  clock: Clock
  store?: BrowserStore
  audit?: AuditLog
  onChanged?: (windowId: string | null) => void
  onResolved?: (resolution: DecisionResolution, record: DecisionRecord) => void
  onAuditError?: (error: unknown) => void
}

export type DecisionBootReconcileResult = {
  rehydrated: number
  expiredOverdue: number
  expiredOrphaned: number
}

function stripPersistedMeta(record: PersistedDecisionRecord): DecisionRecord {
  const { hasContinuation: _hasCont, auditMeta: _auditMeta, ...pure } = record
  return pure
}

export class DecisionService implements DecisionPort {
  private readonly kernel: DecisionKernel
  private readonly clock: Clock
  private store?: BrowserStore
  private reconcilingBoot = false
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
    if (options.store !== undefined) {
      this.attachStore(options.store)
    }
  }

  /**
   * 绑定持久化 `BrowserStore` 并执行启动期跨重启恢复与 I19 终态对账：
   * 1. 回填最近终态决定记录（重启后 `get`/`resolve` 返回精确 `CONFIRMATION_EXPIRED`/`CONFIRMATION_ALREADY_CONSUMED` 而非 `NOT_FOUND`）；
   * 2. 已逾期的 `pending` 决定置 `expired` 并闭合审计链；
   * 3. 绑定进程内内存 `continuation` 闭包、因上次非正常退出残留的孤儿 `pending` 决定按 `I19` 置 `expired`（`reason: 'restart_orphaned'`）并闭合审计链；
   * 4. 未逾期且无内存闭包依赖的待决决定解绑旧窗口呈现（`presentation: null` 进入全局收件箱）并重挂剩余 TTL 定时器。
   */
  attachStore(store: BrowserStore): DecisionBootReconcileResult {
    if (this.store === store) {
      return { rehydrated: 0, expiredOverdue: 0, expiredOrphaned: 0 }
    }
    this.store = store
    let rehydrated = 0
    let expiredOverdue = 0
    let expiredOrphaned = 0

    const historical = store
      .listDecisions({ limit: DECISION_TERMINAL_RECORD_LIMIT })
      .filter((item) => item.state !== 'pending')
      .sort(
        (a, b) => a.createdAt - b.createdAt || (a.decisionId < b.decisionId ? -1 : a.decisionId > b.decisionId ? 1 : 0),
      )
    for (const item of historical) {
      this.kernel.hydrate(stripPersistedMeta(item))
    }

    const pendingOnDisk = store.listPendingDecisions()
    const now = this.clock.now()
    this.reconcilingBoot = true
    try {
      for (const persisted of pendingOnDisk) {
        if (persisted.auditMeta !== undefined) {
          this.auditContext.set(persisted.decisionId, {
            capability: persisted.auditMeta.capability,
            tier: persisted.auditMeta.tier as AuditTier,
            ...(persisted.auditMeta.intentAuditId !== undefined
              ? { intentAuditId: persisted.auditMeta.intentAuditId }
              : {}),
            ...(persisted.auditMeta.paramsRedacted !== undefined
              ? { paramsRedacted: persisted.auditMeta.paramsRedacted }
              : {}),
          })
        }
        const detached: DecisionRecord = { ...stripPersistedMeta(persisted), presentation: null }
        this.kernel.hydrate(detached)

        if (persisted.expiresAt <= now) {
          this.finishExpire(persisted.decisionId, 'expired')
          expiredOverdue += 1
          continue
        }
        if (persisted.hasContinuation === true) {
          this.finishExpire(persisted.decisionId, 'restart_orphaned')
          expiredOrphaned += 1
          continue
        }

        if (persisted.presentation !== null) {
          this.persistRecord(detached)
        }
        this.scheduleExpiryTimer(detached.decisionId, Math.max(0, detached.expiresAt - now))
        rehydrated += 1
      }
    } finally {
      this.reconcilingBoot = false
    }

    return { rehydrated, expiredOverdue, expiredOrphaned }
  }

  create(
    input: DecisionInput,
    continuation?: (resolution: DecisionResolution) => Promise<void> | void,
    audit?: { capability: string; tier: AuditTier; intentAuditId?: string; paramsRedacted?: Record<string, unknown> },
    cause?: Cause,
  ): DecisionRecord {
    const record = this.kernel.create(input, cause ?? getCurrentCause() ?? newRootCause())
    if (continuation !== undefined) this.continuations.set(record.decisionId, continuation)
    if (audit !== undefined) {
      this.auditContext.set(record.decisionId, audit)
      if (audit.intentAuditId !== undefined) {
        this.kernel.attachAudit(record.decisionId, { intentAuditId: audit.intentAuditId })
      }
    }
    this.persistRecord(this.kernel.get(record.decisionId) ?? record)
    this.scheduleExpiryTimer(record.decisionId, Math.max(0, record.expiresAt - record.createdAt))
    this.onChanged?.(record.scope.windowId ?? null)
    return this.kernel.get(record.decisionId) ?? record
  }

  get(decisionId: string): DecisionRecord | null {
    const inMemory = this.kernel.get(decisionId)
    if (inMemory !== null) return inMemory
    const fromStore = this.store?.getDecision(decisionId) ?? null
    return fromStore === null ? null : stripPersistedMeta(fromStore)
  }

  viewOf(decisionId: string): DecisionView | null {
    const view = this.kernel.viewOf(decisionId)
    if (view !== null) return view
    const stored = this.store?.getDecision(decisionId) ?? null
    if (stored === null) return null
    this.kernel.hydrate(stripPersistedMeta(stored))
    return this.kernel.viewOf(decisionId)
  }

  listPending(): DecisionRecord[] {
    return this.kernel.listPending()
  }

  /** 查询持久化决定记录（含跨重启终态历史）。 */
  listHistory(filter?: DecisionListFilter): DecisionRecord[] {
    if (this.store !== undefined) {
      return this.store.listDecisions(filter).map(stripPersistedMeta)
    }
    return this.kernel
      .listPending()
      .filter((record) => filter?.state === undefined || record.state === filter.state)
      .filter((record) => filter?.sessionId === undefined || record.scope.sessionId === filter.sessionId)
      .filter((record) => filter?.windowId === undefined || record.scope.windowId === filter.windowId)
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
    this.kernel.attachAudit(decisionId, { intentAuditId: context.intentAuditId })
    const current = this.kernel.get(decisionId)
    if (current !== null) this.persistRecord(current)
  }

  bindPresentation(decisionId: string, windowId: string, surfaceId: string): void {
    this.kernel.bindPresentation(decisionId, { windowId, surfaceId })
    const current = this.kernel.get(decisionId)
    if (current !== null) this.persistRecord(current)
    this.onChanged?.(windowId)
  }

  unbindPresentation(decisionId: string): void {
    const record = this.kernel.get(decisionId)
    // BR-DEC2：先捕获解绑前的呈现窗口 ID，避免 kernel.unbindPresentation 清空后再读恒为 undefined。
    const windowId = record?.presentation?.windowId ?? record?.scope.windowId ?? null
    this.kernel.unbindPresentation(decisionId)
    const after = this.kernel.get(decisionId)
    if (after !== null) this.persistRecord(after)
    this.onChanged?.(windowId)
  }

  getTraceId(decisionId: string): string | null {
    return this.kernel.traceIdOf(decisionId) ?? this.store?.getDecision(decisionId)?.cause.traceId ?? null
  }

  resolve(decisionId: string, actionId: string, reason?: string): DecisionResolution {
    this.ensureHydratedIfKnown(decisionId)
    this.expireIfDue(decisionId)
    const before = this.kernel.get(decisionId)
    const resolution = this.kernel.resolve(decisionId, actionId, reason)
    this.clearTimer(decisionId)
    this.emitTerminal(before, resolution)
    return resolution
  }

  cancel(decisionId: string, reason?: string): DecisionResolution {
    this.ensureHydratedIfKnown(decisionId)
    this.expireIfDue(decisionId)
    const before = this.kernel.get(decisionId)
    const resolution = this.kernel.cancel(decisionId, reason)
    this.clearTimer(decisionId)
    this.emitTerminal(before, resolution)
    return resolution
  }

  supersede(decisionId: string, reason = 'superseded'): DecisionResolution | null {
    this.ensureHydratedIfKnown(decisionId)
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
    if (reason === 'app_exit' && this.store !== undefined) {
      const now = this.clock.now()
      const resolutions: DecisionResolution[] = []
      for (const record of pending) {
        this.clearTimer(record.decisionId)
        if (!this.continuations.has(record.decisionId) && isSecurityKind(record.kind) && record.expiresAt > now) {
          this.kernel.unbindPresentation(record.decisionId)
          const updated = this.kernel.get(record.decisionId)
          if (updated !== null) this.persistRecord(updated)
          continue
        }
        const before = this.kernel.get(record.decisionId)
        const resolution = this.kernel.expire(record.decisionId, reason)
        if (resolution !== null) {
          this.emitTerminal(before, resolution)
          resolutions.push(resolution)
        }
      }
      return resolutions
    }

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
      if (isSecurityKind(record.kind)) {
        this.kernel.unbindPresentation(record.decisionId)
        const after = this.kernel.get(record.decisionId)
        if (after !== null) this.persistRecord(after)
        continue
      }
      try {
        this.cancel(record.decisionId, 'window_closed')
      } catch {
        // BR-DEC2：不可取消的 UI 决定也必须解绑已关闭窗口的呈现。
        this.kernel.unbindPresentation(record.decisionId)
        const after = this.kernel.get(record.decisionId)
        if (after !== null) this.persistRecord(after)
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
      const after = this.kernel.get(decisionId)
      if (after !== null) this.persistRecord(after)
    }
    this.onChanged?.(windowId)
  }

  private scheduleExpiryTimer(decisionId: string, delayMs: number): void {
    this.clearTimer(decisionId)
    const timer = setTimeout(() => {
      this.timers.delete(decisionId)
      this.finishExpire(decisionId, 'expired')
    }, delayMs)
    timer.unref?.()
    this.timers.set(decisionId, timer)
  }

  private ensureHydratedIfKnown(decisionId: string): void {
    if (this.kernel.get(decisionId) !== null || this.store === undefined) return
    const stored = this.store.getDecision(decisionId)
    if (stored !== null) this.kernel.hydrate(stripPersistedMeta(stored))
  }

  private persistRecord(record: DecisionRecord, fromPendingCas = false): void {
    if (this.store === undefined) return
    const ctx = this.auditContext.get(record.decisionId)
    const auditMeta: DecisionAuditMeta | undefined =
      record.state === 'pending' && ctx !== undefined
        ? {
            capability: ctx.capability,
            tier: ctx.tier,
            ...(ctx.intentAuditId !== undefined ? { intentAuditId: ctx.intentAuditId } : {}),
            ...(ctx.paramsRedacted !== undefined ? { paramsRedacted: ctx.paramsRedacted } : {}),
          }
        : undefined
    const persisted: PersistedDecisionRecord = {
      ...record,
      ...(record.state === 'pending' && this.continuations.has(record.decisionId) ? { hasContinuation: true } : {}),
      ...(auditMeta !== undefined ? { auditMeta } : {}),
    }
    if (fromPendingCas) {
      if (!this.store.transitionDecisionState(persisted, 'pending')) {
        this.store.upsertDecision(persisted)
      }
      this.store.pruneTerminalDecisions(DECISION_TERMINAL_RECORD_LIMIT)
      return
    }
    this.store.upsertDecision(persisted)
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
    const current = this.kernel.get(resolution.decisionId)
    const record = current ?? before
    const terminalAuditId = this.writeTerminalAudit(record, resolution)
    if (terminalAuditId !== null) {
      this.kernel.attachAudit(resolution.decisionId, { terminalAuditId })
    }
    const finalRecord = this.kernel.get(resolution.decisionId) ?? record
    const continuation = this.continuations.get(resolution.decisionId)
    this.continuations.delete(resolution.decisionId)
    this.auditContext.delete(resolution.decisionId)
    if (finalRecord !== null && finalRecord !== undefined) {
      this.persistRecord(finalRecord, true)
    }
    if (this.reconcilingBoot) return
    if (finalRecord !== null && finalRecord !== undefined) this.onResolved?.(resolution, finalRecord)
    else this.onResolved?.(resolution, before as DecisionRecord)
    if (continuation !== undefined) {
      try {
        void Promise.resolve(continuation(resolution)).catch(() => {})
      } catch {
        // BR-DEC2：隔离 continuation 同步抛错，避免中断 emitTerminal / expireAll 循环。
      }
    }
    this.onChanged?.(resolution.windowId ?? finalRecord?.scope.windowId ?? null)
  }

  private writeTerminalAudit(record: DecisionRecord | null, resolution: DecisionResolution): string | null {
    if (this.audit === undefined) return null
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
      return null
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
            ? resolution.reason === 'expired' ||
              resolution.reason === 'app_exit' ||
              resolution.reason === 'restart_orphaned'
              ? 'expired'
              : 'cancelled'
            : 'succeeded',
        traceId: record?.cause.traceId ?? null,
        callId: record?.cause.callId ?? null,
        decisionId: resolution.decisionId,
      })
      return intent.auditId
    } catch (error) {
      this.audit.markResultUnknown(intent.auditId, error instanceof Error ? error.message : String(error))
      this.onAuditError?.(error)
      return intent.auditId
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
