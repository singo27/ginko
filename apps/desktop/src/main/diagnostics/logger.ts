/**
 * 诊断日志文件实现（`decisions/0041`）：异步批量、容量上限、轮转、脱敏、查询与导出。
 *
 * 边界：
 * - 只在 main 进程使用（需要 `userData` 与进程钩子）；端口类型在 `@ginko/desktop-contracts`。
 * - 写日志失败**绝不抛出**：只累加失败 / 丢弃计数，由下一条 `info` 带出。
 * - 与安全审计（`AuditLog`）物理分离：不同目录、不同写入路径、不互相回填。
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import {
  DIAG_LOG_FLUSH_BYTES,
  DIAG_LOG_FLUSH_INTERVAL_MS,
  DIAG_LOG_MAX_FILE_BYTES,
  DIAG_LOG_RETENTION_DAYS,
  DIAG_LOG_TOTAL_MAX_BYTES,
} from '@ginko/browser-core'
import type { DiagnosticQueryInput, DiagnosticQueryResult, LogRecord, LogSink } from '@ginko/desktop-contracts'
import { redactRecord } from './redact'

const DAY_MS = 24 * 60 * 60 * 1_000
const FILE_PATTERN = /^ginko-(\d{4})-(\d{2})-(\d{2})\.jsonl(?:\.(\d+))?$/
const TAIL_CHUNK_BYTES = 65_536

export type DiagnosticLoggerOptions = {
  dir: string
  maxFileBytes?: number
  retentionDays?: number
  totalMaxBytes?: number
  flushIntervalMs?: number
  flushBytes?: number
  now?: () => number
}

function dayKey(now: number): string {
  const date = new Date(now)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function fileDay(name: string): number | null {
  const match = FILE_PATTERN.exec(name)
  if (match === null) return null
  const [, year, month, day] = match
  return new Date(Number(year), Number(month) - 1, Number(day)).getTime()
}

export class DiagnosticLogger implements LogSink {
  private readonly dir: string
  private readonly maxFileBytes: number
  private readonly retentionDays: number
  private readonly totalMaxBytes: number
  private readonly flushIntervalMs: number
  private readonly flushBytes: number
  private readonly now: () => number
  private readonly sizes = new Map<string, number>()
  private buffer: string[] = []
  private bufferBytes = 0
  private timer: NodeJS.Timeout | null = null
  private queue: Promise<void> = Promise.resolve()
  private dropped = 0
  private failures = 0
  private closed = false
  private cleanedUp = false
  private cleanupImmediate: NodeJS.Immediate | null = null

  constructor(options: DiagnosticLoggerOptions) {
    this.dir = options.dir
    this.maxFileBytes = options.maxFileBytes ?? DIAG_LOG_MAX_FILE_BYTES
    this.retentionDays = options.retentionDays ?? DIAG_LOG_RETENTION_DAYS
    this.totalMaxBytes = options.totalMaxBytes ?? DIAG_LOG_TOTAL_MAX_BYTES
    this.flushIntervalMs = options.flushIntervalMs ?? DIAG_LOG_FLUSH_INTERVAL_MS
    this.flushBytes = options.flushBytes ?? DIAG_LOG_FLUSH_BYTES
    this.now = options.now ?? Date.now
    mkdirSync(this.dir, { recursive: true })
    this.cleanupImmediate = setImmediate(() => {
      this.cleanupImmediate = null
      this.ensureCleanedUp()
    })
    this.cleanupImmediate.unref?.()
  }

  private ensureCleanedUp(): void {
    if (this.cleanedUp) return
    this.cleanedUp = true
    if (this.cleanupImmediate !== null) {
      clearImmediate(this.cleanupImmediate)
      this.cleanupImmediate = null
    }
    this.cleanup()
  }

  /** 统计信息（只读；自测 / 查看器调试用）。 */
  stats(): { dropped: number; failures: number; bufferedBytes: number } {
    return { dropped: this.dropped, failures: this.failures, bufferedBytes: this.bufferBytes }
  }

  write(record: LogRecord): void {
    if (this.closed) {
      this.dropped += 1
      return
    }
    try {
      const safe = redactRecord({ ...record, ts: record.ts > 0 ? record.ts : this.now() })
      const line = `${JSON.stringify(safe)}\n`
      const bytes = Buffer.byteLength(line)
      if (bytes > this.maxFileBytes) {
        this.dropped += 1
        return
      }
      if (this.bufferBytes > 0 && this.bufferBytes + bytes > this.maxFileBytes) this.flushBuffer(false)
      this.buffer.push(line)
      this.bufferBytes += bytes
      if (this.bufferBytes >= this.flushBytes) this.flushBuffer(false)
      else this.schedule()
    } catch {
      this.dropped += 1
    }
  }

  /** 异步刷盘并等待队列结清（测试 / 查看器 / 导出前使用）。 */
  async flush(): Promise<void> {
    this.ensureCleanedUp()
    this.flushBuffer(false)
    await this.queue
  }

  /** 同步刷盘（fatal / before-quit / will-quit）；失败只计数。 */
  flushSync(): void {
    this.ensureCleanedUp()
    this.flushBuffer(true)
  }

  async close(): Promise<void> {
    if (this.closed) return
    if (this.cleanupImmediate !== null) {
      clearImmediate(this.cleanupImmediate)
      this.cleanupImmediate = null
    }
    this.flushBuffer(false)
    this.closed = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    await this.queue
  }

  closeSync(): void {
    if (this.closed) return
    if (this.cleanupImmediate !== null) {
      clearImmediate(this.cleanupImmediate)
      this.cleanupImmediate = null
    }
    this.flushBuffer(true)
    this.closed = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }

  /** 异步倒序分块早停查询（读满 `limit + 1` 条立即返回，绝不阻塞主进程全盘扫描）。 */
  async queryAsync(input: DiagnosticQueryInput = {}): Promise<DiagnosticQueryResult> {
    this.ensureCleanedUp()
    this.flushBuffer(false)
    await this.queue
    const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 100)))
    const beforeTs = typeof input.beforeTs === 'number' && Number.isFinite(input.beforeTs) ? input.beforeTs : undefined
    const beforeOffset = Math.max(0, Math.trunc(input.beforeOffset ?? 0))
    const keyword =
      typeof input.keyword === 'string' && input.keyword.trim() !== '' ? input.keyword.trim().toLowerCase() : undefined

    const files = this.listFilesNewestFirst()
    const collected: LogRecord[] = []
    let remainingSameTsSkip = beforeTs !== undefined ? beforeOffset : 0

    for (const entry of files) {
      if (collected.length >= limit + 1) break
      if (beforeTs !== undefined && entry.day !== null && entry.day > beforeTs) {
        continue
      }
      let handle: fs.FileHandle | null = null
      try {
        handle = await fs.open(entry.path, 'r')
        const stat = await handle.stat()
        let position = stat.size
        let carry: Buffer = Buffer.alloc(0)
        while (position > 0 && collected.length < limit + 1) {
          const readLen = Math.min(TAIL_CHUNK_BYTES, position)
          position -= readLen
          const buf = Buffer.allocUnsafe(readLen)
          const { bytesRead } = await handle.read(buf, 0, readLen, position)
          const chunk = buf.subarray(0, bytesRead)
          const combined = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk
          const firstNewline = position > 0 ? combined.indexOf(0x0a) : -1
          const decodeSlice = firstNewline >= 0 ? combined.subarray(firstNewline + 1) : position > 0 ? null : combined
          carry = firstNewline >= 0 ? combined.subarray(0, firstNewline) : position > 0 ? combined : Buffer.alloc(0)
          if (decodeSlice === null || decodeSlice.length === 0) continue

          const lines = decodeSlice.toString('utf8').split('\n')
          for (let i = lines.length - 1; i >= 0 && collected.length < limit + 1; i -= 1) {
            const raw = lines[i]?.trim() ?? ''
            if (raw === '') continue
            let record: LogRecord
            try {
              record = JSON.parse(raw) as LogRecord
            } catch {
              continue
            }
            if (input.level !== undefined && record.level !== input.level) continue
            if (input.subsystem !== undefined && record.subsystem !== input.subsystem) continue
            if (input.sessionId !== undefined && record.sessionId !== input.sessionId) continue
            if (input.traceId !== undefined && record.traceId !== input.traceId) continue
            if (
              keyword !== undefined &&
              !(typeof record.event === 'string' && record.event.toLowerCase().includes(keyword)) &&
              !(typeof record.msg === 'string' && record.msg.toLowerCase().includes(keyword))
            ) {
              continue
            }
            if (beforeTs !== undefined) {
              if (record.ts > beforeTs) continue
              if (record.ts === beforeTs) {
                if (remainingSameTsSkip > 0) {
                  remainingSameTsSkip -= 1
                  continue
                }
              }
            }
            collected.push(record)
          }
        }
      } catch {
        continue
      } finally {
        await handle?.close().catch(() => {})
      }
    }

    const hasMore = collected.length > limit
    const page = hasMore ? collected.slice(0, limit) : collected
    let nextCursor: { beforeTs: number; beforeOffset: number } | undefined
    if (hasMore && page.length > 0) {
      const lastTs = page[page.length - 1]!.ts
      let sameTsCount = 0
      for (let i = page.length - 1; i >= 0; i -= 1) {
        if (page[i]!.ts === lastTs) sameTsCount += 1
        else break
      }
      nextCursor = {
        beforeTs: lastTs,
        beforeOffset: beforeTs === lastTs ? beforeOffset + sameTsCount : sameTsCount,
      }
    }
    return {
      records: page,
      hasMore,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      total: page.length,
    }
  }

  /** main 侧分页查询（按日文件从新到旧倒序扫描，命中后按时间倒序）。 */
  query(input: DiagnosticQueryInput = {}): DiagnosticQueryResult {
    this.ensureCleanedUp()
    const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 100)))
    const offset = Math.max(0, Math.trunc(input.offset ?? 0))
    const files = this.listFiles()
    const records: LogRecord[] = []
    for (let fileIdx = files.length - 1; fileIdx >= 0; fileIdx -= 1) {
      const path = files[fileIdx]!
      let content: string
      try {
        content = readFileSync(path, 'utf8')
      } catch {
        continue
      }
      const lines = content.split('\n')
      for (let lineIdx = lines.length - 1; lineIdx >= 0; lineIdx -= 1) {
        const line = lines[lineIdx]!
        if (line === '') continue
        let record: LogRecord
        try {
          record = JSON.parse(line) as LogRecord
        } catch {
          continue
        }
        if (input.level !== undefined && record.level !== input.level) continue
        if (input.subsystem !== undefined && record.subsystem !== input.subsystem) continue
        if (input.sessionId !== undefined && record.sessionId !== input.sessionId) continue
        if (input.traceId !== undefined && record.traceId !== input.traceId) continue
        records.push(record)
      }
    }
    records.sort((a, b) => b.ts - a.ts)
    return { records: records.slice(offset, offset + limit), total: records.length }
  }

  /** 最近 N 分钟的日志（导出诊断包用；直接按文件名日期跳过早于窗口的历史日文件）。 */
  recent(minutes: number): LogRecord[] {
    this.ensureCleanedUp()
    const since = this.now() - Math.max(1, minutes) * 60_000
    const records: LogRecord[] = []
    for (const path of this.listFiles()) {
      const name = path.split(/[\\/]/).pop() ?? ''
      const day = fileDay(name)
      if (day !== null && day + DAY_MS < since) continue
      let content: string
      try {
        content = readFileSync(path, 'utf8')
      } catch {
        continue
      }
      for (const line of content.split('\n')) {
        if (line === '') continue
        try {
          const record = JSON.parse(line) as LogRecord
          if (record.ts >= since) records.push(record)
        } catch {
          // 残缺行跳过（进程被强杀时可能出现）
        }
      }
    }
    return records
  }

  private listFiles(): string[] {
    try {
      return readdirSync(this.dir)
        .filter((name) => FILE_PATTERN.test(name))
        .sort()
        .map((name) => join(this.dir, name))
    } catch {
      return []
    }
  }

  /** 按日倒序、同日分片 `.9`..`.1` 先于基础文件（最新优先）排序。 */
  private listFilesNewestFirst(): Array<{ path: string; day: number | null; shard: number }> {
    try {
      const items: Array<{ path: string; day: number | null; shard: number; name: string }> = []
      for (const name of readdirSync(this.dir)) {
        const match = FILE_PATTERN.exec(name)
        if (match === null) continue
        const [, year, month, day, shardRaw] = match
        const dayMs = new Date(Number(year), Number(month) - 1, Number(day)).getTime()
        const shard = shardRaw !== undefined ? Number(shardRaw) : 0
        items.push({ path: join(this.dir, name), day: dayMs, shard, name })
      }
      items.sort((a, b) => {
        if (a.day !== b.day) return (b.day ?? 0) - (a.day ?? 0)
        if (a.shard !== b.shard) return b.shard - a.shard
        return a.name < b.name ? 1 : a.name > b.name ? -1 : 0
      })
      return items
    } catch {
      return []
    }
  }

  private schedule(): void {
    if (this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flushBuffer(false)
    }, this.flushIntervalMs)
    this.timer.unref?.()
  }

  private flushBuffer(sync: boolean): void {
    if (this.buffer.length === 0) return
    const chunk = this.buffer.join('')
    this.buffer = []
    this.bufferBytes = 0
    if (sync) {
      try {
        this.appendSync(chunk)
      } catch {
        this.failures += 1
      }
      return
    }
    this.queue = this.queue
      .then(() => this.append(chunk))
      .catch(() => {
        this.failures += 1
      })
  }

  private async append(chunk: string): Promise<void> {
    const path = this.resolvePath(Buffer.byteLength(chunk))
    await fs.appendFile(path, chunk, 'utf8')
    this.sizes.set(path, (this.sizes.get(path) ?? 0) + Buffer.byteLength(chunk))
  }

  private appendSync(chunk: string): void {
    const path = this.resolvePath(Buffer.byteLength(chunk))
    appendFileSync(path, chunk, 'utf8')
    this.sizes.set(path, (this.sizes.get(path) ?? 0) + Buffer.byteLength(chunk))
  }

  /** 写前尺寸检查：当前日文件超限则滚动到 `.1`、`.2`…（最多 9 片）。 */
  private resolvePath(incomingBytes: number): string {
    const base = join(this.dir, `ginko-${dayKey(this.now())}.jsonl`)
    let path = base
    let index = 0
    let size = this.sizeOf(path)
    while (size > 0 && size + incomingBytes > this.maxFileBytes) {
      index += 1
      path = `${base}.${index}`
      size = this.sizeOf(path)
      if (index >= 9) break
    }
    return path
  }

  private sizeOf(path: string): number {
    const cached = this.sizes.get(path)
    if (cached !== undefined) return cached
    try {
      const size = statSync(path).size
      this.sizes.set(path, size)
      return size
    } catch {
      return 0
    }
  }

  /** 启动清理：超期日文件与总字节超量（优先删最旧）。 */
  private cleanup(): void {
    const cutoff = this.now() - this.retentionDays * DAY_MS
    const entries: Array<{ path: string; day: number; size: number }> = []
    for (const name of readdirSync(this.dir)) {
      const day = fileDay(name)
      if (day === null) continue
      const path = join(this.dir, name)
      let size = 0
      try {
        size = statSync(path).size
      } catch {
        continue
      }
      if (day < cutoff) {
        try {
          rmSync(path, { force: true })
        } catch {
          // 删除失败不阻塞启动
        }
        continue
      }
      entries.push({ path, day, size })
    }
    entries.sort((a, b) => a.day - b.day)
    let total = entries.reduce((sum, entry) => sum + entry.size, 0)
    for (const entry of entries) {
      if (total <= this.totalMaxBytes) break
      try {
        rmSync(entry.path, { force: true })
        total -= entry.size
      } catch {
        // 删除失败时保留（不能因此阻塞）
      }
    }
  }
}
