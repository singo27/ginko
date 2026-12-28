/**
 * 伴生进程托管器、官方扩展模块（`extendsPackage`）进程内发现、动态工具网关与回环控制（v0.6.0 合并模块）。
 *
 * 合并原 `companion-host.ts`、`companion-discovery.ts`、`companion-v8.ts`、`companion-control.ts`、`companion-tools.ts`：
 * - **串行生命周期互斥锁**：按 `companionId` 串行化 `ensureStarted` / `stopCompanion` / `reloadPackage`，杜绝并发竞态；
 * - **可靠停机（`SIGTERM` → 有界等待 → `SIGKILL` 兜底）**：避免孤儿进程与泄漏；
 * - **管道捕获 `stderr` 环形缓冲（脱敏后入诊断）**：不再 `stdio: 'ignore'` 吞掉崩溃日志；
 * - **官方 `extendsPackage` 扩展发现**：通过 `GINKO_PLUGIN_EXTENSIONS_JSON` 传入已验签纯 JS 扩展模块路径，彻底替代 `0033` `peerAccess`；
 * - **通用旁路原生运行时**：通过 `GINKO_PLUGIN_RUNTIME_DIR` 注入宿主预下载验签目录（底座零具体引擎耦合）。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { ERROR_META, GinkoError, type ErrorCode } from '@ginko/browser-core'
import {
  ALL_CAPABILITY_SCHEMAS,
  type CapabilityDefinition,
  type InvocationContext,
  type PrecheckResult,
} from '@ginko/control-plane'
import {
  clampCompanionMaxOldSpaceMb,
  COMPANION_HEARTBEAT_STALE_MS,
  DEFAULT_COMPANION_MAX_OLD_SPACE_MB,
  GINKO_PLUGIN_EXTENSIONS_ENV,
  GINKO_PLUGIN_RUNTIME_DIR_ENV,
  isPureJsExtensionEntry,
  isValidPackageId,
  sanitizeCompanionMeta,
  validateCompanionControlResultData,
  type CapabilityTier,
  type CompanionControlRequest,
  type CompanionControlResult,
  type CompanionDynamicToolSpec,
  type CompanionManifest,
  type CompanionPlanSummary,
  type CompanionRuntimeState,
  type CompanionStateReport,
  type PluginExtensionModuleRef,
} from '@ginko/desktop-contracts'
import { nativeRuntimeRootForPackage } from './native-runtime'
import { isRecord, parsePackageDirectoryName, type LoadedPackage } from './verify-archive'

export const COMPANION_MAX_RESTARTS = 3
export const COMPANION_RESTART_BACKOFF_MS: readonly number[] = [1_000, 3_000, 9_000]
export const COMPANION_CONTROL_TIMEOUT_MS = 10_000
export const INVOKE_ACTION_MAX_TIMEOUT_MS = 30_000
export const COMPANION_STOP_GRACE_MS = 3_000
export const COMPANION_TOOL_DEFAULT_TIMEOUT_MS = 30_000
export const COMPANION_TOOL_IMPORT_TIMEOUT_MS = 600_000
export const COMPANION_TOOL_PRECHECK_TIMEOUT_MS = 10_000

const STDERR_RING_MAX_LINES = 200
const STDERR_RING_MAX_BYTES = 64 * 1024

const SECRET_IN_STDERR_RE =
  /(ginko_pat_[A-Za-z0-9._-]+|Bearer\s+[A-Za-z0-9._~+/-]+=*|x-ginko-control-secret["'\s:=]+[A-Za-z0-9._-]+)/gi

function redactStderrChunk(raw: string): string {
  return raw.replace(SECRET_IN_STDERR_RE, '[REDACTED]')
}

export class BoundedStderrRing {
  private readonly lines: string[] = []
  private totalBytes = 0
  private remainder = ''

  push(chunk: Buffer | string): void {
    const text = redactStderrChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    const combined = this.remainder + text
    const parts = combined.split(/\r?\n/)
    this.remainder = parts.pop() ?? ''
    if (this.remainder.length > 4_096) {
      this.appendLine(this.remainder.slice(0, 4_096))
      this.remainder = ''
    }
    for (const line of parts) {
      if (line.length > 0) this.appendLine(line.slice(0, 2_048))
    }
  }

  private appendLine(line: string): void {
    const bytes = Buffer.byteLength(line, 'utf8')
    this.lines.push(line)
    this.totalBytes += bytes
    while (this.lines.length > STDERR_RING_MAX_LINES || this.totalBytes > STDERR_RING_MAX_BYTES) {
      const dropped = this.lines.shift()
      if (dropped === undefined) break
      this.totalBytes -= Buffer.byteLength(dropped, 'utf8')
    }
  }

  snapshot(maxLines = 40): string[] {
    const all = this.remainder.length > 0 ? [...this.lines, this.remainder] : [...this.lines]
    return all.slice(-maxLines)
  }

  tailText(maxLines = 8): string {
    return this.snapshot(maxLines).join('\n')
  }

  clear(): void {
    this.lines.length = 0
    this.totalBytes = 0
    this.remainder = ''
  }
}

// ── V8 堆护栏与环境变量白名单 ──────────────────────────────────────────────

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

export function resolveCompanionMaxOldSpaceMb(
  manifest?: Pick<CompanionManifest, 'maxOldSpaceSizeMb'>,
  hostOverrideMb?: number,
): number {
  if (hostOverrideMb !== undefined) return clampCompanionMaxOldSpaceMb(hostOverrideMb)
  if (manifest?.maxOldSpaceSizeMb !== undefined) return clampCompanionMaxOldSpaceMb(manifest.maxOldSpaceSizeMb)
  return DEFAULT_COMPANION_MAX_OLD_SPACE_MB
}

export function formatCompanionNodeOptions(maxOldSpaceSizeMb: number): string {
  return `--max-old-space-size=${clampCompanionMaxOldSpaceMb(maxOldSpaceSizeMb)}`
}

export function injectCompanionV8Args(
  args: readonly string[],
  envOrMb?: Readonly<Record<string, string>> | number,
): string[] {
  if (args.some((arg) => arg.startsWith('--max-old-space-size='))) return [...args]
  let flag: string
  if (typeof envOrMb === 'number') {
    flag = formatCompanionNodeOptions(envOrMb)
  } else {
    const match = /(?:^|\s)(--max-old-space-size=(\d+))(?:\s|$)/.exec(envOrMb?.['NODE_OPTIONS'] ?? '')
    const parsedMb = match?.[2] !== undefined ? Number.parseInt(match[2], 10) : DEFAULT_COMPANION_MAX_OLD_SPACE_MB
    flag = formatCompanionNodeOptions(parsedMb)
  }
  return [flag, ...args]
}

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
  for (const [key, val] of Object.entries(overrides)) out[key] = val
  return out
}

export function sanitizeRegistryUrlForChild(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return null
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    parsed.username = ''
    parsed.password = ''
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return null
  }
}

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
      ...(typeof plan.pauseScopeId === 'string' && plan.pauseScopeId.trim() !== ''
        ? { pauseScopeId: plan.pauseScopeId.slice(0, 128) }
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

// ── 伴生目录发现与官方扩展模块（`extendsPackage`）解析 ──────────────────────

export type DiscoveredCompanion = {
  readonly manifest: CompanionManifest
  readonly rootDir: string
  readonly entryPath: string
}

export function resolveDefaultCompanionSearchRoots(input: {
  userDataDir: string
  packagesRootDir: string
  installedPackages: ReadonlyArray<{ id: string; activeVersion: string; source?: 'official-store' | 'local' }>
  isPackaged: boolean
  appPath: string
  resourcesPath?: string
}): string[] {
  const devPluginsDir = !input.isPackaged ? process.env['GINKO_DEV_PLUGINS_DIR']?.trim() : undefined
  const eligiblePackages = input.isPackaged
    ? input.installedPackages.filter((pkg) => pkg.source === 'official-store')
    : input.installedPackages
  return [
    ...eligiblePackages.map((pkg) => join(input.packagesRootDir, `${pkg.id}@${pkg.activeVersion}`, 'companion')),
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

function parseCompanionManifest(raw: unknown, rootDir: string): DiscoveredCompanion | null {
  if (!isRecord(raw)) return null
  const companionId = typeof raw['companionId'] === 'string' ? raw['companionId'].trim() : ''
  const packageId = typeof raw['packageId'] === 'string' ? raw['packageId'].trim() : ''
  const version = typeof raw['version'] === 'string' ? raw['version'].trim() : ''
  const entry = typeof raw['entry'] === 'string' ? raw['entry'].trim() : ''
  const displayName = typeof raw['displayName'] === 'string' ? raw['displayName'].trim() : undefined
  const rawMaxOldSpace = raw['maxOldSpaceSizeMb']
  if (
    rawMaxOldSpace !== undefined &&
    (typeof rawMaxOldSpace !== 'number' || !Number.isFinite(rawMaxOldSpace) || rawMaxOldSpace <= 0)
  ) {
    return null
  }
  const maxOldSpaceSizeMb = rawMaxOldSpace !== undefined ? clampCompanionMaxOldSpaceMb(rawMaxOldSpace) : undefined
  if (companionId === '' || !/^[a-z][a-z0-9_-]{1,48}$/.test(companionId)) return null
  if (!isValidPackageId(packageId) || version === '' || entry === '' || isAbsolute(entry)) return null

  const resolvedRoot = resolve(rootDir)
  // 若伴生位于 `<id>@<semver>/companion` 目录内，强制校验 companion.json 的 packageId/version 与宿主包目录严格一致，防跨包劫持。
  if (basename(resolvedRoot) === 'companion') {
    const parentPkg = parsePackageDirectoryName(basename(dirname(resolvedRoot)))
    if (parentPkg !== undefined) {
      if (parentPkg.id !== packageId || parentPkg.version !== version) return null
    }
  }
  const entryPath = resolve(resolvedRoot, entry)
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`
  if (!entryPath.startsWith(rootPrefix)) return null
  try {
    const rootStat = lstatSync(resolvedRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null
    const entryStat = lstatSync(entryPath)
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) return null
    const realRoot = realpathSync(resolvedRoot)
    const realEntry = realpathSync(entryPath)
    const realPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
    if (!realEntry.startsWith(realPrefix)) return null
    if (basename(resolvedRoot) === 'companion') {
      const parentDir = dirname(resolvedRoot)
      const parentPkg = parsePackageDirectoryName(basename(parentDir))
      if (parentPkg !== undefined) {
        const realParent = realpathSync(parentDir)
        const parentPrefix = realParent.endsWith(sep) ? realParent : `${realParent}${sep}`
        if (!realRoot.startsWith(parentPrefix) || !realEntry.startsWith(parentPrefix)) return null
      }
    }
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
    const st = lstatSync(manifestPath)
    if (st.isSymbolicLink() || !st.isFile()) return false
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

/**
 * 将已验签且处于启动态的扩展包列表安全转换为注入宿主伴生的 `PluginExtensionModuleRef[]`：
 * 逐项复核 `extensionEntry` 是包根内的非软链普通文件（防路径穿越与软链逃逸）。
 */
export function resolveVerifiedExtensionModules(extensions: readonly LoadedPackage[]): PluginExtensionModuleRef[] {
  const refs: PluginExtensionModuleRef[] = []
  for (const loaded of extensions) {
    const entryRel = loaded.manifest.extensionEntry
    if (loaded.manifest.extendsPackage === undefined || entryRel === undefined) continue
    if (!isPureJsExtensionEntry(entryRel)) continue
    try {
      const realRoot = realpathSync(resolve(loaded.dir))
      const candidate = resolve(realRoot, entryRel)
      const st = lstatSync(candidate)
      if (st.isSymbolicLink() || !st.isFile()) continue
      const realEntry = realpathSync(candidate)
      const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
      if (!realEntry.startsWith(prefix)) continue
      refs.push({
        packageId: loaded.manifest.id,
        version: loaded.manifest.version,
        rootDir: realRoot,
        entryPath: realEntry,
        origins: [...loaded.manifest.origins],
        ...(loaded.manifest.platforms === undefined ? {} : { platforms: loaded.manifest.platforms }),
        ...(loaded.manifest.display?.name === undefined ? {} : { displayName: loaded.manifest.display.name }),
      })
    } catch {
      // 单个损坏扩展跳过，不阻断主伴生启动
    }
  }
  return refs
}

// ── 回环控制与动态 `<packageId>_*` 工具网关 ────────────────────────────────

export type CompanionControlFetchFn = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export async function postCompanionControl(
  fetchFn: CompanionControlFetchFn,
  controlEndpoint: string,
  controlSecret: string | undefined,
  request: CompanionControlRequest,
  options: { readonly timeoutMs?: number } = {},
): Promise<CompanionControlResult> {
  const url = assertLoopbackControlEndpoint(controlEndpoint)
  const defaultTimeout =
    request.action === 'invoke_action' ? INVOKE_ACTION_MAX_TIMEOUT_MS : COMPANION_CONTROL_TIMEOUT_MS
  const requestedTimeout =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : defaultTimeout
  const effectiveTimeout =
    request.action === 'invoke_action' ? Math.min(requestedTimeout, INVOKE_ACTION_MAX_TIMEOUT_MS) : requestedTimeout
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), effectiveTimeout)
  timer.unref?.()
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
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        ...(request.payload === undefined ? {} : { payload: request.payload }),
      }),
      signal: controller.signal,
    })
    if (!resp.ok) throw new GinkoError('STAGE_UNAVAILABLE', `伴生控制转发失败：HTTP ${resp.status}`)
    const body = (await resp.json().catch(() => ({}))) as { accepted?: boolean; message?: string; data?: unknown }
    if (body.data !== undefined) {
      const dataCheck = validateCompanionControlResultData(body.data)
      if (!dataCheck.ok) {
        throw new GinkoError('EVIDENCE_REJECTED', `伴生控制结果 data 超限或非法：${dataCheck.reason}`, {
          companionId: request.companionId,
          action: request.action,
          reason: dataCheck.reason,
        })
      }
    }
    return {
      ok: true,
      companionId: request.companionId,
      action: request.action,
      accepted: body.accepted !== false,
      ...(typeof body.message === 'string' ? { message: body.message } : {}),
      ...(body.data !== undefined ? { data: body.data } : {}),
    }
  } finally {
    clearTimeout(timer)
  }
}

const ALLOWED_DYNAMIC_TIERS = new Set<Exclude<CapabilityTier, 'human-only'>>([
  'read',
  'act',
  'act.lent',
  'platform.write',
  'data.write',
  'system',
])
const ALLOWED_TARGET_KINDS = new Set<CompanionDynamicToolSpec['targetKind']>(['none', 'session', 'entity'])
const DYNAMIC_TOOL_SUFFIX_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,95}$/

type CompanionToolEndpoint = { readonly controlEndpoint?: string; readonly controlSecret?: string }

type CompanionToolCallerPayload =
  | { kind: 'human' }
  | { kind: 'plugin_ui'; packageId: string }
  | { kind: 'scheduler' }
  | { kind: 'client'; clientId: string }

function callerPayloadOf(invocation: InvocationContext): CompanionToolCallerPayload {
  if (invocation.clientId === 'human') return { kind: 'human' }
  if (invocation.callerPackageId !== undefined) return { kind: 'plugin_ui', packageId: invocation.callerPackageId }
  if (invocation.clientId.startsWith('scheduler:')) return { kind: 'scheduler' }
  return { kind: 'client', clientId: invocation.clientId }
}

function throwCompanionToolError(rawError: unknown, fallbackMessage: string): never {
  if (isRecord(rawError)) {
    const rawCode = rawError['code']
    const code: ErrorCode =
      typeof rawCode === 'string' && Object.hasOwn(ERROR_META, rawCode) ? (rawCode as ErrorCode) : 'STAGE_UNAVAILABLE'
    const message =
      typeof rawError['message'] === 'string' && rawError['message'] !== '' ? rawError['message'] : fallbackMessage
    const rawDetails = isRecord(rawError['details']) ? { ...rawError['details'] } : undefined
    const details =
      code === rawCode || typeof rawCode !== 'string'
        ? rawDetails
        : { ...(rawDetails ?? {}), companionErrorCode: rawCode }
    throw new GinkoError(code, message, details)
  }
  throw new GinkoError('STAGE_UNAVAILABLE', fallbackMessage)
}

function timeoutForTool(tool: CompanionDynamicToolSpec, phase: 'precheck' | 'execute'): number {
  if (phase === 'precheck') return COMPANION_TOOL_PRECHECK_TIMEOUT_MS
  if (tool.taskSupport === 'optional' || tool.id.toLowerCase().includes('import')) {
    return COMPANION_TOOL_IMPORT_TIMEOUT_MS
  }
  return COMPANION_TOOL_DEFAULT_TIMEOUT_MS
}

async function postCompanionToolInvoke(
  fetchFn: CompanionControlFetchFn,
  endpoint: CompanionToolEndpoint | undefined,
  tool: CompanionDynamicToolSpec,
  bodyPayload: Record<string, unknown>,
  phase: 'precheck' | 'execute',
  outerSignal?: AbortSignal,
): Promise<unknown> {
  if (endpoint?.controlEndpoint === undefined || endpoint.controlEndpoint.trim() === '') {
    throw new GinkoError('STAGE_UNAVAILABLE', `伴生进程尚未就绪或离线，无法执行 ${tool.id}`)
  }
  if (outerSignal?.aborted) {
    throw new GinkoError('STAGE_UNAVAILABLE', `工具调用已取消：${tool.id}`, { reason: 'aborted' })
  }
  const url = assertLoopbackControlEndpoint(endpoint.controlEndpoint)
  const controller = new AbortController()
  const timeoutMs = timeoutForTool(tool, phase)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()
  const onOuterAbort = (): void => controller.abort()
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true })

  try {
    let resp: Awaited<ReturnType<CompanionControlFetchFn>>
    try {
      resp = await fetchFn(url.toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(endpoint.controlSecret === undefined ? {} : { 'x-ginko-control-secret': endpoint.controlSecret }),
        },
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      })
    } catch (error) {
      if (outerSignal?.aborted) {
        throw new GinkoError('STAGE_UNAVAILABLE', `工具调用已取消：${tool.id}`, { reason: 'aborted' })
      }
      if (timedOut) {
        throw new GinkoError('WAIT_TIMEOUT', `伴生工具执行超时（${tool.id}，>${timeoutMs}ms）`, {
          toolId: tool.id,
          timeoutMs,
        })
      }
      throw new GinkoError(
        'STAGE_UNAVAILABLE',
        `伴生工具网关调用失败（${tool.id}）：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const parsed = await resp.json().catch(() => null)
    if (isRecord(parsed) && parsed['ok'] === false) {
      throwCompanionToolError(parsed['error'], `伴生工具返回错误（${tool.id}）`)
    }
    if (!resp.ok) {
      throw new GinkoError('STAGE_UNAVAILABLE', `伴生工具网关返回 HTTP ${resp.status}（${tool.id}）`)
    }
    return parsed
  } finally {
    clearTimeout(timer)
    outerSignal?.removeEventListener('abort', onOuterAbort)
  }
}

function toPrecheckResult(toolId: string, raw: unknown): PrecheckResult {
  const payload = isRecord(raw) && raw['ok'] === true && isRecord(raw['data']) ? raw['data'] : raw
  if (isRecord(payload)) {
    const directSummary = typeof payload['summary'] === 'string' ? payload['summary'].trim() : ''
    const targetSummary = typeof payload['targetSummary'] === 'string' ? payload['targetSummary'].trim() : ''
    const impactSummary = typeof payload['impactSummary'] === 'string' ? payload['impactSummary'].trim() : ''
    const summary = directSummary || [targetSummary, impactSummary].filter((s) => s !== '').join(' · ') || toolId
    const details: Record<string, unknown> = {
      ...(isRecord(payload['details']) ? payload['details'] : {}),
      ...(targetSummary !== '' ? { targetSummary } : {}),
      ...(impactSummary !== '' ? { impactSummary } : {}),
      ...(typeof payload['entityRef'] === 'string' ? { entityRef: payload['entityRef'] } : {}),
    }
    return Object.keys(details).length > 0 ? { summary, details } : { summary }
  }
  return { summary: toolId }
}

class CompanionToolRegistrar {
  private readonly byCompanion = new Map<string, Map<string, { signature: string; dispose: () => void }>>()

  constructor(
    private readonly deps: {
      readonly registerCapability: (definition: CapabilityDefinition<string>) => () => void
      readonly hasRegisteredCapability: (id: string) => boolean
      readonly fetchFn: CompanionControlFetchFn
      readonly getEndpoint: (companionId: string) => CompanionToolEndpoint | undefined
      readonly onWarning?: (message: string, details?: Record<string, unknown>) => void
    },
  ) {}

  validateToolSpec(companionId: string, packageId: string, spec: CompanionDynamicToolSpec): string | null {
    const prefix = `${packageId}_`
    if (typeof spec.id !== 'string' || !spec.id.startsWith(prefix)) {
      return `工具 id 必须以 "${prefix}" 开头：${String(spec.id)}`
    }
    if (!DYNAMIC_TOOL_SUFFIX_PATTERN.test(spec.id.slice(prefix.length))) return `工具 id 后缀非法：${spec.id}`
    if (Object.hasOwn(ALL_CAPABILITY_SCHEMAS, spec.id)) return `禁止覆盖宿主静态内置能力：${spec.id}`
    if (!this.byCompanion.get(companionId)?.has(spec.id) && this.deps.hasRegisteredCapability(spec.id)) {
      return `能力已被注册（静态或其他伴生占用）：${spec.id}`
    }
    if (!ALLOWED_DYNAMIC_TIERS.has(spec.tier)) return `非法动态工具档位：${String(spec.tier)}`
    if (!ALLOWED_TARGET_KINDS.has(spec.targetKind)) return `非法动态工具 targetKind：${String(spec.targetKind)}`
    if (typeof spec.description !== 'string' || spec.description.trim() === '') {
      return `动态工具缺少 description：${spec.id}`
    }
    if (!isRecord(spec.inputSchema) || spec.inputSchema['type'] !== 'object') {
      return `动态工具缺少合法 object inputSchema：${spec.id}`
    }
    return null
  }

  reconcile(companionId: string, packageId: string, tools: readonly CompanionDynamicToolSpec[]): string[] {
    let current = this.byCompanion.get(companionId)
    if (current === undefined) {
      current = new Map()
      this.byCompanion.set(companionId, current)
    }

    const validSpecs = new Map<string, { spec: CompanionDynamicToolSpec; sig: string }>()
    for (const spec of tools) {
      if (!isRecord(spec)) continue
      const problem = this.validateToolSpec(companionId, packageId, spec)
      if (problem !== null) {
        this.deps.onWarning?.(`拒绝注册非法伴生动态工具（${companionId}）：${problem}`, {
          companionId,
          packageId,
          toolId: typeof spec.id === 'string' ? spec.id : 'unknown',
        })
        continue
      }
      if (!validSpecs.has(spec.id)) {
        const sig = JSON.stringify({
          id: spec.id,
          tier: spec.tier,
          description: spec.description,
          targetKind: spec.targetKind,
          inputSchema: spec.inputSchema,
          auditFields: spec.auditFields ?? [],
          taskSupport: spec.taskSupport ?? null,
        })
        validSpecs.set(spec.id, { spec, sig })
      }
    }

    for (const [toolId, existing] of [...current.entries()]) {
      const incoming = validSpecs.get(toolId)
      if (incoming === undefined || incoming.sig !== existing.signature) {
        existing.dispose()
        current.delete(toolId)
      }
    }

    for (const [toolId, { spec, sig }] of validSpecs) {
      if (current.has(toolId)) continue
      const definition: CapabilityDefinition<string> = {
        id: spec.id,
        tier: spec.tier,
        description: spec.description,
        targetKind: spec.targetKind,
        inputSchema: spec.inputSchema,
        ...(spec.auditFields !== undefined ? { auditFields: [...spec.auditFields] } : {}),
        ...(spec.taskSupport !== undefined ? { taskSupport: spec.taskSupport } : {}),
        ...(spec.tier === 'data.write'
          ? {
              precheck: async (input, invocation) => {
                const raw = await postCompanionToolInvoke(
                  this.deps.fetchFn,
                  this.deps.getEndpoint(companionId),
                  spec,
                  { kind: 'tool_invoke', toolId: spec.id, input, phase: 'precheck' },
                  'precheck',
                  invocation.signal,
                )
                return toPrecheckResult(spec.id, raw)
              },
            }
          : {}),
        handler: async (input, invocation) => {
          const raw = await postCompanionToolInvoke(
            this.deps.fetchFn,
            this.deps.getEndpoint(companionId),
            spec,
            {
              kind: 'tool_invoke',
              toolId: spec.id,
              input,
              caller: callerPayloadOf(invocation),
              phase: 'execute',
            },
            'execute',
            invocation.signal,
          )
          if (isRecord(raw) && raw['ok'] === true && 'data' in raw) return raw['data']
          return raw
        },
      }
      try {
        const dispose = this.deps.registerCapability(definition)
        current.set(toolId, { signature: sig, dispose })
      } catch (error) {
        this.deps.onWarning?.(
          `注册伴生动态工具失败（${spec.id}）：${error instanceof Error ? error.message : String(error)}`,
          { companionId, packageId, toolId: spec.id },
        )
      }
    }

    return [...current.keys()]
  }

  unregisterForCompanion(companionId: string): void {
    const current = this.byCompanion.get(companionId)
    if (current === undefined) return
    this.byCompanion.delete(companionId)
    for (const entry of current.values()) {
      try {
        entry.dispose()
      } catch {
        // 已卸载忽略
      }
    }
  }

  unregisterAll(): void {
    for (const companionId of [...this.byCompanion.keys()]) this.unregisterForCompanion(companionId)
  }
}

// ── 伴生托管主类（CompanionHost）──────────────────────────────────────────

export type CompanionChildHandle = {
  readonly pid?: number
  readonly stderr?: Readable | null
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  once(event: 'error', listener: (error: Error) => void): unknown
}

export type CompanionSpawnOptions = {
  readonly cwd: string
  readonly env: Record<string, string>
  readonly stdio: ['ignore', 'ignore', 'pipe']
}

export type CompanionSpawnFn = (
  command: string,
  args: readonly string[],
  options: CompanionSpawnOptions,
) => CompanionChildHandle

export type CompanionHostOptions = {
  readonly userDataDir: string
  readonly isPackaged?: boolean
  readonly getRunningPackage?: (packageId: string) => LoadedPackage | undefined
  readonly companionSearchRoots?: readonly string[]
  readonly getCompanionSearchRoots?: () => readonly string[]
  readonly nodeExecutable?: string
  readonly getMcpHttpUrl?: () => string | null
  readonly getPackageRegistryUrl?: (packageId: string) => string | null
  readonly getExtensionModulesForHost?: (packageId: string) => readonly PluginExtensionModuleRef[]
  readonly getLegacyBindingsJson?: (packageId: string) => string | null
  readonly registerCapability?: (definition: CapabilityDefinition<string>) => () => void
  readonly hasRegisteredCapability?: (id: string) => boolean
  readonly issuePairingToken?: (companion: CompanionManifest) => Promise<{ clientId: string; token: string } | null>
  readonly revokePairingToken?: (clientId: string) => void | Promise<void>
  readonly now?: () => number
  readonly onChanged?: () => void
  readonly onWarning?: (message: string, details?: Record<string, unknown>) => void
  readonly onDiagnosticLog?: (event: string, message: string, data: Record<string, unknown>) => void
  readonly spawnFn?: CompanionSpawnFn
  readonly fetchFn?: CompanionControlFetchFn
  readonly backoffMs?: readonly number[]
  readonly stopGraceMs?: number
  readonly maxOldSpaceSizeMb?: number
}

export const defaultCompanionSpawn: CompanionSpawnFn = (command, args, opts): ChildProcess =>
  spawn(command, injectCompanionV8Args(args, opts.env), { cwd: opts.cwd, env: opts.env, stdio: opts.stdio })

export const defaultCompanionFetch: CompanionControlFetchFn = (url, init) =>
  fetch(url, init).then((resp) => ({ ok: resp.ok, status: resp.status, json: () => resp.json() }))

type ManagedCompanion = {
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
  extensionsSignature?: string
  stderrRing: BoundedStderrRing
}

export class CompanionHost {
  private readonly managed = new Map<string, ManagedCompanion>()
  private readonly lifecycleLocks = new Map<string, Promise<void>>()
  private reconcileLock: Promise<void> = Promise.resolve()
  private readonly nowFn: () => number
  private readonly spawnFn: CompanionSpawnFn
  private readonly fetchFn: CompanionControlFetchFn
  private readonly backoffMs: readonly number[]
  private readonly stopGraceMs: number
  private readonly toolRegistrar?: CompanionToolRegistrar
  private disposed = false

  constructor(private readonly options: CompanionHostOptions) {
    this.nowFn = options.now ?? (() => Date.now())
    this.spawnFn = options.spawnFn ?? defaultCompanionSpawn
    this.fetchFn = options.fetchFn ?? defaultCompanionFetch
    this.backoffMs = options.backoffMs ?? COMPANION_RESTART_BACKOFF_MS
    this.stopGraceMs = options.stopGraceMs ?? COMPANION_STOP_GRACE_MS
    if (options.registerCapability !== undefined) {
      this.toolRegistrar = new CompanionToolRegistrar({
        registerCapability: options.registerCapability,
        hasRegisteredCapability: options.hasRegisteredCapability ?? (() => false),
        fetchFn: this.fetchFn,
        getEndpoint: (id) => this.managed.get(id),
        ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
      })
    }
    this.refreshDiscovered()
  }

  /** 串行化 `reloadPackage` 与 `syncStartedPackages`，消除跨步骤停机-发现-启动竞态。 */
  private withReconcileLock<T>(work: () => Promise<T>): Promise<T> {
    const prev = this.reconcileLock
    const run = prev.then(work, work)
    this.reconcileLock = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 按 `companionId` 串行化启停/重载生命周期，防止并发竞态产生双进程或野令牌。 */
  private withLifecycleLock<T>(companionId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleLocks.get(companionId) ?? Promise.resolve()
    const run = prev.then(work, work)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.lifecycleLocks.set(companionId, tail)
    void tail.finally(() => {
      if (this.lifecycleLocks.get(companionId) === tail) this.lifecycleLocks.delete(companionId)
    })
    return run
  }

  refreshDiscovered(): DiscoveredCompanion[] {
    const roots = [...(this.options.getCompanionSearchRoots?.() ?? []), ...(this.options.companionSearchRoots ?? [])]
    const items = discoverCompanionManifests(roots)
    const byId = new Map(items.map((item) => [item.manifest.companionId, item]))
    for (const item of items) {
      const { companionId, packageId, version } = item.manifest
      const existing = this.managed.get(companionId)
      if (existing === undefined) {
        this.managed.set(companionId, {
          restarts: 0,
          stopping: false,
          plans: [],
          registeredTools: [],
          discovered: item,
          companionId,
          packageId,
          version,
          processState: 'stopped',
          stderrRing: new BoundedStderrRing(),
        })
      } else {
        existing.discovered = item
        if (existing.processState === 'stopped') existing.version = version
      }
    }
    for (const [id, entry] of this.managed) {
      if (byId.has(id) || entry.discovered === undefined) continue
      delete entry.discovered
      if (entry.processState === 'stopped') this.managed.delete(id)
    }
    return items
  }

  resolveRunningPackageIdForClient(clientId: string): string | undefined {
    for (const e of this.managed.values()) {
      if (e.clientId === clientId && !e.stopping && e.processState !== 'stopped') return e.packageId
    }
    return undefined
  }

  getActiveTasksForPackage(packageId: string): Array<{ companionId: string; planId: string; entityRef: string }> {
    const now = this.nowFn()
    const isOnline = (e: ManagedCompanion): boolean =>
      e.processState === 'running' && e.heartbeatAt !== undefined && now - e.heartbeatAt <= COMPANION_HEARTBEAT_STALE_MS
    return [...this.managed.values()]
      .filter((e) => e.packageId === packageId && isOnline(e))
      .flatMap((e) =>
        e.plans
          .filter((p) => p.status === 'running')
          .map((p) => ({ companionId: e.companionId, planId: p.planId, entityRef: p.entityRef })),
      )
  }

  assertNoActiveTasksForPackage(packageId: string, actionLabel = '停止'): void {
    const activeTasks = this.getActiveTasksForPackage(packageId)
    if (activeTasks.length === 0) return
    const planIds = activeTasks.map((t) => t.planId).join('、')
    throw new GinkoError(
      'CAPACITY',
      `平台包 ${packageId} 仍有 ${activeTasks.length} 个正在执行的采集/导入任务（${planIds}），请等待完成或暂停后再${actionLabel}`,
      { packageCode: 'ACTIVE_TASK_RUNNING', packageId, activeTasks },
    )
  }

  getRecentStderr(companionId: string, maxLines = 40): string[] {
    return this.managed.get(companionId)?.stderrRing.snapshot(maxLines) ?? []
  }

  async stopForPackage(
    packageId: string,
    options: { remove?: boolean; checkActiveTasks?: boolean } = {},
  ): Promise<void> {
    if (options.checkActiveTasks === true) {
      this.assertNoActiveTasksForPackage(packageId, options.remove ? '卸载' : '停止')
    }
    const ids = [...this.managed.values()].filter((e) => e.packageId === packageId).map((e) => e.companionId)
    for (const id of ids) {
      await this.stopCompanion(id)
      if (options.remove === true) this.managed.delete(id)
    }
    if (options.remove === true && ids.length > 0 && !this.disposed) this.options.onChanged?.()
  }

  reloadPackage(packageId: string, isStarted: boolean): Promise<void> {
    return this.withReconcileLock(async () => {
      if (this.disposed) return
      const entries = [...this.managed.values()].filter((e) => e.packageId === packageId)
      const wasRunning = entries.some((e) => e.processState === 'running' || e.processState === 'starting')
      for (const entry of entries) await this.stopCompanion(entry.companionId)
      this.refreshDiscovered()
      if (!isStarted && !wasRunning) return
      for (const entry of this.managed.values()) {
        if (entry.packageId === packageId && entry.discovered !== undefined) await this.ensureStarted(entry.companionId)
      }
    })
  }

  syncStartedPackages(startedPackageIds: readonly string[]): Promise<void> {
    return this.withReconcileLock(async () => {
      if (this.disposed) return
      this.refreshDiscovered()
      const allowedSet = new Set(startedPackageIds)
      for (const entry of this.managed.values()) {
        if (!allowedSet.has(entry.packageId)) await this.stopCompanion(entry.companionId)
      }
      for (const packageId of allowedSet) {
        const nextExtensionsJson = JSON.stringify(this.options.getExtensionModulesForHost?.(packageId) ?? [])
        for (const entry of this.managed.values()) {
          if (entry.packageId !== packageId || entry.discovered === undefined) continue
          // 若主包依赖的已启动扩展模块集合发生变化，优雅重启以加载最新进程内扩展
          if (
            (entry.processState === 'running' || entry.processState === 'starting') &&
            entry.extensionsSignature !== undefined &&
            entry.extensionsSignature !== nextExtensionsJson
          ) {
            await this.stopCompanion(entry.companionId)
          }
          await this.ensureStarted(entry.companionId)
        }
      }
    })
  }

  ensureStarted(companionId: string): Promise<void> {
    return this.withLifecycleLock(companionId, () => this.ensureStartedUnlocked(companionId))
  }

  stopCompanion(companionId: string): Promise<void> {
    const entry = this.managed.get(companionId)
    if (entry !== undefined) entry.stopping = true
    return this.withLifecycleLock(companionId, () => this.stopCompanionUnlocked(companionId))
  }

  private verifyPackagedCompanionBinding(entry: ManagedCompanion): boolean {
    if (this.options.isPackaged !== true || this.options.getRunningPackage === undefined) return true
    const discovered = entry.discovered
    if (discovered === undefined) return false
    const running = this.options.getRunningPackage(entry.packageId)
    if (running === undefined) return false
    if (
      discovered.manifest.packageId !== running.manifest.id ||
      discovered.manifest.version !== running.manifest.version
    ) {
      return false
    }
    try {
      const realPkgDir = realpathSync(resolve(running.dir))
      const realCompRoot = realpathSync(resolve(discovered.rootDir))
      const realCompEntry = realpathSync(resolve(discovered.entryPath))
      const pkgPrefix = realPkgDir.endsWith(sep) ? realPkgDir : `${realPkgDir}${sep}`
      return realCompRoot.startsWith(pkgPrefix) && realCompEntry.startsWith(pkgPrefix)
    } catch {
      return false
    }
  }

  private async ensureStartedUnlocked(companionId: string): Promise<void> {
    if (this.disposed) return
    const entry = this.managed.get(companionId)
    if (entry === undefined || entry.discovered === undefined) return
    if (entry.processState === 'running' || entry.processState === 'starting') return

    // 生产打包态纵深校验：伴生真实目录与入口必须严格归属于已通过 Ed25519 验签且运行中的对应平台包
    if (!this.verifyPackagedCompanionBinding(entry)) {
      entry.processState = 'degraded'
      entry.lastError = `生产打包态拒绝拉起未验签或跨包归属不匹配的伴生进程：${entry.companionId}`
      this.options.onWarning?.(entry.lastError, {
        companionId: entry.companionId,
        packageId: entry.packageId,
        rootDir: entry.discovered.rootDir,
      })
      this.options.onChanged?.()
      return
    }

    entry.stopping = false
    entry.processState = 'starting'
    delete entry.lastError
    entry.stderrRing.clear()
    this.options.onChanged?.()

    const abortStartup = async (issuedClientId?: string, tokenPath?: string): Promise<void> => {
      await this.resetRuntimeFields(entry, tokenPath, issuedClientId)
      if (!this.disposed) this.options.onChanged?.()
    }

    try {
      await this.revokeClient(entry)
      if (this.disposed || entry.stopping) return await abortStartup()
      const pairing = await this.options.issuePairingToken?.(entry.discovered.manifest)
      if (this.disposed || entry.stopping) return await abortStartup(pairing?.clientId)
      const controlSecret = randomBytes(24).toString('hex')
      const tokenDir = join(this.options.userDataDir, 'runs', 'companions')
      const pluginDataDir = join(this.options.userDataDir, 'plugin-data', entry.packageId)
      const runtimeDir = nativeRuntimeRootForPackage(this.options.userDataDir, entry.packageId)
      await Promise.all([
        mkdir(tokenDir, { recursive: true }),
        mkdir(pluginDataDir, { recursive: true }),
        mkdir(runtimeDir, { recursive: true }),
      ])
      if (this.disposed || entry.stopping) return await abortStartup(pairing?.clientId)
      entry.controlSecret = controlSecret
      if (pairing !== null && pairing !== undefined) {
        const tokenFilePath = join(tokenDir, `${entry.companionId}.token`)
        entry.clientId = pairing.clientId
        entry.tokenFilePath = tokenFilePath
        await writeFile(tokenFilePath, pairing.token, { encoding: 'utf8', mode: 0o600 })
        if (this.disposed || entry.stopping) return await abortStartup(pairing.clientId, tokenFilePath)
      }

      const extensions = this.options.getExtensionModulesForHost?.(entry.packageId) ?? []
      const extensionsJson = JSON.stringify(extensions)
      entry.extensionsSignature = extensionsJson

      const heapMb = resolveCompanionMaxOldSpaceMb(entry.discovered.manifest, this.options.maxOldSpaceSizeMb)
      const mcpUrl = this.options.getMcpHttpUrl?.() ?? null
      const registryUrl = sanitizeRegistryUrlForChild(this.options.getPackageRegistryUrl?.(entry.packageId))
      const legacyBindingsJson = this.options.getLegacyBindingsJson?.(entry.packageId) ?? null
      const env = buildCompanionChildEnv(
        process.env,
        {
          ELECTRON_RUN_AS_NODE: '1',
          GINKO_COMPANION_ID: entry.companionId,
          GINKO_PACKAGE_ID: entry.packageId,
          GINKO_USER_DATA_DIR: this.options.userDataDir,
          GINKO_PLUGIN_DATA_DIR: pluginDataDir,
          [GINKO_PLUGIN_RUNTIME_DIR_ENV]: runtimeDir,
          [GINKO_PLUGIN_EXTENSIONS_ENV]: extensionsJson,
          GINKO_COMPANION_CONTROL_SECRET: controlSecret,
          ...(mcpUrl !== null ? { GINKO_MCP_URL: mcpUrl } : {}),
          ...(registryUrl !== null ? { GINKO_PACKAGE_REGISTRY_URL: registryUrl } : {}),
          ...(entry.tokenFilePath !== undefined ? { GINKO_COMPANION_TOKEN_FILE: entry.tokenFilePath } : {}),
          ...(legacyBindingsJson !== null ? { GINKO_LEGACY_BINDINGS_JSON: legacyBindingsJson } : {}),
        },
        heapMb,
      )

      const child = this.spawnFn(this.options.nodeExecutable ?? process.execPath, [entry.discovered.entryPath], {
        cwd: entry.discovered.rootDir,
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      if (child.stderr !== undefined && child.stderr !== null) {
        child.stderr.on('data', (chunk: Buffer | string) => {
          entry.stderrRing.push(chunk)
        })
      }
      entry.child = child
      entry.processState = 'running'
      this.options.onChanged?.()
      child.once('error', (error) => this.handleChildExit(entry, child, null, null, error.message))
      child.once('exit', (code, signal) => this.handleChildExit(entry, child, code, signal))
    } catch (error) {
      entry.processState = 'degraded'
      entry.lastError = error instanceof Error ? error.message : String(error)
      this.options.onWarning?.(`伴生进程 ${entry.companionId} 启动失败：${entry.lastError}`, {
        companionId: entry.companionId,
        packageId: entry.packageId,
      })
      this.options.onChanged?.()
    }
  }

  private handleChildExit(
    entry: ManagedCompanion,
    child: CompanionChildHandle,
    code: number | null,
    signal: NodeJS.Signals | null,
    err?: string,
  ): void {
    if (entry.child !== child) return
    delete entry.child
    if (entry.stopping || this.disposed) {
      entry.processState = 'stopped'
      if (!this.disposed) this.options.onChanged?.()
      return
    }
    const baseReason = err ?? `退出码 ${String(code ?? signal ?? 'unknown')}`
    const recentStderr = this.getRecentStderr(entry.companionId, 20)
    const stderrTail = entry.stderrRing.tailText(6)
    entry.lastError = stderrTail !== '' ? `${baseReason} | stderr: ${stderrTail}` : baseReason
    this.options.onDiagnosticLog?.('companion.exit', `伴生进程 ${entry.companionId} 异常退出：${baseReason}`, {
      companionId: entry.companionId,
      packageId: entry.packageId,
      code: code ?? null,
      signal: signal ?? null,
      restarts: entry.restarts,
      ...(recentStderr.length > 0 ? { recentStderr } : {}),
    })

    if (entry.restarts < COMPANION_MAX_RESTARTS) {
      const delay = this.backoffMs[entry.restarts] ?? this.backoffMs[this.backoffMs.length - 1] ?? 9_000
      entry.restarts += 1
      entry.processState = 'starting'
      this.options.onWarning?.(`伴生进程 ${entry.companionId} 异常退出（第 ${entry.restarts} 次重启）：${baseReason}`, {
        companionId: entry.companionId,
        packageId: entry.packageId,
        restarts: entry.restarts,
        ...(recentStderr.length > 0 ? { recentStderr } : {}),
      })
      this.options.onChanged?.()
      if (entry.restartTimer !== undefined) clearTimeout(entry.restartTimer)
      entry.restartTimer = setTimeout(() => {
        delete entry.restartTimer
        if (entry.stopping || this.disposed) return
        entry.processState = 'stopped'
        void this.ensureStarted(entry.companionId)
      }, delay)
      entry.restartTimer.unref?.()
      return
    }
    this.toolRegistrar?.unregisterForCompanion(entry.companionId)
    entry.registeredTools = []
    entry.processState = 'degraded'
    const fullStderr = this.getRecentStderr(entry.companionId, 40)
    this.options.onWarning?.(`伴生进程 ${entry.companionId} 连续异常重启超限已降级：${baseReason}`, {
      companionId: entry.companionId,
      packageId: entry.packageId,
      restarts: entry.restarts,
      ...(stderrTail !== '' ? { stderrTail } : {}),
      ...(fullStderr.length > 0 ? { recentStderr: fullStderr } : {}),
    })
    this.options.onChanged?.()
  }

  private async stopCompanionUnlocked(companionId: string): Promise<void> {
    const entry = this.managed.get(companionId)
    if (entry === undefined) return
    entry.stopping = true
    this.toolRegistrar?.unregisterForCompanion(companionId)
    entry.registeredTools = []
    if (entry.restartTimer !== undefined) {
      clearTimeout(entry.restartTimer)
      delete entry.restartTimer
    }
    const child = entry.child
    if (child !== undefined) {
      delete entry.child
      await this.terminateChildWithEscalation(child, companionId)
    }
    entry.restarts = 0
    await this.resetRuntimeFields(entry)
    if (!this.disposed) this.options.onChanged?.()
  }

  /** 发送 `SIGTERM` 并等待子进程优雅退出；超时未退自动升级 `SIGKILL`（零僵尸/孤儿）。 */
  private async terminateChildWithEscalation(child: CompanionChildHandle, companionId: string): Promise<void> {
    await new Promise<void>((resolveStop) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolveStop()
      }
      child.once('exit', done)
      child.once('error', done)
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 已退出忽略
        }
        this.options.onWarning?.(`伴生进程 ${companionId} 未在 ${this.stopGraceMs}ms 内响应 SIGTERM，已强制 SIGKILL`, {
          companionId,
        })
        done()
      }, this.stopGraceMs)
      killTimer.unref?.()
      try {
        const signaled = child.kill('SIGTERM')
        if (signaled === false) done()
      } catch {
        done()
      }
    })
  }

  private async revokeClient(entry: ManagedCompanion): Promise<void> {
    if (entry.clientId === undefined) return
    const prev = entry.clientId
    delete entry.clientId
    await Promise.resolve(this.options.revokePairingToken?.(prev)).catch(() => undefined)
  }

  private async resetRuntimeFields(
    entry: ManagedCompanion,
    overrideTokenPath?: string,
    overrideClientId?: string,
  ): Promise<void> {
    const tokenPath = overrideTokenPath ?? entry.tokenFilePath
    if (tokenPath !== undefined) await unlink(tokenPath).catch(() => undefined)
    delete entry.tokenFilePath
    delete entry.controlSecret
    delete entry.controlEndpoint
    delete entry.meta
    const clientId = overrideClientId ?? entry.clientId
    if (clientId !== undefined) {
      if (entry.clientId === clientId) delete entry.clientId
      await Promise.resolve(this.options.revokePairingToken?.(clientId)).catch(() => undefined)
    }
    entry.processState = 'stopped'
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.toolRegistrar?.unregisterAll()
    await Promise.all([...this.managed.keys()].map((id) => this.stopCompanion(id)))
  }

  verifyCompanionCaller(companionId: string, packageId: string, callerClientId: string | undefined): void {
    const existing = this.managed.get(companionId)
    if (existing === undefined) throw new GinkoError('GRANT_DENIED', `未托管的伴生实例：${companionId}`)
    if (existing.packageId !== packageId) {
      throw new GinkoError('GRANT_DENIED', `伴生进程 ${companionId} 不属于平台包 ${packageId}`)
    }
    if (existing.stopping || existing.processState === 'stopped') {
      throw new GinkoError('GRANT_DENIED', `伴生进程 ${companionId} 已停止，禁止上行上报`)
    }
    if (existing.clientId !== undefined && callerClientId !== existing.clientId) {
      throw new GinkoError('GRANT_DENIED', `伴生调用 clientId 与已托管实例不匹配：${companionId}`)
    }
    if (existing.clientId === undefined && callerClientId !== undefined) {
      throw new GinkoError('GRANT_DENIED', `伴生实例 ${companionId} 未绑定客户端凭据，拒绝上行上报`)
    }
  }

  /** 处理伴生进程上行的 `rpa_companion_reportState`（仅更新投影与动态工具，绝不自签实体绑定与持久化 Grant）。 */
  reportState(callerClientId: string | undefined, report: CompanionStateReport): { ok: true; receivedAt: number } {
    if (report.controlEndpoint !== undefined && report.controlEndpoint.trim() !== '') {
      assertLoopbackControlEndpoint(report.controlEndpoint)
    }
    this.verifyCompanionCaller(report.companionId, report.packageId, callerClientId)
    const receivedAt = this.nowFn()
    const target = this.managed.get(report.companionId)!
    target.version = report.version
    target.heartbeatAt = receivedAt
    if (report.controlEndpoint !== undefined) target.controlEndpoint = report.controlEndpoint
    target.plans = normalizeCompanionPlans(report.plans)
    if (target.processState === 'starting') target.processState = 'running'
    target.restarts = 0
    if (Array.isArray(report.tools) && this.toolRegistrar !== undefined) {
      target.registeredTools = this.toolRegistrar.reconcile(target.companionId, target.packageId, report.tools)
    }
    if (report.meta !== undefined) {
      const sanitized = sanitizeCompanionMeta(report.meta)
      if (sanitized !== undefined) target.meta = sanitized
      else delete target.meta
    }
    this.options.onChanged?.()
    return { ok: true, receivedAt }
  }

  async sendControl(
    request: CompanionControlRequest,
    options?: { readonly timeoutMs?: number },
  ): Promise<CompanionControlResult> {
    const entry = this.managed.get(request.companionId)
    if (entry === undefined) throw new GinkoError('NOT_FOUND', `未找到伴生采集器：${request.companionId}`)
    if (!entry.controlEndpoint) {
      throw new GinkoError('STAGE_UNAVAILABLE', `伴生采集器 ${request.companionId} 尚未上报回环控制地址（可能离线）`)
    }
    return postCompanionControl(this.fetchFn, entry.controlEndpoint, entry.controlSecret, request, options)
  }

  getManagedIdentity(companionId: string): { readonly clientId?: string; readonly packageId: string } | undefined {
    const e = this.managed.get(companionId)
    return e === undefined ? undefined : { ...(e.clientId ? { clientId: e.clientId } : {}), packageId: e.packageId }
  }

  snapshot(companionIdFilter?: string): CompanionRuntimeState[] {
    const now = this.nowFn()
    return [...this.managed.values()]
      .filter((e) => companionIdFilter === undefined || e.companionId === companionIdFilter)
      .map((entry) => {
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
      })
  }
}
