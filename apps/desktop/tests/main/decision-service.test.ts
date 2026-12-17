import { describe, expect, it } from 'vitest'
import { GinkoError, ManualClock } from '@ginko/browser-core'
import type { AuditLog } from '@ginko/control-plane'
import { DecisionService } from '../../src/main/decision/service'

function mockAudit(options: { failIntent?: boolean; failResult?: boolean } = {}) {
  const lines: Array<{ phase: string; originAuditId?: string; resultState?: string }> = []
  const audit = {
    appendIntent: () => {
      if (options.failIntent === true) throw new Error('intent disk full')
      const auditId = `aud_${lines.length + 1}`
      lines.push({ phase: 'intent' })
      return { auditId }
    },
    appendResult: (input: { originAuditId: string; resultState?: string }) => {
      if (options.failResult === true) throw new Error('result disk full')
      lines.push({ phase: 'result', originAuditId: input.originAuditId, resultState: input.resultState })
    },
    markResultUnknown: (originAuditId: string) => {
      lines.push({ phase: 'result_unknown', originAuditId })
      return true
    },
  }
  return { audit: audit as unknown as AuditLog, lines }
}

describe('DecisionService', () => {
  it('resolve 遇到已过期 pending 时先写 expired 终态审计与 continuation 再抛 CONFIRMATION_EXPIRED', () => {
    const clock = new ManualClock(1_000)
    const { audit, lines } = mockAudit()
    const resolved: Array<{ actionId: string | null; reason?: string }> = []
    const service = new DecisionService({
      clock,
      audit,
      onResolved: (resolution) => resolved.push(resolution),
    })
    const record = service.create({ title: '限时', actions: [{ id: 'ok', label: '好' }], timeoutMs: 5 }, (resolution) =>
      resolved.push(resolution),
    )
    clock.advance(5)
    let code = ''
    try {
      service.resolve(record.decisionId, 'ok')
    } catch (error) {
      code = error instanceof GinkoError ? error.code : 'unknown'
    }
    expect(code).toBe('CONFIRMATION_EXPIRED')
    expect(service.get(record.decisionId)?.state).toBe('expired')
    expect(lines.some((line) => line.phase === 'result' && line.resultState === 'expired')).toBe(true)
    expect(resolved.some((item) => item.actionId === null && item.reason === 'expired')).toBe(true)
  })

  it('appendResult 失败时 markResultUnknown；appendIntent 失败时 onAuditError', () => {
    const clock = new ManualClock(1_000)
    const resultFail = mockAudit({ failResult: true })
    const intentFail = mockAudit({ failIntent: true })
    const warnings: unknown[] = []
    const serviceResult = new DecisionService({
      clock,
      audit: resultFail.audit,
      onAuditError: (error) => warnings.push(error),
    })
    const record = serviceResult.create({ title: 'A', actions: [{ id: 'ok', label: '好' }] })
    serviceResult.resolve(record.decisionId, 'ok')
    expect(resultFail.lines.some((line) => line.phase === 'result_unknown')).toBe(true)
    expect(warnings).toHaveLength(1)

    const serviceIntent = new DecisionService({
      clock,
      audit: intentFail.audit,
      onAuditError: (error) => warnings.push(error),
    })
    const other = serviceIntent.create({ title: 'B', actions: [{ id: 'ok', label: '好' }] })
    serviceIntent.resolve(other.decisionId, 'ok')
    expect(intentFail.lines).toHaveLength(0)
    expect(warnings).toHaveLength(2)
  })

  it('onOverlayCrashed：drop 浮层的 UI 决定解绑呈现并保持 pending，绝不误取消', () => {
    const clock = new ManualClock(1_000)
    const { audit } = mockAudit()
    let changedWindow: string | null = null
    const service = new DecisionService({
      clock,
      audit,
      onChanged: (winId) => {
        changedWindow = winId
      },
    })
    const uiDecision = service.create({
      kind: 'ui',
      title: '跨身份打开确认',
      actions: [{ id: 'open', label: '打开' }],
      windowId: 'win_1',
    })
    service.bindPresentation(uiDecision.decisionId, 'win_1', 'surf_1')
    expect(service.get(uiDecision.decisionId)?.presentation).toEqual({ windowId: 'win_1', surfaceId: 'surf_1' })

    service.onOverlayCrashed('win_1', [uiDecision.decisionId])
    const after = service.get(uiDecision.decisionId)
    expect(after?.state).toBe('pending')
    expect(after?.presentation).toBeNull()
    expect(changedWindow).toBe('win_1')
  })

  it('supersedeByScope：按 tabId / sessionId 批量取代未决决定并写终态审计，不影响其他作用域', () => {
    const clock = new ManualClock(1_000)
    const { audit, lines } = mockAudit()
    const resolvedReasons: string[] = []
    const service = new DecisionService({ clock, audit })
    const dTab = service.create(
      {
        kind: 'security',
        title: '下载确认',
        scope: { sessionId: 'ses_a', tabId: 'tab_1' },
        actions: [{ id: 'allow', label: '允许' }],
      },
      (res) => {
        resolvedReasons.push(`${res.decisionId}:${res.reason ?? ''}`)
      },
    )
    const dSession = service.create({
      kind: 'security',
      title: '会话内权限',
      scope: { sessionId: 'ses_a', tabId: 'tab_2' },
      actions: [{ id: 'allow', label: '允许' }],
    })
    const dOther = service.create({
      kind: 'security',
      title: '其他会话',
      scope: { sessionId: 'ses_b', tabId: 'tab_3' },
      actions: [{ id: 'allow', label: '允许' }],
    })

    const tabRes = service.supersedeByScope({ tabId: 'tab_1' }, 'tab_closed')
    expect(tabRes.map((r) => r.decisionId)).toEqual([dTab.decisionId])
    expect(service.get(dTab.decisionId)?.state).toBe('superseded')
    expect(service.get(dSession.decisionId)?.state).toBe('pending')
    expect(resolvedReasons).toEqual([`${dTab.decisionId}:tab_closed`])

    const sesRes = service.supersedeByScope({ sessionId: 'ses_a' }, 'session_deleted')
    expect(sesRes.map((r) => r.decisionId)).toEqual([dSession.decisionId])
    expect(service.get(dSession.decisionId)?.state).toBe('superseded')
    expect(service.get(dOther.decisionId)?.state).toBe('pending')
    expect(lines.filter((line) => line.phase === 'result')).toHaveLength(2)
  })
})
