/**
 * 零依赖确定性 `.gpkg`（POSIX ustar tar.gz）打包与 fail-closed 安全解压器（`decisions/0064`）。
 *
 * 安全红线：
 * - 严格校验 `archiveSha256`、压缩体积上限（10MB）、解压总字节上限（25MB）与总文件数上限（200）；
 * - 拒绝所有符号链接、硬链接、设备文件、FIFO 与扩展头伪造；
 * - 拒绝绝对路径、反斜杠、`..` 穿越、隐藏段与重复路径；
 * - 解压落盘后复算整目录 `sha256`（`computePackageDirectoryHash`），强制等于签名的 `dirSha256`。
 */
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { computePackageDirectoryHash } from './loader'

export const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024
export const MAX_UNPACKED_BYTES = 25 * 1024 * 1024
export const MAX_PACKAGE_FILES = 200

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

/** 将合法包目录确定性打包为 `.gpkg`（gzip-compressed POSIX ustar tar）。 */
export function packDirectoryToGpkg(dirPath: string): {
  archive: Buffer
  archiveSha256: string
  dirSha256: string
} {
  const dirSha256 = computePackageDirectoryHash(dirPath)
  const files = collectFilesSorted(dirPath, '')
  if (files.length > MAX_PACKAGE_FILES) {
    throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `包文件数超过上限 ${MAX_PACKAGE_FILES}`)
  }

  const chunks: Buffer[] = []
  let totalBytes = 0
  for (const relPath of files) {
    const content = readFileSync(join(dirPath, relPath))
    totalBytes += content.length
    if (totalBytes > MAX_UNPACKED_BYTES) {
      throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `包解压总字节超过上限 ${MAX_UNPACKED_BYTES}`)
    }
    chunks.push(buildTarHeader(relPath, content.length))
    chunks.push(content)
    const remainder = content.length % TAR_BLOCK
    if (remainder !== 0) chunks.push(Buffer.alloc(TAR_BLOCK - remainder))
  }
  // 标准 tar 结束双零块（1024B）。
  chunks.push(Buffer.alloc(TAR_BLOCK * 2))

  const tarBuffer = Buffer.concat(chunks)
  // 确定性 gzip：将头 mtime 字节（4..7）和 OS 字节（9）清零以保证跨平台逐字节一致。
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

/** 校验双哈希并安全解压 `.gpkg` 到目标空临时目录。 */
export async function unpackGpkgSafely(
  archive: Buffer,
  destDir: string,
  expected: { archiveSha256: string; dirSha256: string },
): Promise<{ dirSha256: string; fileCount: number }> {
  if (archive.length > MAX_ARCHIVE_BYTES) {
    throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `包体大小 ${archive.length} 超过上限 ${MAX_ARCHIVE_BYTES}`)
  }
  const actualArchiveSha = createHash('sha256').update(archive).digest('hex')
  if (actualArchiveSha !== expected.archiveSha256) {
    throw new PackageArchiveError(
      'ARCHIVE_HASH_MISMATCH',
      `包体 sha256 不匹配（期望 ${expected.archiveSha256}，实际 ${actualArchiveSha}）`,
    )
  }

  let tarBuffer: Buffer
  try {
    tarBuffer = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED_BYTES + TAR_BLOCK * (MAX_PACKAGE_FILES + 4) })
  } catch {
    throw new PackageArchiveError('ARCHIVE_CORRUPT', '无法解压 .gpkg（gzip 损坏或超出解压体积上限）')
  }
  if (tarBuffer.length % TAR_BLOCK !== 0) {
    throw new PackageArchiveError('ARCHIVE_CORRUPT', 'tar 流长度不是 512 字节整数倍')
  }

  const rootResolved = resolve(destDir)
  await mkdir(rootResolved, { recursive: true })

  const seenPaths = new Set<string>()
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

    // 仅允许普通文件（'0' = 48 或 '\0' = 0）与目录（'5' = 53）；符号链接('2')/硬链接('1')等全部拒收。
    const isRegularFile = typeFlag === 48 || typeFlag === 0
    const isDirectory = typeFlag === 53
    if (!isRegularFile && !isDirectory) {
      throw new PackageArchiveError(
        'UNSAFE_ARCHIVE_ENTRY',
        `包内包含禁止的条目类型（type=${String(typeFlag)}）：${rawName}`,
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
    if (fileCount > MAX_PACKAGE_FILES) {
      throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `包内文件数超过上限 ${MAX_PACKAGE_FILES}`)
    }
    unpackedBytes += size
    if (unpackedBytes > MAX_UNPACKED_BYTES) {
      throw new PackageArchiveError('ARCHIVE_TOO_LARGE', `解压总大小超过上限 ${MAX_UNPACKED_BYTES}`)
    }
    if (seenPaths.has(safeRel)) {
      throw new PackageArchiveError('UNSAFE_ARCHIVE_ENTRY', `包内存在重复文件路径：${safeRel}`)
    }
    seenPaths.add(safeRel)

    const targetFile = resolve(rootResolved, safeRel)
    assertInsideRoot(rootResolved, targetFile, safeRel)
    const content = tarBuffer.subarray(offset, offset + size)
    await mkdir(dirname(targetFile), { recursive: true })
    await writeFile(targetFile, content, { mode: 0o644 })
    offset += paddedSize
  }

  if (fileCount === 0) {
    throw new PackageArchiveError('ARCHIVE_CORRUPT', '包体为空，未包含任何文件')
  }

  const actualDirSha = computePackageDirectoryHash(rootResolved)
  if (actualDirSha !== expected.dirSha256) {
    throw new PackageArchiveError(
      'DIR_HASH_MISMATCH',
      `解压后整目录 sha256 不匹配（期望 ${expected.dirSha256}，实际 ${actualDirSha}）`,
    )
  }

  return { dirSha256: actualDirSha, fileCount }
}

function collectFilesSorted(dir: string, prefix: string): string[] {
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
    if (st.isDirectory()) {
      results.push(...collectFilesSorted(full, rel))
    } else {
      results.push(rel)
    }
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
  header[156] = 48 // '0' regular file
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
  if (sum !== expected) {
    throw new PackageArchiveError('ARCHIVE_CORRUPT', 'tar 头部校验和不匹配')
  }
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
    throw new PackageArchiveError('UNSAFE_ARCHIVE_ENTRY', `包内包含非法路径：${raw}`)
  }
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || segment.startsWith('.')) {
      throw new PackageArchiveError('UNSAFE_ARCHIVE_ENTRY', `包内包含禁止的路径段：${raw}`)
    }
  }
  return segments.join('/')
}

function assertInsideRoot(rootResolved: string, target: string, rel: string): void {
  const prefix = rootResolved.endsWith('/') ? rootResolved : `${rootResolved}/`
  if (target !== rootResolved && !target.startsWith(prefix)) {
    throw new PackageArchiveError('UNSAFE_ARCHIVE_ENTRY', `路径穿越超出目标目录：${rel}`)
  }
}

function isAllZero(buf: Buffer): boolean {
  for (const byte of buf) {
    if (byte !== 0) return false
  }
  return true
}
