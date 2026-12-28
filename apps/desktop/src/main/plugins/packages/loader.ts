/**
 * 平台包目录加载器（M2 D1 / P1）。
 *
 * 权威出处：`docs/design/03-packages/packages.md` §4 / §7 / §8 / §10、`docs/decisions/05-packages-rpa-and-data.md`。
 *
 * 职责边界：
 * - 先做 `lstat` 安全树校验：包目录内**任何符号链接 / 非普通文件**一律 `UNSAFE_PATH`
 *   （哈希覆盖集必须等于实际加载集）；
 * - 用同一批普通文件列表计算整目录稳定 `sha256`（I24），供 `pkg_start` 与 registry 钉版比对；
 * - 读取 `<dir>/package.yaml`（`fs.open + O_NOFOLLOW`）交给 `validatePlatformPackageManifest`；
 * - 严格校验目录名 `<id>@<semver>` 与 `manifest.id` / `manifest.version` 相等；
 * - 读取并交叉校验包内容声明（`endpoints.yaml` / `sources/*.yaml` / `scripts/<id>/manifest.yaml` /
 *   `tools.yaml` / `schemas/*.json`）；
 * - 单个坏包只作为 `failed` 结果上报，不阻断同根下其他包（隔离）。
 *
 * 包内不执行任意 JS；本模块也不依赖 Cordis 生命周期。
 */
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { validatePlatformPackageManifest, type PlatformPackageManifest } from '@ginko/desktop-contracts'
import { load as loadYaml } from 'js-yaml'
import { loadPackageContent, type PackageDeclarations, type PackageFileSnapshot } from './content'
import { PackageLoadError, type PackageLoadErrorCode } from './package-error'
import { isNotFound, readFileNoFollowSync } from './utils'

export { PackageLoadError } from './package-error'
export type { PackageLoadErrorCode } from './package-error'
export type { PackageDeclarations } from './content'

/** 包目录名：`<id>@<semver>`。 */
const PACKAGE_DIRECTORY_PATTERN = /^([A-Za-z0-9][A-Za-z0-9_.-]*)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

/** 一个通过安全树校验的包内普通文件。 */
type PackageFile = {
  relativePath: string
  absolutePath: string
}

/** 一个通过清单与内容校验、且已计算目录哈希的包。 */
export type LoadedPackage = {
  /** 包目录绝对路径。 */
  dir: string
  /** 整目录内容的 sha256（小写 hex，算法见 `computePackageDirectoryHash`）。 */
  hash: string
  manifest: PlatformPackageManifest
  /** 已解析的包内容声明；最小包（只有 package.yaml/platform）是各空集合。 */
  declarations?: PackageDeclarations
}

/** `scanPackageRoot` 中单个坏包的结果；不含异常实例，便于日志与投影使用。 */
export type PackageScanFailure = {
  dir: string
  code: PackageLoadErrorCode
  message: string
}

/** `scanPackageRoot` 的隔离结果：坏包进 `failed`，不整体抛错。 */
export type PackageScanResult = {
  loaded: LoadedPackage[]
  failed: PackageScanFailure[]
}

/** 解析包目录名 `<id>@<semver>`；不匹配返回 `undefined`（scan 与 pkg_start 的严格口径）。 */
export function parsePackageDirectoryName(name: string): { id: string; version: string } | undefined {
  const match = PACKAGE_DIRECTORY_PATTERN.exec(name)
  if (match === null) return undefined
  const id = match[1]
  const version = match[2]
  if (id === undefined || version === undefined) return undefined
  return { id, version }
}

/**
 * 计算包目录的稳定 `sha256`。
 *
 * 先做安全树校验（符号链接 / 非普通文件直接 `UNSAFE_PATH`），再对同一批普通文件按 POSIX
 * 相对路径排序，依次向同一个 hash 流 update：`相对路径` + `\0` + `字节长度` + `\0` + `文件内容`。
 * 排序保证结果与 `readdir` 返回顺序无关；路径与长度进入摘要，避免只换文件名或搬移内容时碰撞。
 */
export function computePackageDirectoryHash(dir: string): string {
  return readAndHashPackageFiles(collectPackageTree(dir).files).hash
}

/**
 * 加载单个包目录。
 *
 * 顺序固定为「安全树校验 → 单次读取全部文件并计算整目录哈希 → expectedHash → 从已验哈希字节解析
 * `package.yaml` → 校验清单 → 校验目录名 = manifest id/version → 从已验哈希字节解析内容声明」，
 * 彻底消除 hash-to-parse TOCTOU；`expectedHash` 不匹配抛 `HASH_MISMATCH`（I24 拒载）。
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
  const source = manifestBytes.toString('utf8')
  let parsed: unknown
  try {
    parsed = loadYaml(source)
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

  // 目录名是版本单一真源的锚点：`<id>@<semver>` 必须与清单 id/version 严格相等。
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

  const snapshot: PackageFileSnapshot = { files: fileBytes, directories }
  const declarations = await loadPackageContent(dir, validation.manifest, snapshot)
  return { dir, hash, manifest: validation.manifest, declarations }
}

/**
 * 扫描包注册根：只处理 `<root>/<id>@<semver>/` 形式的非隐藏目录。
 *
 * 根不存在视为空注册根；单个包缺失清单、非法 YAML、安全树/哈希/清单校验失败只记入 `failed`，
 * 其余包继续加载。目录名不匹配严格 `<id>@<semver>` 的条目静默跳过（注册根不是包垃圾场）；
 * 非包异常兜底为 `IO_ERROR`，不把未知异常泄漏成崩溃。
 */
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
        failed.push({
          dir,
          code: 'IO_ERROR',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  return { loaded, failed }
}

/**
 * `lstat` 递归遍历包目录，返回全部普通文件（按相对路径排序）与相对目录集合。
 *
 * - 根不存在 → `MISSING_MANIFEST`；根不是目录 → `IO_ERROR`；
 * - 任何符号链接（文件 / 目录 / `package.yaml` 本身）→ `UNSAFE_PATH`；
 * - FIFO / socket / 设备等非普通文件 → `UNSAFE_PATH`。
 */
function collectPackageTree(dir: string): { files: PackageFile[]; directories: Set<string> } {
  let rootStat
  try {
    rootStat = lstatSync(dir)
  } catch (error) {
    if (isNotFound(error)) {
      throw new PackageLoadError('MISSING_MANIFEST', `包目录不存在：${dir}`, { cause: error })
    }
    throw new PackageLoadError('IO_ERROR', `无法读取包目录：${dir}`, { cause: error })
  }
  if (rootStat.isSymbolicLink()) {
    throw new PackageLoadError('UNSAFE_PATH', `包目录不得是符号链接：${dir}`)
  }
  if (!rootStat.isDirectory()) {
    throw new PackageLoadError('IO_ERROR', `包路径不是目录：${dir}`)
  }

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

  // 排序后再校验，保证多个非法条目时报出的诊断稳定。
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

    if (stat.isSymbolicLink()) {
      throw new PackageLoadError('UNSAFE_PATH', `包目录不得包含符号链接：${relativePath}`)
    }
    if (stat.isDirectory()) {
      directories.add(relativePath)
      walkPackageDirectory(baseDir, relativePath, out, directories)
      continue
    }
    if (!stat.isFile()) {
      throw new PackageLoadError('UNSAFE_PATH', `包目录只允许普通文件与目录：${relativePath}`)
    }
    out.push({ relativePath, absolutePath })
  }
}

/** 单次读取安全树全部普通文件并计算稳定 sha256，返回已验哈希的内存字节映射（防 TOCTOU）。 */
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
