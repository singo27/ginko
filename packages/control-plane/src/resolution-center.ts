/**
 * 统一人工裁决门面：确认卡（落库）与瞬态决定（内存）按 ID 前缀路由。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §6.4。
 * M1 不改 SQLite DDL。
 */
import { GinkoError } from '@ginko/browser-core'
import type { DecisionResolution, ResolutionSummary } from '@ginko/desktop-contracts'
import type { ConfirmationService } from './confirmations'

export type DecisionPort = {
  getTraceId(decisionId: string): string | null
  resolve(decisionId: string, actionId: string, reason?: string): DecisionResolution
  cancel(decisionId: string, reason?: string): DecisionResolution
  expireAll(reason: string): DecisionResolution[]
  listPendingSummaries(): ResolutionSummary[]
}

export type ResolutionCenterOptions = {
  confirmations: ConfirmationService
  decisions: DecisionPort
}

function isDecisionId(id: string): boolean {
  return id.startsWith('dec_')
}

/** 统一 ID 路由、跨轮次 traceId 继承、退出 expireAll。 */
export class ResolutionCenter {
  private readonly confirmations: ConfirmationService
  private readonly decisions: DecisionPort

  constructor(options: ResolutionCenterOptions) {
    this.confirmations = options.confirmations
    this.decisions = options.decisions
  }

  traceIdOf(id: string): string | null {
    if (isDecisionId(id)) return this.decisions.getTraceId(id)
    return this.confirmations.traceIdOf(id) ?? null
  }

  resolveDecision(decisionId: string, actionId: string, reason?: string): DecisionResolution {
    if (!isDecisionId(decisionId)) {
      throw new GinkoError('INVALID_INPUT', 'ui_resolveDecision 只接受决定 id')
    }
    return this.decisions.resolve(decisionId, actionId, reason)
  }

  expireAll(reason: string): DecisionResolution[] {
    return this.decisions.expireAll(reason)
  }

  pendingSummaries(): ResolutionSummary[] {
    const cards: ResolutionSummary[] = this.confirmations.listPending().map((record) => ({
      id: record.id,
      kind: 'confirmation' as const,
      state: record.status,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      ...(this.confirmations.traceIdOf(record.id) !== undefined
        ? { traceId: this.confirmations.traceIdOf(record.id) }
        : {}),
    }))
    return [...cards, ...this.decisions.listPendingSummaries()]
  }

  pendingCount(): number {
    return this.pendingSummaries().length
  }
}
