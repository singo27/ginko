/**
 * Grant：列出 / 能力目录 / 申请 / 撤销。
 *
 * 会话删除时的 Grant 吊销由删除事务统一调用 `GrantService.revokeForSession`，
 * 本插件不再注册 `session/will-delete` 监听（避免同一规则两处实现）。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import {
  PLUGIN_READ_CAPABILITY,
  assertAllowedGrantOriginPattern,
  isCompanionPairing,
  isWriteTierCapability,
  openGrantRequestConfirmation,
  type Grant,
  type PolicyTier,
} from '@ginko/control-plane'
import type { AdminGrantView, CommandInput, CommandOutput } from '@ginko/desktop-contracts'

function toAdminGrantView(grant: Grant): AdminGrantView {
  return {
    grantId: grant.id,
    clientId: grant.clientId,
    capabilities: [...grant.capabilities],
    sessions: [...grant.scope.sessions],
    ...(grant.scope.allSessions === true ? { allSessions: true } : {}),
    ...(grant.scope.excludeSessions !== undefined && grant.scope.excludeSessions.length > 0
      ? { excludeSessions: [...grant.scope.excludeSessions] }
      : {}),
    origins: grant.scope.origins === 'all' ? 'all' : [...grant.scope.origins],
    entities: [...grant.scope.entities],
    ...(grant.scope.allSessionEntities === true ? { allSessionEntities: true } : {}),
    ...(grant.scope.global === true ? { global: true } : {}),
    expiresAt: grant.expiresAt,
    createdAt: grant.createdAt,
    source: grant.source,
  }
}

export function listClientGrants(ctx: Context, clientId: string): CommandOutput<'grant_list'> {
  return {
    grants: ctx.core.grants.listForClient(clientId).map((grant) => ({
      grantId: grant.id,
      capabilities: [...grant.capabilities],
      sessions: [...grant.scope.sessions],
      ...(grant.scope.allSessions === true ? { allSessions: true } : {}),
      ...(grant.scope.excludeSessions !== undefined && grant.scope.excludeSessions.length > 0
        ? { excludeSessions: [...grant.scope.excludeSessions] }
        : {}),
      origins: grant.scope.origins === 'all' ? 'all' : [...grant.scope.origins],
      ...(grant.scope.allSessionEntities === true ? { allSessionEntities: true } : {}),
      ...(grant.scope.global === true ? { global: true } : {}),
      expiresAt: grant.expiresAt,
      source: grant.source,
    })),
  }
}

export function listExposedGrantCapabilities(ctx: Context, clientId?: string): CommandOutput<'grant_capabilities'> {
  const isExternalClient =
    clientId !== undefined && clientId !== 'human' && !isCompanionPairing(ctx.core.pairing.get(clientId))
  return {
    capabilities: ctx.core.registry
      .listExposedCapabilities()
      .filter((capability) => !(isExternalClient && (capability.companionOnly || capability.mcpHidden === true)))
      .map((capability) => ({
        id: capability.id,
        tier: capability.tier,
        description: capability.description,
        targetKind: capability.targetKind,
      })),
  }
}

export async function requestGrant(
  ctx: Context,
  clientId: string,
  input: CommandInput<'grant_request'>,
): Promise<{ confirmationId: string }> {
  if (input.capabilities.length === 0) {
    throw new GinkoError('INVALID_INPUT', 'capabilities 不能为空')
  }
  if (input.capabilities.includes(PLUGIN_READ_CAPABILITY)) {
    throw new GinkoError('INVALID_INPUT', `grant_request 禁止申请 ${PLUGIN_READ_CAPABILITY}`)
  }
  const globalScope = input.scope.global === true
  const entities = input.scope.entities ?? []
  if (!Array.isArray(input.scope.sessions) || (input.scope.sessions.length === 0 && !globalScope)) {
    throw new GinkoError('INVALID_INPUT', 'scope.sessions 不能为空')
  }
  for (const sessionId of input.scope.sessions) {
    if (typeof sessionId !== 'string' || sessionId === '' || !ctx.sessionHost.sessions.has(sessionId)) {
      throw new GinkoError('INVALID_INPUT', `身份不存在：${String(sessionId)}`)
    }
  }
  if (
    !Array.isArray(input.scope.origins) ||
    (input.scope.origins.length === 0 && !globalScope && entities.length === 0)
  ) {
    throw new GinkoError('INVALID_INPUT', 'scope.origins 必须是非空数组，且不得为 all')
  }
  for (const origin of input.scope.origins) {
    if (origin === 'all') throw new GinkoError('INVALID_INPUT', 'scope.origins 不得为 all')
    assertAllowedGrantOriginPattern(origin)
  }
  for (const entityRef of entities) {
    if (typeof entityRef !== 'string' || entityRef === '') {
      throw new GinkoError('INVALID_INPUT', 'scope.entities 含非法 entityRef')
    }
  }
  const pairing = ctx.core.pairing.get(clientId)
  const isCompanionClient = isCompanionPairing(pairing)
  const specById = new Map(ctx.core.registry.list().map((item) => [item.id as string, item]))
  for (const cap of input.capabilities) {
    const spec = specById.get(cap)
    if (spec !== undefined && spec.companionOnly && !isCompanionClient) {
      throw new GinkoError('INVALID_INPUT', `不可申请伴生内部能力：${cap}`)
    }
    if (
      spec === undefined ||
      spec.humanOnly ||
      spec.viewAction ||
      isWriteTierCapability(cap, () => spec.tier as PolicyTier)
    ) {
      throw new GinkoError('INVALID_INPUT', `不可申请的能力（写类能力在 M1 只允许单次确认）：${cap}`)
    }
  }
  const requestsInteractiveControl = input.capabilities.some((cap) => {
    const spec = specById.get(cap)
    return spec !== undefined && (spec.tier === 'act' || spec.tier === 'act.lent')
  })
  const hasBoundSessionWithoutEndpoints =
    requestsInteractiveControl &&
    input.scope.sessions.some(
      (sessionId) => ctx.sessionHost.getWriteGateStatus(sessionId).status === 'entity_bound_no_endpoints',
    )
  const writeGateStatus = hasBoundSessionWithoutEndpoints ? ('entity_bound_no_endpoints' as const) : undefined
  const opened = openGrantRequestConfirmation({
    confirmations: ctx.core.confirmations,
    audit: ctx.core.auditLog,
    clientId,
    clientDisplayName: pairing?.displayName ?? clientId,
    capabilities: input.capabilities,
    sessions: input.scope.sessions,
    origins: input.scope.origins,
    entities,
    ...(globalScope ? { global: true } : {}),
    ...(writeGateStatus !== undefined ? { writeGateStatus } : {}),
    reason: input.reason,
    ...(input.constraints !== undefined ? { constraints: input.constraints } : {}),
  })
  ctx.windowManager.broadcastAll()
  return { confirmationId: opened.confirmationId }
}

export async function revokeGrant(ctx: Context, clientId: string, grantId: string): Promise<{ ok: true }> {
  const grant = ctx.core.grants.get(grantId)
  if (grant === null) throw new GinkoError('NOT_FOUND', `Grant 不存在：${grantId}`)
  if (grant.clientId !== clientId) {
    throw new GinkoError('GRANT_DENIED', '不能撤销其他客户端的 Grant', { grantId })
  }
  ctx.core.grants.revoke(grantId)
  ctx.core.onAudit({ type: 'grant_revoked', grantId, clientId: grant.clientId })
  ctx.windowManager.broadcastAll()
  return { ok: true }
}

export function listAdminGrants(ctx: Context, clientId?: string): CommandOutput<'grant_admin_list'> {
  return {
    grants: ctx.core.grants.listActive(clientId).map(toAdminGrantView),
  }
}

export async function createAdminGrant(
  ctx: Context,
  input: CommandInput<'grant_admin_create'>,
): Promise<CommandOutput<'grant_admin_create'>> {
  const pairing = ctx.core.pairing.get(input.clientId)
  if (pairing === null || pairing.revokedAt !== null) {
    throw new GinkoError('NOT_FOUND', `有效凭据不存在或已吊销：${input.clientId}`)
  }
  if (input.scopeKind === 'site' || input.scopeKind === 'session') {
    if (typeof input.sessionId !== 'string' || !ctx.sessionHost.sessions.has(input.sessionId)) {
      throw new GinkoError('INVALID_INPUT', `目标身份不存在：${String(input.sessionId ?? '')}`)
    }
  }
  if (input.scopeKind === 'all_sessions' && input.excludeSessions !== undefined) {
    for (const sessionId of input.excludeSessions) {
      if (!ctx.sessionHost.sessions.has(sessionId)) {
        throw new GinkoError('INVALID_INPUT', `排除的身份不存在：${sessionId}`)
      }
    }
  }
  const grant = ctx.core.grants.createAdminPreset({
    clientId: input.clientId,
    scopeKind: input.scopeKind,
    depth: input.depth,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
    ...(input.allowSubdomains === true ? { allowSubdomains: true } : {}),
    ...(input.excludeSessions !== undefined ? { excludeSessions: input.excludeSessions } : {}),
    ...(input.constraints !== undefined ? { constraints: input.constraints } : {}),
    ttl: input.ttl,
  })
  ctx.core.onAudit({
    type: 'grant_created',
    grantId: grant.id,
    clientId: grant.clientId,
    scopeKind: input.scopeKind,
    depth: input.depth,
    ttl: input.ttl,
  })
  ctx.windowManager.broadcastAll()
  return { grant: toAdminGrantView(grant) }
}

export async function revokeAdminGrant(ctx: Context, grantId: string): Promise<{ ok: true }> {
  const grant = ctx.core.grants.get(grantId)
  if (grant === null) throw new GinkoError('NOT_FOUND', `Grant 不存在：${grantId}`)
  ctx.core.grants.revoke(grantId)
  ctx.core.onAudit({ type: 'grant_revoked', grantId, clientId: grant.clientId })
  ctx.windowManager.broadcastAll()
  return { ok: true }
}
