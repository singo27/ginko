/**
 * 平台包内容注册表 v2、精简运行时（`PackageRuntime`）、已安装扫描、打包态禁 TOFU 启动路径、重启重放与 CRL 执行器。
 *
 * 合并原 `registry.ts`、`registry-parse.ts`、`installed.ts`、`runtime.ts`、`start.ts`、`replay.ts`、`crl.ts`：
 * - **生产打包态禁无签名 TOFU**：`ctx.core.isPackaged !== false` 时，任何缺少 `source === 'official-store'` 签名记录的本地目录一律 fail-closed 拒启；
 * - **精简 `PackageRuntime`**：仅维护已验签启动包表 + 写端点闸门规则注册（`ctx.writeGateSource`）+ 扩展包关系反查，移除空转组件图；
 * - **官方单一信任域**：`trustMode` 仅允许 `'official'`，默认分类统一为 `'tools'`。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import { writeGateRulesFromEndpoints, type WriteGateRule } from '@ginko/control-plane'
import {
  compareSemver,
  findRevokedCatalogEntry,
  isAppVersionCompatible,
  isValidPackageId,
  normalizeStartedPackageIds,
  OFFICIAL_PUBLIC_FEED_ID,
  PACKAGE_FEED_TRUST_MODES,
  PACKAGE_SEMVER_PATTERN,
  packageAccentBadgeClass,
  type InstalledPackageView,
  type PackageAccent,
  type PackageFeedTrustMode,
  type StoreCatalog,
  type StoreRevokedEntry,
} from '@ginko/desktop-contracts'
import { FiberState, STARTED_PACKAGES_SETTING_KEY, type Context, type Fiber, type Plugin } from '../../bedrock/api'
import {
  isNotFound,
  isRecord,
  loadPackageDirectory,
  PackageLoadError,
  parsePackageDirectoryName,
  type LoadedPackage,
} from './verify-archive'

// ── 注册表 v2 解析与串行落盘 ──────────────────────────────────────────────

export const PACKAGE_REGISTRY_FILE = 'registry.json'
const REGISTRY_V1 = 1
const REGISTRY_V2 = 2
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const TRUST_MODE_SET: ReadonlySet<string> = new Set(PACKAGE_FEED_TRUST_MODES)

const REGISTRY_V1_TOP_FIELDS: ReadonlySet<string> = new Set(['version', 'packages'])
const REGISTRY_V2_TOP_FIELDS: ReadonlySet<string> = new Set([
  'version',
  'lastCatalogSeq',
  'lastCatalogSeqByFeed',
  'activeVersions',
  'packages',
])
const REGISTRY_V1_ENTRY_FIELDS: ReadonlySet<string> = new Set(['hash', 'recordedAt'])
const REGISTRY_V2_ENTRY_FIELDS: ReadonlySet<string> = new Set([
  'hash',
  'recordedAt',
  'source',
  'keyId',
  'installedAt',
  'feedId',
  'trustMode',
])

export type PackageRegistrySource = 'official-store' | 'local'
export type PackageRegistryEntry = {
  hash: string
  recordedAt: string
  source?: PackageRegistrySource
  keyId?: string
  installedAt?: string
  feedId?: string
  trustMode?: PackageFeedTrustMode
}
export type PackageRegistry = {
  version: 2
  lastCatalogSeq: number
  lastCatalogSeqByFeed: Readonly<Record<string, number>>
  activeVersions: Readonly<Record<string, string>>
  packages: Readonly<Record<string, PackageRegistryEntry>>
}

export type PackageRegistryErrorCode = 'INVALID_REGISTRY' | 'IO_ERROR'

export class PackageRegistryError extends Error {
  readonly code: PackageRegistryErrorCode

  constructor(code: PackageRegistryErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PackageRegistryError'
    this.code = code
  }
}

const registryLocks = new Map<string, Promise<unknown>>()

export function withRegistryLock<T>(packagesRootDir: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(packagesRootDir)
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

export function mutatePackageRegistry(
  packagesRootDir: string,
  updater: (current: PackageRegistry) => PackageRegistry | Promise<PackageRegistry>,
): Promise<PackageRegistry> {
  return withRegistryLock(packagesRootDir, async () => {
    const current = await readPackageRegistry(packagesRootDir)
    const next = await updater(current)
    if (next !== current) await writePackageRegistry(packagesRootDir, next)
    return next
  })
}

export function emptyPackageRegistry(): PackageRegistry {
  return Object.freeze({
    version: REGISTRY_V2,
    lastCatalogSeq: 0,
    lastCatalogSeqByFeed: Object.freeze({}),
    activeVersions: Object.freeze({}),
    packages: Object.freeze({}),
  })
}

function splitPackageKey(key: string): [string | undefined, string | undefined] {
  const at = key.indexOf('@')
  if (at <= 0 || at === key.length - 1) return [undefined, undefined]
  return [key.slice(0, at), key.slice(at + 1)]
}

function requireNonEmptyStr(val: unknown, detail: string, fail: (detail: string) => never): string {
  if (typeof val !== 'string' || val.trim().length === 0) fail(detail)
  return val
}

function parseEntry(
  key: string,
  rawEntry: unknown,
  allowedEntry: ReadonlySet<string>,
  fail: (detail: string) => never,
): PackageRegistryEntry {
  if (!isRecord(rawEntry)) fail(`包记录 ${key} 必须是对象`)
  for (const field of Object.keys(rawEntry)) {
    if (!allowedEntry.has(field)) fail(`包记录 ${key} 含未知字段 ${field}`)
  }
  const hash = rawEntry['hash']
  if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) {
    fail(`包记录 ${key} 的 hash 必须是 64 位小写 hex`)
  }
  const recordedAt = requireNonEmptyStr(rawEntry['recordedAt'], `包记录 ${key} 的 recordedAt 必须是非空字符串`, fail)
  let source: PackageRegistrySource | undefined
  if (rawEntry['source'] !== undefined) {
    if (rawEntry['source'] !== 'official-store' && rawEntry['source'] !== 'local') {
      fail(`包记录 ${key} 的 source 必须为 official-store 或 local`)
    }
    source = rawEntry['source']
  }
  const keyId =
    rawEntry['keyId'] === undefined
      ? undefined
      : requireNonEmptyStr(rawEntry['keyId'], `包记录 ${key} 的 keyId 必须是非空字符串`, fail)
  const installedAt =
    rawEntry['installedAt'] === undefined
      ? undefined
      : requireNonEmptyStr(rawEntry['installedAt'], `包记录 ${key} 的 installedAt 必须是非空字符串`, fail)
  const feedId =
    rawEntry['feedId'] === undefined
      ? undefined
      : requireNonEmptyStr(rawEntry['feedId'], `包记录 ${key} 的 feedId 必须是非空字符串`, fail)
  let trustMode: PackageFeedTrustMode | undefined
  if (rawEntry['trustMode'] !== undefined) {
    if (typeof rawEntry['trustMode'] !== 'string' || !TRUST_MODE_SET.has(rawEntry['trustMode'])) {
      fail(`包记录 ${key} 的 trustMode 非法（仅允许 official）`)
    }
    trustMode = rawEntry['trustMode'] as PackageFeedTrustMode
  }
  return Object.freeze({
    hash,
    recordedAt,
    ...(source === undefined ? {} : { source }),
    ...(keyId === undefined ? {} : { keyId }),
    ...(installedAt === undefined ? {} : { installedAt }),
    ...(feedId === undefined ? {} : { feedId }),
    ...(trustMode === undefined ? {} : { trustMode }),
  })
}

function parseRegistryObject(parsed: unknown, fail: (detail: string) => never): PackageRegistry {
  if (!isRecord(parsed)) fail('顶层必须是对象')
  const version = parsed['version']
  if (version !== REGISTRY_V1 && version !== REGISTRY_V2) {
    fail(`version 必须为 ${REGISTRY_V1} 或 ${REGISTRY_V2}`)
  }
  const allowedTop = version === REGISTRY_V1 ? REGISTRY_V1_TOP_FIELDS : REGISTRY_V2_TOP_FIELDS
  for (const key of Object.keys(parsed)) {
    if (!allowedTop.has(key)) fail(`未知字段 ${key}`)
  }
  const packagesValue = parsed['packages']
  if (!isRecord(packagesValue)) fail('packages 必须是 { "id@version": 记录 } 对象')

  const allowedEntry = version === REGISTRY_V1 ? REGISTRY_V1_ENTRY_FIELDS : REGISTRY_V2_ENTRY_FIELDS
  const packages: Record<string, PackageRegistryEntry> = {}
  const highestById = new Map<string, string>()

  for (const [key, rawEntry] of Object.entries(packagesValue)) {
    if (key.trim().length === 0 || !key.includes('@')) fail(`包记录键必须形如 id@version：${key}`)
    packages[key] = parseEntry(key, rawEntry, allowedEntry, fail)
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
      lastCatalogSeqByFeed: Object.freeze({}),
      activeVersions: Object.freeze(migratedActive),
      packages: Object.freeze(packages),
    })
  }

  const rawSeq = parsed['lastCatalogSeq']
  const rawSeqByFeed = parsed['lastCatalogSeqByFeed']
  if (rawSeq !== undefined && (typeof rawSeq !== 'number' || !Number.isInteger(rawSeq) || rawSeq < 0)) {
    fail('lastCatalogSeq 必须是非负整数')
  }
  if (rawSeq === undefined && rawSeqByFeed === undefined) {
    fail('lastCatalogSeq 与 lastCatalogSeqByFeed 不能同时缺失')
  }
  const seqByFeed: Record<string, number> = {}
  if (rawSeqByFeed !== undefined) {
    if (!isRecord(rawSeqByFeed)) fail('lastCatalogSeqByFeed 必须是对象')
    for (const [fId, fSeq] of Object.entries(rawSeqByFeed)) {
      if (fId.trim() === '' || typeof fSeq !== 'number' || !Number.isInteger(fSeq) || fSeq < 0) {
        fail(`lastCatalogSeqByFeed.${fId} 必须是非负整数`)
      }
      seqByFeed[fId] = fSeq
    }
  }
  if (typeof rawSeq === 'number' && rawSeq > 0) {
    seqByFeed[OFFICIAL_PUBLIC_FEED_ID] = Math.max(seqByFeed[OFFICIAL_PUBLIC_FEED_ID] ?? 0, rawSeq)
  }
  const resolvedOfficialSeq = seqByFeed[OFFICIAL_PUBLIC_FEED_ID] ?? (typeof rawSeq === 'number' ? rawSeq : 0)

  const rawActive = parsed['activeVersions']
  if (!isRecord(rawActive)) fail('activeVersions 必须是 { id: version } 对象')
  const activeVersions: Record<string, string> = {}
  for (const [pkgId, pkgVer] of Object.entries(rawActive)) {
    if (!isValidPackageId(pkgId)) fail(`activeVersions 含非法包 id：${pkgId}`)
    if (typeof pkgVer !== 'string' || !PACKAGE_SEMVER_PATTERN.test(pkgVer)) {
      fail(`activeVersions.${pkgId} 必须是合法 semver`)
    }
    activeVersions[pkgId] = pkgVer
  }

  return Object.freeze({
    version: REGISTRY_V2,
    lastCatalogSeq: resolvedOfficialSeq,
    lastCatalogSeqByFeed: Object.freeze(seqByFeed),
    activeVersions: Object.freeze(activeVersions),
    packages: Object.freeze(packages),
  })
}

export async function readPackageRegistry(packagesRootDir: string): Promise<PackageRegistry> {
  const registryPath = join(packagesRootDir, PACKAGE_REGISTRY_FILE)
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
  return parseRegistryObject(parsed, (detail) => {
    throw new PackageRegistryError('INVALID_REGISTRY', `包注册表非法（${detail}）：${registryPath}`)
  })
}

export function registryEntryFor(registry: PackageRegistry, packageKey: string): PackageRegistryEntry | undefined {
  return Object.hasOwn(registry.packages, packageKey) ? registry.packages[packageKey] : undefined
}

export function activeVersionFor(registry: PackageRegistry, packageId: string): string | undefined {
  return Object.hasOwn(registry.activeVersions, packageId) ? registry.activeVersions[packageId] : undefined
}

export function activeRegistryEntryFor(registry: PackageRegistry, packageId: string): PackageRegistryEntry | undefined {
  const active = activeVersionFor(registry, packageId)
  if (active !== undefined) {
    const exact = registryEntryFor(registry, `${packageId}@${active}`)
    if (exact !== undefined) return exact
  }
  const prefix = `${packageId}@`
  for (const [key, entry] of Object.entries(registry.packages)) {
    if (key.startsWith(prefix)) return entry
  }
  return undefined
}

export function lastCatalogSeqForFeed(registry: PackageRegistry, feedId: string): number {
  if (Object.hasOwn(registry.lastCatalogSeqByFeed, feedId)) {
    return registry.lastCatalogSeqByFeed[feedId] ?? 0
  }
  return feedId === OFFICIAL_PUBLIC_FEED_ID ? registry.lastCatalogSeq : 0
}

export function recordPackageHash(
  packagesRootDir: string,
  _registry: PackageRegistry,
  packageKey: string,
  hash: string,
  recordedAt: string,
  meta: {
    source?: PackageRegistrySource
    keyId?: string
    installedAt?: string
    feedId?: string
    trustMode?: PackageFeedTrustMode
    setActive?: boolean
  } = {},
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRootDir, (current) => {
    const [id, version] = splitPackageKey(packageKey)
    const entry: PackageRegistryEntry = Object.freeze({
      hash,
      recordedAt,
      ...(meta.source === undefined ? {} : { source: meta.source }),
      ...(meta.keyId === undefined ? {} : { keyId: meta.keyId }),
      ...(meta.installedAt === undefined ? {} : { installedAt: meta.installedAt }),
      ...(meta.feedId === undefined ? {} : { feedId: meta.feedId }),
      ...(meta.trustMode === undefined ? {} : { trustMode: meta.trustMode }),
    })
    const activeVersions: Record<string, string> = { ...current.activeVersions }
    if (id !== undefined && version !== undefined && (meta.setActive === true || !Object.hasOwn(activeVersions, id))) {
      activeVersions[id] = version
    }
    return Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: current.lastCatalogSeq,
      lastCatalogSeqByFeed: current.lastCatalogSeqByFeed,
      activeVersions: Object.freeze(activeVersions),
      packages: Object.freeze({ ...current.packages, [packageKey]: entry }),
    })
  })
}

export function setActivePackageVersion(
  packagesRootDir: string,
  _registry: PackageRegistry,
  packageId: string,
  version: string,
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRootDir, (current) =>
    Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: current.lastCatalogSeq,
      lastCatalogSeqByFeed: current.lastCatalogSeqByFeed,
      activeVersions: Object.freeze({ ...current.activeVersions, [packageId]: version }),
      packages: current.packages,
    }),
  )
}

export function removePackageFromRegistry(
  packagesRootDir: string,
  _registry: PackageRegistry,
  packageId: string,
  removedKeys?: readonly string[],
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRootDir, (current) => {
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
      lastCatalogSeqByFeed: current.lastCatalogSeqByFeed,
      activeVersions: Object.freeze(activeVersions),
      packages: Object.freeze(packages),
    })
  })
}

export function recordCatalogSeq(
  packagesRootDir: string,
  _registry: PackageRegistry,
  seq: number,
  feedId: string = OFFICIAL_PUBLIC_FEED_ID,
): Promise<PackageRegistry> {
  return mutatePackageRegistry(packagesRootDir, (current) => {
    const prev = lastCatalogSeqForFeed(current, feedId)
    if (seq <= prev) return current
    const nextByFeed: Record<string, number> = { ...current.lastCatalogSeqByFeed, [feedId]: seq }
    return Object.freeze({
      version: REGISTRY_V2,
      lastCatalogSeq: feedId === OFFICIAL_PUBLIC_FEED_ID ? seq : current.lastCatalogSeq,
      lastCatalogSeqByFeed: Object.freeze(nextByFeed),
      activeVersions: current.activeVersions,
      packages: current.packages,
    })
  })
}

export async function writePackageRegistry(packagesRootDir: string, registry: PackageRegistry): Promise<void> {
  const registryPath = join(packagesRootDir, PACKAGE_REGISTRY_FILE)
  const tempPath = `${registryPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await mkdir(packagesRootDir, { recursive: true })
    await writeFile(tempPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8')
    await rename(tempPath, registryPath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw new PackageRegistryError('IO_ERROR', `无法写入包注册表：${registryPath}`, { cause: error })
  }
}

// ── 精简平台包运行时（PackageRuntime：零空转组件图，仅管运行态包与写闸门规则）──

export type RunningPackageSummary = {
  readonly id: string
  readonly version: string
  readonly hash: string
  readonly status: 'active'
  readonly hasCompanion: boolean
  readonly extendsPackage?: string
}

type RunningPackageEntry = {
  readonly loaded: LoadedPackage
  readonly summary: RunningPackageSummary
  readonly fiber: Fiber
}

function createPackageWriteGatePlugin(loaded: LoadedPackage, rules: readonly WriteGateRule[]): Plugin {
  return {
    name: `platform-package:${loaded.manifest.id}@${loaded.manifest.version}`,
    apply(ctx: Context) {
      if (rules.length > 0) {
        const writeGateSource = typeof ctx.get === 'function' ? ctx.get('writeGateSource') : undefined
        if (writeGateSource !== undefined) {
          const disposeRules = writeGateSource.addRules(rules)
          if (typeof disposeRules === 'function') {
            ctx.effect(() => disposeRules, `writeGateRules:${loaded.manifest.id}`)
          }
        }
      }
    },
  }
}

/**
 * 平台包精简运行时（按包 id 串行 `start` / `stop`）：
 * 维护当前通过 I24 校验并已启动的包集合、向 `WriteGate` 注册写端点拦截规则、并提供 `extendsPackage` 扩展查询。
 */
export class PackageRuntime {
  private readonly getContext: () => Context
  private readonly running = new Map<string, RunningPackageEntry>()
  private readonly queues = new Map<string, Promise<void>>()

  constructor(context: Context | (() => Context)) {
    this.getContext = typeof context === 'function' ? context : () => context
  }

  async start(loaded: LoadedPackage): Promise<{ ok: true; summary: RunningPackageSummary }> {
    return this.enqueue(loaded.manifest.id, () => this.startUnlocked(loaded))
  }

  async stop(id: string): Promise<void> {
    await this.enqueue(id, () => this.stopUnlocked(id))
  }

  snapshot(): readonly RunningPackageSummary[] {
    return [...this.running.values()].map((item) => item.summary)
  }

  getRunning(id: string): LoadedPackage | undefined {
    return this.running.get(id)?.loaded
  }

  /** 返回当前已启动且声明 `extendsPackage === hostPackageId` 的全部扩展包（按 id 排序）。 */
  listRunningExtensionsFor(hostPackageId: string): LoadedPackage[] {
    return [...this.running.values()]
      .map((item) => item.loaded)
      .filter((loaded) => loaded.manifest.extendsPackage === hostPackageId)
      .sort((a, b) => (a.manifest.id < b.manifest.id ? -1 : a.manifest.id > b.manifest.id ? 1 : 0))
  }

  /** 判断 `candidatePackageId` 是否为 `hostPackageId` 当前已启动的扩展包。 */
  isRunningExtensionOf(candidatePackageId: string, hostPackageId: string): boolean {
    const loaded = this.running.get(candidatePackageId)?.loaded
    return loaded !== undefined && loaded.manifest.extendsPackage === hostPackageId
  }

  private enqueue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve()
    const run = previous.then(work, work)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.queues.set(id, tail)
    void tail.then(() => {
      if (this.queues.get(id) === tail) this.queues.delete(id)
    })
    return run
  }

  private async startUnlocked(loaded: LoadedPackage): Promise<{ ok: true; summary: RunningPackageSummary }> {
    const { manifest } = loaded
    const existing = this.running.get(manifest.id)
    if (
      existing !== undefined &&
      existing.loaded.manifest.version === manifest.version &&
      existing.loaded.hash === loaded.hash
    ) {
      return { ok: true, summary: existing.summary }
    }

    if (existing === undefined) {
      const mounted = await this.mountPackage(loaded)
      this.running.set(manifest.id, mounted)
      return { ok: true, summary: mounted.summary }
    }

    await this.stopUnlocked(manifest.id)
    try {
      const mounted = await this.mountPackage(loaded)
      this.running.set(manifest.id, mounted)
      return { ok: true, summary: mounted.summary }
    } catch (error) {
      await this.mountPackage(existing.loaded)
        .then((restored) => {
          this.running.set(existing.loaded.manifest.id, restored)
        })
        .catch(() => undefined)
      throw error
    }
  }

  private async stopUnlocked(id: string): Promise<void> {
    const running = this.running.get(id)
    if (running === undefined) return
    this.running.delete(id)
    await running.fiber.dispose()
  }

  private async mountPackage(loaded: LoadedPackage): Promise<RunningPackageEntry> {
    const rules = writeGateRulesFromEndpoints(loaded.manifest.id, loaded.declarations.endpoints)
    const plugin = createPackageWriteGatePlugin(loaded, rules)
    const fiber = this.getContext().plugin(plugin)
    try {
      await fiber.await()
    } catch (error) {
      await fiber.dispose().catch(() => undefined)
      throw error
    }
    if (fiber.state !== FiberState.ACTIVE) {
      await fiber.dispose().catch(() => undefined)
      throw new Error(`平台包 ${loaded.manifest.id}@${loaded.manifest.version} 子 fiber 未进入 ACTIVE`)
    }
    const summary: RunningPackageSummary = {
      id: loaded.manifest.id,
      version: loaded.manifest.version,
      hash: loaded.hash,
      status: 'active',
      hasCompanion: loaded.hasCompanion,
      ...(loaded.manifest.extendsPackage === undefined ? {} : { extendsPackage: loaded.manifest.extendsPackage }),
    }
    return { loaded, summary, fiber }
  }
}

// ── 已安装包扫描、启动路径（打包态禁 TOFU）、重启重放与 CRL ────────────────

export function packagesRoot(ctx: Context): string {
  return join(ctx.core.paths.userDataDir, 'packages')
}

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

export async function scanInstalledPackages(
  root: string,
  options: {
    catalog?: StoreCatalog
    appVersion?: string
    isPackaged?: boolean
  } = {},
): Promise<InstalledPackageView[]> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
    return []
  }

  let registry: PackageRegistry
  try {
    registry = await readPackageRegistry(root)
  } catch {
    registry = emptyPackageRegistry()
  }

  const versionsById = new Map<string, string[]>()
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const parsed = parsePackageDirectoryName(entry.name)
    if (parsed === undefined) continue
    const list = versionsById.get(parsed.id) ?? []
    list.push(parsed.version)
    versionsById.set(parsed.id, list)
  }

  const catalogById = new Map(options.catalog?.packages.map((item) => [item.id, item]) ?? [])
  const views: InstalledPackageView[] = []

  for (const id of [...versionsById.keys()].sort()) {
    const rawVersions = (versionsById.get(id) ?? []).sort((a, b) => compareSemver(b, a))
    const versions =
      options.isPackaged === true
        ? rawVersions.filter((ver) => registryEntryFor(registry, `${id}@${ver}`)?.source === 'official-store')
        : rawVersions
    if (versions.length === 0) continue

    const pinned = activeVersionFor(registry, id)
    const activeVersion = pinned !== undefined && versions.includes(pinned) ? pinned : versions[0]!
    const packageKey = `${id}@${activeVersion}`
    const regEntry = registryEntryFor(registry, packageKey)
    if (options.isPackaged === true && (regEntry === undefined || regEntry.source !== 'official-store')) {
      continue
    }

    let loaded: LoadedPackage
    try {
      loaded = await loadPackageDirectory(join(root, packageKey), regEntry?.hash)
    } catch {
      continue
    }

    const display = loaded.manifest.display
    const accent: PackageAccent = display?.accent ?? 'slate'
    const name = display?.name ?? id
    const shortBadge = display?.shortBadge ?? ([...name][0] ?? id[0] ?? '?').toUpperCase()
    const description = display?.description ?? `平台包 ${packageKey}`
    const category = display?.category ?? 'tools'
    const portals = display?.portals ?? []
    const scripts = display?.scripts ?? []

    const installedFeedId =
      regEntry?.feedId ?? (regEntry?.source === 'official-store' ? OFFICIAL_PUBLIC_FEED_ID : undefined)

    const storeEntry = catalogById.get(id)
    let latestCompatibleVersion: string | undefined
    if (storeEntry !== undefined && storeEntry.display.comingSoon !== true && storeEntry.versions.length > 0) {
      const storeFeedId = storeEntry.feedId ?? OFFICIAL_PUBLIC_FEED_ID
      const feedCompatible = installedFeedId === undefined || installedFeedId === storeFeedId
      if (feedCompatible) {
        const compatible = storeEntry.versions
          .filter((v) => {
            if (!isAppVersionCompatible(options.appVersion ?? '0.1.0', v.minAppVersion)) return false
            return findRevokedCatalogEntry(options.catalog, id, v.version) === undefined
          })
          .sort((a, b) => compareSemver(b.version, a.version))
        latestCompatibleVersion = compatible[0]?.version
      }
    }
    const hasUpdate = latestCompatibleVersion !== undefined && compareSemver(latestCompatibleVersion, activeVersion) > 0

    views.push({
      id,
      version: packageKey,
      activeVersion,
      availableLocalVersions: versions,
      hash: loaded.hash,
      source: regEntry?.source ?? 'local',
      ...(regEntry?.feedId === undefined ? {} : { feedId: regEntry.feedId }),
      ...(regEntry?.trustMode === undefined ? {} : { trustMode: regEntry.trustMode }),
      ...(loaded.manifest.author === undefined ? {} : { author: loaded.manifest.author }),
      ...(loaded.manifest.access === undefined ? {} : { access: loaded.manifest.access }),
      installedAt: regEntry?.installedAt ?? regEntry?.recordedAt ?? '',
      name,
      shortBadge,
      accent,
      badgeClass: packageAccentBadgeClass(accent),
      description,
      category,
      portals,
      scripts,
      origins: loaded.manifest.origins,
      ...(loaded.manifest.platforms === undefined ? {} : { platforms: loaded.manifest.platforms }),
      hasCompanion: loaded.hasCompanion,
      ...(loaded.manifest.extendsPackage === undefined ? {} : { extendsPackage: loaded.manifest.extendsPackage }),
      ...(loaded.manifest.extensionEntry === undefined ? {} : { extensionEntry: loaded.manifest.extensionEntry }),
      ...(loaded.manifest.nativeRuntimes === undefined ? {} : { nativeRuntimes: loaded.manifest.nativeRuntimes }),
      hasUpdate,
      ...(latestCompatibleVersion === undefined ? {} : { latestCompatibleVersion }),
    })
  }

  return views
}

export type StartedPackage = {
  readonly loaded: LoadedPackage
}

/**
 * 启动某个包 id 的显式活跃版本（或指定 `targetVersion`）：
 * - **生产打包态（`ctx.core.isPackaged !== false`）严禁无签名本地 TOFU**：必须存在 `source === 'official-store'` 的已验签注册表记录；
 * - 校验 CRL 吊销状态与整目录哈希（I24）后挂载运行时。
 */
export async function startPackageFromDisk(
  ctx: Context,
  runtime: PackageRuntime,
  id: string,
  targetVersion?: string,
): Promise<StartedPackage | undefined> {
  const root = packagesRoot(ctx)
  let directories: { name: string; version: string }[]
  let registry: PackageRegistry
  try {
    directories = await listVersionDirectories(root, id)
    if (directories.length === 0) return undefined
    registry = await readPackageRegistry(root)
  } catch (error) {
    if (error instanceof PackageLoadError) throw toPackageLoadError(error)
    if (error instanceof PackageRegistryError) throw toRegistryError(error)
    throw error
  }

  const chosenVersion = targetVersion ?? activeVersionFor(registry, id)
  const selected =
    chosenVersion !== undefined ? directories.find((entry) => entry.version === chosenVersion) : directories.at(-1)
  if (selected === undefined) {
    if (chosenVersion !== undefined) {
      throw toPackageLoadError(new PackageLoadError('IO_ERROR', `找不到平台包 ${id}@${chosenVersion} 目录`))
    }
    return undefined
  }

  const packageKey = `${id}@${selected.version}`
  const regEntry = registryEntryFor(registry, packageKey)
  const isPackaged = ctx.core.isPackaged !== false
  if (isPackaged && (regEntry === undefined || regEntry.source !== 'official-store')) {
    throw new GinkoError('PACKAGE_INVALID', `生产打包态禁止启动未经官方商店 Ed25519 验签安装的本地包：${packageKey}`, {
      packageCode: 'UNSIGNED_LOCAL_BLOCKED',
      packageId: id,
      version: selected.version,
    })
  }

  let loaded: LoadedPackage
  try {
    loaded = await loadPackageDirectory(join(root, selected.name), regEntry?.hash)
  } catch (error) {
    if (error instanceof PackageLoadError) throw toPackageLoadError(error)
    throw error
  }

  const cachedCatalog = await readCachedCatalogForCrl(root)
  assertPackageNotRevoked(cachedCatalog, loaded.manifest.id, loaded.manifest.version)
  await runtime.start(loaded)

  // 仅非打包开发态允许首次本地 TOFU 记录哈希
  if (!isPackaged && regEntry === undefined) {
    try {
      await recordPackageHash(root, registry, packageKey, loaded.hash, new Date(ctx.core.clock.now()).toISOString(), {
        source: 'local',
        setActive: activeVersionFor(registry, id) === undefined,
      })
    } catch (error) {
      await runtime.stop(id).catch(() => undefined)
      if (error instanceof PackageRegistryError) throw toRegistryError(error)
      throw error
    }
  }
  return { loaded }
}

/** 启动重放上次已启动的平台包（按字母序稳定重放；单包坏/被篡改/被吊销自动隔离并告警，不阻断浏览器启动）。 */
export async function replayStartedPackages(
  ctx: Context,
  runtime: PackageRuntime,
  initialStarted: readonly string[],
  onCompleted?: () => void,
): Promise<void> {
  if (initialStarted.length === 0) return
  const ordered = [...new Set(initialStarted)].sort()
  for (const id of ordered) {
    try {
      const started = await startPackageFromDisk(ctx, runtime, id)
      if (started === undefined) {
        ctx.core.onWarning('平台包重放失败，已隔离', {
          packageId: id,
          code: 'NOT_FOUND',
        })
      }
    } catch (error) {
      const ginkoErr = error instanceof GinkoError ? error : undefined
      ctx.core.onWarning('平台包重放失败，已隔离', {
        packageId: id,
        ...(ginkoErr !== undefined ? { code: ginkoErr.code } : {}),
        ...(ginkoErr?.details?.['packageCode'] !== undefined ? { packageCode: ginkoErr.details['packageCode'] } : {}),
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  onCompleted?.()
}

export function toPackageLoadError(error: PackageLoadError): GinkoError {
  const code = error.code === 'HASH_MISMATCH' ? 'PACKAGE_HASH_MISMATCH' : 'PACKAGE_INVALID'
  const details: Record<string, unknown> = { packageCode: error.code }
  if (error.issues !== undefined) details['issues'] = error.issues
  return new GinkoError(code, error.message, details)
}

export function toRegistryError(error: PackageRegistryError): GinkoError {
  return new GinkoError('PACKAGE_INVALID', error.message, { packageCode: error.code })
}

// ── 签名商店紧急吊销列表（CRL）执行器 ─────────────────────────────────────

export async function readCachedCatalogForCrl(
  packagesRootDir: string,
): Promise<Pick<StoreCatalog, 'revoked'> | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(packagesRootDir, '.catalog-cache.json'), 'utf8')) as {
      catalog?: { revoked?: unknown }
    }
    if (!Array.isArray(raw.catalog?.revoked)) return undefined
    const revoked: StoreRevokedEntry[] = []
    for (const item of raw.catalog.revoked) {
      if (!isRecord(item)) continue
      const id = typeof item['id'] === 'string' ? item['id'] : ''
      const reason = typeof item['reason'] === 'string' ? item['reason'] : ''
      const revokedAt = typeof item['revokedAt'] === 'string' ? item['revokedAt'] : ''
      if (!isValidPackageId(id) || reason === '' || revokedAt === '') continue
      const version = typeof item['version'] === 'string' ? item['version'] : undefined
      revoked.push({ id, ...(version === undefined ? {} : { version }), reason, revokedAt })
    }
    return { revoked }
  } catch {
    return undefined
  }
}

export function toRevokedPackageError(packageId: string, hit: StoreRevokedEntry, version?: string): GinkoError {
  const label =
    hit.version !== undefined
      ? `${packageId}@${hit.version}`
      : version !== undefined
        ? `${packageId}@${version}`
        : packageId
  return new GinkoError('PACKAGE_INVALID', `平台包 ${label} 已被签名目录吊销：${hit.reason}`, {
    packageCode: 'PACKAGE_REVOKED',
    packageId,
    ...(hit.version !== undefined ? { version: hit.version } : version !== undefined ? { version } : {}),
    reason: hit.reason,
    revokedAt: hit.revokedAt,
  })
}

export function assertPackageNotRevoked(
  catalog: Pick<StoreCatalog, 'revoked'> | undefined,
  packageId: string,
  version?: string,
): void {
  const hit = findRevokedCatalogEntry(catalog, packageId, version)
  if (hit !== undefined) throw toRevokedPackageError(packageId, hit, version)
}

export type EnforceRevocationsEnv = {
  ctx: Context
  catalog: StoreCatalog
  runtime: PackageRuntime
  companionHost?: { stopForPackage(packageId: string): Promise<void> }
  getStartedPackageIds: () => string[]
  detachStoppedWorkspaceViews: (id: string, nextStarted: readonly string[]) => void
}

export async function enforceCatalogRevocations(env: EnforceRevocationsEnv): Promise<string[]> {
  const { ctx, catalog, runtime, companionHost } = env
  if (catalog.revoked === undefined || catalog.revoked.length === 0) return []

  const startedIds = env.getStartedPackageIds()
  const runningSnapshots = runtime.snapshot()
  const candidateIds = new Set<string>([...startedIds, ...runningSnapshots.map((snap) => snap.id)])
  if (candidateIds.size === 0) return []

  let registry: PackageRegistry | undefined
  try {
    registry = await readPackageRegistry(packagesRoot(ctx))
  } catch {
    registry = undefined
  }

  const revokedMatches: Array<{ id: string; version: string | undefined; entry: StoreRevokedEntry }> = []
  for (const id of candidateIds) {
    const runningVersion =
      runtime.getRunning(id)?.manifest.version ?? (registry ? activeVersionFor(registry, id) : undefined)
    const hit = findRevokedCatalogEntry(catalog, id, runningVersion)
    if (hit !== undefined) revokedMatches.push({ id, version: runningVersion, entry: hit })
  }
  if (revokedMatches.length === 0) return []

  let currentStarted = [...startedIds]
  const stoppedIds: string[] = []
  for (const match of revokedMatches) {
    await companionHost?.stopForPackage(match.id)
    await runtime.stop(match.id)
    stoppedIds.push(match.id)
    if (currentStarted.includes(match.id)) {
      currentStarted = normalizeStartedPackageIds(currentStarted.filter((id) => id !== match.id))
      ctx.core.store.setSetting(STARTED_PACKAGES_SETTING_KEY, currentStarted, ctx.core.clock.now())
      env.detachStoppedWorkspaceViews(match.id, currentStarted)
    }
    const label = match.version !== undefined ? `${match.id}@${match.version}` : match.id
    ctx.core.onAudit({
      type: 'package_revoked_stopped',
      packageId: match.id,
      ...(match.version !== undefined ? { version: match.version } : {}),
      reason: match.entry.reason,
      revokedAt: match.entry.revokedAt,
    })
    ctx.core.onWarning(`已自动停止被签名目录紧急吊销的平台包 ${label}：${match.entry.reason}`, {
      packageId: match.id,
      ...(match.version !== undefined ? { version: match.version } : {}),
      reason: match.entry.reason,
      revokedAt: match.entry.revokedAt,
    })
  }
  ctx.emit('ginko:packages/changed', currentStarted)
  return stoppedIds
}
