import { describe, expect, it } from 'vitest'
import { GinkoError, ManualClock } from '@ginko/browser-core'
import { DECISION_TERMINAL_RECORD_LIMIT, DecisionKernel } from '../../src/main/decision/kernel'

const cause = { traceId: 'call_root', callId: 'call_root' }

function makeKernel(clock = new ManualClock(1000)) {
  let seq = 0
  const kernel = new DecisionKernel({
    clock,
    newId: () => `dec_${String((seq += 1)).padStart(26, '0')}`,
  })
  return { kernel, clock }
}

describe('DecisionKernel', () => {
  it('CAS 一次：二次解析抛 CONFIRMATION_ALREADY_CONSUMED', () => {
    const { kernel } = makeKernel()
    const record = kernel.create({ title: '删除', actions: [{ id: 'delete', label: '删除' }] }, cause)
    const first = kernel.resolve(record.decisionId, 'delete')
    expect(first.actionId).toBe('delete')
    let code = ''
    try {
      kernel.resolve(record.decisionId, 'delete')
    } catch (error) {
      code = error instanceof GinkoError ? error.code : 'unknown'
    }
    expect(code).toBe('CONFIRMATION_ALREADY_CONSUMED')
  })

  it('TTL 到期后解析返回 CONFIRMATION_EXPIRED', () => {
    const { kernel, clock } = makeKernel()
    const record = kernel.create({ title: '限时', actions: [{ id: 'ok', label: '好' }], timeoutMs: 5_000 }, cause)
    clock.advance(5_000)
    let code = ''
    try {
      kernel.resolve(record.decisionId, 'ok')
    } catch (error) {
      code = error instanceof GinkoError ? error.code : 'unknown'
    }
    expect(code).toBe('CONFIRMATION_EXPIRED')
  })

  it('traceId 锚定在记录上', () => {
    const { kernel } = makeKernel()
    const record = kernel.create({ title: 'A', actions: [{ id: 'ok', label: '好' }] }, cause)
    expect(kernel.traceIdOf(record.decisionId)).toBe('call_root')
  })

  it('expireAll 将全部 pending 置 expired', () => {
    const { kernel } = makeKernel()
    kernel.create({ title: 'A', actions: [{ id: 'ok', label: '好' }] }, cause)
    kernel.create({ title: 'B', actions: [{ id: 'ok', label: '好' }] }, cause)
    const expired = kernel.expireAll('app_exit')
    expect(expired).toHaveLength(2)
    expect(kernel.listPending()).toHaveLength(0)
    expect(expired[0]?.reason).toBe('app_exit')
  })

  it('cancelable: false 拒绝 cancel', () => {
    const { kernel } = makeKernel()
    const record = kernel.create({ title: '必须回答', actions: [{ id: 'ok', label: '好' }], cancelable: false }, cause)
    expect(() => kernel.cancel(record.decisionId)).toThrow(GinkoError)
    kernel.resolve(record.decisionId, 'ok')
  })

  it('终态记录超过上限时按最旧淘汰，pending 永不淘汰', () => {
    const { kernel } = makeKernel()
    const first = kernel.create({ title: 'oldest', actions: [{ id: 'ok', label: '好' }] }, cause)
    kernel.resolve(first.decisionId, 'ok')
    for (let index = 0; index < DECISION_TERMINAL_RECORD_LIMIT; index += 1) {
      const record = kernel.create({ title: 'x', actions: [{ id: 'ok', label: '好' }] }, cause)
      kernel.resolve(record.decisionId, 'ok')
    }
    const pending = kernel.create({ title: 'live', actions: [{ id: 'ok', label: '好' }] }, cause)
    expect(kernel.get(first.decisionId)).toBeNull()
    expect(kernel.get(pending.decisionId)?.state).toBe('pending')
    expect(kernel.listPending()).toHaveLength(1)
  })

  it('需要理由的动作缺理由不消费', () => {
    const { kernel } = makeKernel()
    const record = kernel.create({ title: '危险', actions: [{ id: 'go', label: '继续', requiresReason: true }] }, cause)
    expect(() => kernel.resolve(record.decisionId, 'go')).toThrow(GinkoError)
    expect(kernel.get(record.decisionId)?.state).toBe('pending')
    kernel.resolve(record.decisionId, 'go', '已核对')
    expect(kernel.get(record.decisionId)?.state).toBe('resolved')
  })
})
