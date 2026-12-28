/**
 * 受控因果帧：能力网关帧与原生被动源隔离帧（AsyncLocalStorage）。
 *
 * 权威出处：`docs/design/event-plane.md` §4、`docs/decisions/0038`。
 *
 * 全部 Electron / CDP 被动回调必须走 `runSystemEventFrame`，禁止裸读外层 cause。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { newCallId } from '@ginko/browser-core'
import type { Cause } from '@ginko/desktop-contracts'

export type EventScope = {
  sessionId?: string
  tabId?: string
  windowId?: string
  clientId?: string
}

const storage = new AsyncLocalStorage<Cause>()

export function getCurrentCause(): Cause | undefined {
  return storage.getStore()
}

export function setCauseAuditId(auditId: string): void {
  const current = storage.getStore()
  if (current === undefined) return
  current.auditId = auditId
}

export function setCauseDecisionId(decisionId: string): void {
  const current = storage.getStore()
  if (current === undefined) return
  current.decisionId = decisionId
}

export function runCapabilityFrame<T>(cause: Cause, fn: () => T): T {
  return storage.run({ ...cause }, fn)
}

/**
 * 为 Electron / CDP 原生被动回调开启全新根 Cause，阻断 ALS 跨回调串链。
 * `source` 只写入 Cause.source（被动源名），绝不占用 `parentEventId`（事件 ID）。
 */
export function runSystemEventFrame<T>(source: string, scope: EventScope, fn: () => T): T {
  void scope
  const callId = newCallId()
  const cause: Cause = {
    traceId: callId,
    callId,
    source,
  }
  return storage.run(cause, fn)
}

export function newRootCause(now?: number): Cause {
  const callId = newCallId(now)
  return { traceId: callId, callId }
}
