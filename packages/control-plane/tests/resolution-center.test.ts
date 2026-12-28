import { describe, expect, it } from 'vitest'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type { DecisionResolution, ResolutionSummary } from '@ginko/desktop-contracts'
import { ConfirmationService } from '../src/confirmations'
import { GrantService } from '../src/grants'
import { ResolutionCenter, type DecisionPort } from '../src/resolution-center'

function makeCenter() {
  const clock = new ManualClock(1_000)
  const store = new MemoryBrowserStore()
  const grants = new GrantService({ store, clock })
  const confirmations = new ConfirmationService({ store, clock, grants })
  const traces = new Map<string, string>()
  const decisions: DecisionPort = {
    getTraceId: (id) => traces.get(id) ?? null,
    resolve: (id, actionId) => ({ decisionId: id, actionId, at: clock.now() }),
    cancel: (id) => ({ decisionId: id, actionId: null, at: clock.now(), reason: 'cancelled' }),
    expireAll: (reason) => {
      const out: DecisionResolution[] = []
      for (const id of traces.keys()) out.push({ decisionId: id, actionId: null, at: clock.now(), reason })
      return out
    },
    listPendingSummaries: () => {
      const out: ResolutionSummary[] = []
      for (const [id, traceId] of traces) {
        out.push({ id, kind: 'decision', state: 'pending', createdAt: 1, expiresAt: 2, traceId })
      }
      return out
    },
  }
  traces.set('dec_aaaaaaaaaaaaaaaaaaaaaaaaaa', 'call_decision_root')
  const created = confirmations.create({
    clientId: 'harness:one',
    clientDisplayName: 'Harness',
    capability: 'page_act',
    tier: 'act',
    description: '填表',
    args: { tabId: 'tab_1', kind: 'fill', ref: 'n1', value: 'x' },
    target: { sessionId: 'ses_1', tabId: 'tab_1' },
    originAuditId: 'aud_1',
    traceId: 'call_card_root',
  })
  const center = new ResolutionCenter({ confirmations, decisions })
  return { center, confirmationId: created.record.id }
}

describe('ResolutionCenter', () => {
  it('按 id 前缀路由 traceId', () => {
    const { center, confirmationId } = makeCenter()
    expect(center.traceIdOf(confirmationId)).toBe('call_card_root')
    expect(center.traceIdOf('dec_aaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe('call_decision_root')
  })

  it('expireAll 只走决定端口', () => {
    const { center } = makeCenter()
    const expired = center.expireAll('app_exit')
    expect(expired).toHaveLength(1)
    expect(expired[0]?.reason).toBe('app_exit')
  })
})
