/**
 * 授权策略引擎（Grant 匹配 + 档位决策），M1 语义。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §2（七档）、§3（Grant 契约）、§5（确认卡）、
 * §1（能力对等）；`docs/decisions/0024`、`0027`、`0028`。
 *
 * M1 边界（`0028`）：
 * - 只求值 `clientId + capability + scope(sessions/origins/entities) + 有效期/撤销`；
 * - `constraints` 与 `presence: 'watch'` **只入库不求值**（M2 生效）；
 * - 非写能力保留「今天 / 以后」渐进授权；`platform.write` / 闸门写请求只允许「仅这次」（由
 *   确认卡层保证，本引擎只产出 `confirmation` 决策）。
 *
 * 决策三值：`allow`（命中 Grant）/ `deny`（read 越界或 human-only）/ `confirmation`（其余越界）。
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

/** 判断能力 id 是否为内置静态能力（用于隔离跨包伴生动态工具授权）。 */
export function isStaticCapabilityId(capabilityId: string): boolean {
  return STATIC_CAPABILITY_IDS.has(capabilityId)
}

const WRITE_TIERS_SET: ReadonlySet<PolicyTier> = new Set(['platform.write', 'data.write'])

/** 判断能力是否属于 M1 禁止长期授权的写档位（`platform.write` / `data.write` / `endpoint:*`）。 */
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
  /** 仅 human-only 管理接口可设：跨全部身份授权（0025 全浏览器范围，严禁经 grant_request/模板产生）。 */
  allSessions?: boolean
  /** 配合 `allSessions: true` 排除的隐私身份列表。 */
  excludeSessions?: string[]
  /** `[]` = 不授予任何 origin；`'all'` = 显式不限站点（仅人可建）；其余为 origin 模式。 */
  origins: string[] | 'all'
  /** M2 业务实体引用；M1 恒空。 */
  entities: string[]
  /** 仅 human-only 管理接口（source=manual）可设：动态覆盖已授权身份绑定的全部业务实体，与显式 entities 互斥。 */
  allSessionEntities?: boolean
  /** 是否覆盖无身份归属的全局共享只读域（如 `scope: 'global'` 书签读取）；缺省 false，不随单身份隐式授予。 */
  global?: boolean
}

export type GrantConstraints = {
  params?: Record<string, { min?: number; max?: number; maxRelativeDelta?: number }>
  rate?: { maxCalls: number; windowSeconds: number }
  timeWindows?: Array<{ startHHMM: string; endHHMM: string; tz: string }>
  cumulative?: Record<string, { maxDailyAbsDelta: number }>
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
  /** `source: 'plan'` 时必有：计划专属脚本白名单与回溯上限（M2 使用）。 */
  plan?: { planId: string; scriptIds: string[]; maxLookbackDays: number }
  createdAt: number
  revokedAt?: number
}

export type ClientKind = 'human' | 'harness' | 'scheduler'

/** 客户端角色：仅宿主拉起的伴生进程内部凭据为 `'companion'`；外部对话 Agent 缺省或为 `'external'`。 */
export type ClientRole = 'external' | 'companion'

export type PolicyTarget = {
  sessionId?: string
  /** 跨身份操作（如跨身份 `bookmark_move`）的第二个目标身份：Grant 须同时覆盖两端。 */
  secondarySessionId?: string
  /** 多会话联合操作（如 `data_entity_update({ adAccounts })`）涉及的全部附加身份：Grant 须全部覆盖。 */
  additionalSessionIds?: readonly string[]
  /** 全局作用域目标（如全局书签：read 需有效 Grant，system 档写必走确认卡）。 */
  globalTarget?: boolean
  /** 站点 origin（页面类能力必须提供）。 */
  origin?: string
  /** M2 业务实体引用。 */
  entityRef?: string
}

export type PolicyRequest = {
  clientId: string
  clientKind: ClientKind
  /** 客户端角色（仅内部伴生进程为 `'companion'`；外部客户端缺省或 `'external'`）。 */
  clientRole?: ClientRole
  capability: string
  tier: PolicyTier
  /** 该能力是否必须有显式目标（注册表 `noTarget` 白名单的反面）。 */
  requiresTarget: boolean
  /** 该能力是否为运行期动态注册的插件 `<pkg>_*` 能力（`ControlGate` 传入；缺省时按非静态目录推导）。 */
  isDynamicCapability?: boolean
  target?: PolicyTarget
  now: number
}

export type PolicyDecision = {
  decision: 'allow' | 'deny' | 'confirmation'
  /** 机器可读原因（写审计 / 错误 details）。 */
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
  /** 命中的 Grant（allow 时）。 */
  grantId?: string
}

/** 只减权限 / 只归还控制的调用：越界时免确认直通（control-plane §5.1）。 */
export const SAFE_DEGRADE_CAPABILITIES: readonly string[] = ['grant_revoke', 'tab_release', 'plan_pause']
const SAFE_DEGRADE_SET: ReadonlySet<string> = new Set(SAFE_DEGRADE_CAPABILITIES)

/** 多租户公共托管域与常见二级公共后缀：禁止对这些根域直接授 `*.<domain>` 子域通配（0025 §1.3）。 */
const PUBLIC_WILDCARD_BLOCKED_DOMAINS: ReadonlySet<string> = new Set([
  // 公共托管 / PaaS / 多租户站点后缀
  'github.io',
  'gitlab.io',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'workers.dev',
  'appspot.com',
  'web.app',
  'firebaseapp.com',
  'herokuapp.com',
  'onrender.com',
  'fly.dev',
  'railway.app',
  'amazonaws.com',
  'azurewebsites.net',
  'cloudfront.net',
  'googleusercontent.com',
  'myshopify.com',
  'wordpress.com',
  'blogspot.com',
  'substack.com',
  'notion.site',
  // 常见二级公共后缀（防 `*.com.cn` / `*.co.uk` 等整段顶级域通配）
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'co.uk',
  'org.uk',
  'ac.uk',
  'com.hk',
  'com.tw',
  'co.jp',
  'com.au',
  'com.sg',
  'co.kr',
])

function stripHostPort(host: string): string {
  const colonIndex = host.lastIndexOf(':')
  if (colonIndex < 0 || host.startsWith('[')) return host
  return host.slice(0, colonIndex)
}

/** 是否为禁止整段子域通配的公共托管域 / 多租户后缀 / 二级公共后缀。 */
export function isPublicHostingDomain(host: string): boolean {
  const bare = stripHostPort(host.trim().toLowerCase()).replace(/^\*\./, '')
  if (bare === '' || bare === 'localhost' || !bare.includes('.')) return true
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(bare) || bare.includes(':')) return true
  return PUBLIC_WILDCARD_BLOCKED_DOMAINS.has(bare)
}

/** origin 模式规范化与匹配（control-plane §3.1：仅 https，http://localhost 例外；通配符只在最左段）。 */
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

/** 校验并规范化可用于 Grant 的 origin 模式（额外禁止对公共托管域 / 二级公共后缀启用通配符）。 */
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

/** origin 是否命中模式（host 大小写不敏感；通配符匹配一个或多个左侧标签段）。 */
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
  const suffix = patternHost.slice(1) // '*.example.com' -> '.example.com'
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
            // norm = 'https://*.example.com' -> suffix = '.example.com'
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

/**
 * 求值一次能力调用。
 * @param grants 该客户端当前全部 Grant（引擎内部自行过滤 clientId / 有效期 / 撤销）。
 */
export function evaluatePolicy(request: PolicyRequest, grants: readonly Grant[]): PolicyDecision {
  // 1. human-only 永远不在可编程通道上（I16）
  if (request.tier === 'human-only') {
    return { decision: 'deny', reason: 'human_only' }
  }
  // 2. 壳层（人）持有全部档位（human-only 除外）
  if (request.clientKind === 'human') {
    return { decision: 'allow', reason: 'human_client' }
  }
  const target = request.target
  // 3. 需要目标的能力必须显式传目标（I2）：`sessionId`、`entityRef` 或 `globalTarget` 有其一即可
  //    （0013 §3.2；只传 sessionId 不传 entityRef 时按 Grant 的 sessions 匹配）。
  if (
    request.requiresTarget &&
    target?.sessionId === undefined &&
    target?.entityRef === undefined &&
    !target?.globalTarget
  ) {
    return { decision: 'deny', reason: 'no_target' }
  }
  // 无目标只读：自描述 / 管理工具恒放行（mcp-protocol §3.1「恒放行」）
  if (!request.requiresTarget && request.tier === 'read') {
    return { decision: 'allow', reason: 'grant_match' }
  }

  // 全局书签写操作（system 档）及 M1 写档位（platform.write / data.write）：
  // - `platform.write` 永不免确认卡；
  // - `data.write` 仅对 `clientRole === 'companion' && grant.source === 'peer'` 命中显式工具与作用域时免卡（`0033` §3.2），
  //   外部客户端、非 peer Grant、`platform.write`、`system` 均严禁放宽。
  const globalWriteBlocked = target?.globalTarget === true && request.tier !== 'read'
  const isPlatformWrite = request.tier === 'platform.write'
  const isDataWrite = request.tier === 'data.write'
  const allowCompanionPeerDataWrite = isDataWrite && request.clientRole === 'companion'
  const writeTierBlocked = isPlatformWrite || (isDataWrite && !allowCompanionPeerDataWrite)

  if (!globalWriteBlocked && !writeTierBlocked && grants.length > 0) {
    const reqClientId = request.clientId
    const reqCap = request.capability
    const now = request.now
    const wantGlobal = target?.globalTarget === true
    const targetSessionId = target?.sessionId
    const secondarySessionId = target?.secondarySessionId
    const additionalSessionIds = target?.additionalSessionIds
    const targetOriginRaw = target?.origin
    const hasOriginCheck = targetOriginRaw !== undefined && targetOriginRaw !== ''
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

      // Capability check
      if (!compiled.capSet.has(reqCap)) {
        if (!compiled.allowsPluginRead) continue
        if (!dynamicPluginReadChecked) {
          dynamicPluginReadResult = isDynamicPluginReadRequest(request)
          dynamicPluginReadChecked = true
        }
        if (!dynamicPluginReadResult) continue
      }

      // Target check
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
      if (hasOriginCheck && !compiled.originsAll) {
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

      return { decision: 'allow', reason: 'grant_match', grantId: grant.id }
    }
  }

  // 4. 越界：safeDegrade 白名单免卡直通（只减权限 / 只归还控制）
  if (SAFE_DEGRADE_SET.has(request.capability)) {
    return { decision: 'allow', reason: 'safe_degrade' }
  }
  // 5. read 越界：立即拒绝并指引 grant_request（不弹卡）
  if (request.tier === 'read') {
    return { decision: 'deny', reason: 'no_grant_read' }
  }
  // 6. 其余越界：生成确认卡
  return { decision: 'confirmation', reason: 'out_of_scope' }
}

/** 校验 Grant 形状（落库 / 向导 / 测试共同使用；约束语义求值在 M2）。 */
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
}
