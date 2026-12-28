/**
 * 统一决定引擎（原 `apps/desktop/src/main/decision/{kernel,service}.ts` 迁入 `@ginko/control-plane`）：
 * 状态机 + CAS + TTL + 跨重启 SQLite 持久化对账 + I19 终态审计闭合，与 `ConfirmationService` 同属唯一 SQLite 审批层。
 */
import {
  GinkoError,
  newId,
  type BrowserStore,
  type Clock,
  type DecisionAuditMeta,
  type DecisionListFilter,
  type PersistedDecisionRecord,
} from '@ginko/browser-core'
import {
  SURFACE_DECISION_TTL_MS,
  type Cause,
  type DecisionInput,
  type DecisionKind,
  type DecisionPresentation,
  type DecisionRecord,
  type DecisionResolution,
  type DecisionState,
  type DecisionView,
  type ResolutionSummary,
} from '@ginko/desktop-contracts'
import type { AuditLog, AuditTier } from './audit-log'
import { ApprovalEngine } from './approval-engine'
import { getCurrentCause, newRootCause } from './cause'

export type DecisionKernelOptions = {
  clock: Clock
  newId?: () => string
  ttlMs?: number
}

const TERMINAL: ReadonlySet<DecisionState> = new Set(['resolved', 'cancelled', 'expired', 'superseded'])

/** 终态记录有界上限；pending 永不淘汰。 */
export const DECISION_TERMINAL_RECORD_LIMIT = 512

export class DecisionKernel {
  private readonly clock: Clock
  private readonly nextId: () => string
  private readonly ttlMs: number
  private readonly records = new Map<string, DecisionRecord>()
  private readonly terminal = new Map<string, DecisionState>()

  constructor(options: DecisionKernelOptions) {
    this.clock = options.clock
    this.nextId = options.newId ?? (() => newId('dec'))
    this.ttlMs = options.ttlMs ?? SURFACE_DECISION_TTL_MS
  }

  create(input: DecisionInput, cause: Cause): DecisionRecord {
    if (input.actions.length === 0) {
      throw new GinkoError('INVALID_INPUT', '决定必须至少有一个动作')
    }
    const now = this.clock.now()
    const decisionId = this.nextId()
    const kind: DecisionKind = input.kind ?? 'ui'
    const defaultAction = input.actions.find((action) => action.isDefault === true)
    const record: DecisionRecord = {
      decisionId,
      kind,
      scope: input.scope ?? {},
      state: 'pending',
      title: input.title,
      actions: input.actions,
      cancelable: input.cancelable !== false,
      presentation: null,
      audit: {},
      cause,
      createdAt: now,
      expiresAt: now + (input.timeoutMs ?? this.ttlMs),
      ...(input.message !== undefined ? { message: input.message } : {}),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(defaultAction !== undefined ? { defaultActionId: defaultAction.id } : {}),
      ...(input.actions.some((action) => action.requiresReason === true) ? { reasonRequired: true } : {}),
    }
    this.records.set(decisionId, record)
    return record
  }

  get(decisionId: string): DecisionRecord | null {
    return this.records.get(decisionId) ?? null
  }

  viewOf(decisionId: string): DecisionView | null {
    const record = this.records.get(decisionId)
    if (record === undefined) return null
    return toView(record)
  }

  listPending(): DecisionRecord[] {
    return [...this.records.values()].filter((record) => record.state === 'pending')
  }

  listPendingViews(): DecisionView[] {
    return this.listPending().map(toView)
  }

  bindPresentation(decisionId: string, presentation: DecisionPresentation): void {
    const record = this.requirePending(decisionId)
    record.presentation = presentation
  }

  unbindPresentation(decisionId: string): void {
    const record = this.records.get(decisionId)
    if (record === undefined || record.state !== 'pending') return
    record.presentation = null
  }

  resolve(decisionId: string, actionId: string, reason?: string): DecisionResolution {
    this.assertNotTerminal(decisionId)
    const record = this.requirePending(decisionId)
    this.assertNotExpired(record)
    const action = record.actions.find((item) => item.id === actionId)
    if (action === undefined) throw new GinkoError('INVALID_INPUT', `未知动作：${actionId}`)
    if (action.requiresReason === true && (reason === undefined || reason.trim() === '')) {
      throw new GinkoError('INVALID_INPUT', '该动作必须填写理由')
    }
    return this.finish(record, 'resolved', actionId, reason)
  }

  cancel(decisionId: string, reason = 'cancelled'): DecisionResolution {
    this.assertNotTerminal(decisionId)
    const record = this.requirePending(decisionId)
    if (!record.cancelable) {
      throw new GinkoError('INVALID_INPUT', '该决定必须从动作按钮回答，不能关闭取消')
    }
    return this.finish(record, 'cancelled', null, reason)
  }

  expire(decisionId: string, reason = 'expired'): DecisionResolution | null {
    const record = this.records.get(decisionId)
    if (record === undefined || record.state !== 'pending') return null
    return this.finish(record, 'expired', null, reason)
  }

  supersede(decisionId: string, reason = 'superseded'): DecisionResolution | null {
    const record = this.records.get(decisionId)
    if (record === undefined || record.state !== 'pending') return null
    return this.finish(record, 'superseded', null, reason)
  }

  expireAll(reason: string): DecisionResolution[] {
    const out: DecisionResolution[] = []
    for (const record of [...this.records.values()]) {
      if (record.state !== 'pending') continue
      out.push(this.finish(record, 'expired', null, reason))
    }
    return out
  }

  traceIdOf(decisionId: string): string | null {
    return this.records.get(decisionId)?.cause.traceId ?? null
  }

  attachAudit(decisionId: string, patch: { intentAuditId?: string; terminalAuditId?: string }): void {
    const record = this.records.get(decisionId)
    if (record === undefined) return
    record.audit = { ...record.audit, ...patch }
  }

  hydrate(record: DecisionRecord): void {
    const copy: DecisionRecord = {
      ...record,
      scope: { ...record.scope },
      actions: record.actions.map((action) => ({ ...action })),
      presentation: record.presentation === null ? null : { ...record.presentation },
      audit: { ...record.audit },
      cause: { ...record.cause },
      ...(record.resolution !== undefined ? { resolution: { ...record.resolution } } : {}),
    }
    this.records.set(copy.decisionId, copy)
    if (TERMINAL.has(copy.state)) {
      this.terminal.set(copy.decisionId, copy.state)
      if (this.terminal.size > DECISION_TERMINAL_RECORD_LIMIT) {
        const oldest = this.terminal.keys().next().value
        if (oldest !== undefined) this.terminal.delete(oldest)
      }
      this.evictTerminalRecords()
    } else {
      this.terminal.delete(copy.decisionId)
    }
  }

  private requirePending(decisionId: string): DecisionRecord {
    const record = this.records.get(decisionId)
    if (record === undefined) throw new GinkoError('NOT_FOUND', `决定不存在：${decisionId}`)
    if (record.state !== 'pending') this.throwTerminal(decisionId)
    return record
  }

  private assertNotExpired(record: DecisionRecord): void {
    if (record.expiresAt > this.clock.now()) return
    this.finish(record, 'expired', null, 'expired')
    throw new GinkoError('CONFIRMATION_EXPIRED', '该决定已过期')
  }

  private assertNotTerminal(decisionId: string): void {
    const state = this.terminal.get(decisionId) ?? this.records.get(decisionId)?.state
    if (state !== undefined && TERMINAL.has(state)) this.throwTerminal(decisionId, state)
  }

  private throwTerminal(decisionId: string, state?: DecisionState): never {
    const actual = state ?? this.terminal.get(decisionId)
    if (actual === 'expired') throw new GinkoError('CONFIRMATION_EXPIRED', '该决定已过期')
    throw new GinkoError('CONFIRMATION_ALREADY_CONSUMED', '该决定已结束，不能重复消费')
  }

  private finish(
    record: DecisionRecord,
    state: Exclude<DecisionState, 'pending'>,
    actionId: string | null,
    reason?: string,
  ): DecisionResolution {
    const now = this.clock.now()
    const resolution: DecisionResolution = {
      decisionId: record.decisionId,
      actionId,
      at: now,
      ...(reason !== undefined ? { reason } : {}),
      ...(record.presentation?.windowId !== undefined ? { windowId: record.presentation.windowId } : {}),
      ...(record.presentation?.surfaceId !== undefined ? { surfaceId: record.presentation.surfaceId } : {}),
    }
    record.state = state
    record.resolvedAt = now
    record.resolution = resolution
    record.presentation = null
    this.terminal.set(record.decisionId, state)
    if (this.terminal.size > DECISION_TERMINAL_RECORD_LIMIT) {
      const oldest = this.terminal.keys().next().value
      if (oldest !== undefined) this.terminal.delete(oldest)
    }
    this.evictTerminalRecords()
    return resolution
  }

  private evictTerminalRecords(): void {
    const overflow =
      [...this.records.values()].filter((record) => TERMINAL.has(record.state)).length - DECISION_TERMINAL_RECORD_LIMIT
    if (overflow <= 0) return
    let removed = 0
    for (const [id, record] of this.records) {
      if (!TERMINAL.has(record.state)) continue
      this.records.delete(id)
      removed += 1
      if (removed >= overflow) break
    }
  }
}

function toView(record: DecisionRecord): DecisionView {
  return {
    decisionId: record.decisionId,
    kind: record.kind,
    title: record.title,
    actions: record.actions,
    expiresAt: record.expiresAt,
    cancelable: record.cancelable,
    state: record.state,
    ...(record.message !== undefined ? { message: record.message } : {}),
    ...(record.detail !== undefined ? { detail: record.detail } : {}),
  }
}

export type DecisionServiceOptions = {
  clock: Clock
  store?: BrowserStore
  audit?: AuditLog
  onChanged?: (windowId: string | null) => void
  onResolved?: (resolution: DecisionResolution, record: DecisionRecord) => void
  onAuditError?: (error: unknown) => void
  /** 审计终态失败（result_unknown）时联动 ControlGate 熔断器。 */
  onResultUnknown?: (info: { clientId: string; tabId?: string | null; capability: string; reason: string }) => void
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

export function isSecurityKind(kind: DecisionKind): boolean {
  return kind === 'security' || kind === 'grant' || kind === 'gate'
}

export class DecisionService {
  private readonly kernel: DecisionKernel
  private readonly clock: Clock
  private store?: BrowserStore
  private approvalEngine?: ApprovalEngine
  private reconcilingBoot = false
  private readonly audit?: AuditLog
  private readonly onChanged?: (windowId: string | null) => void
  private readonly onResolved?: (resolution: DecisionResolution, record: DecisionRecord) => void
  private readonly onAuditError?: (error: unknown) => void
  private onResultUnknown?: DecisionServiceOptions['onResultUnknown']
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
    if (options.onResultUnknown !== undefined) this.onResultUnknown = options.onResultUnknown
    if (options.store !== undefined) {
      this.attachStore(options.store)
    }
  }

  /** 挂载 result_unknown 熔断回调（供容器装配期在 ControlGate 构建后接线）。 */
  setOnResultUnknown(
    handler: (info: { clientId: string; tabId?: string | null; capability: string; reason: string }) => void,
  ): void {
    this.onResultUnknown = handler
  }

  attachStore(store: BrowserStore): DecisionBootReconcileResult {
    if (this.store === store) {
      return { rehydrated: 0, expiredOverdue: 0, expiredOrphaned: 0 }
    }
    this.store = store
    this.approvalEngine = new ApprovalEngine({ store, clock: this.clock })
    let rehydrated = 0
    let expiredOverdue = 0
    let expiredOrphaned = 0

    // 先把挂载前已在内存创建的 pending 决定同步落库，确保后续严格 CAS 命中同一行
    for (const memPending of this.kernel.listPending()) {
      if (store.getDecision(memPending.decisionId) === null) {
        this.persistRecord(memPending)
      }
    }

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
    if (!decisionId.startsWith('dec_')) {
      throw new GinkoError('INVALID_INPUT', 'ui_resolveDecision 只接受决定 id')
    }
    this.ensureHydratedIfKnown(decisionId)
    this.expireIfDue(decisionId)
    const before = this.kernel.get(decisionId)
    if (before === null) throw new GinkoError('NOT_FOUND', `决定不存在：${decisionId}`)
    if (before.state !== 'pending') {
      throw new GinkoError(
        before.state === 'expired' ? 'CONFIRMATION_EXPIRED' : 'CONFIRMATION_ALREADY_CONSUMED',
        before.state === 'expired' ? '该决定已过期' : '该决定已结束，不能重复消费',
      )
    }
    const action = before.actions.find((item) => item.id === actionId)
    if (action === undefined) throw new GinkoError('INVALID_INPUT', `未知动作：${actionId}`)
    if (action.requiresReason === true && (reason === undefined || reason.trim() === '')) {
      throw new GinkoError('INVALID_INPUT', '该动作必须填写理由')
    }
    this.claimTerminalInStoreOrThrow(before, 'resolved', actionId, reason)
    const resolution = this.kernel.resolve(decisionId, actionId, reason)
    this.clearTimer(decisionId)
    this.emitTerminal(before, resolution)
    return resolution
  }

  cancel(decisionId: string, reason?: string): DecisionResolution {
    this.ensureHydratedIfKnown(decisionId)
    this.expireIfDue(decisionId)
    const before = this.kernel.get(decisionId)
    if (before === null) throw new GinkoError('NOT_FOUND', `决定不存在：${decisionId}`)
    if (before.state !== 'pending') {
      throw new GinkoError(
        before.state === 'expired' ? 'CONFIRMATION_EXPIRED' : 'CONFIRMATION_ALREADY_CONSUMED',
        before.state === 'expired' ? '该决定已过期' : '该决定已结束，不能重复消费',
      )
    }
    if (!before.cancelable) {
      throw new GinkoError('INVALID_INPUT', '该决定必须从动作按钮回答，不能关闭取消')
    }
    this.claimTerminalInStoreOrThrow(before, 'cancelled', null, reason ?? 'cancelled')
    const resolution = this.kernel.cancel(decisionId, reason)
    this.clearTimer(decisionId)
    this.emitTerminal(before, resolution)
    return resolution
  }

  supersede(decisionId: string, reason = 'superseded'): DecisionResolution | null {
    this.ensureHydratedIfKnown(decisionId)
    const before = this.kernel.get(decisionId)
    if (before === null || before.state !== 'pending') return null
    if (!this.tryClaimTerminalInStore(before, 'superseded', null, reason)) return null
    const resolution = this.kernel.supersede(decisionId, reason)
    if (resolution === null) return null
    this.clearTimer(decisionId)
    this.emitTerminal(before, resolution)
    return resolution
  }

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
        if (before === null || !this.tryClaimTerminalInStore(before, 'expired', null, reason)) continue
        const resolution = this.kernel.expire(record.decisionId, reason)
        if (resolution !== null) {
          this.emitTerminal(before, resolution)
          resolutions.push(resolution)
        }
      }
      return resolutions
    }

    const resolutions: DecisionResolution[] = []
    for (const record of pending) {
      this.clearTimer(record.decisionId)
      const before = this.kernel.get(record.decisionId)
      if (before === null || !this.tryClaimTerminalInStore(before, 'expired', null, reason)) continue
      const resolution = this.kernel.expire(record.decisionId, reason)
      if (resolution !== null) {
        this.emitTerminal(before, resolution)
        resolutions.push(resolution)
      }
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
        this.kernel.unbindPresentation(record.decisionId)
        const after = this.kernel.get(record.decisionId)
        if (after !== null) this.persistRecord(after)
      }
    }
    this.onChanged?.(null)
  }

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

  private buildPersisted(record: DecisionRecord): PersistedDecisionRecord {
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
    return {
      ...record,
      ...(record.state === 'pending' && this.continuations.has(record.decisionId) ? { hasContinuation: true } : {}),
      ...(auditMeta !== undefined ? { auditMeta } : {}),
    }
  }

  private buildTerminalCandidate(
    before: DecisionRecord,
    state: Exclude<DecisionState, 'pending'>,
    actionId: string | null,
    reason?: string,
  ): PersistedDecisionRecord {
    const now = this.clock.now()
    const resolution: DecisionResolution = {
      decisionId: before.decisionId,
      actionId,
      at: now,
      ...(reason !== undefined ? { reason } : {}),
      ...(before.presentation?.windowId !== undefined ? { windowId: before.presentation.windowId } : {}),
      ...(before.presentation?.surfaceId !== undefined ? { surfaceId: before.presentation.surfaceId } : {}),
    }
    return {
      ...before,
      state,
      resolvedAt: now,
      resolution,
      presentation: null,
    }
  }

  private claimTerminalInStoreOrThrow(
    before: DecisionRecord,
    state: Exclude<DecisionState, 'pending'>,
    actionId: string | null,
    reason?: string,
  ): void {
    if (this.store === undefined || this.approvalEngine === undefined) return
    const candidate = this.buildTerminalCandidate(before, state, actionId, reason)
    if (this.approvalEngine.tryTransitionDecision(candidate, 'pending')) return
    const latest = this.store.getDecision(before.decisionId)
    if (latest !== null) this.kernel.hydrate(stripPersistedMeta(latest))
    if (latest?.state === 'expired') {
      throw new GinkoError('CONFIRMATION_EXPIRED', '该决定已过期')
    }
    throw new GinkoError('CONFIRMATION_ALREADY_CONSUMED', '该决定已结束，不能重复消费')
  }

  private tryClaimTerminalInStore(
    before: DecisionRecord,
    state: Exclude<DecisionState, 'pending'>,
    actionId: string | null,
    reason?: string,
  ): boolean {
    if (this.store === undefined || this.approvalEngine === undefined) return true
    const candidate = this.buildTerminalCandidate(before, state, actionId, reason)
    if (this.approvalEngine.tryTransitionDecision(candidate, 'pending')) return true
    const latest = this.store.getDecision(before.decisionId)
    if (latest !== null) this.kernel.hydrate(stripPersistedMeta(latest))
    return false
  }

  private persistRecord(record: DecisionRecord, terminalMetadataOnly = false): void {
    if (this.store === undefined) return
    const persisted = this.buildPersisted(record)
    if (terminalMetadataOnly) {
      // 终态已由严格的 SQLite CAS（pending -> terminal）独占赢得；此处仅回写 terminalAuditId 并淘汰超限历史，绝不退化为覆盖 pending 的 upsert。
      this.store.transitionDecisionState(persisted, record.state)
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
    if (before === null || before.state !== 'pending') return
    if (!this.tryClaimTerminalInStore(before, 'expired', null, reason)) return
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
        // 隔离 continuation 同步抛错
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
      const reason = error instanceof Error ? error.message : String(error)
      this.audit.markResultUnknown(intent.auditId, reason)
      try {
        this.onResultUnknown?.({
          clientId: '*',
          tabId: record?.scope.tabId ?? null,
          capability: `${capability}.confirmed`,
          reason,
        })
      } catch {
        // 熔断回调异常不影响审计错误上报
      }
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
