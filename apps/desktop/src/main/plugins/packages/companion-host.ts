/** 伴生 RPA 进程按需托管、动态 `<packageId>_*` 工具网关注册与双向状态桥（守 `check:host` ≤350 行）。 */
import { randomBytes } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { GinkoError } from '@ginko/browser-core'
import type {
  CompanionControlRequest,
  CompanionControlResult,
  CompanionRuntimeState,
  CompanionStateReport,
} from '@ginko/contracts'
import * as disc from './companion-discovery'
import type { ManagedCompanion } from './companion-discovery'
import { CompanionToolRegistrar } from './companion-tools'

export * from './companion-discovery'

export const COMPANION_MAX_RESTARTS = 3
export const COMPANION_RESTART_BACKOFF_MS: readonly number[] = [1_000, 3_000, 9_000]

export class CompanionHost {
  private readonly managed = new Map<string, ManagedCompanion>()
  private readonly nowFn: () => number
  private readonly spawnFn: disc.CompanionSpawnFn
  private readonly fetchFn: disc.CompanionControlFetchFn
  private readonly backoffMs: readonly number[]
  private readonly toolRegistrar?: CompanionToolRegistrar
  private disposed = false

  constructor(private readonly options: disc.CompanionHostOptions) {
    this.nowFn = options.now ?? (() => Date.now())
    this.spawnFn = options.spawnFn ?? disc.defaultCompanionSpawn
    this.fetchFn = options.fetchFn ?? disc.defaultCompanionFetch
    this.backoffMs = options.backoffMs ?? COMPANION_RESTART_BACKOFF_MS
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

  /** 重新扫描受控目录中的伴生清单。 */
  refreshDiscovered(): disc.DiscoveredCompanion[] {
    const roots = [...(this.options.getCompanionSearchRoots?.() ?? []), ...(this.options.companionSearchRoots ?? [])]
    const items = disc.discoverCompanionManifests(roots)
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

  /** 返回指定平台包当前正在执行的采集/导入任务（仅在线伴生 `running` 计划）。 */
  getActiveTasksForPackage(packageId: string): Array<{ companionId: string; planId: string; entityRef: string }> {
    const now = this.nowFn()
    return [...this.managed.values()]
      .filter((e) => e.packageId === packageId && disc.toCompanionRuntimeState(e, now).online)
      .flatMap((e) =>
        e.plans
          .filter((p) => p.status === 'running')
          .map((p) => ({ companionId: e.companionId, planId: p.planId, entityRef: p.entityRef })),
      )
  }

  /** 优雅停止指定平台包名下全部伴生进程；卸载时传 `remove: true` 一并移除托管条目。 */
  async stopForPackage(packageId: string, options: { remove?: boolean } = {}): Promise<void> {
    const ids = [...this.managed.values()].filter((e) => e.packageId === packageId).map((e) => e.companionId)
    for (const id of ids) {
      await this.stopCompanion(id)
      if (options.remove === true) this.managed.delete(id)
    }
    if (options.remove === true && ids.length > 0 && !this.disposed) this.options.onChanged?.()
  }

  /** 升级/回滚后重发现指定平台包伴生；若此前已启动或伴生在线则优雅重启以加载新版本。 */
  async reloadPackage(packageId: string, isStarted: boolean): Promise<void> {
    if (this.disposed) return
    const entries = [...this.managed.values()].filter((e) => e.packageId === packageId)
    const wasRunning = entries.some((e) => e.processState === 'running' || e.processState === 'starting')
    for (const entry of entries) await this.stopCompanion(entry.companionId)
    this.refreshDiscovered()
    if (!isStarted && !wasRunning) return
    for (const entry of this.managed.values()) {
      if (entry.packageId === packageId && entry.discovered !== undefined) await this.ensureStarted(entry.companionId)
    }
  }

  /** 按已启动的官方包集合同步按需拉起或停止对应伴生进程。 */
  async syncStartedPackages(startedPackageIds: readonly string[]): Promise<void> {
    if (this.disposed) return
    this.refreshDiscovered()
    const startedSet = new Set(startedPackageIds)
    for (const entry of this.managed.values()) {
      if (startedSet.has(entry.packageId) && entry.discovered !== undefined) await this.ensureStarted(entry.companionId)
      else if (!startedSet.has(entry.packageId)) await this.stopCompanion(entry.companionId)
    }
  }

  /** 按需拉起指定伴生进程（幂等）。 */
  async ensureStarted(companionId: string): Promise<void> {
    if (this.disposed) return
    const entry = this.managed.get(companionId)
    if (entry === undefined || entry.discovered === undefined) return
    if (entry.processState === 'running' || entry.processState === 'starting') return

    entry.stopping = false
    entry.processState = 'starting'
    delete entry.lastError
    this.options.onChanged?.()

    const abortStartup = async (issuedClientId?: string, tokenPath?: string): Promise<void> => {
      if (tokenPath !== undefined) await unlink(tokenPath).catch(() => undefined)
      delete entry.tokenFilePath
      delete entry.controlSecret
      delete entry.controlEndpoint
      if (issuedClientId !== undefined) {
        if (entry.clientId === issuedClientId) delete entry.clientId
        await Promise.resolve(this.options.revokePairingToken?.(issuedClientId)).catch(() => undefined)
      }
      entry.processState = 'stopped'
      if (!this.disposed) this.options.onChanged?.()
    }
    try {
      const mcpUrl = this.options.getMcpHttpUrl?.() ?? null
      const registryUrl = this.options.getPackageRegistryUrl?.() ?? null
      await this.revokeClient(entry)
      if (this.disposed || entry.stopping) return await abortStartup()
      const pairing = await this.options.issuePairingToken?.(entry.discovered.manifest)
      if (this.disposed || entry.stopping) return await abortStartup(pairing?.clientId)
      const controlSecret = randomBytes(24).toString('hex')
      const tokenDir = join(this.options.userDataDir, 'runs', 'companions')
      const pluginDataDir = join(this.options.userDataDir, 'plugin-data', entry.packageId)
      await Promise.all([mkdir(tokenDir, { recursive: true }), mkdir(pluginDataDir, { recursive: true })])
      if (this.disposed || entry.stopping) return await abortStartup(pairing?.clientId)
      const tokenFilePath = join(tokenDir, `${entry.companionId}.token`)
      entry.controlSecret = controlSecret
      if (pairing !== null && pairing !== undefined) {
        entry.clientId = pairing.clientId
        entry.tokenFilePath = tokenFilePath
        await writeFile(tokenFilePath, pairing.token, { encoding: 'utf8', mode: 0o600 })
        if (this.disposed || entry.stopping) return await abortStartup(pairing.clientId, tokenFilePath)
      }
      const legacyBindingsJson = this.options.getLegacyBindingsJson?.(entry.packageId) ?? null
      const env = disc.buildCompanionChildEnv(process.env, {
        ELECTRON_RUN_AS_NODE: '1',
        GINKO_COMPANION_ID: entry.companionId,
        GINKO_PACKAGE_ID: entry.packageId,
        GINKO_USER_DATA_DIR: this.options.userDataDir,
        GINKO_PLUGIN_DATA_DIR: pluginDataDir,
        GINKO_COMPANION_CONTROL_SECRET: controlSecret,
        ...(mcpUrl !== null ? { GINKO_MCP_URL: mcpUrl } : {}),
        ...(registryUrl !== null ? { GINKO_PACKAGE_REGISTRY_URL: registryUrl } : {}),
        ...(entry.tokenFilePath !== undefined ? { GINKO_COMPANION_TOKEN_FILE: entry.tokenFilePath } : {}),
        ...(legacyBindingsJson !== null ? { GINKO_LEGACY_BINDINGS_JSON: legacyBindingsJson } : {}),
      })
      const child = this.spawnFn(this.options.nodeExecutable ?? process.execPath, [entry.discovered.entryPath], {
        cwd: entry.discovered.rootDir,
        env,
        stdio: 'ignore',
      })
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
    child: disc.CompanionChildHandle,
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
    const reason = err ?? `退出码 ${String(code ?? signal ?? 'unknown')}`
    entry.lastError = reason
    if (entry.restarts < COMPANION_MAX_RESTARTS) {
      const delay = this.backoffMs[entry.restarts] ?? this.backoffMs[this.backoffMs.length - 1] ?? 9_000
      entry.restarts += 1
      entry.processState = 'starting'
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
    this.options.onWarning?.(`伴生进程 ${entry.companionId} 连续异常重启超限已降级：${reason}`, {
      companionId: entry.companionId,
      packageId: entry.packageId,
      restarts: entry.restarts,
    })
    this.options.onChanged?.()
  }

  private async revokeClient(entry: ManagedCompanion): Promise<void> {
    if (entry.clientId === undefined) return
    const prev = entry.clientId
    delete entry.clientId
    await Promise.resolve(this.options.revokePairingToken?.(prev)).catch(() => undefined)
  }
  /** 停止单个伴生进程、卸载全部动态工具并清理其 `0600` 令牌文件。 */
  async stopCompanion(companionId: string): Promise<void> {
    const entry = this.managed.get(companionId)
    if (entry === undefined) return
    entry.stopping = true
    this.toolRegistrar?.unregisterForCompanion(companionId)
    entry.registeredTools = []
    if (entry.restartTimer !== undefined) {
      clearTimeout(entry.restartTimer)
      delete entry.restartTimer
    }
    if (entry.child !== undefined) {
      try {
        entry.child.kill('SIGTERM')
      } catch {
        /* 已退出 */
      }
      delete entry.child
    }
    if (entry.tokenFilePath !== undefined) {
      await unlink(entry.tokenFilePath).catch(() => undefined)
      delete entry.tokenFilePath
    }
    await this.revokeClient(entry)
    delete entry.controlEndpoint
    delete entry.controlSecret
    entry.restarts = 0
    entry.processState = 'stopped'
    if (!this.disposed) this.options.onChanged?.()
  }

  /** 优雅停机：卸载动态工具、终止全部伴生进程并清理全部 `0600` 令牌文件（零孤儿）。 */
  async dispose(): Promise<void> {
    this.disposed = true
    this.toolRegistrar?.unregisterAll()
    await Promise.all([...this.managed.keys()].map((id) => this.stopCompanion(id)))
  }

  /** 校验伴生上行调用方（`reportState` / `syncBindings`）归属该已托管且运行中的 `companionId` 与 `packageId`。 */
  verifyCompanionCaller(companionId: string, packageId: string, callerClientId: string | undefined): void {
    const existing = this.managed.get(companionId)
    if (existing === undefined) throw new GinkoError('GRANT_DENIED', `未托管的伴生实例：${companionId}`)
    if (existing.packageId !== packageId)
      throw new GinkoError('GRANT_DENIED', `伴生进程 ${companionId} 不属于平台包 ${packageId}`)
    if (existing.stopping || existing.processState === 'stopped')
      throw new GinkoError('GRANT_DENIED', `伴生进程 ${companionId} 已停止，禁止上行上报`)
    if (existing.clientId !== undefined) {
      if (callerClientId !== existing.clientId)
        throw new GinkoError('GRANT_DENIED', `伴生调用 clientId 与已托管实例不匹配：${companionId}`)
    } else if (callerClientId !== undefined) {
      throw new GinkoError('GRANT_DENIED', `伴生实例 ${companionId} 未绑定客户端凭据，拒绝上行上报`)
    }
  }

  /** 处理伴生进程上行的 `rpa_companion_reportState` 投影、实体绑定与动态工具注册上报。 */
  reportState(callerClientId: string | undefined, report: CompanionStateReport): { ok: true; receivedAt: number } {
    if (report.controlEndpoint !== undefined && report.controlEndpoint.trim() !== '') {
      disc.assertLoopbackControlEndpoint(report.controlEndpoint)
    }
    this.verifyCompanionCaller(report.companionId, report.packageId, callerClientId)
    const receivedAt = this.nowFn()
    const target = this.managed.get(report.companionId)!
    target.version = report.version
    target.heartbeatAt = receivedAt
    if (report.controlEndpoint !== undefined) target.controlEndpoint = report.controlEndpoint
    target.plans = disc.normalizeCompanionPlans(report.plans)
    if (target.processState === 'starting') target.processState = 'running'
    target.restarts = 0
    if (Array.isArray(report.entityBindings))
      this.options.onEntityBindingsReport?.(target.packageId, report.entityBindings)
    if (Array.isArray(report.tools) && this.toolRegistrar !== undefined) {
      target.registeredTools = this.toolRegistrar.reconcile(target.companionId, target.packageId, report.tools)
    }
    this.options.onChanged?.()
    return { ok: true, receivedAt }
  }

  /** 转发 `human-only` 控制动作至本机伴生回环控制口。 */
  async sendControl(request: CompanionControlRequest): Promise<CompanionControlResult> {
    const entry = this.managed.get(request.companionId)
    if (entry === undefined) throw new GinkoError('NOT_FOUND', `未找到伴生采集器：${request.companionId}`)
    if (!entry.controlEndpoint)
      throw new GinkoError('STAGE_UNAVAILABLE', `伴生采集器 ${request.companionId} 尚未上报回环控制地址（可能离线）`)
    return disc.postCompanionControl(this.fetchFn, entry.controlEndpoint, entry.controlSecret, request)
  }
  /** 返回当前托管伴生实例的 `clientId` 与 `packageId`（供控制桥授予最小采集 Grant）。 */
  getManagedIdentity(companionId: string): { readonly clientId?: string; readonly packageId: string } | undefined {
    const e = this.managed.get(companionId)
    return e === undefined ? undefined : { ...(e.clientId ? { clientId: e.clientId } : {}), packageId: e.packageId }
  }
  /** 生成只读运行态与计划卡投影（绝不暴露 `controlSecret` 或 `tokenFilePath`）。 */
  snapshot(companionIdFilter?: string): CompanionRuntimeState[] {
    const now = this.nowFn()
    return [...this.managed.values()]
      .filter((e) => companionIdFilter === undefined || e.companionId === companionIdFilter)
      .map((e) => disc.toCompanionRuntimeState(e, now))
  }
}
