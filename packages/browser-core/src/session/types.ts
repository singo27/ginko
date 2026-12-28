/**
 * 会话（UI 名「身份」）领域类型与不变量。
 *
 * 权威出处：`docs/design/01-browser/session-model.md` §2.1 / §4，
 * 物理分区与墓碑见 §3；`decisions/0002`、`0007`、`0023`、`0028`。
 *
 * 本文件是纯领域层（零 Electron / 零存储实现），只做形状、校验与状态机。
 */
import { DEVICE_PERMISSION_KINDS, type DevicePermissionKind } from '@ginko/desktop-contracts'
import { GinkoError } from '../errors'

/**
 * 控制字符检测（U+0000–U+001F、U+007F）。
 *
 * 故意匹配控制字符：它们是同一身份在 UI / 审计 / 日志里伪装的入口（换行、制表、控制序列），
 * 必须在库层直接拒绝而不是靠调用方自检。集中一处定义，避免规则在多个校验点各写一遍。
 */
// oxlint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
import { isValidId, partitionKeyForSession } from '../ids'
import { IDENTITY_COLOR_TOKENS, SESSION_NAME_MAX_CHARS, SESSION_USER_AGENT_MAX_CHARS } from '../limits'
import { normalizeOrigin } from '../url'
import { isAbsoluteStoragePath } from './storage-path'

/** 平台归属：`generic` 表示未绑定任何平台包的通用身份。 */
export const GENERIC_PLATFORM = 'generic'

/** 会话健康状态机（session-model §4）。 */
export type SessionHealth = 'unknown' | 'valid' | 'expired' | 'challenge'

export const SESSION_HEALTH_VALUES: readonly SessionHealth[] = ['unknown', 'valid', 'expired', 'challenge'] as const

/** 健康状态允许的转移（单一真源；界面只允许手动置 `expired`）。 */
export const HEALTH_TRANSITIONS: Readonly<Record<SessionHealth, readonly SessionHealth[]>> = Object.freeze({
  unknown: ['valid', 'expired', 'challenge'],
  valid: ['expired', 'challenge'],
  expired: ['valid', 'challenge'],
  challenge: ['valid', 'expired'],
})

export function isAllowedHealthTransition(from: SessionHealth, to: SessionHealth): boolean {
  if (from === to) return true
  return HEALTH_TRANSITIONS[from].includes(to)
}

/** 校验健康状态转移；非法转移抛 `INVALID_INPUT`。 */
export function assertHealthTransition(from: SessionHealth, to: SessionHealth): void {
  if (!isAllowedHealthTransition(from, to)) {
    throw new GinkoError('INVALID_INPUT', `非法健康状态转移：${from} -> ${to}`)
  }
}

/** 实际可交给 Electron `setProxy` 的配置（不含 `inherit` / `profile`）。 */
export type AppliedProxyConfig =
  | { mode: 'direct' }
  | { mode: 'system' }
  | {
      mode: 'fixed_servers'
      /** 如 `http=127.0.0.1:7890;https=127.0.0.1:7890` 或 `socks5://127.0.0.1:1080`。 */
      rules: string
      /** 如 `localhost,127.0.0.1`。 */
      bypassList?: string
    }

/** 会话代理四态 + 逃生舱（session-model §2.1；0014 B）。 */
export type ProxyConfig = AppliedProxyConfig | { mode: 'inherit' } | { mode: 'profile'; profileId: string }

/** 软件默认出口；禁止 `inherit`，避免环（0014 B）。 */
export type SoftwareProxy = { mode: 'direct' } | { mode: 'system' } | { mode: 'profile'; profileId: string }

/** `app_settings` 里软件默认出口的键。 */
export const SOFTWARE_PROXY_SETTING_KEY = 'softwareProxy'

/** 命名代理配置协议（`proxy_profiles.protocol`）。 */
export const PROXY_PROTOCOLS = ['http', 'https', 'socks5'] as const
export type ProxyProtocol = (typeof PROXY_PROTOCOLS)[number]

/** 设备权限种类（默认全拒，仅按「会话 × 站点」显式放行；真源在 `@ginko/desktop-contracts`）。 */
export type PermissionKind = DevicePermissionKind

export const PERMISSION_KINDS: readonly PermissionKind[] = DEVICE_PERMISSION_KINDS

/** 会话策略（session-model §2.1）。 */
export type SessionPolicy = {
  /** 是否允许下载（默认 true）。 */
  downloads: boolean
  /** key 为 origin（如 `https://app.example.com`），默认空（全拒）。 */
  devicePermissions: Record<string, PermissionKind[]>
  /** `page_evaluate` 开关；默认 false，存在业务实体绑定后强制锁死 false（I21）。 */
  evaluate: boolean
}

/** 身份色 token（10 色预设色板，browser-shell §3.1）。 */
export type SessionColorToken = (typeof IDENTITY_COLOR_TOKENS)[number]

/** 会话（身份）——浏览器唯一一等容器，不绑定任何业务对象（session-model §1）。 */
export type Session = {
  /** 不可变小写标识符；全系统唯一会话键，禁止仅大小写不同的两个 id。 */
  id: string
  /** 用户可编辑名称，1..64 字符。 */
  name: string
  color: SessionColorToken
  /** 平台包探测回填（如店铺名）或用户备注。 */
  accountHint?: string
  /** `generic` 或已装平台包声明的平台 id（如 `console` / `analytics`）。 */
  platform: string
  /** 存在多包提供同一 platform 时显式锁定的包 id。 */
  boundPackageId?: string
  proxy: ProxyConfig
  /** 可选整串覆盖；未设时默认剥离 `Electron/` 的 Chromium UA（0014 A）。 */
  userAgent?: string
  /** 逻辑稳定键 `session:<id>`，只读派生。 */
  partitionKey: string
  /** 只读；`ses.getStoragePath()` 实值，物理清理与诊断以此为准（0028）。 */
  storagePath: string
  /** generic 恒为 `unknown`。 */
  health: SessionHealth
  healthCheckedAt?: number
  /** 平台包 identity 探测产出的稳定身份指纹；M1 generic 恒为 `generic`。 */
  identityFingerprint: string
  /** 单调递增整数，初值 0；仅当真实探测的 identityFingerprint 变化时 +1。 */
  identityEpoch: number
  policy: SessionPolicy
  createdAt: number
  lastUsedAt: number
  /** 是否固定在侧栏会话列表顶部分组（默认 false）。 */
  pinned: boolean
  /** 所属分组（固定组 / 普通组）内的展示顺序（0 起连续整数）。 */
  position: number
}

/** 新建会话的领域入参（`storagePath` 由分区适配器用 `getStoragePath()` 实值回填）。 */
export type SessionCreateInput = {
  name: string
  color?: SessionColorToken
  accountHint?: string
  platform?: string
  boundPackageId?: string
  proxy?: ProxyConfig
  userAgent?: string
  /** 建分区后由 `Session.getStoragePath()` 回填；必须为绝对路径。 */
  storagePath: string
  policy?: SessionPolicy
  identityFingerprint?: string
  pinned?: boolean
  position?: number
}

/** 可被人 / 平台包更新的字段（id、partitionKey、storagePath、createdAt 不可变）。 */
export type SessionPatch = {
  name?: string
  color?: SessionColorToken
  accountHint?: string
  platform?: string
  boundPackageId?: string
  proxy?: ProxyConfig
  userAgent?: string
  health?: SessionHealth
  healthCheckedAt?: number
  identityFingerprint?: string
  identityEpoch?: number
  policy?: SessionPolicy
  lastUsedAt?: number
  pinned?: boolean
  position?: number
}

/** `browser.db` 行形状（snake_case，与 session-model §2.2 DDL 对齐）。 */
export type SessionRow = {
  id: string
  name: string
  color: string
  account_hint: string | null
  platform: string
  bound_package_id: string | null
  proxy_json: string
  user_agent: string | null
  partition_key: string
  storage_path: string
  health: string
  health_checked_at: number | null
  identity_epoch: number
  identity_fingerprint: string | null
  policy_json: string
  last_active_tab_url: string | null
  created_at: number
  last_used_at: number
  pinned: number
  position: number
}

// ── 校验与规范化 ──────────────────────────────────────────────────────────

/** 名称规范化：去首尾空白、拒绝控制字符、限制 1..64 字符。 */
export function normalizeSessionName(name: unknown): string {
  if (typeof name !== 'string') throw new GinkoError('INVALID_INPUT', 'name 必须是字符串')
  const trimmed = name.trim()
  const length = [...trimmed].length
  if (length < 1 || length > SESSION_NAME_MAX_CHARS) {
    throw new GinkoError('INVALID_INPUT', `name 长度必须在 1..${SESSION_NAME_MAX_CHARS} 字符之间（当前 ${length}）`)
  }
  // 禁止换行 / 制表等控制字符（它们是同一身份在 UI 与审计里伪装的入口）
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new GinkoError('INVALID_INPUT', 'name 不得包含控制字符')
  }
  return trimmed
}

/** 备注 / 账号提示规范化：可空，最长 128 字符，无控制字符。 */
export function normalizeAccountHint(hint: unknown): string | undefined {
  if (hint === undefined || hint === null) return undefined
  if (typeof hint !== 'string') throw new GinkoError('INVALID_INPUT', 'accountHint 必须是字符串')
  const trimmed = hint.trim()
  if (trimmed === '') return undefined
  if ([...trimmed].length > 128) throw new GinkoError('INVALID_INPUT', 'accountHint 过长')
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new GinkoError('INVALID_INPUT', 'accountHint 不得包含控制字符')
  }
  return trimmed
}

/** 身份色校验：必须落在 10 色预设色板内。 */
export function assertSessionColor(color: unknown): SessionColorToken {
  if (typeof color !== 'string' || !IDENTITY_COLOR_TOKENS.includes(color as SessionColorToken)) {
    throw new GinkoError('INVALID_INPUT', `未知身份色：${String(color)}`, {
      allowed: [...IDENTITY_COLOR_TOKENS],
    })
  }
  return color as SessionColorToken
}

/** 在色板中挑选第一个未被占用的身份色（都占用时按数量循环，保证确定性）。 */
export function pickIdentityColor(usedColors: readonly string[]): SessionColorToken {
  const used = new Set(usedColors)
  for (const token of IDENTITY_COLOR_TOKENS) {
    if (!used.has(token)) return token
  }
  const index = usedColors.length % IDENTITY_COLOR_TOKENS.length
  return IDENTITY_COLOR_TOKENS[index] ?? IDENTITY_COLOR_TOKENS[0]
}

/** 平台 id 校验：`generic` 或小写字母开头的 `[a-z0-9-]`（最长 32）。 */
export function normalizePlatform(platform: unknown): string {
  if (platform === undefined || platform === null || platform === '') return GENERIC_PLATFORM
  if (typeof platform !== 'string') throw new GinkoError('INVALID_INPUT', 'platform 必须是字符串')
  const trimmed = platform.trim()
  if (trimmed === GENERIC_PLATFORM) return GENERIC_PLATFORM
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(trimmed)) {
    throw new GinkoError('INVALID_INPUT', `非法 platform id：${trimmed}`)
  }
  return trimmed
}

function assertNoControlChars(value: string, field: string, maxChars: number): void {
  if ([...value].length > maxChars) {
    throw new GinkoError('INVALID_INPUT', `${field} 超过 ${maxChars} 字符`)
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new GinkoError('INVALID_INPUT', `${field} 不得包含控制字符`)
  }
}

/** Chromium `proxyRules` 里的 URL userinfo（`user:pass@` / `user@host`）。 */
function proxyRulesHaveUserinfo(rules: string): boolean {
  return /\/\/[^/\s]*@/.test(rules) || /(?:^|[;=\s])[^/@\s]+:[^/@\s]+@/.test(rules)
}

function assertNoDirectFailover(value: string, field: string): void {
  if (/direct:/i.test(value)) {
    throw new GinkoError('INVALID_INPUT', `${field} 不得含 direct:// 故障转移`)
  }
}

function normalizeBypassList(bypassList: unknown, field: string): string | undefined {
  if (bypassList === undefined || bypassList === null || bypassList === '') return undefined
  if (typeof bypassList !== 'string') throw new GinkoError('INVALID_INPUT', `${field} 必须是字符串`)
  assertNoControlChars(bypassList, field, 512)
  const trimmed = bypassList.trim()
  if (trimmed === '') return undefined
  if (/(^|,)\s*\*\s*(,|$)/.test(trimmed)) {
    throw new GinkoError('INVALID_INPUT', `${field} 不得使用 *（会绕过代理等于直连）`)
  }
  return trimmed
}

function normalizeProfileId(profileId: unknown, field: string): string {
  if (!isValidId('pxp', profileId)) {
    throw new GinkoError('INVALID_INPUT', `${field} 必须是合法 pxp_ 标识符`)
  }
  return profileId
}

/** 代理配置规范化（结构不合法直接拒绝，不做静默降级）。 */
export function normalizeProxyConfig(proxy: unknown): ProxyConfig {
  if (proxy === undefined || proxy === null) return { mode: 'system' }
  if (typeof proxy !== 'object' || Array.isArray(proxy)) throw new GinkoError('INVALID_INPUT', 'proxy 必须是对象')
  const input = proxy as { mode?: unknown; rules?: unknown; bypassList?: unknown; profileId?: unknown }
  if (input.mode === 'direct' || input.mode === 'system' || input.mode === 'inherit') return { mode: input.mode }
  if (input.mode === 'profile') {
    return { mode: 'profile', profileId: normalizeProfileId(input.profileId, 'proxy.profileId') }
  }
  if (input.mode !== 'fixed_servers') {
    throw new GinkoError('INVALID_INPUT', `未知 proxy.mode：${String(input.mode)}`)
  }
  const rules = input.rules
  if (typeof rules !== 'string' || rules.trim() === '') {
    throw new GinkoError('INVALID_INPUT', 'proxy.mode=fixed_servers 时 rules 必填')
  }
  assertNoControlChars(rules, 'proxy.rules', 512)
  const trimmedRules = rules.trim()
  if (proxyRulesHaveUserinfo(trimmedRules) || trimmedRules.includes('@')) {
    throw new GinkoError('INVALID_INPUT', 'proxy.rules 不得包含 URL userinfo（账密不得写入 rules）')
  }
  assertNoDirectFailover(trimmedRules, 'proxy.rules')
  const normalized: ProxyConfig = { mode: 'fixed_servers', rules: trimmedRules }
  const bypassList = normalizeBypassList(input.bypassList, 'proxy.bypassList')
  if (bypassList !== undefined) normalized.bypassList = bypassList
  return normalized
}

/** 软件默认出口规范化；拒绝 `inherit`，缺省 `{ mode: 'system' }`。 */
export function normalizeSoftwareProxy(proxy: unknown): SoftwareProxy {
  if (proxy === undefined || proxy === null) return { mode: 'system' }
  if (typeof proxy !== 'object' || Array.isArray(proxy)) {
    throw new GinkoError('INVALID_INPUT', 'softwareProxy 必须是对象')
  }
  const mode = (proxy as { mode?: unknown }).mode
  if (mode === 'inherit') {
    throw new GinkoError('INVALID_INPUT', 'softwareProxy 禁止 inherit（避免解析环）')
  }
  if (mode === 'direct' || mode === 'system') return { mode }
  if (mode === 'profile') {
    return {
      mode: 'profile',
      profileId: normalizeProfileId((proxy as { profileId?: unknown }).profileId, 'softwareProxy.profileId'),
    }
  }
  throw new GinkoError('INVALID_INPUT', `未知 softwareProxy.mode：${String(mode)}`)
}

export function normalizeProxyProtocol(protocol: unknown): ProxyProtocol {
  if (protocol === 'http' || protocol === 'https' || protocol === 'socks5') return protocol
  throw new GinkoError('INVALID_INPUT', `未知代理协议：${String(protocol)}`)
}

export function normalizeProxyHost(host: unknown): string {
  if (typeof host !== 'string') throw new GinkoError('INVALID_INPUT', 'host 必须是字符串')
  const trimmed = host.trim()
  if (trimmed === '') throw new GinkoError('INVALID_INPUT', 'host 不能为空')
  assertNoControlChars(trimmed, 'host', 253)
  if (/[@/;,=\s]/.test(trimmed)) {
    throw new GinkoError('INVALID_INPUT', 'host 不得包含 userinfo、路径、分隔符或空白')
  }
  assertNoDirectFailover(trimmed, 'host')
  return trimmed
}

export function normalizeProxyPort(port: unknown): number {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new GinkoError('INVALID_INPUT', 'port 必须是 1..65535 的整数')
  }
  return port
}

export function normalizeProxyProfileName(name: unknown): string {
  return normalizeSessionName(name)
}

export function normalizeProxyBypassList(bypassList: unknown): string | undefined {
  return normalizeBypassList(bypassList, 'bypassList')
}

export type ProxyProfileFields = {
  name: string
  protocol: ProxyProtocol
  host: string
  port: number
  bypassList?: string
}

export function normalizeProxyProfileFields(input: {
  name?: unknown
  protocol?: unknown
  host?: unknown
  port?: unknown
  bypassList?: unknown
}): ProxyProfileFields {
  const fields: ProxyProfileFields = {
    name: normalizeProxyProfileName(input.name),
    protocol: normalizeProxyProtocol(input.protocol),
    host: normalizeProxyHost(input.host),
    port: normalizeProxyPort(input.port),
  }
  const bypassList = normalizeProxyBypassList(input.bypassList)
  if (bypassList !== undefined) fields.bypassList = bypassList
  return fields
}

/** 删除正在被会话或软件默认引用的 profile 时失败，不级联改成 direct。 */
export function assertProxyProfileNotInUse(
  profileId: string,
  sessions: readonly { proxy: ProxyConfig }[],
  softwareProxy: SoftwareProxy,
): void {
  const sessionHit = sessions.find(
    (session) => session.proxy.mode === 'profile' && session.proxy.profileId === profileId,
  )
  if (sessionHit !== undefined) {
    throw new GinkoError('INVALID_INPUT', `代理配置正在被身份引用，不能删除：${profileId}`)
  }
  if (softwareProxy.mode === 'profile' && softwareProxy.profileId === profileId) {
    throw new GinkoError('INVALID_INPUT', `代理配置正在被软件默认出口引用，不能删除：${profileId}`)
  }
}

/** UA 覆盖规范化：可空，最长 512 字符，无控制字符。 */
export function normalizeUserAgent(userAgent: unknown): string | undefined {
  if (userAgent === undefined || userAgent === null) return undefined
  if (typeof userAgent !== 'string') throw new GinkoError('INVALID_INPUT', 'userAgent 必须是字符串')
  const trimmed = userAgent.trim()
  if (trimmed === '') return undefined
  assertNoControlChars(trimmed, 'userAgent', SESSION_USER_AGENT_MAX_CHARS)
  return trimmed
}

/** 新建会话的默认策略：允许下载、设备权限全拒、`page_evaluate` 关闭。 */
export function createDefaultSessionPolicy(): SessionPolicy {
  return { downloads: true, devicePermissions: {}, evaluate: false }
}

/** 设备权限白名单规范化：origin 必须是 http(s)，权限种类必须已知。 */
export function normalizeDevicePermissions(input: unknown): Record<string, PermissionKind[]> {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new GinkoError('INVALID_INPUT', 'devicePermissions 必须是对象')
  }
  const out: Record<string, PermissionKind[]> = {}
  for (const [rawOrigin, kinds] of Object.entries(input as Record<string, unknown>)) {
    const origin = normalizeOrigin(rawOrigin)
    if (!Array.isArray(kinds)) {
      throw new GinkoError('INVALID_INPUT', `devicePermissions[${origin}] 必须是数组`)
    }
    const unique: PermissionKind[] = []
    for (const kind of kinds) {
      if (!PERMISSION_KINDS.includes(kind as PermissionKind)) {
        throw new GinkoError('INVALID_INPUT', `未知设备权限：${String(kind)}`)
      }
      if (!unique.includes(kind as PermissionKind)) unique.push(kind as PermissionKind)
    }
    out[origin] = unique
  }
  return out
}

/** 会话策略规范化（结构不合法直接拒绝）。 */
export function normalizeSessionPolicy(policy: unknown): SessionPolicy {
  if (policy === undefined || policy === null) return createDefaultSessionPolicy()
  if (typeof policy !== 'object') throw new GinkoError('INVALID_INPUT', 'policy 必须是对象')
  const input = policy as Partial<SessionPolicy>
  const downloads = input.downloads ?? true
  if (typeof downloads !== 'boolean') {
    throw new GinkoError('INVALID_INPUT', 'policy.downloads 必须是布尔值')
  }
  const evaluate = input.evaluate ?? false
  if (typeof evaluate !== 'boolean') {
    throw new GinkoError('INVALID_INPUT', 'policy.evaluate 必须是布尔值')
  }
  return {
    downloads,
    devicePermissions: normalizeDevicePermissions(input.devicePermissions),
    evaluate,
  }
}

function assertNonNegativePosition(position: unknown): number {
  if (typeof position !== 'number' || !Number.isInteger(position) || position < 0) {
    throw new GinkoError('INVALID_INPUT', 'position 必须是非负整数')
  }
  return position
}

/** 构造会话记录（统一派生 `partitionKey`，不允许调用方自拼）。 */
export function createSessionRecord(input: SessionCreateInput, id: string, now: number): Session {
  if (!isAbsoluteStoragePath(input.storagePath)) {
    throw new GinkoError('INVALID_INPUT', 'storagePath 必须是绝对路径（getStoragePath() 实值）')
  }
  const platform = normalizePlatform(input.platform)
  const pinned = input.pinned ?? false
  if (typeof pinned !== 'boolean') {
    throw new GinkoError('INVALID_INPUT', 'pinned 必须是布尔值')
  }
  const position = input.position === undefined ? 0 : assertNonNegativePosition(input.position)
  const session: Session = {
    id,
    name: normalizeSessionName(input.name),
    color: input.color === undefined ? IDENTITY_COLOR_TOKENS[0] : assertSessionColor(input.color),
    platform,
    proxy: normalizeProxyConfig(input.proxy),
    partitionKey: partitionKeyForSession(id),
    storagePath: input.storagePath,
    health: 'unknown',
    identityFingerprint: input.identityFingerprint ?? (platform === GENERIC_PLATFORM ? 'generic' : 'unknown'),
    identityEpoch: 0,
    policy: normalizeSessionPolicy(input.policy),
    createdAt: now,
    lastUsedAt: now,
    pinned,
    position,
  }
  const accountHint = normalizeAccountHint(input.accountHint)
  if (accountHint !== undefined) session.accountHint = accountHint
  if (input.boundPackageId !== undefined) {
    const bound = input.boundPackageId.trim()
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(bound)) {
      throw new GinkoError('INVALID_INPUT', `非法 boundPackageId：${input.boundPackageId}`)
    }
    session.boundPackageId = bound
  }
  const userAgent = normalizeUserAgent(input.userAgent)
  if (userAgent !== undefined) session.userAgent = userAgent
  return session
}

/** 应用补丁到会话副本（不修改入参对象）。 */
export function applySessionPatch(session: Session, patch: SessionPatch): Session {
  const next: Session = { ...session, policy: { ...session.policy } }
  if (patch.name !== undefined) next.name = normalizeSessionName(patch.name)
  if (patch.color !== undefined) next.color = assertSessionColor(patch.color)
  if (patch.accountHint !== undefined) {
    const hint = normalizeAccountHint(patch.accountHint)
    if (hint === undefined) delete next.accountHint
    else next.accountHint = hint
  }
  if (patch.platform !== undefined) {
    // 平台类型变更必须经绑定流程显式处理；此处只允许 generic <-> 合法平台 id。
    next.platform = normalizePlatform(patch.platform)
    if (next.platform === GENERIC_PLATFORM && patch.health === undefined) {
      next.health = 'unknown'
    }
  }
  if (patch.boundPackageId !== undefined) {
    const bound = patch.boundPackageId.trim()
    if (bound === '') delete next.boundPackageId
    else if (!/^[a-z][a-z0-9-]{0,63}$/.test(bound)) {
      throw new GinkoError('INVALID_INPUT', `非法 boundPackageId：${patch.boundPackageId}`)
    } else next.boundPackageId = bound
  }
  if (patch.proxy !== undefined) next.proxy = normalizeProxyConfig(patch.proxy)
  if (patch.userAgent !== undefined) {
    const ua = normalizeUserAgent(patch.userAgent)
    if (ua === undefined) delete next.userAgent
    else next.userAgent = ua
  }
  if (patch.health !== undefined) {
    if (!SESSION_HEALTH_VALUES.includes(patch.health)) {
      throw new GinkoError('INVALID_INPUT', `未知健康状态：${patch.health}`)
    }
    assertHealthTransition(next.health, patch.health)
    next.health = patch.health
  }
  if (patch.healthCheckedAt !== undefined) next.healthCheckedAt = patch.healthCheckedAt
  if (patch.identityFingerprint !== undefined) {
    next.identityFingerprint = patch.identityFingerprint
  }
  if (patch.identityEpoch !== undefined) {
    if (!Number.isInteger(patch.identityEpoch) || patch.identityEpoch < 0) {
      throw new GinkoError('INVALID_INPUT', 'identityEpoch 必须是非负整数')
    }
    if (patch.identityEpoch < session.identityEpoch) {
      throw new GinkoError(
        'INVALID_INPUT',
        `identityEpoch 必须单调不减（当前 ${session.identityEpoch}，传入 ${patch.identityEpoch}）`,
      )
    }
    next.identityEpoch = patch.identityEpoch
  }
  if (patch.policy !== undefined) next.policy = normalizeSessionPolicy(patch.policy)
  if (patch.lastUsedAt !== undefined) next.lastUsedAt = patch.lastUsedAt
  if (patch.pinned !== undefined) {
    if (typeof patch.pinned !== 'boolean') {
      throw new GinkoError('INVALID_INPUT', 'pinned 必须是布尔值')
    }
    next.pinned = patch.pinned
  }
  if (patch.position !== undefined) {
    next.position = assertNonNegativePosition(patch.position)
  }
  return next
}

/**
 * 壳层 / 切换器 / 托盘统一的会话展示排序：
 * 固定组置顶，各组内按自定义 `position` 升序，兜底 `createdAt` 升序 + `id` 字典序。
 */
export function sortSessionsForDisplay<T extends Pick<Session, 'pinned' | 'position' | 'createdAt' | 'id'>>(
  sessions: readonly T[],
): T[] {
  return [...sessions].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      a.position - b.position ||
      a.createdAt - b.createdAt ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
}

// ── 行 <-> 领域对象映射 ────────────────────────────────────────────────────

function parseJsonField<T>(raw: string, field: string): T {
  try {
    return JSON.parse(raw) as T
  } catch (error) {
    throw new GinkoError('STAGE_UNAVAILABLE', `browser.db 字段 ${field} 不是合法 JSON`, {
      cause: error instanceof Error ? error.message : String(error),
    })
  }
}

function assertSessionHealth(value: string): SessionHealth {
  if (!SESSION_HEALTH_VALUES.includes(value as SessionHealth)) {
    throw new GinkoError('STAGE_UNAVAILABLE', `browser.db 中出现未知 health：${value}`)
  }
  return value as SessionHealth
}

/** 行 → 领域对象（读库时做完整性校验，不静默容错）。 */
export function sessionFromRow(row: SessionRow): Session {
  const session: Session = {
    id: row.id,
    name: row.name,
    color: assertSessionColor(row.color),
    platform: row.platform,
    proxy: normalizeProxyConfig(parseJsonField<unknown>(row.proxy_json, 'proxy_json')),
    partitionKey: row.partition_key,
    storagePath: row.storage_path,
    health: assertSessionHealth(row.health),
    identityFingerprint: row.identity_fingerprint ?? 'generic',
    identityEpoch: row.identity_epoch,
    policy: normalizeSessionPolicy(parseJsonField<unknown>(row.policy_json, 'policy_json')),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    pinned: row.pinned === 1,
    position: row.position,
  }
  if (row.account_hint !== null) session.accountHint = row.account_hint
  if (row.bound_package_id !== null) session.boundPackageId = row.bound_package_id
  if (row.user_agent !== null) session.userAgent = row.user_agent
  if (row.health_checked_at !== null) session.healthCheckedAt = row.health_checked_at
  if (session.partitionKey !== partitionKeyForSession(session.id)) {
    throw new GinkoError('STAGE_UNAVAILABLE', 'browser.db 中 partition_key 与 sessionId 不一致', {
      sessionId: session.id,
    })
  }
  return session
}

/** 领域对象 → 行（写库用）。`last_active_tab_url` 由会话表单独维护。 */
export function sessionToRow(session: Session, lastActiveTabUrl: string | null = null): SessionRow {
  return {
    id: session.id,
    name: session.name,
    color: session.color,
    account_hint: session.accountHint ?? null,
    platform: session.platform,
    bound_package_id: session.boundPackageId ?? null,
    proxy_json: JSON.stringify(session.proxy),
    user_agent: session.userAgent ?? null,
    partition_key: session.partitionKey,
    storage_path: session.storagePath,
    health: session.health,
    health_checked_at: session.healthCheckedAt ?? null,
    identity_epoch: session.identityEpoch,
    identity_fingerprint: session.identityFingerprint,
    policy_json: JSON.stringify(session.policy),
    last_active_tab_url: lastActiveTabUrl,
    created_at: session.createdAt,
    last_used_at: session.lastUsedAt,
    pinned: session.pinned ? 1 : 0,
    position: session.position,
  }
}
