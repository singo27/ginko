import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DiagnosticLogger } from '../../src/main/diagnostics/logger'

const dirs: string[] = []

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-diag-async-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('DiagnosticLogger.queryAsync', () => {
  it('按日与同日分片（.2 -> .1 -> 基础文件）严格倒序早停，并支持游标翻页零重复零遗漏', async () => {
    const dir = makeDir()
    const baseDay1 = new Date(2026, 11, 7, 10, 0, 0).getTime()
    const baseDay2 = new Date(2026, 11, 8, 10, 0, 0).getTime()

    const lineOf = (ts: number, idx: number, msg = `中文日志条目-${idx}`) =>
      JSON.stringify({
        ts,
        level: 'info',
        subsystem: 'app.boot',
        event: `evt.${idx}`,
        msg,
      })

    // 12-07 基础文件（最旧）
    writeFileSync(
      join(dir, 'ginko-2026-12-07.jsonl'),
      `${Array.from({ length: 5 }, (_, i) => lineOf(baseDay1 + i, i)).join('\n')}\n`,
      'utf8',
    )
    // 12-08 基础文件 + .1 + .2（.2 最新）
    writeFileSync(
      join(dir, 'ginko-2026-12-08.jsonl'),
      `${Array.from({ length: 5 }, (_, i) => lineOf(baseDay2 + i, 10 + i)).join('\n')}\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'ginko-2026-12-08.jsonl.1'),
      `${Array.from({ length: 5 }, (_, i) => lineOf(baseDay2 + 10 + i, 20 + i)).join('\n')}\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'ginko-2026-12-08.jsonl.2'),
      `${Array.from({ length: 5 }, (_, i) => lineOf(baseDay2 + 20 + i, 30 + i)).join('\n')}\n`,
      'utf8',
    )

    const logger = new DiagnosticLogger({ dir, now: () => baseDay2 + 100 })
    const collected: string[] = []
    let cursor: { beforeTs: number; beforeOffset: number } | undefined
    for (let pageIdx = 0; pageIdx < 10; pageIdx += 1) {
      const res = await logger.queryAsync({
        limit: 6,
        ...(cursor !== undefined ? { beforeTs: cursor.beforeTs, beforeOffset: cursor.beforeOffset } : {}),
      })
      for (const rec of res.records) collected.push(rec.event)
      if (!res.hasMore) break
      cursor = res.nextCursor
    }

    expect(collected).toHaveLength(20)
    // 最新的是 .2 的最后一条 evt.34，最旧的是 12-07 的 evt.0
    expect(collected[0]).toBe('evt.34')
    expect(collected[4]).toBe('evt.30')
    expect(collected[5]).toBe('evt.24')
    expect(collected[10]).toBe('evt.14')
    expect(collected[15]).toBe('evt.4')
    expect(collected[19]).toBe('evt.0')
    await logger.close()
  })

  it('在 10,000+ 行跨 64KB 块边界中文日志下准确早停且支持同毫秒游标与 keyword 筛选', async () => {
    const dir = makeDir()
    const tsSame = new Date(2026, 11, 9, 12, 0, 0).getTime()
    const lines: string[] = []
    for (let i = 0; i < 10_000; i += 1) {
      // 前 9990 条为递增 ts，最后 10 条使用完全相同的 tsSame 验证同毫秒 tie-breaker
      const ts = i >= 9_990 ? tsSame : tsSame - (10_000 - i)
      const tag = i % 100 === 0 ? 'HIT_KEYWORD' : 'normal'
      lines.push(
        JSON.stringify({
          ts,
          level: 'info',
          subsystem: 'control.gate',
          event: `e.${i}`,
          msg: `第${i}条多字节中文内容_${tag}`,
        }),
      )
    }
    writeFileSync(join(dir, 'ginko-2026-12-09.jsonl'), `${lines.join('\n')}\n`, 'utf8')

    const logger = new DiagnosticLogger({ dir, now: () => tsSame })
    const p1 = await logger.queryAsync({ limit: 4 })
    expect(p1.records.map((r) => r.event)).toEqual(['e.9999', 'e.9998', 'e.9997', 'e.9996'])
    expect(p1.hasMore).toBe(true)
    expect(p1.nextCursor).toEqual({ beforeTs: tsSame, beforeOffset: 4 })

    const p2 = await logger.queryAsync({
      limit: 4,
      beforeTs: p1.nextCursor!.beforeTs,
      beforeOffset: p1.nextCursor!.beforeOffset,
    })
    expect(p2.records.map((r) => r.event)).toEqual(['e.9995', 'e.9994', 'e.9993', 'e.9992'])
    expect(p2.nextCursor).toEqual({ beforeTs: tsSame, beforeOffset: 8 })

    const kw = await logger.queryAsync({ keyword: 'hit_keyword', limit: 3 })
    expect(kw.records.map((r) => r.event)).toEqual(['e.9900', 'e.9800', 'e.9700'])
    expect(kw.hasMore).toBe(true)
    await logger.close()
  })
})
