/**
 * 只追加审计时间线（两阶段 + 哈希链 + 单一串行异步持久化 + 断电 EOF 截断隔离 + 媒体轮转）。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §7、`docs/design/invariants.md` I19、
 * `docs/design/02-control/security.md` S7。
 *
 * 铁律：
 * - 使用标准 `node:crypto` SHA-256（彻底移除手写查表）；
 * - 零主线程 `fsyncSync`：所有落盘耐久性均经单一串行异步 `fdatasync` 队列完成；
 * - 写入/`fdatasync` 异常时尝试截断回滚；若回滚失败则 fail-closed 锁链并触发 `onChainBroken` 告警；
 * - 断电导致的 EOF 截断尾行自动隔离至 `quarantine-*.corrupt` 并向链尾追加显式恢复标记行（跨月首行截断自动承接上月链头，篡改完整行一律 fail-closed）；
 * - `rotate()` 按保留天数清理 `audit/media` 过期媒体（`mediaPurged`）。
 */
import { createHash } from 'node:crypto'
import {
  closeSync,
  createReadStream,
  existsSync,
  fdatasync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { GinkoError, newId } from '@ginko/browser-core'
import type { Clock } from '@ginko/browser-core'

export type AuditTier = 'read' | 'act' | 'act.lent' | 'platform.write' | 'data.write' | 'system' | 'human-only'

export type AuditPhase = 'intent' | 'result' | 'result_unknown'

export type AuditLine = {
  auditId: string
  /** 安装级单调序号（从 1 开始，跨月不重置）。 */
  auditSeq: number
  phase: AuditPhase
  /** `result` / `result_unknown` 指回对应 intent 行。 */
  originAuditId?: string
  /** 上一行链头（创世为 64 个 0）。 */
  prevHash: string
  /** 本行哈希（不含 hash 字段的规范化 JSON 的 sha256）。 */
  hash: string
  ts: number
  clientId: string
  capability: string
  tier: AuditTier
  sessionId: string | null
  tabId: string | null
  entityRef: string | null
  /** 脱敏参数（只允许 `[REDACTED]` 形式；禁止明文凭据）。 */
  paramsRedacted: Record<string, unknown>
  authBasis: string
  resultCode: string | null
  resultState: string
  traceId?: string | null
  callId?: string | null
  decisionId?: string | null
  [extra: string]: unknown
}

export type AuditRecordInput = {
  clientId: string
  capability: string
  tier: AuditTier
  sessionId?: string | null
  tabId?: string | null
  entityRef?: string | null
  paramsRedacted?: Record<string, unknown>
  authBasis?: string
  traceId?: string | null
  callId?: string | null
  decisionId?: string | null
  extra?: Record<string, unknown>
}

export type AuditResultInput = {
  originAuditId: string
  clientId?: string
  capability?: string
  tier?: AuditTier
  sessionId?: string | null
  tabId?: string | null
  resultCode?: string | null
  resultState?: string
  traceId?: string | null
  callId?: string | null
  decisionId?: string | null
  extra?: Record<string, unknown>
}

export type AuditWriter = {
  ensureDir(path: string): void
  appendLine(filePath: string, line: string, options?: { sync?: boolean }): void
  appendLinesDurably?(filePath: string, lines: readonly string[]): Promise<void>
  flush?(): Promise<void>
  readFile(filePath: string): string
  readTailLines?(filePath: string, maxLines: number): string[]
  readdir(dir: string): string[]
  exists(filePath: string): boolean
  close?(): void
}

const GENESIS_HASH = '0'.repeat(64)
const TAIL_READ_CHUNK_BYTES = 64 * 1024
const RECENT_RING_CAPACITY = 2_000
const ASYNC_FSYNC_COALESCE_MS = 120
const DEFAULT_MEDIA_RETENTION_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

function sha256HexUtf8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function readFileTailLines(filePath: string, maxLines: number): string[] {
  return readFileTailMappedLines(filePath, maxLines, (raw) => raw)
}

function readFileTailMappedLines<T>(filePath: string, maxLines: number, map: (raw: string) => T | null): T[] {
  if (maxLines <= 0) return []
  const fd = openSync(filePath, 'r')
  try {
    const totalSize = fstatSync(fd).size
    if (totalSize <= 0) return []
    let position = totalSize
    let carry: Buffer = Buffer.alloc(0)
    const collectedReversed: T[] = []
    while (position > 0 && collectedReversed.length < maxLines) {
      const readLen = Math.min(TAIL_READ_CHUNK_BYTES, position)
      position -= readLen
      const buf = Buffer.allocUnsafe(readLen)
      const bytesRead = readSync(fd, buf, 0, readLen, position)
      const combined =
        carry.length > 0 ? Buffer.concat([buf.subarray(0, bytesRead), carry]) : buf.subarray(0, bytesRead)
      const firstNewline = position > 0 ? combined.indexOf(0x0a) : -1
      const decodeSlice = firstNewline >= 0 ? combined.subarray(firstNewline + 1) : position > 0 ? null : combined
      carry = firstNewline >= 0 ? combined.subarray(0, firstNewline) : position > 0 ? combined : Buffer.alloc(0)
      if (decodeSlice === null || decodeSlice.length === 0) continue
      const parts = decodeSlice.toString('utf8').split('\n')
      for (let i = parts.length - 1; i >= 0 && collectedReversed.length < maxLines; i -= 1) {
        const trimmed = parts[i]?.trim() ?? ''
        if (trimmed === '') continue
        const mapped = map(trimmed)
        if (mapped !== null) collectedReversed.push(mapped)
      }
    }
    collectedReversed.reverse()
    return collectedReversed
  } finally {
    closeSync(fd)
  }
}

function tagRollbackFailed(error: unknown): Error {
  const err = error instanceof Error ? error : new Error(String(error))
  ;(err as Error & { truncateRollbackFailed?: boolean }).truncateRollbackFailed = true
  return err
}

function hasTruncateRollbackFailed(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { truncateRollbackFailed?: unknown }).truncateRollbackFailed === true
  )
}

function nodeWriter(): AuditWriter {
  let activePath: string | null = null
  let activeFd: number | null = null
  let dirtyUnfsynced = false
  let writeGen = 0
  let fsyncTimer: NodeJS.Timeout | null = null
  let durableChain: Promise<void> = Promise.resolve()
  const inFlightSyncByFd = new Map<number, number>()
  const deferredCloseFds = new Set<number>()

  const closeFdSafely = (fd: number): void => {
    if ((inFlightSyncByFd.get(fd) ?? 0) > 0) {
      deferredCloseFds.add(fd)
      return
    }
    deferredCloseFds.delete(fd)
    try {
      closeSync(fd)
    } catch {
      // 忽略重复关闭
    }
  }

  const clearFsyncTimer = (): void => {
    if (fsyncTimer !== null) {
      clearTimeout(fsyncTimer)
      fsyncTimer = null
    }
  }

  const enqueueAsyncFdatasync = (fd: number, targetGen: number, rollbackPreSize?: number): Promise<void> => {
    inFlightSyncByFd.set(fd, (inFlightSyncByFd.get(fd) ?? 0) + 1)
    const run = (): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        fdatasync(fd, (error) => {
          const nextCount = (inFlightSyncByFd.get(fd) ?? 1) - 1
          if (nextCount <= 0) {
            inFlightSyncByFd.delete(fd)
            if (deferredCloseFds.has(fd)) closeFdSafely(fd)
          } else {
            inFlightSyncByFd.set(fd, nextCount)
          }
          if (error !== null) {
            if (rollbackPreSize !== undefined && activeFd === fd && writeGen === targetGen) {
              try {
                ftruncateSync(fd, rollbackPreSize)
                resetBrokenActive()
                reject(error)
              } catch {
                resetBrokenActive()
                reject(tagRollbackFailed(error))
              }
              return
            }
            if (activeFd === fd) resetBrokenActive()
            reject(error)
            return
          }
          if (activeFd === fd && writeGen === targetGen) {
            dirtyUnfsynced = false
          }
          resolve()
        })
      })
    const step = durableChain.then(run, run)
    durableChain = step.catch(() => undefined)
    return step
  }

  const flushAndCloseActive = (): void => {
    clearFsyncTimer()
    if (activeFd !== null) {
      const fd = activeFd
      const needsSync = dirtyUnfsynced
      const targetGen = writeGen
      activeFd = null
      activePath = null
      dirtyUnfsynced = false
      if (needsSync) {
        deferredCloseFds.add(fd)
        void enqueueAsyncFdatasync(fd, targetGen).catch(() => undefined)
      } else {
        closeFdSafely(fd)
      }
    }
  }

  const resetBrokenActive = (): void => {
    const brokenFd = activeFd
    activeFd = null
    activePath = null
    dirtyUnfsynced = false
    clearFsyncTimer()
    if (brokenFd !== null) closeFdSafely(brokenFd)
  }

  const ensureActiveFd = (filePath: string): number => {
    if (activePath !== filePath || activeFd === null) {
      flushAndCloseActive()
      activeFd = openSync(filePath, 'a+')
      activePath = filePath
    }
    return activeFd
  }

  const scheduleCoalescedFsync = (): void => {
    if (fsyncTimer !== null) return
    fsyncTimer = setTimeout(() => {
      fsyncTimer = null
      const fd = activeFd
      if (fd === null || !dirtyUnfsynced) return
      void enqueueAsyncFdatasync(fd, writeGen).catch(() => undefined)
    }, ASYNC_FSYNC_COALESCE_MS)
    fsyncTimer.unref?.()
  }

  return {
    ensureDir(path) {
      mkdirSync(path, { recursive: true })
    },
    appendLine(filePath, line, options) {
      const fd = ensureActiveFd(filePath)
      const preSize = fstatSync(fd).size
      try {
        writeSync(fd, line)
        writeGen += 1
        dirtyUnfsynced = true
        if (options?.sync !== false) {
          clearFsyncTimer()
          void enqueueAsyncFdatasync(fd, writeGen).catch(() => undefined)
        } else {
          scheduleCoalescedFsync()
        }
      } catch (error) {
        let rollbackFailed = false
        try {
          ftruncateSync(fd, preSize)
        } catch {
          rollbackFailed = true
        }
        resetBrokenActive()
        throw rollbackFailed ? tagRollbackFailed(error) : error
      }
    },
    appendLinesDurably(filePath, lines) {
      if (lines.length === 0) return Promise.resolve()
      const fd = ensureActiveFd(filePath)
      const preSize = fstatSync(fd).size
      const payload = lines.length === 1 ? lines[0]! : lines.join('')
      try {
        writeSync(fd, payload)
        writeGen += 1
        dirtyUnfsynced = true
      } catch (error) {
        let rollbackFailed = false
        try {
          ftruncateSync(fd, preSize)
        } catch {
          rollbackFailed = true
        }
        resetBrokenActive()
        throw rollbackFailed ? tagRollbackFailed(error) : error
      }
      clearFsyncTimer()
      return enqueueAsyncFdatasync(fd, writeGen, preSize)
    },
    async flush() {
      clearFsyncTimer()
      if (activeFd !== null && dirtyUnfsynced) {
        await enqueueAsyncFdatasync(activeFd, writeGen)
      } else {
        await durableChain
      }
    },
    readFile(path) {
      return readFileSync(path, 'utf8')
    },
    readTailLines(path, maxLines) {
      return readFileTailLines(path, maxLines)
    },
    readdir(dir) {
      return readdirSync(dir)
    },
    exists(path) {
      return existsSync(path)
    },
    close() {
      flushAndCloseActive()
    },
  }
}

function isJsonUnserializable(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol'
}

function fastJsonString(value: string): string {
  const len = value.length
  if (len <= 128) {
    let clean = true
    for (let i = 0; i < len; i += 1) {
      const c = value.charCodeAt(i)
      if (c < 0x20 || c >= 0x7f || c === 34 || c === 92) {
        clean = false
        break
      }
    }
    if (clean) return `"${value}"`
  }
  return JSON.stringify(value)
}

function fastJsonNullableString(value: string | null): string {
  return value === null ? 'null' : fastJsonString(value)
}

const ESCAPED_KEY_COLON_CACHE = new Map<string, string>()

function escapedKeyColon(key: string): string {
  let cached = ESCAPED_KEY_COLON_CACHE.get(key)
  if (cached === undefined) {
    if (ESCAPED_KEY_COLON_CACHE.size >= 4_096) ESCAPED_KEY_COLON_CACHE.clear()
    cached = `${fastJsonString(key)}:`
    ESCAPED_KEY_COLON_CACHE.set(key, cached)
  }
  return cached
}

/** 规范化 JSON（键排序、数组保序、与 JSON.stringify/JSON.parse 往返语义一致），用于稳定求哈希。 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  const t = typeof value
  if (t === 'string') return fastJsonString(value as string)
  if (t === 'number') return Number.isFinite(value as number) ? String(value) : 'null'
  if (t === 'boolean') return (value as boolean) ? 'true' : 'false'
  if (t !== 'object') return 'null'

  const maybeToJson = (value as { toJSON?: unknown }).toJSON
  if (maybeToJson !== undefined && typeof maybeToJson === 'function') {
    return canonicalJson((maybeToJson as () => unknown).call(value))
  }

  if (Array.isArray(value)) {
    const len = value.length
    if (len === 0) return '[]'
    let out = `[${canonicalJson(value[0])}`
    for (let i = 1; i < len; i += 1) {
      out += `,${canonicalJson(value[i])}`
    }
    return `${out}]`
  }

  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  const keyLen = keys.length
  if (keyLen === 0) return '{}'
  if (keyLen === 2) {
    const k0 = keys[0]!
    const k1 = keys[1]!
    if (k0 > k1) {
      keys[0] = k1
      keys[1] = k0
    }
  } else if (keyLen > 2 && keyLen <= 16) {
    for (let i = 1; i < keyLen; i += 1) {
      const cur = keys[i]!
      let j = i - 1
      while (j >= 0 && keys[j]! > cur) {
        keys[j + 1] = keys[j]!
        j -= 1
      }
      keys[j + 1] = cur
    }
  } else if (keyLen > 16) {
    keys.sort()
  }

  let out = '{'
  let first = true
  for (let i = 0; i < keyLen; i += 1) {
    const key = keys[i]!
    let propValue = record[key]
    if (propValue === undefined) continue
    let valJson: string
    if (propValue === null) {
      valJson = 'null'
    } else {
      const pt = typeof propValue
      if (pt === 'string') {
        valJson = fastJsonString(propValue as string)
      } else if (pt === 'number') {
        valJson = Number.isFinite(propValue as number) ? String(propValue) : 'null'
      } else if (pt === 'boolean') {
        valJson = (propValue as boolean) ? 'true' : 'false'
      } else if (pt === 'object') {
        const propToJson = (propValue as { toJSON?: unknown }).toJSON
        if (propToJson !== undefined && typeof propToJson === 'function') {
          propValue = (propToJson as () => unknown).call(propValue)
          if (isJsonUnserializable(propValue)) continue
        }
        valJson = canonicalJson(propValue)
      } else {
        continue
      }
    }
    if (first) {
      out += `${escapedKeyColon(key)}${valJson}`
      first = false
    } else {
      out += `,${escapedKeyColon(key)}${valJson}`
    }
  }
  return `${out}}`
}

function hashOf(lineWithoutHash: Record<string, unknown>): string {
  return sha256HexUtf8(canonicalJson(lineWithoutHash))
}

let cachedMonthStartMs = 0
let cachedMonthEndMs = 0
let cachedMonthKey = ''

/** 审计月份键（UTC，`audit-YYYY-MM.jsonl`）。 */
export function auditMonthKey(timestamp: number): string {
  if (cachedMonthKey !== '' && timestamp >= cachedMonthStartMs && timestamp < cachedMonthEndMs) {
    return cachedMonthKey
  }
  const date = new Date(timestamp)
  const year = date.getUTCFullYear()
  const monthIdx = date.getUTCMonth()
  const key = `${year}-${String(monthIdx + 1).padStart(2, '0')}`
  const startMs = Date.UTC(year, monthIdx, 1)
  const endMs = Date.UTC(year, monthIdx + 1, 1)
  if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
    cachedMonthStartMs = startMs
    cachedMonthEndMs = endMs
    cachedMonthKey = key
  }
  return key
}

const AUDIT_FILE_PATTERN = /^audit-(\d{4})-(\d{2})\.jsonl$/

export type AuditLogOptions = {
  dir: string
  clock: Clock
  writer?: AuditWriter
  installId?: string
  idGenerator?: (now: number) => string
  /** 审计链回滚失败或不可恢复落盘异常时的熔断回调（用于触发 ControlGate.recordResultUnknown）。 */
  onChainBroken?: (info: { reason: string; cause: string }) => void
}

export type AuditRotateResult = {
  purgedFiles: number
  mediaPurged: number
}

export class AuditLog {
  private readonly dir: string
  private readonly mediaDir: string
  private readonly clock: Clock
  private readonly writer: AuditWriter
  private readonly usingDefaultFsWriter: boolean
  private readonly installId?: string
  private readonly idGenerator: (now: number) => string
  private readonly onChainBroken?: (info: { reason: string; cause: string }) => void
  private seq = 0
  private headHash = GENESIS_HASH
  private lastFile: string | null = null
  private cachedJoinedFile: string | null = null
  private cachedJoinedPath = ''
  private readonly listeners = new Set<(line: AuditLine) => void>()
  private recentBuf: AuditLine[] = []
  private recentStart = 0
  private recentComplete = false
  private pendingIntentBatch: Array<{
    input: AuditRecordInput
    ts: number
    resolve: (line: AuditLine) => void
    reject: (error: unknown) => void
  }> = []
  private intentFlushScheduled = false
  private intentFlushActive = false
  private intentFlushTail: Promise<void> = Promise.resolve()
  private closed = false
  private chainBrokenError: GinkoError | null = null
  private inFlightIntentSyncs = 0
  private deferredListenerLines: AuditLine[] = []

  constructor(options: AuditLogOptions) {
    this.dir = options.dir
    this.mediaDir = join(options.dir, 'media')
    this.clock = options.clock
    this.usingDefaultFsWriter = options.writer === undefined
    this.writer = options.writer ?? nodeWriter()
    if (options.installId !== undefined) this.installId = options.installId
    if (options.onChainBroken !== undefined) this.onChainBroken = options.onChainBroken
    this.idGenerator = options.idGenerator ?? ((now) => newId('aud', now))
    this.writer.ensureDir(this.dir)
    this.writer.ensureDir(this.mediaDir)
    this.recoverChainHead()
  }

  get isChainBroken(): boolean {
    return this.chainBrokenError !== null
  }

  async flush(): Promise<void> {
    while (this.intentFlushScheduled || this.pendingIntentBatch.length > 0) {
      await Promise.resolve()
      await this.intentFlushTail
    }
    await this.intentFlushTail
    await this.writer.flush?.()
  }

  get directory(): string {
    return this.dir
  }

  get mediaDirectory(): string {
    return this.mediaDir
  }

  get state(): { auditSeq: number; headHash: string; lastFile: string | null } {
    return { auditSeq: this.seq, headHash: this.headHash, lastFile: this.lastFile }
  }

  appendIntent(input: AuditRecordInput): AuditLine {
    return this.append({
      phase: 'intent',
      input,
      resultCode: null,
      resultState: 'intent',
    })
  }

  appendIntentAsync(input: AuditRecordInput): Promise<AuditLine> {
    if (this.closed) {
      return Promise.reject(this.closedError('intent'))
    }
    if (this.chainBrokenError !== null) {
      return Promise.reject(this.chainBrokenError)
    }
    if (typeof this.writer.appendLinesDurably !== 'function') {
      try {
        return Promise.resolve(this.appendIntent(input))
      } catch (error) {
        return Promise.reject(error)
      }
    }
    return new Promise<AuditLine>((resolve, reject) => {
      this.pendingIntentBatch.push({ input, ts: this.clock.now(), resolve, reject })
      if (!this.intentFlushScheduled) {
        this.intentFlushScheduled = true
        queueMicrotask(() => {
          this.intentFlushScheduled = false
          const batch = this.pendingIntentBatch.splice(0)
          if (batch.length === 0) return
          if (!this.intentFlushActive) {
            this.intentFlushTail = this.runTrackedFlush(batch)
          } else {
            const runFlush = () => this.runTrackedFlush(batch)
            this.intentFlushTail = this.intentFlushTail.then(runFlush, runFlush)
          }
        })
      }
    })
  }

  appendEvent(input: AuditRecordInput): AuditLine {
    return this.append({
      phase: 'result',
      input,
      resultCode: 'OK',
      resultState: 'recorded',
    })
  }

  appendResult(input: AuditResultInput): AuditLine {
    return this.append({
      phase: 'result',
      input: {
        clientId: input.clientId ?? '',
        capability: input.capability ?? '',
        tier: input.tier ?? 'read',
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
        ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
        ...(input.callId !== undefined ? { callId: input.callId } : {}),
        ...(input.decisionId !== undefined ? { decisionId: input.decisionId } : {}),
        ...(input.extra ?? {}),
      },
      originAuditId: input.originAuditId,
      resultCode: input.resultCode ?? 'OK',
      resultState: input.resultState ?? 'succeeded',
      extra: input.extra,
    })
  }

  markResultUnknown(originAuditId: string, reason: string): boolean {
    try {
      this.append({
        phase: 'result_unknown',
        input: { clientId: '', capability: '', tier: 'read' },
        originAuditId,
        resultCode: 'AUDIT_RESULT_UNKNOWN',
        resultState: 'unknown',
        extra: { reason },
      })
      return true
    } catch {
      return false
    }
  }

  /**
   * 轮转清理过期审计媒体附件（`audit/media/*`）与历史隔离文件，不删改只追加 JSONL 审计链。
   */
  rotate(options: { retentionDays?: number } = {}): AuditRotateResult {
    const retentionDays = Math.max(1, Math.floor(options.retentionDays ?? DEFAULT_MEDIA_RETENTION_DAYS))
    const cutoffMs = this.clock.now() - retentionDays * DAY_MS
    let mediaPurged = 0
    let purgedFiles = 0

    if (this.usingDefaultFsWriter && existsSync(this.mediaDir)) {
      for (const name of readdirSync(this.mediaDir)) {
        const full = join(this.mediaDir, name)
        try {
          const st = lstatSync(full)
          if (!st.isFile() || st.isSymbolicLink()) continue
          if (st.mtimeMs < cutoffMs) {
            unlinkSync(full)
            mediaPurged += 1
          }
        } catch {
          // 跳过并发消失的单个文件
        }
      }
    }

    if (this.usingDefaultFsWriter && existsSync(this.dir)) {
      for (const name of readdirSync(this.dir)) {
        if (!name.startsWith('quarantine-') || !name.endsWith('.corrupt')) continue
        const full = join(this.dir, name)
        try {
          const st = lstatSync(full)
          if (!st.isFile() || st.isSymbolicLink()) continue
          if (st.mtimeMs < cutoffMs) {
            unlinkSync(full)
            purgedFiles += 1
          }
        } catch {
          // 跳过并发消失的文件
        }
      }
    }

    return { purgedFiles, mediaPurged }
  }

  onAppend(listener: (line: AuditLine) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readRecent(limit = 200): AuditLine[] {
    return this.readPage(limit).lines
  }

  readPage(
    limit = 200,
    options: { beforeSeq?: number; tier?: string } = {},
  ): { lines: AuditLine[]; hasMore: boolean; nextBeforeSeq?: number } {
    const clamped = Math.max(1, Math.min(limit, RECENT_RING_CAPACITY))
    const beforeSeq = options.beforeSeq
    const tier =
      typeof options.tier === 'string' && options.tier !== '' && options.tier !== 'all' ? options.tier : undefined

    const matches = (line: AuditLine): boolean => {
      if (beforeSeq !== undefined && line.auditSeq >= beforeSeq) return false
      if (tier !== undefined && line.tier !== tier) return false
      return true
    }

    const finalize = (matched: AuditLine[]): { lines: AuditLine[]; hasMore: boolean; nextBeforeSeq?: number } => {
      const hasMore = matched.length > clamped
      const page = hasMore ? matched.slice(-clamped) : matched
      const first = page[0]
      return {
        lines: page,
        hasMore,
        ...(hasMore && first !== undefined ? { nextBeforeSeq: first.auditSeq } : {}),
      }
    }

    const activeLen = this.recentBuf.length - this.recentStart

    if (beforeSeq === undefined && tier === undefined && (this.recentComplete || activeLen >= clamped + 1)) {
      const end = this.recentBuf.length
      const hasMore = activeLen > clamped
      const page = this.recentBuf.slice(hasMore ? end - clamped : this.recentStart, end)
      const first = page[0]
      return {
        lines: page,
        hasMore,
        ...(hasMore && first !== undefined ? { nextBeforeSeq: first.auditSeq } : {}),
      }
    }

    if (this.recentComplete) {
      const matched: AuditLine[] = []
      for (let i = this.recentStart; i < this.recentBuf.length; i += 1) {
        const item = this.recentBuf[i]!
        if (matches(item)) matched.push(item)
      }
      return finalize(matched)
    }

    if (typeof this.writer.readTailLines !== 'function') {
      const all = this.readAll()
      this.recentBuf = all.slice(-RECENT_RING_CAPACITY)
      this.recentStart = 0
      this.recentComplete = all.length <= RECENT_RING_CAPACITY
      return finalize(all.filter(matches))
    }

    const files = this.listAuditFiles()
    const chunksReversed: AuditLine[][] = []
    let remaining = clamped + 1
    for (let index = files.length - 1; index >= 0 && remaining > 0; index -= 1) {
      const file = files[index]!
      const filePath = this.resolveFilePath(file)
      const parsed: AuditLine[] = []
      if (beforeSeq === undefined && tier === undefined) {
        const rawLines = this.writer.readTailLines(filePath, remaining)
        for (const raw of rawLines) parsed.push(JSON.parse(raw) as AuditLine)
      } else if (this.usingDefaultFsWriter) {
        const matchedLines = readFileTailMappedLines(filePath, remaining, (raw) => {
          const item = JSON.parse(raw) as AuditLine
          return matches(item) ? item : null
        })
        parsed.push(...matchedLines)
      } else {
        const text = this.writer.readFile(filePath)
        const matched: AuditLine[] = []
        for (const raw of text.split('\n')) {
          if (raw.trim() === '') continue
          const item = JSON.parse(raw) as AuditLine
          if (matches(item)) matched.push(item)
        }
        parsed.push(...matched.slice(-remaining))
      }
      if (parsed.length === 0) continue
      chunksReversed.push(parsed)
      remaining -= parsed.length
    }
    chunksReversed.reverse()
    const combined = chunksReversed.flat()
    if (beforeSeq === undefined && tier === undefined && combined.length > activeLen) {
      this.recentBuf = combined.slice(-RECENT_RING_CAPACITY)
      this.recentStart = 0
      if (remaining > 0) this.recentComplete = true
    }
    return finalize(combined)
  }

  close(): void {
    this.closed = true
    if (this.pendingIntentBatch.length > 0) {
      const closedErr = this.closedError('intent')
      const queued = this.pendingIntentBatch.splice(0)
      for (const entry of queued) entry.reject(closedErr)
    }
    this.writer.close?.()
  }

  readAll(): AuditLine[] {
    const files = this.listAuditFiles()
    const lines: AuditLine[] = []
    for (const file of files) {
      const text = this.writer.readFile(join(this.dir, file))
      for (const raw of text.split('\n')) {
        if (raw.trim() === '') continue
        lines.push(JSON.parse(raw) as AuditLine)
      }
    }
    return lines
  }

  verifyChain(): { ok: boolean; brokenAtSeq: number | null } {
    let expectedPrev = GENESIS_HASH
    let expectedSeq = 1
    for (const line of this.readAll()) {
      if (line.auditSeq !== expectedSeq) return { ok: false, brokenAtSeq: line.auditSeq }
      if (line.prevHash !== expectedPrev) return { ok: false, brokenAtSeq: line.auditSeq }
      const { hash, ...rest } = line
      if (hashOf(rest) !== hash) return { ok: false, brokenAtSeq: line.auditSeq }
      expectedPrev = hash
      expectedSeq += 1
    }
    return { ok: true, brokenAtSeq: null }
  }

  /**
   * 异步流式校验哈希链（恒定内存 `createReadStream` + `readline`，零内联 eval 字符串 worker）。
   */
  async verifyChainAsync(): Promise<{ ok: boolean; brokenAtSeq: number | null }> {
    while (this.intentFlushScheduled || this.pendingIntentBatch.length > 0) {
      await Promise.resolve()
      await this.intentFlushTail
    }
    await this.intentFlushTail
    if (!this.usingDefaultFsWriter) return this.verifyChain()
    const filePaths = this.listAuditFiles().map((file) => join(this.dir, file))
    if (filePaths.length === 0) return { ok: true, brokenAtSeq: null }

    let expectedPrev = GENESIS_HASH
    let expectedSeq = 1
    for (const filePath of filePaths) {
      const stream = createReadStream(filePath, { encoding: 'utf8' })
      const rl = createInterface({ input: stream, crlfDelay: Infinity })
      try {
        for await (const raw of rl) {
          const trimmed = raw.trim()
          if (trimmed === '') continue
          const line = JSON.parse(trimmed) as AuditLine
          if (line.auditSeq !== expectedSeq || line.prevHash !== expectedPrev) {
            return { ok: false, brokenAtSeq: typeof line.auditSeq === 'number' ? line.auditSeq : expectedSeq }
          }
          const { hash, ...rest } = line
          if (hashOf(rest) !== hash) {
            return { ok: false, brokenAtSeq: line.auditSeq }
          }
          expectedPrev = hash
          expectedSeq += 1
        }
      } finally {
        rl.close()
        stream.destroy()
      }
    }
    return { ok: true, brokenAtSeq: null }
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  private listAuditFiles(): string[] {
    return this.writer
      .readdir(this.dir)
      .filter((name) => AUDIT_FILE_PATTERN.test(name))
      .sort()
  }

  private parseAndVerifyLine(raw: string): AuditLine | null {
    try {
      const parsed = JSON.parse(raw) as Partial<AuditLine>
      if (typeof parsed.auditSeq !== 'number' || typeof parsed.hash !== 'string') return null
      const { hash, ...rest } = parsed as AuditLine
      if (hashOf(rest) !== hash) return null
      return parsed as AuditLine
    } catch {
      return null
    }
  }

  private readLastValidLineFromFiles(
    files: readonly string[],
  ): { line: AuditLine; file: string } | 'empty' | 'corrupt' {
    for (let index = files.length - 1; index >= 0; index -= 1) {
      const file = files[index]!
      const filePath = join(this.dir, file)
      const tail = readFileTailLines(filePath, 1)
      const lastRaw = tail[tail.length - 1]
      if (lastRaw === undefined) continue
      const verified = this.parseAndVerifyLine(lastRaw)
      if (verified === null) return 'corrupt'
      return { line: verified, file }
    }
    return 'empty'
  }

  /**
   * 断电 EOF 截断尾行隔离恢复：仅当最新审计文件末尾出现未写完的半截 JSON 行时，
   * 将截断残片隔离到 `quarantine-<file>-<ts>.corrupt`，将文件截断回上一条合法完整行，
   * 并追加显式恢复审计标记（`event.audit_eof_recovered`）；若为新月度文件首行截断，
   * 则向上回溯前序月度文件的真实链头（绝不归零 seq/GENESIS_HASH）；若前序行损坏或尾行系篡改则 fail-closed。
   */
  private tryQuarantineTornEof(
    file: string,
    previousFiles: readonly string[],
  ): { seq: number; hash: string; quarantinedBytes: number } | null {
    if (!this.usingDefaultFsWriter) return null
    const filePath = join(this.dir, file)
    const rawBuf = readFileSync(filePath)
    if (rawBuf.length === 0) return null
    const text = rawBuf.toString('utf8')
    const lines = text.split('\n')
    // 剔除末尾因 trailing newline 产生的空元素
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    if (lines.length === 0) return null

    // 只允许修复末尾 1 行（断电截断写入 EOF 特征）；若尾行是完整合法 JSON 则属于哈希篡改而非 EOF 截断，必须 fail-closed
    const tornTail = lines.pop()!
    try {
      const parsedTail = JSON.parse(tornTail)
      if (parsedTail !== null && typeof parsedTail === 'object') return null
    } catch {
      // 确认为半截 JSON 截断尾行，允许隔离
    }

    let validText = ''
    let recoveredSeq = 0
    let recoveredHash = GENESIS_HASH
    if (lines.length > 0) {
      const prevRaw = lines[lines.length - 1]!.trim()
      const parsedPrev = this.parseAndVerifyLine(prevRaw)
      if (parsedPrev === null) return null
      recoveredSeq = parsedPrev.auditSeq
      recoveredHash = parsedPrev.hash
      validText = `${lines.join('\n')}\n`
    } else if (previousFiles.length > 0) {
      const prevMonth = this.readLastValidLineFromFiles(previousFiles)
      if (prevMonth === 'corrupt') return null
      if (prevMonth !== 'empty') {
        recoveredSeq = prevMonth.line.auditSeq
        recoveredHash = prevMonth.line.hash
      }
    }

    const validByteLen = Buffer.byteLength(validText, 'utf8')
    const quarantinedBuf = rawBuf.subarray(validByteLen)
    const quarantinePath = join(this.dir, `quarantine-${file}-${this.clock.now()}.corrupt`)
    writeFileSync(quarantinePath, quarantinedBuf)
    truncateSync(filePath, validByteLen)
    return { seq: recoveredSeq, hash: recoveredHash, quarantinedBytes: quarantinedBuf.byteLength }
  }

  private recoverChainHead(): void {
    const files = this.listAuditFiles()
    if (files.length === 0) {
      this.recentComplete = true
      return
    }
    for (let index = files.length - 1; index >= 0; index -= 1) {
      const file = files[index]!
      let lastRaw: string | undefined
      if (typeof this.writer.readTailLines === 'function') {
        const tail = this.writer.readTailLines(join(this.dir, file), 1)
        lastRaw = tail[tail.length - 1]
      } else {
        const text = this.writer.readFile(join(this.dir, file))
        const lines = text.split('\n').filter((line) => line.trim() !== '')
        lastRaw = lines[lines.length - 1]
      }
      if (lastRaw === undefined) continue
      let parsed: Partial<AuditLine>
      try {
        parsed = JSON.parse(lastRaw) as Partial<AuditLine>
      } catch {
        // 仅对最新一个非空文件尝试 EOF 截断隔离；历史月度文件损坏直接 fail-closed
        if (index === files.length - 1) {
          const recovered = this.tryQuarantineTornEof(file, files.slice(0, index))
          if (recovered !== null) {
            this.seq = recovered.seq
            this.headHash = recovered.hash
            this.lastFile = file
            this.appendEvent({
              clientId: 'system',
              capability: 'event.audit_eof_recovered',
              tier: 'system',
              authBasis: 'recovery',
              paramsRedacted: {
                file,
                quarantinedBytes: recovered.quarantinedBytes,
                recoveredAtSeq: recovered.seq,
              },
            })
            return
          }
        }
        throw new GinkoError('STAGE_UNAVAILABLE', '审计文件损坏，无法恢复链头', {
          reason: 'audit_corrupt',
          file,
        })
      }
      if (typeof parsed.auditSeq !== 'number' || typeof parsed.hash !== 'string') {
        throw new GinkoError('STAGE_UNAVAILABLE', '审计文件损坏，无法恢复链头', {
          reason: 'audit_corrupt',
          file,
        })
      }
      const { hash, ...rest } = parsed as AuditLine
      if (hashOf(rest) !== hash) {
        throw new GinkoError('STAGE_UNAVAILABLE', '审计尾行哈希校验失败（疑似篡改），拒绝恢复链头', {
          reason: 'audit_corrupt',
          file,
        })
      }
      this.seq = parsed.auditSeq
      this.headHash = hash
      this.lastFile = file
      return
    }
    this.recentComplete = true
  }

  private resolveFilePath(file: string): string {
    if (file === this.cachedJoinedFile) return this.cachedJoinedPath
    const full = join(this.dir, file)
    this.cachedJoinedFile = file
    this.cachedJoinedPath = full
    return full
  }

  private targetFileFor(timestamp: number): string {
    const candidate = `audit-${auditMonthKey(timestamp)}.jsonl`
    if (this.lastFile !== null && candidate < this.lastFile) {
      return this.lastFile
    }
    return candidate
  }

  private buildLine(
    options: {
      phase: AuditPhase
      input: AuditRecordInput
      originAuditId?: string
      resultCode: string | null
      resultState: string
      extra?: Record<string, unknown>
    },
    seq: number,
    prevHash: string,
    nowOverride?: number,
    fileOverride?: string,
  ): { file: string; line: AuditLine; serialized: string } {
    const now = nowOverride ?? this.clock.now()
    const file = fileOverride ?? this.targetFileFor(now)
    const auditId = this.idGenerator(now)
    const input = options.input
    const hasInputExtra = input.extra !== undefined
    const hasOptionsExtra = options.extra !== undefined

    if (!hasInputExtra && !hasOptionsExtra) {
      const authBasis = input.authBasis ?? 'policy'
      const callId = input.callId
      const capability = input.capability
      const clientId = input.clientId
      const decisionId = input.decisionId
      const entityRef = input.entityRef ?? null
      const installId = this.installId
      const originAuditId = options.originAuditId
      const rawParamsRedacted = input.paramsRedacted
      const paramsRedacted = rawParamsRedacted ?? {}
      const paramsJson = rawParamsRedacted === undefined ? '{}' : canonicalJson(rawParamsRedacted)
      const phase = options.phase
      const resultCode = options.resultCode
      const resultState = options.resultState
      const sessionId = input.sessionId ?? null
      const tabId = input.tabId ?? null
      const tier = input.tier
      const traceId = input.traceId

      let body = `"auditId":${fastJsonString(auditId)},"auditSeq":${seq},"authBasis":${fastJsonString(authBasis)}`
      if (callId !== undefined) body += `,"callId":${fastJsonNullableString(callId)}`
      body += `,"capability":${fastJsonString(capability)},"clientId":${fastJsonString(clientId)}`
      if (decisionId !== undefined) body += `,"decisionId":${fastJsonNullableString(decisionId)}`
      body += `,"entityRef":${fastJsonNullableString(entityRef)}`
      if (installId !== undefined) body += `,"installId":${fastJsonString(installId)}`
      if (originAuditId !== undefined) body += `,"originAuditId":${fastJsonString(originAuditId)}`
      body += `,"paramsRedacted":${paramsJson},"phase":${fastJsonString(phase)},"prevHash":"${prevHash}","resultCode":${fastJsonNullableString(resultCode)},"resultState":${fastJsonString(resultState)},"sessionId":${fastJsonNullableString(sessionId)},"tabId":${fastJsonNullableString(tabId)},"tier":${fastJsonString(tier)}`
      if (traceId !== undefined) body += `,"traceId":${fastJsonNullableString(traceId)}`
      body += `,"ts":${now}`

      const hash = sha256HexUtf8(`{${body}}`)
      const line: AuditLine = {
        auditId,
        auditSeq: seq,
        phase,
        ...(originAuditId !== undefined ? { originAuditId } : {}),
        prevHash,
        hash,
        ts: now,
        clientId,
        capability,
        tier,
        sessionId,
        tabId,
        entityRef,
        paramsRedacted,
        authBasis,
        resultCode,
        resultState,
        ...(traceId !== undefined ? { traceId } : {}),
        ...(callId !== undefined ? { callId } : {}),
        ...(decisionId !== undefined ? { decisionId } : {}),
        ...(installId !== undefined ? { installId } : {}),
      }
      return { file, line, serialized: `{${body},"hash":"${hash}"}\n` }
    }

    const base: Record<string, unknown> = {
      auditId,
      auditSeq: seq,
      phase: options.phase,
      ...(options.originAuditId !== undefined ? { originAuditId: options.originAuditId } : {}),
      prevHash,
      ts: now,
      clientId: input.clientId,
      capability: input.capability,
      tier: input.tier,
      sessionId: input.sessionId ?? null,
      tabId: input.tabId ?? null,
      entityRef: input.entityRef ?? null,
      paramsRedacted: input.paramsRedacted ?? {},
      authBasis: input.authBasis ?? 'policy',
      resultCode: options.resultCode,
      resultState: options.resultState,
      ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
      ...(input.callId !== undefined ? { callId: input.callId } : {}),
      ...(input.decisionId !== undefined ? { decisionId: input.decisionId } : {}),
      ...(this.installId !== undefined ? { installId: this.installId } : {}),
      ...(input.extra ?? {}),
      ...(options.extra ?? {}),
    }
    if ('hash' in base) delete base.hash
    const hash = hashOf(base)
    const line = { ...base, hash } as AuditLine
    return { file, line, serialized: `${JSON.stringify(line)}\n` }
  }

  private lockChainBroken(reason: string, cause: string): GinkoError {
    if (this.chainBrokenError === null) {
      this.chainBrokenError = new GinkoError(
        'STAGE_UNAVAILABLE',
        '审计链写入或截断回滚失败，已锁定拒绝后续写入以防哈希链分叉',
        { reason, cause },
      )
      try {
        this.onChainBroken?.({ reason, cause })
      } catch {
        // 回调失败不影响 fail-closed 锁链
      }
    }
    return this.chainBrokenError
  }

  private closedError(phase: AuditPhase): GinkoError {
    return new GinkoError('STAGE_UNAVAILABLE', '审计日志已关闭（已拒绝执行 / 需标记 result_unknown）', {
      reason: 'audit_closed',
      phase,
    })
  }

  private notifyListeners(line: AuditLine): void {
    for (const listener of this.listeners) {
      try {
        listener(line)
      } catch {
        // 订阅方（只读投影）失败不影响审计权威写入。
      }
    }
  }

  private flushDeferredListeners(): void {
    if (this.inFlightIntentSyncs > 0 || this.deferredListenerLines.length === 0) return
    const pending = this.deferredListenerLines.splice(0).sort((a, b) => a.auditSeq - b.auditSeq)
    for (const line of pending) this.notifyListeners(line)
  }

  private commitInMemory(line: AuditLine): void {
    const end = this.recentBuf.length
    const activeLen = end - this.recentStart
    const last = activeLen > 0 ? this.recentBuf[end - 1] : undefined

    if (last === undefined || line.auditSeq > last.auditSeq) {
      this.recentBuf.push(line)
    } else if (line.auditSeq === last.auditSeq) {
      this.recentBuf[end - 1] = line
    } else {
      let insertAt = end - 1
      while (insertAt > this.recentStart && this.recentBuf[insertAt - 1]!.auditSeq > line.auditSeq) {
        insertAt -= 1
      }
      if (insertAt > this.recentStart && this.recentBuf[insertAt - 1]!.auditSeq === line.auditSeq) {
        this.recentBuf[insertAt - 1] = line
      } else if (this.recentBuf[insertAt]?.auditSeq === line.auditSeq) {
        this.recentBuf[insertAt] = line
      } else {
        this.recentBuf.splice(insertAt, 0, line)
      }
    }

    if (this.recentBuf.length - this.recentStart > RECENT_RING_CAPACITY) {
      this.recentBuf[this.recentStart] = undefined as unknown as AuditLine
      this.recentStart += 1
      this.recentComplete = false
      if (this.recentStart >= RECENT_RING_CAPACITY) {
        this.recentBuf = this.recentBuf.slice(this.recentStart)
        this.recentStart = 0
      }
    }

    if (this.inFlightIntentSyncs > 0) {
      this.deferredListenerLines.push(line)
      return
    }
    if (this.listeners.size > 0) {
      this.notifyListeners(line)
    }
  }

  private runTrackedFlush(
    batch: Array<{
      input: AuditRecordInput
      ts: number
      resolve: (line: AuditLine) => void
      reject: (error: unknown) => void
    }>,
  ): Promise<void> {
    this.intentFlushActive = true
    return this.flushIntentBatch(batch).finally(() => {
      this.intentFlushActive = false
    })
  }

  private async flushIntentBatch(
    batch: Array<{
      input: AuditRecordInput
      ts: number
      resolve: (line: AuditLine) => void
      reject: (error: unknown) => void
    }>,
  ): Promise<void> {
    const appendLinesDurably = this.writer.appendLinesDurably
    if (typeof appendLinesDurably !== 'function') {
      for (const item of batch) {
        try {
          item.resolve(this.appendIntent(item.input))
        } catch (error) {
          item.reject(error)
        }
      }
      return
    }

    if (batch.length === 1) {
      const entry = batch[0]!
      if (this.closed) {
        entry.reject(this.closedError('intent'))
        return
      }
      if (this.chainBrokenError !== null) {
        entry.reject(this.chainBrokenError)
        return
      }
      const candidate = `audit-${auditMonthKey(entry.ts)}.jsonl`
      const targetFile = this.lastFile !== null && candidate < this.lastFile ? this.lastFile : candidate
      const prevSeq = this.seq
      const prevHash = this.headHash
      const prevFile = this.lastFile
      const nextSeq = prevSeq + 1
      const built = this.buildLine(
        { phase: 'intent', input: entry.input, resultCode: null, resultState: 'intent' },
        nextSeq,
        prevHash,
        entry.ts,
        targetFile,
      )
      let pendingSync: Promise<void>
      try {
        pendingSync = appendLinesDurably(this.resolveFilePath(targetFile), [built.serialized])
        this.seq = nextSeq
        this.headHash = built.line.hash
        this.lastFile = targetFile
      } catch (error) {
        const cause = error instanceof Error ? error.message : String(error)
        if (hasTruncateRollbackFailed(error)) {
          entry.reject(this.lockChainBroken('audit_rollback_failed', cause))
          return
        }
        this.seq = prevSeq
        this.headHash = prevHash
        this.lastFile = prevFile
        entry.reject(
          new GinkoError('STAGE_UNAVAILABLE', '审计写入失败（已拒绝执行 / 需标记 result_unknown）', {
            reason: 'audit_write_failed',
            phase: 'intent',
            cause,
          }),
        )
        return
      }
      this.inFlightIntentSyncs += 1
      try {
        await pendingSync
      } catch (error) {
        this.inFlightIntentSyncs -= 1
        const cause = error instanceof Error ? error.message : String(error)
        if (hasTruncateRollbackFailed(error)) {
          this.recentBuf = []
          this.recentStart = 0
          this.recentComplete = false
          this.flushDeferredListeners()
          entry.reject(this.lockChainBroken('audit_rollback_failed', cause))
          return
        }
        // 若挂起期间未发生交错同步写入，回滚链头至失败前状态（与 nodeWriter 的 ftruncate 回滚严格一致，杜绝链分叉）
        if (this.seq === nextSeq) {
          this.seq = prevSeq
          this.headHash = prevHash
          this.lastFile = prevFile
        } else {
          try {
            this.onChainBroken?.({ reason: 'audit_fdatasync_failed_with_interleaved_write', cause })
          } catch {
            // 回调失败不影响拒错返回
          }
        }
        this.recentBuf = []
        this.recentStart = 0
        this.recentComplete = false
        this.flushDeferredListeners()
        entry.reject(
          new GinkoError('STAGE_UNAVAILABLE', '审计写入失败（已拒绝执行 / 需标记 result_unknown）', {
            reason: 'audit_write_failed',
            phase: 'intent',
            cause,
          }),
        )
        return
      }
      this.inFlightIntentSyncs -= 1
      this.commitInMemory(built.line)
      entry.resolve(built.line)
      this.flushDeferredListeners()
      return
    }

    type PendingEntry = {
      input: AuditRecordInput
      ts: number
      resolve: (line: AuditLine) => void
      reject: (error: unknown) => void
    }
    const rawGroups: Array<{ file: string; entries: PendingEntry[] }> = []
    let maxGroupFile: string | null = this.lastFile
    for (const entry of batch) {
      const candidate = `audit-${auditMonthKey(entry.ts)}.jsonl`
      const file = maxGroupFile !== null && candidate < maxGroupFile ? maxGroupFile : candidate
      maxGroupFile = file
      const lastGroup = rawGroups[rawGroups.length - 1]
      if (lastGroup !== undefined && lastGroup.file === file) {
        lastGroup.entries.push(entry)
      } else {
        rawGroups.push({ file, entries: [entry] })
      }
    }

    for (let groupIdx = 0; groupIdx < rawGroups.length; groupIdx += 1) {
      if (this.closed) {
        const closedErr = this.closedError('intent')
        for (let i = groupIdx; i < rawGroups.length; i += 1) {
          for (const entry of rawGroups[i]!.entries) entry.reject(closedErr)
        }
        return
      }
      if (this.chainBrokenError !== null) {
        for (let i = groupIdx; i < rawGroups.length; i += 1) {
          for (const entry of rawGroups[i]!.entries) entry.reject(this.chainBrokenError)
        }
        return
      }
      const group = rawGroups[groupIdx]!
      const targetFile = this.lastFile !== null && group.file < this.lastFile ? this.lastFile : group.file
      const prevSeq = this.seq
      const prevHash = this.headHash
      const prevFile = this.lastFile
      let cursorSeq = prevSeq
      let cursorHash = prevHash
      const builtItems = group.entries.map((entry) => {
        cursorSeq += 1
        const built = this.buildLine(
          { phase: 'intent', input: entry.input, resultCode: null, resultState: 'intent' },
          cursorSeq,
          cursorHash,
          entry.ts,
          targetFile,
        )
        cursorHash = built.line.hash
        return { ...built, resolve: entry.resolve, reject: entry.reject }
      })
      const lastItem = builtItems[builtItems.length - 1]!
      let pendingSync: Promise<void>
      try {
        pendingSync = appendLinesDurably(
          this.resolveFilePath(targetFile),
          builtItems.map((item) => item.serialized),
        )
        this.seq = lastItem.line.auditSeq
        this.headHash = lastItem.line.hash
        this.lastFile = targetFile
      } catch (error) {
        const cause = error instanceof Error ? error.message : String(error)
        const wrapped = hasTruncateRollbackFailed(error)
          ? this.lockChainBroken('audit_rollback_failed', cause)
          : new GinkoError('STAGE_UNAVAILABLE', '审计写入失败（已拒绝执行 / 需标记 result_unknown）', {
              reason: 'audit_write_failed',
              phase: 'intent',
              cause,
            })
        if (!hasTruncateRollbackFailed(error)) {
          this.seq = prevSeq
          this.headHash = prevHash
          this.lastFile = prevFile
        }
        for (let i = groupIdx; i < rawGroups.length; i += 1) {
          for (const entry of rawGroups[i]!.entries) entry.reject(wrapped)
        }
        return
      }
      this.inFlightIntentSyncs += 1
      try {
        await pendingSync
      } catch (error) {
        this.inFlightIntentSyncs -= 1
        const cause = error instanceof Error ? error.message : String(error)
        let wrapped: GinkoError
        if (hasTruncateRollbackFailed(error)) {
          wrapped = this.lockChainBroken('audit_rollback_failed', cause)
        } else {
          if (this.seq === lastItem.line.auditSeq) {
            this.seq = prevSeq
            this.headHash = prevHash
            this.lastFile = prevFile
          } else {
            try {
              this.onChainBroken?.({ reason: 'audit_fdatasync_failed_with_interleaved_write', cause })
            } catch {
              // 回调失败不影响拒错返回
            }
          }
          wrapped = new GinkoError('STAGE_UNAVAILABLE', '审计写入失败（已拒绝执行 / 需标记 result_unknown）', {
            reason: 'audit_write_failed',
            phase: 'intent',
            cause,
          })
        }
        this.recentBuf = []
        this.recentStart = 0
        this.recentComplete = false
        this.flushDeferredListeners()
        for (let i = groupIdx; i < rawGroups.length; i += 1) {
          for (const entry of rawGroups[i]!.entries) entry.reject(wrapped)
        }
        return
      }
      this.inFlightIntentSyncs -= 1
      for (const item of builtItems) {
        this.commitInMemory(item.line)
        item.resolve(item.line)
      }
      this.flushDeferredListeners()
    }
  }

  private append(options: {
    phase: AuditPhase
    input: AuditRecordInput
    originAuditId?: string
    resultCode: string | null
    resultState: string
    extra?: Record<string, unknown>
  }): AuditLine {
    if (this.closed) {
      throw this.closedError(options.phase)
    }
    if (this.chainBrokenError !== null) {
      throw this.chainBrokenError
    }
    const seq = this.seq + 1
    const { file, line, serialized } = this.buildLine(options, seq, this.headHash)
    try {
      this.writer.appendLine(this.resolveFilePath(file), serialized, {
        sync: options.phase === 'intent',
      })
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error)
      if (hasTruncateRollbackFailed(error)) {
        throw this.lockChainBroken('audit_rollback_failed', cause)
      }
      throw new GinkoError('STAGE_UNAVAILABLE', '审计写入失败（已拒绝执行 / 需标记 result_unknown）', {
        reason: 'audit_write_failed',
        phase: options.phase,
        cause,
      })
    }
    this.seq = seq
    this.headHash = line.hash
    this.lastFile = file
    this.commitInMemory(line)
    return line
  }
}
