/**
 * 官方插件商店多源订阅管理、安全 HTTP 拉取、`safeStorage` 令牌加密、目录严格校验与多源合并（v0.6.0 合并模块）。
 *
 * 合并原 `feeds.ts`、`feed-fetch.ts`、`feed-merge.ts`、`feed-tokens.ts`、`catalog-validation.ts`、`catalog-fields.ts`：
 * - **仅官方第一方信任根**：公开 + 私有官方分桶（`trustMode: 'official'`），彻底移除第三方 `custom-key`；
 * - 私有源支持 `safeStorage` 加密 Bearer Token，同源鉴权防重定向泄露；
 * - 严格解析 `hasCompanion`、`extendsPackage`、`hasNativeRuntimes`，分类缺省 `'tools'`（零电商默认）。
 */
import { randomBytes } from 'node:crypto'
import { GinkoError } from '@ginko/browser-core'
import {
  isValidPackageId,
  OFFICIAL_PUBLIC_FEED_ID,
  PACKAGE_ACCESS_MODES,
  PACKAGE_ACCENTS,
  PACKAGE_CATEGORIES,
  PACKAGE_FEED_TRUST_MODES,
  PACKAGE_SEMVER_PATTERN,
  type PackageAccess,
  type PackageAccent,
  type PackageCategory,
  type PackageFeedAddInput,
  type PackageFeedConfig,
  type PackageFeedTrustMode,
  type PackageFeedUpdateInput,
  type PlatformPackageAuthor,
  type StoreCatalog,
  type StorePackageEntry,
  type StorePackageRiskSummary,
  type StoreRevokedEntry,
  type StoreVersionEntry,
} from '@ginko/desktop-contracts'
import type { Context } from '../../bedrock/api'
import { isRecord, MAX_ARCHIVE_BYTES } from './verify-archive'

export const PKG_FEEDS_SETTING_KEY = 'pkg.feeds'
export const PKG_FEED_TOKEN_SETTING_PREFIX = 'pkg.feedToken.'
export const OFFICIAL_PUBLIC_FEED_NAME = '官方公开源'
export const MAX_STORE_REDIRECTS = 5

const FETCH_TIMEOUT_MS = 15_000
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const FEED_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/
const TRUST_MODE_SET: ReadonlySet<string> = new Set(PACKAGE_FEED_TRUST_MODES)
const ACCESS_SET: ReadonlySet<string> = new Set(PACKAGE_ACCESS_MODES)
const ACCENT_SET: ReadonlySet<string> = new Set(PACKAGE_ACCENTS)
const CATEGORY_SET: ReadonlySet<string> = new Set(PACKAGE_CATEGORIES)
const AUTHOR_FIELDS: ReadonlySet<string> = new Set(['id', 'name', 'contact', 'url'])
const AUTHOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const MAX_FEED_NAME_CHARS = 80
const MAX_FEED_TOKEN_CHARS = 4_096

export function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

// ── 订阅源安全 HTTP 请求 ──────────────────────────────────────────────────

export type StoreFetchInit = {
  headers?: Record<string, string>
  signal?: AbortSignal
  redirect?: 'follow' | 'manual' | 'error'
}

export type StoreFetchResponse = {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
  body?: ReadableStream<Uint8Array> | null
}

export type StoreFetchFn = (url: string, init?: StoreFetchInit) => Promise<StoreFetchResponse>

export type StoreFetchOptions = {
  authToken?: string
  maxRedirects?: number
  crossOriginRedirectPolicy?: 'strip' | 'reject'
  timeoutMs?: number
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function buildRequestHeaders(base: Record<string, string>, authToken: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (key.toLowerCase() === 'authorization') continue
    out[key] = value
  }
  if (authToken !== undefined) out['Authorization'] = `Bearer ${authToken}`
  return out
}

/**
 * 带超时与显式重定向防护的商店请求：
 * - 强制 `redirect: 'manual'`，显式处理 ≤5 跳；
 * - `Authorization: Bearer ...` 仅附带于初始同源请求，跨域跳转严格剥离（或按策略拒止）且后续跳永不重附；
 * - 拒绝非 `https:`（回环 `http:` 除外）与 `https: -> http:` 协议降级。
 */
export async function fetchWithTimeout(
  fetchImpl: StoreFetchFn,
  url: string,
  headers: Record<string, string>,
  options: StoreFetchOptions = {},
): Promise<StoreFetchResponse> {
  const maxRedirects = options.maxRedirects ?? MAX_STORE_REDIRECTS
  const crossOriginPolicy = options.crossOriginRedirectPolicy ?? 'strip'
  let currentParsed: URL
  try {
    currentParsed = new URL(url)
  } catch {
    throw new GinkoError('INVALID_INPUT', `订阅源请求 URL 非法：${url}`)
  }
  const initialAllowedScheme =
    currentParsed.protocol === 'https:' ||
    (currentParsed.protocol === 'http:' && isLoopbackHost(currentParsed.hostname))
  if (!initialAllowedScheme) {
    throw new GinkoError('PACKAGE_INVALID', `订阅源请求必须使用 https://（仅本机回环允许 http://）：${url}`, {
      packageCode: 'INSECURE_URL',
    })
  }
  const initialOrigin = currentParsed.origin
  let authActive = options.authToken !== undefined && options.authToken.length > 0

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? FETCH_TIMEOUT_MS)
  timer.unref?.()
  try {
    for (let hop = 0; ; hop += 1) {
      const reqHeaders = buildRequestHeaders(headers, authActive ? options.authToken : undefined)
      const resp = await fetchImpl(currentParsed.toString(), {
        headers: reqHeaders,
        signal: controller.signal,
        redirect: 'manual',
      })
      if (!REDIRECT_STATUSES.has(resp.status)) return resp

      if (hop >= maxRedirects) {
        throw new GinkoError('PACKAGE_INVALID', `订阅源请求重定向次数超过上限（最多 ${maxRedirects} 跳）`, {
          packageCode: 'TOO_MANY_REDIRECTS',
        })
      }
      const location = resp.headers.get('location')
      if (location === null || location.trim() === '') {
        throw new GinkoError('PACKAGE_INVALID', '订阅源重定向响应缺少 Location 头', {
          packageCode: 'INVALID_REDIRECT',
        })
      }
      let nextParsed: URL
      try {
        nextParsed = new URL(location, currentParsed)
      } catch {
        throw new GinkoError('PACKAGE_INVALID', '订阅源重定向目标 URL 不可解析', {
          packageCode: 'INVALID_REDIRECT',
        })
      }
      const allowedScheme =
        nextParsed.protocol === 'https:' || (nextParsed.protocol === 'http:' && isLoopbackHost(nextParsed.hostname))
      if (!allowedScheme || (currentParsed.protocol === 'https:' && nextParsed.protocol !== 'https:')) {
        throw new GinkoError('PACKAGE_INVALID', '订阅源重定向目标协议不安全，已拒绝', {
          packageCode: 'INSECURE_REDIRECT',
        })
      }
      if (nextParsed.origin !== initialOrigin) {
        if (authActive && crossOriginPolicy === 'reject') {
          throw new GinkoError('PACKAGE_INVALID', '鉴权订阅源请求禁止跨域重定向', {
            packageCode: 'CROSS_ORIGIN_REDIRECT',
          })
        }
        authActive = false
      }
      currentParsed = nextParsed
    }
  } finally {
    clearTimeout(timer)
  }
}

// ── safeStorage 加密凭据存储 ──────────────────────────────────────────────

export type FeedSafeStoragePort = {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plainText: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
}

type OptionalSettingsStore = {
  getSetting?: (key: string) => unknown
  setSetting?: (key: string, value: unknown, updatedAt?: number) => void
  deleteSetting?: (key: string) => void
}

function readSettingsStore(ctx: Context): OptionalSettingsStore | undefined {
  return (ctx.core as { store?: OptionalSettingsStore } | undefined)?.store
}

function safeStorageUnavailableError(action: '保存' | '读取'): GinkoError {
  return new GinkoError(
    'STAGE_UNAVAILABLE',
    `系统钥匙串不可用（safeStorage 不可用），拒绝明文${action}订阅源访问令牌`,
    { reason: 'safe_storage_unavailable' },
  )
}

const UNAVAILABLE_SAFE_STORAGE: FeedSafeStoragePort = {
  isAsyncEncryptionAvailable: async () => false,
  encryptStringAsync: async () => {
    throw safeStorageUnavailableError('保存')
  },
  decryptStringAsync: async () => {
    throw safeStorageUnavailableError('读取')
  },
}

export function feedTokenSettingKey(feedId: string): string {
  return `${PKG_FEED_TOKEN_SETTING_PREFIX}${feedId}`
}

async function resolveSafeStoragePort(port?: FeedSafeStoragePort): Promise<FeedSafeStoragePort> {
  if (port !== undefined) return port
  try {
    const electronMod = (await import('electron')) as { safeStorage?: Partial<FeedSafeStoragePort> }
    const ss = electronMod.safeStorage
    if (
      ss !== undefined &&
      typeof ss.isAsyncEncryptionAvailable === 'function' &&
      typeof ss.encryptStringAsync === 'function' &&
      typeof ss.decryptStringAsync === 'function'
    ) {
      return {
        isAsyncEncryptionAvailable: () => ss.isAsyncEncryptionAvailable!(),
        encryptStringAsync: (plain) => ss.encryptStringAsync!(plain),
        decryptStringAsync: (buf) => ss.decryptStringAsync!(buf),
      }
    }
  } catch {
    // 非 Electron 环境下 fail-closed 视为不可用
  }
  return UNAVAILABLE_SAFE_STORAGE
}

function normalizeAuthToken(raw: string): string {
  const token = raw.trim()
  if (token.length === 0 || token.length > MAX_FEED_TOKEN_CHARS || /[\0\r\n]/.test(token)) {
    throw new GinkoError('INVALID_INPUT', '订阅源访问令牌格式非法（须为 1–4096 字符且不含换行或控制字符）')
  }
  return token
}

export function hasFeedAuthToken(ctx: Context, feedId: string): boolean {
  const raw = readSettingsStore(ctx)?.getSetting?.(feedTokenSettingKey(feedId))
  return typeof raw === 'string' && raw.length > 0
}

export async function writeFeedAuthToken(
  ctx: Context,
  feedId: string,
  rawToken: string,
  port?: FeedSafeStoragePort,
): Promise<void> {
  const token = normalizeAuthToken(rawToken)
  const store = readSettingsStore(ctx)
  if (store?.setSetting === undefined) {
    throw new GinkoError('STAGE_UNAVAILABLE', '当前环境未挂载设置存储，无法保存订阅源访问令牌')
  }
  const safeStorage = await resolveSafeStoragePort(port)
  let available = false
  try {
    available = await safeStorage.isAsyncEncryptionAvailable()
  } catch {
    available = false
  }
  if (!available) throw safeStorageUnavailableError('保存')
  let encrypted: Buffer
  try {
    encrypted = await safeStorage.encryptStringAsync(token)
  } catch {
    throw safeStorageUnavailableError('保存')
  }
  store.setSetting(feedTokenSettingKey(feedId), encrypted.toString('base64'), ctx.core.clock.now())
}

export async function readFeedAuthToken(
  ctx: Context,
  feedId: string,
  port?: FeedSafeStoragePort,
): Promise<string | undefined> {
  const store = readSettingsStore(ctx)
  const raw = store?.getSetting?.(feedTokenSettingKey(feedId))
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  const safeStorage = await resolveSafeStoragePort(port)
  let available = false
  try {
    available = await safeStorage.isAsyncEncryptionAvailable()
  } catch {
    available = false
  }
  if (!available) throw safeStorageUnavailableError('读取')
  try {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(raw, 'base64'))
    const normalized = normalizeAuthToken(result)
    if (shouldReEncrypt && store?.setSetting !== undefined) {
      try {
        const reEncrypted = await safeStorage.encryptStringAsync(normalized)
        store.setSetting(feedTokenSettingKey(feedId), reEncrypted.toString('base64'), ctx.core.clock.now())
      } catch {
        // 重加密失败不阻断本次已成功解密的请求
      }
    }
    return normalized
  } catch (error) {
    if (error instanceof GinkoError && error.code === 'STAGE_UNAVAILABLE') throw error
    throw new GinkoError('PACKAGE_INVALID', `订阅源 ${feedId} 的访问令牌解密失败，请重新配置`, {
      packageCode: 'FEED_TOKEN_DECRYPT_FAILED',
      feedId,
    })
  }
}

export function deleteFeedAuthToken(ctx: Context, feedId: string): void {
  const store = readSettingsStore(ctx)
  if (store === undefined) return
  const key = feedTokenSettingKey(feedId)
  if (typeof store.deleteSetting === 'function') store.deleteSetting(key)
  else store.setSetting?.(key, null, ctx.core.clock.now())
}

// ── 官方订阅源配置管理（仅 `trustMode: 'official'`）──────────────────────────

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
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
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

function normalizeOfficialTrustMode(raw: unknown): PackageFeedTrustMode {
  if (raw === undefined) return 'official'
  if (typeof raw !== 'string' || !TRUST_MODE_SET.has(raw)) {
    throw new GinkoError('INVALID_INPUT', `仅支持官方签名订阅源（trustMode 必须为 official）`)
  }
  return 'official'
}

function stripRuntimeOnlyFields(feed: PackageFeedConfig): PackageFeedConfig {
  return {
    id: feed.id,
    name: feed.name,
    url: trimTrailingSlash(feed.url),
    enabled: feed.enabled,
    trustMode: 'official',
    ...(feed.builtin === true ? { builtin: true } : {}),
  }
}

function withTokenFlag(ctx: Context, feed: PackageFeedConfig): PackageFeedConfig {
  return { ...stripRuntimeOnlyFields(feed), hasAuthToken: hasFeedAuthToken(ctx, feed.id) }
}

function parseStoredFeed(raw: unknown): PackageFeedConfig | null {
  if (!isRecord(raw)) return null
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
  if (!FEED_ID_PATTERN.test(id)) return null
  // 历史升级兼容：已退役的 custom-key 源在加载时直接忽略（绝不放行未受官方信任的第三方源）
  if (raw['trustMode'] !== undefined && raw['trustMode'] !== 'official') return null
  try {
    const name = normalizeFeedName(String(raw['name'] ?? ''))
    const url = normalizeFeedUrl(String(raw['url'] ?? ''))
    const enabled = raw['enabled'] !== false
    const isOfficialBuiltin = id === OFFICIAL_PUBLIC_FEED_ID
    return {
      id,
      name,
      url,
      enabled,
      trustMode: 'official',
      ...(isOfficialBuiltin ? { builtin: true } : {}),
    }
  } catch {
    return null
  }
}

export function loadConfiguredFeeds(ctx: Context, defaultRegistryUrl: string): PackageFeedConfig[] {
  const raw = readSettingsStore(ctx)?.getSetting?.(PKG_FEEDS_SETTING_KEY)
  const fallbackOfficial = createDefaultOfficialPublicFeed(defaultRegistryUrl)
  if (!Array.isArray(raw) || raw.length === 0) {
    return [withTokenFlag(ctx, fallbackOfficial)]
  }

  let officialFeed: PackageFeedConfig | undefined
  const others: PackageFeedConfig[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const parsed = parseStoredFeed(item)
    if (parsed === null || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    if (parsed.id === OFFICIAL_PUBLIC_FEED_ID) {
      officialFeed = { ...parsed, trustMode: 'official', builtin: true }
    } else {
      others.push(parsed)
    }
  }
  return [officialFeed ?? fallbackOfficial, ...others].map((feed) => withTokenFlag(ctx, feed))
}

export function saveConfiguredFeeds(ctx: Context, feeds: readonly PackageFeedConfig[]): void {
  const store = readSettingsStore(ctx)
  if (store?.setSetting === undefined) return
  store.setSetting(
    PKG_FEEDS_SETTING_KEY,
    feeds.map((feed) => stripRuntimeOnlyFields(feed)),
    ctx.core.clock.now(),
  )
}

export function buildNewFeedConfig(
  input: PackageFeedAddInput,
  existing: readonly PackageFeedConfig[],
): PackageFeedConfig {
  const existingIds = new Set(existing.map((f) => f.id))
  let id: string
  if (input.id !== undefined && input.id.trim() !== '') {
    id = input.id.trim()
    if (!FEED_ID_PATTERN.test(id)) throw new GinkoError('INVALID_INPUT', `订阅源 id 非法：${id}`)
    if (id === OFFICIAL_PUBLIC_FEED_ID || existingIds.has(id)) {
      throw new GinkoError('INVALID_INPUT', `订阅源 id 已存在或受保留：${id}`)
    }
  } else {
    do {
      id = `feed-${randomBytes(4).toString('hex')}`
    } while (existingIds.has(id))
  }
  return {
    id,
    name: normalizeFeedName(input.name),
    url: normalizeFeedUrl(input.url),
    enabled: input.enabled !== false,
    trustMode: normalizeOfficialTrustMode(input.trustMode),
  }
}

export function applyFeedPatch(target: PackageFeedConfig, patch: PackageFeedUpdateInput['patch']): PackageFeedConfig {
  const isBuiltinOfficial = target.id === OFFICIAL_PUBLIC_FEED_ID || target.builtin === true
  const name = patch.name !== undefined ? normalizeFeedName(patch.name) : target.name
  const url = patch.url !== undefined ? normalizeFeedUrl(patch.url) : target.url
  const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : target.enabled
  const trustMode = normalizeOfficialTrustMode(patch.trustMode)
  return {
    id: target.id,
    name,
    url,
    enabled,
    trustMode,
    ...(isBuiltinOfficial ? { builtin: true } : {}),
  }
}

// ── 商店目录（catalog.json）严格校验与多源合并 ────────────────────────────

export class CatalogValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CatalogValidationError'
  }
}

function failCatalog(message: string): never {
  throw new CatalogValidationError(message)
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') failCatalog(`${field} 必须是非空字符串`)
  return value
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    failCatalog(`${field} 必须是字符串数组`)
  }
  return [...value]
}

export function assertSafeRelativeAssetPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') failCatalog(`${field} 必须是非空相对路径`)
  if (
    value.startsWith('/') ||
    value.includes('://') ||
    value.includes('\\') ||
    value.includes('\0') ||
    value.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    failCatalog(`${field} 含非法路径或跨源 URL：${value}`)
  }
  return value
}

export function parseStoreCatalog(raw: unknown): StoreCatalog {
  if (!isRecord(raw)) failCatalog('catalog.json 顶层必须是对象')
  if (raw['schemaVersion'] !== 1) failCatalog('catalog.schemaVersion 必须为 1')
  const seq = raw['seq']
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) failCatalog('catalog.seq 必须是非负整数')
  const publishedAt = requireNonEmptyString(raw['publishedAt'], 'catalog.publishedAt')
  const rawPackages = raw['packages']
  if (!Array.isArray(rawPackages)) failCatalog('catalog.packages 必须是数组')

  const seenIds = new Set<string>()
  const packages: StorePackageEntry[] = []
  for (const [index, entry] of rawPackages.entries()) {
    const parsed = parseStorePackageEntry(entry, `packages[${index}]`)
    if (seenIds.has(parsed.id)) failCatalog(`catalog 含重复包 id：${parsed.id}`)
    seenIds.add(parsed.id)
    packages.push(parsed)
  }

  let revoked: StoreRevokedEntry[] | undefined
  if (raw['revoked'] !== undefined) {
    if (!Array.isArray(raw['revoked'])) failCatalog('catalog.revoked 必须是数组')
    revoked = []
    const seenRevokedKeys = new Set<string>()
    for (const [index, item] of raw['revoked'].entries()) {
      const parsed = parseStoreRevokedEntry(item, `revoked[${index}]`)
      const key = `${parsed.id}@${parsed.version ?? '*'}`
      if (seenRevokedKeys.has(key)) failCatalog(`catalog.revoked 含重复吊销项：${key}`)
      seenRevokedKeys.add(key)
      revoked.push(parsed)
    }
  }

  return {
    schemaVersion: 1,
    seq,
    publishedAt,
    packages,
    ...(revoked === undefined ? {} : { revoked }),
  }
}

function parseStoreRevokedEntry(raw: unknown, where: string): StoreRevokedEntry {
  if (!isRecord(raw)) failCatalog(`${where} 必须是对象`)
  const id = requireNonEmptyString(raw['id'], `${where}.id`)
  if (!isValidPackageId(id)) failCatalog(`${where}.id 非法：${id}`)
  let version: string | undefined
  if (raw['version'] !== undefined) {
    if (typeof raw['version'] !== 'string' || !PACKAGE_SEMVER_PATTERN.test(raw['version'])) {
      failCatalog(`${where}.version 必须是合法 semver`)
    }
    version = raw['version']
  }
  const reason = requireNonEmptyString(raw['reason'], `${where}.reason`)
  const revokedAt = requireNonEmptyString(raw['revokedAt'], `${where}.revokedAt`)
  return { id, ...(version === undefined ? {} : { version }), reason, revokedAt }
}

function parseOptionalAuthor(raw: unknown, where: string): PlatformPackageAuthor | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) failCatalog(`${where}.author 必须是对象`)
  for (const key of Object.keys(raw)) {
    if (!AUTHOR_FIELDS.has(key)) failCatalog(`${where}.author 含未知字段：${key}`)
  }
  const id = requireNonEmptyString(raw['id'], `${where}.author.id`).trim()
  if (!AUTHOR_ID_PATTERN.test(id) || id.includes('..')) failCatalog(`${where}.author.id 非法：${id}`)
  const name = requireNonEmptyString(raw['name'], `${where}.author.name`).trim()
  if ([...name].length > 128) failCatalog(`${where}.author.name 过长`)
  let contact: string | undefined
  if (raw['contact'] !== undefined) {
    const c = requireNonEmptyString(raw['contact'], `${where}.author.contact`).trim()
    if ([...c].length > 256 || /[\0\r\n]/.test(c)) failCatalog(`${where}.author.contact 非法`)
    contact = c
  }
  let url: string | undefined
  if (raw['url'] !== undefined) {
    const u = requireNonEmptyString(raw['url'], `${where}.author.url`).trim()
    let parsed: URL
    try {
      parsed = new URL(u)
    } catch {
      failCatalog(`${where}.author.url 不可解析：${u}`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'mailto:') {
      failCatalog(`${where}.author.url 协议非法：${u}`)
    }
    url = u
  }
  return { id, name, ...(contact === undefined ? {} : { contact }), ...(url === undefined ? {} : { url }) }
}

function parseStoreDisplay(rawDisplay: unknown, where: string): StorePackageEntry['display'] {
  if (!isRecord(rawDisplay)) failCatalog(`${where}.display 必须是对象`)
  const name = requireNonEmptyString(rawDisplay['name'], `${where}.display.name`)
  const shortBadge = requireNonEmptyString(rawDisplay['shortBadge'], `${where}.display.shortBadge`)
  if ([...shortBadge].length > 4) failCatalog(`${where}.display.shortBadge 最多 4 字`)
  const rawAccent = rawDisplay['accent']
  if (typeof rawAccent !== 'string' || !ACCENT_SET.has(rawAccent)) failCatalog(`${where}.display.accent 非法`)
  const description = requireNonEmptyString(rawDisplay['description'], `${where}.display.description`)
  const rawCategory = rawDisplay['category'] ?? 'tools'
  if (typeof rawCategory !== 'string' || !CATEGORY_SET.has(rawCategory)) failCatalog(`${where}.display.category 非法`)
  const rawComingSoon = rawDisplay['comingSoon']
  if (rawComingSoon !== undefined && typeof rawComingSoon !== 'boolean') {
    failCatalog(`${where}.display.comingSoon 必须是布尔值`)
  }
  const rawPortals = rawDisplay['portals']
  if (!Array.isArray(rawPortals)) failCatalog(`${where}.display.portals 必须是数组`)
  const portals = rawPortals.map((item, idx) => {
    const pWhere = `${where}.display.portals[${idx}]`
    if (!isRecord(item)) failCatalog(`${pWhere} 必须是对象`)
    const pName = requireNonEmptyString(item['name'], `${pWhere}.name`)
    const pDesc = requireNonEmptyString(item['desc'], `${pWhere}.desc`)
    const pUrl = requireNonEmptyString(item['url'], `${pWhere}.url`)
    let parsedUrl: URL
    try {
      parsedUrl = new URL(pUrl)
    } catch {
      failCatalog(`${pWhere}.url 不可解析：${pUrl}`)
    }
    if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isLoopbackHost(parsedUrl.hostname))) {
      failCatalog(`${pWhere}.url 必须为 https://：${pUrl}`)
    }
    return { name: pName, desc: pDesc, url: pUrl }
  })
  const rawScripts = rawDisplay['scripts']
  const scripts = Array.isArray(rawScripts)
    ? rawScripts.map((item, idx) => {
        const sWhere = `${where}.display.scripts[${idx}]`
        if (!isRecord(item)) failCatalog(`${sWhere} 必须是对象`)
        return {
          name: requireNonEmptyString(item['name'], `${sWhere}.name`),
          detail: requireNonEmptyString(item['detail'], `${sWhere}.detail`),
        }
      })
    : undefined

  return {
    name,
    shortBadge,
    accent: rawAccent as PackageAccent,
    description,
    category: rawCategory as PackageCategory,
    ...(rawComingSoon === true ? { comingSoon: true } : {}),
    portals,
    ...(scripts === undefined ? {} : { scripts }),
  }
}

function parseRiskSummary(rawSummary: unknown, where: string): StorePackageRiskSummary {
  if (!isRecord(rawSummary)) failCatalog(`${where} 必须是对象`)
  const origins = requireStringArray(rawSummary['origins'], `${where}.origins`)
  const downloadHosts = requireStringArray(rawSummary['downloadHosts'] ?? [], `${where}.downloadHosts`)
  const writeActions = requireStringArray(rawSummary['writeActions'] ?? [], `${where}.writeActions`)
  if (rawSummary['hasCompanion'] !== undefined && typeof rawSummary['hasCompanion'] !== 'boolean') {
    failCatalog(`${where}.hasCompanion 必须是布尔值`)
  }
  const hasCompanion = rawSummary['hasCompanion'] === true
  let extendsPackage: string | undefined
  if (rawSummary['extendsPackage'] !== undefined) {
    const ext = requireNonEmptyString(rawSummary['extendsPackage'], `${where}.extendsPackage`)
    if (!isValidPackageId(ext)) failCatalog(`${where}.extendsPackage 非法：${ext}`)
    extendsPackage = ext
  }
  if (rawSummary['hasNativeRuntimes'] !== undefined && typeof rawSummary['hasNativeRuntimes'] !== 'boolean') {
    failCatalog(`${where}.hasNativeRuntimes 必须是布尔值`)
  }
  const hasNativeRuntimes = rawSummary['hasNativeRuntimes'] === true ? true : undefined
  return {
    origins,
    downloadHosts,
    writeActions,
    hasCompanion,
    ...(extendsPackage === undefined ? {} : { extendsPackage }),
    ...(hasNativeRuntimes === undefined ? {} : { hasNativeRuntimes }),
  }
}

function parseStorePackageEntry(raw: unknown, where: string): StorePackageEntry {
  if (!isRecord(raw)) failCatalog(`${where} 必须是对象`)
  const id = requireNonEmptyString(raw['id'], `${where}.id`)
  if (!isValidPackageId(id)) failCatalog(`${where}.id 非法：${id}`)
  const kind = raw['kind']
  if (kind !== 'platform' && kind !== 'extension' && kind !== 'domain') {
    failCatalog(`${where}.kind 必须为 platform / extension / domain`)
  }
  const latest = requireNonEmptyString(raw['latest'], `${where}.latest`)
  if (!PACKAGE_SEMVER_PATTERN.test(latest)) failCatalog(`${where}.latest 必须是合法 semver：${latest}`)

  let access: PackageAccess | undefined
  if (raw['access'] !== undefined) {
    if (typeof raw['access'] !== 'string' || !ACCESS_SET.has(raw['access'])) {
      failCatalog(`${where}.access 必须为 public 或 private`)
    }
    access = raw['access'] as PackageAccess
  }
  const author = parseOptionalAuthor(raw['author'], where)
  const feedId = raw['feedId'] === undefined ? undefined : requireNonEmptyString(raw['feedId'], `${where}.feedId`)
  let trustMode: PackageFeedTrustMode | undefined
  if (raw['trustMode'] !== undefined) {
    if (typeof raw['trustMode'] !== 'string' || !TRUST_MODE_SET.has(raw['trustMode'])) {
      failCatalog(`${where}.trustMode 非法（仅允许 official）`)
    }
    trustMode = 'official'
  }

  const display = parseStoreDisplay(raw['display'], where)
  const rawVersions = raw['versions']
  if (!Array.isArray(rawVersions)) failCatalog(`${where}.versions 必须是数组`)
  const isPrivateShowcase = access === 'private' && rawVersions.length === 0
  if (rawVersions.length === 0 && !isPrivateShowcase) failCatalog(`${where}.versions 必须是非空数组`)

  const seenVersions = new Set<string>()
  const versions: StoreVersionEntry[] = rawVersions.map((entry, idx) => {
    const parsed = parseStoreVersionEntry(entry, `${where}.versions[${idx}]`)
    if (seenVersions.has(parsed.version)) failCatalog(`${where}.versions 含重复版本：${parsed.version}`)
    seenVersions.add(parsed.version)
    return parsed
  })

  const topSummary = raw['summary'] === undefined ? undefined : parseRiskSummary(raw['summary'], `${where}.summary`)
  return {
    id,
    kind,
    latest,
    ...(author === undefined ? {} : { author }),
    ...(access === undefined ? {} : { access }),
    ...(feedId === undefined ? {} : { feedId }),
    ...(trustMode === undefined ? {} : { trustMode }),
    display,
    ...(topSummary === undefined ? {} : { summary: topSummary }),
    versions,
  }
}

function parseStoreVersionEntry(raw: unknown, where: string): StoreVersionEntry {
  if (!isRecord(raw)) failCatalog(`${where} 必须是对象`)
  const version = requireNonEmptyString(raw['version'], `${where}.version`)
  if (!PACKAGE_SEMVER_PATTERN.test(version)) failCatalog(`${where}.version 非法：${version}`)
  if (raw['sdk'] !== 1) failCatalog(`${where}.sdk 必须为 1`)
  const minAppVersion = raw['minAppVersion']
  if (
    minAppVersion !== undefined &&
    (typeof minAppVersion !== 'string' || !PACKAGE_SEMVER_PATTERN.test(minAppVersion))
  ) {
    failCatalog(`${where}.minAppVersion 非法`)
  }
  const publishedAt = requireNonEmptyString(raw['publishedAt'], `${where}.publishedAt`)
  const changelog = typeof raw['changelog'] === 'string' ? raw['changelog'] : ''
  const artifactUrl = assertSafeRelativeAssetPath(raw['artifactUrl'], `${where}.artifactUrl`)
  const metaUrl = assertSafeRelativeAssetPath(raw['metaUrl'], `${where}.metaUrl`)
  const sizeBytes = raw['sizeBytes']
  if (
    typeof sizeBytes !== 'number' ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > MAX_ARCHIVE_BYTES
  ) {
    failCatalog(`${where}.sizeBytes 非法或超出上限`)
  }
  const archiveSha256 =
    typeof raw['archiveSha256'] === 'string' && SHA256_HEX.test(raw['archiveSha256'])
      ? raw['archiveSha256']
      : failCatalog(`${where}.archiveSha256 必须是 64 位小写 hex`)
  const dirSha256 =
    typeof raw['dirSha256'] === 'string' && SHA256_HEX.test(raw['dirSha256'])
      ? raw['dirSha256']
      : failCatalog(`${where}.dirSha256 必须是 64 位小写 hex`)
  const summary = parseRiskSummary(raw['summary'], `${where}.summary`)
  return {
    version,
    sdk: 1,
    ...(minAppVersion === undefined ? {} : { minAppVersion }),
    publishedAt,
    changelog,
    artifactUrl,
    metaUrl,
    sizeBytes,
    archiveSha256,
    dirSha256,
    summary,
  }
}

// ── 官方多源合并与私有橱窗解锁 ────────────────────────────────────────────

export type FeedCatalogSnapshot = {
  readonly feedId: string
  readonly trustMode: PackageFeedTrustMode
  readonly etag?: string
  readonly checkedAt: string
  readonly catalog: StoreCatalog
}

export type MergedCatalogResult = {
  readonly catalog: StoreCatalog
  readonly warnings: readonly string[]
}

export function isPrivateShowcaseEntry(entry: StorePackageEntry): boolean {
  return entry.access === 'private' && entry.versions.length === 0
}

export function orderFeedsForMerge(feeds: readonly PackageFeedConfig[]): PackageFeedConfig[] {
  const officialPublic: PackageFeedConfig[] = []
  const otherOfficial: PackageFeedConfig[] = []
  for (const feed of feeds) {
    if (feed.id === OFFICIAL_PUBLIC_FEED_ID) officialPublic.push(feed)
    else otherOfficial.push(feed)
  }
  return [...officialPublic, ...otherOfficial]
}

export function mergeFeedCatalogs(
  orderedFeeds: readonly PackageFeedConfig[],
  snapshotsByFeed: ReadonlyMap<string, FeedCatalogSnapshot>,
): MergedCatalogResult {
  const mergedById = new Map<string, StorePackageEntry>()
  const warnings: string[] = []
  const flatRevoked: StoreRevokedEntry[] = []
  const seenRevoked = new Set<string>()

  let latestPublishedAt = ''
  let officialPublicSeq = 0
  let maxSeq = 0

  for (const feed of orderedFeeds) {
    if (!feed.enabled) continue
    const snap = snapshotsByFeed.get(feed.id)
    if (snap === undefined) continue
    const { catalog } = snap

    if (catalog.publishedAt > latestPublishedAt) latestPublishedAt = catalog.publishedAt
    if (feed.id === OFFICIAL_PUBLIC_FEED_ID) officialPublicSeq = catalog.seq
    if (catalog.seq > maxSeq) maxSeq = catalog.seq

    for (const rev of catalog.revoked ?? []) {
      const key = `${rev.id}@${rev.version ?? '*'}`
      if (!seenRevoked.has(key)) {
        seenRevoked.add(key)
        flatRevoked.push({
          id: rev.id,
          ...(rev.version === undefined ? {} : { version: rev.version }),
          reason: rev.reason,
          revokedAt: rev.revokedAt,
        })
      }
    }

    for (const pkg of catalog.packages) {
      const existing = mergedById.get(pkg.id)
      if (existing === undefined) {
        mergedById.set(pkg.id, { ...pkg, feedId: feed.id, trustMode: 'official' })
        continue
      }
      if (isPrivateShowcaseEntry(existing)) {
        if (pkg.versions.length === 0) continue
        const showcaseAuthorId = existing.author?.id
        const unlockAuthorId = pkg.author?.id
        if (showcaseAuthorId === undefined || unlockAuthorId !== showcaseAuthorId) {
          warnings.push(`官方私有源「${feed.id}」的包 ${pkg.id} 作者标识不匹配，已拒绝解锁官方橱窗`)
          continue
        }
        mergedById.set(pkg.id, {
          ...pkg,
          access: pkg.access ?? 'private',
          feedId: feed.id,
          trustMode: 'official',
        })
      }
    }
  }

  const packages = [...mergedById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const catalog: StoreCatalog = {
    schemaVersion: 1,
    seq: officialPublicSeq > 0 ? officialPublicSeq : maxSeq,
    publishedAt: latestPublishedAt || new Date(0).toISOString(),
    packages,
    ...(flatRevoked.length === 0 ? {} : { revoked: flatRevoked }),
  }
  return { catalog, warnings }
}
