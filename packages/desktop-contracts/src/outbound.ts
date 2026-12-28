/**
 * 单出站流与壳层桥形状（从 protocol / projection 拆出，打破循环导入）。
 *
 * 权威出处：`docs/design/event-plane.md` §4。
 */
import type { EventCursor, EventEnvelope, HelloPayload, ViewKind } from './events'
import type { CommandInput, CommandName, CommandOutput, InvokeResult, MirrorFrame, UiCommand } from './protocol'
import type { WindowProjection } from './projection'

/** 壳层出站协议版本：welcome 不匹配时 fail-fast，禁止静默降级。 */
export const SHELL_OUTBOUND_PROTOCOL_VERSION = 1

export type WelcomePayload = {
  protocolVersion: number
  projection: WindowProjection
  cursor: EventCursor
}

/** 单出站流 tagged union。`welcome` 是握手首帧。 */
export type Outbound =
  | { t: 'welcome'; protocolVersion: number; projection: WindowProjection; cursor: EventCursor }
  | { t: 'projection'; projection: WindowProjection }
  | { t: 'event'; event: EventEnvelope }
  | { t: 'command'; command: UiCommand }
  | { t: 'latest'; channel: 'mirror'; frame: MirrorFrame }
  | { t: 'reset'; cursor: EventCursor; projection: WindowProjection }

/** preload 暴露给壳层的唯一 API 形状（I9：窄通道 + 单出站流）。 */
export type ShellBridge = {
  invoke<C extends CommandName>(channel: C, payload: CommandInput<C>): Promise<InvokeResult<CommandOutput<C>>>
  hello(payload?: HelloPayload): void
  onOutbound(listener: (outbound: Outbound) => void): () => void
  viewKind: ViewKind
}
