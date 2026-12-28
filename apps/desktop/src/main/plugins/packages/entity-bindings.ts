/**
 * 通用会话实体绑定锁表 `app_settings['pkg.entityBindings']`（守 `I21`、`I2` 与伴生采集最小 Grant）。
 *
 * 纪律：
 * - 插件无领域特例：仅持久化 `{ packageId, entityRef, primarySessionId, sessionIds, updatedAt }`；
 * - 首次读取若 `pkg.entityBindings` 未初始化而旧 `app_settings['data.bindings']` 存在，自动升级迁移；
 * - **I21 顺序红线**：任何新 `sessionId` 落盘进 `pkg.entityBindings` 之前，若该会话 `policy.evaluate === true`，
 *   必须先调用 `sessionHost.sessions.update(sid, { policy: { ...policy, evaluate: false } })` 并记录审计
 *   `evaluate_locked_by_binding`（落盘后 `isBound(sid)` 即为真，`SessionRegistry` 禁止再改 `evaluate`）。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { isValidPackageId, type CompanionEntityBindingSyncItem } from '@ginko/desktop-contracts'

export const PKG_ENTITY_BINDINGS_SETTING_KEY = 'pkg.entityBindings'
export const LEGACY_DATA_BINDINGS_SETTING_KEY = 'data.bindings'

export type PackageEntityBindingRecord = {
  readonly packageId: string
  readonly entityRef: string
  readonly primarySessionId: string
  readonly sessionIds: string[]
  readonly scopeTag?: string
  readonly updatedAt: number
}

export type PackageEntityBinding = PackageEntityBindingRecord

const SCOPE_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function uniqueNonEmptyStrings(primary: string, extra: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (val: unknown): void => {
    if (typeof val !== 'string') return
    const trimmed = val.trim()
    if (trimmed === '' || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  push(primary)
  for (const item of extra) push(item)
  return out
}

function parseBindingRecord(value: unknown, fallbackNow: number): PackageEntityBindingRecord | null {
  if (!isRecord(value)) return null
  const packageId = typeof value['packageId'] === 'string' ? value['packageId'].trim() : ''
  const entityRef = typeof value['entityRef'] === 'string' ? value['entityRef'].trim() : ''
  const primarySessionId = typeof value['primarySessionId'] === 'string' ? value['primarySessionId'].trim() : ''
  if (!isValidPackageId(packageId) || entityRef === '' || primarySessionId === '') return null
  const rawSessions = Array.isArray(value['sessionIds']) ? value['sessionIds'] : []
  const sessionIds = uniqueNonEmptyStrings(primarySessionId, rawSessions)
  const rawScopeTag = typeof value['scopeTag'] === 'string' ? value['scopeTag'].trim() : ''
  const scopeTag = rawScopeTag !== '' && SCOPE_TAG_PATTERN.test(rawScopeTag) ? rawScopeTag : undefined
  const rawUpdatedAt = value['updatedAt']
  const updatedAt = typeof rawUpdatedAt === 'number' && Number.isFinite(rawUpdatedAt) ? rawUpdatedAt : fallbackNow
  return {
    packageId,
    entityRef,
    primarySessionId,
    sessionIds,
    ...(scopeTag === undefined ? {} : { scopeTag }),
    updatedAt,
  }
}

function migrateLegacyDataBindings(rawLegacy: unknown, now: number): PackageEntityBindingRecord[] {
  if (!Array.isArray(rawLegacy)) return []
  const migrated: PackageEntityBindingRecord[] = []
  const seenRefs = new Set<string>()
  for (const entry of rawLegacy) {
    if (!isRecord(entry)) continue
    const platform = typeof entry['platform'] === 'string' ? entry['platform'].trim() : ''
    const entityRef = typeof entry['entityRef'] === 'string' ? entry['entityRef'].trim() : ''
    const sessionId = typeof entry['sessionId'] === 'string' ? entry['sessionId'].trim() : ''
    if (!isValidPackageId(platform) || entityRef === '' || sessionId === '' || seenRefs.has(entityRef)) continue
    seenRefs.add(entityRef)
    const adSessionIds: string[] = []
    if (Array.isArray(entry['adAccounts'])) {
      for (const ad of entry['adAccounts']) {
        if (isRecord(ad) && typeof ad['sessionId'] === 'string') {
          adSessionIds.push(ad['sessionId'])
        }
      }
    }
    const createdAt = entry['createdAt']
    migrated.push({
      packageId: platform,
      entityRef,
      primarySessionId: sessionId,
      sessionIds: uniqueNonEmptyStrings(sessionId, adSessionIds),
      updatedAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : now,
    })
  }
  return migrated
}

/**
 * 读取全部实体绑定记录；首次读取若 `pkg.entityBindings` 为空而旧 `data.bindings` 存在，自动无缝升级落盘。
 */
export function readAllEntityBindings(ctx: Context): PackageEntityBindingRecord[] {
  const now = ctx.core.clock.now()
  const raw = ctx.core.store.getSetting(PKG_ENTITY_BINDINGS_SETTING_KEY)
  if (Array.isArray(raw) && raw.length > 0) {
    const out: PackageEntityBindingRecord[] = []
    for (const item of raw) {
      const parsed = parseBindingRecord(item, now)
      if (parsed !== null) out.push(parsed)
    }
    return out
  }
  const rawLegacy = ctx.core.store.getSetting(LEGACY_DATA_BINDINGS_SETTING_KEY)
  if (raw === undefined || raw === null) {
    const migrated = migrateLegacyDataBindings(rawLegacy, now)
    if (migrated.length > 0) {
      for (const item of migrated) {
        for (const sid of item.sessionIds) {
          lockEvaluateBeforePersist(ctx, sid, item.entityRef)
        }
      }
      ctx.core.store.setSetting(PKG_ENTITY_BINDINGS_SETTING_KEY, migrated, now)
      return migrated
    }
  }
  return []
}

/** 读取某个 `packageId` 所属的实体绑定列表。 */
export function readPackageEntityBindings(ctx: Context, packageId: string): PackageEntityBindingRecord[] {
  return readAllEntityBindings(ctx).filter((item) => item.packageId === packageId)
}

/** 提取旧 `app_settings['data.bindings']` 中归属指定 `packageId` 的原始 JSON（供伴生进程首次迁移）。 */
export function readLegacyBindingsJsonForPackage(ctx: Context, packageId: string): string | null {
  const rawLegacy = ctx.core.store.getSetting(LEGACY_DATA_BINDINGS_SETTING_KEY)
  if (!Array.isArray(rawLegacy) || rawLegacy.length === 0) return null
  const matching = rawLegacy.filter((item) => isRecord(item) && item['platform'] === packageId)
  return matching.length > 0 ? JSON.stringify(matching) : null
}

function lockEvaluateBeforePersist(ctx: Context, sessionId: string, entityRef: string): void {
  const targetSession = ctx.core.store.getSession?.(sessionId) ?? null
  if (targetSession !== null && targetSession.policy.evaluate === true) {
    ctx.sessionHost?.sessions?.update(sessionId, {
      policy: { ...targetSession.policy, evaluate: false },
    })
    ctx.core.onAudit({
      type: 'evaluate_locked_by_binding',
      sessionId,
      entityRef,
    })
  }
}

/**
 * 全量同步指定 `packageId` 的实体会话绑定表（守 `I21` 顺序：先关 `evaluate` + 留痕，再落盘并发事件）。
 */
export function syncPackageEntityBindings(
  ctx: Context,
  packageId: string,
  bindings: readonly CompanionEntityBindingSyncItem[],
): PackageEntityBindingRecord[] {
  if (!isValidPackageId(packageId)) {
    throw new GinkoError('INVALID_INPUT', `非法平台包 id：${packageId}`)
  }
  const now = ctx.core.clock.now()
  const current = readAllEntityBindings(ctx)
  const otherPackages = current.filter((item) => item.packageId !== packageId)
  const otherRefOwners = new Map(otherPackages.map((item) => [item.entityRef, item]))

  const normalized: PackageEntityBindingRecord[] = []
  const seenRefs = new Set<string>()
  for (const item of bindings) {
    const entityRef = typeof item.entityRef === 'string' ? item.entityRef.trim() : ''
    const primarySessionId = typeof item.primarySessionId === 'string' ? item.primarySessionId.trim() : ''
    if (entityRef === '' || primarySessionId === '') {
      throw new GinkoError('INVALID_INPUT', '实体绑定项 entityRef 与 primarySessionId 不能为空')
    }
    if (seenRefs.has(entityRef)) continue
    const conflict = otherRefOwners.get(entityRef)
    if (conflict !== undefined) {
      throw new GinkoError('ENTITY_CONFLICT', `实体 ${entityRef} 已由包 ${conflict.packageId} 绑定`, {
        entityRef,
        existingPackageId: conflict.packageId,
      })
    }
    seenRefs.add(entityRef)
    let scopeTag: string | undefined
    if (item.scopeTag !== undefined) {
      if (typeof item.scopeTag !== 'string' || !SCOPE_TAG_PATTERN.test(item.scopeTag.trim())) {
        throw new GinkoError('INVALID_INPUT', `实体绑定项 scopeTag 非法：${String(item.scopeTag)}`)
      }
      scopeTag = item.scopeTag.trim()
    }
    const sessionIds = uniqueNonEmptyStrings(primarySessionId, Array.isArray(item.sessionIds) ? item.sessionIds : [])
    normalized.push({
      packageId,
      entityRef,
      primarySessionId,
      sessionIds,
      ...(scopeTag === undefined ? {} : { scopeTag }),
      updatedAt: now,
    })
  }

  for (const item of normalized) {
    for (const sid of item.sessionIds) {
      lockEvaluateBeforePersist(ctx, sid, item.entityRef)
    }
  }

  const next = [...otherPackages, ...normalized]
  ctx.core.store.setSetting(PKG_ENTITY_BINDINGS_SETTING_KEY, next, now)
  ctx.emit('ginko:packages/bindings-changed')
  return normalized
}

/** 会话删除联动清理：剔除已删会话引用（主会话被删则移除该条绑定，附会话被删则从 `sessionIds` 剔除）。 */
export function pruneDeletedSessionFromEntityBindings(ctx: Context, sessionId: string): boolean {
  const trimmed = sessionId.trim()
  if (trimmed === '') return false
  const current = readAllEntityBindings(ctx)
  let changed = false
  const next: PackageEntityBindingRecord[] = []
  for (const item of current) {
    if (item.primarySessionId === trimmed) {
      changed = true
      continue
    }
    const filteredSids = item.sessionIds.filter((sid) => sid !== trimmed)
    if (filteredSids.length !== item.sessionIds.length) {
      changed = true
      next.push({ ...item, sessionIds: filteredSids, updatedAt: ctx.core.clock.now() })
    } else {
      next.push(item)
    }
  }
  if (!changed) return false
  ctx.core.store.setSetting(PKG_ENTITY_BINDINGS_SETTING_KEY, next, ctx.core.clock.now())
  ctx.emit('ginko:packages/bindings-changed')
  return true
}

/** 挂载通用 `entityRef → { sessionId, sessionIds, packageId }` 反查器与会话删除清理监听。 */
export function installPackageEntityBindings(ctx: Context): void {
  const resolvers = (ctx as Partial<Pick<Context, 'entityResolvers'>>).entityResolvers
  resolvers?.useDataEntityResolver((entityRef) => {
    const found = readAllEntityBindings(ctx).find((item) => item.entityRef === entityRef)
    if (found === undefined) return null
    return {
      sessionId: found.primarySessionId,
      sessionIds: found.sessionIds,
      packageId: found.packageId,
    }
  })
  ctx.on('ginko:session/will-delete', (sessionId) => {
    pruneDeletedSessionFromEntityBindings(ctx, sessionId)
  })
}
