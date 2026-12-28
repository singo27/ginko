/**
 * 网络层写端点闸门（Write Gate）：基于 Electron `session.webRequest` 拦截受控标签 / Worker / Service Worker / WebSocket 的未授权写请求。
 *
 * 纪律（`docs/design/02-control/control-plane.md` §6、`docs/design/invariants.md` I18）：
 * - 规则由平台包 `endpoints.yaml`（`effect === 'write'`）加载；开发自测夹具可通过 `GINKO_WRITE_GATE_FIXTURE=1` 附加本地夹具规则；
 * - 未授权写请求立即快速拒绝（`cancel: true`）并生成确认卡，绝不挂起网络线程 60s；
 * - 人批准后发放短时一次性放行凭证（`WriteGatePass`），重试时原子消费凭证并在实际请求在途期间持有 `EntityWriteLockHandle`，
 *   于 `onCompleted` / `onErrorOccurred` 立即释放。
 */
import { createHash, randomBytes } from 'node:crypto'
import { GinkoError } from '@ginko/browser-core'

/** S12：平台写动作需要人工在场观看但当前未被观看的稳定原因码。 */
export const WATCH_REQUIRED_REASON = 'WATCH_REQUIRED' as const
export const WRITE_LOCK_HELD_REASON = 'WRITE_LOCK_HELD' as const
export const DEFAULT_ENTITY_WRITE_LOCK_TTL_MS = 60_000
export const DEFAULT_WRITE_GATE_PASS_TTL_MS = 60_000

export type WriteGateWsPolicy = 'allow' | 'confirm' | 'deny'

export type WriteGateRule = {
  /** 端点级授权单位 `endpoint:<pkg>.<endpointId>`。 */
  capability: string
  endpointId: string
  /** 来源平台包 ID（由 `endpoints.yaml` 派生时填入）。 */
  packageId?: string
  /** 精确 method 列表（大写）。 */
  methods: string[]
  /** origin 模式（支持 `http://127.0.0.1:*` 端口通配，其余按精确 origin 匹配）。 */
  originPatterns: string[]
  /**
   * 路径模板或通配模式（如 `/api/v1/goods/{id}/price`、`/api/write/*`、`/**`）。
   * 省略或为空数组时匹配对应 origin 下的任意路径。
   */
  pathPatterns?: readonly string[]
  /** WebSocket 升级请求策略（默认 `'allow'`；`'deny'` / `'confirm'` 时拦截对应 origin 的 `ws:`/`wss:` 握手）。 */
  wsPolicy?: WriteGateWsPolicy
  /** S12：该写端点是否要求人工在场观看（watch-mode）。 */
  requiresWatch?: boolean
}

export type EndpointDeclLike = {
  id: string
  method: string
  origin: string
  pathTemplate: string
  effect: string
  wsPolicy?: WriteGateWsPolicy
  gate?: {
    capability?: string
    requiresWatch?: boolean
    presence?: string
    wsPolicy?: WriteGateWsPolicy
  }
}

export type NormalizedRequest = {
  method: string
  origin: string
  path: string
  /** sha256(字节长度前缀 + 原始 body + 规范化 query)。 */
  bodyHash: string
  resourceType: string
  /** 路径存在畸形 `%XX` / 双重或多重编码 / 编码斜杠 / 反斜杠 / NUL 字符时置 true，命中受保护 origin 时强制 fail-closed。 */
  pathNormalizationUnsafe?: boolean
}

export type GateRequestDetails = {
  requestId: string
  method: string
  url: string
  resourceType: string
  postData?: string
}

export type WriteGatePass = {
  readonly passId: string
  readonly confirmationId: string
  readonly clientId: string
  readonly sessionId: string
  readonly tabId: string
  readonly capability: string
  readonly method: string
  readonly origin: string
  readonly path: string
  readonly bodyHash: string
  readonly expiresAt: number
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const MAX_PATH_REGEX_CACHE = 512
const PATH_REGEX_CACHE = new Map<string, RegExp>()

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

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

const MAX_PATH_DECODE_ROUNDS = 3

function collapseAndResolvePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '' || trimmed === '/') return '/'
  const prefixed = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const segments = prefixed.replace(/\/{2,}/g, '/').split('/')
  const resolved: string[] = []
  for (const rawSeg of segments) {
    if (rawSeg === '' || rawSeg === '.') continue
    // 剥离 Spring/Tomcat 矩阵参数（如 `/price;jsessionid=abc`），防止通过矩阵后缀绕过精确路径匹配
    const semi = rawSeg.indexOf(';')
    const seg = semi >= 0 ? rawSeg.slice(0, semi) : rawSeg
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      resolved.pop()
      continue
    }
    resolved.push(seg)
  }
  return resolved.length === 0 ? '/' : `/${resolved.join('/')}`
}

function normalizePathNoTrailingSlash(rawPath: string): string {
  return collapseAndResolvePath(rawPath)
}

/**
 * 写闸门请求路径严格规范化（防双斜杠 `//`、点段 `/./`/`/../`、矩阵参数 `;`、单/双重 `%XX` 编码绕过）：
 * - 循环解码 `%XX`（最多 3 轮）并折叠重复斜杠与点段；
 * - 发现畸形 `%XX`、`%00`/NUL、反斜杠 `\`/`%5c`、编码斜杠 `%2f` 或超深多层编码时标 `unsafe: true` 供规则匹配 fail-closed。
 */
export function normalizeWriteGateRequestPath(rawPathname: string): { path: string; unsafe: boolean } {
  let current = rawPathname
  let unsafe = false
  if (current.includes('\0') || current.includes('\\') || /%00|%2f|%5c/i.test(current)) {
    unsafe = true
  }
  for (let round = 0; round < MAX_PATH_DECODE_ROUNDS; round += 1) {
    if (!current.includes('%')) break
    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      unsafe = true
      break
    }
    if (decoded === current) break
    if (decoded.includes('\0') || decoded.includes('\\')) unsafe = true
    current = decoded
    if (round >= 1) {
      // 双重及以上编码属于规避特征，既继续规范化匹配又置 unsafe 以防混淆逃逸
      unsafe = true
    }
  }
  if (/%[0-9a-f]{2}/i.test(current)) {
    // 超过 MAX_PATH_DECODE_ROUNDS 仍有剩余百分号编码（深度嵌套编码）
    unsafe = true
  }
  const normalized = collapseAndResolvePath(current.replace(/\\/g, '/'))
  return { path: normalized, unsafe }
}

function compilePathPattern(pattern: string): RegExp {
  const normalized = normalizePathNoTrailingSlash(pattern)
  const cached = PATH_REGEX_CACHE.get(normalized)
  if (cached !== undefined) return cached

  let source = '^'
  for (let i = 0; i < normalized.length;) {
    const ch = normalized[i]!
    if (ch === '{') {
      const close = normalized.indexOf('}', i + 1)
      if (close > i + 1) {
        source += '[^/]+'
        i = close + 1
        continue
      }
    }
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        source += '.*'
        i += 2
        continue
      }
      source += '[^/]*'
      i += 1
      continue
    }
    if (/[.+?^$()|[\]\\]/.test(ch)) {
      source += `\\${ch}`
    } else {
      source += ch
    }
    i += 1
  }
  source += '$'
  const regex = new RegExp(source)
  if (PATH_REGEX_CACHE.size >= MAX_PATH_REGEX_CACHE) PATH_REGEX_CACHE.clear()
  PATH_REGEX_CACHE.set(normalized, regex)
  return regex
}

/** 路径模板 / 通配模式匹配（支持 `{param}`、`*`、`**`，首尾斜杠归一化）。 */
export function matchWriteGatePathPattern(pattern: string, path: string): boolean {
  const normPattern = normalizePathNoTrailingSlash(pattern)
  const normPath = normalizePathNoTrailingSlash(path)
  if (!normPattern.includes('{') && !normPattern.includes('*')) {
    return normPattern === normPath
  }
  return compilePathPattern(normPattern).test(normPath)
}

/** 判断请求是否为 WebSocket 升级握手（`ws://`、`wss://` 或 `resourceType === 'webSocket'`）。 */
export function isWebSocketUpgrade(details: { url: string; resourceType?: string }): boolean {
  if (details.resourceType?.toLowerCase() === 'websocket') return true
  return /^wss?:\/\//i.test(details.url)
}

/** 从平台包的 `endpoints.yaml` 派生写端点闸门规则（仅 `effect === 'write'`）。 */
export function writeGateRulesFromEndpoints(
  packageId: string,
  endpoints: ReadonlyMap<string, EndpointDeclLike> | Iterable<EndpointDeclLike>,
): WriteGateRule[] {
  const rules: WriteGateRule[] = []
  const list = endpoints instanceof Map ? endpoints.values() : endpoints
  for (const endpoint of list) {
    if (endpoint.effect !== 'write') continue
    const method = normalizeUpperMethod(endpoint.method)
    if (READ_METHODS.has(method)) continue
    const capability =
      typeof endpoint.gate?.capability === 'string' && endpoint.gate.capability.trim() !== ''
        ? endpoint.gate.capability.trim()
        : `endpoint:${packageId}.${endpoint.id}`
    const requiresWatch = endpoint.gate?.requiresWatch === true || endpoint.gate?.presence === 'watch'
    const rawWsPolicy = endpoint.gate?.wsPolicy ?? endpoint.wsPolicy
    const wsPolicy: WriteGateWsPolicy | undefined =
      rawWsPolicy === 'allow' || rawWsPolicy === 'confirm' || rawWsPolicy === 'deny' ? rawWsPolicy : undefined
    rules.push({
      capability,
      endpointId: endpoint.id,
      packageId,
      methods: [method],
      originPatterns: [endpoint.origin],
      pathPatterns: [endpoint.pathTemplate],
      ...(wsPolicy !== undefined ? { wsPolicy } : {}),
      ...(requiresWatch ? { requiresWatch: true } : {}),
    })
  }
  return rules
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
  const { path, unsafe } = normalizeWriteGateRequestPath(url.pathname)
  const origin = url.origin.toLowerCase()
  let query = ''
  if (url.search !== '' && url.search !== '?') {
    // control-plane.md §6：query 按 key 稳定排序，同 key 保持原始出现顺序；
    // 百分号编码 key/value 并对 postData 加字节长度前缀定界，防止 query 与 body 碰撞。
    query = [...url.searchParams.entries()]
      .sort(([aKey], [bKey]) => (aKey < bKey ? -1 : aKey > bKey ? 1 : 0))
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join('&')
  }
  const postData = details.postData ?? ''
  const postByteLen = postData.length === 0 ? 0 : Buffer.byteLength(postData, 'utf8')
  const bodyHash = sha256Hex(`${postByteLen}:${postData}\n${query}`)
  return {
    method: normalizeUpperMethod(details.method),
    origin,
    path,
    bodyHash,
    resourceType: details.resourceType,
    ...(unsafe ? { pathNormalizationUnsafe: true } : {}),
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

/** origin 模式匹配（仅夹具用到端口通配；其余按精确 origin，默认端口 :80/:443 归一化）。 */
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
  readonly pathsLen: number
  readonly methods: ReadonlySet<string>
  readonly exactOrigins: ReadonlySet<string>
  readonly wildcardBases: readonly string[]
  readonly pathPatterns: readonly string[]
}

const COMPILED_GATE_RULES = new WeakMap<WriteGateRule, CompiledGateRule>()

function getCompiledGateRule(rule: WriteGateRule): CompiledGateRule {
  const pathsLen = rule.pathPatterns?.length ?? 0
  let compiled = COMPILED_GATE_RULES.get(rule)
  if (
    compiled !== undefined &&
    compiled.methodsLen === rule.methods.length &&
    compiled.originsLen === rule.originPatterns.length &&
    compiled.pathsLen === pathsLen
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
    pathsLen,
    methods,
    exactOrigins,
    wildcardBases,
    pathPatterns: rule.pathPatterns !== undefined ? [...rule.pathPatterns] : [],
  }
  COMPILED_GATE_RULES.set(rule, compiled)
  return compiled
}

function originMatchesCompiled(compiled: CompiledGateRule, normalizedOrigin: string): boolean {
  if (compiled.exactOrigins.has(normalizedOrigin)) return true
  for (let w = 0; w < compiled.wildcardBases.length; w += 1) {
    const base = compiled.wildcardBases[w]!
    if (normalizedOrigin === base || normalizedOrigin.startsWith(`${base}:`)) {
      return true
    }
  }
  return false
}

function pathMatchesCompiled(compiled: CompiledGateRule, path: string): boolean {
  if (compiled.pathPatterns.length === 0) return true
  for (let p = 0; p < compiled.pathPatterns.length; p += 1) {
    if (matchWriteGatePathPattern(compiled.pathPatterns[p]!, path)) return true
  }
  return false
}

/** 命中写端点规则（同时校验 method、origin 与可选 pathPatterns；未命中返回 null）。 */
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
    if (!originMatchesCompiled(compiled, normalizedOrigin)) continue
    if (normalized.pathNormalizationUnsafe === true) return rule
    if (!pathMatchesCompiled(compiled, normalized.path)) continue
    return rule
  }
  return null
}

/** 命中 WebSocket 升级拦截规则（`wsPolicy` 为 `'deny'` 或 `'confirm'`）。 */
export function matchWriteGateWebSocketRule(rules: readonly WriteGateRule[], rawUrl: string): WriteGateRule | null {
  let httpEquiv: string
  if (/^wss:\/\//i.test(rawUrl)) {
    httpEquiv = `https://${rawUrl.slice(6)}`
  } else if (/^ws:\/\//i.test(rawUrl)) {
    httpEquiv = `http://${rawUrl.slice(5)}`
  } else {
    httpEquiv = rawUrl
  }
  let parsed: URL
  try {
    parsed = new URL(httpEquiv)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const normalizedOrigin = parsed.origin.toLowerCase()
  const { path, unsafe } = normalizeWriteGateRequestPath(parsed.pathname)

  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]!
    if (rule.wsPolicy !== 'deny' && rule.wsPolicy !== 'confirm') continue
    const compiled = getCompiledGateRule(rule)
    if (!originMatchesCompiled(compiled, normalizedOrigin)) continue
    if (unsafe) return rule
    if (!pathMatchesCompiled(compiled, path)) continue
    return rule
  }
  return null
}

export type WriteGatePassQuery = {
  clientId: string
  sessionId: string
  tabId: string
  capability: string
  method: string
  origin: string
  path: string
  bodyHash: string
  now?: number
}

/**
 * 一次性写端点放行凭证表（配合快速取消型 `session.webRequest` WriteGate）：
 * - 用户批准确认卡后发放短时一次性 pass；
 * - 放行强制精确绑定 `(clientId, sessionId, tabId, capability, method, origin, path, bodyHash)`，
 *   禁止可选关闭 `bodyHash` 或跨标签/跨客户端借票绕过；
 * - 支持 `peek` + `consumeById` 两段式消费，确保先抢占 `EntityWriteLock` 成功后再核销凭证，锁冲突不误毁票据。
 */
export class WriteGatePassRegistry {
  private readonly passes = new Map<string, WriteGatePass>()

  issue(input: Omit<WriteGatePass, 'passId'>): WriteGatePass {
    if (input.clientId.trim() === '' || input.tabId.trim() === '') {
      throw new GinkoError('INVALID_INPUT', 'WriteGatePass 必须绑定非空 clientId 与 tabId')
    }
    const pass: WriteGatePass = {
      passId: `wgpass_${randomBytes(12).toString('hex')}`,
      confirmationId: input.confirmationId,
      clientId: input.clientId,
      sessionId: input.sessionId,
      tabId: input.tabId,
      capability: input.capability,
      method: normalizeUpperMethod(input.method),
      origin: input.origin.toLowerCase(),
      path: normalizePathNoTrailingSlash(input.path),
      bodyHash: input.bodyHash,
      expiresAt: input.expiresAt,
    }
    this.passes.set(pass.passId, pass)
    return pass
  }

  peek(query: WriteGatePassQuery): WriteGatePass | null {
    const now = query.now ?? Date.now()
    this.sweep(now)
    const method = normalizeUpperMethod(query.method)
    const origin = query.origin.toLowerCase()
    const path = normalizePathNoTrailingSlash(query.path)

    for (const pass of this.passes.values()) {
      if (pass.clientId !== query.clientId) continue
      if (pass.sessionId !== query.sessionId) continue
      if (pass.tabId !== query.tabId) continue
      if (pass.capability !== query.capability) continue
      if (pass.method !== method) continue
      if (pass.origin !== origin) continue
      if (pass.path !== path) continue
      if (pass.bodyHash !== query.bodyHash) continue
      return pass
    }
    return null
  }

  consumeById(passId: string, now: number = Date.now()): WriteGatePass | null {
    this.sweep(now)
    const pass = this.passes.get(passId)
    if (pass === undefined) return null
    this.passes.delete(passId)
    return pass
  }

  consume(query: WriteGatePassQuery): WriteGatePass | null {
    const found = this.peek(query)
    if (found === null) return null
    this.passes.delete(found.passId)
    return found
  }

  revokeForTab(tabId: string): number {
    let removed = 0
    for (const [passId, pass] of this.passes.entries()) {
      if (pass.tabId === tabId) {
        this.passes.delete(passId)
        removed += 1
      }
    }
    return removed
  }

  revokeForSession(sessionId: string): number {
    let removed = 0
    for (const [passId, pass] of this.passes.entries()) {
      if (pass.sessionId === sessionId) {
        this.passes.delete(passId)
        removed += 1
      }
    }
    return removed
  }

  revokeByConfirmationId(confirmationId: string): number {
    let removed = 0
    for (const [passId, pass] of this.passes.entries()) {
      if (pass.confirmationId === confirmationId) {
        this.passes.delete(passId)
        removed += 1
      }
    }
    return removed
  }

  sweep(now: number = Date.now()): void {
    for (const [passId, pass] of this.passes.entries()) {
      if (pass.expiresAt <= now) {
        this.passes.delete(passId)
      }
    }
  }

  clear(): void {
    this.passes.clear()
  }

  size(now: number = Date.now()): number {
    this.sweep(now)
    return this.passes.size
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

function fastTrimNonEmpty(value: string | undefined): string {
  if (typeof value !== 'string' || value.length === 0) return ''
  if (value.charCodeAt(0) > 32 && value.charCodeAt(value.length - 1) > 32) return value
  return value.trim()
}

/**
 * 会话与绑定业务实体级互斥在途写锁（S12）：
 * - 同时锁定涉及的 `entity:<entityRef>` 与全部关联 `session:<sessionId>`，防止跨关联会话或并发工具对同一实体发起 `platform.write` 竞态；
 * - 发现同实体/同会话已有在途写请求时立即 fail-fast 抛 `SESSION_BUSY(reason='WRITE_LOCK_HELD')`；
 * - 释放函数带不可伪造 token 幂等校验，并带安全 TTL 自动兜底防僵尸死锁。
 */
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
