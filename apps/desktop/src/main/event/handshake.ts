/**
 * 渲染器 hello 握手：welcome / 游标续传 / 缺口 RESET。
 *
 * 权威出处：`docs/design/event-plane.md` E2、`docs/design/01-browser/window-and-surface.md` §9。
 */
import {
  SHELL_OUTBOUND_PROTOCOL_VERSION,
  type EventCursor,
  type Outbound,
  type WindowProjection,
} from '@ginko/desktop-contracts'
import type { EventHub } from './hub'

export function buildHandshakeOutbounds(
  events: EventHub,
  projection: WindowProjection,
  stream: EventCursor['stream'],
  afterSeq?: number,
): Outbound[] {
  const cursor = events.cursorFor(stream)
  if (afterSeq === undefined) {
    return [{ t: 'welcome', protocolVersion: SHELL_OUTBOUND_PROTOCOL_VERSION, projection, cursor }]
  }
  const read = events.read({ stream, afterSeq })
  if (read.kind === 'reset') {
    return [{ t: 'reset', projection, cursor: read.cursor }]
  }
  return [
    { t: 'welcome', protocolVersion: SHELL_OUTBOUND_PROTOCOL_VERSION, projection, cursor },
    ...read.events.map((event) => ({ t: 'event' as const, event: { ...event, replay: true } })),
  ]
}
