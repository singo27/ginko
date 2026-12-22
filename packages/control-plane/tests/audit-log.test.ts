/**
 * 两阶段审计时间线单测（control-plane §7 / I19 / S7）：
 * 哈希链、单调序号、跨月文件、重开续写、写入失败拒绝执行、result_unknown 补偿。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AuditLog, canonicalJson, type AuditWriter } from '../src/audit-log'
import { GinkoError } from '@ginko/browser-core'
import { ManualClock } from '@ginko/browser-core'

const tempDirs: string[] = []

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-audit-'))
  tempDirs.push(dir)
  return join(dir, 'audit')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

/** 可注入失败点 / 可统计的 writer（包装真实 fs）。 */
function makeWriter(options: { failAppendAfter?: number; failMessage?: string } = {}): AuditWriter & {
  appendCount: () => number
} {
  let appendCount = 0
  return {
    appendCount: () => appendCount,
    ensureDir: (path) => {
      // 复用真实实现：直接 mkdir
      const { mkdirSync } = require('node:fs') as typeof import('node:fs')
      mkdirSync(path, { recursive: true })
    },
    appendLine: (filePath, line) => {
      appendCount += 1
      if (options.failAppendAfter !== undefined && appendCount > options.failAppendAfter) {
        throw new Error(options.failMessage ?? 'disk full')
      }
      const { appendFileSync } = require('node:fs') as typeof import('node:fs')
      appendFileSync(filePath, line)
    },
    readFile: (filePath) => {
      const { readFileSync } = require('node:fs') as typeof import('node:fs')
      return readFileSync(filePath, 'utf8')
    },
    readdir: (dir) => {
      const { readdirSync } = require('node:fs') as typeof import('node:fs')
      return readdirSync(dir)
    },
    exists: (filePath) => {
      const { existsSync } = require('node:fs') as typeof import('node:fs')
      return existsSync(filePath)
    },
  }
}

describe('AuditLog：两阶段写入与哈希链', () => {
  it('intent -> result 顺序写入，序号单调、哈希链可验证', () => {
    const clock = new ManualClock(1_700_000_000_000)
    const log = new AuditLog({ dir: makeDir(), clock })
    const intent = log.appendIntent({
      clientId: 'human',
      capability: 'session_create',
      tier: 'system',
      paramsRedacted: { name: 'A 店' },
      authBasis: 'human',
    })
    const result = log.appendResult({
      originAuditId: intent.auditId,
      resultCode: 'OK',
      resultState: 'succeeded',
    })
    expect(intent.auditSeq).toBe(1)
    expect(result.auditSeq).toBe(2)
    expect(result.prevHash).toBe(intent.hash)
    expect(result.originAuditId).toBe(intent.auditId)
    const all = log.readAll()
    expect(all).toHaveLength(2)
    expect(log.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    expect(log.state.auditSeq).toBe(2)
  })

  it('可选因果列 traceId / callId / decisionId 写入且旧行缺省兼容', () => {
    const clock = new ManualClock(1_700_000_000_000)
    const log = new AuditLog({ dir: makeDir(), clock })
    const intent = log.appendIntent({
      clientId: 'human',
      capability: 'bookmark_add',
      tier: 'system',
      sessionId: 'ses_1',
      authBasis: 'human',
      traceId: 'call_root',
      callId: 'call_1',
    })
    expect(intent.traceId).toBe('call_root')
    expect(intent.callId).toBe('call_1')
    const result = log.appendResult({
      originAuditId: intent.auditId,
      resultCode: 'OK',
      resultState: 'succeeded',
      traceId: 'call_root',
      callId: 'call_1',
      decisionId: 'dec_1',
    })
    expect(result.traceId).toBe('call_root')
    expect(result.callId).toBe('call_1')
    expect(result.decisionId).toBe('dec_1')
    expect(log.verifyChain().ok).toBe(true)
  })

  it('重开同一目录后序号与链头继续（不重置）', () => {
    const dir = makeDir()
    const clock = new ManualClock(1_700_000_000_000)
    const first = new AuditLog({ dir, clock })
    const intent = first.appendIntent({ clientId: 'human', capability: 'tab_open', tier: 'act' })
    first.appendResult({ originAuditId: intent.auditId })
    const second = new AuditLog({ dir, clock })
    const next = second.appendIntent({ clientId: 'human', capability: 'tab_close', tier: 'act' })
    expect(next.auditSeq).toBe(3)
    expect(next.prevHash).toBe(first.state.headHash)
    expect(second.verifyChain().ok).toBe(true)
  })

  it('跨月滚动到新文件，序号跨月连续', () => {
    const dir = makeDir()
    const clock = new ManualClock(Date.UTC(2026, 0, 31, 23, 59, 0))
    const log = new AuditLog({ dir, clock })
    log.appendIntent({ clientId: 'human', capability: 'a', tier: 'act' })
    clock.set(Date.UTC(2026, 1, 1, 0, 1, 0))
    log.appendIntent({ clientId: 'human', capability: 'b', tier: 'act' })
    expect(log.readAll().map((line) => line.auditSeq)).toEqual([1, 2])
    expect(log.verifyChain().ok).toBe(true)
    const files = (log as unknown as { listAuditFiles: () => string[] }).listAuditFiles()
    expect(files).toEqual(['audit-2026-01.jsonl', 'audit-2026-02.jsonl'])
  })

  it('篡改任意一行 -> 链断裂', () => {
    const dir = makeDir()
    const clock = new ManualClock(1_700_000_000_000)
    const log = new AuditLog({ dir, clock })
    const month = new Date(clock.now()).toISOString().slice(0, 7)
    const file = join(dir, `audit-${month}.jsonl`)
    log.appendIntent({ clientId: 'human', capability: 'a', tier: 'act' })
    log.appendIntent({ clientId: 'human', capability: 'b', tier: 'act' })
    const text = readFileSync(file, 'utf8')
    writeFileSync(file, text.replace('"capability":"a"', '"capability":"x"'))
    const reopened = new AuditLog({ dir, clock })
    expect(reopened.verifyChain()).toEqual({ ok: false, brokenAtSeq: 1 })
  })

  it('intent 写入失败 -> 抛 STAGE_UNAVAILABLE 且序号不前进（拒绝执行）', () => {
    const clock = new ManualClock(1_700_000_000_000)
    const writer = makeWriter({ failAppendAfter: 0 })
    const log = new AuditLog({ dir: makeDir(), clock, writer })
    expect(() => log.appendIntent({ clientId: 'human', capability: 'a', tier: 'act' })).toThrow(GinkoError)
    expect(log.state.auditSeq).toBe(0)
  })

  it('result 写入失败后可 markResultUnknown，引用同一 intent', () => {
    const clock = new ManualClock(1_700_000_000_000)
    const writer = makeWriter({ failAppendAfter: 1 })
    const log = new AuditLog({ dir: makeDir(), clock, writer })
    const intent = log.appendIntent({ clientId: 'human', capability: 'a', tier: 'act' })
    expect(() => log.appendResult({ originAuditId: intent.auditId })).toThrow(GinkoError)
    // 恢复可写后补写 result_unknown
    const recovered = makeWriter()
    ;(log as unknown as { writer: AuditWriter }).writer = recovered
    expect(log.markResultUnknown(intent.auditId, 'disk full')).toBe(true)
    const all = log.readAll()
    const last = all[all.length - 1]
    expect(last?.phase).toBe('result_unknown')
    expect(last?.originAuditId).toBe(intent.auditId)
    expect(log.verifyChain().ok).toBe(true)
  })

  it('规范化 JSON 与键顺序无关', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { y: 1, x: 2 }] } })).toBe(
      canonicalJson({ a: { c: [3, { x: 2, y: 1 }], d: 2 }, b: 1 }),
    )
  })

  it('readPage 支持跨月文件 beforeSeq 游标分页与 tier 筛选（含重新打开磁盘尾部读取）', () => {
    const dir = makeDir()
    const clock = new ManualClock(Date.UTC(2026, 9, 15, 0, 0, 0)) // 2026-10
    const writer = new AuditLog({ dir, clock })
    for (let i = 0; i < 4; i += 1) {
      writer.appendIntent({
        clientId: 'c1',
        capability: 'tab_open',
        tier: i % 2 === 0 ? 'act' : 'system',
        sessionId: 'ses_1',
        tabId: null,
        paramsRedacted: {},
        authBasis: 'human',
      })
    }
    clock.set(Date.UTC(2026, 10, 15, 0, 0, 0)) // 2026-11
    for (let i = 0; i < 4; i += 1) {
      writer.appendIntent({
        clientId: 'c1',
        capability: 'bookmark_add',
        tier: i % 2 === 0 ? 'act' : 'system',
        sessionId: 'ses_1',
        tabId: null,
        paramsRedacted: {},
        authBasis: 'human',
      })
    }
    writer.close()

    const reader = new AuditLog({ dir, clock })
    const p1 = reader.readPage(3)
    expect(p1.lines.map((l) => l.auditSeq)).toEqual([6, 7, 8])
    expect(p1.hasMore).toBe(true)
    expect(p1.nextBeforeSeq).toBe(6)

    const p2 = reader.readPage(3, { beforeSeq: p1.nextBeforeSeq })
    expect(p2.lines.map((l) => l.auditSeq)).toEqual([3, 4, 5])
    expect(p2.hasMore).toBe(true)
    expect(p2.nextBeforeSeq).toBe(3)

    const p3 = reader.readPage(3, { beforeSeq: p2.nextBeforeSeq })
    expect(p3.lines.map((l) => l.auditSeq)).toEqual([1, 2])
    expect(p3.hasMore).toBe(false)

    // tier 筛选跨月
    const sys1 = reader.readPage(2, { tier: 'system' })
    expect(sys1.lines.map((l) => l.auditSeq)).toEqual([6, 8])
    expect(sys1.hasMore).toBe(true)
    const sys2 = reader.readPage(2, { beforeSeq: sys1.nextBeforeSeq, tier: 'system' })
    expect(sys2.lines.map((l) => l.auditSeq)).toEqual([2, 4])
    expect(sys2.hasMore).toBe(false)
    reader.close()
  })

  it('0023 P0-4：appendIntentAsync 同 tick 合并单次批量 fdatasync，且 verifyChainAsync 离主线程流式校验一致', async () => {
    const dir = makeDir()
    const clock = new ManualClock(Date.UTC(2026, 11, 10, 0, 0, 0))
    const log = new AuditLog({ dir, clock })

    // 同一 tick 并发提交 20 条 intent（合并成单次批量 fdatasync）
    const intents = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        log.appendIntentAsync({
          clientId: 'harness:test',
          capability: 'page_act',
          tier: 'act',
          paramsRedacted: { idx },
        }),
      ),
    )
    expect(intents.map((item) => item.auditSeq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
    expect(log.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    expect(await log.verifyChainAsync()).toEqual({ ok: true, brokenAtSeq: null })
    log.close()

    // 篡改真实磁盘第 5 行：verifyChainAsync 必须准确检出 brokenAtSeq=5
    const file = join(dir, 'audit-2026-12.jsonl')
    const rawLines = readFileSync(file, 'utf8').trim().split('\n')
    rawLines[4] = rawLines[4]!.replace('"idx":4', '"idx":999')
    writeFileSync(file, `${rawLines.join('\n')}\n`, 'utf8')

    const reopened = new AuditLog({ dir, clock })
    expect(await reopened.verifyChainAsync()).toEqual({ ok: false, brokenAtSeq: 5 })
    reopened.close()
  })

  it('0023 P0-4：Group Commit 合并批次计数与 I19 故障注入（fdatasync 失败全部拒绝、零幽灵行）', async () => {
    const dir = makeDir()
    const clock = new ManualClock(Date.UTC(2026, 11, 10, 0, 0, 0))
    const batches: number[] = []
    let failSync = false
    const inner = makeWriter()
    const writer: AuditWriter = {
      ...inner,
      appendLinesDurably(filePath, lines) {
        batches.push(lines.length)
        if (failSync) return Promise.reject(new Error('EIO fdatasync failed'))
        for (const line of lines) inner.appendLine(filePath, line, { sync: false })
        return Promise.resolve()
      },
    }
    const log = new AuditLog({ dir, clock, writer })
    const observed: number[] = []
    log.onAppend((line) => observed.push(line.auditSeq))

    // 同 tick 10 条并发 intent 只触发 1 次 appendLinesDurably(batchSize=10)
    const okBatch = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        log.appendIntentAsync({ clientId: 'c1', capability: 'tab_open', tier: 'act', paramsRedacted: { idx } }),
      ),
    )
    expect(okBatch).toHaveLength(10)
    expect(batches).toEqual([10])
    expect(observed).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

    // 注入 fdatasync 故障：同批次全部 intent 必须拒绝，绝不入内存或触发 onAppend（I19）
    failSync = true
    const failed = await Promise.allSettled([
      log.appendIntentAsync({ clientId: 'c1', capability: 'tab_open', tier: 'act' }),
      log.appendIntentAsync({ clientId: 'c1', capability: 'tab_close', tier: 'act' }),
    ])
    expect(failed.every((res) => res.status === 'rejected')).toBe(true)
    for (const res of failed) {
      if (res.status === 'rejected') {
        expect(res.reason).toBeInstanceOf(GinkoError)
        expect((res.reason as GinkoError).code).toBe('STAGE_UNAVAILABLE')
      }
    }
    expect(observed).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  })

  it('跨月 Group Commit 与并发同步写入交错时保持哈希链完整、recentLines 严格递增且自定义 writer 过滤分页不读真盘', async () => {
    const dir = makeDir()
    const clock = new ManualClock(Date.UTC(2026, 10, 30, 23, 59, 59))
    const inner = makeWriter()
    let releaseFirstGroup: (() => void) | null = null
    let groupCalls = 0
    const writer: AuditWriter = {
      ...inner,
      readTailLines(filePath, maxLines) {
        const raw = inner.readFile(filePath).trim()
        if (raw === '') return []
        return raw.split('\n').slice(-maxLines)
      },
      appendLinesDurably(filePath, lines) {
        groupCalls += 1
        for (const line of lines) inner.appendLine(filePath, line, { sync: false })
        if (groupCalls === 1) {
          return new Promise<void>((resolve) => {
            releaseFirstGroup = resolve
          })
        }
        return Promise.resolve()
      },
    }
    const log = new AuditLog({ dir, clock, writer })
    const observedSeqs: number[] = []
    log.onAppend((line) => observedSeqs.push(line.auditSeq))

    // 同 tick 提交两条跨 UTC 月份的异步 intent
    const pNov = log.appendIntentAsync({
      clientId: 'c1',
      capability: 'tab_open',
      tier: 'act',
    })
    clock.advance(2_000)
    const pDec = log.appendIntentAsync({
      clientId: 'c1',
      capability: 'tab_close',
      tier: 'act',
    })

    // 等待第 1 组进入 fdatasync 挂起窗口
    await new Promise((r) => setTimeout(r, 5))
    expect(releaseFirstGroup).not.toBeNull()

    // 在第 1 组 fdatasync 尚未完成期间插入同步 appendEvent
    const interleaved = log.appendEvent({
      clientId: 'human',
      capability: 'tab_reclaim',
      tier: 'system',
    })
    expect(interleaved.auditSeq).toBe(2)

    releaseFirstGroup!()
    const [novLine, decLine] = await Promise.all([pNov, pDec])
    expect(novLine.auditSeq).toBe(1)
    expect(decLine.auditSeq).toBe(3)
    expect(log.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    expect(await log.verifyChainAsync()).toEqual({ ok: true, brokenAtSeq: null })

    // 内存环形缓存、分页与 onAppend 订阅必须严格按 auditSeq 递增（不出现 [2, 1, 3]）
    expect(observedSeqs).toEqual([1, 2, 3])
    const page = log.readPage(10)
    expect(page.lines.map((l) => l.auditSeq)).toEqual([1, 2, 3])

    // 强制走自定义 writer 的过滤分页路径：不应绕过 writer 读真实磁盘抛 ENOENT
    const reopened = new AuditLog({ dir, clock, writer })
    const filtered = reopened.readPage(10, { tier: 'act' })
    expect(filtered.lines.map((l) => l.auditSeq)).toEqual([1, 3])
  })

  it('close() 拒绝排队中及后续写入不重开句柄，且 fdatasync 失败清空尾部缓存避免缺口并保留交错同步事件通知', async () => {
    const dir = makeDir()
    const clock = new ManualClock(Date.UTC(2026, 11, 10, 0, 0, 0))
    const inner = makeWriter()
    let failNextSync: ((err: Error) => void) | null = null
    let appendCalls = 0
    const writer: AuditWriter = {
      ...inner,
      appendLine(filePath, line, options) {
        appendCalls += 1
        inner.appendLine(filePath, line, options)
      },
      appendLinesDurably(filePath, lines) {
        appendCalls += 1
        for (const line of lines) inner.appendLine(filePath, line, { sync: false })
        return new Promise<void>((_, reject) => {
          failNextSync = reject
        })
      },
    }
    const log = new AuditLog({ dir, clock, writer })
    const observed: number[] = []
    log.onAppend((line) => observed.push(line.auditSeq))

    // 场景 1：异步 intent 写入页缓存后进入 fdatasync 挂起，期间并发写入同步事件，随后 fdatasync 失败
    const pIntent = log.appendIntentAsync({ clientId: 'c1', capability: 'page_act', tier: 'act' })
    await new Promise((r) => setTimeout(r, 5))
    expect(failNextSync).not.toBeNull()

    const syncEv = log.appendEvent({ clientId: 'human', capability: 'tab_reclaim', tier: 'system' })
    expect(syncEv.auditSeq).toBe(2)
    // 挂起窗口内不提前逆序派发 onAppend
    expect(observed).toEqual([])

    failNextSync!(new Error('EIO fdatasync'))
    await expect(pIntent).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE' })
    // 同步事件本身落盘成功，fdatasync 失败收口后仍需补发其 onAppend，绝不派发失败的 intent（seq=1）
    expect(observed).toEqual([2])
    // 尾部缓存已失效重读，不再因 recentComplete=true 停留在缺口缓存
    expect(log.readRecent(10).map((l) => l.auditSeq)).toEqual([1, 2])

    // 场景 2：close() 同步拒绝仍在微任务队列中的 intent，且不会再次写入底层 writer
    const callsBeforeClose = appendCalls
    const queuedBeforeClose = log.appendIntentAsync({ clientId: 'c1', capability: 'tab_open', tier: 'act' })
    log.close()
    await expect(queuedBeforeClose).rejects.toMatchObject({
      code: 'STAGE_UNAVAILABLE',
      details: { reason: 'audit_closed' },
    })
    await expect(log.appendIntentAsync({ clientId: 'c1', capability: 'tab_close', tier: 'act' })).rejects.toMatchObject(
      {
        code: 'STAGE_UNAVAILABLE',
        details: { reason: 'audit_closed' },
      },
    )
    expect(() => log.appendEvent({ clientId: 'human', capability: 'tab_reclaim', tier: 'system' })).toThrow(GinkoError)
    await new Promise((r) => setTimeout(r, 5))
    expect(appendCalls).toBe(callsBeforeClose)
  })
})
