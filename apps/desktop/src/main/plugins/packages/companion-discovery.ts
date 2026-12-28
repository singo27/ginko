/**
 * 伴生 RPA 发现、最小环境白名单与回环控制地址校验（从 `companion-host.ts` 拆出，守 `check:host` ≤350 行）。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import type { CapabilityDefinition } from '@ginko/control-plane'
import {
  clampCompanionMaxOldSpaceMb,
  COMPANION_HEARTBEAT_STALE_MS,
  DEFAULT_COMPANION_MAX_OLD_SPACE_MB,
  isValidPackageId,
  type CompanionEntityBindingSyncItem,
  type CompanionManifest,
  type CompanionPlanSummary,
  type CompanionRuntimeState,
} from '@ginko/desktop-contracts'
import type { CompanionControlFetchFn } from './companion-control'
import { formatCompanionNodeOptions, injectCompanionV8Args } from './companion-v8'

export {
  assertLoopbackControlEndpoint,
  COMPANION_CONTROL_TIMEOUT_MS,
  INVOKE_ACTION_MAX_TIMEOUT_MS,
  postCompanionControl,
  type CompanionControlFetchFn,
} from './companion-control'

export {
  buildCompanionSpawnEnv,
  formatCompanionNodeOptions,
  injectCompanionV8Args,
  normalizeCompanionPlans,
  resolveCompanionMaxOldSpaceMb,
} from './companion-v8'

export type ManagedCompanion = {
  discovered?: DiscoveredCompanion
  companionId: string
  packageId: string
  version: string
  processState: CompanionRuntimeState['processState']
  restarts: number
  lastError?: string
  heartbeatAt?: number
  controlEndpoint?: string
  controlSecret?: string
  clientId?: string
  tokenFilePath?: string
  child?: CompanionChildHandle
  restartTimer?: NodeJS.Timeout
  stopping: boolean
  plans: CompanionPlanSummary[]
  registeredTools: string[]
  meta?: Record<string, unknown>
}

export function toCompanionRuntimeState(entry: ManagedCompanion, now: number): CompanionRuntimeState {
  const online =
    entry.processState === 'running' &&
    entry.heartbeatAt !== undefined &&
    now - entry.heartbeatAt <= COMPANION_HEARTBEAT_STALE_MS
  return {
    companionId: entry.companionId,
    packageId: entry.packageId,
    version: entry.version,
    processState: entry.processState,
    online,
    ...(entry.heartbeatAt === undefined ? {} : { heartbeatAt: entry.heartbeatAt }),
    restarts: entry.restarts,
    ...(entry.lastError === undefined ? {} : { lastError: entry.lastError }),
    plans: entry.plans,
    registeredTools: [...entry.registeredTools],
    ...(entry.meta === undefined ? {} : { meta: entry.meta }),
  }
}

export type CompanionChildHandle = {
  readonly pid?: number
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  once(event: 'error', listener: (error: Error) => void): unknown
}

export type CompanionSpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string>; stdio: 'ignore' },
) => CompanionChildHandle

export type CompanionHostOptions = {
  readonly userDataDir: string
  readonly companionSearchRoots?: readonly string[]
  readonly getCompanionSearchRoots?: () => readonly string[]
  readonly nodeExecutable?: string
  readonly getMcpHttpUrl?: () => string | null
  readonly getPackageRegistryUrl?: (packageId: string) => string | null
  readonly getPeerTargetPackageId?: (packageId: string) => string | undefined
  readonly getLegacyBindingsJson?: (packageId: string) => string | null
  readonly onEntityBindingsReport?: (packageId: string, bindings: readonly CompanionEntityBindingSyncItem[]) => void
  readonly registerCapability?: (definition: CapabilityDefinition<string>) => () => void
  readonly hasRegisteredCapability?: (id: string) => boolean
  readonly issuePairingToken?: (companion: CompanionManifest) => Promise<{ clientId: string; token: string } | null>
  readonly revokePairingToken?: (clientId: string) => void | Promise<void>
  readonly now?: () => number
  readonly onChanged?: () => void
  readonly onWarning?: (message: string, details?: Record<string, unknown>) => void
  readonly spawnFn?: CompanionSpawnFn
  readonly fetchFn?: CompanionControlFetchFn
  /** 测试注入自定义退避间隔（默认 `[1000, 3000, 9000]`）。 */
  readonly backoffMs?: readonly number[]
  /** 伴生子进程 V8 老生代堆上限覆盖（MiB，强制夹取至 `[256, 4096]`，缺省取清单声明或 1024）。 */
  readonly maxOldSpaceSizeMb?: number
}

export const defaultCompanionSpawn: CompanionSpawnFn = (command, args, opts): ChildProcess =>
  spawn(command, injectCompanionV8Args(args, opts.env), { cwd: opts.cwd, env: opts.env, stdio: opts.stdio })

export const defaultCompanionFetch: CompanionControlFetchFn = (url, init) =>
  fetch(url, init).then((resp) => ({ ok: resp.ok, status: resp.status, json: () => resp.json() }))

export function resolveDefaultCompanionSearchRoots(input: {
  userDataDir: string
  packagesRootDir: string
  installedPackages: ReadonlyArray<{ id: string; activeVersion: string }>
  isPackaged: boolean
  appPath: string
  resourcesPath?: string
}): string[] {
  const devPluginsDir = !input.isPackaged ? process.env['GINKO_DEV_PLUGINS_DIR']?.trim() : undefined
  return [
    ...input.installedPackages.map((pkg) => join(input.packagesRootDir, `${pkg.id}@${pkg.activeVersion}`, 'companion')),
    ...(!input.isPackaged
      ? [
          ...(devPluginsDir ? [resolve(devPluginsDir)] : []),
          join(input.userDataDir, 'companions'),
          input.packagesRootDir,
          ...(input.appPath !== ''
            ? [resolve(input.appPath, '../../plugins'), join(input.appPath, 'dist', 'companions')]
            : []),
        ]
      : []),
  ]
}

const ALLOWED_BASE_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'COMSPEC',
  'NODE_ENV',
]

export type DiscoveredCompanion = {
  readonly manifest: CompanionManifest
  readonly rootDir: string
  readonly entryPath: string
}

/** 构造伴生子进程最小环境变量白名单（严禁透传整份 `process.env`，默认注入 V8 堆内存护栏）。 */
export function buildCompanionChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string>>,
  maxOldSpaceSizeMb: number = DEFAULT_COMPANION_MAX_OLD_SPACE_MB,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of ALLOWED_BASE_ENV_KEYS) {
    const val = baseEnv[key]
    if (typeof val === 'string' && val !== '') out[key] = val
  }
  out['NODE_OPTIONS'] = formatCompanionNodeOptions(maxOldSpaceSizeMb)
  for (const [key, val] of Object.entries(overrides)) {
    out[key] = val
  }
  return out
}

function parseCompanionManifest(raw: unknown, rootDir: string): DiscoveredCompanion | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const companionId = typeof record['companionId'] === 'string' ? record['companionId'].trim() : ''
  const packageId = typeof record['packageId'] === 'string' ? record['packageId'].trim() : ''
  const version = typeof record['version'] === 'string' ? record['version'].trim() : ''
  const entry = typeof record['entry'] === 'string' ? record['entry'].trim() : ''
  const displayName = typeof record['displayName'] === 'string' ? record['displayName'].trim() : undefined
  const rawMaxOldSpace = record['maxOldSpaceSizeMb']
  if (
    rawMaxOldSpace !== undefined &&
    (typeof rawMaxOldSpace !== 'number' || !Number.isFinite(rawMaxOldSpace) || rawMaxOldSpace <= 0)
  )
    return null
  const maxOldSpaceSizeMb = rawMaxOldSpace !== undefined ? clampCompanionMaxOldSpaceMb(rawMaxOldSpace) : undefined

  if (companionId === '' || !/^[a-z][a-z0-9_-]{1,48}$/.test(companionId)) return null
  if (!isValidPackageId(packageId) || version === '' || entry === '' || isAbsolute(entry)) return null

  const resolvedRoot = resolve(rootDir)
  const entryPath = resolve(resolvedRoot, entry)
  if (!entryPath.startsWith(`${resolvedRoot}/`) && !entryPath.startsWith(`${resolvedRoot}\\`)) return null
  try {
    const entryStat = lstatSync(entryPath)
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) return null
    const realRoot = realpathSync(resolvedRoot)
    const realEntry = realpathSync(entryPath)
    const realPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
    if (!realEntry.startsWith(realPrefix)) return null
  } catch {
    return null
  }

  return {
    manifest: {
      companionId,
      packageId,
      version,
      entry,
      ...(displayName === undefined || displayName === '' ? {} : { displayName }),
      ...(maxOldSpaceSizeMb === undefined ? {} : { maxOldSpaceSizeMb }),
    },
    rootDir: resolvedRoot,
    entryPath,
  }
}

function tryLoadCompanionDir(dir: string, seenIds: Set<string>, found: DiscoveredCompanion[]): boolean {
  const manifestPath = join(dir, 'companion.json')
  if (!existsSync(manifestPath)) return false
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
    const item = parseCompanionManifest(parsed, dir)
    if (item !== null && !seenIds.has(item.manifest.companionId)) {
      seenIds.add(item.manifest.companionId)
      found.push(item)
      return true
    }
  } catch {
    // 坏清单静默跳过，不阻断宿主启动
  }
  return false
}

/**
 * 扫描受控伴生目录：
 * 支持直接伴生目录（`<dir>/companion.json`）、标准集合目录（`<root>/<name>/companion.json`）、
 * 已安装包目录（`<root>/<id>@<ver>/companion/companion.json`）及开发态 `plugins/<id>/dist/companion/companion.json`。
 */
export function discoverCompanionManifests(searchRoots: readonly string[]): DiscoveredCompanion[] {
  const found: DiscoveredCompanion[] = []
  const seenIds = new Set<string>()
  for (const root of searchRoots) {
    if (!existsSync(root)) continue
    if (tryLoadCompanionDir(root, seenIds, found)) continue
    let entries: string[]
    try {
      entries = readdirSync(root)
    } catch {
      continue
    }
    for (const name of entries) {
      const subDir = join(root, name)
      if (tryLoadCompanionDir(subDir, seenIds, found)) continue
      if (tryLoadCompanionDir(join(subDir, 'companion'), seenIds, found)) continue
      tryLoadCompanionDir(join(subDir, 'dist', 'companion'), seenIds, found)
    }
  }
  return found
}

/** 对账已发现伴生清单与托管表（新增条目、更新停态版本、移除失联条目）。 */
export function reconcileDiscoveredCompanions(
  managed: Map<string, ManagedCompanion>,
  roots: readonly string[],
): DiscoveredCompanion[] {
  const items = discoverCompanionManifests(roots)
  const byId = new Map(items.map((item) => [item.manifest.companionId, item]))
  for (const item of items) {
    const { companionId, packageId, version } = item.manifest
    const existing = managed.get(companionId)
    if (existing === undefined) {
      managed.set(companionId, {
        restarts: 0,
        stopping: false,
        plans: [],
        registeredTools: [],
        discovered: item,
        companionId,
        packageId,
        version,
        processState: 'stopped',
      })
    } else {
      existing.discovered = item
      if (existing.processState === 'stopped') existing.version = version
    }
  }
  for (const [id, entry] of managed) {
    if (byId.has(id) || entry.discovered === undefined) continue
    delete entry.discovered
    if (entry.processState === 'stopped') managed.delete(id)
  }
  return items
}

/** 校验伴生上行调用方（`reportState` / `syncBindings`）归属该已托管且运行中的 `companionId` 与 `packageId`。 */
export function verifyManagedCompanionCaller(
  existing: ManagedCompanion | undefined,
  companionId: string,
  packageId: string,
  callerClientId: string | undefined,
): void {
  if (existing === undefined) throw new GinkoError('GRANT_DENIED', `未托管的伴生实例：${companionId}`)
  if (existing.packageId !== packageId)
    throw new GinkoError('GRANT_DENIED', `伴生进程 ${companionId} 不属于平台包 ${packageId}`)
  if (existing.stopping || existing.processState === 'stopped')
    throw new GinkoError('GRANT_DENIED', `伴生进程 ${companionId} 已停止，禁止上行上报`)
  if (existing.clientId !== undefined && callerClientId !== existing.clientId)
    throw new GinkoError('GRANT_DENIED', `伴生调用 clientId 与已托管实例不匹配：${companionId}`)
  if (existing.clientId === undefined && callerClientId !== undefined)
    throw new GinkoError('GRANT_DENIED', `伴生实例 ${companionId} 未绑定客户端凭据，拒绝上行上报`)
}
