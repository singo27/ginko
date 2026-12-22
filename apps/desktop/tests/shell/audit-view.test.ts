import { describe, expect, it } from 'vitest'
import { pairAuditLines, type TimelineLine } from '../../src/shell/audit-view'

describe('audit-view：pairAuditLines', () => {
  it('按 callId 配对 intent + result 计算耗时，孤立 intent 标为 pendingOrOrphan', () => {
    const lines: TimelineLine[] = [
      {
        auditId: 'aud_1',
        auditSeq: 1,
        phase: 'intent',
        ts: 1000,
        clientId: 'mcp_1',
        capability: 'nav_go',
        tier: 'act',
        resultCode: null,
        resultState: 'pending',
        callId: 'call_a',
        traceId: 'tr_a',
        paramsRedacted: { input: 'https://example.com' },
      },
      {
        auditId: 'aud_2',
        auditSeq: 2,
        phase: 'result',
        ts: 1045,
        clientId: 'mcp_1',
        capability: 'nav_go',
        tier: 'act',
        resultCode: 'OK',
        resultState: 'succeeded',
        callId: 'call_a',
        traceId: 'tr_a',
        paramsRedacted: {},
      },
      {
        auditId: 'aud_3',
        auditSeq: 3,
        phase: 'intent',
        ts: 2000,
        clientId: 'mcp_1',
        capability: 'bookmark_add',
        tier: 'system',
        resultCode: null,
        resultState: 'pending',
        callId: 'call_orphan',
        traceId: 'tr_b',
        paramsRedacted: { url: 'https://ginko.example/' },
      },
    ]

    const rows = pairAuditLines(lines)
    expect(rows).toHaveLength(2)
    // 最新在顶部（auditSeq DESC）
    expect(rows[0]).toMatchObject({
      key: 'call:call_orphan',
      pendingOrOrphan: true,
      durationMs: null,
      capability: 'bookmark_add',
      traceId: 'tr_b',
    })
    expect(rows[1]).toMatchObject({
      key: 'call:call_a',
      pendingOrOrphan: false,
      durationMs: 45,
      resultCode: 'OK',
      resultState: 'succeeded',
      traceId: 'tr_a',
    })
  })

  it('跨分页边界先到 result 后补 intent 时合并为单行不重复，且支持无 callId 单阶段行与 result_unknown 配对', () => {
    const page1: TimelineLine[] = [
      {
        auditId: 'aud_10',
        auditSeq: 10,
        phase: 'result',
        ts: 3050,
        clientId: 'mcp_1',
        capability: 'bookmark_add',
        tier: 'read',
        resultCode: 'OK',
        resultState: 'succeeded',
        callId: 'call_cross',
        traceId: 'tr_cross',
      },
      {
        auditId: 'aud_9',
        auditSeq: 9,
        phase: 'result',
        ts: 2900,
        clientId: 'human',
        capability: 'session_delete',
        tier: 'human-only',
        resultCode: 'OK',
        resultState: 'recorded',
        callId: null,
      },
    ]
    const firstPass = pairAuditLines(page1)
    expect(firstPass).toHaveLength(2)
    expect(firstPass[0]).toMatchObject({ key: 'call:call_cross', kind: 'single', resultState: 'succeeded' })

    // 下一页到达对应 intent（以及一条 result_unknown 配对）
    const page2: TimelineLine[] = [
      ...page1,
      {
        auditId: 'aud_8',
        auditSeq: 8,
        phase: 'intent',
        ts: 3000,
        clientId: 'mcp_1',
        capability: 'bookmark_add',
        tier: 'system',
        resultCode: null,
        resultState: 'intent',
        callId: 'call_cross',
        traceId: 'tr_cross',
        paramsRedacted: { scope: 'global' },
      },
      {
        auditId: 'aud_7',
        auditSeq: 7,
        phase: 'result_unknown',
        ts: 2100,
        clientId: 'mcp_1',
        capability: 'page_act',
        tier: 'read',
        resultCode: 'AUDIT_RESULT_UNKNOWN',
        resultState: 'unknown',
        callId: 'call_unk',
      },
      {
        auditId: 'aud_6',
        auditSeq: 6,
        phase: 'intent',
        ts: 2000,
        clientId: 'mcp_1',
        capability: 'page_act',
        tier: 'act',
        resultCode: null,
        resultState: 'intent',
        callId: 'call_unk',
      },
    ]
    const merged = pairAuditLines(page2)
    expect(merged).toHaveLength(3)
    expect(merged[0]).toMatchObject({
      key: 'call:call_cross',
      kind: 'paired',
      tier: 'system',
      durationMs: 50,
      pendingOrOrphan: false,
    })
    expect(merged[2]).toMatchObject({
      key: 'call:call_unk',
      kind: 'paired',
      tier: 'act',
      resultState: 'unknown',
      pendingOrOrphan: false,
    })
  })
})
