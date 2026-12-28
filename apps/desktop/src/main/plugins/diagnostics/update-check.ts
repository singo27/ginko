/**
 * 客户端版本更新按需检查实现（`app_checkUpdate`）：
 * - 零后台定时器、零启动自动联网、零设备指纹/安装 ID 遥测；仅在用户显式触发时请求一次；
 * - 官方更新端点（`ginko.tapi.fun`）默认强制 Ed25519 验签（fail-closed）；
 * - 若清单包含 `assets[]`，规范化后的 `assets[]` 一并纳入 Ed25519 签名载荷，防篡改下载链接或哈希；
 * - 兼容显式自定义非官方端点（如 GitHub Releases `releases/latest` JSON）。
 */
import { createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { GinkoError } from '@ginko/browser-core'
import {
  compareSemver,
  PACKAGE_SEMVER_PATTERN,
  type AppUpdateCheckInput,
  type AppUpdateCheckOutput,
} from '@ginko/desktop-contracts'

export const DEFAULT_APP_UPDATE_ENDPOINT = 'https://ginko.tapi.fun/releases/latest.json'
const OFFICIAL_UPDATE_HOSTS = new Set(['ginko.tapi.fun'])
const UPDATE_CHECK_TIMEOUT_MS = 10_000
const MAX_RELEASE_NOTES_CHARS = 4_000

export type UpdateTrustRoots = Readonly<Record<string, string>>

/** 仅非打包开发态生效的本地发版验签公钥环 JSON 文件（与插件商店公钥环分离）。 */
export const DEV_RELEASE_TRUST_ROOTS_FILE_ENV = 'GINKO_DEV_RELEASE_TRUST_ROOTS_FILE'

/** 官方客户端发版签名密钥角色规划（与插件商店 `OFFICIAL_STORE_KEY_IDS` 分离，预留独立主/备轮换 `keyId`）。 */
export const OFFICIAL_RELEASE_KEY_IDS = Object.freeze({
  /** 当前已编入客户端信任根并激活的过渡发版 keyId（离线生成独立发版私钥并嵌入公钥后切至 `primary`）。 */
  active: 'ginko-official-2026',
  primary: 'ginko-release-2026',
  standby: 'ginko-release-2027-standby',
  legacy: 'ginko-official-2026',
})

/** 当前默认发版签名 `keyId`（必须始终存在于 `OFFICIAL_RELEASE_TRUST_ROOTS`）。 */
export const DEFAULT_OFFICIAL_RELEASE_KEY_ID = OFFICIAL_RELEASE_KEY_IDS.active

export const OFFICIAL_RELEASE_TRUST_ROOTS: UpdateTrustRoots = Object.freeze({
  'ginko-official-2026': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAQAK7YFiJle62mNqnVslf5bMQBGjstke91mlKNYb0EtE=',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
})

/**
 * 解析客户端更新清单验签公钥环（fail-closed）：
 * - 打包态或缺省仅认编译内置 `OFFICIAL_RELEASE_TRUST_ROOTS`；
 * - 非打包开发态可按 `GINKO_DEV_RELEASE_TRUST_ROOTS_FILE` 追加本地 Ed25519 公钥（禁覆写内置官方 keyId）。
 */
export function resolveReleaseTrustRoots(options: {
  isPackaged?: boolean
  configTrustRoots?: UpdateTrustRoots
  env?: NodeJS.ProcessEnv
}): UpdateTrustRoots {
  if (options.configTrustRoots !== undefined) return options.configTrustRoots
  if (options.isPackaged !== false) return OFFICIAL_RELEASE_TRUST_ROOTS

  const env = options.env ?? process.env
  const filePath = env[DEV_RELEASE_TRUST_ROOTS_FILE_ENV]?.trim()
  if (!filePath) return OFFICIAL_RELEASE_TRUST_ROOTS

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
  } catch (error) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `读取发版开发公钥环失败（${filePath}）：${error instanceof Error ? error.message : String(error)}`,
      { reason: 'update_signature_invalid' },
    )
  }
  if (!isRecord(raw)) {
    throw new GinkoError('PACKAGE_INVALID', `发版开发公钥环必须是 JSON 对象（${filePath}）`, {
      reason: 'update_signature_invalid',
    })
  }
  const merged: Record<string, string> = { ...OFFICIAL_RELEASE_TRUST_ROOTS }
  for (const [keyId, pem] of Object.entries(raw)) {
    if (keyId.trim() === '' || typeof pem !== 'string' || pem.trim() === '') {
      throw new GinkoError('PACKAGE_INVALID', `发版开发公钥环条目非法：${keyId}`, {
        reason: 'update_signature_invalid',
      })
    }
    if (Object.hasOwn(OFFICIAL_RELEASE_TRUST_ROOTS, keyId)) {
      throw new GinkoError('PACKAGE_INVALID', `发版开发公钥环禁止覆盖内置官方 keyId：${keyId}`, {
        reason: 'update_signature_invalid',
      })
    }
    let keyType: string | undefined
    try {
      keyType = createPublicKey(pem).asymmetricKeyType
    } catch {
      keyType = undefined
    }
    if (keyType !== 'ed25519') {
      throw new GinkoError('PACKAGE_INVALID', `发版开发公钥 ${keyId} 必须是合法 Ed25519 SPKI PEM`, {
        reason: 'update_signature_invalid',
      })
    }
    merged[keyId] = pem
  }
  return Object.freeze(merged)
}

export type ReleaseAssetEntry = {
  readonly arch?: string
  readonly file: string
  readonly platform?: string
  readonly sha256?: string
  readonly size?: number
  readonly url: string
}

export type UpdateFetchResponse = {
  ok: boolean
  status: number
  json(): Promise<unknown>
}

export type UpdateFetchFn = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<UpdateFetchResponse>

export type DiagnosticsUpdateConfig = {
  updateEndpointUrl?: string
  fetchImpl?: UpdateFetchFn
  trustRoots?: UpdateTrustRoots
  isPackaged?: boolean
  requireSignature?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertAllowedUpdateUrl(rawUrl: string, label: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new GinkoError('INVALID_INPUT', `${label} URL 非法：${rawUrl}`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new GinkoError('INVALID_INPUT', `${label} 禁止携带凭据`)
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new GinkoError('INVALID_INPUT', `${label} 仅允许 https://（或本机回环 http://127.0.0.1 / localhost）`)
  }
  return parsed.toString()
}

function isOfficialUpdateEndpoint(endpointUrl: string): boolean {
  try {
    const parsed = new URL(endpointUrl)
    return OFFICIAL_UPDATE_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

function normalizeSemverTag(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new GinkoError('PACKAGE_INVALID', '远程发行清单缺少合法版本号', { reason: 'invalid_release_version' })
  }
  const cleaned = raw.trim().replace(/^v/i, '')
  if (!PACKAGE_SEMVER_PATTERN.test(cleaned)) {
    throw new GinkoError('PACKAGE_INVALID', `远程发行版本号不是合法 semver：${raw}`, {
      reason: 'invalid_release_version',
    })
  }
  return cleaned
}

const RELEASE_ASSET_ALLOWED_KEYS = new Set(['file', 'url', 'platform', 'arch', 'sha256', 'size'])
const RELEASE_ASSET_IDENT_RE = /^[A-Za-z0-9_-]{1,32}$/
const RELEASE_ASSET_SHA256_RE = /^[0-9a-f]{64}$/i

/** 规范化并排序 `assets[]`，供 Ed25519 签名载荷严格覆盖所有安装包下载项（非法字段一律 fail-closed）。 */
export function canonicalizeReleaseAssets(rawAssets: unknown): ReleaseAssetEntry[] | undefined {
  if (rawAssets === undefined) return undefined
  if (!Array.isArray(rawAssets)) {
    throw new GinkoError('PACKAGE_INVALID', '发行清单 assets 必须是数组', { reason: 'invalid_release_assets' })
  }
  const normalized: ReleaseAssetEntry[] = []
  for (const item of rawAssets) {
    if (!isRecord(item)) {
      throw new GinkoError('PACKAGE_INVALID', '发行清单 assets 条目必须是对象', { reason: 'invalid_release_assets' })
    }
    for (const key of Object.keys(item)) {
      if (!RELEASE_ASSET_ALLOWED_KEYS.has(key)) {
        throw new GinkoError('PACKAGE_INVALID', `发行清单 assets 包含未知字段：${key}`, {
          reason: 'invalid_release_assets',
        })
      }
    }
    const file = typeof item['file'] === 'string' ? item['file'].trim() : ''
    const rawUrl = typeof item['url'] === 'string' ? item['url'].trim() : ''
    if (file === '' || rawUrl === '') {
      throw new GinkoError('PACKAGE_INVALID', '发行清单 assets 条目缺少 file 或 url', {
        reason: 'invalid_release_assets',
      })
    }
    const url = assertAllowedUpdateUrl(rawUrl, `发行资产 ${file}`)
    let platform: string | undefined
    if (item['platform'] !== undefined) {
      if (typeof item['platform'] !== 'string' || !RELEASE_ASSET_IDENT_RE.test(item['platform'].trim())) {
        throw new GinkoError('PACKAGE_INVALID', `发行资产 ${file} 的 platform 字段非法`, {
          reason: 'invalid_release_assets',
        })
      }
      platform = item['platform'].trim()
    }
    let arch: string | undefined
    if (item['arch'] !== undefined) {
      if (typeof item['arch'] !== 'string' || !RELEASE_ASSET_IDENT_RE.test(item['arch'].trim())) {
        throw new GinkoError('PACKAGE_INVALID', `发行资产 ${file} 的 arch 字段非法`, {
          reason: 'invalid_release_assets',
        })
      }
      arch = item['arch'].trim()
    }
    let sha256: string | undefined
    if (item['sha256'] !== undefined) {
      if (typeof item['sha256'] !== 'string' || !RELEASE_ASSET_SHA256_RE.test(item['sha256'].trim())) {
        throw new GinkoError('PACKAGE_INVALID', `发行资产 ${file} 的 sha256 必须是 64 位十六进制串`, {
          reason: 'invalid_release_assets',
        })
      }
      sha256 = item['sha256'].trim().toLowerCase()
    }
    let size: number | undefined
    if (item['size'] !== undefined) {
      if (typeof item['size'] !== 'number' || !Number.isSafeInteger(item['size']) || item['size'] < 0) {
        throw new GinkoError('PACKAGE_INVALID', `发行资产 ${file} 的 size 必须是非负安全整数`, {
          reason: 'invalid_release_assets',
        })
      }
      size = item['size']
    }
    normalized.push({
      ...(arch !== undefined ? { arch } : {}),
      file,
      ...(platform !== undefined ? { platform } : {}),
      ...(sha256 !== undefined ? { sha256 } : {}),
      ...(size !== undefined ? { size } : {}),
      url,
    })
  }
  normalized.sort((a, b) => {
    const ka = `${a.platform ?? ''}\0${a.arch ?? ''}\0${a.file}\0${a.url}`
    const kb = `${b.platform ?? ''}\0${b.arch ?? ''}\0${b.file}\0${b.url}`
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
  return normalized
}

export function canonicalReleaseUpdatePayload(manifest: {
  latestVersion: string
  releaseUrl: string
  publishedAt?: string
  notes?: string
  assets?: readonly ReleaseAssetEntry[]
}): Buffer {
  const canonicalAssets =
    manifest.assets !== undefined && manifest.assets.length > 0 ? canonicalizeReleaseAssets(manifest.assets) : undefined
  const ordered = {
    ...(canonicalAssets !== undefined ? { assets: canonicalAssets } : {}),
    latestVersion: manifest.latestVersion,
    ...(manifest.notes !== undefined ? { notes: manifest.notes } : {}),
    ...(manifest.publishedAt !== undefined ? { publishedAt: manifest.publishedAt } : {}),
    releaseUrl: manifest.releaseUrl,
  }
  return Buffer.from(JSON.stringify(ordered), 'utf8')
}

function verifyReleaseManifestSignature(
  payload: {
    latestVersion: string
    releaseUrl: string
    publishedAt?: string
    notes?: string
    assets?: readonly ReleaseAssetEntry[]
  },
  rawSig: unknown,
  trustRoots: UpdateTrustRoots,
): void {
  if (!isRecord(rawSig)) {
    throw new GinkoError('PACKAGE_INVALID', '发行清单签名结构非法', { reason: 'update_signature_invalid' })
  }
  if (rawSig['algorithm'] !== 'ed25519') {
    throw new GinkoError('PACKAGE_INVALID', '发行清单签名算法必须为 ed25519', { reason: 'update_signature_invalid' })
  }
  const keyId = typeof rawSig['keyId'] === 'string' ? rawSig['keyId'].trim() : ''
  const sigB64 = typeof rawSig['signature'] === 'string' ? rawSig['signature'].trim() : ''
  const pem = keyId !== '' && Object.hasOwn(trustRoots, keyId) ? trustRoots[keyId] : undefined
  if (pem === undefined || sigB64 === '') {
    throw new GinkoError('PACKAGE_INVALID', `发行清单签名 keyId 未知或签名缺失：${keyId || 'empty'}`, {
      reason: 'update_signature_invalid',
    })
  }
  let ok = false
  try {
    const pubKey = createPublicKey(pem)
    ok = verify(null, canonicalReleaseUpdatePayload(payload), pubKey, Buffer.from(sigB64, 'base64'))
  } catch {
    ok = false
  }
  if (!ok) {
    throw new GinkoError('PACKAGE_INVALID', '发行清单 Ed25519 签名校验失败', { reason: 'update_signature_invalid' })
  }
}

export async function checkHostAppUpdate(
  currentAppVersion: string,
  input: AppUpdateCheckInput,
  config: DiagnosticsUpdateConfig = {},
): Promise<AppUpdateCheckOutput> {
  const currentVersion = normalizeSemverTag(currentAppVersion)
  // S8 fail-closed：打包态（或缺省）硬忽略 `GINKO_UPDATE_CHECK_URL`，防环境变量覆盖官方强验签端点。
  const envEndpoint = config.isPackaged === false ? process.env['GINKO_UPDATE_CHECK_URL']?.trim() : undefined
  const rawEndpoint =
    input.endpointUrl?.trim() || config.updateEndpointUrl?.trim() || envEndpoint || DEFAULT_APP_UPDATE_ENDPOINT
  const endpointUrl = assertAllowedUpdateUrl(rawEndpoint, '更新检查端点')
  const fetchImpl: UpdateFetchFn =
    config.fetchImpl ??
    ((url, init) => fetch(url, init).then((resp) => ({ ok: resp.ok, status: resp.status, json: () => resp.json() })))

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS)
  let body: unknown
  try {
    const resp = await fetchImpl(endpointUrl, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Ginko-UpdateCheck',
      },
      signal: controller.signal,
    })
    if (!resp.ok) {
      throw new GinkoError('STAGE_UNAVAILABLE', `无法获取版本发布信息（HTTP ${resp.status}）`, {
        reason: 'update_fetch_failed',
        status: resp.status,
      })
    }
    body = await resp.json()
  } catch (error) {
    if (error instanceof GinkoError) throw error
    throw new GinkoError(
      'STAGE_UNAVAILABLE',
      `检查更新请求失败：${error instanceof Error ? error.message : String(error)}`,
      { reason: 'update_fetch_failed' },
    )
  } finally {
    clearTimeout(timer)
  }

  if (!isRecord(body)) {
    throw new GinkoError('PACKAGE_INVALID', '更新清单响应不是有效 JSON 对象', { reason: 'invalid_release_manifest' })
  }

  const rawVersion = body['latestVersion'] ?? body['version'] ?? body['tag_name']
  const latestVersion = normalizeSemverTag(rawVersion)
  const rawReleaseUrl = body['releaseUrl'] ?? body['html_url']
  if (typeof rawReleaseUrl !== 'string' || rawReleaseUrl.trim() === '') {
    throw new GinkoError('PACKAGE_INVALID', '更新清单缺少 releaseUrl / html_url', {
      reason: 'invalid_release_manifest',
    })
  }
  const releaseUrl = assertAllowedUpdateUrl(rawReleaseUrl, '版本发布页')
  const rawNotes = body['notes'] ?? body['body']
  const notes =
    typeof rawNotes === 'string' && rawNotes.trim() !== ''
      ? rawNotes.trim().slice(0, MAX_RELEASE_NOTES_CHARS)
      : undefined
  const publishedAt =
    typeof body['publishedAt'] === 'string' && body['publishedAt'].trim() !== ''
      ? body['publishedAt'].trim()
      : undefined
  const assets =
    body['assets'] !== undefined && body['signature'] !== undefined
      ? canonicalizeReleaseAssets(body['assets'])
      : Array.isArray(body['assets']) &&
          body['assets'].every((item) => isRecord(item) && typeof item['file'] === 'string')
        ? canonicalizeReleaseAssets(body['assets'])
        : undefined

  // 官方更新源默认强制验签（fail-closed）；非官方源若携带 signature 也必须通过验签。
  const mustVerifySignature =
    body['signature'] !== undefined ||
    config.requireSignature === true ||
    (config.requireSignature !== false && isOfficialUpdateEndpoint(endpointUrl))

  if (mustVerifySignature) {
    const trustRoots = resolveReleaseTrustRoots({
      ...(config.isPackaged === undefined ? {} : { isPackaged: config.isPackaged }),
      ...(config.trustRoots === undefined ? {} : { configTrustRoots: config.trustRoots }),
    })
    verifyReleaseManifestSignature(
      {
        latestVersion,
        releaseUrl,
        ...(publishedAt !== undefined ? { publishedAt } : {}),
        ...(notes !== undefined ? { notes } : {}),
        ...(assets !== undefined && assets.length > 0 ? { assets } : {}),
      },
      body['signature'],
      trustRoots,
    )
  }

  return {
    currentVersion,
    latestVersion,
    updateAvailable: compareSemver(latestVersion, currentVersion) > 0,
    releaseUrl,
    ...(notes !== undefined ? { notes } : {}),
  }
}
