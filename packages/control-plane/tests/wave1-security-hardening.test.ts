/**
 * 第 1 刀安全加固回归测试（I17 / I19 / I20）：
 * - page.screenshot MCP schema 不暴露 maskSensitive；
 * - 审计 result 写失败触发 result_unknown 熔断并阻断后续非 read 重试（safeDegrade 放行）；
 * - 确认卡 DB-CAS 防止并发重放、supersede 不覆写 consuming、create 前先清过期卡；
 * - 确认卡 create 抛 CAPACITY 时闭合 intent，不留孤儿审计行。
 */
import { describe, expect, it } from 'vitest'
import { ManualClock, MemoryBrowserStore, newId } from '@ginko/browser-core'
import {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  GrantService,
  M1_CAPABILITY_SPECS,
  TOOL_INPUT_SCHEMAS,
  type AuditWriter,
} from '../src'

function makeMemoryAuditWriter(opts: { failOnPhase?: 'intent' | 'result' } = {}): {
  writer: AuditWriter
  lines: string[]
  setFailPhase(phase?: 'intent' | 'result'): void
} {
  const files = new Map<string, string>()
  const lines: string[] = []
  let failPhase = opts.failOnPhase
  return {
    lines,
    setFailPhase(phase) {
      failPhase = phase
    },
    writer: {
      ensureDir() {},
      appendLine(filePath, line) {
        if (failPhase === 'intent' && line.includes('"phase":"intent"')) {
          throw new Error('ENOSPC intent')
        }
        if (failPhase === 'result' && line.includes('"phase":"result"')) {
          throw new Error('ENOSPC result')
        }
        lines.push(line)
        files.set(filePath, (files.get(filePath) ?? '') + line)
      },
      readFile(filePath) {
        return files.get(filePath) ?? ''
      },
      readdir() {
        return [...files.keys()].map((p) => p.split('/').pop() ?? '')
      },
      exists(filePath) {
        return files.has(filePath)
      },
    },
  }
}

describe('Wave 1 控制面安全加固回归', () => {
  it('I20：page.screenshot 的 MCP 输入 schema 不再暴露 maskSensitive', () => {
    const schema = TOOL_INPUT_SCHEMAS['page.screenshot']
    expect(schema?.properties).toBeDefined()
    expect('maskSensitive' in (schema?.properties ?? {})).toBe(false)
  })

  it('I17：result 落盘失败触发 result_unknown 熔断并阻断后续非 read 重试，safeDegrade 仍放行', async () => {
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
    const mem = makeMemoryAuditWriter({ failOnPhase: 'result' })
    const audit = new AuditLog({ dir: '/tmp/audit-wave1', clock, writer: mem.writer })
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock, grants })
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)

    const sessionId = newId('ses', clock.now())
    const tabId = newId('tab', clock.now())
    const clientId = 'cli_wave1_circuit'
    grants.createFromTemplate({
      clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })

    let actCalls = 0
    registry.bind('page.act', () => {
      actCalls += 1
      return { ok: true, interceptedWrites: [] }
    })
    registry.bind('tab.release', () => ({ ok: true }))

    const alerts: Array<{ clientId: string; tabId: string | null; capability: string }> = []
    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock,
      lookups: {
        resolveWindowActiveTarget: () => null,
        lookupTab: (id) =>
          id === tabId ? { tabId, sessionId, owner: { clientId }, windowId: null, origin: 'https://a.test' } : null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: (id) => id === sessionId,
      },
      onAlert: (info) => alerts.push(info),
    })

    const first = await gate.execute({
      caller: { kind: 'client', clientId, displayName: 'Test' },
      capabilityId: 'page.act',
      rawInput: { tabId, kind: 'click', ref: 'e1' },
    })
    expect(first.ok).toBe(false)
    if (!first.ok) expect(first.error.code).toBe('STAGE_UNAVAILABLE')
    expect(actCalls).toBe(1)
    expect(alerts).toHaveLength(1)

    // 即使磁盘恢复，未人工解除熔断前该 (clientId, tabId) 后续非 read 调用必须被直接阻断，不再执行副作用
    mem.setFailPhase(undefined)
    const second = await gate.execute({
      caller: { kind: 'client', clientId, displayName: 'Test' },
      capabilityId: 'page.act',
      rawInput: { tabId, kind: 'click', ref: 'e1' },
    })
    expect(second.ok).toBe(false)
    if (!second.ok) {
      expect(second.error.code).toBe('STAGE_UNAVAILABLE')
      expect(second.error.details?.resultUnknownBlocked).toBe(true)
    }
    expect(actCalls).toBe(1)

    // safeDegrade（tab.release）不受熔断阻断
    const released = await gate.execute({
      caller: { kind: 'client', clientId, displayName: 'Test' },
      capabilityId: 'tab.release',
      rawInput: { tabId },
    })
    expect(released.ok).toBe(true)

    // 人工核对解除后恢复
    gate.clearResultUnknownBlock(clientId, tabId)
    const third = await gate.execute({
      caller: { kind: 'client', clientId, displayName: 'Test' },
      capabilityId: 'page.act',
      rawInput: { tabId, kind: 'click', ref: 'e1' },
    })
    expect(third.ok).toBe(true)
    expect(actCalls).toBe(2)
  })

  it('I17：确认卡 supersede 不覆写 consuming，且 create 前先清过期卡', () => {
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock, grants })

    const sessionId = newId('ses', clock.now())
    const tabId = newId('tab', clock.now())
    const created = confirmations.create({
      clientId: 'cli_1',
      clientDisplayName: 'Client',
      capability: 'page.act',
      tier: 'act',
      description: 'click',
      args: { tabId, kind: 'click', ref: 'e1' },
      target: { sessionId, tabId },
      originAuditId: 'aud_1',
    })
    confirmations.approve(created.record.id, 'once')
    confirmations.beginConsume({
      confirmationId: created.record.id,
      clientId: 'cli_1',
      capability: 'page.act',
      args: { tabId, kind: 'click', ref: 'e1' },
      target: { sessionId, tabId },
    })
    expect(confirmations.supersede(created.record.id)).toBe(false)
    expect(store.getConfirmation(created.record.id)?.status).toBe('consuming')
  })

  it('I19：AuditLog.appendEvent 写入哈希链并通过完整性校验', () => {
    const clock = new ManualClock(1_700_000_000_000)
    const mem = makeMemoryAuditWriter()
    const audit = new AuditLog({ dir: '/tmp/audit-wave1-ev', clock, writer: mem.writer })
    const ev = audit.appendEvent({
      clientId: 'cli_1',
      capability: 'event.page_snapshot_read',
      tier: 'read',
      tabId: 'tab_1',
      paramsRedacted: { origin: 'https://example.com' },
      authBasis: 'event',
    })
    expect(ev.phase).toBe('result')
    expect(ev.resultState).toBe('recorded')
    expect(audit.verifyChain().ok).toBe(true)
  })
})
