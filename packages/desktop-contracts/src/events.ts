/**
 * 壳层 IPC 通道、视图种类与因果信封契约（零运行时依赖）。
 *
 * v0.6.0：壳层收敛为 2 渲染器（`chrome` / `overlay`），通知合并入 `overlay`，
 * 废弃 `EventHub` 环形缓冲与 `afterSeq` 游标回放，仅保留单出站直推通道 `ginko:out`、
 * 握手通道 `ginko:hello` 与高频纯 UI 轻量通道 `ginko:shell-ui`。
 */

/** 壳层双渲染器种类（`chrome` 主壳 + `overlay` 浮层与通知合平面）。 */
export type ViewKind = 'chrome' | 'overlay'

/**
 * 双层因果信封（审计链与决定轮次共用）：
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

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** 壳层协议版本：不匹配时 fail-fast。 */
export const SHELL_PROTOCOL_VERSION = 1

/** 单出站流（main → 渲染器）。 */
export const IPC_OUTBOUND_CHANNEL = 'ginko:out'

/** 渲染器握手（渲染器 → main）。 */
export const IPC_HELLO_CHANNEL = 'ginko:hello'

/** 壳层高频纯 UI / 几何 / 拖拽 / omnibox / 原生右键菜单轻量通道（绕过 ControlGate）。 */
export const IPC_SHELL_UI_CHANNEL = 'ginko:shell-ui'

export type HelloPayload = {
  viewKind: ViewKind
}
