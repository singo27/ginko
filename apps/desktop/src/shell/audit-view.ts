/**
 * 动作记录（安全审计时间线）纯展示模型：
 * - 按 `callId` 把成对的 `intent` + `result` 折叠为单条调用行；
 * - 无 `result` 的孤立 `intent` 标为 `pendingOrOrphan`；
 * - 跨页边界时先到的单阶段行正常展示，下一页到达后自动合并。
 */

export type TimelineLine = {
  auditId: string
  auditSeq: number
  phase: string
  ts: number
  clientId: string
  capability: string
  tier: string
  resultCode: string | null
  resultState: string
  paramsRedacted?: Record<string, unknown>
  traceId?: string | null
  callId?: string | null
  decisionId?: string | null
}

export type PairedAuditRow = {
  key: string
  kind: 'paired' | 'single'
  ts: number
  durationMs: number | null
  tier: string
  capability: string
  clientId: string
  resultCode: string | null
  resultState: string
  pendingOrOrphan: boolean
  intent: TimelineLine | null
  result: TimelineLine | null
  paramsRedacted: Record<string, unknown>
  traceId: string | null
  callId: string | null
  decisionId: string | null
  auditId: string
  auditSeq: number
}

export function pairAuditLines(lines: readonly TimelineLine[]): PairedAuditRow[] {
  const byCallId = new Map<
    string,
    { intent: TimelineLine | null; result: TimelineLine | null; others: TimelineLine[] }
  >()
  const singles: TimelineLine[] = []

  for (const line of lines) {
    const callId = typeof line.callId === 'string' && line.callId !== '' ? line.callId : null
    if (callId === null) {
      singles.push(line)
      continue
    }
    let bucket = byCallId.get(callId)
    if (bucket === undefined) {
      bucket = { intent: null, result: null, others: [] }
      byCallId.set(callId, bucket)
    }
    if (line.phase === 'intent' && bucket.intent === null) {
      bucket.intent = line
    } else if ((line.phase === 'result' || line.phase === 'result_unknown') && bucket.result === null) {
      bucket.result = line
    } else {
      bucket.others.push(line)
    }
  }

  const rows: PairedAuditRow[] = []

  for (const [callId, bucket] of byCallId) {
    const { intent, result, others } = bucket
    if (intent !== null || result !== null) {
      const primary = intent ?? result!
      const latest = result ?? intent!
      const pendingOrOrphan = intent !== null && result === null
      rows.push({
        key: `call:${callId}`,
        kind: intent !== null && result !== null ? 'paired' : pendingOrOrphan ? 'paired' : 'single',
        ts: primary.ts,
        durationMs: intent !== null && result !== null ? Math.max(0, result.ts - intent.ts) : null,
        tier: primary.tier || latest.tier,
        capability: primary.capability,
        clientId: primary.clientId,
        resultCode: result !== null ? result.resultCode : null,
        resultState: result !== null ? result.resultState : intent!.resultState,
        pendingOrOrphan,
        intent,
        result,
        paramsRedacted: intent?.paramsRedacted ?? primary.paramsRedacted ?? {},
        traceId: latest.traceId ?? primary.traceId ?? null,
        callId,
        decisionId: latest.decisionId ?? primary.decisionId ?? null,
        auditId: latest.auditId,
        auditSeq: latest.auditSeq,
      })
    }
    for (const extra of others) {
      singles.push(extra)
    }
  }

  for (const line of singles) {
    rows.push({
      key: `line:${line.auditId}`,
      kind: 'single',
      ts: line.ts,
      durationMs: null,
      tier: line.tier,
      capability: line.capability,
      clientId: line.clientId,
      resultCode: line.resultCode,
      resultState: line.resultState,
      pendingOrOrphan: line.phase === 'intent',
      intent: line.phase === 'intent' ? line : null,
      result: line.phase === 'result' ? line : null,
      paramsRedacted: line.paramsRedacted ?? {},
      traceId: line.traceId ?? null,
      callId: line.callId ?? null,
      decisionId: line.decisionId ?? null,
      auditId: line.auditId,
      auditSeq: line.auditSeq,
    })
  }

  rows.sort((left, right) => right.auditSeq - left.auditSeq || right.ts - left.ts)
  return rows
}
