/**
 * 伴生 RPA 发现、最小环境白名单与回环控制地址校验（从 `companion-host.ts` 拆出，守 `check:host` ≤350 行）。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import type { CapabilityDefinition } from '@ginko/control-plane'
import {
  COMPANION_HEARTBEAT_STALE_MS,
  isValidPackageId,
  type CompanionControlRequest,
  type CompanionControlResult,
  type CompanionEntityBindingSyncItem,
  type CompanionManifest,
  type CompanionPlanSummary,
  type CompanionRuntimeState,
} from '@ginko/contracts'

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
  }
}

export const COMPANION_CONTROL_TIMEOUT_MS = 10_000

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

export type CompanionControlFetchFn = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export type CompanionHostOptions = {
  readonly userDataDir: string
  readonly companionSearchRoots?: readonly string[]
  readonly getCompanionSearchRoots?: () => readonly string[]
  readonly nodeExecutable?: string
  readonly getMcpHttpUrl?: () => string | null
  readonly getPackageRegistryUrl?: () => string | null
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
}

export const defaultCompanionSpawn: CompanionSpawnFn = (command, args, opts): ChildProcess =>
  spawn(command, [...args], { cwd: opts.cwd, env: opts.env, stdio: opts.stdio })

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

/** 转发控制动作到本机伴生回环 HTTP 控制口。 */
export async function postCompanionControl(
  fetchFn: CompanionControlFetchFn,
  controlEndpoint: string,
  controlSecret: string | undefined,
  request: CompanionControlRequest,
): Promise<CompanionControlResult> {
  const url = assertLoopbackControlEndpoint(controlEndpoint)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), COMPANION_CONTROL_TIMEOUT_MS)
  try {
    const resp = await fetchFn(url.toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(controlSecret === undefined ? {} : { 'x-ginko-control-secret': controlSecret }),
      },
      body: JSON.stringify({
        action: request.action,
        ...(request.planId === undefined ? {} : { planId: request.planId }),
        ...(request.entityRef === undefined ? {} : { entityRef: request.entityRef }),
        ...(request.payload === undefined ? {} : { payload: request.payload }),
      }),
      signal: controller.signal,
    })
    if (!resp.ok) throw new GinkoError('STAGE_UNAVAILABLE', `伴生控制转发失败：HTTP ${resp.status}`)
    const body = (await resp.json().catch(() => ({}))) as { accepted?: boolean; message?: string }
    return {
      ok: true,
      companionId: request.companionId,
      action: request.action,
      accepted: body.accepted !== false,
      ...(typeof body.message === 'string' ? { message: body.message } : {}),
    }
  } finally {
    clearTimeout(timer)
  }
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

/** 构造伴生子进程最小环境变量白名单（严禁透传整份 `process.env`）。 */
export function buildCompanionChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of ALLOWED_BASE_ENV_KEYS) {
    const val = baseEnv[key]
    if (typeof val === 'string' && val !== '') out[key] = val
  }
  for (const [key, val] of Object.entries(overrides)) {
    out[key] = val
  }
  return out
}

/** 校验伴生控制口地址：仅允许本机回环 `http://127.0.0.1:<port>/...`（防 SSRF）。 */
export function assertLoopbackControlEndpoint(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new GinkoError('INVALID_INPUT', '伴生控制地址 URL 非法')
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.port === '') {
    throw new GinkoError('INVALID_INPUT', '伴生控制地址仅允许本机回环 http://127.0.0.1:<port>/...')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new GinkoError('INVALID_INPUT', '伴生控制地址禁止携带凭据')
  }
  return parsed
}

function parseCompanionManifest(raw: unknown, rootDir: string): DiscoveredCompanion | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const companionId = typeof record['companionId'] === 'string' ? record['companionId'].trim() : ''
  const packageId = typeof record['packageId'] === 'string' ? record['packageId'].trim() : ''
  const version = typeof record['version'] === 'string' ? record['version'].trim() : ''
  const entry = typeof record['entry'] === 'string' ? record['entry'].trim() : ''
  const displayName = typeof record['displayName'] === 'string' ? record['displayName'].trim() : undefined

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

/** 裁剪并归一化伴生上报的计划卡列表（防超长文本/脏字段污染快照投影）。 */
export function normalizeCompanionPlans(rawPlans: readonly CompanionPlanSummary[]): CompanionPlanSummary[] {
  const out: CompanionPlanSummary[] = []
  for (const plan of rawPlans) {
    if (typeof plan !== 'object' || plan === null) continue
    if (
      typeof plan.planId !== 'string' ||
      typeof plan.entityRef !== 'string' ||
      typeof plan.sessionId !== 'string' ||
      typeof plan.schedule !== 'string'
    ) {
      continue
    }
    const status =
      plan.status === 'active' || plan.status === 'running' || plan.status === 'paused' ? plan.status : 'paused'
    out.push({
      planId: plan.planId.slice(0, 128),
      entityRef: plan.entityRef.slice(0, 128),
      sessionId: plan.sessionId.slice(0, 128),
      schedule: plan.schedule.slice(0, 64),
      status,
      ...(plan.pauseReason === undefined ? {} : { pauseReason: plan.pauseReason }),
      ...(typeof plan.pauseSessionId === 'string' && plan.pauseSessionId.trim() !== ''
        ? { pauseSessionId: plan.pauseSessionId.slice(0, 128) }
        : {}),
      ...(typeof plan.pauseAdvertiserId === 'string' && plan.pauseAdvertiserId.trim() !== ''
        ? { pauseAdvertiserId: plan.pauseAdvertiserId.slice(0, 128) }
        : {}),
      ...(typeof plan.lastRunAt === 'number' ? { lastRunAt: plan.lastRunAt } : {}),
      ...(typeof plan.lastSummary === 'string' ? { lastSummary: plan.lastSummary.slice(0, 240) } : {}),
      pendingDays: Array.isArray(plan.pendingDays)
        ? plan.pendingDays.filter((d): d is string => typeof d === 'string').slice(0, 64)
        : [],
    })
  }
  return out
}
