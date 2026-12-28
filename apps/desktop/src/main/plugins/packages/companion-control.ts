/**
 * 伴生回环控制转发、源地址清洗与 `invoke_action` 纯内存瞬时单会话只读 Grant（`0033` §3.2，守 `check:host` ≤350 行）。
 */
import { randomBytes } from 'node:crypto'
import { GinkoError } from '@ginko/browser-core'
import { normalizeOriginPattern, validateGrantShape, type Grant, type GrantService } from '@ginko/control-plane'
import {
  COMPANION_HEARTBEAT_STALE_MS,
  validateCompanionControlResultData,
  type CompanionControlRequest,
  type CompanionControlResult,
  type CompanionPlanSummary,
  type CompanionRuntimeState,
} from '@ginko/desktop-contracts'

export type CompanionControlFetchFn = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export type ManagedCompanionRef = {
  readonly companionId: string
  readonly packageId: string
  readonly processState: CompanionRuntimeState['processState']
  readonly heartbeatAt?: number
  readonly controlEndpoint?: string
  readonly stopping: boolean
  readonly plans: readonly CompanionPlanSummary[]
}

/** `rpa_companion_control` 普通控制动作默认超时（10s）。 */
export const COMPANION_CONTROL_TIMEOUT_MS = 10_000

/** `rpa_companion_control(action: 'invoke_action')` 单次调用与瞬时租约最大超时（30s）。 */
export const INVOKE_ACTION_MAX_TIMEOUT_MS = 30_000

/**
 * `invoke_action` 未绑定会话瞬时单会话只读 Grant 能力闭集（`0033` §3.2）：
 * 零写能力、零 `page_act`、零 `page_evaluate`、零 `platform_downloadFile`。
 */
export const EPHEMERAL_INVOKE_ACTION_CAPABILITIES: readonly string[] = Object.freeze([
  'tab_list',
  'tab_open',
  'tab_close',
  'page_wait',
  'platform_identityProbe',
  'platform_signedFetch',
])

/** 清洗注入子进程 `GINKO_PACKAGE_REGISTRY_URL` 的源地址：仅允许 http/https，强制剥离任何 URL 内嵌凭据。 */
export function sanitizeRegistryUrlForChild(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return null
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    parsed.username = ''
    parsed.password = ''
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return null
  }
}

/** 校验伴生控制口地址：仅允许本机回环 `http://127.0.0.1:<port>/...`（防 SSRF）。 */
export function assertLoopbackControlEndpoint(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new GinkoError('INVALID_INPUT', '伴生控制地址 URL 非法')
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.port === '')
    throw new GinkoError('INVALID_INPUT', '伴生控制地址仅允许本机回环 http://127.0.0.1:<port>/...')
  if (parsed.username !== '' || parsed.password !== '')
    throw new GinkoError('INVALID_INPUT', '伴生控制地址禁止携带凭据')
  return parsed
}

/** 转发控制动作到本机伴生回环 HTTP 控制口（支持 `sessionId`、≤30s `invoke_action` 超时与 ≤1MiB `data` 强校验）。 */
export async function postCompanionControl(
  fetchFn: CompanionControlFetchFn,
  controlEndpoint: string,
  controlSecret: string | undefined,
  request: CompanionControlRequest,
  options: { readonly timeoutMs?: number } = {},
): Promise<CompanionControlResult> {
  const url = assertLoopbackControlEndpoint(controlEndpoint)
  const defaultTimeout =
    request.action === 'invoke_action' ? INVOKE_ACTION_MAX_TIMEOUT_MS : COMPANION_CONTROL_TIMEOUT_MS
  const requestedTimeout =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : defaultTimeout
  const effectiveTimeout =
    request.action === 'invoke_action' ? Math.min(requestedTimeout, INVOKE_ACTION_MAX_TIMEOUT_MS) : requestedTimeout
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), effectiveTimeout)
  timer.unref?.()
  try {
    const resp = await fetchFn(url.toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(controlSecret === undefined ? {} : { 'x-ginko-control-secret': controlSecret }),
      },
      body: JSON.stringify({
        action: request.action,
        ...(request.planId === undefined ? {} : { planId: request.planId }),
        ...(request.entityRef === undefined ? {} : { entityRef: request.entityRef }),
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        ...(request.payload === undefined ? {} : { payload: request.payload }),
      }),
      signal: controller.signal,
    })
    if (!resp.ok) throw new GinkoError('STAGE_UNAVAILABLE', `伴生控制转发失败：HTTP ${resp.status}`)
    const body = (await resp.json().catch(() => ({}))) as { accepted?: boolean; message?: string; data?: unknown }
    if (body.data !== undefined) {
      const dataCheck = validateCompanionControlResultData(body.data)
      if (!dataCheck.ok) {
        throw new GinkoError('EVIDENCE_REJECTED', `伴生控制结果 data 超限或非法：${dataCheck.reason}`, {
          companionId: request.companionId,
          action: request.action,
          reason: dataCheck.reason,
        })
      }
    }
    return {
      ok: true,
      companionId: request.companionId,
      action: request.action,
      accepted: body.accepted !== false,
      ...(typeof body.message === 'string' ? { message: body.message } : {}),
      ...(body.data !== undefined ? { data: body.data } : {}),
    }
  } finally {
    clearTimeout(timer)
  }
}

type EphemeralGrantStore = {
  readonly byId: Map<string, Grant>
}

const EPHEMERAL_STORES = new WeakMap<GrantService, EphemeralGrantStore>()

/** 为 `GrantService` 挂载纯内存瞬时 Grant 覆盖层（幂等；绝不落盘至 SQLite；容忍精简测试 stub）。 */
export function ensureEphemeralGrantOverlay(
  grants: GrantService | undefined,
  nowFn: () => number,
): EphemeralGrantStore | null {
  if (grants === undefined || typeof grants.listForClient !== 'function' || typeof grants.revoke !== 'function') {
    return null
  }
  const existing = EPHEMERAL_STORES.get(grants)
  if (existing !== undefined) return existing

  const store: EphemeralGrantStore = { byId: new Map() }
  const origListForClient = grants.listForClient.bind(grants)
  const origRevoke = grants.revoke.bind(grants)
  const origRevokeForSession =
    typeof grants.revokeForSession === 'function' ? grants.revokeForSession.bind(grants) : undefined

  grants.listForClient = (clientId: string): Grant[] => {
    const base = origListForClient(clientId)
    if (store.byId.size === 0) return base
    const now = nowFn()
    const extra: Grant[] = []
    for (const [id, grant] of store.byId) {
      if (grant.expiresAt !== null && grant.expiresAt <= now) store.byId.delete(id)
      else if (grant.clientId === clientId && grant.revokedAt === undefined) extra.push(grant)
    }
    return extra.length === 0 ? base : [...base, ...extra]
  }
  grants.revoke = (grantId: string): void => {
    if (!store.byId.delete(grantId)) origRevoke(grantId)
  }
  if (origRevokeForSession !== undefined) {
    grants.revokeForSession = (sessionId: string): number => {
      let removed = 0
      for (const [id, grant] of store.byId) {
        if (grant.scope.sessions.includes(sessionId)) {
          store.byId.delete(id)
          removed += 1
        }
      }
      return origRevokeForSession(sessionId) + removed
    }
  }
  EPHEMERAL_STORES.set(grants, store)
  return store
}

/**
 * 签发纯内存瞬时单会话只读 Grant（仅 `[sessionId] × origins`，能力闭集仅 6 项只读/标签原语，超时 ≤30s，绝不落盘）。
 * 调用方必须在 `try ... finally` 中调用返回的 `revoke()`。
 */
export function issueEphemeralInvokeActionGrant(input: {
  readonly grants: GrantService
  readonly nowFn: () => number
  readonly clientId: string
  readonly sessionId: string
  readonly origins: readonly string[]
  readonly timeoutMs?: number
}): { readonly grant: Grant; readonly revoke: () => void } {
  const sessionId = input.sessionId.trim()
  if (sessionId === '' || sessionId === '*') {
    throw new GinkoError('INVALID_INPUT', 'invoke_action 瞬时租约必须指定合法 sessionId')
  }
  const store = ensureEphemeralGrantOverlay(input.grants, input.nowFn)
  if (store === null) {
    throw new GinkoError('STAGE_UNAVAILABLE', 'GrantService 未就绪，无法签发瞬时只读租约')
  }
  const now = input.nowFn()
  const ttl = Math.min(Math.max(1, input.timeoutMs ?? INVOKE_ACTION_MAX_TIMEOUT_MS), INVOKE_ACTION_MAX_TIMEOUT_MS)
  const normalizedOrigins = [...new Set(input.origins.map((origin) => normalizeOriginPattern(origin)))]
  const grant: Grant = {
    id: `grant_ephemeral_${now.toString(36)}_${randomBytes(6).toString('hex')}`,
    clientId: input.clientId,
    scope: { sessions: [sessionId], origins: normalizedOrigins, entities: [] },
    capabilities: [...EPHEMERAL_INVOKE_ACTION_CAPABILITIES],
    constraints: {},
    presence: 'none',
    expiresAt: now + ttl,
    source: 'card',
    createdAt: now,
  }
  validateGrantShape(grant)
  store.byId.set(grant.id, grant)
  return { grant, revoke: () => void store.byId.delete(grant.id) }
}

/** 按 `peerAccess.targetPackageId` 计算启动拓扑序（目标主包优先于伴生消费方）；涉环包归入 `cycleIds`（fail-closed）。 */
export function sortPackagesByPeerDependency(
  packageIds: readonly string[],
  getPeerTargetPackageId?: (packageId: string) => string | undefined,
): { readonly ordered: string[]; readonly cycleIds: string[] } {
  const uniqueIds = [...new Set(packageIds)]
  if (uniqueIds.length === 0 || getPeerTargetPackageId === undefined) return { ordered: uniqueIds, cycleIds: [] }
  const idSet = new Set(uniqueIds)
  const inDegree = new Map<string, number>(uniqueIds.map((id) => [id, 0]))
  const dependents = new Map<string, string[]>(uniqueIds.map((id) => [id, []]))
  for (const consumerId of uniqueIds) {
    const targetId = getPeerTargetPackageId(consumerId)
    if (targetId === undefined || !idSet.has(targetId)) continue
    dependents.get(targetId)!.push(consumerId)
    inDegree.set(consumerId, (inDegree.get(consumerId) ?? 0) + 1)
  }
  const queue = uniqueIds.filter((id) => (inDegree.get(id) ?? 0) === 0)
  const ordered: string[] = []
  while (queue.length > 0) {
    const current = queue.shift()!
    ordered.push(current)
    for (const next of dependents.get(current) ?? []) {
      const deg = (inDegree.get(next) ?? 0) - 1
      inDegree.set(next, deg)
      if (deg === 0) queue.push(next)
    }
  }
  const orderedSet = new Set(ordered)
  return { ordered, cycleIds: uniqueIds.filter((id) => !orderedSet.has(id)) }
}

/** 汇总指定平台包及其关联 `peerAccess` 伴生当前正在执行的采集/导入任务。 */
export function collectActiveTasksForPackage(
  managed: Iterable<ManagedCompanionRef>,
  packageId: string,
  now: number,
  getPeerTargetPackageId?: (packageId: string) => string | undefined,
): Array<{ companionId: string; planId: string; entityRef: string }> {
  const entries = [...managed]
  const related = new Set<string>([packageId])
  for (const e of entries) if (getPeerTargetPackageId?.(e.packageId) === packageId) related.add(e.packageId)
  const isOnline = (e: ManagedCompanionRef): boolean =>
    e.processState === 'running' && e.heartbeatAt !== undefined && now - e.heartbeatAt <= COMPANION_HEARTBEAT_STALE_MS
  return entries
    .filter((e) => related.has(e.packageId) && isOnline(e))
    .flatMap((e) =>
      e.plans
        .filter((p) => p.status === 'running')
        .map((p) => ({ companionId: e.companionId, planId: p.planId, entityRef: p.entityRef })),
    )
}

/** 停包/卸载前校验本包及关联跨包伴生无在途任务（fail-closed 抛 `CAPACITY`）。 */
export function assertNoActiveTasks(
  packageId: string,
  activeTasks: ReadonlyArray<{ companionId: string; planId: string; entityRef: string }>,
  actionLabel = '停止',
): void {
  if (activeTasks.length === 0) return
  const planIds = activeTasks.map((t) => t.planId).join('、')
  throw new GinkoError(
    'CAPACITY',
    `平台包 ${packageId} 或关联伴生仍有 ${activeTasks.length} 个正在执行的采集/导入任务（${planIds}），请等待完成或暂停后再${actionLabel}`,
    { packageCode: 'ACTIVE_TASK_RUNNING', packageId, activeTasks },
  )
}

export type NotifyPeerBindingsOptions = {
  readonly filterPeer?: (peerPackageId: string, targetPkgId: string) => boolean
  readonly buildPayload?: (peerPackageId: string, targetPkgId: string) => Record<string, unknown> | undefined
}

/** 向引用目标包的在线伴生异步推送 `sync_bindings` 控制动作（失败仅告警，不阻断主流程）。 */
export async function dispatchPeerBindingsChanged(input: {
  readonly managed: Iterable<ManagedCompanionRef>
  readonly targetPackageId?: string
  readonly getPeerTargetPackageId?: (packageId: string) => string | undefined
  readonly sendControl: (request: CompanionControlRequest) => Promise<CompanionControlResult>
  readonly onWarning?: (message: string, details?: Record<string, unknown>) => void
  readonly options?: NotifyPeerBindingsOptions
}): Promise<void> {
  const tasks: Array<Promise<void>> = []
  for (const entry of input.managed) {
    if (entry.stopping || entry.processState !== 'running' || !entry.controlEndpoint) continue
    const peerTarget = input.getPeerTargetPackageId?.(entry.packageId)
    if (peerTarget === undefined) continue
    if (input.targetPackageId !== undefined && peerTarget !== input.targetPackageId) continue
    if (input.options?.filterPeer !== undefined && !input.options.filterPeer(entry.packageId, peerTarget)) continue
    const payload = input.options?.buildPayload?.(entry.packageId, peerTarget)
    tasks.push(
      input
        .sendControl({
          companionId: entry.companionId,
          action: 'sync_bindings',
          ...(payload === undefined ? {} : { payload }),
        })
        .then(() => undefined)
        .catch((error: unknown) => {
          input.onWarning?.(
            `推送 sync_bindings 至伴生 ${entry.companionId} 失败：${error instanceof Error ? error.message : String(error)}`,
            { companionId: entry.companionId, packageId: entry.packageId, targetPackageId: peerTarget },
          )
        }),
    )
  }
  await Promise.all(tasks)
}
