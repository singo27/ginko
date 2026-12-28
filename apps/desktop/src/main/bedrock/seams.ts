/**
 * 六大宿主 Seam：可逆注册、缺省 fail-closed，经 Cordis `Service` 绑定到调用方 fiber。
 *
 * `Service` 的 `symbols.tracker`（`property: 'ctx'`）让 `this.ctx` 在方法调用时
 * 指向 **use-site**（调用方插件 Context），因此 `this.ctx.effect(...)` 会登记到
 * 调用方 fiber，插件 `dispose()` 时自动解绑。
 */
import { Service } from '@ginko/cordis'
import type { Context } from '@ginko/cordis'
import { GinkoError, type Session } from '@ginko/browser-core'
import type { CommandName } from '@ginko/desktop-contracts'
import type {
  CapabilityBindOptions,
  CapabilityDefinition,
  CapabilityHandler,
  CapabilityRegistry,
  GateRequestDetails,
  WriteGateRule,
} from '@ginko/control-plane'
import type {
  BookmarkLookup,
  CapabilitiesFacet,
  DownloadBrokerHandler,
  DownloadBrokerService,
  EffectiveProxy,
  EntityLookup,
  EntityResolverFn,
  EntityResolverRegistry,
  PermissionBrokerProvider,
  PermissionBrokerService,
  PermissionCheckArgs,
  PermissionRequestArgs,
  ProxyResolverProvider,
  ProxyResolverService,
  WriteGateCardResolver,
  WriteGateSourceService,
} from './types'

function defaultProxy(session: Session): EffectiveProxy {
  const { proxy } = session
  if (proxy.mode === 'system') return { config: { mode: 'system' }, source: 'system' }
  if (proxy.mode === 'direct' || proxy.mode === 'fixed_servers') {
    return { config: proxy, source: 'session' }
  }
  // inherit / profile：缺省不解，也不改成 direct；required 插件会替换本函数。
  throw new GinkoError('STAGE_UNAVAILABLE', `缺省代理解析不支持 ${proxy.mode}，需 proxy-pool 插件`)
}

/** 包装 `CapabilityRegistry.bind` / `register`，卸载随调用方 fiber 回滚。 */
export class CapabilitiesFacetService extends Service implements CapabilitiesFacet {
  constructor(
    ctx: Context,
    private readonly registry: CapabilityRegistry,
  ) {
    super(ctx, 'capabilities')
  }

  bind<C extends CommandName>(id: C, handler: CapabilityHandler<C>, options?: CapabilityBindOptions): () => void {
    return this.ctx.effect(() => this.registry.bind(id, handler, options ?? {}), `ctx.capabilities.bind(${id})`)
  }

  register<C extends string = string>(definition: CapabilityDefinition<C>): () => void {
    return this.ctx.effect(() => this.registry.register(definition), `ctx.capabilities.register(${definition.id})`)
  }
}

/** 有序可逆提供者栈：支持任意乱序 dispose，绝不泄漏已卸载监听或复活已卸载提供者（BR-SH6）。 */
class ProviderStack<T> {
  private readonly entries: Array<{ token: symbol; value: T }> = []

  get current(): T | null {
    const top = this.entries[this.entries.length - 1]
    return top === undefined ? null : top.value
  }

  push(value: T): () => boolean {
    const token = Symbol('seam-provider')
    this.entries.push({ token, value })
    let removed = false
    return () => {
      if (removed) return false
      removed = true
      const index = this.entries.findIndex((entry) => entry.token === token)
      if (index < 0) return false
      const wasTop = index === this.entries.length - 1
      this.entries.splice(index, 1)
      return wasTop
    }
  }
}

/** 外围实体归属反查：未挂载时 lookup 返回 `null`（ControlGate 统一 NOT_FOUND）。 */
export class EntityResolverRegistryService extends Service implements EntityResolverRegistry {
  private readonly bookmarkStack = new ProviderStack<(id: string) => BookmarkLookup | EntityLookup | null>()
  private readonly downloadStack = new ProviderStack<EntityResolverFn>()
  private readonly dataStack = new ProviderStack<EntityResolverFn>()

  constructor(ctx: Context) {
    super(ctx, 'entityResolvers')
  }

  useBookmarkResolver(fn: (id: string) => BookmarkLookup | EntityLookup | null): () => void {
    return this.ctx.effect(() => {
      const remove = this.bookmarkStack.push(fn)
      return () => {
        remove()
      }
    }, 'ctx.entityResolvers.useBookmarkResolver')
  }

  useDownloadResolver(fn: EntityResolverFn): () => void {
    return this.ctx.effect(() => {
      const remove = this.downloadStack.push(fn)
      return () => {
        remove()
      }
    }, 'ctx.entityResolvers.useDownloadResolver')
  }

  useDataEntityResolver(fn: EntityResolverFn): () => void {
    return this.ctx.effect(() => {
      const remove = this.dataStack.push(fn)
      return () => {
        remove()
      }
    }, 'ctx.entityResolvers.useDataEntityResolver')
  }

  lookupBookmark(id: string): BookmarkLookup | EntityLookup | null {
    return this.bookmarkStack.current?.(id) ?? null
  }

  lookupDownload(id: string): EntityLookup | null {
    return this.downloadStack.current?.(id) ?? null
  }

  lookupEntity(entityRef: string): EntityLookup | null {
    return this.dataStack.current?.(entityRef) ?? null
  }
}

/** 网络代理 Seam：底座缺省直通会话配置；`useProvider` 替换并触发全量 `onDidChange`。 */
export class ProxyResolverServiceImpl extends Service implements ProxyResolverService {
  private readonly providerStack = new ProviderStack<ProxyResolverProvider>()
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'proxyResolver')
  }

  resolve(session: Session): EffectiveProxy {
    return this.providerStack.current?.resolve(session) ?? defaultProxy(session)
  }

  useProvider(provider: ProxyResolverProvider): () => void {
    return this.ctx.effect(() => {
      const remove = this.providerStack.push(provider)
      const disposeChange =
        provider.onDidChange?.(() => {
          if (this.providerStack.current === provider) this.emitChange()
        }) ?? null
      this.emitChange()
      return () => {
        disposeChange?.()
        const wasTop = remove()
        if (wasTop) this.emitChange()
      }
    }, 'ctx.proxyResolver.useProvider')
  }

  onDidChange(listener: () => void): () => void {
    return this.ctx.effect(() => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    }, 'ctx.proxyResolver.onDidChange')
  }

  private emitChange(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

/** 设备权限 Seam：缺省同步 / 异步全拒（fail-closed）。 */
export class PermissionBrokerServiceImpl extends Service implements PermissionBrokerService {
  private readonly providerStack = new ProviderStack<PermissionBrokerProvider>()

  constructor(ctx: Context) {
    super(ctx, 'permissionBroker')
  }

  check(args: PermissionCheckArgs): boolean {
    return this.providerStack.current?.check(args) ?? false
  }

  request(args: PermissionRequestArgs): Promise<boolean> {
    return this.providerStack.current?.request(args) ?? Promise.resolve(false)
  }

  useProvider(provider: PermissionBrokerProvider): () => void {
    return this.ctx.effect(() => {
      const remove = this.providerStack.push(provider)
      return () => {
        remove()
      }
    }, 'ctx.permissionBroker.useProvider')
  }
}

type CancelableDownload = { cancel(): void }

/** 分区下载 Seam：无 Provider 时同步 `item.cancel()`；Bedrock 单一入口分发。 */
export class DownloadBrokerServiceImpl extends Service implements DownloadBrokerService {
  private readonly handlerStack = new ProviderStack<DownloadBrokerHandler>()

  constructor(ctx: Context) {
    super(ctx, 'downloadBroker')
  }

  useProvider(handler: DownloadBrokerHandler): () => void {
    return this.ctx.effect(() => {
      const remove = this.handlerStack.push(handler)
      return () => {
        remove()
      }
    }, 'ctx.downloadBroker.useProvider')
  }

  dispatchWillDownload(sessionId: string, item: CancelableDownload): void {
    const current = this.handlerStack.current
    if (current === null) {
      item.cancel()
      return
    }
    current(sessionId, item as Parameters<DownloadBrokerHandler>[1])
  }
}

/** 写端点规则聚合 + 确认卡核销；无 resolver / 无规则时 `handleGatedRequest` 放行。 */
export class WriteGateSourceServiceImpl extends Service implements WriteGateSourceService {
  private readonly ruleSets: WriteGateRule[][] = []
  private readonly resolverStack = new ProviderStack<WriteGateCardResolver>()

  constructor(ctx: Context) {
    super(ctx, 'writeGateSource')
  }

  addRules(rules: readonly WriteGateRule[]): () => void {
    const snapshot = [...rules]
    return this.ctx.effect(() => {
      this.ruleSets.push(snapshot)
      return () => {
        const index = this.ruleSets.indexOf(snapshot)
        if (index >= 0) this.ruleSets.splice(index, 1)
      }
    }, 'ctx.writeGateSource.addRules')
  }

  getRules(): readonly WriteGateRule[] {
    return this.ruleSets.flat()
  }

  useCardResolver(resolver: WriteGateCardResolver): () => void {
    return this.ctx.effect(() => {
      const remove = this.resolverStack.push(resolver)
      return () => {
        remove()
      }
    }, 'ctx.writeGateSource.useCardResolver')
  }

  hasPendingCard(confirmationId: string): boolean {
    return this.resolverStack.current?.hasPending(confirmationId) ?? false
  }

  approveCard(confirmationId: string): boolean {
    return this.resolverStack.current?.approve(confirmationId) ?? false
  }

  denyCard(confirmationId: string): void {
    this.resolverStack.current?.deny(confirmationId)
  }

  sweepCards(): void {
    this.resolverStack.current?.sweep()
  }

  supersedeForTab(tabId: string): void {
    this.resolverStack.current?.supersedeForTab(tabId)
  }

  handleGatedRequest(tabId: string, details: GateRequestDetails): Promise<'continue' | 'hold'> {
    const current = this.resolverStack.current
    if (current === null || this.getRules().length === 0) return Promise.resolve('continue')
    return current.handleGatedRequest(tabId, details)
  }
}

export function installSeams(ctx: Context, registry: CapabilityRegistry): void {
  new CapabilitiesFacetService(ctx, registry)
  new EntityResolverRegistryService(ctx)
  new ProxyResolverServiceImpl(ctx)
  new PermissionBrokerServiceImpl(ctx)
  new DownloadBrokerServiceImpl(ctx)
  new WriteGateSourceServiceImpl(ctx)
}
