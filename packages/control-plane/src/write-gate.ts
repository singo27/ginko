/**
 * CDP 写端点闸门（Write Gate）：网络层兜底拦截客户端受控标签发起的未授权写请求。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §6、`docs/design/invariants.md` I18、
 * `decisions/0024`、`0028`（端点级能力与精确 requestId 票据）。
 *
 * M1b 边界：
 * - 规则来自「平台包声明的写端点」（M2）；M1b 用内置**夹具规则**（`GINKO_WRITE_GATE_FIXTURE=1`
 *   时启用：任何发往 `127.0.0.1` 的非 GET 请求）验证「挂起 → 确认卡 → 票据 → 放行/拒绝」全链路；
 * - 票据只对**精确 `requestId`** 生效，`continueRequest` 前 CAS 原子消费；
 * - 拒绝 / 收回 / 超时一律 `Fetch.failRequest({errorReason: 'BlockedByClient'})`，服务端零请求到达。
 */
import { createHash } from 'node:crypto'
import { GinkoError } from '@ginko/browser-core'

/** S12：平台写动作需要人工在场观看但当前未被观看的稳定原因码。 */
export const WATCH_REQUIRED_REASON = 'WATCH_REQUIRED' as const
export const WRITE_LOCK_HELD_REASON = 'WRITE_LOCK_HELD' as const
export const DEFAULT_ENTITY_WRITE_LOCK_TTL_MS = 60_000

export type WriteGateRule = {
  /** 端点级授权单位 `endpoint:<pkg>.<endpointId>`（M1b 夹具为 `endpoint:fixture.write`）。 */
  capability: string
  endpointId: string
  /** 精确 method 列表（大写）。 */
  methods: string[]
  /** origin 模式（支持 `http://127.0.0.1:*` 端口通配，仅用于本地夹具）。 */
  originPatterns: string[]
  /** S12：该写端点是否要求人工在场观看（watch-mode）。 */
  requiresWatch?: boolean
}

export type NormalizedRequest = {
  method: string
  origin: string
  path: string
  /** sha256(原始 body + 规范化 query)。 */
  bodyHash: string
  resourceType: string
}

export type GateRequestDetails = {
  requestId: string
  method: string
  url: string
  resourceType: string
  postData?: string
}

export type GateTicket = {
  ticketId: string
  confirmationId?: string
  requestId: string
  endpointId: string
  capability: string
  method: string
  origin: string
  path: string
  bodyHash: string
  expiresAt: number
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** 是否只读方法（闸门只拦写）。 */
export function isReadMethod(method: string): boolean {
  return READ_METHODS.has(method.toUpperCase())
}

/** 规范化请求（origin 小写去默认端口、path 去尾斜杠、query 规范化后参与 bodyHash）。 */
export function normalizeRequest(details: GateRequestDetails): NormalizedRequest | null {
  let url: URL
  try {
    url = new URL(details.url)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const stripped = url.pathname.replace(/\/+$/, '')
  const path = stripped === '' ? '/' : stripped
  // control-plane.md §6：query 按 key 稳定排序，同 key 保持原始出现顺序；
  // 百分号编码 key/value 并对 postData 加字节长度前缀定界，防止 query 与 body 碰撞。
  const query = [...url.searchParams.entries()]
    .sort(([aKey], [bKey]) => (aKey < bKey ? -1 : aKey > bKey ? 1 : 0))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&')
  const postData = details.postData ?? ''
  const bodyHash = createHash('sha256')
    .update(`${Buffer.byteLength(postData, 'utf8')}:`, 'utf8')
    .update(postData, 'utf8')
    .update('\n')
    .update(query, 'utf8')
    .digest('hex')
  return {
    method: details.method.toUpperCase(),
    origin: url.origin,
    path,
    bodyHash,
    resourceType: details.resourceType,
  }
}

function normalizeGateHttpOrigin(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return null
    }
    return parsed.origin.toLowerCase()
  } catch {
    return null
  }
}

/** origin 模式匹配（仅夹具用到端口通配；其余按精确 origin，默认端口 :80/:443 归一化）。与 `policy` 的子域通配语义不同，故独立命名。 */
export function matchGateOriginPattern(pattern: string, origin: string): boolean {
  const normalizedOrigin = normalizeGateHttpOrigin(origin)
  if (normalizedOrigin === null) return false
  const trimmedPattern = pattern.trim()
  const wildcard = /^(https?:\/\/(?:\[[^\]]+\]|[^:/?#]+)):\*$/i.exec(trimmedPattern)
  if (wildcard !== null) {
    const baseOrigin = normalizeGateHttpOrigin(wildcard[1] ?? '')
    if (baseOrigin === null) return false
    return normalizedOrigin === baseOrigin || normalizedOrigin.startsWith(`${baseOrigin}:`)
  }
  const normalizedPattern = normalizeGateHttpOrigin(trimmedPattern)
  return normalizedPattern !== null && normalizedPattern === normalizedOrigin
}

/** 命中写端点规则（返回规则；未命中返回 null）。 */
export function matchWriteGateRule(
  rules: readonly WriteGateRule[],
  normalized: NormalizedRequest,
): WriteGateRule | null {
  if (isReadMethod(normalized.method)) return null
  for (const rule of rules) {
    if (!rule.methods.map((method) => method.toUpperCase()).includes(normalized.method)) continue
    if (!rule.originPatterns.some((pattern) => matchGateOriginPattern(pattern, normalized.origin))) {
      continue
    }
    return rule
  }
  return null
}

/** 生成闸门票据（只对精确 requestId 有效）。 */
export function createGateTicket(input: {
  confirmationId?: string
  requestId: string
  rule: WriteGateRule
  normalized: NormalizedRequest
  now: number
  ttlMs: number
}): GateTicket {
  return {
    ticketId: `ticket_${createHash('sha256').update(`${input.requestId}:${input.now}`).digest('hex').slice(0, 24)}`,
    ...(input.confirmationId !== undefined ? { confirmationId: input.confirmationId } : {}),
    requestId: input.requestId,
    endpointId: input.rule.endpointId,
    capability: input.rule.capability,
    method: input.normalized.method,
    origin: input.normalized.origin,
    path: input.normalized.path,
    bodyHash: input.normalized.bodyHash,
    expiresAt: input.now + input.ttlMs,
  }
}

export type WriteWatchTarget = {
  sessionId?: string
  tabId?: string
  entityRef?: string
}

/** S12：当平台写动作要求 `watch` 而目标会话/标签未处于人工可见激活态或镜像观看态时，统一抛 `PRESENCE_REQUIRED(WATCH_REQUIRED)`。 */
export function assertWriteWatchSatisfied(isWatched: boolean, target: WriteWatchTarget): void {
  if (isWatched) return
  throw new GinkoError(
    'PRESENCE_REQUIRED',
    '该平台写操作要求人工在场观看（WATCH_REQUIRED），请切回目标会话/标签或开启后台镜像后重试',
    {
      reason: WATCH_REQUIRED_REASON,
      watchRequired: true,
      ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
      ...(target.tabId !== undefined ? { tabId: target.tabId } : {}),
      ...(target.entityRef !== undefined ? { entityRef: target.entityRef } : {}),
    },
  )
}

export type EntityWriteLockTarget = {
  entityRef?: string
  extraEntityRefs?: readonly string[]
  sessionId?: string
  additionalSessionIds?: readonly string[]
}

export type EntityWriteLockHandle = {
  readonly lockId: string
  readonly keys: readonly string[]
  release(): void
}

type HeldWriteLockEntry = {
  readonly lockId: string
  readonly token: symbol
  readonly holderId: string
  readonly capability: string
  readonly expiresAt: number
}

/**
 * 会话与绑定业务实体级互斥在途写锁（S12）：
 * - 同时锁定涉及的 `entity:<entityRef>` 与全部关联 `session:<sessionId>`，防止跨关联会话或并发工具对同一实体发起 `platform.write` 竞态；
 * - 发现同实体/同会话已有在途写请求时立即 fail-fast 抛 `SESSION_BUSY(reason='WRITE_LOCK_HELD')`；
 * - 释放函数带不可伪造 token 幂等校验，并带安全 TTL 自动兜底防僵尸死锁。
 */
export class EntityWriteLockRegistry {
  private readonly heldByKey = new Map<string, HeldWriteLockEntry>()
  private seq = 0

  static buildKeys(target: EntityWriteLockTarget): string[] {
    const keys = new Set<string>()
    if (typeof target.entityRef === 'string' && target.entityRef.trim() !== '') {
      keys.add(`entity:${target.entityRef.trim()}`)
    }
    for (const extra of target.extraEntityRefs ?? []) {
      if (typeof extra === 'string' && extra.trim() !== '') keys.add(`entity:${extra.trim()}`)
    }
    if (typeof target.sessionId === 'string' && target.sessionId.trim() !== '') {
      keys.add(`session:${target.sessionId.trim()}`)
    }
    for (const sid of target.additionalSessionIds ?? []) {
      if (typeof sid === 'string' && sid.trim() !== '') keys.add(`session:${sid.trim()}`)
    }
    return [...keys].sort()
  }

  sweepExpired(now: number = Date.now()): void {
    for (const [key, entry] of this.heldByKey.entries()) {
      if (entry.expiresAt <= now) this.heldByKey.delete(key)
    }
  }

  isLocked(target: EntityWriteLockTarget, now: number = Date.now()): boolean {
    this.sweepExpired(now)
    const keys = EntityWriteLockRegistry.buildKeys(target)
    return keys.some((key) => this.heldByKey.has(key))
  }

  activeLockCount(now: number = Date.now()): number {
    this.sweepExpired(now)
    return new Set([...this.heldByKey.values()].map((e) => e.token)).size
  }

  acquireOrThrow(
    target: EntityWriteLockTarget,
    meta: { capability?: string; holderId?: string; now?: number; ttlMs?: number } = {},
  ): EntityWriteLockHandle {
    const now = meta.now ?? Date.now()
    this.sweepExpired(now)
    const keys = EntityWriteLockRegistry.buildKeys(target)
    if (keys.length === 0) {
      return { lockId: 'wlock_noop', keys: [], release() {} }
    }
    for (const key of keys) {
      const conflict = this.heldByKey.get(key)
      if (conflict !== undefined) {
        throw new GinkoError('SESSION_BUSY', '同一会话或绑定业务实体存在在途平台写操作，已阻断并发写入以防竞态', {
          reason: WRITE_LOCK_HELD_REASON,
          heldKey: key,
          keys,
          holderCapability: conflict.capability,
          ...(target.entityRef !== undefined ? { entityRef: target.entityRef } : {}),
          ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
        })
      }
    }
    this.seq += 1
    const lockId = `wlock_${this.seq}`
    const token = Symbol(lockId)
    const entry: HeldWriteLockEntry = {
      lockId,
      token,
      holderId: meta.holderId ?? 'unknown',
      capability: meta.capability ?? 'platform.write',
      expiresAt: now + Math.max(1, meta.ttlMs ?? DEFAULT_ENTITY_WRITE_LOCK_TTL_MS),
    }
    for (const key of keys) this.heldByKey.set(key, entry)

    let released = false
    return {
      lockId,
      keys,
      release: () => {
        if (released) return
        released = true
        for (const key of keys) {
          if (this.heldByKey.get(key)?.token === token) {
            this.heldByKey.delete(key)
          }
        }
      },
    }
  }
}
