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
import { GinkoError } from '@ginko/browser-core'
import { fastSha256Hex } from './fast-sha256'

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
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true
  if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') return false
  return READ_METHODS.has(method.toUpperCase())
}

function normalizeUpperMethod(method: string): string {
  switch (method) {
    case 'POST':
    case 'PUT':
    case 'PATCH':
    case 'DELETE':
    case 'GET':
    case 'HEAD':
    case 'OPTIONS':
      return method
    default:
      return method.toUpperCase()
  }
}

/**
 * 快速检查纯安全 ASCII 主机名（小写、无端口、无 `xn--`、末段纯字母因此非 IPv4），
 * 返回主机结束位置；不满足则回退标准 `new URL`。
 */
function scanSafeAsciiOriginEnd(raw: string): number {
  const len = raw.length
  let hostStart = 0
  if (len > 8 && raw.startsWith('https://')) {
    hostStart = 8
  } else if (len > 7 && raw.startsWith('http://')) {
    hostStart = 7
  } else {
    return -1
  }
  let hostEnd = hostStart
  while (hostEnd < len) {
    const c = raw.charCodeAt(hostEnd)
    if (c === 47 || c === 63 || c === 35) break
    hostEnd += 1
  }
  const hostLen = hostEnd - hostStart
  if (hostLen < 1 || hostLen > 253) return -1
  if (raw.charCodeAt(hostStart) === 46 || raw.charCodeAt(hostEnd - 1) === 46) return -1
  let labelStart = hostStart
  let lastAlphaOnly = true
  for (let i = hostStart; i < hostEnd; i += 1) {
    const c = raw.charCodeAt(i)
    if (c === 46) {
      if (i === labelStart) return -1
      if (
        i - labelStart >= 4 &&
        raw.charCodeAt(labelStart) === 120 &&
        raw.charCodeAt(labelStart + 1) === 110 &&
        raw.charCodeAt(labelStart + 2) === 45 &&
        raw.charCodeAt(labelStart + 3) === 45
      ) {
        return -1
      }
      labelStart = i + 1
      lastAlphaOnly = true
      continue
    }
    const isLower = c >= 97 && c <= 122
    const isDigit = c >= 48 && c <= 57
    if (!isLower && !isDigit && c !== 45) return -1
    if (!isLower) lastAlphaOnly = false
  }
  if (!lastAlphaOnly) return -1
  if (
    hostEnd - labelStart >= 4 &&
    raw.charCodeAt(labelStart) === 120 &&
    raw.charCodeAt(labelStart + 1) === 110 &&
    raw.charCodeAt(labelStart + 2) === 45 &&
    raw.charCodeAt(labelStart + 3) === 45
  ) {
    return -1
  }
  return hostEnd
}

function isUnreservedWordChar(c: number): boolean {
  return (
    (c >= 97 && c <= 122) || // a-z
    (c >= 65 && c <= 90) || // A-Z
    (c >= 48 && c <= 57) || // 0-9
    c === 45 || // -
    c === 95 || // _
    c === 46 || // .
    c === 126 // ~
  )
}

/**
 * 严格 RFC 3986 `pchar` + `/` 白名单（不含 `%`、不含 `{` `}` `^` `|` `\` 引号等 WHATWG 会重写或解码的字符）：
 * 仅命中白名单且不含 `/.` 时，WHATWG `new URL(...).pathname` 恒等于原始切片。
 */
function isSafeWhatwgPathChar(c: number): boolean {
  if (isUnreservedWordChar(c)) return true
  return (
    c === 47 || // /
    c === 33 || // !
    c === 36 || // $
    c === 38 || // &
    c === 40 || // (
    c === 41 || // )
    c === 42 || // *
    c === 43 || // +
    c === 44 || // ,
    c === 58 || // :
    c === 59 || // ;
    c === 61 || // =
    c === 64 // @
  )
}

/**
 * 快速规范化纯安全 ASCII 查询串（无 `%`、`+`、值内额外 `=` 或需百分号转义的特殊字符）；
 * 遇到需转义字符返回 `null` 回退标准 `URLSearchParams`。
 */
function tryFastCanonicalQuery(rawQuery: string): string | null {
  const len = rawQuery.length
  if (len === 0) return ''
  for (let i = 0; i < len; i += 1) {
    const c = rawQuery.charCodeAt(i)
    if (c === 38 || c === 61) continue // '&', '='
    if (!isUnreservedWordChar(c)) return null
  }
  // 统计非空段；若仅 1 段可直接输出 key=val（若含第二个 '=' 则 value 需转义为 %3D，回退慢路径）
  const firstAmp = rawQuery.indexOf('&')
  if (firstAmp < 0) {
    const eq = rawQuery.indexOf('=')
    if (eq >= 0 && rawQuery.indexOf('=', eq + 1) >= 0) return null
    return eq >= 0 ? rawQuery : `${rawQuery}=`
  }

  const pairs: Array<{ key: string; formatted: string }> = []
  let segStart = 0
  while (segStart <= len) {
    const amp = rawQuery.indexOf('&', segStart)
    const segEnd = amp < 0 ? len : amp
    if (segEnd > segStart) {
      const seg = rawQuery.slice(segStart, segEnd)
      const eq = seg.indexOf('=')
      if (eq < 0) {
        pairs.push({ key: seg, formatted: `${seg}=` })
      } else {
        if (seg.indexOf('=', eq + 1) >= 0) return null
        pairs.push({ key: seg.slice(0, eq), formatted: seg })
      }
    }
    if (amp < 0) break
    segStart = amp + 1
  }
  if (pairs.length === 0) return ''
  if (pairs.length === 1) return pairs[0]!.formatted
  pairs.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  let out = pairs[0]!.formatted
  for (let i = 1; i < pairs.length; i += 1) {
    out += `&${pairs[i]!.formatted}`
  }
  return out
}

function fastUtf8ByteLength(str: string): number {
  const len = str.length
  for (let i = 0; i < len; i += 1) {
    if (str.charCodeAt(i) >= 0x80) return Buffer.byteLength(str, 'utf8')
  }
  return len
}

/** 规范化请求（origin 小写去默认端口、path 去尾斜杠、query 规范化后参与 bodyHash）。 */
export function normalizeRequest(details: GateRequestDetails): NormalizedRequest | null {
  const rawUrl = details.url
  const hostEnd = scanSafeAsciiOriginEnd(rawUrl)
  let origin: string | null = null
  let path = '/'
  let query: string | null = null

  if (hostEnd > 0) {
    const urlLen = rawUrl.length
    const hashIdx = rawUrl.indexOf('#', hostEnd)
    const effectiveEnd = hashIdx < 0 ? urlLen : hashIdx
    const qIdx = rawUrl.indexOf('?', hostEnd)
    const pathEnd = qIdx >= 0 && qIdx < effectiveEnd ? qIdx : effectiveEnd

    let safePath = true
    if (pathEnd > hostEnd) {
      if (rawUrl.charCodeAt(hostEnd) !== 47) {
        safePath = false
      } else {
        for (let i = hostEnd; i < pathEnd; i += 1) {
          const c = rawUrl.charCodeAt(i)
          if (!isSafeWhatwgPathChar(c) || (c === 47 && i + 1 < pathEnd && rawUrl.charCodeAt(i + 1) === 46)) {
            safePath = false
            break
          }
        }
      }
    }

    if (safePath) {
      const rawQuery = qIdx >= 0 && qIdx < effectiveEnd ? rawUrl.slice(qIdx + 1, effectiveEnd) : ''
      const fastQ = tryFastCanonicalQuery(rawQuery)
      if (fastQ !== null) {
        origin = hostEnd === urlLen ? rawUrl : rawUrl.slice(0, hostEnd)
        let trimEnd = pathEnd
        while (trimEnd > hostEnd && rawUrl.charCodeAt(trimEnd - 1) === 47) {
          trimEnd -= 1
        }
        path = trimEnd <= hostEnd ? '/' : rawUrl.slice(hostEnd, trimEnd)
        query = fastQ
      }
    }
  }

  if (origin === null || query === null) {
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      return null
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    const stripped = url.pathname.replace(/\/+$/, '')
    path = stripped === '' ? '/' : stripped
    origin = url.origin
    if (url.search === '' || url.search === '?') {
      query = ''
    } else {
      // control-plane.md §6：query 按 key 稳定排序，同 key 保持原始出现顺序；
      // 百分号编码 key/value 并对 postData 加字节长度前缀定界，防止 query 与 body 碰撞。
      query = [...url.searchParams.entries()]
        .sort(([aKey], [bKey]) => (aKey < bKey ? -1 : aKey > bKey ? 1 : 0))
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join('&')
    }
  }

  const postData = details.postData ?? ''
  const postByteLen = postData.length === 0 ? 0 : fastUtf8ByteLength(postData)
  const bodyHash = fastSha256Hex(`${postByteLen}:${postData}\n${query}`)
  return {
    method: normalizeUpperMethod(details.method),
    origin,
    path,
    bodyHash,
    resourceType: details.resourceType,
  }
}

function normalizeGateHttpOrigin(raw: string): string | null {
  const len = raw.length
  if (len === 0) return null
  const trimmed = raw.charCodeAt(0) <= 32 || raw.charCodeAt(len - 1) <= 32 ? raw.trim() : raw
  if (trimmed === '') return null
  const hostEnd = scanSafeAsciiOriginEnd(trimmed)
  if (hostEnd > 0) {
    if (hostEnd === trimmed.length) return trimmed
    if (hostEnd + 1 === trimmed.length && trimmed.charCodeAt(hostEnd) === 47) {
      return trimmed.slice(0, hostEnd)
    }
  }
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

type CompiledGateRule = {
  readonly methodsLen: number
  readonly originsLen: number
  readonly methods: ReadonlySet<string>
  readonly exactOrigins: ReadonlySet<string>
  readonly wildcardBases: readonly string[]
}

const COMPILED_GATE_RULES = new WeakMap<WriteGateRule, CompiledGateRule>()

function getCompiledGateRule(rule: WriteGateRule): CompiledGateRule {
  let compiled = COMPILED_GATE_RULES.get(rule)
  if (
    compiled !== undefined &&
    compiled.methodsLen === rule.methods.length &&
    compiled.originsLen === rule.originPatterns.length
  ) {
    return compiled
  }
  const methods = new Set<string>()
  for (let i = 0; i < rule.methods.length; i += 1) {
    methods.add(normalizeUpperMethod(rule.methods[i]!))
  }
  const exactOrigins = new Set<string>()
  const wildcardBases: string[] = []
  for (let i = 0; i < rule.originPatterns.length; i += 1) {
    const trimmed = rule.originPatterns[i]!.trim()
    const wildcard = /^(https?:\/\/(?:\[[^\]]+\]|[^:/?#]+)):\*$/i.exec(trimmed)
    if (wildcard !== null) {
      const baseOrigin = normalizeGateHttpOrigin(wildcard[1] ?? '')
      if (baseOrigin !== null) wildcardBases.push(baseOrigin)
    } else {
      const norm = normalizeGateHttpOrigin(trimmed)
      if (norm !== null) exactOrigins.add(norm)
    }
  }
  compiled = {
    methodsLen: rule.methods.length,
    originsLen: rule.originPatterns.length,
    methods,
    exactOrigins,
    wildcardBases,
  }
  COMPILED_GATE_RULES.set(rule, compiled)
  return compiled
}

/** 命中写端点规则（返回规则；未命中返回 null）。 */
export function matchWriteGateRule(
  rules: readonly WriteGateRule[],
  normalized: NormalizedRequest,
): WriteGateRule | null {
  const method = normalizeUpperMethod(normalized.method)
  if (READ_METHODS.has(method)) return null
  const normalizedOrigin = normalizeGateHttpOrigin(normalized.origin)
  if (normalizedOrigin === null) return null

  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]!
    const compiled = getCompiledGateRule(rule)
    if (!compiled.methods.has(method)) continue
    if (compiled.exactOrigins.has(normalizedOrigin)) return rule
    if (compiled.wildcardBases.length > 0) {
      for (let w = 0; w < compiled.wildcardBases.length; w += 1) {
        const base = compiled.wildcardBases[w]!
        if (normalizedOrigin === base || normalizedOrigin.startsWith(`${base}:`)) {
          return rule
        }
      }
    }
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
    ticketId: `ticket_${fastSha256Hex(`${input.requestId}:${input.now}`).slice(0, 24)}`,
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
function fastTrimNonEmpty(value: string | undefined): string {
  if (typeof value !== 'string' || value.length === 0) return ''
  if (value.charCodeAt(0) > 32 && value.charCodeAt(value.length - 1) > 32) return value
  return value.trim()
}

export class EntityWriteLockRegistry {
  private readonly heldByKey = new Map<string, HeldWriteLockEntry>()
  private earliestExpiry = Number.POSITIVE_INFINITY
  private seq = 0

  static buildKeys(target: EntityWriteLockTarget): string[] {
    if (
      (target.extraEntityRefs === undefined || target.extraEntityRefs.length === 0) &&
      (target.additionalSessionIds === undefined || target.additionalSessionIds.length === 0)
    ) {
      const entity = fastTrimNonEmpty(target.entityRef)
      const session = fastTrimNonEmpty(target.sessionId)
      if (entity !== '' && session !== '') {
        // 'entity:...' 字典序恒小于 'session:...'（'e' < 's'），天然已排序且不重复
        return [`entity:${entity}`, `session:${session}`]
      }
      if (entity !== '') return [`entity:${entity}`]
      if (session !== '') return [`session:${session}`]
      return []
    }
    const keys = new Set<string>()
    const entity = fastTrimNonEmpty(target.entityRef)
    if (entity !== '') keys.add(`entity:${entity}`)
    for (const extra of target.extraEntityRefs ?? []) {
      const trimmed = fastTrimNonEmpty(extra)
      if (trimmed !== '') keys.add(`entity:${trimmed}`)
    }
    const session = fastTrimNonEmpty(target.sessionId)
    if (session !== '') keys.add(`session:${session}`)
    for (const sid of target.additionalSessionIds ?? []) {
      const trimmed = fastTrimNonEmpty(sid)
      if (trimmed !== '') keys.add(`session:${trimmed}`)
    }
    return [...keys].sort()
  }

  sweepExpired(now: number = Date.now()): void {
    if (this.heldByKey.size === 0 || now < this.earliestExpiry) return
    let nextEarliest = Number.POSITIVE_INFINITY
    for (const [key, entry] of this.heldByKey.entries()) {
      if (entry.expiresAt <= now) {
        this.heldByKey.delete(key)
      } else if (entry.expiresAt < nextEarliest) {
        nextEarliest = entry.expiresAt
      }
    }
    this.earliestExpiry = nextEarliest
  }

  isLocked(target: EntityWriteLockTarget, now: number = Date.now()): boolean {
    if (this.heldByKey.size === 0) return false
    this.sweepExpired(now)
    if (this.heldByKey.size === 0) return false
    const keys = EntityWriteLockRegistry.buildKeys(target)
    for (let i = 0; i < keys.length; i += 1) {
      if (this.heldByKey.has(keys[i]!)) return true
    }
    return false
  }

  activeLockCount(now: number = Date.now()): number {
    this.sweepExpired(now)
    if (this.heldByKey.size === 0) return 0
    return new Set([...this.heldByKey.values()].map((e) => e.token)).size
  }

  acquireOrThrow(
    target: EntityWriteLockTarget,
    meta: { capability?: string; holderId?: string; now?: number; ttlMs?: number } = {},
  ): EntityWriteLockHandle {
    const now = meta.now ?? Date.now()
    if (this.heldByKey.size > 0 && now >= this.earliestExpiry) {
      this.sweepExpired(now)
    }
    const keys = EntityWriteLockRegistry.buildKeys(target)
    const keyLen = keys.length
    if (keyLen === 0) {
      return { lockId: 'wlock_noop', keys: [], release() {} }
    }
    if (this.heldByKey.size > 0) {
      for (let i = 0; i < keyLen; i += 1) {
        const key = keys[i]!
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
    }
    this.seq += 1
    const lockId = `wlock_${this.seq}`
    const token = Symbol()
    const expiresAt = now + Math.max(1, meta.ttlMs ?? DEFAULT_ENTITY_WRITE_LOCK_TTL_MS)
    const entry: HeldWriteLockEntry = {
      lockId,
      token,
      holderId: meta.holderId ?? 'unknown',
      capability: meta.capability ?? 'platform.write',
      expiresAt,
    }
    if (expiresAt < this.earliestExpiry) this.earliestExpiry = expiresAt
    for (let i = 0; i < keyLen; i += 1) {
      this.heldByKey.set(keys[i]!, entry)
    }

    let released = false
    return {
      lockId,
      keys,
      release: () => {
        if (released) return
        released = true
        for (let i = 0; i < keyLen; i += 1) {
          const k = keys[i]!
          if (this.heldByKey.get(k)?.token === token) {
            this.heldByKey.delete(k)
          }
        }
        if (this.heldByKey.size === 0) {
          this.earliestExpiry = Number.POSITIVE_INFINITY
        }
      },
    }
  }
}
