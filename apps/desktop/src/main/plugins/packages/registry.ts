/**
 * 平台包内容注册表 v2（Ed25519 签名安装 + I24 整目录哈希钉版 + 显式活跃版本与防降级序号）。
 *
 * 权威出处：`docs/design/invariants.md` I24、`docs/design/03-packages/packages.md` §4、
 * `docs/decisions/05-packages-rpa-and-data.md`。
 *
 * 位置：`<packagesRoot>/registry.json`（**不在包目录内**，不参与整目录哈希）。
 * 兼容读取旧 `version: 1` 文件并无损升格为内存中的 `version: 2`；下次原子写入即落盘 v2。
 * 文件损坏 / 未知字段 / 非法哈希一律 fail-closed（`PackageRegistryError`），绝不当空表继续。
 *
 * 本模块只做文件与形状，不依赖 Cordis / GinkoError。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { compareSemver, isValidPackageId, PACKAGE_SEMVER_PATTERN } from '@ginko/contracts'
import { isNotFound, isRecord } from './utils'

const registryLocks = new Map<string, Promise<unknown>>()

/** 按 packagesRoot 串行化 registry.json 读-改-写，杜绝并发写覆盖 lastCatalogSeq 或丢失条目。 */
export function withRegistryLock<T>(packagesRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(packagesRoot)
  const previous = registryLocks.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  registryLocks.set(key, settled)
  void settled.finally(() => {
    if (registryLocks.get(key) === settled) registryLocks.delete(key)
  })
  return run
}

/** 锁内重读最新 registry.json → 纯变换 → 若返回新对象则原子落盘。 */
export function mutatePackageRegistry(
  packagesRoot: string,
  updater: (current: PackageRegistry) => PackageRegistry | Promise<PackageRegistry>,
): Promise<PackageRegistry> {
  return withRegistryLock(packagesRoot, async () => {
    const current = await readPackageRegistry(packagesRoot)
    const next = await updater(current)
    if (next !== current) await writePackageRegistry(packagesRoot, next)
    return next
  })
}

/** 注册表文件名（位于包注册根，不在任何包目录内）。 */
export const PACKAGE_REGISTRY_FILE = 'registry.json'

export type PackageRegistrySource = 'official-store' | 'local'
export type PackageRegistryEntry = {
  hash: string
  recordedAt: string
  source?: PackageRegistrySource
  keyId?: string
  installedAt?: string
}
export type PackageRegistry = {
  version: 2
  lastCatalogSeq: number
  activeVersions: Readonly<Record<string, string>>
  packages: Readonly<Record<string, PackageRegistryEntry>>
}
export type PackageRegistryErrorCode = 'INVALID_REGISTRY' | 'IO_ERROR'

/** 注册表损坏或读写失败；`code` 稳定，消息可诊断但不含敏感值。 */
export class PackageRegistryError extends Error {
  readonly code: PackageRegistryErrorCode

  constructor(code: PackageRegistryErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PackageRegistryError'
    this.code = code
  }
}

const REGISTRY_V1 = 1
const REGISTRY_V2 = 2
const REGISTRY_V1_TOP_FIELDS: ReadonlySet<string> = new Set(['version', 'packages'])
const REGISTRY_V2_TOP_FIELDS: ReadonlySet<string> = new Set(['version', 'lastCatalogSeq', 'activeVersions', 'packages'])
const REGISTRY_V1_ENTRY_FIELDS: ReadonlySet<string> = new Set(['hash', 'recordedAt'])
const REGISTRY_V2_ENTRY_FIELDS: ReadonlySet<string> = new Set(['hash', 'recordedAt', 'source', 'keyId', 'installedAt'])
const SHA256_PATTERN = /^[0-9a-f]{64}$/

/** 空的合法注册表（文件不存在时的起点）。 */
export function emptyPackageRegistry(): PackageRegistry {
  return Object.freeze({
    version: REGISTRY_V2,
    lastCatalogSeq: 0,
    activeVersions: Object.freeze({}),
    packages: Object.freeze({}),
  })
}

/**
 * 读取 `<packagesRoot>/registry.json`。
 *
 * 文件不存在返回空表；JSON 非法 / 形状非法抛 `INVALID_REGISTRY`；其它读失败抛 `IO_ERROR`。
 */
export async function readPackageRegistry(packagesRoot: string): Promise<PackageRegistry> {
  const registryPath = join(packagesRoot, PACKAGE_REGISTRY_FILE)
  let source: string
  try {
    source = await readFile(registryPath, 'utf8')
  } catch (error) {
    if (isNotFound(error)) return emptyPackageRegistry()
    throw new PackageRegistryError('IO_ERROR', `无法读取包注册表：${registryPath}`, { cause: error })
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    throw new PackageRegistryError('INVALID_REGISTRY', `包注册表不是合法 JSON：${registryPath}`, { cause: error })
  }
  return parseRegistry(parsed, registryPath)
}

/** 读取某个 `id@version` 的钉版记录；不存在返回 undefined。 */
export function registryEntryFor(registry: PackageRegistry, packageKey: string): PackageRegistryEntry | undefined {
  return Object.hasOwn(registry.packages, packageKey) ? registry.packages[packageKey] : undefined
}

/** 读取某个包 id 的显式活跃版本；未设置返回 undefined。 */
export function activeVersionFor(registry: PackageRegistry, packageId: string): string | undefined {
  return Object.hasOwn(registry.activeVersions, packageId) ? registry.activeVersions[packageId] : undefined
}

/** 原子记录一个包的整目录哈希（锁内重读最新 registry 后 `.tmp` + `rename`）。 */
export function recordPackageHash(
  packagesRoot: string,
  _registry: PackageRegistry,
  packageKey: string,
  hash: string,
  recordedAt: string,
  meta: { source?: PackageRegistrySource; keyId?: string; installedAt?: string; setActive?: boolean } = {},
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRoot, (current) => {
    const [id, version] = splitPackageKey(packageKey)
    const entry: PackageRegistryEntry = Object.freeze({
      hash,
      recordedAt,
      ...(meta.source === undefined ? {} : { source: meta.source }),
      ...(meta.keyId === undefined ? {} : { keyId: meta.keyId }),
      ...(meta.installedAt === undefined ? {} : { installedAt: meta.installedAt }),
    })
    const activeVersions: Record<string, string> = { ...current.activeVersions }
    if (id !== undefined && version !== undefined && (meta.setActive === true || !Object.hasOwn(activeVersions, id))) {
      activeVersions[id] = version
    }
    return Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: current.lastCatalogSeq,
      activeVersions: Object.freeze(activeVersions),
      packages: Object.freeze({ ...current.packages, [packageKey]: entry }),
    })
  })
}

/** 原子切换某个包 id 的显式活跃版本（锁内重读最新 registry，不丢失并发写入的 TOFU 哈希）。 */
export function setActivePackageVersion(
  packagesRoot: string,
  _registry: PackageRegistry,
  packageId: string,
  version: string,
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRoot, (current) =>
    Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: current.lastCatalogSeq,
      activeVersions: Object.freeze({ ...current.activeVersions, [packageId]: version }),
      packages: current.packages,
    }),
  )
}

/** 原子移除已卸载包的活跃指针与指定版本条目（锁内重读最新 registry）。 */
export function removePackageFromRegistry(
  packagesRoot: string,
  _registry: PackageRegistry,
  packageId: string,
  removedKeys?: readonly string[],
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRoot, (current) => {
    const activeVersions: Record<string, string> = { ...current.activeVersions }
    delete activeVersions[packageId]
    const packages: Record<string, PackageRegistryEntry> = { ...current.packages }
    if (removedKeys !== undefined) {
      for (const key of removedKeys) delete packages[key]
    } else {
      const prefix = `${packageId}@`
      for (const key of Object.keys(packages)) {
        if (key.startsWith(prefix)) delete packages[key]
      }
    }
    return Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: current.lastCatalogSeq,
      activeVersions: Object.freeze(activeVersions),
      packages: Object.freeze(packages),
    })
  })
}

/** 原子推进已见最大商店目录序号（锁内重读最新 registry，防并发回滚）。 */
export function recordCatalogSeq(
  packagesRoot: string,
  _registry: PackageRegistry,
  seq: number,
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRoot, (current) => {
    if (seq <= current.lastCatalogSeq) return current
    return Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: seq,
      activeVersions: current.activeVersions,
      packages: current.packages,
    })
  })
}

/** 原子写入整份 registry（用于清理旧版本记录等复合更新）。 */
export async function writePackageRegistry(packagesRoot: string, registry: PackageRegistry): Promise<void> {
  const registryPath = join(packagesRoot, PACKAGE_REGISTRY_FILE)
  const tempPath = `${registryPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await mkdir(packagesRoot, { recursive: true })
    await writeFile(tempPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8')
    await rename(tempPath, registryPath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw new PackageRegistryError('IO_ERROR', `无法写入包注册表：${registryPath}`, { cause: error })
  }
}

function requireNonEmptyString(val: unknown, registryPath: string, detail: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) throw invalidRegistry(registryPath, detail)
  return val
}

function parseRegistry(parsed: unknown, registryPath: string): PackageRegistry {
  if (!isRecord(parsed)) throw invalidRegistry(registryPath, '顶层必须是对象')
  const version = parsed['version']
  if (version !== REGISTRY_V1 && version !== REGISTRY_V2) {
    throw invalidRegistry(registryPath, `version 必须为 ${REGISTRY_V1} 或 ${REGISTRY_V2}`)
  }
  const allowedTop = version === REGISTRY_V1 ? REGISTRY_V1_TOP_FIELDS : REGISTRY_V2_TOP_FIELDS
  for (const key of Object.keys(parsed)) {
    if (!allowedTop.has(key)) throw invalidRegistry(registryPath, `未知字段 ${key}`)
  }
  const packagesValue = parsed['packages']
  if (!isRecord(packagesValue)) throw invalidRegistry(registryPath, 'packages 必须是 { "id@version": 记录 } 对象')

  const allowedEntry = version === REGISTRY_V1 ? REGISTRY_V1_ENTRY_FIELDS : REGISTRY_V2_ENTRY_FIELDS
  const packages: Record<string, PackageRegistryEntry> = {}
  const highestById = new Map<string, string>()

  for (const [key, rawEntry] of Object.entries(packagesValue)) {
    if (key.trim().length === 0 || !key.includes('@'))
      throw invalidRegistry(registryPath, `包记录键必须形如 id@version：${key}`)
    if (!isRecord(rawEntry)) throw invalidRegistry(registryPath, `包记录 ${key} 必须是对象`)
    for (const field of Object.keys(rawEntry)) {
      if (!allowedEntry.has(field)) throw invalidRegistry(registryPath, `包记录 ${key} 含未知字段 ${field}`)
    }
    const hash = rawEntry['hash']
    if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) {
      throw invalidRegistry(registryPath, `包记录 ${key} 的 hash 必须是 64 位小写 hex`)
    }
    const recordedAt = requireNonEmptyString(
      rawEntry['recordedAt'],
      registryPath,
      `包记录 ${key} 的 recordedAt 必须是非空字符串`,
    )
    let source: PackageRegistrySource | undefined
    if (rawEntry['source'] !== undefined) {
      if (rawEntry['source'] !== 'official-store' && rawEntry['source'] !== 'local') {
        throw invalidRegistry(registryPath, `包记录 ${key} 的 source 必须为 official-store 或 local`)
      }
      source = rawEntry['source']
    }
    const keyId =
      rawEntry['keyId'] === undefined
        ? undefined
        : requireNonEmptyString(rawEntry['keyId'], registryPath, `包记录 ${key} 的 keyId 必须是非空字符串`)
    const installedAt =
      rawEntry['installedAt'] === undefined
        ? undefined
        : requireNonEmptyString(rawEntry['installedAt'], registryPath, `包记录 ${key} 的 installedAt 必须是非空字符串`)

    packages[key] = Object.freeze({
      hash,
      recordedAt,
      ...(source === undefined ? {} : { source }),
      ...(keyId === undefined ? {} : { keyId }),
      ...(installedAt === undefined ? {} : { installedAt }),
    })

    const [id, ver] = splitPackageKey(key)
    if (id !== undefined && ver !== undefined && PACKAGE_SEMVER_PATTERN.test(ver)) {
      const current = highestById.get(id)
      if (current === undefined || compareSemver(ver, current) > 0) highestById.set(id, ver)
    }
  }

  if (version === REGISTRY_V1) {
    const migratedActive: Record<string, string> = {}
    for (const [id, ver] of highestById) migratedActive[id] = ver
    return Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: 0,
      activeVersions: Object.freeze(migratedActive),
      packages: Object.freeze(packages),
    })
  }

  const rawSeq = parsed['lastCatalogSeq']
  if (typeof rawSeq !== 'number' || !Number.isInteger(rawSeq) || rawSeq < 0) {
    throw invalidRegistry(registryPath, 'lastCatalogSeq 必须是非负整数')
  }
  const rawActive = parsed['activeVersions']
  if (!isRecord(rawActive)) throw invalidRegistry(registryPath, 'activeVersions 必须是 { id: version } 对象')
  const activeVersions: Record<string, string> = {}
  for (const [pkgId, pkgVer] of Object.entries(rawActive)) {
    if (!isValidPackageId(pkgId)) throw invalidRegistry(registryPath, `activeVersions 含非法包 id：${pkgId}`)
    if (typeof pkgVer !== 'string' || !PACKAGE_SEMVER_PATTERN.test(pkgVer)) {
      throw invalidRegistry(registryPath, `activeVersions.${pkgId} 必须是合法 semver`)
    }
    activeVersions[pkgId] = pkgVer
  }

  return Object.freeze({
    version: REGISTRY_V2,
    lastCatalogSeq: rawSeq,
    activeVersions: Object.freeze(activeVersions),
    packages: Object.freeze(packages),
  })
}
function splitPackageKey(key: string): [string | undefined, string | undefined] {
  const at = key.indexOf('@')
  if (at <= 0 || at === key.length - 1) return [undefined, undefined]
  return [key.slice(0, at), key.slice(at + 1)]
}
function invalidRegistry(registryPath: string, detail: string): PackageRegistryError {
  return new PackageRegistryError('INVALID_REGISTRY', `包注册表非法（${detail}）：${registryPath}`)
}
