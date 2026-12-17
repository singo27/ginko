/**
 * 官方插件商店 Ed25519 公钥环与离线签名校验（`decisions/0064`、`security.md` S8）。
 *
 * - 生产态（`isPackaged: true`）仅信任编译内置的官方公钥环（`OFFICIAL_PACKAGE_TRUST_ROOTS`，支持多 `keyId` 轮换），
 *   硬忽略任何开发公钥环境变量；
 * - 非打包开发态（`isPackaged: false`）允许经 `GINKO_DEV_TRUST_ROOTS_FILE` 追加本地开发公钥
 *   （禁止覆盖内置官方 `keyId`），测试态亦支持经 `PackageStoreConfig.trustRoots` 注入测试公钥（零私钥入仓）；
 * - 签名算法固定为 Node 原生 Ed25519（`crypto.verify(null, ...)`），拒绝未知 `keyId`、非法 base64 或任意篡改。
 */
import { createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isRecord } from './utils'

/** `keyId → SPKI PEM 公钥` 映射表。 */
export type PackageTrustRoots = Readonly<Record<string, string>>

/** 仅非打包开发态生效的本地开发公钥环 JSON 文件路径（`{ "<keyId>": "<SPKI PEM>" }`）。 */
export const DEV_TRUST_ROOTS_FILE_ENV = 'GINKO_DEV_TRUST_ROOTS_FILE'

/** 编译内置的插件商店官方验签公钥环（支持按 `keyId` 平滑轮换并行公钥）。 */
export const OFFICIAL_PACKAGE_TRUST_ROOTS: PackageTrustRoots = Object.freeze({
  'ginko-official-2026': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAtYGKUn5+ZZa/wq4u3d4Deu29lx8q1dHfrPr/+nSrHtw=',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
})

/**
 * 解析运行期生效的插件验签公钥环（S8 fail-closed）：
 * - 显式 `configTrustRoots` 仅用于单测夹具直注；
 * - `isPackaged !== false`（生产打包态或缺省）**硬忽略**一切开发公钥环境变量，仅认 `OFFICIAL_PACKAGE_TRUST_ROOTS`；
 * - `isPackaged === false` 时可读取 `GINKO_DEV_TRUST_ROOTS_FILE` 追加本地 Ed25519 开发公钥（禁止覆写内置官方 `keyId`）。
 */
export function resolvePackageTrustRoots(options: {
  isPackaged?: boolean
  configTrustRoots?: PackageTrustRoots
  env?: NodeJS.ProcessEnv
}): PackageTrustRoots {
  if (options.configTrustRoots !== undefined) return options.configTrustRoots
  if (options.isPackaged !== false) return OFFICIAL_PACKAGE_TRUST_ROOTS

  const env = options.env ?? process.env
  const filePath = env[DEV_TRUST_ROOTS_FILE_ENV]?.trim()
  if (!filePath) return OFFICIAL_PACKAGE_TRUST_ROOTS

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
  } catch (error) {
    throw new PackageSignatureError(
      'INVALID_ENVELOPE',
      `读取开发公钥环失败（${filePath}）：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!isRecord(raw)) {
    throw new PackageSignatureError('INVALID_ENVELOPE', `开发公钥环必须是 JSON 对象（${filePath}）`)
  }

  const merged: Record<string, string> = { ...OFFICIAL_PACKAGE_TRUST_ROOTS }
  for (const [keyId, pem] of Object.entries(raw)) {
    if (keyId.trim() === '' || typeof pem !== 'string' || pem.trim() === '') {
      throw new PackageSignatureError('INVALID_ENVELOPE', `开发公钥环条目非法：${keyId}`)
    }
    if (Object.hasOwn(OFFICIAL_PACKAGE_TRUST_ROOTS, keyId)) {
      throw new PackageSignatureError('INVALID_ENVELOPE', `开发公钥环禁止覆盖内置官方 keyId：${keyId}`)
    }
    let keyType: string | undefined
    try {
      keyType = createPublicKey(pem).asymmetricKeyType
    } catch {
      keyType = undefined
    }
    if (keyType !== 'ed25519') {
      throw new PackageSignatureError('INVALID_ENVELOPE', `开发公钥 ${keyId} 必须是合法 Ed25519 SPKI PEM`)
    }
    merged[keyId] = pem
  }
  return Object.freeze(merged)
}

/** 目录签名文件 `catalog.json.sig` 的载荷形态。 */
export type SignedSignatureEnvelope = {
  algorithm: 'ed25519'
  keyId: string
  signature: string
}

/** 发行元信息 `<id>@<ver>.meta.json` 的载荷形态。 */
export type SignedReleaseMeta = {
  schemaVersion: 1
  id: string
  version: string
  sdk: 1
  minAppVersion?: string
  publishedAt: string
  archiveSha256: string
  dirSha256: string
  algorithm: 'ed25519'
  keyId: string
  signature: string
}

export class PackageSignatureError extends Error {
  readonly code: 'INVALID_SIGNATURE' | 'UNKNOWN_KEY_ID' | 'INVALID_ENVELOPE'

  constructor(code: 'INVALID_SIGNATURE' | 'UNKNOWN_KEY_ID' | 'INVALID_ENVELOPE', message: string) {
    super(message)
    this.name = 'PackageSignatureError'
    this.code = code
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/

/** 规范化发行元信息待签名字节（键排序 JSON，与 `scripts/pkg-tool.mjs` 完全一致）。 */
export function canonicalReleaseMetaPayload(meta: {
  schemaVersion: 1
  id: string
  version: string
  sdk: 1
  minAppVersion?: string
  publishedAt: string
  archiveSha256: string
  dirSha256: string
}): Buffer {
  const ordered: Record<string, unknown> = {
    archiveSha256: meta.archiveSha256,
    dirSha256: meta.dirSha256,
    id: meta.id,
    ...(meta.minAppVersion === undefined ? {} : { minAppVersion: meta.minAppVersion }),
    publishedAt: meta.publishedAt,
    schemaVersion: meta.schemaVersion,
    sdk: meta.sdk,
    version: meta.version,
  }
  return Buffer.from(JSON.stringify(ordered), 'utf8')
}

/** 校验 `catalog.json` 原始字节与其签名文件 `catalog.json.sig`。 */
export function verifyCatalogSignature(
  catalogBytes: Buffer,
  rawEnvelope: unknown,
  trustRoots: PackageTrustRoots = OFFICIAL_PACKAGE_TRUST_ROOTS,
): { keyId: string } {
  const envelope = parseSignatureEnvelope(rawEnvelope)
  verifyEd25519(catalogBytes, envelope.keyId, envelope.signature, trustRoots, 'catalog.json')
  return { keyId: envelope.keyId }
}

/** 解析并校验 `<id>@<ver>.meta.json` 发行元信息与 Ed25519 签名。 */
export function verifyReleaseMetaSignature(
  rawMeta: unknown,
  trustRoots: PackageTrustRoots = OFFICIAL_PACKAGE_TRUST_ROOTS,
): SignedReleaseMeta {
  if (!isRecord(rawMeta)) {
    throw new PackageSignatureError('INVALID_ENVELOPE', '发行元信息必须是 JSON 对象')
  }
  const {
    schemaVersion,
    id,
    version,
    sdk,
    minAppVersion,
    publishedAt,
    archiveSha256,
    dirSha256,
    algorithm,
    keyId,
    signature,
  } = rawMeta
  if (schemaVersion !== 1) throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.schemaVersion 必须为 1')
  if (typeof id !== 'string' || id.trim() === '') throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.id 非法')
  if (typeof version !== 'string' || version.trim() === '') {
    throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.version 非法')
  }
  if (sdk !== 1) throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.sdk 必须为 1')
  if (minAppVersion !== undefined && (typeof minAppVersion !== 'string' || minAppVersion.trim() === '')) {
    throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.minAppVersion 非法')
  }
  if (typeof publishedAt !== 'string' || publishedAt.trim() === '') {
    throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.publishedAt 非法')
  }
  if (typeof archiveSha256 !== 'string' || !SHA256_HEX.test(archiveSha256)) {
    throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.archiveSha256 必须是 64 位小写 hex')
  }
  if (typeof dirSha256 !== 'string' || !SHA256_HEX.test(dirSha256)) {
    throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.dirSha256 必须是 64 位小写 hex')
  }
  if (algorithm !== 'ed25519') {
    throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.algorithm 必须为 ed25519')
  }
  if (typeof keyId !== 'string' || keyId.trim() === '') {
    throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.keyId 必须非空')
  }
  if (typeof signature !== 'string' || signature.trim() === '') {
    throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.signature 必须非空')
  }

  const parsed: SignedReleaseMeta = {
    schemaVersion: 1,
    id,
    version,
    sdk: 1,
    ...(minAppVersion === undefined ? {} : { minAppVersion }),
    publishedAt,
    archiveSha256,
    dirSha256,
    algorithm: 'ed25519',
    keyId,
    signature,
  }
  const payload = canonicalReleaseMetaPayload(parsed)
  verifyEd25519(payload, keyId, signature, trustRoots, `${id}@${version}.meta.json`)
  return parsed
}

function parseSignatureEnvelope(raw: unknown): SignedSignatureEnvelope {
  if (!isRecord(raw)) {
    throw new PackageSignatureError('INVALID_ENVELOPE', '签名文件必须是 JSON 对象')
  }
  if (raw['algorithm'] !== 'ed25519') {
    throw new PackageSignatureError('INVALID_ENVELOPE', '签名算法必须为 ed25519')
  }
  const keyId = raw['keyId']
  const signature = raw['signature']
  if (typeof keyId !== 'string' || keyId.trim() === '') {
    throw new PackageSignatureError('INVALID_ENVELOPE', '签名文件缺少有效 keyId')
  }
  if (typeof signature !== 'string' || signature.trim() === '') {
    throw new PackageSignatureError('INVALID_ENVELOPE', '签名文件缺少有效 signature')
  }
  return { algorithm: 'ed25519', keyId, signature }
}

function verifyEd25519(
  payload: Buffer,
  keyId: string,
  signatureBase64: string,
  trustRoots: PackageTrustRoots,
  label: string,
): void {
  if (!Object.hasOwn(trustRoots, keyId)) {
    throw new PackageSignatureError('UNKNOWN_KEY_ID', `${label} 使用了不受信任的签名密钥：${keyId}`)
  }
  const pem = trustRoots[keyId]
  if (pem === undefined) {
    throw new PackageSignatureError('UNKNOWN_KEY_ID', `${label} 缺少密钥：${keyId}`)
  }
  const sigBuf = Buffer.from(signatureBase64, 'base64')
  if (sigBuf.length !== 64) {
    throw new PackageSignatureError('INVALID_SIGNATURE', `${label} Ed25519 签名长度非法`)
  }
  let ok = false
  try {
    const publicKey = createPublicKey(pem)
    ok = verify(null, payload, publicKey, sigBuf)
  } catch {
    ok = false
  }
  if (!ok) {
    throw new PackageSignatureError('INVALID_SIGNATURE', `${label} Ed25519 签名校验失败（文件可能已被篡改）`)
  }
}
