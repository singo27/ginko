/**
 * 只追加审计时间线（两阶段 + 哈希链 + 月度文件）。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §7、`docs/design/invariants.md` I19、
 * `docs/design/02-control/security.md` S7。
 *
 * 铁律：
 * - **只追加**：全系统（含 `human`）没有单条修改 / 删除 API；
 * - **两阶段**：非 `read` 动作先写 `audit.intent` 并 fsync，落盘失败则拒绝执行；
 *   执行后写 `audit.result`；result 落盘失败置 `result_unknown` 并停止自动重试（由调用方保证）；
 * - **哈希链**：每行 `prevHash` + `hash = sha256(canonicalJson(除 hash 外的整行))`，
 *   任何一行被改动都会导致其后链断裂；`auditSeq` 安装级单调递增，跨月不重置；
 * - **敏感数据零落盘**：本模块只写调用方给的脱敏参数（`paramsRedacted`），
 *   绝不接受明文密码 / OTP / 支付信息（由注册表 `sensitiveParams` 在生卡前脱敏）。
 */
import { fastSha256Hex } from './fast-sha256'
import {
  closeSync,
  existsSync,
  fdatasync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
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
  /** 跨确认卡 / 决定轮次延续的根因果 ID（旧 JSONL 可缺省）。 */
  traceId?: string | null
  /** 单次网关调用帧 ID（旧 JSONL 可缺省）。 */
  callId?: string | null
  /** 越界出卡 / 人侧决定关联 ID（旧 JSONL 可缺省）。 */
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
  /** 可选透传：便于审计查询按能力 / 客户端过滤（真正权威仍是 originAuditId 指向的 intent）。 */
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

/** 文件写入最小面（测试可注入失败 / 篡改场景）。 */
export type AuditWriter = {
  ensureDir(path: string): void
  /** 追加一行（含换行）；`options?.sync !== false` 时必须执行 fsync（intent 阶段语义）。 */
  appendLine(filePath: string, line: string, options?: { sync?: boolean }): void
  /**
   * 可选 Group Commit 批量落盘（见 `docs/design/02-control/control-plane.md` §7）：
   * 同 tick 多条 intent 先同步顺序写入内核页缓存，再由单次异步 `fdatasync` 刷盘；
   * 落盘失败必须拒绝 Promise，严守 `I19`。
   */
  appendLinesDurably?(filePath: string, lines: readonly string[]): Promise<void>
  readFile(filePath: string): string
  /** 可选尾部反向读取：仅读取末尾最多 `maxLines` 条非空行，避免全量扫盘。 */
  readTailLines?(filePath: string, maxLines: number): string[]
  readdir(dir: string): string[]
  exists(filePath: string): boolean
  close?(): void
}

const GENESIS_HASH = '0'.repeat(64)
const TAIL_READ_CHUNK_BYTES = 64 * 1024
const RECENT_RING_CAPACITY = 2_000
const ASYNC_FSYNC_COALESCE_MS = 120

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
      // 若 position > 0，首个换行符之前可能是不完整的前半行或 UTF-8 多字节截断边界，留入下一轮 carry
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

function nodeWriter(): AuditWriter {
  let activePath: string | null = null
  let activeFd: number | null = null
  let dirtyUnfsynced = false
  let writeGen = 0
  let fsyncTimer: NodeJS.Timeout | null = null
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

  const flushAndCloseActive = (): void => {
    clearFsyncTimer()
    if (activeFd !== null) {
      const fd = activeFd
      activeFd = null
      activePath = null
      try {
        if (dirtyUnfsynced || (inFlightSyncByFd.get(fd) ?? 0) > 0) fsyncSync(fd)
      } catch {
        // 关闭兜底时忽略
      } finally {
        dirtyUnfsynced = false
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
      activeFd = openSync(filePath, 'a')
      activePath = filePath
    }
    return activeFd
  }

  const scheduleCoalescedFsync = (): void => {
    if (fsyncTimer !== null) return
    fsyncTimer = setTimeout(() => {
      fsyncTimer = null
      if (activeFd !== null && dirtyUnfsynced) {
        try {
          fsyncSync(activeFd)
          dirtyUnfsynced = false
        } catch {
          // 后台合并刷盘异常留待下一次 intent 同步暴露
        }
      }
    }, ASYNC_FSYNC_COALESCE_MS)
    fsyncTimer.unref?.()
  }

  return {
    ensureDir(path) {
      mkdirSync(path, { recursive: true })
    },
    appendLine(filePath, line, options) {
      const fd = ensureActiveFd(filePath)
      try {
        writeSync(fd, line)
        writeGen += 1
        if (options?.sync !== false) {
          clearFsyncTimer()
          fsyncSync(fd)
          dirtyUnfsynced = false
        } else {
          dirtyUnfsynced = true
          scheduleCoalescedFsync()
        }
      } catch (error) {
        resetBrokenActive()
        throw error
      }
    },
    appendLinesDurably(filePath, lines) {
      if (lines.length === 0) return Promise.resolve()
      const fd = ensureActiveFd(filePath)
      const payload = lines.length === 1 ? lines[0]! : lines.join('')
      try {
        writeSync(fd, payload)
        writeGen += 1
      } catch (error) {
        resetBrokenActive()
        throw error
      }
      const syncGen = writeGen
      clearFsyncTimer()
      inFlightSyncByFd.set(fd, (inFlightSyncByFd.get(fd) ?? 0) + 1)
      return new Promise<void>((resolve, reject) => {
        fdatasync(fd, (error) => {
          const nextCount = (inFlightSyncByFd.get(fd) ?? 1) - 1
          if (nextCount <= 0) {
            inFlightSyncByFd.delete(fd)
            if (deferredCloseFds.has(fd)) closeFdSafely(fd)
          } else {
            inFlightSyncByFd.set(fd, nextCount)
          }
          if (error !== null) {
            if (activeFd === fd) resetBrokenActive()
            reject(error)
            return
          }
          if (activeFd === fd && writeGen === syncGen) dirtyUnfsynced = false
          resolve()
        })
      })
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

const INLINE_VERIFY_CHAIN_WORKER_SOURCE = `
'use strict';
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { createInterface } = require('node:readline');
const { parentPort, workerData } = require('node:worker_threads');

function isUnserializable(value) {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}
function canonicalJson(value) {
  if (value !== null && typeof value === 'object' && typeof value.toJSON === 'function') {
    return canonicalJson(value.toJSON());
  }
  if (value === null || typeof value !== 'object') {
    return isUnserializable(value) ? 'null' : JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    let v = value[k];
    if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
      v = v.toJSON();
    }
    if (isUnserializable(v)) continue;
    parts.push(JSON.stringify(k) + ':' + canonicalJson(v));
  }
  return '{' + parts.join(',') + '}';
}
function hashOf(rest) {
  return createHash('sha256').update(canonicalJson(rest)).digest('hex');
}
async function run() {
  let expectedPrev = workerData.genesisHash;
  let expectedSeq = 1;
  for (const filePath of workerData.filePaths) {
    const stream = createReadStream(filePath, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const raw of rl) {
        const trimmed = raw.trim();
        if (trimmed === '') continue;
        const line = JSON.parse(trimmed);
        if (line.auditSeq !== expectedSeq || line.prevHash !== expectedPrev) {
          parentPort.postMessage({ ok: false, brokenAtSeq: typeof line.auditSeq === 'number' ? line.auditSeq : expectedSeq });
          return;
        }
        const { hash, ...rest } = line;
        if (hashOf(rest) !== hash) {
          parentPort.postMessage({ ok: false, brokenAtSeq: line.auditSeq });
          return;
        }
        expectedPrev = hash;
        expectedSeq += 1;
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  }
  parentPort.postMessage({ ok: true, brokenAtSeq: null });
}
run().catch((error) => {
  parentPort.postMessage({ error: error && error.message ? error.message : String(error) });
});
`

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
  return fastSha256Hex(canonicalJson(lineWithoutHash))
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
  /** 审计目录（通常 `<userData>/audit`）。 */
  dir: string
  clock: Clock
  writer?: AuditWriter
  /** 安装级 id（写入 `authBasis` 等扩展字段时使用；可选）。 */
  installId?: string
  /** auditId 生成器（测试注入确定性实现）。 */
  idGenerator?: (now: number) => string
}

/**
 * 审计时间线。构造时扫描既有文件恢复 `auditSeq` 与链头；支持同步落盘（`appendIntent`/`appendResult`/`appendEvent`）、
 * 同 tick 异步 Group Commit（`appendIntentAsync`）及离主线程流式校验（`verifyChainAsync`）。
 */
export class AuditLog {
  private readonly dir: string
  private readonly mediaDir: string
  private readonly clock: Clock
  private readonly writer: AuditWriter
  private readonly usingDefaultFsWriter: boolean
  private readonly installId?: string
  private readonly idGenerator: (now: number) => string
  private seq = 0
  private headHash = GENESIS_HASH
  private lastFile: string | null = null
  private cachedJoinedFile: string | null = null
  private cachedJoinedPath = ''
  private readonly listeners = new Set<(line: AuditLine) => void>()
  /** 最近落盘行的头指针环形尾部缓存（避免满容后每次 shift 搬移 2,000 个元素）。 */
  private recentBuf: AuditLine[] = []
  private recentStart = 0
  private recentComplete = false
  /** 同 tick 并发 intent Group Commit 队列（见 `docs/design/02-control/control-plane.md` §7）。 */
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
  private inFlightIntentSyncs = 0
  private deferredListenerLines: AuditLine[] = []

  constructor(options: AuditLogOptions) {
    this.dir = options.dir
    this.mediaDir = join(options.dir, 'media')
    this.clock = options.clock
    this.usingDefaultFsWriter = options.writer === undefined
    this.writer = options.writer ?? nodeWriter()
    if (options.installId !== undefined) this.installId = options.installId
    this.idGenerator = options.idGenerator ?? ((now) => newId('aud', now))
    this.writer.ensureDir(this.dir)
    this.writer.ensureDir(this.mediaDir)
    this.recoverChainHead()
  }

  /** 审计目录（媒体目录为其下 `media/`）。 */
  get directory(): string {
    return this.dir
  }

  get mediaDirectory(): string {
    return this.mediaDir
  }

  /** 当前链头与序号（诊断用）。 */
  get state(): { auditSeq: number; headHash: string; lastFile: string | null } {
    return { auditSeq: this.seq, headHash: this.headHash, lastFile: this.lastFile }
  }

  /** 非 `read` 动作执行前调用；落盘（fsync）失败抛 `STAGE_UNAVAILABLE`，调用方必须拒绝执行。 */
  appendIntent(input: AuditRecordInput): AuditLine {
    return this.append({
      phase: 'intent',
      input,
      resultCode: null,
      resultState: 'intent',
    })
  }

  /**
   * 异步 Group Commit 写 `intent`（见 `docs/design/02-control/control-plane.md` §7）：
   * 同 tick 内并发 `intent` 合并为单次异步 `fdatasync`，主线程零同步磁盘阻塞；
   * 严守 `I19`：未落盘确认前绝不 resolve，任一环节失败全部拒绝并抛 `STAGE_UNAVAILABLE`。
   */
  appendIntentAsync(input: AuditRecordInput): Promise<AuditLine> {
    if (this.closed) {
      return Promise.reject(this.closedError('intent'))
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

  /** 单行安全/只读审计事件（I12/I19：未借出读取、原生 UI 拒绝、闸门未分类、reclaim_stuck 等）。 */
  appendEvent(input: AuditRecordInput): AuditLine {
    return this.append({
      phase: 'result',
      input,
      resultCode: 'OK',
      resultState: 'recorded',
    })
  }

  /** 执行完成后调用；落盘失败抛 `STAGE_UNAVAILABLE`，调用方必须置 `result_unknown` 并停止自动重试。 */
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

  /**
   * result 落盘失败后的尽力补写（引用同一 auditId）。
   * 仍失败返回 false：调用方保留告警与内存标记直到可写。
   */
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
   * 订阅新落盘的审计行（`system.audit_events` 只读投影用；只追加通知，无回放）。
   * 返回取消订阅函数；监听器抛错不影响审计写入（审计是权威路径）。
   */
  onAppend(listener: (line: AuditLine) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 读取最近 N 行（动作时间线 UI 用；优先命中内存尾部缓存或按文件逆序尾部块读取，绝不全量扫盘）。 */
  readRecent(limit = 200): AuditLine[] {
    return this.readPage(limit).lines
  }

  /** 按 `beforeSeq` 游标与 `tier` 跨月逆序分页读取（读满 `limit + 1` 条即早停）。 */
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

    // 无过滤快速路径：直接从环形尾部切片，避免对整段缓存做 .filter()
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
        // 默认文件系统路径：反向扫描并每行只 JSON.parse 一次，直接返回命中记录。
        const matchedLines = readFileTailMappedLines(filePath, remaining, (raw) => {
          const item = JSON.parse(raw) as AuditLine
          return matches(item) ? item : null
        })
        parsed.push(...matchedLines)
      } else {
        // 自定义 AuditWriter：严格通过注入接口读取，避免绕过 writer 直读磁盘。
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

  /** 关闭底层持久文件句柄并同步落盘未刷新的尾部缓冲；拒绝所有尚未落盘的异步 intent，防止关闭后重开句柄。 */
  close(): void {
    this.closed = true
    if (this.pendingIntentBatch.length > 0) {
      const closedErr = this.closedError('intent')
      const queued = this.pendingIntentBatch.splice(0)
      for (const entry of queued) entry.reject(closedErr)
    }
    this.writer.close?.()
  }

  /** 读取全部审计行（按文件与行序；验证/测试用）。 */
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

  /** 校验哈希链与序号连续性；返回第一处断裂的序号（无断裂返回 null）。 */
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
   * 离主线程流式校验哈希链（见 `docs/design/02-control/control-plane.md` §7）：
   * 真实文件系统路径走 `worker_threads` + `createReadStream` 逐行流式校验（恒定内存、零主线程阻塞）；
   * 自定义内存测试 writer 自动回退 `verifyChain()`。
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
    return await new Promise<{ ok: boolean; brokenAtSeq: number | null }>((resolve, reject) => {
      const worker = new Worker(INLINE_VERIFY_CHAIN_WORKER_SOURCE, {
        eval: true,
        workerData: { filePaths, genesisHash: GENESIS_HASH },
      })
      let settled = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        void worker.terminate().catch(() => undefined)
        fn()
      }
      worker.on('message', (msg: { ok?: boolean; brokenAtSeq?: number | null; error?: string }) => {
        if (typeof msg?.error === 'string') {
          settle(() => reject(new Error(msg.error)))
          return
        }
        settle(() => resolve({ ok: msg?.ok === true, brokenAtSeq: msg?.brokenAtSeq ?? null }))
      })
      worker.on('error', (error: unknown) => {
        settle(() => reject(error instanceof Error ? error : new Error(String(error))))
      })
      worker.on('exit', (code) => {
        if (!settled) {
          settle(() => reject(new Error(`audit_verify_worker_exited_${code}`)))
        }
      })
    })
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  private listAuditFiles(): string[] {
    return this.writer
      .readdir(this.dir)
      .filter((name) => AUDIT_FILE_PATTERN.test(name))
      .sort()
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
      try {
        const last = JSON.parse(lastRaw) as AuditLine
        this.seq = last.auditSeq
        this.headHash = last.hash
        this.lastFile = file
        return
      } catch {
        throw new GinkoError('STAGE_UNAVAILABLE', '审计文件损坏，无法恢复链头', {
          reason: 'audit_corrupt',
          file,
        })
      }
    }
    // 所有已有月度文件均为 0 字节空文件：按空日志启动，不误重置已有非空链。
    this.recentComplete = true
  }

  private resolveFilePath(file: string): string {
    if (file === this.cachedJoinedFile) return this.cachedJoinedPath
    const full = join(this.dir, file)
    this.cachedJoinedFile = file
    this.cachedJoinedPath = full
    return full
  }

  /** 返回保证月度文件名单调不倒退的目标文件，防止异步跨月交错或时钟回拨打乱字典序链。 */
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

    // 快速单态路径（无动态 extra 扩展字段时，按固定字典序直拼 canonicalJson 与落盘行，避免 Object.keys.sort + delete 字典降级 + 二次 JSON.stringify）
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

      const hash = fastSha256Hex(`{${body}}`)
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
      // intent 的 `extra`（如决定终态关联的 originAuditId）与 result 的 extra 同口径展开
      ...(input.extra ?? {}),
      ...(options.extra ?? {}),
    }
    // 禁止 extra 注入保留字段 hash 污染链哈希计算。
    if ('hash' in base) delete base.hash
    const hash = hashOf(base)
    const line = { ...base, hash } as AuditLine
    return { file, line, serialized: `${JSON.stringify(line)}\n` }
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

    // 单条 intent 快速通道（免除分组与数组映射开销）
    if (batch.length === 1) {
      const entry = batch[0]!
      if (this.closed) {
        entry.reject(this.closedError('intent'))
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
        this.seq = prevSeq
        this.headHash = prevHash
        this.lastFile = prevFile
        entry.reject(
          new GinkoError('STAGE_UNAVAILABLE', '审计写入失败（已拒绝执行 / 需标记 result_unknown）', {
            reason: 'audit_write_failed',
            phase: 'intent',
            cause: error instanceof Error ? error.message : String(error),
          }),
        )
        return
      }
      this.inFlightIntentSyncs += 1
      try {
        await pendingSync
      } catch (error) {
        this.inFlightIntentSyncs -= 1
        this.recentBuf = []
        this.recentStart = 0
        this.recentComplete = false
        this.flushDeferredListeners()
        entry.reject(
          new GinkoError('STAGE_UNAVAILABLE', '审计写入失败（已拒绝执行 / 需标记 result_unknown）', {
            reason: 'audit_write_failed',
            phase: 'intent',
            cause: error instanceof Error ? error.message : String(error),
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
    // 先按月度目标文件顺序分组，但不预先固化 auditSeq/prevHash；
    // 每组在真正落盘前基于实时链头构造，避免跨月批次 await 期间并发同步写入引起链头冲突。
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
        // appendLinesDurably 的同步写页缓存段在返回 Promise 前完成；先行推进链头，
        // 保证并发同步 appendResult 写入同一文件时顺序与哈希链严格一致。
        pendingSync = appendLinesDurably(
          this.resolveFilePath(targetFile),
          builtItems.map((item) => item.serialized),
        )
        this.seq = lastItem.line.auditSeq
        this.headHash = lastItem.line.hash
        this.lastFile = targetFile
      } catch (error) {
        this.seq = prevSeq
        this.headHash = prevHash
        this.lastFile = prevFile
        const wrapped = new GinkoError('STAGE_UNAVAILABLE', '审计写入失败（已拒绝执行 / 需标记 result_unknown）', {
          reason: 'audit_write_failed',
          phase: 'intent',
          cause: error instanceof Error ? error.message : String(error),
        })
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
        // 严守 I19：fdatasync 失败时拒绝全部等待中的 intent，绝不放行任何动作；
        // 清空内存尾部缓存避免链头已前移但 recentLines 缺口导致后续 readRecent/readPage 返回陈旧视图。
        this.recentBuf = []
        this.recentStart = 0
        this.recentComplete = false
        this.flushDeferredListeners()
        const wrapped = new GinkoError('STAGE_UNAVAILABLE', '审计写入失败（已拒绝执行 / 需标记 result_unknown）', {
          reason: 'audit_write_failed',
          phase: 'intent',
          cause: error instanceof Error ? error.message : String(error),
        })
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
    const seq = this.seq + 1
    const { file, line, serialized } = this.buildLine(options, seq, this.headHash)
    try {
      this.writer.appendLine(this.resolveFilePath(file), serialized, {
        sync: options.phase === 'intent',
      })
    } catch (error) {
      throw new GinkoError('STAGE_UNAVAILABLE', '审计写入失败（已拒绝执行 / 需标记 result_unknown）', {
        reason: 'audit_write_failed',
        phase: options.phase,
        cause: error instanceof Error ? error.message : String(error),
      })
    }
    this.seq = seq
    this.headHash = line.hash
    this.lastFile = file
    this.commitInMemory(line)
    return line
  }
}
