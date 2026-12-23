/**
 * `DecisionStore`（决定跨重启持久化端口）内存实现契约测试。
 */
import { describe, expect, it } from 'vitest'
import { GinkoError } from '../src/errors'
import { MemoryBrowserStore } from '../src/store/memory-store'
import type { PersistedDecisionRecord } from '../src/store/types'

const NOW = 1_700_000_000_000

function makeDecision(decisionId: string, overrides: Partial<PersistedDecisionRecord> = {}): PersistedDecisionRecord {
  return {
    decisionId,
    kind: 'security',
    scope: { sessionId: 'ses_a', windowId: 'win_1' },
    state: 'pending',
    title: '站点请求摄像头权限',
    message: 'https://example.com 请求使用摄像头',
    detail: '默认拒绝，仅在信任该站点时放行',
    actions: [
      { id: 'allow', label: '允许', tone: 'primary' },
      { id: 'deny', label: '拒绝', tone: 'danger', isDefault: true },
    ],
    defaultActionId: 'deny',
    cancelable: true,
    presentation: null,
    audit: { intentAuditId: `aud_${decisionId}` },
    cause: { traceId: `trace_${decisionId}`, callId: `call_${decisionId}` },
    createdAt: NOW,
    expiresAt: NOW + 120_000,
    ...overrides,
  }
}

describe('MemoryBrowserStore：DecisionStore 端口', () => {
  it('insert / get / listPending / listDecisions / CAS 转移与主键冲突语义', () => {
    const store = new MemoryBrowserStore()
    const d1 = makeDecision('dec_02', { createdAt: NOW + 200 })
    const d2 = makeDecision('dec_01', {
      createdAt: NOW + 100,
      hasContinuation: true,
      auditMeta: { capability: 'permission.request', tier: 'human-only', intentAuditId: 'aud_1' },
    })
    store.insertDecision(d1)
    store.insertDecision(d2)

    expect(() => store.insertDecision(d1)).toThrow(GinkoError)
    expect(store.getDecision('dec_01')).toEqual(d2)
    expect(store.getDecision('dec_missing')).toBeNull()
    expect(store.listPendingDecisions().map((item) => item.decisionId)).toEqual(['dec_01', 'dec_02'])

    const resolvedD1: PersistedDecisionRecord = {
      ...d1,
      state: 'resolved',
      resolvedAt: NOW + 500,
      resolution: { decisionId: d1.decisionId, actionId: 'allow', at: NOW + 500 },
    }
    expect(store.transitionDecisionState(resolvedD1, 'resolved')).toBe(false)
    expect(store.transitionDecisionState(resolvedD1, 'pending')).toBe(true)
    expect(store.transitionDecisionState(resolvedD1, 'pending')).toBe(false)

    expect(store.listPendingDecisions().map((item) => item.decisionId)).toEqual(['dec_01'])
    expect(store.listDecisions().map((item) => item.decisionId)).toEqual(['dec_02', 'dec_01'])
    expect(store.listDecisions({ state: 'resolved' }).map((item) => item.decisionId)).toEqual(['dec_02'])
  })

  it('pruneTerminalDecisions 仅淘汰超出上限的最旧终态记录，pending 永不淘汰，事务抛错完整回滚', () => {
    const store = new MemoryBrowserStore()
    store.insertDecision(makeDecision('dec_pending', { createdAt: NOW }))
    for (let index = 1; index <= 5; index += 1) {
      store.insertDecision(
        makeDecision(`dec_term_${index}`, {
          state: 'expired',
          createdAt: NOW + index * 10,
          resolvedAt: NOW + index * 100,
          resolution: { decisionId: `dec_term_${index}`, actionId: null, reason: 'expired', at: NOW + index * 100 },
        }),
      )
    }

    expect(store.pruneTerminalDecisions(2)).toBe(3)
    expect(store.getDecision('dec_pending')?.state).toBe('pending')
    expect(
      store
        .listDecisions()
        .map((item) => item.decisionId)
        .sort(),
    ).toEqual(['dec_pending', 'dec_term_4', 'dec_term_5'])

    expect(() =>
      store.transaction(() => {
        store.upsertDecision(makeDecision('dec_tx_rollback'))
        throw new GinkoError('INVALID_INPUT', 'abort')
      }),
    ).toThrow(GinkoError)
    expect(store.getDecision('dec_tx_rollback')).toBeNull()
  })
})
