/**
 * 审计参数投影单测：字段声明 + 字段级脱敏。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §7、`docs/decisions/0036`。
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_AUDIT_FIELDS, projectAuditParams } from '../src/audit-fields'

describe('projectAuditParams', () => {
  it('默认只保留白名单字段', () => {
    const out = projectAuditParams({
      sessionId: 'ses_1',
      url: 'https://example.com/path?q=secret',
      password: 'hunter2',
      nested: { a: 1 },
    })
    expect(out.sessionId).toBe('ses_1')
    expect(out.url).toBe('https://example.com')
    expect(out.password).toBeUndefined()
    expect(out.nested).toBeUndefined()
  })

  it('按能力声明扩展字段（decisionId / actionId）', () => {
    const out = projectAuditParams({ decisionId: 'dec_1', actionId: 'delete', reason: '确认删除' }, [
      'decisionId',
      'actionId',
      'reason',
    ])
    expect(out.decisionId).toBe('dec_1')
    expect(out.actionId).toBe('delete')
    // 自由文本只留长度，绝不落原文
    expect(out.reason).toBe('length:4')
  })

  it('URL 只留 origin，搜索词等无法解析的输入一律丢弃', () => {
    expect(projectAuditParams({ input: 'https://a.example/x?token=1' }, ['input']).input).toBe('https://a.example')
    expect(projectAuditParams({ input: '示例甲 店铺 数据' }, ['input']).input).toBeUndefined()
    expect(projectAuditParams({ input: 'javascript:alert(1)' }, ['input']).input).toBeUndefined()
  })

  it('长文本截断到 120 字符', () => {
    const out = projectAuditParams({ action: 'x'.repeat(200) }, ['action'])
    expect(String(out.action).length).toBe(121)
  })

  it('对象 / 数组 / null 值不进入审计', () => {
    const out = projectAuditParams({ mode: { a: 1 }, enable: [1], action: null }, ['mode', 'enable', 'action'])
    expect(out.mode).toBeUndefined()
    expect(out.enable).toBeUndefined()
    expect(out.action).toBeNull()
  })

  it('未登记规则的声明字段按文本兜底', () => {
    const out = projectAuditParams({ somethingNew: 'ok' }, ['somethingNew'])
    expect(out.somethingNew).toBe('ok')
  })

  it('默认集合覆盖既有键，保证行为不回退', () => {
    expect(DEFAULT_AUDIT_FIELDS).toContain('sessionId')
    expect(DEFAULT_AUDIT_FIELDS).toContain('tabId')
    expect(DEFAULT_AUDIT_FIELDS).not.toContain('password')
  })

  it('redacted 规则对非 undefined 值恒输出 [REDACTED]', () => {
    const out = projectAuditParams({ tabId: 'tab_1', kind: 'fill', ref: 'n1', value: 'CANARY_SECRET' }, [
      'tabId',
      'kind',
      'ref',
      'value',
    ])
    expect(out.value).toBe('[REDACTED]')
    expect(out.tabId).toBe('tab_1')
    expect(out.kind).toBe('fill')
    expect(JSON.stringify(out)).not.toContain('CANARY_SECRET')
    expect(projectAuditParams({ value: 0 }, ['value']).value).toBe('[REDACTED]')
    expect(projectAuditParams({}, ['value']).value).toBeUndefined()
  })

  it('page.act.clickCount 与 page.read / page.snapshot 的 mode 按 text 规则投影，value 仍脱敏', () => {
    const actOut = projectAuditParams({ tabId: 'tab_1', kind: 'click', ref: 'g1:e2', clickCount: 2, value: 'SECRET' }, [
      'tabId',
      'kind',
      'ref',
      'value',
      'clickCount',
    ])
    expect(actOut).toEqual({
      tabId: 'tab_1',
      kind: 'click',
      ref: 'g1:e2',
      value: '[REDACTED]',
      clickCount: 2,
    })
    const readOut = projectAuditParams({ tabId: 'tab_1', mode: 'outline', maxChars: 1024 }, ['tabId', 'mode'])
    expect(readOut).toEqual({ tabId: 'tab_1', mode: 'outline' })
  })
})
