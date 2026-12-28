/**
 * 通用旁路原生运行时（`nativeRuntimes`）宿主代理下载、SHA-256 验签与安全解包器（v0.6.0）。
 *
 * 边界纪律：
 * - 开源底座完全平台/引擎无关（零具体数据库或原生引擎名称）；
 * - 每个声明在 `package.yaml` 的 `nativeRuntimes[].manifestPath` 均已纳入 `.gpkg` 的 Ed25519 + `dirSha256` 验签；
 * - 宿主按 `${platform}-${arch}` 从同源官方订阅源下载归档，强制 `archiveSha256` + 流式体积上限 + 逐文件 `integrity` 校验，
 *   解包落盘至 `<userData>/plugin-runtimes/<packageId>/<runtimeId>@<version>/<platform>-<arch>/`，
 *   通过 `GINKO_PLUGIN_RUNTIME_DIR` 注入伴生进程。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import type { NativeRuntimeManifest, NativeRuntimeTarget } from '@ginko/desktop-contracts'
import {
  assertSafeRelativeAssetPath,
  fetchWithTimeout,
  trimTrailingSlash,
  type StoreFetchFn,
  type StoreFetchOptions,
} from './feeds'
import {
  assertInsideRoot,
  isRecord,
  readFileNoFollowSync,
  unpackTarGzSafely,
  type LoadedPackage,
} from './verify-archive'

export const PLUGIN_RUNTIMES_DIRNAME = 'plugin-runtimes'
export const MAX_NATIVE_RUNTIME_ARCHIVE_BYTES = 128 * 1024 * 1024
export const MAX_NATIVE_RUNTIME_UNPACKED_BYTES = 256 * 1024 * 1024
export const MAX_NATIVE_RUNTIME_FILES = 1_000
const NATIVE_RUNTIME_DOWNLOAD_TIMEOUT_MS = 120_000

const SHA256_HEX = /^[0-9a-f]{64}$/
const RUNTIME_ID_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/
const TARGET_KEY_PATTERN = /^[a-z0-9]+-[a-z0-9]+$/

export function nativeRuntimeRootForPackage(userDataDir: string, packageId: string): string {
  return join(userDataDir, PLUGIN_RUNTIMES_DIRNAME, packageId)
}

export function nativeRuntimeInstallDir(
  userDataDir: string,
  packageId: string,
  runtimeId: string,
  version: string,
  platformArch: string,
): string {
  return join(nativeRuntimeRootForPackage(userDataDir, packageId), `${runtimeId}@${version}`, platformArch)
}

function assertSafeRelPath(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new GinkoError('PACKAGE_INVALID', `nativeRuntime 清单字段非法：${field}`)
  }
  const value = raw.trim()
  if (
    value.startsWith('/') ||
    value.includes('\\') ||
    value.includes('\0') ||
    /^[A-Za-z]:/.test(value) ||
    value.split('/').some((seg) => seg === '' || seg === '.' || seg === '..' || seg.startsWith('.'))
  ) {
    throw new GinkoError(
      'PACKAGE_INVALID',
      `nativeRuntime 路径非法（禁止穿越/绝对路径/盘符/隐藏段）：${field}=${value}`,
    )
  }
  return value
}

/** 严格校验 `NativeRuntimeManifest`（fail-closed）。 */
export function parseNativeRuntimeManifest(raw: unknown, fallbackRuntimeId = 'runtime'): NativeRuntimeManifest {
  if (!isRecord(raw)) throw new GinkoError('PACKAGE_INVALID', 'nativeRuntime 清单必须是 JSON 对象')
  if (raw['schemaVersion'] !== 1) throw new GinkoError('PACKAGE_INVALID', 'nativeRuntime.schemaVersion 必须为 1')
  const runtimeId =
    typeof raw['runtimeId'] === 'string' && raw['runtimeId'].trim() !== '' ? raw['runtimeId'].trim() : fallbackRuntimeId
  if (!RUNTIME_ID_PATTERN.test(runtimeId) || runtimeId.includes('..')) {
    throw new GinkoError('PACKAGE_INVALID', `nativeRuntime.runtimeId 非法：${runtimeId}`)
  }
  const version = typeof raw['version'] === 'string' ? raw['version'].trim() : ''
  if (!VERSION_PATTERN.test(version) || version.includes('..')) {
    throw new GinkoError('PACKAGE_INVALID', `nativeRuntime.version 非法：${version}`)
  }
  const rawTargets = raw['targets']
  if (!isRecord(rawTargets) || Object.keys(rawTargets).length === 0) {
    throw new GinkoError('PACKAGE_INVALID', 'nativeRuntime.targets 必须是非空对象')
  }

  const targets: Record<string, NativeRuntimeTarget> = {}
  for (const [key, entry] of Object.entries(rawTargets)) {
    if (!TARGET_KEY_PATTERN.test(key)) {
      throw new GinkoError('PACKAGE_INVALID', `nativeRuntime.targets 含非法平台键：${key}`)
    }
    if (!isRecord(entry)) throw new GinkoError('PACKAGE_INVALID', `nativeRuntime.targets.${key} 必须是对象`)
    const fileName = assertSafeRelativeAssetPath(entry['fileName'], `targets.${key}.fileName`)
    const archiveSha256 = typeof entry['archiveSha256'] === 'string' ? entry['archiveSha256'] : ''
    if (!SHA256_HEX.test(archiveSha256)) {
      throw new GinkoError('PACKAGE_INVALID', `nativeRuntime.targets.${key}.archiveSha256 必须是 64 位小写 hex`)
    }
    const unpackedBytes = entry['unpackedBytes']
    if (
      typeof unpackedBytes !== 'number' ||
      !Number.isInteger(unpackedBytes) ||
      unpackedBytes <= 0 ||
      unpackedBytes > MAX_NATIVE_RUNTIME_UNPACKED_BYTES
    ) {
      throw new GinkoError('PACKAGE_INVALID', `nativeRuntime.targets.${key}.unpackedBytes 非法或超出上限`)
    }
    const entryRelPath = assertSafeRelPath(entry['entryRelPath'], `targets.${key}.entryRelPath`)
    const rawIntegrity = entry['integrity']
    if (!isRecord(rawIntegrity) || Object.keys(rawIntegrity).length === 0) {
      throw new GinkoError('PACKAGE_INVALID', `nativeRuntime.targets.${key}.integrity 必须是非空映射`)
    }
    const integrity: Record<string, string> = {}
    for (const [relFile, hash] of Object.entries(rawIntegrity)) {
      const safeRel = assertSafeRelPath(relFile, `targets.${key}.integrity`)
      if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) {
        throw new GinkoError(
          'PACKAGE_INVALID',
          `nativeRuntime.targets.${key}.integrity[${safeRel}] 必须是 64 位小写 hex`,
        )
      }
      integrity[safeRel] = hash
    }
    if (!Object.hasOwn(integrity, entryRelPath)) {
      throw new GinkoError('PACKAGE_INVALID', `nativeRuntime.targets.${key}.integrity 必须覆盖 entryRelPath`)
    }
    const extractRaw = entry['extract']
    if (extractRaw !== undefined && extractRaw !== 'tar.gz' && extractRaw !== 'raw') {
      throw new GinkoError('PACKAGE_INVALID', `nativeRuntime.targets.${key}.extract 必须为 tar.gz 或 raw`)
    }
    targets[key] = {
      fileName,
      archiveSha256,
      unpackedBytes,
      entryRelPath,
      integrity,
      ...(extractRaw === undefined ? {} : { extract: extractRaw }),
    }
  }
  return { schemaVersion: 1, runtimeId, version, targets }
}

async function verifyInstalledRuntimeIntegrity(destDir: string, target: NativeRuntimeTarget): Promise<boolean> {
  if (!existsSync(destDir)) return false
  const rootResolved = resolve(destDir)
  for (const [relPath, expectedSha] of Object.entries(target.integrity)) {
    const absPath = resolve(rootResolved, relPath)
    try {
      assertInsideRoot(rootResolved, absPath, relPath)
      const st = lstatSync(absPath)
      if (st.isSymbolicLink() || !st.isFile()) return false
      const actual = createHash('sha256').update(readFileNoFollowSync(absPath)).digest('hex')
      if (actual !== expectedSha) return false
    } catch {
      return false
    }
  }
  return true
}

async function readResponseBytesWithLimit(
  resp: { body?: ReadableStream<Uint8Array> | null; arrayBuffer(): Promise<ArrayBuffer> },
  maxBytes: number,
): Promise<Buffer> {
  if (resp.body !== undefined && resp.body !== null) {
    const reader = resp.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        if (next.value !== undefined && next.value.byteLength > 0) {
          total += next.value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined)
            throw new GinkoError('PACKAGE_INVALID', `旁路原生运行时归档超出体积上限（${maxBytes}B）`, {
              packageCode: 'NATIVE_RUNTIME_TOO_LARGE',
            })
          }
          chunks.push(Buffer.from(next.value))
        }
      }
      return Buffer.concat(chunks, total)
    } finally {
      reader.releaseLock()
    }
  }
  const buf = Buffer.from(await resp.arrayBuffer())
  if (buf.byteLength > maxBytes) {
    throw new GinkoError('PACKAGE_INVALID', `旁路原生运行时归档超出体积上限（${maxBytes}B）`, {
      packageCode: 'NATIVE_RUNTIME_TOO_LARGE',
    })
  }
  return buf
}

export type ProvisionNativeRuntimesOptions = {
  readonly userDataDir: string
  readonly loaded: LoadedPackage
  readonly registryUrl: string
  readonly fetchImpl: StoreFetchFn
  readonly fetchOptions?: StoreFetchOptions
  readonly platformArch?: string
}

export type ProvisionedNativeRuntime = {
  readonly runtimeId: string
  readonly version: string
  readonly platformArch: string
  readonly installDir: string
  readonly entryPath: string
  readonly cached: boolean
}

/**
 * 为已验签安装包拉取并验签全部声明的 `nativeRuntimes`：
 * 命中完整 SHA-256 缓存直接复用，否则经官方源代理下载、流式体积限制、验双哈希后原子落盘。
 */
export async function ensureNativeRuntimesForPackage(
  options: ProvisionNativeRuntimesOptions,
): Promise<ProvisionedNativeRuntime[]> {
  const refs = options.loaded.manifest.nativeRuntimes
  if (refs === undefined || refs.length === 0) return []

  const platformArch = options.platformArch ?? `${process.platform}-${process.arch}`
  const baseUrl = trimTrailingSlash(options.registryUrl)
  const results: ProvisionedNativeRuntime[] = []
  const keepRuntimeVersionDirs = new Set<string>()

  for (const [idx, ref] of refs.entries()) {
    const manifestAbs = resolve(options.loaded.dir, ref.manifestPath)
    assertInsideRoot(resolve(options.loaded.dir), manifestAbs, ref.manifestPath)
    let rawJson: unknown
    try {
      rawJson = JSON.parse(readFileNoFollowSync(manifestAbs).toString('utf8')) as unknown
    } catch (error) {
      throw new GinkoError(
        'PACKAGE_INVALID',
        `无法解析 nativeRuntimes 清单 ${ref.manifestPath}：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const manifest = parseNativeRuntimeManifest(rawJson, `runtime-${idx}`)
    keepRuntimeVersionDirs.add(`${manifest.runtimeId}@${manifest.version}`)
    const target = manifest.targets[platformArch]
    if (target === undefined) {
      throw new GinkoError(
        'PACKAGE_INVALID',
        `插件 ${options.loaded.manifest.id} 的原生运行时 ${manifest.runtimeId}@${manifest.version} 不支持当前平台 ${platformArch}`,
        { packageCode: 'NATIVE_RUNTIME_UNSUPPORTED_PLATFORM', platformArch, runtimeId: manifest.runtimeId },
      )
    }

    const destDir = nativeRuntimeInstallDir(
      options.userDataDir,
      options.loaded.manifest.id,
      manifest.runtimeId,
      manifest.version,
      platformArch,
    )
    const entryPath = resolve(destDir, target.entryRelPath)

    if (await verifyInstalledRuntimeIntegrity(destDir, target)) {
      results.push({
        runtimeId: manifest.runtimeId,
        version: manifest.version,
        platformArch,
        installDir: destDir,
        entryPath,
        cached: true,
      })
      continue
    }

    const downloadUrl = `${baseUrl}/${target.fileName}`
    const resp = await fetchWithTimeout(
      options.fetchImpl,
      downloadUrl,
      { Accept: 'application/octet-stream' },
      { ...options.fetchOptions, timeoutMs: NATIVE_RUNTIME_DOWNLOAD_TIMEOUT_MS },
    )
    if (!resp.ok) {
      throw new GinkoError(
        'PACKAGE_INVALID',
        `下载旁路原生运行时失败（${manifest.runtimeId}@${manifest.version}，HTTP ${resp.status}）`,
        { packageCode: 'NATIVE_RUNTIME_FETCH_FAILED', status: resp.status },
      )
    }

    const archiveMax = Math.min(MAX_NATIVE_RUNTIME_ARCHIVE_BYTES, target.unpackedBytes * 2 + 1024 * 1024)
    const archiveBuf = await readResponseBytesWithLimit(resp, archiveMax)
    const actualArchiveSha = createHash('sha256').update(archiveBuf).digest('hex')
    if (actualArchiveSha !== target.archiveSha256) {
      throw new GinkoError(
        'PACKAGE_HASH_MISMATCH',
        `旁路原生运行时归档 sha256 不匹配（期望 ${target.archiveSha256}，实际 ${actualArchiveSha}）`,
        { packageCode: 'ARCHIVE_HASH_MISMATCH', runtimeId: manifest.runtimeId },
      )
    }

    const runtimeParent = dirname(destDir)
    await mkdir(runtimeParent, { recursive: true })
    const stageDir = join(runtimeParent, `.tmp-${platformArch}-${randomBytes(4).toString('hex')}`)
    try {
      await mkdir(stageDir, { recursive: true })
      const extractMode =
        target.extract ?? (target.fileName.endsWith('.tar.gz') || target.fileName.endsWith('.tgz') ? 'tar.gz' : 'raw')
      if (extractMode === 'tar.gz') {
        await unpackTarGzSafely(archiveBuf, stageDir, {
          maxArchiveBytes: archiveMax,
          maxUnpackedBytes: target.unpackedBytes,
          maxFiles: MAX_NATIVE_RUNTIME_FILES,
          expectedArchiveSha256: target.archiveSha256,
        })
      } else {
        const rawTarget = resolve(stageDir, target.entryRelPath)
        assertInsideRoot(resolve(stageDir), rawTarget, target.entryRelPath)
        await mkdir(dirname(rawTarget), { recursive: true })
        await writeFile(rawTarget, archiveBuf, { mode: 0o644 })
      }

      const integrityOk = await verifyInstalledRuntimeIntegrity(stageDir, target)
      if (!integrityOk) {
        throw new GinkoError(
          'PACKAGE_HASH_MISMATCH',
          `旁路原生运行时解包文件完整性校验失败（${manifest.runtimeId}@${manifest.version}）`,
          { packageCode: 'NATIVE_RUNTIME_INTEGRITY_MISMATCH', runtimeId: manifest.runtimeId },
        )
      }

      // 安全回滚替换：先将现有目录移至备份名再切入新版本；若切入失败自动还原旧目录，避免 Windows 句柄占用或中途失败破坏现有运行时
      const backupDir = join(runtimeParent, `.bak-${platformArch}-${randomBytes(4).toString('hex')}`)
      let movedOldToBackup = false
      if (existsSync(destDir)) {
        await rename(destDir, backupDir)
        movedOldToBackup = true
      }
      try {
        await rename(stageDir, destDir)
      } catch (swapError) {
        if (movedOldToBackup && !existsSync(destDir)) {
          await rename(backupDir, destDir).catch(() => undefined)
        }
        throw swapError
      }
      if (movedOldToBackup) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
      }
    } catch (error) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }

    results.push({
      runtimeId: manifest.runtimeId,
      version: manifest.version,
      platformArch,
      installDir: destDir,
      entryPath,
      cached: false,
    })
  }

  // 清理同包下不再被引用的历史运行时版本目录（防磁盘无限增长）
  await pruneStaleNativeRuntimeDirs(options.userDataDir, options.loaded.manifest.id, keepRuntimeVersionDirs)
  return results
}

async function pruneStaleNativeRuntimeDirs(
  userDataDir: string,
  packageId: string,
  keepVersionDirs: ReadonlySet<string>,
): Promise<void> {
  const pkgRuntimeRoot = nativeRuntimeRootForPackage(userDataDir, packageId)
  let entries
  try {
    entries = await readdir(pkgRuntimeRoot, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (keepVersionDirs.has(entry.name)) continue
    await rm(join(pkgRuntimeRoot, entry.name), { recursive: true, force: true }).catch(() => undefined)
  }
}

/** 卸载插件时同步清理其宿主管理的旁路原生运行时缓存目录。 */
export async function removeNativeRuntimesForPackage(userDataDir: string, packageId: string): Promise<void> {
  await rm(nativeRuntimeRootForPackage(userDataDir, packageId), { recursive: true, force: true }).catch(() => undefined)
}
