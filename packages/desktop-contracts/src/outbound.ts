/**
 * 单出站流与壳层桥形状（从 protocol / projection 拆出，打破循环导入）。
 */
import type { HelloPayload, ViewKind } from './events'
import type { ViewportRect } from './geometry'
import type { CommandInput, CommandName, CommandOutput, InvokeResult, MirrorFrame, UiCommand } from './protocol'
import type { WindowProjection } from './projection'
import type { ShellUiCommandName, ShellUiInput, ShellUiOutput } from './shell-ui'
import type { NoticeSpec, SurfaceSpec } from './surface'
import type { UiScale } from './ui-scale'

/** 壳层出站协议版本：welcome 不匹配时 fail-fast，禁止静默降级。 */
export const SHELL_OUTBOUND_PROTOCOL_VERSION = 1

export type WelcomePayload = {
  protocolVersion: number
  projection: WindowProjection
}

/** 单出站流 tagged union。`welcome` 是握手首帧。 */
export type Outbound =
  | { t: 'welcome'; protocolVersion: number; projection: WindowProjection }
  | { t: 'projection'; projection: WindowProjection }
  | {
      t: 'notices'
      effectiveTheme: 'dark' | 'light'
      uiScale: UiScale
      overlayRect: ViewportRect
      noticeRect: ViewportRect | null
      notices: NoticeSpec[]
    }
  | {
      t: 'overlay-surfaces'
      overlayRect: ViewportRect
      catcher: ViewportRect | null
      surfaces: SurfaceSpec[]
      noticeRect: ViewportRect | null
    }
  | { t: 'command'; command: UiCommand }
  | { t: 'latest'; channel: 'mirror'; frame: MirrorFrame }

/** preload 暴露给壳层的唯一 API 形状（I9：业务能力窄通道 + 纯 UI 轻量通道 + 单出站流）。 */
export type ShellBridge = {
  invoke<C extends CommandName>(channel: C, payload: CommandInput<C>): Promise<InvokeResult<CommandOutput<C>>>
  shellUi<C extends ShellUiCommandName>(op: C, payload: ShellUiInput<C>): Promise<InvokeResult<ShellUiOutput<C>>>
  hello(payload?: HelloPayload): void
  onOutbound(listener: (outbound: Outbound) => void): () => void
  viewKind: ViewKind
}
