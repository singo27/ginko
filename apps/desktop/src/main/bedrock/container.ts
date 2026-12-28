/**
 * 强类型宿主服务容器与 `DisposableStack` 生命周期运行时（替代自托管 `@ginko/cordis`）。
 *
 * 职责边界：
 * - 零 Proxy 反射魔法、零 Symbol 追踪、零外部依赖；
 * - 显式强类型服务表（`HostServices`）与事件表（`HostEvents`）；
 * - LIFO 逆序异步/同步 `effect` 回收与显式作用域隔离（`HostScope` / `Fiber`）；
 * - 内置 `ginko:*` 事件监听者异常隔离（无需猴补丁）。
 */
import type { HostEvents, HostServices } from './types'

export enum FiberState {
  PENDING = 0,
  LOADING = 1,
  ACTIVE = 2,
  DISPOSED = 3,
  FAILED = 4,
}

export type ServiceName = keyof HostServices
export type Disposer = () => void | Promise<void>
export type EffectCallback = () => void | Disposer | Promise<void | Disposer>

export type PluginObject<TConfig = unknown> = {
  name?: string
  inject?: readonly ServiceName[]
  provide?: readonly ServiceName[]
  apply(ctx: HostContainer, config?: TConfig): void | Promise<void>
}

export type PluginFunction<TConfig = unknown> = (ctx: HostContainer, config?: TConfig) => void | Promise<void>
export type Plugin<TConfig = unknown> = PluginObject<TConfig> | PluginFunction<TConfig>

let nextScopeUid = 1

type EventListenerEntry = {
  // oxlint-disable-next-line typescript/no-explicit-any
  fn: (...args: any[]) => unknown
  once: boolean
}

type LogExporter = {
  export(message: { type: string; name: string; args: unknown[] }): void
}

type RootState = {
  services: Map<string, unknown>
  serviceVersions: Map<string, number>
  scopedBinders: Map<string, (scopeCtx: HostContainer) => unknown>
  scopedCaches: WeakMap<HostContainer, Map<string, { version: number; value: unknown }>>
  listeners: Map<string, Set<EventListenerEntry>>
  serviceWatchers: Set<() => void>
  eventErrorHandler: ((event: string, error: unknown) => void) | null
  logExporters: Set<LogExporter>
}

function invokeDisposerSafe(fn: Disposer): Promise<void> | void {
  try {
    return fn()
  } catch {
    return undefined
  }
}

/** 作用域生命周期节点（兼容原 `Fiber` 语义：支持 `uid`、`await()` 与 LIFO 逆序 `dispose()`）。 */
export class HostScope {
  uid: number | null = nextScopeUid++
  state: FiberState
  readonly name: string
  readonly parent: HostScope | null
  readonly ctx: HostContainer
  readonly children = new Set<HostScope>()
  readonly localOverrides: Map<string, unknown> | null
  inertia: Promise<void> | undefined
  private readonly disposers: Array<{ token: symbol; fn: Disposer }> = []
  private hasFailed = false
  private failure: unknown
  private pendingWatcher: (() => void) | null = null
  private cleanupPromise: Promise<void> | null = null
  private disposePromise: Promise<void> | null = null

  constructor(
    root: RootState,
    name: string,
    parent: HostScope | null,
    initialState: FiberState,
    localOverrides: Map<string, unknown> | null = null,
  ) {
    this.name = name
    this.parent = parent
    this.state = initialState
    this.localOverrides = localOverrides
    this.ctx = new HostContainer(root, this)
    if (parent !== null) parent.children.add(this)
  }

  private isInactive(): boolean {
    return this.state === FiberState.DISPOSED || this.state === FiberState.FAILED
  }

  setPendingWatcher(unwatch: (() => void) | null): void {
    this.pendingWatcher?.()
    this.pendingWatcher = unwatch
  }

  addDisposer(fn: Disposer): () => void {
    if (this.isInactive()) {
      awaitableIgnore(invokeDisposerSafe(fn))
      return () => undefined
    }
    const token = Symbol('disposer')
    this.disposers.push({ token, fn })
    let removed = false
    return () => {
      if (removed) return
      removed = true
      const idx = this.disposers.findIndex((item) => item.token === token)
      if (idx >= 0) this.disposers.splice(idx, 1)
      awaitableIgnore(invokeDisposerSafe(fn))
    }
  }

  /** 注册同步或异步 effect；scope 回收或失败时按 LIFO 逆序执行返回的清理函数。 */
  effect(callback: () => void | Disposer): () => void
  effect(callback: () => Promise<void | Disposer>): Promise<() => void>
  effect(callback: EffectCallback): (() => void) | Promise<() => void>
  effect(callback: EffectCallback): (() => void) | Promise<() => void> {
    if (this.isInactive()) return () => undefined
    const result = callback()
    if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(result).then((cleanup) => {
        if (typeof cleanup !== 'function') return () => undefined
        if (this.isInactive()) {
          awaitableIgnore(invokeDisposerSafe(cleanup))
          return () => undefined
        }
        return this.addDisposer(cleanup)
      })
    }
    if (typeof result === 'function') return this.addDisposer(result)
    return () => undefined
  }

  fail(error: unknown): Promise<void> {
    if (this.state === FiberState.DISPOSED) {
      return this.ensureLocalCleanup()
    }
    this.hasFailed = true
    this.failure = error
    this.state = FiberState.FAILED
    this.pendingWatcher?.()
    this.pendingWatcher = null
    const cleanup = this.ensureLocalCleanup()
    const tracked = cleanup.finally(() => {
      if (this.inertia === tracked) this.inertia = undefined
    })
    this.inertia = tracked
    return tracked
  }

  markActive(): void {
    if (this.state === FiberState.DISPOSED || this.state === FiberState.FAILED) return
    this.state = FiberState.ACTIVE
    this.inertia = undefined
  }

  async await(): Promise<void> {
    if (this.inertia !== undefined) {
      await this.inertia
    }
    if (this.hasFailed) throw this.failure
  }

  dispose(): Promise<void> {
    if (this.disposePromise !== null) return this.disposePromise
    this.uid = null
    this.state = FiberState.DISPOSED
    this.inertia = undefined
    this.pendingWatcher?.()
    this.pendingWatcher = null
    if (this.parent !== null) this.parent.children.delete(this)
    this.disposePromise = this.ensureLocalCleanup()
    return this.disposePromise
  }

  private ensureLocalCleanup(): Promise<void> {
    if (this.cleanupPromise === null) {
      this.cleanupPromise = this.runLocalCleanup()
    }
    return this.cleanupPromise
  }

  private async runLocalCleanup(): Promise<void> {
    const childList = [...this.children].reverse()
    this.children.clear()
    for (const child of childList) {
      await child.dispose().catch(() => undefined)
    }
    while (this.disposers.length > 0) {
      const entry = this.disposers.pop()
      if (entry === undefined) break
      try {
        await entry.fn()
      } catch {
        // 清理错误绝不中断其余 LIFO 资源回收
      }
    }
  }
}

function awaitableIgnore(value: Promise<void> | void): void {
  if (value !== undefined) void value.catch(() => undefined)
}

export type Fiber = HostScope

export class HostContainer {
  private readonly _root: RootState
  private readonly _scope: HostScope

  constructor(root?: RootState, scope?: HostScope) {
    if (root !== undefined && scope !== undefined) {
      this._root = root
      this._scope = scope
      return
    }
    const sharedRoot: RootState = {
      services: new Map(),
      serviceVersions: new Map(),
      scopedBinders: new Map(),
      scopedCaches: new WeakMap(),
      listeners: new Map(),
      serviceWatchers: new Set(),
      eventErrorHandler: null,
      logExporters: new Set(),
    }
    this._root = sharedRoot
    this._scope = new HostScope(sharedRoot, 'root', null, FiberState.ACTIVE)
    // root scope 的 ctx 指向当前实例
    ;(this._scope as unknown as { ctx: HostContainer }).ctx = this
  }

  get fiber(): HostScope {
    return this._scope
  }

  get root(): HostContainer {
    return this._scope.parent === null ? this : findRootScope(this._scope).ctx
  }

  setEventErrorHandler(handler: (event: string, error: unknown) => void): void {
    this._root.eventErrorHandler = handler
  }

  readonly logger = {
    exporter: (exp: LogExporter): (() => void) => {
      this._root.logExporters.add(exp)
      return this._scope.addDisposer(() => {
        this._root.logExporters.delete(exp)
      })
    },
    info: (...args: unknown[]): void => this.emitLog('info', args),
    warn: (...args: unknown[]): void => this.emitLog('warn', args),
    error: (...args: unknown[]): void => this.emitLog('error', args),
  }

  private emitLog(type: string, args: unknown[]): void {
    for (const exp of this._root.logExporters) {
      try {
        exp.export({ type, name: this._scope.name, args })
      } catch {
        // 忽略日志导出器自身异常
      }
    }
  }

  // ── 服务注入与读取 ────────────────────────────────────────────────────────

  private bumpServiceVersion(name: string): number {
    const next = (this._root.serviceVersions.get(name) ?? 0) + 1
    this._root.serviceVersions.set(name, next)
    return next
  }

  private lookupLocalOverride(name: string): { found: true; value: unknown } | { found: false } {
    let cursor: HostScope | null = this._scope
    while (cursor !== null) {
      if (cursor.localOverrides !== null && cursor.localOverrides.has(name)) {
        return { found: true, value: cursor.localOverrides.get(name) }
      }
      cursor = cursor.parent
    }
    return { found: false }
  }

  private hasService(name: string): boolean {
    if (this.lookupLocalOverride(name).found) return true
    return this._root.services.has(name)
  }

  provide<K extends ServiceName>(name: K, value: HostServices[K]): () => void {
    this._root.services.set(name, value)
    this._root.scopedBinders.delete(name)
    this.bumpServiceVersion(name)
    this.notifyServiceWatchers()
    return this._scope.addDisposer(() => {
      if (this._root.services.get(name) === value) {
        this._root.services.delete(name)
        this.bumpServiceVersion(name)
        this.notifyServiceWatchers()
      }
    })
  }

  provideScoped<K extends ServiceName>(
    name: K,
    instance: HostServices[K],
    bindToScope: (scopeCtx: HostContainer) => HostServices[K],
  ): () => void {
    this._root.services.set(name, instance)
    this._root.scopedBinders.set(name, bindToScope as (scopeCtx: HostContainer) => unknown)
    this.bumpServiceVersion(name)
    this.notifyServiceWatchers()
    return this._scope.addDisposer(() => {
      if (this._root.services.get(name) === instance) {
        this._root.services.delete(name)
        this._root.scopedBinders.delete(name)
        this.bumpServiceVersion(name)
        this.notifyServiceWatchers()
      }
    })
  }

  get<K extends ServiceName>(name: K): HostServices[K] | undefined {
    const local = this.lookupLocalOverride(name)
    if (local.found) return local.value as HostServices[K]
    const raw = this._root.services.get(name)
    if (raw === undefined) return undefined
    const binder = this._root.scopedBinders.get(name)
    if (binder === undefined) return raw as HostServices[K]
    const version = this._root.serviceVersions.get(name) ?? 0
    let cache = this._root.scopedCaches.get(this)
    if (cache === undefined) {
      cache = new Map()
      this._root.scopedCaches.set(this, cache)
    }
    const cached = cache.get(name)
    if (cached !== undefined && cached.version === version) {
      return cached.value as HostServices[K]
    }
    const bound = binder(this)
    cache.set(name, { version, value: bound })
    return bound as HostServices[K]
  }

  /** 派生带局部服务覆写的子容器（严格隔离在子作用域链内，不污染根服务表）。 */
  extend(overrides?: Partial<HostServices>): HostContainer {
    const localMap = new Map<string, unknown>()
    if (overrides !== undefined) {
      for (const [key, value] of Object.entries(overrides)) {
        if (value !== undefined) {
          localMap.set(key, value)
        }
      }
    }
    const childScope = new HostScope(
      this._root,
      `${this._scope.name}:extend`,
      this._scope,
      FiberState.ACTIVE,
      localMap.size > 0 ? localMap : null,
    )
    return childScope.ctx
  }

  get core(): HostServices['core'] {
    return this.get('core') as HostServices['core']
  }
  set core(value: HostServices['core']) {
    this.provide('core', value)
  }
  get capabilities(): HostServices['capabilities'] {
    return this.get('capabilities') as HostServices['capabilities']
  }
  set capabilities(value: HostServices['capabilities']) {
    this.provide('capabilities', value)
  }
  get shellUi(): HostServices['shellUi'] {
    return this.get('shellUi') as HostServices['shellUi']
  }
  set shellUi(value: HostServices['shellUi']) {
    this.provide('shellUi', value)
  }
  get entityResolvers(): HostServices['entityResolvers'] {
    return this.get('entityResolvers') as HostServices['entityResolvers']
  }
  set entityResolvers(value: HostServices['entityResolvers']) {
    this.provide('entityResolvers', value)
  }
  get proxyResolver(): HostServices['proxyResolver'] {
    return this.get('proxyResolver') as HostServices['proxyResolver']
  }
  set proxyResolver(value: HostServices['proxyResolver']) {
    this.provide('proxyResolver', value)
  }
  get permissionBroker(): HostServices['permissionBroker'] {
    return this.get('permissionBroker') as HostServices['permissionBroker']
  }
  set permissionBroker(value: HostServices['permissionBroker']) {
    this.provide('permissionBroker', value)
  }
  get downloadBroker(): HostServices['downloadBroker'] {
    return this.get('downloadBroker') as HostServices['downloadBroker']
  }
  set downloadBroker(value: HostServices['downloadBroker']) {
    this.provide('downloadBroker', value)
  }
  get writeGateSource(): HostServices['writeGateSource'] {
    return this.get('writeGateSource') as HostServices['writeGateSource']
  }
  set writeGateSource(value: HostServices['writeGateSource']) {
    this.provide('writeGateSource', value)
  }
  get projection(): HostServices['projection'] {
    return this.get('projection') as HostServices['projection']
  }
  set projection(value: HostServices['projection']) {
    this.provide('projection', value)
  }
  get sessionHost(): HostServices['sessionHost'] {
    return this.get('sessionHost') as HostServices['sessionHost']
  }
  set sessionHost(value: HostServices['sessionHost']) {
    this.provide('sessionHost', value)
  }
  get windowManager(): HostServices['windowManager'] {
    return this.get('windowManager') as HostServices['windowManager']
  }
  set windowManager(value: HostServices['windowManager']) {
    this.provide('windowManager', value)
  }
  get startPage(): HostServices['startPage'] {
    return this.get('startPage')
  }
  set startPage(value: HostServices['startPage']) {
    this.provide('startPage', value)
  }
  get mcpServer(): HostServices['mcpServer'] {
    return this.get('mcpServer')
  }
  set mcpServer(value: HostServices['mcpServer']) {
    this.provide('mcpServer', value)
  }
  get testHarness(): HostServices['testHarness'] {
    return this.get('testHarness')
  }
  set testHarness(value: HostServices['testHarness']) {
    this.provide('testHarness', value)
  }

  // ── 作用域副作用与插件挂载 ────────────────────────────────────────────────

  effect(callback: () => void | Disposer, _label?: string): () => void
  effect(callback: () => Promise<void | Disposer>, _label?: string): Promise<() => void>
  effect(callback: EffectCallback, _label?: string): (() => void) | Promise<() => void>
  effect(callback: EffectCallback, _label?: string): (() => void) | Promise<() => void> {
    return this._scope.effect(callback)
  }

  plugin<TConfig = unknown>(plugin: Plugin<TConfig>, config?: TConfig): HostScope {
    const isFn = typeof plugin === 'function'
    const name = isFn ? plugin.name || 'anonymous' : (plugin.name ?? 'anonymous')
    const inject = isFn ? [] : (plugin.inject ?? [])
    const apply = isFn ? plugin : plugin.apply

    const scope = new HostScope(this._root, name, this._scope, FiberState.PENDING)
    if (this._scope.state === FiberState.DISPOSED) {
      void scope.dispose()
      return scope
    }

    const startIfReady = (): boolean => {
      if (scope.state !== FiberState.PENDING) return false
      for (const dep of inject) {
        if (!this.hasService(dep)) return false
      }
      scope.setPendingWatcher(null)
      scope.state = FiberState.LOADING
      try {
        const result = apply(scope.ctx, config)
        if (
          result !== null &&
          typeof result === 'object' &&
          typeof (result as PromiseLike<unknown>).then === 'function'
        ) {
          const p = Promise.resolve(result).then(
            () => {
              scope.markActive()
            },
            async (error) => {
              await scope.fail(error)
            },
          )
          scope.inertia = p
        } else {
          scope.markActive()
        }
      } catch (error) {
        void scope.fail(error)
      }
      return true
    }

    if (!startIfReady()) {
      const watcher = () => {
        startIfReady()
      }
      this._root.serviceWatchers.add(watcher)
      scope.setPendingWatcher(() => {
        this._root.serviceWatchers.delete(watcher)
      })
    }

    return scope
  }

  dispose(): Promise<void> {
    return this._scope.dispose()
  }

  // ── 类型化事件总线（内置 ginko:* 监听异常隔离）────────────────────────────

  on<K extends keyof HostEvents>(name: K, listener: HostEvents[K]): () => void {
    return this.addEventListener(String(name), listener, false)
  }

  once<K extends keyof HostEvents>(name: K, listener: HostEvents[K]): () => void {
    return this.addEventListener(String(name), listener, true)
  }

  emit<K extends keyof HostEvents>(name: K, ...args: Parameters<HostEvents[K]>): void {
    const key = String(name)
    const bucket = this._root.listeners.get(key)
    if (bucket === undefined || bucket.size === 0) return
    const isolate = key.startsWith('ginko:')
    for (const entry of [...bucket]) {
      if (entry.once) bucket.delete(entry)
      try {
        const out = entry.fn(...args)
        if (
          isolate &&
          out !== null &&
          typeof out === 'object' &&
          typeof (out as PromiseLike<unknown>).then === 'function'
        ) {
          void Promise.resolve(out).catch((error) => this._root.eventErrorHandler?.(key, error))
        }
      } catch (error) {
        if (isolate) this._root.eventErrorHandler?.(key, error)
        else throw error
      }
    }
  }

  async serial<K extends keyof HostEvents>(name: K, ...args: Parameters<HostEvents[K]>): Promise<void> {
    const key = String(name)
    const bucket = this._root.listeners.get(key)
    if (bucket === undefined || bucket.size === 0) return
    const isolate = key.startsWith('ginko:')
    for (const entry of [...bucket]) {
      if (entry.once) bucket.delete(entry)
      try {
        await entry.fn(...args)
      } catch (error) {
        if (isolate) this._root.eventErrorHandler?.(key, error)
        else throw error
      }
    }
  }

  private addEventListener(name: string, fn: (...args: never[]) => unknown, once: boolean): () => void {
    let bucket = this._root.listeners.get(name)
    if (bucket === undefined) {
      bucket = new Set()
      this._root.listeners.set(name, bucket)
    }
    const entry: EventListenerEntry = { fn: fn as EventListenerEntry['fn'], once }
    bucket.add(entry)
    return this._scope.addDisposer(() => {
      bucket?.delete(entry)
      if (bucket?.size === 0) this._root.listeners.delete(name)
    })
  }

  private notifyServiceWatchers(): void {
    for (const watcher of [...this._root.serviceWatchers]) watcher()
  }
}

function findRootScope(scope: HostScope): HostScope {
  let current = scope
  while (current.parent !== null) current = current.parent
  return current
}

/** 过渡别名，语义等同 `HostContainer`。 */
export { HostContainer as Context }
