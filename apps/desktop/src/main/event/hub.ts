/**
 * 事件枢纽：`seq` 单点分配、512 环缓冲、游标缺口 RESET、`coalesceKey` 合并、256 信号背压与 ≤16ms 批处理。
 *
 * 权威出处：`docs/design/event-plane.md` §3–§5。
 */
import { randomBytes } from 'node:crypto'
import type { Clock } from '@ginko/browser-core'
import {
  EVENT_HUB_COALESCE_FLUSH_MS,
  EVENT_HUB_RING_SIZE,
  EVENT_HUB_SIGNAL_QUEUE_LIMIT,
  isKnownDomainEventType,
  type Cause,
  type EventActor,
  type EventClass,
  type EventCursor,
  type EventEnvelope,
  type EventScope,
  type JsonValue,
  type KnownDomainEventType,
} from '@ginko/desktop-contracts'
import { getCurrentCause } from './cause'

export type DomainEventInput = {
  type: KnownDomainEventType | (string & {})
  stream?: EventEnvelope['stream']
  scope: EventScope
  actor?: EventActor
  class?: EventClass
  payload?: JsonValue
  coalesceKey?: string
  trust?: 'untrusted'
  sinceRevision?: number
}

export type CursorRead = { kind: 'events'; events: EventEnvelope[] } | { kind: 'reset'; cursor: EventCursor }

export type EventHubListener = (event: EventEnvelope) => void

type PendingEntry = {
  input: DomainEventInput
  stream: EventEnvelope['stream']
  eventClass: EventClass
  cause: Cause | undefined
  coalesceKey: string | undefined
}

export type EventHubOptions = {
  clock: Clock
  capacity?: number
  signalQueueLimit?: number
  coalesceFlushMs?: number
}

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz'
const PAIR_TABLE: readonly string[] = Array.from(
  { length: 1024 },
  (_, n) => `${CROCKFORD[(n >> 5) & 31]!}${CROCKFORD[n & 31]!}`,
)
const CSPRNG_POOL_BYTES = 8_192
let rngPool: Buffer = randomBytes(CSPRNG_POOL_BYTES)
let rngOffset = 0
let cachedTimeMs = -1
let cachedTimePrefix = ''

function encodeEventTime(ms: number): string {
  const truncated = Math.max(0, Math.floor(ms))
  if (truncated === cachedTimeMs) return cachedTimePrefix
  const lo20 = truncated % 1_048_576
  const mid20 = Math.floor(truncated / 1_048_576) % 1_048_576
  const hi10 = Math.floor(truncated / 1_099_511_627_776) & 1023
  cachedTimeMs = truncated
  cachedTimePrefix =
    PAIR_TABLE[hi10]! +
    PAIR_TABLE[(mid20 >> 10) & 1023]! +
    PAIR_TABLE[mid20 & 1023]! +
    PAIR_TABLE[(lo20 >> 10) & 1023]! +
    PAIR_TABLE[lo20 & 1023]!
  return cachedTimePrefix
}

/** 池化 CSPRNG 80-bit ULID 生成器：严格产出 `evt_<26 位 Crockford Base32>`，免除逐事件独立 OpenSSL 调用开销。 */
function nextEventId(nowMs: number): string {
  if (rngOffset + 10 > rngPool.length) {
    rngPool = randomBytes(CSPRNG_POOL_BYTES)
    rngOffset = 0
  }
  const b0 = rngPool[rngOffset]!
  const b1 = rngPool[rngOffset + 1]!
  const b2 = rngPool[rngOffset + 2]!
  const b3 = rngPool[rngOffset + 3]!
  const b4 = rngPool[rngOffset + 4]!
  const b5 = rngPool[rngOffset + 5]!
  const b6 = rngPool[rngOffset + 6]!
  const b7 = rngPool[rngOffset + 7]!
  const b8 = rngPool[rngOffset + 8]!
  const b9 = rngPool[rngOffset + 9]!
  rngOffset += 10

  const hi0 = (b0 << 12) | (b1 << 4) | (b2 >> 4)
  const lo0 = ((b2 & 0x0f) << 16) | (b3 << 8) | b4
  const hi1 = (b5 << 12) | (b6 << 4) | (b7 >> 4)
  const lo1 = ((b7 & 0x0f) << 16) | (b8 << 8) | b9

  return (
    `evt_${encodeEventTime(nowMs)}` +
    PAIR_TABLE[(hi0 >> 10) & 1023]! +
    PAIR_TABLE[hi0 & 1023]! +
    PAIR_TABLE[(lo0 >> 10) & 1023]! +
    PAIR_TABLE[lo0 & 1023]! +
    PAIR_TABLE[(hi1 >> 10) & 1023]! +
    PAIR_TABLE[hi1 & 1023]! +
    PAIR_TABLE[(lo1 >> 10) & 1023]! +
    PAIR_TABLE[lo1 & 1023]!
  )
}

/** O(1) 定长循环环缓冲 + O(log N) 二分游标切片（淘汰零 Array.shift 搬移）。 */
class StreamRing {
  private readonly buf: Array<EventEnvelope | undefined>
  private readonly cap: number
  private head = 0
  private count = 0

  constructor(capacity: number) {
    this.cap = Math.max(1, capacity)
    this.buf = new Array<EventEnvelope | undefined>(this.cap)
  }

  get size(): number {
    return this.count
  }

  oldestSeq(): number | undefined {
    if (this.count === 0) return undefined
    return this.buf[this.head]?.seq
  }

  push(envelope: EventEnvelope): EventEnvelope | undefined {
    if (this.count < this.cap) {
      const idx = (this.head + this.count) % this.cap
      this.buf[idx] = envelope
      this.count += 1
      return undefined
    }
    const evicted = this.buf[this.head]
    this.buf[this.head] = envelope
    this.head = (this.head + 1) % this.cap
    return evicted
  }

  readAfter(afterSeq: number): EventEnvelope[] {
    if (this.count === 0) return []
    const lastIdx = (this.head + this.count - 1) % this.cap
    const newest = this.buf[lastIdx]!
    if (newest.seq <= afterSeq) return []

    let low = 0
    let high = this.count - 1
    let firstOffset = this.count
    while (low <= high) {
      const mid = (low + high) >> 1
      const item = this.buf[(this.head + mid) % this.cap]!
      if (item.seq > afterSeq) {
        firstOffset = mid
        high = mid - 1
      } else {
        low = mid + 1
      }
    }
    const resultLen = this.count - firstOffset
    const out = new Array<EventEnvelope>(resultLen)
    let cursor = (this.head + firstOffset) % this.cap
    for (let i = 0; i < resultLen; i += 1) {
      out[i] = this.buf[cursor]!
      cursor += 1
      if (cursor === this.cap) cursor = 0
    }
    return out
  }
}

/** O(1) 摊还合并与信号背压待派发队列（免除每次 enqueue 的 O(Q) findIndex 与 Array.splice）。 */
class StreamPendingQueue {
  private entries: Array<PendingEntry | null> = []
  private head = 0
  private liveCount = 0
  private signalCount = 0
  private signalPositions: number[] = []
  private signalHead = 0
  private readonly signalCoalesceSlots = new Map<string, number>()
  private readonly invalidateCoalesceSlots = new Map<string, number>()

  get length(): number {
    return this.liveCount
  }

  enqueue(entry: PendingEntry, signalLimit: number): number {
    const key = entry.coalesceKey
    const slotMap = entry.eventClass === 'signal' ? this.signalCoalesceSlots : this.invalidateCoalesceSlots
    if (key !== undefined) {
      const existingIdx = slotMap.get(key)
      if (existingIdx !== undefined && existingIdx >= this.head && this.entries[existingIdx] !== null) {
        this.entries[existingIdx] = entry
        return 0
      }
    }
    const idx = this.entries.length
    this.entries.push(entry)
    this.liveCount += 1
    if (key !== undefined) {
      slotMap.set(key, idx)
    }
    let dropped = 0
    if (entry.eventClass === 'signal') {
      this.signalCount += 1
      this.signalPositions.push(idx)
      while (this.signalCount > signalLimit && this.signalHead < this.signalPositions.length) {
        const dropIdx = this.signalPositions[this.signalHead]!
        this.signalHead += 1
        const target = this.entries[dropIdx]
        if (target === null || target === undefined) continue
        this.entries[dropIdx] = null
        this.liveCount -= 1
        this.signalCount -= 1
        dropped += 1
        if (target.coalesceKey !== undefined && this.signalCoalesceSlots.get(target.coalesceKey) === dropIdx) {
          this.signalCoalesceSlots.delete(target.coalesceKey)
        }
      }
      while (this.head < this.entries.length && this.entries[this.head] === null) {
        this.head += 1
      }
      if (this.head > 1024 && this.head * 2 >= this.entries.length) {
        this.compact()
      }
    }
    return dropped
  }

  drainTo(out: PendingEntry[]): void {
    for (let i = this.head; i < this.entries.length; i += 1) {
      const item = this.entries[i]
      if (item !== null && item !== undefined) out.push(item)
    }
    this.entries = []
    this.head = 0
    this.liveCount = 0
    this.signalCount = 0
    this.signalPositions = []
    this.signalHead = 0
    this.signalCoalesceSlots.clear()
    this.invalidateCoalesceSlots.clear()
  }

  private compact(): void {
    const nextEntries: Array<PendingEntry | null> = []
    const nextSignalPositions: number[] = []
    this.signalCoalesceSlots.clear()
    this.invalidateCoalesceSlots.clear()
    for (let i = this.head; i < this.entries.length; i += 1) {
      const item = this.entries[i]
      if (item === null || item === undefined) continue
      const newIdx = nextEntries.length
      nextEntries.push(item)
      if (item.coalesceKey !== undefined) {
        const map = item.eventClass === 'signal' ? this.signalCoalesceSlots : this.invalidateCoalesceSlots
        map.set(item.coalesceKey, newIdx)
      }
      if (item.eventClass === 'signal') {
        nextSignalPositions.push(newIdx)
      }
    }
    this.entries = nextEntries
    this.head = 0
    this.signalPositions = nextSignalPositions
    this.signalHead = 0
  }
}

export class EventHub {
  private readonly clock: Clock
  private seq = 0
  /** 按流独立循环环缓冲（event-plane.md §4）：单流高频刷屏不挤掉他流事件。 */
  private readonly rings = new Map<EventEnvelope['stream'], StreamRing>()
  /** 按流记录该流环缓冲最近一次实际淘汰的事件 seq，避免跨流全局 seq 间隙误判 RESET（BR-EVT2）。 */
  private readonly lastEvictedSeq = new Map<EventEnvelope['stream'], number>()
  /** 按流待合并批处理队列（event-plane.md §5）：signal 上限 256 丢最旧，invalidate 永不丢。 */
  private readonly pending = new Map<EventEnvelope['stream'], StreamPendingQueue>()
  private readonly listeners = new Map<EventEnvelope['stream'] | '*', Set<EventHubListener>>()
  private readonly capacity: number
  private readonly signalQueueLimit: number
  private readonly coalesceFlushMs: number
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private droppedSignals = 0

  constructor(options: EventHubOptions) {
    this.clock = options.clock
    this.capacity = options.capacity ?? EVENT_HUB_RING_SIZE
    this.signalQueueLimit = Math.max(1, options.signalQueueLimit ?? EVENT_HUB_SIGNAL_QUEUE_LIMIT)
    this.coalesceFlushMs = Math.max(0, options.coalesceFlushMs ?? EVENT_HUB_COALESCE_FLUSH_MS)
  }

  get currentSeq(): number {
    return this.seq
  }

  get droppedSignalCount(): number {
    return this.droppedSignals
  }

  pendingCount(stream?: EventEnvelope['stream']): number {
    if (stream !== undefined) return this.pending.get(stream)?.length ?? 0
    let total = 0
    for (const queue of this.pending.values()) total += queue.length
    return total
  }

  oldestSeq(stream?: EventEnvelope['stream']): number {
    if (stream !== undefined) {
      const ring = this.rings.get(stream)
      return ring?.oldestSeq() ?? this.seq
    }
    let min = this.seq
    for (const ring of this.rings.values()) {
      const first = ring.oldestSeq()
      if (first !== undefined && first < min) min = first
    }
    return min
  }

  subscribe(stream: EventEnvelope['stream'] | '*', listener: EventHubListener): () => void {
    let bucket = this.listeners.get(stream)
    if (bucket === undefined) {
      bucket = new Set()
      this.listeners.set(stream, bucket)
    }
    bucket.add(listener)
    return () => {
      const current = this.listeners.get(stream)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.listeners.delete(stream)
    }
  }

  /** 立即分配 `seq` 写入环缓冲并串行通知订阅者（适用于需即时呈现的交互信号）。 */
  emit(input: DomainEventInput, cause?: Cause): EventEnvelope | null {
    if (!isKnownDomainEventType(input.type)) return null
    const stream = this.resolveStream(input)
    const resolvedCause = cause ?? getCurrentCause()
    return this.commit(input, stream, input.class ?? 'signal', resolvedCause)
  }

  /**
   * 进入 ≤16ms 合并批处理队列（event-plane.md §5）：
   * - 同 `(stream, class, coalesceKey)` 覆盖合并为最新值；
   * - `signal` 队列超上限（默认 256）丢弃最旧 `signal`，`invalidate` 永不丢弃；
   * - `seq` 在 `flush()` 真正派发前单点分配。
   */
  enqueue(input: DomainEventInput, cause?: Cause): boolean {
    if (!isKnownDomainEventType(input.type)) return false
    const stream = this.resolveStream(input)
    const eventClass: EventClass = input.class ?? 'signal'
    const resolvedCause = cause ?? getCurrentCause()
    let queue = this.pending.get(stream)
    if (queue === undefined) {
      queue = new StreamPendingQueue()
      this.pending.set(stream, queue)
    }
    const rawKey = input.coalesceKey
    const coalesceKey = rawKey !== undefined && rawKey !== '' ? rawKey : undefined
    const dropped = queue.enqueue(
      { input, stream, eventClass, cause: resolvedCause, coalesceKey },
      this.signalQueueLimit,
    )
    if (dropped > 0) this.droppedSignals += dropped
    this.scheduleFlush()
    return true
  }

  /** 立即冲刷待合并队列（不传 `stream` 时冲刷全部流并清定时器）。 */
  flush(stream?: EventEnvelope['stream']): EventEnvelope[] {
    const flushed: EventEnvelope[] = []
    if (stream !== undefined) {
      const queue = this.pending.get(stream)
      if (queue === undefined || queue.length === 0) return flushed
      this.pending.delete(stream)
      const drained: PendingEntry[] = []
      queue.drainTo(drained)
      for (let i = 0; i < drained.length; i += 1) {
        const entry = drained[i]!
        flushed.push(this.commit(entry.input, entry.stream, entry.eventClass, entry.cause))
      }
      if (this.pending.size === 0 && this.flushTimer !== null) {
        clearTimeout(this.flushTimer)
        this.flushTimer = null
      }
      return flushed
    }
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.pending.size === 0) return flushed
    const drained: PendingEntry[] = []
    for (const queue of this.pending.values()) {
      queue.drainTo(drained)
    }
    this.pending.clear()
    for (let i = 0; i < drained.length; i += 1) {
      const entry = drained[i]!
      flushed.push(this.commit(entry.input, entry.stream, entry.eventClass, entry.cause))
    }
    return flushed
  }

  read(cursor: EventCursor): CursorRead {
    const evictedSeq = this.lastEvictedSeq.get(cursor.stream)
    // 只有该流自身确实淘汰过 seq > cursor.afterSeq 的事件时，才存在真实缺口（BR-EVT2）。
    if (evictedSeq !== undefined && cursor.afterSeq < evictedSeq) {
      return { kind: 'reset', cursor: { stream: cursor.stream, afterSeq: this.seq } }
    }
    const ring = this.rings.get(cursor.stream)
    if (ring === undefined) return { kind: 'events', events: [] }
    return { kind: 'events', events: ring.readAfter(cursor.afterSeq) }
  }

  cursorFor(stream: EventCursor['stream']): EventCursor {
    return { stream, afterSeq: this.seq }
  }

  dispose(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.pending.clear()
    this.listeners.clear()
  }

  private resolveStream(input: DomainEventInput): EventEnvelope['stream'] {
    return input.stream ?? (input.scope.windowId !== undefined ? `window:${input.scope.windowId}` : 'app')
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, this.coalesceFlushMs)
    this.flushTimer.unref?.()
  }

  private commit(
    input: DomainEventInput,
    stream: EventEnvelope['stream'],
    eventClass: EventClass,
    current: Cause | undefined,
  ): EventEnvelope {
    const at = this.clock.now()
    const seq = (this.seq += 1)
    const envelope: EventEnvelope = {
      v: 1,
      id: nextEventId(at),
      seq,
      stream,
      at,
      type: input.type as KnownDomainEventType,
      scope: input.scope,
      actor: input.actor ?? { kind: 'system' },
      cause: current ?? { traceId: `sys_${seq}`, callId: `sys_${seq}` },
      class: eventClass,
      payload: input.payload ?? null,
      ...(input.coalesceKey !== undefined ? { coalesceKey: input.coalesceKey } : {}),
      ...(input.trust !== undefined ? { trust: input.trust } : {}),
      ...(input.sinceRevision !== undefined ? { sinceRevision: input.sinceRevision } : {}),
    }
    let ring = this.rings.get(stream)
    if (ring === undefined) {
      ring = new StreamRing(this.capacity)
      this.rings.set(stream, ring)
    }
    const evicted = ring.push(envelope)
    if (evicted !== undefined) this.lastEvictedSeq.set(stream, evicted.seq)
    this.dispatch(envelope)
    return envelope
  }

  /** E7：事件平面永不阻塞或抛错至主执行路径；单 hub 串行派发、不重试。 */
  private dispatch(envelope: EventEnvelope): void {
    this.invokeBucket(this.listeners.get(envelope.stream), envelope)
    this.invokeBucket(this.listeners.get('*'), envelope)
  }

  private invokeBucket(bucket: Set<EventHubListener> | undefined, envelope: EventEnvelope): void {
    if (bucket === undefined || bucket.size === 0) return
    if (bucket.size === 1) {
      const single = bucket.values().next().value
      if (single !== undefined) {
        try {
          single(envelope)
        } catch {
          // 隔离单个订阅者故障（E7）
        }
      }
      return
    }
    for (const listener of [...bucket]) {
      try {
        listener(envelope)
      } catch {
        // 隔离单个订阅者故障（E7）
      }
    }
  }
}
