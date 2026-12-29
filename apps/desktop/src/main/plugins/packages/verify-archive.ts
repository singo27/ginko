/**
 * 平台包 Ed25519 验签、确定性 `.gpkg` 安全解包与防 TOCTOU 目录加载器（v0.6.0 合并模块）。
 *
 * 合并原 `trust-roots.ts`、`archive.ts`、`loader.ts`、`content.ts`、`content-validation.ts`、`package-error.ts`、`utils.ts`：
 * - 修复 Windows 解包路径前缀校验（使用 `node:path` `sep` 替代硬编码 `'/'`）；
 * - 单次遍历安全树 + 单次读取全部文件算哈希再解析 `package.yaml` / `endpoints.yaml` / `schemas/*.json`（零 TOCTOU）；
 * - 彻底清退已退役的组件图校验、`scripts/`、`tools.yaml` 与 `sources/*.yaml`。
 */
import { createHash, createPublicKey, verify } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { compileJsonSchema } from '@ginko/control-plane'
import {
  MAX_PACKAGE_ARCHIVE_BYTES,
  MAX_PACKAGE_FILES,
  MAX_PACKAGE_UNPACKED_BYTES,
  validateEndpointDecl,
  validatePlatformPackageManifest,
  type DeclIssue,
  type EndpointDecl,
  type ManifestIssue,
  type PlatformPackageManifest,
} from '@ginko/desktop-contracts'
import { load as loadYaml } from 'js-yaml'

// ── 通用底层辅助 ──────────────────────────────────────────────────────────

export const MAX_ARCHIVE_BYTES = MAX_PACKAGE_ARCHIVE_BYTES
export const MAX_UNPACKED_BYTES = MAX_PACKAGE_UNPACKED_BYTES
export { MAX_PACKAGE_FILES }

export function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 拒绝跟随符号链接读取普通文件（防 `lstat` 到 `readFile` 之间的软链替换 TOCTOU；Windows 无 `O_NOFOLLOW` 时显式 `lstatSync` 兜底）。 */
export function readFileNoFollowSync(path: string): Buffer {
  const noFollowFlag = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
  if (noFollowFlag === 0 && lstatSync(path).isSymbolicLink()) {
    const err = new Error(`ELOOP: too many symbolic links encountered, open '${path}'`) as NodeJS.ErrnoException
    err.code = 'ELOOP'
    throw err
  }
  const fd = openSync(path, constants.O_RDONLY | noFollowFlag)
  try {
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

// ── Ed25519 官方信任根与签名校验 ──────────────────────────────────────────

/** `keyId → SPKI PEM 公钥` 映射表。 */
export type PackageTrustRoots = Readonly<Record<string, string>>

/** 仅非打包开发态生效的本地开发公钥环 JSON 文件路径（`{ "<keyId>": "<SPKI PEM>" }`）。 */
export const DEV_TRUST_ROOTS_FILE_ENV = 'GINKO_DEV_TRUST_ROOTS_FILE'

/** 官方商店签名密钥角色规划（商店与发版私钥分离，预留独立主/备轮换 `keyId` 槽位）。 */
export const OFFICIAL_STORE_KEY_IDS = Object.freeze({
  /** 当前已编入客户端信任根并激活的过渡商店 keyId（离线生成独立商店私钥并嵌入公钥后切至 `primary`）。 */
  active: 'ginko-official-2026',
  primary: 'ginko-store-2026',
  standby: 'ginko-store-2027-standby',
  legacy: 'ginko-official-2026',
})

/** 当前默认商店签名 `keyId`（必须始终存在于 `OFFICIAL_STORE_TRUST_ROOTS`）。 */
export const DEFAULT_OFFICIAL_STORE_KEY_ID = OFFICIAL_STORE_KEY_IDS.active

/** 编译内置的插件商店官方验签公钥环（支持按 `keyId` 平滑轮换并行公钥，与桌面发版公钥环严格分离）。 */
export const OFFICIAL_PACKAGE_TRUST_ROOTS: PackageTrustRoots = Object.freeze({
  'ginko-official-2026': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAQAK7YFiJle62mNqnVslf5bMQBGjstke91mlKNYb0EtE=',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
})

/** 语义化别名：明确表示该公钥环仅用于插件商店（`catalog.json` / `.meta.json`），不与桌面发版混用。 */
export const OFFICIAL_STORE_TRUST_ROOTS: PackageTrustRoots = OFFICIAL_PACKAGE_TRUST_ROOTS

export type SignedSignatureEnvelope = {
  algorithm: 'ed25519'
  keyId: string
  signature: string
}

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

/**
 * 解析运行期生效的插件验签公钥环（S8 fail-closed）：
 * - `isPackaged !== false`（生产打包态或缺省）硬忽略一切开发公钥环境变量，仅认 `OFFICIAL_PACKAGE_TRUST_ROOTS`；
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

export function verifyCatalogSignature(
  catalogBytes: Buffer,
  rawEnvelope: unknown,
  trustRoots: PackageTrustRoots = OFFICIAL_PACKAGE_TRUST_ROOTS,
): { keyId: string } {
  if (!isRecord(rawEnvelope)) throw new PackageSignatureError('INVALID_ENVELOPE', '签名文件必须是 JSON 对象')
  if (rawEnvelope['algorithm'] !== 'ed25519') {
    throw new PackageSignatureError('INVALID_ENVELOPE', '签名算法必须为 ed25519')
  }
  const keyId = rawEnvelope['keyId']
  const signature = rawEnvelope['signature']
  if (typeof keyId !== 'string' || keyId.trim() === '') {
    throw new PackageSignatureError('INVALID_ENVELOPE', '签名文件缺少有效 keyId')
  }
  if (typeof signature !== 'string' || signature.trim() === '') {
    throw new PackageSignatureError('INVALID_ENVELOPE', '签名文件缺少有效 signature')
  }
  verifyEd25519(catalogBytes, keyId, signature, trustRoots, 'catalog.json')
  return { keyId }
}

export function verifyReleaseMetaSignature(
  rawMeta: unknown,
  trustRoots: PackageTrustRoots = OFFICIAL_PACKAGE_TRUST_ROOTS,
): SignedReleaseMeta {
  if (!isRecord(rawMeta)) throw new PackageSignatureError('INVALID_ENVELOPE', '发行元信息必须是 JSON 对象')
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
  if (algorithm !== 'ed25519') throw new PackageSignatureError('INVALID_ENVELOPE', 'meta.algorithm 必须为 ed25519')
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
  verifyEd25519(canonicalReleaseMetaPayload(parsed), keyId, signature, trustRoots, `${id}@${version}.meta.json`)
  return parsed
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
  if (pem === undefined) throw new PackageSignatureError('UNKNOWN_KEY_ID', `${label} 缺少密钥：${keyId}`)
  const sigBuf = Buffer.from(signatureBase64, 'base64')
  if (sigBuf.length !== 64) {
    throw new PackageSignatureError('INVALID_SIGNATURE', `${label} Ed25519 签名长度非法`)
  }
  let ok = false
  try {
    ok = verify(null, payload, createPublicKey(pem), sigBuf)
  } catch {
    ok = false
  }
  if (!ok) {
    throw new PackageSignatureError('INVALID_SIGNATURE', `${label} Ed25519 签名校验失败（文件可能已被篡改）`)
  }
}

// ── 确定性 `.gpkg`（POSIX ustar tar.gz）安全打包与解包 ──────────────────────

const TAR_BLOCK = 512

export type PackageArchiveErrorCode =
  | 'ARCHIVE_TOO_LARGE'
  | 'ARCHIVE_HASH_MISMATCH'
  | 'ARCHIVE_CORRUPT'
  | 'UNSAFE_ARCHIVE_ENTRY'
  | 'DIR_HASH_MISMATCH'

export class PackageArchiveError extends Error {
  readonly code: PackageArchiveErrorCode

  constructor(code: PackageArchiveErrorCode, message: string) {
    super(message)
    this.name = 'PackageArchiveError'
    this.code = code
  }
}

/** 校验解压目标路径严格落在 `rootResolved` 内（兼容 POSIX `/` 与 Windows `\`）。 */
export function assertInsideRoot(rootResolved: string, target: string, rel: string, pathSep: string = sep): void {
  const prefix = rootResolved.endsWith(pathSep) ? rootResolved : `${rootResolved}${pathSep}`
  if (target !== rootResolved && !target.startsWith(prefix)) {
    throw new PackageArchiveError('UNSAFE_ARCHIVE_ENTRY', `路径穿越超出目标目录：${rel}`)
  }
}

export function packDirectoryToGpkg(dirPath: string): {
  archive: Buffer
  archiveSha256: string
  dirSha256: string
} {
  const dirSha256 = computePackageDirectoryHash(dirPath)
  const files = collectArchiveFilesSorted(dirPath, '')
  if (files.length > MAX_PACKAGE_FILES) {
    throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `包文件数超过上限 ${MAX_PACKAGE_FILES}`)
  }

  const chunks: Buffer[] = []
  let totalBytes = 0
  for (const relPath of files) {
    const content = readFileNoFollowSync(join(dirPath, relPath))
    totalBytes += content.length
    if (totalBytes > MAX_UNPACKED_BYTES) {
      throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `包解压总字节超过上限 ${MAX_UNPACKED_BYTES}`)
    }
    chunks.push(buildTarHeader(relPath, content.length))
    chunks.push(content)
    const remainder = content.length % TAR_BLOCK
    if (remainder !== 0) chunks.push(Buffer.alloc(TAR_BLOCK - remainder))
  }
  chunks.push(Buffer.alloc(TAR_BLOCK * 2))

  const tarBuffer = Buffer.concat(chunks)
  const archive = gzipSync(tarBuffer, { level: 9 })
  archive[4] = 0
  archive[5] = 0
  archive[6] = 0
  archive[7] = 0
  archive[9] = 3
  if (archive.length > MAX_ARCHIVE_BYTES) {
    throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `包体超过上限 ${MAX_ARCHIVE_BYTES} 字节`)
  }
  const archiveSha256 = createHash('sha256').update(archive).digest('hex')
  return { archive, archiveSha256, dirSha256 }
}

/** 通用 POSIX ustar `.tar.gz` 安全流式解包器（供 `.gpkg` 与 `nativeRuntimes` 共用）。 */
export async function unpackTarGzSafely(
  archive: Buffer,
  destDir: string,
  limits: {
    readonly maxArchiveBytes: number
    readonly maxUnpackedBytes: number
    readonly maxFiles: number
    readonly expectedArchiveSha256?: string
  },
): Promise<{ fileCount: number; unpackedBytes: number; files: string[] }> {
  if (archive.length > limits.maxArchiveBytes) {
    throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `归档大小 ${archive.length} 超过上限 ${limits.maxArchiveBytes}`)
  }
  if (limits.expectedArchiveSha256 !== undefined) {
    const actualArchiveSha = createHash('sha256').update(archive).digest('hex')
    if (actualArchiveSha !== limits.expectedArchiveSha256) {
      throw new PackageArchiveError(
        'ARCHIVE_HASH_MISMATCH',
        `归档 sha256 不匹配（期望 ${limits.expectedArchiveSha256}，实际 ${actualArchiveSha}）`,
      )
    }
  }

  let tarBuffer: Buffer
  try {
    tarBuffer = gunzipSync(archive, { maxOutputLength: limits.maxUnpackedBytes + TAR_BLOCK * (limits.maxFiles + 8) })
  } catch {
    throw new PackageArchiveError('ARCHIVE_CORRUPT', '无法解压 tar.gz（gzip 损坏或超出解压体积上限）')
  }
  if (tarBuffer.length % TAR_BLOCK !== 0) {
    throw new PackageArchiveError('ARCHIVE_CORRUPT', 'tar 流长度不是 512 字节整数倍')
  }

  const rootResolved = resolve(destDir)
  await mkdir(rootResolved, { recursive: true })

  const seenPaths = new Set<string>()
  const extractedFiles: string[] = []
  let fileCount = 0
  let unpackedBytes = 0
  let offset = 0

  while (offset + TAR_BLOCK <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + TAR_BLOCK)
    offset += TAR_BLOCK
    if (isAllZero(header)) break

    verifyTarChecksum(header)
    const typeFlag = header[156]
    const rawName = readTarPath(header)
    const size = parseTarOctal(header.subarray(124, 136))

    const isRegularFile = typeFlag === 48 || typeFlag === 0
    const isDirectory = typeFlag === 53
    if (!isRegularFile && !isDirectory) {
      throw new PackageArchiveError(
        'UNSAFE_ARCHIVE_ENTRY',
        `归档包含禁止的条目类型（type=${String(typeFlag)}）：${rawName}`,
      )
    }

    const safeRel = sanitizeTarRelativePath(rawName, isDirectory)
    const paddedSize = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    if (offset + paddedSize > tarBuffer.length) {
      throw new PackageArchiveError('ARCHIVE_CORRUPT', `tar 条目截断：${safeRel}`)
    }

    if (isDirectory) {
      if (size !== 0) throw new PackageArchiveError('ARCHIVE_CORRUPT', `目录条目大小必须为 0：${safeRel}`)
      const dirTarget = resolve(rootResolved, safeRel)
      assertInsideRoot(rootResolved, dirTarget, safeRel)
      await mkdir(dirTarget, { recursive: true })
      offset += paddedSize
      continue
    }

    fileCount += 1
    if (fileCount > limits.maxFiles) {
      throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `归档内文件数超过上限 ${limits.maxFiles}`)
    }
    unpackedBytes += size
    if (unpackedBytes > limits.maxUnpackedBytes) {
      throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `解压总大小超过上限 ${limits.maxUnpackedBytes}`)
    }
    const normalizedPathKey = safeRel.toLowerCase()
    if (seenPaths.has(normalizedPathKey)) {
      throw new PackageArchiveError('UNSAFE_ARCHIVE_ENTRY', `归档内存在重复或仅大小写不同的文件路径：${safeRel}`)
    }
    seenPaths.add(normalizedPathKey)

    const targetFile = resolve(rootResolved, safeRel)
    assertInsideRoot(rootResolved, targetFile, safeRel)
    const content = tarBuffer.subarray(offset, offset + size)
    await mkdir(dirname(targetFile), { recursive: true })
    await writeFile(targetFile, content, { mode: 0o644 })
    extractedFiles.push(safeRel)
    offset += paddedSize
  }

  if (fileCount === 0) {
    throw new PackageArchiveError('ARCHIVE_CORRUPT', '归档为空，未包含任何文件')
  }
  return { fileCount, unpackedBytes, files: extractedFiles }
}

/** 校验双哈希并安全解压 `.gpkg` 到目标空临时目录。 */
export async function unpackGpkgSafely(
  archive: Buffer,
  destDir: string,
  expected: { archiveSha256: string; dirSha256: string },
): Promise<{ dirSha256: string; fileCount: number }> {
  const { fileCount } = await unpackTarGzSafely(archive, destDir, {
    maxArchiveBytes: MAX_ARCHIVE_BYTES,
    maxUnpackedBytes: MAX_UNPACKED_BYTES,
    maxFiles: MAX_PACKAGE_FILES,
    expectedArchiveSha256: expected.archiveSha256,
  })
  const actualDirSha = computePackageDirectoryHash(resolve(destDir))
  if (actualDirSha !== expected.dirSha256) {
    throw new PackageArchiveError(
      'DIR_HASH_MISMATCH',
      `解压后整目录 sha256 不匹配（期望 ${expected.dirSha256}，实际 ${actualDirSha}）`,
    )
  }
  return { dirSha256: actualDirSha, fileCount }
}

function collectArchiveFilesSorted(dir: string, prefix: string): string[] {
  const results: string[] = []
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )
  for (const entry of entries) {
    const full = join(dir, entry.name)
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const st = lstatSync(full)
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
      throw new PackageArchiveError('UNSAFE_ARCHIVE_ENTRY', `打包禁止符号链接或特殊文件：${rel}`)
    }
    if (st.isDirectory()) results.push(...collectArchiveFilesSorted(full, rel))
    else results.push(rel)
  }
  return results
}

function buildTarHeader(relPath: string, size: number): Buffer {
  const header = Buffer.alloc(TAR_BLOCK)
  const { name, prefix } = splitUstarPath(relPath)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = 48
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  if (prefix !== '') header.write(prefix, 345, 155, 'utf8')

  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function splitUstarPath(relPath: string): { name: string; prefix: string } {
  const bytes = Buffer.byteLength(relPath, 'utf8')
  if (bytes <= 100) return { name: relPath, prefix: '' }
  const slash = relPath.lastIndexOf('/')
  if (slash > 0) {
    const prefix = relPath.slice(0, slash)
    const name = relPath.slice(slash + 1)
    if (Buffer.byteLength(name, 'utf8') <= 100 && Buffer.byteLength(prefix, 'utf8') <= 155) {
      return { name, prefix }
    }
  }
  throw new PackageArchiveError('UNSAFE_ARCHIVE_ENTRY', `文件路径过长，超出 ustar 限制：${relPath}`)
}

function readTarPath(header: Buffer): string {
  const name = readNullTerminated(header.subarray(0, 100))
  const prefix = readNullTerminated(header.subarray(345, 500))
  return prefix === '' ? name : `${prefix}/${name}`
}

function readNullTerminated(buf: Buffer): string {
  const zero = buf.indexOf(0)
  return (zero === -1 ? buf : buf.subarray(0, zero)).toString('utf8')
}

function parseTarOctal(buf: Buffer): number {
  const raw = readNullTerminated(buf).trim()
  if (raw === '') return 0
  if (!/^[0-7]+$/.test(raw)) {
    throw new PackageArchiveError('ARCHIVE_CORRUPT', `tar 头部八进制字段非法：${raw}`)
  }
  return Number.parseInt(raw, 8)
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseTarOctal(header.subarray(148, 156))
  let sum = 0
  for (let i = 0; i < TAR_BLOCK; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0)
  }
  if (sum !== expected) throw new PackageArchiveError('ARCHIVE_CORRUPT', 'tar 头部校验和不匹配')
}

function sanitizeTarRelativePath(raw: string, isDirectory: boolean): string {
  let normalized = raw.replace(/^\.\//, '')
  if (isDirectory) normalized = normalized.replace(/\/+$/, '')
  if (
    normalized === '' ||
    normalized.startsWith('/') ||
    normalized.includes('\\') ||
    normalized.includes('\0') ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    throw new PackageArchiveError('UNSAFE_ARCHIVE_ENTRY', `归档包含非法路径：${raw}`)
  }
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || segment.startsWith('.')) {
      throw new PackageArchiveError('UNSAFE_ARCHIVE_ENTRY', `归档包含禁止的路径段：${raw}`)
    }
  }
  return segments.join('/')
}

function isAllZero(buf: Buffer): boolean {
  for (const byte of buf) {
    if (byte !== 0) return false
  }
  return true
}

// ── 平台包目录防 TOCTOU 加载器（package.yaml + endpoints.yaml + schemas/*.json）──

export type PackageLoadErrorCode =
  | 'MISSING_MANIFEST'
  | 'INVALID_YAML'
  | 'INVALID_MANIFEST'
  | 'INVALID_CONTENT'
  | 'UNSAFE_PATH'
  | 'HASH_MISMATCH'
  | 'IO_ERROR'

export class PackageLoadError extends Error {
  readonly code: PackageLoadErrorCode
  readonly issues?: readonly ManifestIssue[]

  constructor(
    code: PackageLoadErrorCode,
    message: string,
    options: { cause?: unknown; issues?: readonly ManifestIssue[] } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PackageLoadError'
    this.code = code
    if (options.issues !== undefined) this.issues = options.issues
  }
}

export type PackageDeclarations = {
  readonly endpoints: ReadonlyMap<string, EndpointDecl>
  readonly schemas: ReadonlyMap<string, Record<string, unknown>>
}

export type LoadedPackage = {
  readonly dir: string
  readonly hash: string
  readonly manifest: PlatformPackageManifest
  readonly hasCompanion: boolean
  readonly declarations: PackageDeclarations
}

export type PackageScanFailure = {
  readonly dir: string
  readonly code: PackageLoadErrorCode
  readonly message: string
}

export type PackageScanResult = {
  readonly loaded: LoadedPackage[]
  readonly failed: PackageScanFailure[]
}

const PACKAGE_DIRECTORY_PATTERN = /^([A-Za-z0-9][A-Za-z0-9_.-]*)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

export function parsePackageDirectoryName(name: string): { id: string; version: string } | undefined {
  const match = PACKAGE_DIRECTORY_PATTERN.exec(name)
  if (match === null) return undefined
  const id = match[1]
  const version = match[2]
  if (id === undefined || version === undefined) return undefined
  return { id, version }
}

type PackageFile = {
  relativePath: string
  absolutePath: string
}

export function computePackageDirectoryHash(dir: string): string {
  return readAndHashPackageFiles(collectPackageTree(dir).files).hash
}

/**
 * 加载单个包目录：
 * 安全树校验 → 单次读全量字节并计算整目录哈希 → `expectedHash` 核验 → 从已验哈希字节解析
 * `package.yaml` / `endpoints.yaml` / `schemas/*.json` → 校验扩展入口与旁路运行时文件存在。
 */
export async function loadPackageDirectory(dir: string, expectedHash?: string): Promise<LoadedPackage> {
  const { files, directories } = collectPackageTree(dir)
  const { hash, fileBytes } = readAndHashPackageFiles(files)
  if (expectedHash !== undefined && hash !== expectedHash) {
    throw new PackageLoadError('HASH_MISMATCH', `包目录哈希不匹配（期望 ${expectedHash}，实际 ${hash}）：${dir}`)
  }

  const manifestBytes = fileBytes.get('package.yaml')
  if (manifestBytes === undefined) {
    if (directories.has('package.yaml')) {
      throw new PackageLoadError('IO_ERROR', `无法读取 package.yaml：${dir}`)
    }
    throw new PackageLoadError('MISSING_MANIFEST', `包目录缺少 package.yaml：${dir}`)
  }
  let parsed: unknown
  try {
    parsed = loadYaml(manifestBytes.toString('utf8'))
  } catch (error) {
    throw new PackageLoadError('INVALID_YAML', `package.yaml 不是合法 YAML：${dir}`, { cause: error })
  }

  const validation = validatePlatformPackageManifest(parsed)
  if (!validation.ok) {
    const detail = validation.issues.map((entry) => entry.message).join('; ')
    throw new PackageLoadError('INVALID_MANIFEST', `package.yaml 清单校验失败：${detail}`, {
      issues: validation.issues,
    })
  }

  const directoryName = parsePackageDirectoryName(basename(dir))
  if (directoryName === undefined) {
    throw new PackageLoadError('INVALID_CONTENT', `包目录名必须形如 <id>@<semver>：${basename(dir)}`)
  }
  if (validation.manifest.id !== directoryName.id) {
    throw new PackageLoadError(
      'INVALID_CONTENT',
      `包目录名 id ${directoryName.id} 与 manifest.id ${validation.manifest.id} 不一致：${dir}`,
    )
  }
  if (validation.manifest.version !== directoryName.version) {
    throw new PackageLoadError(
      'INVALID_CONTENT',
      `包目录名 version ${directoryName.version} 与 manifest.version ${validation.manifest.version} 不一致：${dir}`,
    )
  }

  // 校验声明的 extensionEntry 与 nativeRuntimes[].manifestPath 均已落盘并纳入整目录哈希
  if (validation.manifest.extensionEntry !== undefined && !fileBytes.has(validation.manifest.extensionEntry)) {
    throw new PackageLoadError(
      'INVALID_CONTENT',
      `清单声明的 extensionEntry 文件不存在：${validation.manifest.extensionEntry}`,
    )
  }
  for (const ref of validation.manifest.nativeRuntimes ?? []) {
    if (!fileBytes.has(ref.manifestPath)) {
      throw new PackageLoadError('INVALID_CONTENT', `清单声明的 nativeRuntimes 清单不存在：${ref.manifestPath}`)
    }
  }

  const declarations = loadPackageDeclarations(dir, validation.manifest, fileBytes, directories)
  const hasCompanion = fileBytes.has('companion/companion.json')
  return { dir, hash, manifest: validation.manifest, hasCompanion, declarations }
}

export async function scanPackageRoot(root: string): Promise<PackageScanResult> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return { loaded: [], failed: [] }
    throw new PackageLoadError('IO_ERROR', `无法读取包注册根：${root}`, { cause: error })
  }

  const directoryNames = entries
    .filter(
      (entry) =>
        entry.isDirectory() && !entry.name.startsWith('.') && parsePackageDirectoryName(entry.name) !== undefined,
    )
    .map((entry) => entry.name)
    .sort()

  const loaded: LoadedPackage[] = []
  const failed: PackageScanFailure[] = []
  for (const name of directoryNames) {
    const dir = join(root, name)
    try {
      loaded.push(await loadPackageDirectory(dir))
    } catch (error) {
      if (error instanceof PackageLoadError) {
        failed.push({ dir, code: error.code, message: error.message })
      } else {
        failed.push({ dir, code: 'IO_ERROR', message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  return { loaded, failed }
}

function loadPackageDeclarations(
  dir: string,
  manifest: PlatformPackageManifest,
  files: ReadonlyMap<string, Buffer>,
  directories: ReadonlySet<string>,
): PackageDeclarations {
  const endpoints = loadEndpointsFromSnapshot(dir, manifest, files, directories)
  const schemas = loadSchemasFromSnapshot(dir, files)
  validateEndpointSchemasAndOrigins(manifest, endpoints, schemas)
  return { endpoints, schemas }
}

function loadEndpointsFromSnapshot(
  dir: string,
  _manifest: PlatformPackageManifest,
  files: ReadonlyMap<string, Buffer>,
  directories: ReadonlySet<string>,
): Map<string, EndpointDecl> {
  const relativePath = 'endpoints.yaml'
  if (directories.has(relativePath)) {
    throw new PackageLoadError('IO_ERROR', `无法读取 ${relativePath}：${dir}`)
  }
  const bytes = files.get(relativePath)
  const declarations = new Map<string, EndpointDecl>()
  if (bytes === undefined) return declarations

  let root: unknown
  try {
    root = loadYaml(bytes.toString('utf8'))
  } catch (error) {
    throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 不是合法 YAML：${dir}`, { cause: error })
  }
  const items = Array.isArray(root)
    ? root
    : isRecord(root) && Array.isArray(root['endpoints'])
      ? root['endpoints']
      : null
  if (items === null) {
    throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 顶层必须是数组或 { endpoints: [...] }`)
  }
  for (const [index, item] of items.entries()) {
    const result = validateEndpointDecl(item)
    if (!result.ok) {
      throw new PackageLoadError(
        'INVALID_CONTENT',
        `${relativePath} 第 ${index + 1} 条端点声明校验失败：${formatDeclIssues(result.issues)}`,
      )
    }
    if (declarations.has(result.decl.id)) {
      throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 中端点 id 重复：${result.decl.id}`)
    }
    declarations.set(result.decl.id, result.decl)
  }
  return declarations
}

function loadSchemasFromSnapshot(
  dir: string,
  files: ReadonlyMap<string, Buffer>,
): Map<string, Record<string, unknown>> {
  if (files.has('schemas')) {
    throw new PackageLoadError('IO_ERROR', `无法读取目录 schemas：${dir}`)
  }
  const schemas = new Map<string, Record<string, unknown>>()
  const prefix = 'schemas/'
  const matched = [...files.keys()]
    .filter((relPath) => {
      if (!relPath.startsWith(prefix)) return false
      const tail = relPath.slice(prefix.length)
      return !tail.includes('/') && /\.json$/i.test(tail)
    })
    .sort()

  for (const relativePath of matched) {
    const bytes = files.get(relativePath)
    if (bytes === undefined) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(bytes.toString('utf8'))
    } catch (error) {
      throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 不是合法 JSON：${dir}`, { cause: error })
    }
    if (!isRecord(parsed)) {
      throw new PackageLoadError('INVALID_CONTENT', `${relativePath} 必须是 JSON Schema 对象：${dir}`)
    }
    try {
      compileJsonSchema(parsed)
    } catch (error) {
      throw new PackageLoadError(
        'INVALID_CONTENT',
        `${relativePath} 包含非法或未支持的 JSON Schema 关键字：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    schemas.set(`./${relativePath}`, parsed)
  }
  return schemas
}

function validateEndpointSchemasAndOrigins(
  manifest: PlatformPackageManifest,
  endpoints: ReadonlyMap<string, EndpointDecl>,
  schemas: ReadonlyMap<string, Record<string, unknown>>,
): void {
  const originSet = new Set(manifest.origins)
  const problems: string[] = []
  for (const endpoint of endpoints.values()) {
    if (!originSet.has(endpoint.origin)) {
      problems.push(`endpoints.yaml：端点 ${endpoint.id} 的 origin ${endpoint.origin} 不在 manifest.origins 白名单内`)
    }
    if (endpoint.gate !== undefined) {
      const expectedCap = `endpoint:${manifest.id}.${endpoint.id}`
      if (endpoint.gate.capability !== expectedCap) {
        problems.push(
          `endpoints.yaml：端点 ${endpoint.id} 的 gate.capability 必须为 ${expectedCap}（收到 ${endpoint.gate.capability}）`,
        )
      }
    }
    const schemaRef = endpoint.response.schema
    if (schemaRef !== undefined && !schemas.has(schemaRef)) {
      problems.push(`endpoints.yaml：端点 ${endpoint.id} 的 response.schema ${schemaRef} 在 schemas/ 中没有对应文件`)
    }
  }
  if (problems.length > 0) {
    throw new PackageLoadError('INVALID_CONTENT', `包内容交叉校验失败：${problems.join('; ')}`)
  }
}

function formatDeclIssues(issues: readonly DeclIssue[]): string {
  return issues.map((item) => (item.path === undefined ? item.message : `${item.path}: ${item.message}`)).join('; ')
}

function collectPackageTree(dir: string): { files: PackageFile[]; directories: Set<string> } {
  let rootStat
  try {
    rootStat = lstatSync(dir)
  } catch (error) {
    if (isNotFound(error)) throw new PackageLoadError('MISSING_MANIFEST', `包目录不存在：${dir}`, { cause: error })
    throw new PackageLoadError('IO_ERROR', `无法读取包目录：${dir}`, { cause: error })
  }
  if (rootStat.isSymbolicLink()) throw new PackageLoadError('UNSAFE_PATH', `包目录不得是符号链接：${dir}`)
  if (!rootStat.isDirectory()) throw new PackageLoadError('IO_ERROR', `包路径不是目录：${dir}`)

  const files: PackageFile[] = []
  const directories = new Set<string>()
  walkPackageDirectory(dir, '', files, directories)
  files.sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  )
  return { files, directories }
}

function walkPackageDirectory(
  baseDir: string,
  relativeDir: string,
  out: PackageFile[],
  directories: Set<string>,
): void {
  const absoluteDir = relativeDir === '' ? baseDir : join(baseDir, relativeDir)
  let entries
  try {
    entries = readdirSync(absoluteDir, { withFileTypes: true })
  } catch (error) {
    throw new PackageLoadError('IO_ERROR', `无法读取包目录：${absoluteDir}`, { cause: error })
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (const entry of entries) {
    const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
    const absolutePath = join(baseDir, relativePath)
    let stat
    try {
      stat = lstatSync(absolutePath)
    } catch (error) {
      throw new PackageLoadError('IO_ERROR', `无法读取包内路径：${relativePath}`, { cause: error })
    }
    if (stat.isSymbolicLink()) throw new PackageLoadError('UNSAFE_PATH', `包目录不得包含符号链接：${relativePath}`)
    if (stat.isDirectory()) {
      directories.add(relativePath)
      walkPackageDirectory(baseDir, relativePath, out, directories)
      continue
    }
    if (!stat.isFile()) throw new PackageLoadError('UNSAFE_PATH', `包目录只允许普通文件与目录：${relativePath}`)
    out.push({ relativePath, absolutePath })
  }
}

function readAndHashPackageFiles(files: readonly PackageFile[]): { hash: string; fileBytes: Map<string, Buffer> } {
  const hash = createHash('sha256')
  const fileBytes = new Map<string, Buffer>()
  for (const file of files) {
    let bytes: Buffer
    try {
      bytes = readFileNoFollowSync(file.absolutePath)
    } catch (error) {
      throw new PackageLoadError('IO_ERROR', `无法读取包内文件：${file.relativePath}`, { cause: error })
    }
    fileBytes.set(file.relativePath, bytes)
    hash.update(file.relativePath, 'utf8')
    hash.update('\0')
    hash.update(String(bytes.byteLength), 'utf8')
    hash.update('\0')
    hash.update(bytes)
  }
  return { hash: hash.digest('hex'), fileBytes }
}
