/**
 * 事件平面契约：双层因果信封、单出站流通道名与壳层视图种类（零运行时依赖）。
 *
 * 权威出处：`docs/design/event-plane.md` §3 / §4 / §6、`docs/decisions/0038`。
 *
 * `Outbound` / `ShellBridge` 定义在 `outbound.ts`，避免与协议快照形成循环导入。
 */

/** 壳层三渲染器种类（`ControlGate` 入口 `caller.viewKind`）。 */
export type ViewKind = 'chrome' | 'overlay' | 'notice'

/**
 * 双层因果信封：
 * - `traceId` 跨确认卡 / 决定轮次继承；
 * - `callId` 单帧分配；
 * - `auditId` / `decisionId` / `parentEventId` 按需回填。
 */
export type Cause = {
  traceId: string
  callId: string
  auditId?: string
  decisionId?: string
  parentEventId?: string
  /** 被动事件源名（Electron / CDP 回调）；不得塞进 `parentEventId`。 */
  source?: string
}

export type EventClass = 'invalidate' | 'signal' | 'latest'

export type EventActor = {
  kind: 'human' | 'client' | 'system' | 'package' | 'scheduler'
  clientId?: string
  windowId?: string
}

export type EventScope = {
  sessionId?: string
  tabId?: string
  windowId?: string
  clientId?: string
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** 领域事件类型闭集（event-plane E8）；未知 type 由渲染器安全忽略。 */
export type KnownDomainEventType =
  | 'tab.updated'
  | 'window.focused'
  | 'notice.show'
  | 'notice.hide'
  | 'surface.changed'
  | 'decision.changed'

export const KNOWN_DOMAIN_EVENT_TYPES = [
  'tab.updated',
  'window.focused',
  'notice.show',
  'notice.hide',
  'surface.changed',
  'decision.changed',
] as const satisfies readonly KnownDomainEventType[]

const KNOWN_DOMAIN_EVENT_TYPE_SET: ReadonlySet<string> = new Set(KNOWN_DOMAIN_EVENT_TYPES)

export function isKnownDomainEventType(type: string): type is KnownDomainEventType {
  return KNOWN_DOMAIN_EVENT_TYPE_SET.has(type)
}

/** 事件信封：`seq` 由 EventHub 单点分配。 */
export type EventEnvelope = {
  v: 1
  id: string
  seq: number
  stream: 'app' | `window:${string}`
  at: number
  type: KnownDomainEventType
  scope: EventScope
  actor: EventActor
  cause: Cause
  class: EventClass
  sinceRevision?: number
  coalesceKey?: string
  trust?: 'untrusted'
  replay?: boolean
  payload: JsonValue
}

export type EventCursor = {
  stream: 'app' | `window:${string}`
  afterSeq: number
}

/** 壳层协议版本：不匹配时 fail-fast。 */
export const SHELL_PROTOCOL_VERSION = 1

/** 每流环缓冲容量。 */
export const EVENT_HUB_RING_SIZE = 512

/** 每流待派发 `signal` 队列上限（超限丢最旧 `signal`，永不丢 `invalidate`；event-plane.md §5）。 */
export const EVENT_HUB_SIGNAL_QUEUE_LIMIT = 256

/** 同宏任务事件合并批处理窗口（ms，event-plane.md §5）。 */
export const EVENT_HUB_COALESCE_FLUSH_MS = 16

/** 单出站流（main → 渲染器）。 */
export const IPC_OUTBOUND_CHANNEL = 'ginko:out'

/** 渲染器握手（渲染器 → main）。 */
export const IPC_HELLO_CHANNEL = 'ginko:hello'

export type HelloPayload = {
  viewKind: ViewKind
  /** 重连时携带上次游标；缺省表示首次握手，不下发回放。 */
  afterSeq?: number
}
