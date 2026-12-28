/**
 * 插件商店多签名订阅源配置管理（`app_settings['pkg.feeds']`，`0033` §2.1）。
 *
 * - 始终保证内置 `official-public` 源存在（`trustMode: 'official'`、`builtin: true`）；
 * - `trustMode: 'custom-key'` 强制校验 Ed25519 SPKI PEM 且严禁覆盖内置官方 `keyId`；
 * - 持久化与对外快照绝不含明文 Token，仅附 `hasAuthToken: boolean`。
 */
import { createPublicKey, randomBytes } from 'node:crypto'
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import {
  OFFICIAL_PUBLIC_FEED_ID,
  PACKAGE_FEED_TRUST_MODES,
  type PackageFeedAddInput,
  type PackageFeedConfig,
  type PackageFeedCustomTrustRoot,
  type PackageFeedTrustMode,
  type PackageFeedUpdateInput,
} from '@ginko/desktop-contracts'
import { hasFeedAuthToken } from './feed-tokens'
import { trimTrailingSlash } from './store-helpers'
import { OFFICIAL_PACKAGE_TRUST_ROOTS, type PackageTrustRoots } from './trust-roots'
import { isRecord } from './utils'

export const PKG_FEEDS_SETTING_KEY = 'pkg.feeds'
export const OFFICIAL_PUBLIC_FEED_NAME = '官方公开源'

const FEED_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/
const TRUST_MODE_SET: ReadonlySet<string> = new Set(PACKAGE_FEED_TRUST_MODES)
const MAX_FEED_NAME_CHARS = 80
const MAX_KEY_ID_CHARS = 128

type OptionalSettingsStore = {
  getSetting?: (key: string) => unknown
  setSetting?: (key: string, value: unknown, updatedAt?: number) => void
}

function readSettingsStore(ctx: Context): OptionalSettingsStore | undefined {
  return (ctx.core as { store?: OptionalSettingsStore } | undefined)?.store
}

export function createDefaultOfficialPublicFeed(defaultRegistryUrl: string): PackageFeedConfig {
  return {
    id: OFFICIAL_PUBLIC_FEED_ID,
    name: OFFICIAL_PUBLIC_FEED_NAME,
    url: trimTrailingSlash(defaultRegistryUrl),
    enabled: true,
    trustMode: 'official',
    builtin: true,
  }
}

/** 规范化并严格校验订阅源 URL：只允许 `https://` 或本机回环 `http://`，禁含账密、query 或 hash。 */
export function normalizeFeedUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new GinkoError('INVALID_INPUT', '订阅源 URL 不能为空')
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new GinkoError('INVALID_INPUT', `订阅源 URL 不可解析：${rawUrl}`)
  }
  const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new GinkoError('INVALID_INPUT', `订阅源 URL 必须使用 https://（仅本机回环允许 http://）：${rawUrl}`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new GinkoError('INVALID_INPUT', '订阅源 URL 禁止内嵌用户名或密码，请使用访问令牌配置')
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new GinkoError('INVALID_INPUT', '订阅源 URL 不应包含查询参数或锚点')
  }
  return trimTrailingSlash(parsed.toString())
}

function normalizeFeedName(rawName: string): string {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (name.length === 0 || [...name].length > MAX_FEED_NAME_CHARS) {
    throw new GinkoError('INVALID_INPUT', `订阅源名称必须为 1–${MAX_FEED_NAME_CHARS} 字符`)
  }
  return name
}

function normalizeTrustMode(raw: unknown): PackageFeedTrustMode {
  if (typeof raw !== 'string' || !TRUST_MODE_SET.has(raw)) {
    throw new GinkoError('INVALID_INPUT', `订阅源 trustMode 必须为 ${PACKAGE_FEED_TRUST_MODES.join(' 或 ')}`)
  }
  return raw as PackageFeedTrustMode
}

/** 校验自定义源专属 Ed25519 公钥信任根，严禁覆盖内置官方 `keyId`。 */
export function validateCustomTrustRoot(
  raw: unknown,
  officialTrustRoots: PackageTrustRoots = OFFICIAL_PACKAGE_TRUST_ROOTS,
): PackageFeedCustomTrustRoot {
  if (!isRecord(raw)) {
    throw new GinkoError('INVALID_INPUT', '自定义信任模式（custom-key）必须提供 customTrustRoot')
  }
  const keyId = typeof raw['keyId'] === 'string' ? raw['keyId'].trim() : ''
  const publicKeyPem = typeof raw['publicKeyPem'] === 'string' ? raw['publicKeyPem'].trim() : ''
  if (keyId.length === 0 || keyId.length > MAX_KEY_ID_CHARS || /[\0\r\n]/.test(keyId)) {
    throw new GinkoError('INVALID_INPUT', 'customTrustRoot.keyId 必须是非空字符串')
  }
  if (Object.hasOwn(OFFICIAL_PACKAGE_TRUST_ROOTS, keyId) || Object.hasOwn(officialTrustRoots, keyId)) {
    throw new GinkoError('INVALID_INPUT', `自定义订阅源禁止覆盖内置官方签名密钥 ID：${keyId}`, {
      packageCode: 'RESERVED_KEY_ID',
      keyId,
    })
  }
  let keyType: string | undefined
  try {
    keyType = createPublicKey(publicKeyPem).asymmetricKeyType
  } catch {
    keyType = undefined
  }
  if (keyType !== 'ed25519') {
    throw new GinkoError('INVALID_INPUT', `自定义信任根公钥 ${keyId} 必须是合法 Ed25519 SPKI PEM`, {
      packageCode: 'INVALID_PUBLIC_KEY',
      keyId,
    })
  }
  return { keyId, publicKeyPem }
}

/** 解析某个订阅源生效的验签公钥环（`official` 仅用官方根，`custom-key` 仅用该源专属公钥）。 */
export function resolveTrustRootsForFeed(
  feed: PackageFeedConfig,
  officialTrustRoots: PackageTrustRoots,
): PackageTrustRoots {
  if (feed.trustMode === 'official') return officialTrustRoots
  if (feed.customTrustRoot === undefined) {
    throw new GinkoError('PACKAGE_INVALID', `自定义订阅源 ${feed.id} 缺少专属签名公钥`, {
      packageCode: 'UNKNOWN_KEY_ID',
      feedId: feed.id,
    })
  }
  const validated = validateCustomTrustRoot(feed.customTrustRoot, officialTrustRoots)
  return Object.freeze({ [validated.keyId]: validated.publicKeyPem })
}

function stripRuntimeOnlyFields(feed: PackageFeedConfig): PackageFeedConfig {
  return {
    id: feed.id,
    name: feed.name,
    url: trimTrailingSlash(feed.url),
    enabled: feed.enabled,
    trustMode: feed.trustMode,
    ...(feed.customTrustRoot === undefined ? {} : { customTrustRoot: { ...feed.customTrustRoot } }),
    ...(feed.builtin === true ? { builtin: true } : {}),
  }
}

function withTokenFlag(ctx: Context, feed: PackageFeedConfig): PackageFeedConfig {
  return {
    ...stripRuntimeOnlyFields(feed),
    hasAuthToken: hasFeedAuthToken(ctx, feed.id),
  }
}

function parseStoredFeed(raw: unknown, officialTrustRoots: PackageTrustRoots): PackageFeedConfig | null {
  if (!isRecord(raw)) return null
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
  if (!FEED_ID_PATTERN.test(id)) return null
  try {
    const name = normalizeFeedName(String(raw['name'] ?? ''))
    const url = normalizeFeedUrl(String(raw['url'] ?? ''))
    const enabled = raw['enabled'] !== false
    const isOfficialBuiltin = id === OFFICIAL_PUBLIC_FEED_ID
    const trustMode: PackageFeedTrustMode = isOfficialBuiltin ? 'official' : normalizeTrustMode(raw['trustMode'])
    const customTrustRoot =
      trustMode === 'custom-key' ? validateCustomTrustRoot(raw['customTrustRoot'], officialTrustRoots) : undefined
    return {
      id,
      name,
      url,
      enabled,
      trustMode,
      ...(customTrustRoot === undefined ? {} : { customTrustRoot }),
      ...(isOfficialBuiltin ? { builtin: true } : {}),
    }
  } catch {
    return null
  }
}

/** 读取全部订阅源配置（始终确保内置 `official-public` 在首位，并计算 `hasAuthToken`）。 */
export function loadConfiguredFeeds(
  ctx: Context,
  defaultRegistryUrl: string,
  officialTrustRoots: PackageTrustRoots = OFFICIAL_PACKAGE_TRUST_ROOTS,
): PackageFeedConfig[] {
  const store = readSettingsStore(ctx)
  const raw = store?.getSetting?.(PKG_FEEDS_SETTING_KEY)
  const fallbackOfficial = createDefaultOfficialPublicFeed(defaultRegistryUrl)
  if (!Array.isArray(raw) || raw.length === 0) {
    return [withTokenFlag(ctx, fallbackOfficial)]
  }

  let officialFeed: PackageFeedConfig | undefined
  const others: PackageFeedConfig[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const parsed = parseStoredFeed(item, officialTrustRoots)
    if (parsed === null || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    if (parsed.id === OFFICIAL_PUBLIC_FEED_ID) {
      officialFeed = { ...parsed, trustMode: 'official', builtin: true }
    } else {
      others.push(parsed)
    }
  }
  const resolvedOfficial = officialFeed ?? fallbackOfficial
  return [resolvedOfficial, ...others].map((feed) => withTokenFlag(ctx, feed))
}

/** 将订阅源元数据持久化至 `app_settings['pkg.feeds']`（绝不写任何 Token）。 */
export function saveConfiguredFeeds(ctx: Context, feeds: readonly PackageFeedConfig[]): void {
  const store = readSettingsStore(ctx)
  if (store?.setSetting === undefined) return
  const sanitized = feeds.map((feed) => stripRuntimeOnlyFields(feed))
  store.setSetting(PKG_FEEDS_SETTING_KEY, sanitized, ctx.core.clock.now())
}

/** 校验并构造新增订阅源记录（尚未写盘）。 */
export function buildNewFeedConfig(
  input: PackageFeedAddInput,
  existing: readonly PackageFeedConfig[],
  officialTrustRoots: PackageTrustRoots,
): PackageFeedConfig {
  const existingIds = new Set(existing.map((f) => f.id))
  let id: string
  if (input.id !== undefined && input.id.trim() !== '') {
    id = input.id.trim()
    if (!FEED_ID_PATTERN.test(id)) {
      throw new GinkoError('INVALID_INPUT', `订阅源 id 非法：${id}`)
    }
    if (id === OFFICIAL_PUBLIC_FEED_ID || existingIds.has(id)) {
      throw new GinkoError('INVALID_INPUT', `订阅源 id 已存在或受保留：${id}`)
    }
  } else {
    do {
      id = `feed-${randomBytes(4).toString('hex')}`
    } while (existingIds.has(id))
  }

  const name = normalizeFeedName(input.name)
  const url = normalizeFeedUrl(input.url)
  const trustMode = normalizeTrustMode(input.trustMode)
  let customTrustRoot: PackageFeedCustomTrustRoot | undefined
  if (trustMode === 'custom-key') {
    customTrustRoot = validateCustomTrustRoot(input.customTrustRoot, officialTrustRoots)
  } else if (input.customTrustRoot !== undefined) {
    throw new GinkoError('INVALID_INPUT', 'official 信任模式不得配置 customTrustRoot')
  }

  return {
    id,
    name,
    url,
    enabled: input.enabled !== false,
    trustMode,
    ...(customTrustRoot === undefined ? {} : { customTrustRoot }),
  }
}

/** 校验并应用订阅源局部更新（尚未写盘）。 */
export function applyFeedPatch(
  target: PackageFeedConfig,
  patch: PackageFeedUpdateInput['patch'],
  officialTrustRoots: PackageTrustRoots,
): PackageFeedConfig {
  const isBuiltinOfficial = target.id === OFFICIAL_PUBLIC_FEED_ID || target.builtin === true
  const name = patch.name !== undefined ? normalizeFeedName(patch.name) : target.name
  const url = patch.url !== undefined ? normalizeFeedUrl(patch.url) : target.url
  const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : target.enabled

  const nextTrustMode = patch.trustMode !== undefined ? normalizeTrustMode(patch.trustMode) : target.trustMode
  if (isBuiltinOfficial && nextTrustMode !== 'official') {
    throw new GinkoError('INVALID_INPUT', '内置官方公开源必须保持 official 信任模式')
  }

  let customTrustRoot: PackageFeedCustomTrustRoot | undefined
  if (nextTrustMode === 'custom-key') {
    const rawRoot = patch.customTrustRoot === undefined ? target.customTrustRoot : patch.customTrustRoot
    if (rawRoot === null || rawRoot === undefined) {
      throw new GinkoError('INVALID_INPUT', 'custom-key 订阅源必须配置有效的 customTrustRoot')
    }
    customTrustRoot = validateCustomTrustRoot(rawRoot, officialTrustRoots)
  } else {
    if (patch.customTrustRoot !== undefined && patch.customTrustRoot !== null) {
      throw new GinkoError('INVALID_INPUT', 'official 信任模式不得配置 customTrustRoot')
    }
    customTrustRoot = undefined
  }

  return {
    id: target.id,
    name,
    url,
    enabled,
    trustMode: nextTrustMode,
    ...(customTrustRoot === undefined ? {} : { customTrustRoot }),
    ...(isBuiltinOfficial ? { builtin: true } : {}),
  }
}
