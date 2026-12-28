/**
 * 授权策略引擎（Grant 匹配 + 档位决策 + 域无关 `GrantConstraints` 求值 + PSL 公共托管域规则）。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §2（七档）、§3（Grant 契约）、§5（确认卡）。
 * 纪律：
 * - 声明需要 `origin` 的页面/站点能力在 `target.origin` 缺失时严格 fail-closed（不得跳过站点匹配）；
 * - 真正求值域无关约束：`rate`（滑动窗口频控）、`timeWindows`（IANA 时区时段窗口）、`confirmEach`（强制每次出卡）；
 * - 绝不包含业务货币 `cumulative` 逻辑；
 * - 决策三值：`allow` / `deny` / `confirmation`。
 */
import { GinkoError } from '@ginko/browser-core'
import { M1_CAPABILITY_SPECS } from './capability-catalog'

export type PolicyTier = 'read' | 'act' | 'act.lent' | 'platform.write' | 'data.write' | 'system' | 'human-only'

/**
 * 仅人工管理预设（`source === 'manual'`）可持有的动态插件只读能力通配符：
 * 放行 `tier === 'read'` 且非内置静态能力的动态 `<pkg>_*` 工具；
 * 绝不放行任何内置能力或 `data.write`/`act`/`platform.write`/`system`/`human-only`。
 */
export const PLUGIN_READ_CAPABILITY = 'plugin:*:read'

const STATIC_CAPABILITY_IDS: ReadonlySet<string> = new Set(M1_CAPABILITY_SPECS.map((spec) => spec.id))
const STATIC_CAPABILITY_TIERS: ReadonlyMap<string, PolicyTier> = new Map(
  M1_CAPABILITY_SPECS.map((spec) => [spec.id, spec.tier as PolicyTier]),
)

export function isStaticCapabilityId(capabilityId: string): boolean {
  return STATIC_CAPABILITY_IDS.has(capabilityId)
}

const WRITE_TIERS_SET: ReadonlySet<PolicyTier> = new Set(['platform.write', 'data.write'])

export function isWriteTierCapability(
  capabilityId: string,
  lookupTier?: (capabilityId: string) => PolicyTier | undefined,
): boolean {
  const tier = lookupTier?.(capabilityId) ?? STATIC_CAPABILITY_TIERS.get(capabilityId)
  if (tier !== undefined && WRITE_TIERS_SET.has(tier)) return true
  if (
    capabilityId.startsWith('endpoint:') ||
    capabilityId === 'platform.write' ||
    capabilityId.startsWith('platform.write.') ||
    capabilityId === 'platform_write' ||
    capabilityId.startsWith('platform_write_') ||
    capabilityId === 'data.write' ||
    capabilityId.startsWith('data.write.') ||
    capabilityId === 'data_write' ||
    capabilityId.startsWith('data_write_')
  ) {
    return true
  }
  return false
}

export type GrantScope = {
  /** 显式 sessionId 数组，严禁 '*' 通配符。 */
  sessions: string[]
  /** 仅 human-only 管理接口可设：跨全部身份授权（严禁经 grant_request/模板产生）。 */
  allSessions?: boolean
  /** 配合 `allSessions: true` 排除的隐私身份列表。 */
  excludeSessions?: string[]
  /** `[]` = 不授予任何 origin；`'all'` = 显式不限站点（仅人可建）；其余为 origin 模式。 */
  origins: string[] | 'all'
  /** 业务实体引用列表。 */
  entities: string[]
  /** 仅 human-only 管理接口（source=manual）可设：动态覆盖已授权身份绑定的全部业务实体，与显式 entities 互斥。 */
  allSessionEntities?: boolean
  /** 是否覆盖无身份归属的全局共享只读域（如 `scope: 'global'` 书签读取）；缺省 false。 */
  global?: boolean
}

export type GrantTimeWindow = {
  startHHMM: string
  endHHMM: string
  tz: string
}

/** 域无关通用授权约束（绝不含行业货币逻辑）。 */
export type GrantConstraints = {
  rate?: { maxCalls: number; windowSeconds: number }
  timeWindows?: GrantTimeWindow[]
  confirmEach?: boolean
}

export type Grant = {
  id: string
  clientId: string
  scope: GrantScope
  capabilities: string[]
  constraints: GrantConstraints
  presence: 'none' | 'watch'
  expiresAt: number | null
  source: 'wizard' | 'template' | 'card' | 'manual' | 'plan' | 'peer'
  plan?: { planId: string; scriptIds: string[]; maxLookbackDays: number }
  createdAt: number
  revokedAt?: number
}

export type ClientKind = 'human' | 'harness' | 'scheduler'
export type ClientRole = 'external' | 'companion'

export type PolicyTarget = {
  sessionId?: string
  secondarySessionId?: string
  additionalSessionIds?: readonly string[]
  globalTarget?: boolean
  origin?: string
  entityRef?: string
}

export type PolicyRequest = {
  clientId: string
  clientKind: ClientKind
  clientRole?: ClientRole
  capability: string
  tier: PolicyTier
  requiresTarget: boolean
  /** 页面/站点类能力为 true：当 Grant 限定了非 `'all'` 的站点范围时，缺失 `target.origin` 必须 fail-closed。 */
  requiresOrigin?: boolean
  isDynamicCapability?: boolean
  target?: PolicyTarget
  now: number
}

export type PolicyDecision = {
  decision: 'allow' | 'deny' | 'confirmation'
  reason:
    | 'human_client'
    | 'human_only'
    | 'safe_degrade'
    | 'grant_match'
    | 'no_target'
    | 'no_grant_read'
    | 'out_of_scope'
    | 'expired'
    | 'revoked'
    | 'confirm_each'
    | 'constraint_time_window'
    | 'constraint_rate_limited'
  grantId?: string
}

export const SAFE_DEGRADE_CAPABILITIES: readonly string[] = ['grant_revoke', 'tab_release', 'plan_pause']
const SAFE_DEGRADE_SET: ReadonlySet<string> = new Set(SAFE_DEGRADE_CAPABILITIES)

/**
 * PSL（Public Suffix List）多租户公共托管域与二级公共后缀集合：
 * 既支持精确命中，也支持在 `isPublicHostingDomain` 中按标签后缀逐级匹配（如 `s3.amazonaws.com`、`co.uk`）。
 */
const PSL_PUBLIC_AND_MULTI_TENANT_SUFFIXES: ReadonlySet<string> = new Set([
  // 多租户 PaaS / 静态托管 / Serverless / 对象存储 / 隧道 / 博客与建站平台（PSL Private Section）
  'github.io',
  'githubusercontent.com',
  'gitlab.io',
  'bitbucket.io',
  'vercel.app',
  'now.sh',
  'netlify.app',
  'netlify.com',
  'pages.dev',
  'workers.dev',
  'r2.dev',
  'trycloudflare.com',
  'appspot.com',
  'web.app',
  'firebaseapp.com',
  'run.app',
  'cloudfunctions.net',
  'googleusercontent.com',
  'herokuapp.com',
  'herokudns.com',
  'onrender.com',
  'fly.dev',
  'railway.app',
  'koyeb.app',
  'deno.dev',
  'glitch.me',
  'replit.dev',
  'repl.co',
  'surge.sh',
  'ngrok.io',
  'ngrok-free.app',
  'amazonaws.com',
  's3.amazonaws.com',
  'amplifyapp.com',
  'awsapprunner.com',
  'azurewebsites.net',
  'azurestaticapps.net',
  'cloudapp.azure.com',
  'cloudfront.net',
  'myshopify.com',
  'wordpress.com',
  'blogspot.com',
  'substack.com',
  'notion.site',
  'wixsite.com',
  'webflow.io',
  'framer.website',
  'eu.org',
  // 常见多级公共后缀（PSL ICANN Section）
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'mil.cn',
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'me.uk',
  'ltd.uk',
  'plc.uk',
  'com.hk',
  'edu.hk',
  'gov.hk',
  'org.hk',
  'net.hk',
  'com.tw',
  'org.tw',
  'edu.tw',
  'gov.tw',
  'net.tw',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'ed.jp',
  'gr.jp',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'com.sg',
  'org.sg',
  'edu.sg',
  'gov.sg',
  'co.kr',
  'or.kr',
  'ne.kr',
  'go.kr',
  'ac.kr',
  'com.br',
  'org.br',
  'net.br',
  'gov.br',
  'co.in',
  'net.in',
  'org.in',
  'gov.in',
  'ac.in',
  'co.nz',
  'org.nz',
  'govt.nz',
  'co.za',
  'org.za',
  'com.mx',
  'org.mx',
  'com.tr',
  'com.my',
  'com.vn',
  'com.ph',
  'co.id',
  'co.th',
  'com.ar',
  'com.co',
  'com.pe',
  'com.sa',
  'com.eg',
  'com.ua',
  'com.pl',
])

function stripHostPort(host: string): string {
  const colonIndex = host.lastIndexOf(':')
  if (colonIndex < 0 || host.startsWith('[')) return host
  return host.slice(0, colonIndex)
}

/** 是否为 PSL 公共后缀 / 多租户公共托管域（禁止整段子域通配 `*.<host>`）。 */
export function isPublicHostingDomain(host: string): boolean {
  const bare = stripHostPort(host.trim().toLowerCase()).replace(/^\*\./, '').replace(/\.+$/, '')
  if (bare === '' || bare === 'localhost' || !bare.includes('.')) return true
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(bare) || bare.includes(':')) return true
  if (PSL_PUBLIC_AND_MULTI_TENANT_SUFFIXES.has(bare)) return true
  // 检查多级 PSL 后缀（如 `us-east-1.s3.amazonaws.com` 或 `bucket.compute.amazonaws.com`）
  const labels = bare.split('.')
  if (labels.length >= 3) {
    const tail2 = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`
    if (tail2 === 'amazonaws.com' || tail2 === 'googleusercontent.com' || tail2 === 'azurewebsites.net') {
      return true
    }
  }
  return false
}

const HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/

function parseHhmmMinutes(hhmm: string): number | null {
  const m = HHMM_PATTERN.exec(hhmm.trim())
  if (m === null) return null
  return Number(m[1]) * 60 + Number(m[2])
}

function isValidIanaTimeZone(tz: string): boolean {
  if (tz.trim() === '') return false
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz }).format(0)
    return true
  } catch {
    return false
  }
}

const TZ_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>()

function localMinutesInTimeZone(nowMs: number, tz: string): number | null {
  let formatter = TZ_FORMATTER_CACHE.get(tz)
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
      if (TZ_FORMATTER_CACHE.size >= 128) TZ_FORMATTER_CACHE.clear()
      TZ_FORMATTER_CACHE.set(tz, formatter)
    } catch {
      return null
    }
  }
  const parts = formatter.formatToParts(new Date(nowMs))
  let hour = -1
  let minute = -1
  for (const part of parts) {
    if (part.type === 'hour') hour = Number(part.value)
    else if (part.type === 'minute') minute = Number(part.value)
  }
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null
  if (hour === 24) hour = 0
  return hour * 60 + minute
}

/** 校验当前时间是否落在任一声明时段窗口内（支持跨午夜窗口如 `22:00`–`06:00`）。 */
export function isWithinGrantTimeWindows(windows: readonly GrantTimeWindow[], nowMs: number): boolean {
  if (windows.length === 0) return true
  for (const win of windows) {
    const start = parseHhmmMinutes(win.startHHMM)
    const end = parseHhmmMinutes(win.endHHMM)
    if (start === null || end === null) continue
    const cur = localMinutesInTimeZone(nowMs, win.tz)
    if (cur === null) continue
    if (start <= end) {
      if (cur >= start && cur <= end) return true
    } else {
      // 跨午夜区间（例如 22:00 - 06:00）
      if (cur >= start || cur <= end) return true
    }
  }
  return false
}

/** 滑动窗口 Grant 速率限制器（供 `ControlGate` 强制求值 `GrantConstraints.rate`）。 */
export class GrantRateLimiter {
  private readonly hitsByGrant = new Map<string, number[]>()

  canConsume(grantId: string, rate: { maxCalls: number; windowSeconds: number }, nowMs: number): boolean {
    const windowMs = Math.max(1, rate.windowSeconds) * 1_000
    const cutoff = nowMs - windowMs
    const history = this.hitsByGrant.get(grantId)
    if (history === undefined || history.length === 0) return rate.maxCalls > 0
    let startIdx = 0
    while (startIdx < history.length && history[startIdx]! <= cutoff) startIdx += 1
    if (startIdx > 0) history.splice(0, startIdx)
    return history.length < rate.maxCalls
  }

  record(grantId: string, rate: { maxCalls: number; windowSeconds: number }, nowMs: number): void {
    const windowMs = Math.max(1, rate.windowSeconds) * 1_000
    const cutoff = nowMs - windowMs
    let history = this.hitsByGrant.get(grantId)
    if (history === undefined) {
      history = []
      this.hitsByGrant.set(grantId, history)
    }
    let startIdx = 0
    while (startIdx < history.length && history[startIdx]! <= cutoff) startIdx += 1
    if (startIdx > 0) history.splice(0, startIdx)
    history.push(nowMs)
  }

  clear(grantId?: string): void {
    if (grantId === undefined) this.hitsByGrant.clear()
    else this.hitsByGrant.delete(grantId)
  }
}

export function normalizeOriginPattern(pattern: string): string {
  const trimmed = pattern.trim().toLowerCase()
  if (trimmed === '') throw new GinkoError('INVALID_INPUT', 'origin 模式不能为空')
  if (/[\s\\]/.test(trimmed)) {
    throw new GinkoError('INVALID_INPUT', `非法 origin 模式：${pattern}`)
  }
  const match = /^(https?):\/\/([^/?#@]+)(?:\/.*)?$/.exec(trimmed)
  if (match === null) throw new GinkoError('INVALID_INPUT', `非法 origin 模式：${pattern}`)
  const scheme = match[1] ?? ''
  let host = match[2] ?? ''
  if (host.includes('*')) {
    if (scheme !== 'https') {
      throw new GinkoError('INVALID_INPUT', 'origin 模式仅允许 https（http://localhost 例外）')
    }
    const wildcardMatch = /^\*\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::(\d{1,5}))?$/.exec(host)
    if (wildcardMatch === null) {
      throw new GinkoError('INVALID_INPUT', 'origin 通配符只允许最左一段且须含有效根域（如 https://*.example.com）')
    }
    const baseHost = wildcardMatch[1] ?? ''
    const portStr = wildcardMatch[2]
    if (portStr !== undefined) {
      const port = Number(portStr)
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new GinkoError('INVALID_INPUT', `非法端口：${pattern}`)
      }
    }
    let parsedBase: URL
    try {
      parsedBase = new URL(`${scheme}://${baseHost}${portStr !== undefined ? `:${portStr}` : ''}`)
    } catch {
      throw new GinkoError('INVALID_INPUT', `非法 origin 模式：${pattern}`)
    }
    return `${scheme}://*.${parsedBase.host.toLowerCase()}`
  }
  let parsed: URL
  try {
    parsed = new URL(`${scheme}://${host}`)
  } catch {
    throw new GinkoError('INVALID_INPUT', `非法 origin 模式：${pattern}`)
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.protocol !== `${scheme}:`) {
    throw new GinkoError('INVALID_INPUT', `非法 origin 模式：${pattern}`)
  }
  if (parsed.port !== '') {
    const port = Number(parsed.port)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new GinkoError('INVALID_INPUT', `非法端口：${pattern}`)
    }
  }
  if (scheme === 'http' && parsed.hostname !== 'localhost') {
    throw new GinkoError('INVALID_INPUT', 'origin 模式仅允许 https（http://localhost 例外）')
  }
  host = parsed.host.toLowerCase()
  return `${scheme}://${host}`
}

export function assertAllowedGrantOriginPattern(pattern: string): string {
  const normalized = normalizeOriginPattern(pattern)
  if (normalized.includes('//*.')) {
    const baseHost = normalized.slice(normalized.indexOf('//*.') + 4)
    if (isPublicHostingDomain(baseHost)) {
      throw new GinkoError('INVALID_INPUT', `禁止对公共托管域启用子域通配：${pattern}`)
    }
  }
  return normalized
}

type ParsedConcreteOrigin = {
  readonly full: string
  readonly isHttps: boolean
  readonly host: string
}

const PARSED_ORIGIN_CACHE = new Map<string, ParsedConcreteOrigin | null>()
const MAX_ORIGIN_CACHE_SIZE = 4_096

function resolveConcreteOrigin(origin: string): ParsedConcreteOrigin | null {
  const cached = PARSED_ORIGIN_CACHE.get(origin)
  if (cached !== undefined) return cached
  let result: ParsedConcreteOrigin | null = null
  try {
    const norm = normalizeOriginPattern(origin)
    if (!norm.includes('//*.')) {
      const isHttps = norm.startsWith('https://')
      const host = norm.slice(isHttps ? 8 : 7)
      result = { full: norm, isHttps, host }
    }
  } catch {
    result = null
  }
  if (PARSED_ORIGIN_CACHE.size >= MAX_ORIGIN_CACHE_SIZE) {
    PARSED_ORIGIN_CACHE.clear()
  }
  PARSED_ORIGIN_CACHE.set(origin, result)
  return result
}

export function matchOriginPattern(pattern: string, origin: string): boolean {
  let normalizedPattern: string
  let normalizedOrigin: string
  try {
    normalizedPattern = normalizeOriginPattern(pattern)
    normalizedOrigin = normalizeOriginPattern(origin)
  } catch {
    return false
  }
  if (normalizedPattern === normalizedOrigin) return true
  if (!normalizedPattern.includes('//*.')) return false
  const [patternScheme, patternHost] = normalizedPattern.split('://') as [string, string]
  const [originScheme, originHost] = normalizedOrigin.split('://') as [string, string]
  if (patternScheme !== originScheme) return false
  const suffix = patternHost.slice(1)
  return originHost.endsWith(suffix) && originHost.length > suffix.length
}

type CompiledGrant = {
  readonly capsLen: number
  readonly sessionsLen: number
  readonly originsRef: string[] | 'all'
  readonly originsLen: number
  readonly entitiesLen: number
  readonly capSet: ReadonlySet<string>
  readonly allowsPluginRead: boolean
  readonly allSessions: boolean
  readonly sessionSet: ReadonlySet<string>
  readonly excludeSet: ReadonlySet<string> | null
  readonly originsAll: boolean
  readonly originsEmpty: boolean
  readonly exactOrigins: ReadonlySet<string>
  readonly httpsWildcardSuffixes: readonly string[]
  readonly entitySet: ReadonlySet<string>
  readonly allSessionEntitiesManual: boolean
  readonly globalAllowed: boolean
}

const COMPILED_GRANTS = new WeakMap<Grant, CompiledGrant>()

function getCompiledGrant(grant: Grant): CompiledGrant {
  const origins = grant.scope.origins
  const originsLen = origins === 'all' ? -1 : origins.length
  let compiled = COMPILED_GRANTS.get(grant)
  if (
    compiled !== undefined &&
    compiled.capsLen === grant.capabilities.length &&
    compiled.sessionsLen === grant.scope.sessions.length &&
    compiled.originsRef === origins &&
    compiled.originsLen === originsLen &&
    compiled.entitiesLen === grant.scope.entities.length
  ) {
    return compiled
  }

  const capSet = new Set<string>(grant.capabilities)
  const sessionSet = new Set<string>(grant.scope.sessions)
  const excludeArr = grant.scope.excludeSessions
  const excludeSet = excludeArr !== undefined && excludeArr.length > 0 ? new Set<string>(excludeArr) : null
  const entitySet = new Set<string>(grant.scope.entities)

  const exactOrigins = new Set<string>()
  const httpsWildcardSuffixes: string[] = []
  let originsEmpty = false
  if (origins !== 'all') {
    if (origins.length === 0) {
      originsEmpty = true
    } else {
      for (let i = 0; i < origins.length; i += 1) {
        try {
          const norm = normalizeOriginPattern(origins[i]!)
          const wcIdx = norm.indexOf('//*.')
          if (wcIdx >= 0) {
            httpsWildcardSuffixes.push(norm.slice(wcIdx + 3))
          } else {
            exactOrigins.add(norm)
          }
        } catch {
          // 非法模式保持永不命中
        }
      }
    }
  }

  const allowsPluginRead =
    grant.source === 'manual' &&
    (capSet.has(PLUGIN_READ_CAPABILITY) || grant.scope.allSessionEntities === true) &&
    (origins === 'all' || grant.scope.allSessionEntities === true || grant.scope.entities.length > 0)

  compiled = {
    capsLen: grant.capabilities.length,
    sessionsLen: grant.scope.sessions.length,
    originsRef: origins,
    originsLen,
    entitiesLen: grant.scope.entities.length,
    capSet,
    allowsPluginRead,
    allSessions: grant.scope.allSessions === true,
    sessionSet,
    excludeSet,
    originsAll: origins === 'all',
    originsEmpty,
    exactOrigins,
    httpsWildcardSuffixes,
    entitySet,
    allSessionEntitiesManual: grant.source === 'manual' && grant.scope.allSessionEntities === true,
    globalAllowed: grant.scope.global === true,
  }
  COMPILED_GRANTS.set(grant, compiled)
  return compiled
}

function isDynamicPluginReadRequest(request: PolicyRequest): boolean {
  if (request.tier !== 'read') return false
  if (request.isDynamicCapability === false) return false
  const cap = request.capability
  if (STATIC_CAPABILITY_IDS.has(cap)) return false
  if (cap.startsWith('endpoint:') || cap.startsWith('plugin:')) return false
  const sepIndex = cap.indexOf('_')
  return sepIndex > 0 && sepIndex < cap.length - 1
}

function compiledCoversSession(compiled: CompiledGrant, sessionId: string): boolean {
  if (compiled.allSessions) {
    return compiled.excludeSet === null || !compiled.excludeSet.has(sessionId)
  }
  return compiled.sessionSet.has(sessionId)
}

function compiledMatchesOrigin(compiled: CompiledGrant, parsedOrigin: ParsedConcreteOrigin | null): boolean {
  if (compiled.originsAll) return true
  if (compiled.originsEmpty || parsedOrigin === null) return false
  if (compiled.exactOrigins.has(parsedOrigin.full)) return true
  if (!parsedOrigin.isHttps || compiled.httpsWildcardSuffixes.length === 0) return false
  const host = parsedOrigin.host
  const hostLen = host.length
  for (let i = 0; i < compiled.httpsWildcardSuffixes.length; i += 1) {
    const suffix = compiled.httpsWildcardSuffixes[i]!
    if (hostLen > suffix.length && host.endsWith(suffix)) return true
  }
  return false
}

export type EvaluatePolicyOptions = {
  rateLimiter?: GrantRateLimiter
}

/**
 * 求值一次能力调用（含 `requiresOrigin` fail-closed 与域无关 `GrantConstraints` 求值）。
 */
export function evaluatePolicy(
  request: PolicyRequest,
  grants: readonly Grant[],
  options?: EvaluatePolicyOptions,
): PolicyDecision {
  if (request.tier === 'human-only') {
    return { decision: 'deny', reason: 'human_only' }
  }
  if (request.clientKind === 'human') {
    return { decision: 'allow', reason: 'human_client' }
  }
  const target = request.target
  if (
    request.requiresTarget &&
    target?.sessionId === undefined &&
    target?.entityRef === undefined &&
    !target?.globalTarget
  ) {
    return { decision: 'deny', reason: 'no_target' }
  }
  if (!request.requiresTarget && request.tier === 'read') {
    return { decision: 'allow', reason: 'grant_match' }
  }

  const globalWriteBlocked = target?.globalTarget === true && request.tier !== 'read'
  const isPlatformWrite = request.tier === 'platform.write'
  const isDataWrite = request.tier === 'data.write'
  const allowCompanionPeerDataWrite = isDataWrite && request.clientRole === 'companion'
  const writeTierBlocked = isPlatformWrite || (isDataWrite && !allowCompanionPeerDataWrite)

  let blockedByConstraint: PolicyDecision | null = null

  if (!globalWriteBlocked && !writeTierBlocked && grants.length > 0) {
    const reqClientId = request.clientId
    const reqCap = request.capability
    const now = request.now
    const wantGlobal = target?.globalTarget === true
    const targetSessionId = target?.sessionId
    const secondarySessionId = target?.secondarySessionId
    const additionalSessionIds = target?.additionalSessionIds
    const targetOriginRaw = target?.origin
    const hasOriginValue = targetOriginRaw !== undefined && targetOriginRaw !== ''
    const mustCheckOrigin = hasOriginValue || request.requiresOrigin === true
    let parsedTargetOrigin: ParsedConcreteOrigin | null | undefined = undefined
    const targetEntityRef = target?.entityRef
    const hasEntityCheck = targetEntityRef !== undefined && targetEntityRef !== ''
    let dynamicPluginReadChecked = false
    let dynamicPluginReadResult = false

    for (let i = 0; i < grants.length; i += 1) {
      const grant = grants[i]!
      if (grant.clientId !== reqClientId) continue
      if (grant.revokedAt !== undefined) continue
      if (grant.expiresAt !== null && grant.expiresAt <= now) continue
      if (grant.source === 'peer') {
        if (request.clientRole !== 'companion') continue
        if (request.tier === 'platform.write' || request.tier === 'system') continue
        if (STATIC_CAPABILITY_IDS.has(reqCap)) continue
      }
      if (isDataWrite && (!allowCompanionPeerDataWrite || grant.source !== 'peer')) continue

      const compiled = getCompiledGrant(grant)

      if (!compiled.capSet.has(reqCap)) {
        if (!compiled.allowsPluginRead) continue
        if (!dynamicPluginReadChecked) {
          dynamicPluginReadResult = isDynamicPluginReadRequest(request)
          dynamicPluginReadChecked = true
        }
        if (!dynamicPluginReadResult) continue
      }

      if (wantGlobal && !compiled.globalAllowed) continue
      if (targetSessionId !== undefined && !compiledCoversSession(compiled, targetSessionId)) continue
      if (secondarySessionId !== undefined && !compiledCoversSession(compiled, secondarySessionId)) continue
      if (additionalSessionIds !== undefined) {
        let allCovered = true
        for (let s = 0; s < additionalSessionIds.length; s += 1) {
          if (!compiledCoversSession(compiled, additionalSessionIds[s]!)) {
            allCovered = false
            break
          }
        }
        if (!allCovered) continue
      }
      if (mustCheckOrigin && !compiled.originsAll) {
        if (!hasOriginValue) {
          // 声明需要 origin 的能力在 target.origin 缺失时严格 fail-closed，绝不绕过单站点限制
          continue
        }
        if (parsedTargetOrigin === undefined) {
          parsedTargetOrigin = resolveConcreteOrigin(targetOriginRaw!)
        }
        if (!compiledMatchesOrigin(compiled, parsedTargetOrigin)) continue
      }
      if (hasEntityCheck) {
        const coveredByAllSessionEntities =
          compiled.allSessionEntitiesManual &&
          targetSessionId !== undefined &&
          compiledCoversSession(compiled, targetSessionId)
        if (!coveredByAllSessionEntities && !compiled.entitySet.has(targetEntityRef!)) continue
      }

      // 域无关 GrantConstraints 求值（rate / timeWindows / confirmEach）
      const constraints = grant.constraints
      if (constraints.timeWindows !== undefined && constraints.timeWindows.length > 0) {
        if (!isWithinGrantTimeWindows(constraints.timeWindows, now)) {
          if (blockedByConstraint === null) {
            blockedByConstraint = {
              decision: request.tier === 'read' ? 'deny' : 'confirmation',
              reason: 'constraint_time_window',
              grantId: grant.id,
            }
          }
          continue
        }
      }
      if (constraints.rate !== undefined && options?.rateLimiter !== undefined) {
        if (!options.rateLimiter.canConsume(grant.id, constraints.rate, now)) {
          if (blockedByConstraint === null) {
            blockedByConstraint = {
              decision: 'deny',
              reason: 'constraint_rate_limited',
              grantId: grant.id,
            }
          }
          continue
        }
      }
      if (constraints.confirmEach === true) {
        if (blockedByConstraint === null) {
          blockedByConstraint = {
            decision: request.tier === 'read' ? 'deny' : 'confirmation',
            reason: 'confirm_each',
            grantId: grant.id,
          }
        }
        continue
      }

      if (constraints.rate !== undefined && options?.rateLimiter !== undefined) {
        options.rateLimiter.record(grant.id, constraints.rate, now)
      }
      return { decision: 'allow', reason: 'grant_match', grantId: grant.id }
    }
  }

  if (SAFE_DEGRADE_SET.has(request.capability)) {
    return { decision: 'allow', reason: 'safe_degrade' }
  }
  if (blockedByConstraint !== null) {
    return blockedByConstraint
  }
  if (request.tier === 'read') {
    return { decision: 'deny', reason: 'no_grant_read' }
  }
  return { decision: 'confirmation', reason: 'out_of_scope' }
}

/** 校验 Grant 形状与通用约束合法性。 */
export function validateGrantShape(grant: Grant): void {
  if (typeof grant.id !== 'string' || grant.id.trim() === '') {
    throw new GinkoError('INVALID_INPUT', 'grant.id 必填')
  }
  if (typeof grant.clientId !== 'string' || grant.clientId.trim() === '') {
    throw new GinkoError('INVALID_INPUT', 'grant.clientId 必填')
  }
  if (grant.scope.sessions.includes('*')) {
    throw new GinkoError('INVALID_INPUT', 'scope.sessions 禁止通配符')
  }
  if (grant.scope.allSessions !== undefined && typeof grant.scope.allSessions !== 'boolean') {
    throw new GinkoError('INVALID_INPUT', 'scope.allSessions 必须是布尔值')
  }
  if (grant.scope.allSessions === true && grant.source !== 'manual') {
    throw new GinkoError('INVALID_INPUT', 'scope.allSessions 仅允许人工管理授权（source=manual）')
  }
  if (grant.scope.excludeSessions !== undefined) {
    if (!Array.isArray(grant.scope.excludeSessions)) {
      throw new GinkoError('INVALID_INPUT', 'scope.excludeSessions 必须是字符串数组')
    }
    if (grant.scope.allSessions !== true && grant.scope.excludeSessions.length > 0) {
      throw new GinkoError('INVALID_INPUT', 'scope.excludeSessions 仅可配合 allSessions=true 使用')
    }
    for (const id of grant.scope.excludeSessions) {
      if (typeof id !== 'string' || id.trim() === '' || id === '*') {
        throw new GinkoError('INVALID_INPUT', 'scope.excludeSessions 含非法 sessionId')
      }
    }
  }
  if (grant.scope.allSessionEntities !== undefined && typeof grant.scope.allSessionEntities !== 'boolean') {
    throw new GinkoError('INVALID_INPUT', 'scope.allSessionEntities 必须是布尔值')
  }
  if (grant.scope.allSessionEntities === true && grant.source !== 'manual') {
    throw new GinkoError('INVALID_INPUT', 'scope.allSessionEntities 仅允许人工管理授权（source=manual）')
  }
  if (grant.scope.allSessionEntities === true && grant.scope.entities.length > 0) {
    throw new GinkoError('INVALID_INPUT', 'scope.allSessionEntities 与显式 scope.entities 不能同时使用')
  }
  if (grant.scope.global !== undefined && typeof grant.scope.global !== 'boolean') {
    throw new GinkoError('INVALID_INPUT', 'scope.global 必须是布尔值')
  }
  if (grant.scope.origins !== 'all') {
    if (!Array.isArray(grant.scope.origins)) {
      throw new GinkoError('INVALID_INPUT', 'scope.origins 必须是数组或 all')
    }
    for (const pattern of grant.scope.origins) assertAllowedGrantOriginPattern(pattern)
  }
  if (!Array.isArray(grant.capabilities) || grant.capabilities.length === 0) {
    throw new GinkoError('INVALID_INPUT', 'capabilities 不能为空')
  }
  if (grant.capabilities.includes(PLUGIN_READ_CAPABILITY) && grant.source !== 'manual') {
    throw new GinkoError('INVALID_INPUT', `${PLUGIN_READ_CAPABILITY} 仅允许人工管理授权（source=manual）`)
  }
  if (grant.source === 'plan' && grant.plan === undefined) {
    throw new GinkoError('INVALID_INPUT', 'source=plan 时必须提供 plan 字段')
  }
  if (grant.source === 'peer') {
    if (grant.scope.origins === 'all') {
      throw new GinkoError('INVALID_INPUT', 'source=peer 禁止 scope.origins 为 all')
    }
    if (grant.scope.global === true) {
      throw new GinkoError('INVALID_INPUT', 'source=peer 禁止 scope.global=true')
    }
    for (const cap of grant.capabilities) {
      if (
        typeof cap !== 'string' ||
        cap.trim() === '' ||
        cap.includes('*') ||
        cap.includes(':') ||
        STATIC_CAPABILITY_IDS.has(cap)
      ) {
        throw new GinkoError(
          'INVALID_INPUT',
          `source=peer 仅允许显式动态工具名（禁止内置静态能力、通配符或保留前缀）：${String(cap)}`,
        )
      }
    }
  }
  if (grant.presence !== 'none' && grant.presence !== 'watch') {
    throw new GinkoError('INVALID_INPUT', 'presence 只能是 none / watch')
  }

  // 通用 GrantConstraints 校验
  const constraints = grant.constraints
  if (constraints !== undefined) {
    if (constraints.rate !== undefined) {
      const { maxCalls, windowSeconds } = constraints.rate
      if (!Number.isInteger(maxCalls) || maxCalls < 1 || !Number.isFinite(windowSeconds) || windowSeconds <= 0) {
        throw new GinkoError('INVALID_INPUT', 'constraints.rate 须提供正整数 maxCalls 与正数 windowSeconds')
      }
    }
    if (constraints.timeWindows !== undefined) {
      if (!Array.isArray(constraints.timeWindows)) {
        throw new GinkoError('INVALID_INPUT', 'constraints.timeWindows 必须是数组')
      }
      for (const win of constraints.timeWindows) {
        if (
          parseHhmmMinutes(win.startHHMM) === null ||
          parseHhmmMinutes(win.endHHMM) === null ||
          !isValidIanaTimeZone(win.tz)
        ) {
          throw new GinkoError('INVALID_INPUT', 'constraints.timeWindows 含非法 HH:MM 或 IANA 时区')
        }
      }
    }
    if (constraints.confirmEach !== undefined && typeof constraints.confirmEach !== 'boolean') {
      throw new GinkoError('INVALID_INPUT', 'constraints.confirmEach 必须是布尔值')
    }
  }
}
