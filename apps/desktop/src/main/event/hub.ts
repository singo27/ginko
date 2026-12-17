/**
 * 事件枢纽：`seq` 单点分配、512 环缓冲、游标缺口 RESET、`coalesceKey` 合并、256 信号背压与 ≤16ms 批处理。
 *
 * 权威出处：`docs/design/event-plane.md` §3–§5。
 */
import { newId, type Clock } from '@ginko/browser-core'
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
} from '@ginko/contracts'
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
}

export type EventHubOptions = {
  clock: Clock
  capacity?: number
  signalQueueLimit?: number
  coalesceFlushMs?: number
}

export class EventHub {
  private readonly clock: Clock
  private seq = 0
  /** 按流独立环缓冲（event-plane.md §4）：单流高频刷屏不挤掉他流事件。 */
  private readonly rings = new Map<EventEnvelope['stream'], EventEnvelope[]>()
  /** 按流记录该流环缓冲最近一次实际淘汰的事件 seq，避免跨流全局 seq 间隙误判 RESET（BR-EVT2）。 */
  private readonly lastEvictedSeq = new Map<EventEnvelope['stream'], number>()
  /** 按流待合并批处理队列（event-plane.md §5）：signal 上限 256 丢最旧，invalidate 永不丢。 */
  private readonly pending = new Map<EventEnvelope['stream'], PendingEntry[]>()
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
      return ring?.[0]?.seq ?? this.seq
    }
    let min = this.seq
    for (const ring of this.rings.values()) {
      const first = ring[0]?.seq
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
      queue = []
      this.pending.set(stream, queue)
    }
    const key = input.coalesceKey
    if (key !== undefined && key !== '') {
      const existingIndex = queue.findIndex(
        (entry) => entry.eventClass === eventClass && entry.input.coalesceKey === key,
      )
      if (existingIndex >= 0) {
        queue[existingIndex] = { input, stream, eventClass, cause: resolvedCause }
        this.scheduleFlush()
        return true
      }
    }
    queue.push({ input, stream, eventClass, cause: resolvedCause })
    if (eventClass === 'signal') {
      let signalCount = 0
      for (const entry of queue) {
        if (entry.eventClass === 'signal') signalCount += 1
      }
      while (signalCount > this.signalQueueLimit) {
        const oldestSignalIndex = queue.findIndex((entry) => entry.eventClass === 'signal')
        if (oldestSignalIndex < 0) break
        queue.splice(oldestSignalIndex, 1)
        signalCount -= 1
        this.droppedSignals += 1
      }
    }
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
      for (const entry of queue) {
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
    const batches = [...this.pending.entries()]
    this.pending.clear()
    for (const [, queue] of batches) {
      for (const entry of queue) {
        flushed.push(this.commit(entry.input, entry.stream, entry.eventClass, entry.cause))
      }
    }
    return flushed
  }

  read(cursor: EventCursor): CursorRead {
    const ring = this.rings.get(cursor.stream) ?? []
    const evictedSeq = this.lastEvictedSeq.get(cursor.stream)
    // 只有该流自身确实淘汰过 seq > cursor.afterSeq 的事件时，才存在真实缺口（BR-EVT2）。
    if (evictedSeq !== undefined && cursor.afterSeq < evictedSeq) {
      return { kind: 'reset', cursor: { stream: cursor.stream, afterSeq: this.seq } }
    }
    const events = ring.filter((event) => event.seq > cursor.afterSeq)
    return { kind: 'events', events }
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
    const envelope: EventEnvelope = {
      v: 1,
      id: newId('evt'),
      seq: (this.seq += 1),
      stream,
      at: this.clock.now(),
      type: input.type as KnownDomainEventType,
      scope: input.scope,
      actor: input.actor ?? { kind: 'system' },
      cause: current ?? { traceId: `sys_${this.seq}`, callId: `sys_${this.seq}` },
      class: eventClass,
      payload: input.payload ?? null,
      ...(input.coalesceKey !== undefined ? { coalesceKey: input.coalesceKey } : {}),
      ...(input.trust !== undefined ? { trust: input.trust } : {}),
      ...(input.sinceRevision !== undefined ? { sinceRevision: input.sinceRevision } : {}),
    }
    let ring = this.rings.get(stream)
    if (ring === undefined) {
      ring = []
      this.rings.set(stream, ring)
    }
    ring.push(envelope)
    if (ring.length > this.capacity) {
      const evicted = ring.shift()
      if (evicted !== undefined) this.lastEvictedSeq.set(stream, evicted.seq)
    }
    this.dispatch(envelope)
    return envelope
  }

  /** E7：事件平面永不阻塞或抛错至主执行路径；单 hub 串行派发、不重试。 */
  private dispatch(envelope: EventEnvelope): void {
    const streamListeners = this.listeners.get(envelope.stream)
    if (streamListeners !== undefined) {
      for (const listener of [...streamListeners]) {
        try {
          listener(envelope)
        } catch {
          // 隔离单个订阅者故障（E7）
        }
      }
    }
    const wildcard = this.listeners.get('*')
    if (wildcard !== undefined) {
      for (const listener of [...wildcard]) {
        try {
          listener(envelope)
        } catch {
          // 隔离单个订阅者故障（E7）
        }
      }
    }
  }
}
