/**
 * 诊断日志端口契约（纯类型，零 Node / Electron）。
 *
 * 权威出处：`docs/decisions/0041`、`docs/design/02-control/control-plane.md` §9、
 * `docs/design/event-plane.md` §3。端口在 contracts，文件实现只在 `apps/desktop/src/main/diagnostics/`；
 * `control-plane` / `browser-core` 只依赖本文件的类型，不感知落盘。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal'

/** 子系统闭集（新增必须同步 `security.md` §2 扫描口径与规格 0005 §3.3）。 */
export const DIAGNOSTIC_SUBSYSTEMS = [
  'app.boot',
  'window.runtime',
  'session.partition',
  'tab.runtime',
  'control.gate',
  'mcp.server',
  'mcp.bridge',
  'cdp.gate',
  'shell.renderer',
  'store.sqlite',
] as const

export type DiagnosticSubsystem = (typeof DIAGNOSTIC_SUBSYSTEMS)[number]

/** 错误摘要：只保留定位所需的三字段与栈前 3 帧（出口脱敏）。 */
export type LogErrorSummary = {
  name: string
  message: string
  code?: string
  /** 栈前 3 帧（已脱敏）。 */
  stack?: string[]
}

/** 统一日志信封（`0041`）。 */
export type LogRecord = {
  /** Unix 毫秒。 */
  ts: number
  level: LogLevel
  subsystem: DiagnosticSubsystem
  event: string
  msg: string
  durationMs?: number
  windowId?: string
  sessionId?: string
  tabId?: string
  clientId?: string
  traceId?: string
  callId?: string
  data?: Record<string, unknown>
  err?: LogErrorSummary
}

/** 唯一的写入端口；实现方必须自行保证不抛错（日志失败绝不反向影响业务）。 */
export interface LogSink {
  write(record: LogRecord): void
}

/** 诊断查询（`human-only` 能力 `diagnostic_query` 的入参）。 */
export type DiagnosticQueryInput = {
  level?: LogLevel
  subsystem?: DiagnosticSubsystem
  sessionId?: string
  traceId?: string
  keyword?: string
  beforeTs?: number
  beforeOffset?: number
  limit?: number
  offset?: number
}

export type DiagnosticQueryCursor = {
  beforeTs: number
  beforeOffset: number
}

export type DiagnosticQueryResult = {
  records: LogRecord[]
  total: number
  hasMore?: boolean
  nextCursor?: DiagnosticQueryCursor
}
