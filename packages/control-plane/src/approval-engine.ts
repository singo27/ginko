/**
 * 唯一 SQLite 审批引擎内核（`approvals` 表）：
 * 为 `ConfirmationService` 与 `DecisionService` 提供统一的 SQLite CAS 状态迁移原语、
 * 联合查询面、过期清扫与启动对账，杜绝双表双状态机分裂与 CAS 失败退化 upsert 重放漏洞。
 */
import {
  GinkoError,
  type ApprovalCategory,
  type ApprovalListFilter,
  type ApprovalRecord,
  type ApprovalStatus,
  type BrowserStore,
  type Clock,
  type ConfirmationRecord,
  type ConfirmationStatus,
  type PersistedDecisionRecord,
} from '@ginko/browser-core'
import type { DecisionState } from '@ginko/desktop-contracts'

export type ApprovalEngineOptions = {
  store: BrowserStore
  clock: Clock
}

/**
 * 严格 SQLite 审批引擎原语：所有状态迁移只走条件 CAS（`UPDATE approvals ... WHERE id = ? AND category = ? AND status = ?`），
 * 绝不退化为无条件覆盖写或 upsert。
 */
export class ApprovalEngine {
  private readonly store: BrowserStore
  private readonly clock: Clock

  constructor(options: ApprovalEngineOptions) {
    this.store = options.store
    this.clock = options.clock
  }

  get(id: string): ApprovalRecord | null {
    return this.store.getApproval(id)
  }

  listPending(filter?: { category?: ApprovalCategory; clientId?: string }): ApprovalRecord[] {
    return this.store.listPendingApprovals(filter)
  }

  list(filter?: ApprovalListFilter): ApprovalRecord[] {
    return this.store.listApprovals(filter)
  }

  listConsuming(category?: ApprovalCategory): ApprovalRecord[] {
    return this.store.listConsumingApprovals(category)
  }

  /**
   * 确认卡严格 CAS 迁移：失败时按库内权威状态抛 `CONFIRMATION_EXPIRED` 或 `CONFIRMATION_ALREADY_CONSUMED`。
   */
  transitionConfirmationOrThrow(record: ConfirmationRecord, expectedStatus: ConfirmationStatus): void {
    if (this.store.transitionConfirmationStatus(record, expectedStatus)) return
    const latest = this.store.getConfirmation(record.id)
    if (latest === null) {
      throw new GinkoError('NOT_FOUND', `确认卡不存在：${record.id}`)
    }
    if (latest.status === 'expired' || latest.status === 'superseded') {
      throw new GinkoError('CONFIRMATION_EXPIRED', '确认卡已过期 / 失效')
    }
    throw new GinkoError('CONFIRMATION_ALREADY_CONSUMED', `确认卡状态已变更（当前：${latest.status}），禁止重复消费`)
  }

  /**
   * 决定记录严格 CAS 迁移：仅当库内当前状态等于 `expectedState` 时落盘，返回是否赢得 CAS。
   */
  tryTransitionDecision(record: PersistedDecisionRecord, expectedState: DecisionState): boolean {
    return this.store.transitionDecisionState(record, expectedState)
  }

  /**
   * 决定记录严格 CAS 迁移：失败时返回库内权威记录并抛 `CONFIRMATION_EXPIRED` / `CONFIRMATION_ALREADY_CONSUMED`。
   */
  transitionDecisionOrThrow(record: PersistedDecisionRecord, expectedState: DecisionState): void {
    if (this.store.transitionDecisionState(record, expectedState)) return
    const latest = this.store.getDecision(record.decisionId)
    if (latest === null) {
      throw new GinkoError('NOT_FOUND', `决定不存在：${record.decisionId}`)
    }
    if (latest.state === 'expired') {
      throw new GinkoError('CONFIRMATION_EXPIRED', '该决定已过期')
    }
    throw new GinkoError('CONFIRMATION_ALREADY_CONSUMED', '该决定已结束，不能重复消费')
  }

  /**
   * 通用审批记录严格 CAS 迁移（供统一审批工作流直接调用）。
   */
  transitionApprovalStatus(record: ApprovalRecord, expectedStatus: ApprovalStatus): boolean {
    return this.store.transitionApprovalStatus(record, expectedStatus)
  }

  expireOverdue(now: number = this.clock.now()): number {
    return this.store.expireApprovals(now)
  }

  pruneTerminal(category: ApprovalCategory, maxTerminalRecords: number): number {
    return this.store.pruneTerminalApprovals(category, maxTerminalRecords)
  }
}
