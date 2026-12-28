import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCapabilityFrame } from '@ginko/control-plane'
import type { LogRecord } from '@ginko/desktop-contracts'
import { DiagnosticLogger } from '../../src/main/diagnostics/logger'
import { redactRecord, maskSensitiveText, toErrorSummary } from '../../src/main/diagnostics/redact'
import { buildZip } from '../../src/main/diagnostics/zip'
import { logRecord } from '../../src/main/diagnostics/context'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-diag-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function record(patch: Partial<LogRecord> = {}): LogRecord {
  return {
    ts: 1_700_000_000_000,
    level: 'info',
    subsystem: 'app.boot',
    event: 'test',
    msg: 'hello',
    ...patch,
  }
}

describe('诊断日志脱敏', () => {
  it('URL 只留 origin + pathname，长数字 / UUID / 32+hex 掩码', () => {
    const text = maskSensitiveText(
      'open https://shop.example.com/orders/123456789/8c2f4b1e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/deadbeefdeadbeefdeadbeefdeadbeef?token=abc',
    )
    expect(text).toContain('https://shop.example.com/orders/***/***/***')
    expect(text).not.toContain('token=abc')
    expect(text).not.toContain('123456789')
  })

  it('敏感键名与值前缀掩码，错误只保留三字段与栈前 3 帧', () => {
    const redacted = redactRecord(
      record({
        msg: 'authorization Bearer ginko_pat_secret',
        data: { cookie: 'a=b', password: 'p@ss', nested: { token: 't', ok: 1 } },
        err: {
          name: 'Error',
          message: 'order 123456789 failed',
          code: 'E_FAIL',
          stack: ['at a', 'at b', 'at c', 'at d'],
        },
      }),
    )
    expect(redacted.data).toEqual({
      cookie: '[REDACTED]',
      password: '[REDACTED]',
      nested: { token: '[REDACTED]', ok: 1 },
    })
    expect(redacted.err?.message).not.toContain('123456789')
    expect(redacted.err?.stack).toHaveLength(3)
  })

  it('toErrorSummary 截断栈帧', () => {
    const summary = toErrorSummary(new Error('boom'))
    expect(summary.name).toBe('Error')
    expect(summary.message).toBe('boom')
    expect(summary.stack?.length ?? 0).toBeLessThanOrEqual(3)
  })
})

describe('DiagnosticLogger', () => {
  it('写入、查询与 traceId 过滤', async () => {
    const dir = tempDir()
    const logger = new DiagnosticLogger({ dir })
    logger.write(record({ event: 'a', traceId: 'tr-1', msg: 'first' }))
    logger.write(record({ ts: 1_700_000_000_001, level: 'warn', event: 'b', traceId: 'tr-2', msg: 'second' }))
    await logger.flush()
    const all = logger.query({})
    expect(all.total).toBe(2)
    expect(all.records[0]?.event).toBe('b')
    expect(logger.query({ traceId: 'tr-1' }).records.map((item) => item.event)).toEqual(['a'])
    expect(logger.query({ level: 'warn' }).records.map((item) => item.event)).toEqual(['b'])
    await logger.close()
  })

  it('单文件超限时滚动到 .1 / .2，超期日文件启动清理', async () => {
    const dir = tempDir()
    const old = join(dir, 'ginko-2020-01-01.jsonl')
    writeFileSync(old, '{}\n')
    const logger = new DiagnosticLogger({ dir, maxFileBytes: 400 })
    for (let index = 0; index < 12; index += 1) {
      logger.write(record({ ts: 1_700_000_000_000 + index, event: `evt-${index}`, msg: 'x'.repeat(120) }))
    }
    await logger.flush()
    const files = readdirSync(dir).filter((name) => name.endsWith('.jsonl') || name.includes('.jsonl.'))
    expect(files.some((name) => name.includes('.jsonl.1'))).toBe(true)
    expect(existsSync(old)).toBe(false)
    await logger.close()
  })

  it('查询不会因残缺行中断', async () => {
    const dir = tempDir()
    const logger = new DiagnosticLogger({ dir })
    logger.write(record({ event: 'ok' }))
    await logger.flush()
    const file = readdirSync(dir).find((name) => name.endsWith('.jsonl'))
    expect(file).toBeDefined()
    writeFileSync(join(dir, file ?? ''), `${readFileSync(join(dir, file ?? ''), 'utf8')}{not-json\n`, 'utf8')
    expect(logger.query({}).total).toBe(1)
    await logger.close()
  })
})

describe('诊断包 ZIP', () => {
  it('store-only ZIP 含 EOCD 与两个条目', () => {
    const buffer = buildZip([
      { name: 'meta.json', data: Buffer.from('{"a":1}') },
      { name: 'logs.jsonl', data: Buffer.from('{"x":1}\n') },
    ])
    expect(buffer.readUInt32LE(0)).toBe(0x04034b50)
    expect(buffer.readUInt32LE(buffer.length - 22)).toBe(0x06054b50)
    expect(buffer.readUInt16LE(buffer.length - 12)).toBe(2)
  })
})

describe('诊断因果补全', () => {
  it('能力帧内自动带 traceId / callId，帧外为空', () => {
    const inside = runCapabilityFrame({ traceId: 'tr', callId: 'call' }, () =>
      logRecord({ level: 'info', subsystem: 'control.gate', event: 'x', msg: 'y' }),
    )
    expect(inside.traceId).toBe('tr')
    expect(inside.callId).toBe('call')
    const outside = logRecord({ level: 'info', subsystem: 'app.boot', event: 'x', msg: 'y' })
    expect(outside.traceId).toBeUndefined()
  })
})
