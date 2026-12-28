/**
 * 平台包启动路径（M2 D1 / P1；`0064` 升级为显式 `activeVersions[id]` 钉版启动）。
 *
 * `pkg_start`、重启重放、`pkg_upgrade` 与 `pkg_rollback` 共用本模块，保证永不绕过 I24：
 * 显式活跃版本（缺省回退磁盘最新）→ registry 期望哈希校验 → 组件图运行时挂载 → 首次 TOFU 记录。
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { compareSemver, type GraphIssue } from '@ginko/desktop-contracts'
import { assertPackageNotRevoked, readCachedCatalogForCrl } from './crl'
import { loadPackageDirectory, parsePackageDirectoryName, PackageLoadError, type LoadedPackage } from './loader'
import {
  activeVersionFor,
  PackageRegistryError,
  readPackageRegistry,
  recordPackageHash,
  registryEntryFor,
  type PackageRegistry,
} from './registry'
import type { PackageRuntime } from './runtime'
import { isNotFound } from './utils'

const PACKAGES_DIRECTORY = 'packages'

/** 运行期包注册根：`<userData>/packages`（registry / 版本目录都只认这一份）。 */
export function packagesRoot(ctx: Context): string {
  return join(ctx.core.paths.userDataDir, PACKAGES_DIRECTORY)
}

/** 宿主当前实际已就绪的外部键（P2 接线前为空集）。 */
export function readyExternalKeys(): ReadonlySet<string> {
  return new Set<string>()
}

type PackageStartTarget = {
  loaded: LoadedPackage
  registry: PackageRegistry
}

export type StartedPackage = {
  loaded: LoadedPackage
}

/** 列出 `<root>/<id>@<semver>` 版本目录（按 semver 升序）。 */
export async function listVersionDirectories(root: string, id: string): Promise<{ name: string; version: string }[]> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
    throw new PackageLoadError('IO_ERROR', `无法读取包注册根：${root}`, { cause: error })
  }

  const versions: { name: string; version: string }[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const parsed = parsePackageDirectoryName(entry.name)
    if (parsed === undefined || parsed.id !== id) continue
    versions.push({ name: entry.name, version: parsed.version })
  }
  return versions.sort((left, right) => compareSemver(left.version, right.version))
}

/**
 * 启动某个包 id 的显式活跃版本（或指定 `targetVersion`；缺省回退磁盘最高版本）。
 *
 * 目录不存在返回 `undefined`；目标版本损坏或哈希不符 fail-closed 抛映射后的 `GinkoError`。
 */
export async function startPackageFromDisk(
  ctx: Context,
  runtime: PackageRuntime,
  id: string,
  targetVersion?: string,
): Promise<StartedPackage | undefined> {
  let target: PackageStartTarget | undefined
  try {
    target = await loadActivePackage(ctx, id, targetVersion)
  } catch (error) {
    if (error instanceof PackageLoadError) throw toPackageLoadError(error)
    if (error instanceof PackageRegistryError) throw toRegistryError(error)
    throw error
  }
  if (target === undefined) return undefined

  const { loaded, registry } = target
  const cachedCatalog = await readCachedCatalogForCrl(packagesRoot(ctx))
  assertPackageNotRevoked(cachedCatalog, loaded.manifest.id, loaded.manifest.version)
  const started = await runtime.start(loaded, readyExternalKeys())
  if (!started.ok) throw toPackageGraphError(id, started.issues)

  const packageKey = `${loaded.manifest.id}@${loaded.manifest.version}`
  if (registryEntryFor(registry, packageKey) === undefined) {
    try {
      await recordPackageHash(
        packagesRoot(ctx),
        registry,
        packageKey,
        loaded.hash,
        new Date(ctx.core.clock.now()).toISOString(),
        { source: 'local', setActive: activeVersionFor(registry, id) === undefined },
      )
    } catch (error) {
      await runtime.stop(id).catch(() => undefined)
      if (error instanceof PackageRegistryError) throw toRegistryError(error)
      throw error
    }
  }
  return { loaded }
}

async function loadActivePackage(
  ctx: Context,
  id: string,
  explicitVersion?: string,
): Promise<PackageStartTarget | undefined> {
  const root = packagesRoot(ctx)
  const directories = await listVersionDirectories(root, id)
  if (directories.length === 0) return undefined

  const registry = await readPackageRegistry(root)
  const chosenVersion = explicitVersion ?? activeVersionFor(registry, id)
  const selected =
    chosenVersion !== undefined ? directories.find((entry) => entry.version === chosenVersion) : directories.at(-1)
  if (selected === undefined) {
    if (chosenVersion !== undefined) {
      throw new PackageLoadError('IO_ERROR', `找不到平台包 ${id}@${chosenVersion} 目录`)
    }
    return undefined
  }

  const packageKey = `${id}@${selected.version}`
  const expectedHash = registryEntryFor(registry, packageKey)?.hash
  const loaded = await loadPackageDirectory(join(root, selected.name), expectedHash)
  return { loaded, registry }
}

/** 组件图 / active 引用闭合失败映射：required 缺依赖用专用码，其余一律 `PACKAGE_INVALID`。 */
function toPackageGraphError(packageId: string, issues: readonly GraphIssue[]): GinkoError {
  const code = issues.some((issue) => issue.code === 'required-inactive')
    ? 'PACKAGE_DEPENDENCY_MISSING'
    : 'PACKAGE_INVALID'
  return new GinkoError(code, `平台包 ${packageId} 组件图不可激活：${describeIssues(issues)}`, {
    issues: issues.map((issue) => ({ ...issue })),
  })
}

/** `PackageLoadError` → 正式错误码；`details` 只带可解释的细分码与图问题。 */
export function toPackageLoadError(error: PackageLoadError): GinkoError {
  const code = error.code === 'HASH_MISMATCH' ? 'PACKAGE_HASH_MISMATCH' : 'PACKAGE_INVALID'
  const details: Record<string, unknown> = { packageCode: error.code }
  if (error.issues !== undefined) details['issues'] = error.issues
  return new GinkoError(code, error.message, details)
}

/** registry 损坏 / 读写失败：fail-closed 映射 `PACKAGE_INVALID`，保留细分码。 */
export function toRegistryError(error: PackageRegistryError): GinkoError {
  return new GinkoError('PACKAGE_INVALID', error.message, { packageCode: error.code })
}

function describeIssues(issues: readonly { code: string; message: string }[]): string {
  return issues.map((issue) => `${issue.code}: ${issue.message}`).join('; ')
}
