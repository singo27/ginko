/**
 * 双向跨包伴生协议（`peerExports` / `peerAccess`）同意求值、Grant 对账与拓扑排序（`0033` §3，守 `check:host` ≤350 行）。
 */
import type { Context } from '../../bedrock/api'
import { COMPANION_COLLECT_CAPABILITIES, isStaticCapabilityId, type Grant } from '@ginko/control-plane'
import { resolvePeerTrustPolicy, type PackageFeedTrustMode } from '@ginko/desktop-contracts'
import type { ManagedCompanion } from './companion-discovery'
import { readPackageEntityBindings } from './entity-bindings'
import type { PackageRuntime } from './runtime'

export type PackageTrustModeLookup = (packageId: string) => PackageFeedTrustMode | undefined

export type ResolvedPeerConsent = {
  readonly callerPackageId: string
  readonly targetPackageId: string
  readonly effectiveTools: readonly string[]
  readonly shareEntityBindings: boolean
  readonly bindingScopes?: readonly string[]
}

export type ScopedEntityBinding = {
  readonly entityRef: string
  readonly sessionIds: readonly string[]
  readonly scopeTag?: string
}

function sessionStillExists(ctx: Context, sessionId: string): boolean {
  try {
    ctx.sessionHost.sessions.get(sessionId)
    return true
  } catch {
    return false
  }
}

export function readStoredEntityBindings(
  ctx: Context,
  packageId: string,
  entityRefFilter?: string,
): ScopedEntityBinding[] {
  const records = readPackageEntityBindings(ctx, packageId)
  const result: ScopedEntityBinding[] = []
  for (const rec of records) {
    if (entityRefFilter !== undefined && entityRefFilter !== '' && rec.entityRef !== entityRefFilter) continue
    const liveSids = rec.sessionIds.filter((sid) => sessionStillExists(ctx, sid))
    if (liveSids.length === 0) continue
    const scopeTag = typeof rec.scopeTag === 'string' && rec.scopeTag.trim() !== '' ? rec.scopeTag.trim() : undefined
    result.push({
      entityRef: rec.entityRef,
      sessionIds: liveSids,
      ...(scopeTag === undefined ? {} : { scopeTag }),
    })
  }
  return result
}

/** 校验双包运行态、双向声明与 `trustPolicy`，计算生效交集与共享绑定资格；不满足一律返回 `null`。 */
export function resolvePeerConsent(
  runtime: PackageRuntime,
  callerPackageId: string,
  getPackageTrustMode?: PackageTrustModeLookup,
): ResolvedPeerConsent | null {
  const caller = runtime.getRunning(callerPackageId)
  const peerAccess = caller?.manifest.peerAccess
  if (caller === undefined || peerAccess === undefined) return null

  const targetPackageId = peerAccess.targetPackageId
  if (targetPackageId === callerPackageId) return null

  const target = runtime.getRunning(targetPackageId)
  const peerExports = target?.manifest.peerExports
  if (target === undefined || peerExports === undefined) return null

  const trustPolicy = resolvePeerTrustPolicy(peerExports)
  if (trustPolicy === 'official') {
    const callerTrustMode = getPackageTrustMode?.(callerPackageId)
    if (callerTrustMode !== 'official') return null
  }

  const exportedSet = new Set(peerExports.tools)
  const effectiveTools: string[] = []
  const seen = new Set<string>()
  for (const tool of peerAccess.tools) {
    if (exportedSet.has(tool) && !seen.has(tool)) {
      seen.add(tool)
      effectiveTools.push(tool)
    }
  }

  const shareEntityBindings = peerAccess.shareEntityBindings === true && peerExports.allowShareEntityBindings === true
  return {
    callerPackageId,
    targetPackageId,
    effectiveTools,
    shareEntityBindings,
    ...(peerAccess.bindingScopes !== undefined ? { bindingScopes: peerAccess.bindingScopes } : {}),
  }
}

/**
 * 按 `peerAccess.bindingScopes` 过滤目标包实体绑定：
 * - 若未指定 `bindingScopes`，共享全部目标绑定；
 * - 若已指定 `bindingScopes`，仅放行 `scopeTag` 精确命中的行（缺少 `scopeTag` 一律不匹配，fail-closed）。
 */
export function filterBindingsByScopes<T extends ScopedEntityBinding>(
  bindings: readonly T[],
  bindingScopes?: readonly string[],
): T[] {
  if (bindingScopes === undefined) return [...bindings]
  if (bindingScopes.length === 0) return []
  const allowed = new Set(bindingScopes)
  return bindings.filter(
    (item) => typeof item.scopeTag === 'string' && item.scopeTag !== '' && allowed.has(item.scopeTag),
  )
}

function isCollectGrant(capabilities: readonly string[]): boolean {
  for (const cap of COMPANION_COLLECT_CAPABILITIES) {
    if (!capabilities.includes(cap)) return false
  }
  return true
}

function sameStringSet(actual: readonly string[], expected: ReadonlySet<string>): boolean {
  const actualSet = new Set(actual)
  if (actualSet.size !== expected.size) return false
  for (const value of expected) {
    if (!actualSet.has(value)) return false
  }
  return true
}

function revokeAll(ctx: Context, grants: readonly Grant[]): void {
  for (const stale of grants) {
    try {
      ctx.core.grants.revoke(stale.id)
    } catch {
      // 已吊销忽略
    }
  }
}

/**
 * 为已托管伴生进程对账 `source: 'peer'` Grant：
 * 双方均运行且双向同意有效时授交集工具与命中 `sessions`/`entities`；否则立即吊销全部已有 `peer` Grant（fail-closed）。
 */
export function reconcileCompanionPeerGrant(
  ctx: Context,
  runtime: PackageRuntime,
  clientId: string | undefined,
  packageId: string | undefined,
  options: {
    readonly getPackageTrustMode?: PackageTrustModeLookup
    readonly readLiveBindings: (targetPackageId: string) => readonly ScopedEntityBinding[]
  },
): Grant | null {
  if (clientId === undefined || clientId === '' || packageId === undefined || packageId === '') return null
  const existingPeerGrants = ctx.core.grants.listForClient(clientId).filter((grant) => grant.source === 'peer')
  const consent = resolvePeerConsent(runtime, packageId, options.getPackageTrustMode)
  if (consent === null) {
    revokeAll(ctx, existingPeerGrants)
    return null
  }

  const allowedTools = consent.effectiveTools.filter((tool) => {
    if (isStaticCapabilityId(tool)) return false
    const tier = ctx.core.registry?.tierOf(tool)
    return tier !== 'platform.write' && tier !== 'system' && tier !== 'human-only'
  })
  if (allowedTools.length === 0) {
    revokeAll(ctx, existingPeerGrants)
    return null
  }

  const sessions = new Set<string>()
  const entities = new Set<string>()
  if (consent.shareEntityBindings) {
    for (const item of filterBindingsByScopes(
      options.readLiveBindings(consent.targetPackageId),
      consent.bindingScopes,
    )) {
      entities.add(item.entityRef)
      for (const sid of item.sessionIds) sessions.add(sid)
    }
  }

  const expectedTools = new Set(allowedTools)
  const first = existingPeerGrants[0]
  if (
    existingPeerGrants.length === 1 &&
    first !== undefined &&
    first.scope.origins !== 'all' &&
    first.scope.origins.length === 0 &&
    sameStringSet(first.capabilities, expectedTools) &&
    sameStringSet(first.scope.sessions, sessions) &&
    sameStringSet(first.scope.entities, entities)
  ) {
    return first
  }

  revokeAll(ctx, existingPeerGrants)
  try {
    return ctx.core.grants.createCompanionPeerGrant({
      clientId,
      tools: allowedTools,
      sessions: [...sessions],
      entities: [...entities],
      expiresAt: null,
    })
  } catch (error) {
    ctx.core.onWarning(
      `签发伴生跨包 Peer Grant 失败（${packageId}）：${error instanceof Error ? error.message : String(error)}`,
      { packageId, targetPackageId: consent.targetPackageId },
    )
    return null
  }
}

/**
 * 为已托管伴生进程按自有与双向跨包已绑定实体补齐/对账最小采集 Grant 及 `source: 'peer'` Grant（零通配，任一方停包即吊销）。
 */
export function ensureCompanionCollectGrantForBindings(
  ctx: Context,
  runtime: PackageRuntime,
  clientId: string | undefined,
  packageId: string | undefined,
  explicit?: { readonly entityRef?: string; readonly sessionId?: string },
  reconcile = false,
  getPackageTrustMode?: PackageTrustModeLookup,
): void {
  if (clientId === undefined || clientId === '' || packageId === undefined || packageId === '') return
  const loaded = runtime.getRunning(packageId)
  const collectGrants = ctx.core.grants.listForClient(clientId).filter((grant) => isCollectGrant(grant.capabilities))

  reconcileCompanionPeerGrant(ctx, runtime, clientId, packageId, {
    ...(getPackageTrustMode === undefined ? {} : { getPackageTrustMode }),
    readLiveBindings: (targetId) => readStoredEntityBindings(ctx, targetId),
  })

  if (loaded === undefined || loaded.manifest.origins.length === 0) {
    if (reconcile) revokeAll(ctx, collectGrants)
    return
  }

  const allowedOrigins = [
    ...new Set([
      ...loaded.manifest.origins,
      ...(loaded.manifest.download?.allowedHosts ?? []).map((host) => `https://${host.trim().toLowerCase()}`),
    ]),
  ]

  const sessions = new Set<string>()
  const entities = new Set<string>()
  for (const b of readStoredEntityBindings(ctx, packageId, reconcile ? undefined : explicit?.entityRef)) {
    for (const sid of b.sessionIds) sessions.add(sid)
    entities.add(b.entityRef)
  }
  const peerConsent = resolvePeerConsent(runtime, packageId, getPackageTrustMode)
  if (peerConsent !== null && peerConsent.shareEntityBindings) {
    const shared = filterBindingsByScopes(
      readStoredEntityBindings(ctx, peerConsent.targetPackageId, reconcile ? undefined : explicit?.entityRef),
      peerConsent.bindingScopes,
    )
    for (const b of shared) {
      for (const sid of b.sessionIds) sessions.add(sid)
      entities.add(b.entityRef)
    }
  }
  if (
    explicit?.entityRef !== undefined &&
    explicit.entityRef.trim() !== '' &&
    explicit.sessionId !== undefined &&
    explicit.sessionId.trim() !== ''
  ) {
    entities.add(explicit.entityRef.trim())
    sessions.add(explicit.sessionId.trim())
  }

  const expectedOrigins = new Set(allowedOrigins.map((origin) => origin.toLowerCase()))
  if (reconcile) {
    const first = collectGrants[0]
    const exactMatch =
      sessions.size > 0 &&
      entities.size > 0 &&
      collectGrants.length === 1 &&
      first !== undefined &&
      first.scope.origins !== 'all' &&
      sameStringSet(first.scope.origins, expectedOrigins) &&
      sameStringSet(first.scope.sessions, sessions) &&
      sameStringSet(first.scope.entities, entities)
    if (exactMatch) return
    revokeAll(ctx, collectGrants)
    if (sessions.size === 0 || entities.size === 0) return
  } else {
    if (sessions.size === 0 || entities.size === 0) return
    const alreadyCovered = collectGrants.some(
      (grant) =>
        grant.scope.origins !== 'all' &&
        [...expectedOrigins].every((origin) => grant.scope.origins.includes(origin)) &&
        [...sessions].every((sid) => grant.scope.sessions.includes(sid)) &&
        [...entities].every((ref) => grant.scope.entities.includes(ref)),
    )
    if (alreadyCovered) return
  }

  ctx.core.grants.createCompanionCollectGrant({
    clientId,
    sessions: [...sessions],
    origins: allowedOrigins,
    entities: [...entities],
    expiresAt: null,
  })
}

export { sortPackagesByPeerDependency } from './companion-control'

/** 清理停止或中止启动时的伴生条目运行态与令牌文件。 */
export async function resetCompanionRuntimeFields(
  entry: ManagedCompanion,
  revokePairingToken?: (clientId: string) => void | Promise<void>,
  unlinkFn?: (path: string) => Promise<void>,
  overrideTokenPath?: string,
  overrideClientId?: string,
): Promise<void> {
  const tokenPath = overrideTokenPath ?? entry.tokenFilePath
  if (tokenPath !== undefined && unlinkFn !== undefined) {
    await unlinkFn(tokenPath).catch(() => undefined)
  }
  delete entry.tokenFilePath
  delete entry.controlSecret
  delete entry.controlEndpoint
  delete entry.meta
  const clientId = overrideClientId ?? entry.clientId
  if (clientId !== undefined) {
    if (entry.clientId === clientId) delete entry.clientId
    await Promise.resolve(revokePairingToken?.(clientId)).catch(() => undefined)
  }
  entry.processState = 'stopped'
}
