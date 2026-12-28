/**
 * 诊断信封的因果与作用域补全：只消费既有 `Cause`（`decisions/0041`）。
 *
 * `traceId / callId` 只贯通 main 进程内的能力帧与经 `confirmationId` / `decisionId`
 * 续接的轮次；帧外为空。作用域字段由调用方显式传入（不从渲染器透传）。
 */
import { getCurrentCause } from '@ginko/control-plane'
import type { LogRecord } from '@ginko/desktop-contracts'

export type LogContext = {
  windowId?: string
  sessionId?: string
  tabId?: string
  clientId?: string
}

export function withCause(
  record: Omit<LogRecord, 'traceId' | 'callId' | 'ts'> & { ts?: number; traceId?: string; callId?: string },
): LogRecord {
  const base: LogRecord = { ...record, ts: record.ts ?? Date.now() }
  if (base.traceId !== undefined || base.callId !== undefined) return base
  const cause = getCurrentCause()
  if (cause === undefined) return base
  return { ...base, traceId: cause.traceId, callId: cause.callId }
}

/** 便捷构造：scope 与 cause 一次补齐。 */
export function logRecord(
  base: Omit<LogRecord, 'traceId' | 'callId' | 'ts'> & { ts?: number },
  scope: LogContext = {},
): LogRecord {
  return withCause({
    ...base,
    ...(scope.windowId !== undefined ? { windowId: scope.windowId } : {}),
    ...(scope.sessionId !== undefined ? { sessionId: scope.sessionId } : {}),
    ...(scope.tabId !== undefined ? { tabId: scope.tabId } : {}),
    ...(scope.clientId !== undefined ? { clientId: scope.clientId } : {}),
  })
}
