/**
 * 决定内核：状态机 + CAS + TTL + traceId 锚定（纯内存，无 Electron）。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §6。
 */
import { GinkoError, newId, type Clock } from '@ginko/browser-core'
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
} from '@ginko/desktop-contracts'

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

  /** 从持久化存储恢复单条决定记录（含 pending 与终态历史）。 */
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
