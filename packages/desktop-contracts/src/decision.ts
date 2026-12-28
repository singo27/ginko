/**
 * 决定内核契约：记录、视图、状态机与解析结果。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §6。
 */
import type { Cause } from './events'

export type DecisionActionTone = 'default' | 'primary' | 'danger'

export type DecisionAction = {
  id: string
  label: string
  tone?: DecisionActionTone
  requiresReason?: boolean
  isDefault?: boolean
}

export type DecisionKind = 'ui' | 'security' | 'grant' | 'gate'

export type DecisionState = 'pending' | 'resolved' | 'cancelled' | 'expired' | 'superseded'

export type DecisionScope = {
  windowId?: string
  sessionId?: string
  tabId?: string
  clientId?: string
}

/** 创建时的决定请求（内核分配 id 与过期时间）。 */
export type DecisionInput = {
  kind?: DecisionKind
  title: string
  message?: string
  detail?: string
  actions: DecisionAction[]
  cancelable?: boolean
  timeoutMs?: number
  scope?: DecisionScope
}

/** 投影给 overlay 的只读决定视图（渲染器不认识业务）。 */
export type DecisionView = {
  decisionId: string
  kind: DecisionKind
  title: string
  message?: string
  detail?: string
  actions: DecisionAction[]
  expiresAt: number
  cancelable: boolean
  state: DecisionState
}

export type DecisionPresentation = { surfaceId: string; windowId: string } | null

export type DecisionRecord = {
  decisionId: string
  kind: DecisionKind
  scope: DecisionScope
  state: DecisionState
  title: string
  message?: string
  detail?: string
  actions: DecisionAction[]
  defaultActionId?: string
  reasonRequired?: boolean
  cancelable: boolean
  presentation: DecisionPresentation
  audit: { intentAuditId?: string; terminalAuditId?: string }
  cause: Cause
  createdAt: number
  expiresAt: number
  resolvedAt?: number
  resolution?: DecisionResolution
}

/** 决定终态解析结果。`actionId === null` 表示取消 / 超时 / 退出。 */
export type DecisionResolution = {
  decisionId: string
  actionId: string | null
  reason?: string
  at: number
  windowId?: string
  surfaceId?: string
}

/** 统一裁决摘要（收件箱计数 / 状态查询）。 */
export type ResolutionSummary = {
  id: string
  kind: 'confirmation' | 'decision'
  state: string
  title?: string
  createdAt: number
  expiresAt: number
  traceId?: string
}
