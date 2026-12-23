/**
 * 客户端版本更新按需检查实现（`app_checkUpdate`）：
 * - 零后台定时器、零启动自动联网、零设备指纹/安装 ID 遥测；仅在用户显式触发时请求一次；
 * - 兼容两类数据源：
 *   1) Ed25519 签名发行清单（含 `signature` 或开启 `requireSignature` 时 fail-closed 验签）；
 *   2) GitHub Releases `releases/latest` JSON（`tag_name`、`html_url`、`body`）。
 */
import { createPublicKey, verify } from 'node:crypto'
import { GinkoError } from '@ginko/browser-core'
import {
  compareSemver,
  PACKAGE_SEMVER_PATTERN,
  type AppUpdateCheckInput,
  type AppUpdateCheckOutput,
} from '@ginko/contracts'

export const DEFAULT_APP_UPDATE_ENDPOINT = 'https://api.github.com/repos/ginko-browser/ginko/releases/latest'
const UPDATE_CHECK_TIMEOUT_MS = 10_000
const MAX_RELEASE_NOTES_CHARS = 4_000

export type UpdateTrustRoots = Readonly<Record<string, string>>

export const OFFICIAL_RELEASE_TRUST_ROOTS: UpdateTrustRoots = Object.freeze({
  'ginko-official-2026': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAtYGKUn5+ZZa/wq4u3d4Deu29lx8q1dHfrPr/+nSrHtw=',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
})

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

export function canonicalReleaseUpdatePayload(manifest: {
  latestVersion: string
  releaseUrl: string
  publishedAt?: string
  notes?: string
}): Buffer {
  const ordered = {
    latestVersion: manifest.latestVersion,
    ...(manifest.notes !== undefined ? { notes: manifest.notes } : {}),
    ...(manifest.publishedAt !== undefined ? { publishedAt: manifest.publishedAt } : {}),
    releaseUrl: manifest.releaseUrl,
  }
  return Buffer.from(JSON.stringify(ordered), 'utf8')
}

function verifyReleaseManifestSignature(
  payload: { latestVersion: string; releaseUrl: string; publishedAt?: string; notes?: string },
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
  const rawEndpoint =
    input.endpointUrl?.trim() ||
    config.updateEndpointUrl?.trim() ||
    process.env['GINKO_UPDATE_CHECK_URL']?.trim() ||
    DEFAULT_APP_UPDATE_ENDPOINT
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

  if (body['signature'] !== undefined || config.requireSignature === true) {
    verifyReleaseManifestSignature(
      {
        latestVersion,
        releaseUrl,
        ...(publishedAt !== undefined ? { publishedAt } : {}),
        ...(notes !== undefined ? { notes } : {}),
      },
      body['signature'],
      config.trustRoots ?? OFFICIAL_RELEASE_TRUST_ROOTS,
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
