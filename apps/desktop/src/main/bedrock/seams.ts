/**
 * 六大宿主 Seam：可逆注册、缺省 fail-closed，经 `HostContainer.provideScoped` 自动绑定到调用方作用域。
 */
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
import type { HostContainer } from './container'
import { ShellUiRouterService } from './shell-ipc'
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
  ResolvedProxyCredential,
  WriteGateCardResolver,
  WriteGateSourceService,
} from './types'

function defaultProxy(session: Session): EffectiveProxy {
  const { proxy } = session
  if (proxy.mode === 'system') return { config: { mode: 'system' }, source: 'system' }
  if (proxy.mode === 'direct' || proxy.mode === 'fixed_servers') {
    return { config: proxy, source: 'session' }
  }
  throw new GinkoError('STAGE_UNAVAILABLE', `缺省代理解析不支持 ${proxy.mode}，需 proxy-pool 插件`)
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

export class CapabilitiesFacetService implements CapabilitiesFacet {
  constructor(
    private readonly rootCtx: HostContainer,
    private readonly registry: CapabilityRegistry,
  ) {}

  bindFor(scopeCtx: HostContainer): CapabilitiesFacet {
    return {
      bind: <C extends CommandName>(id: C, handler: CapabilityHandler<C>, options?: CapabilityBindOptions) =>
        scopeCtx.effect(() => this.registry.bind(id, handler, options ?? {}), `ctx.capabilities.bind(${id})`),
      register: <C extends string = string>(definition: CapabilityDefinition<C>) =>
        scopeCtx.effect(() => this.registry.register(definition), `ctx.capabilities.register(${definition.id})`),
    }
  }

  bind<C extends CommandName>(id: C, handler: CapabilityHandler<C>, options?: CapabilityBindOptions): () => void {
    return this.bindFor(this.rootCtx).bind(id, handler, options)
  }

  register<C extends string = string>(definition: CapabilityDefinition<C>): () => void {
    return this.bindFor(this.rootCtx).register(definition)
  }
}

export class EntityResolverRegistryService implements EntityResolverRegistry {
  private readonly bookmarkStack = new ProviderStack<(id: string) => BookmarkLookup | EntityLookup | null>()
  private readonly downloadStack = new ProviderStack<EntityResolverFn>()
  private readonly dataStack = new ProviderStack<EntityResolverFn>()

  constructor(private readonly rootCtx: HostContainer) {}

  bindFor(scopeCtx: HostContainer): EntityResolverRegistry {
    return {
      useBookmarkResolver: (fn) =>
        scopeCtx.effect(() => {
          const remove = this.bookmarkStack.push(fn)
          return () => {
            remove()
          }
        }, 'ctx.entityResolvers.useBookmarkResolver'),
      useDownloadResolver: (fn) =>
        scopeCtx.effect(() => {
          const remove = this.downloadStack.push(fn)
          return () => {
            remove()
          }
        }, 'ctx.entityResolvers.useDownloadResolver'),
      useDataEntityResolver: (fn) =>
        scopeCtx.effect(() => {
          const remove = this.dataStack.push(fn)
          return () => {
            remove()
          }
        }, 'ctx.entityResolvers.useDataEntityResolver'),
      lookupBookmark: (id) => this.lookupBookmark(id),
      lookupDownload: (id) => this.lookupDownload(id),
      lookupEntity: (entityRef) => this.lookupEntity(entityRef),
    }
  }

  useBookmarkResolver(fn: (id: string) => BookmarkLookup | EntityLookup | null): () => void {
    return this.bindFor(this.rootCtx).useBookmarkResolver(fn)
  }
  useDownloadResolver(fn: EntityResolverFn): () => void {
    return this.bindFor(this.rootCtx).useDownloadResolver(fn)
  }
  useDataEntityResolver(fn: EntityResolverFn): () => void {
    return this.bindFor(this.rootCtx).useDataEntityResolver(fn)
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

export class ProxyResolverServiceImpl implements ProxyResolverService {
  private readonly providerStack = new ProviderStack<ProxyResolverProvider>()
  private readonly listeners = new Set<() => void>()

  constructor(private readonly rootCtx: HostContainer) {}

  bindFor(scopeCtx: HostContainer): ProxyResolverService {
    return {
      resolve: (session) => this.resolve(session),
      lookupProxyCredential: (session, host, port) => this.lookupProxyCredential(session, host, port),
      useProvider: (provider) =>
        scopeCtx.effect(() => {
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
        }, 'ctx.proxyResolver.useProvider'),
      onDidChange: (listener) =>
        scopeCtx.effect(() => {
          this.listeners.add(listener)
          return () => {
            this.listeners.delete(listener)
          }
        }, 'ctx.proxyResolver.onDidChange'),
    }
  }

  resolve(session: Session): EffectiveProxy {
    return this.providerStack.current?.resolve(session) ?? defaultProxy(session)
  }
  lookupProxyCredential(session: Session, host: string, port: number): ResolvedProxyCredential | null {
    return this.providerStack.current?.lookupProxyCredential?.(session, host, port) ?? null
  }
  useProvider(provider: ProxyResolverProvider): () => void {
    return this.bindFor(this.rootCtx).useProvider(provider)
  }
  onDidChange(listener: () => void): () => void {
    return this.bindFor(this.rootCtx).onDidChange(listener)
  }
  private emitChange(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

export class PermissionBrokerServiceImpl implements PermissionBrokerService {
  private readonly providerStack = new ProviderStack<PermissionBrokerProvider>()

  constructor(private readonly rootCtx: HostContainer) {}

  bindFor(scopeCtx: HostContainer): PermissionBrokerService {
    return {
      check: (args) => this.check(args),
      request: (args) => this.request(args),
      useProvider: (provider) =>
        scopeCtx.effect(() => {
          const remove = this.providerStack.push(provider)
          return () => {
            remove()
          }
        }, 'ctx.permissionBroker.useProvider'),
    }
  }

  check(args: PermissionCheckArgs): boolean {
    return this.providerStack.current?.check(args) ?? false
  }
  request(args: PermissionRequestArgs): Promise<boolean> {
    return this.providerStack.current?.request(args) ?? Promise.resolve(false)
  }
  useProvider(provider: PermissionBrokerProvider): () => void {
    return this.bindFor(this.rootCtx).useProvider(provider)
  }
}

type CancelableDownload = { cancel(): void }

export class DownloadBrokerServiceImpl implements DownloadBrokerService {
  private readonly handlerStack = new ProviderStack<DownloadBrokerHandler>()

  constructor(private readonly rootCtx: HostContainer) {}

  bindFor(scopeCtx: HostContainer): DownloadBrokerService {
    return {
      useProvider: (handler) =>
        scopeCtx.effect(() => {
          const remove = this.handlerStack.push(handler)
          return () => {
            remove()
          }
        }, 'ctx.downloadBroker.useProvider'),
      dispatchWillDownload: (sessionId, item) => this.dispatchWillDownload(sessionId, item),
    }
  }

  useProvider(handler: DownloadBrokerHandler): () => void {
    return this.bindFor(this.rootCtx).useProvider(handler)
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

export class WriteGateSourceServiceImpl implements WriteGateSourceService {
  private readonly ruleSets: WriteGateRule[][] = []
  private readonly resolverStack = new ProviderStack<WriteGateCardResolver>()

  constructor(private readonly rootCtx: HostContainer) {}

  bindFor(scopeCtx: HostContainer): WriteGateSourceService {
    return {
      addRules: (rules) => {
        const snapshot = [...rules]
        return scopeCtx.effect(() => {
          this.ruleSets.push(snapshot)
          return () => {
            const index = this.ruleSets.indexOf(snapshot)
            if (index >= 0) this.ruleSets.splice(index, 1)
          }
        }, 'ctx.writeGateSource.addRules')
      },
      getRules: () => this.getRules(),
      useCardResolver: (resolver) =>
        scopeCtx.effect(() => {
          const remove = this.resolverStack.push(resolver)
          return () => {
            remove()
          }
        }, 'ctx.writeGateSource.useCardResolver'),
      hasPendingCard: (id) => this.hasPendingCard(id),
      approveCard: (id) => this.approveCard(id),
      denyCard: (id) => this.denyCard(id),
      sweepCards: () => this.sweepCards(),
      supersedeForTab: (tabId) => this.supersedeForTab(tabId),
      handleGatedRequest: (tabId, details) => this.handleGatedRequest(tabId, details),
    }
  }

  addRules(rules: readonly WriteGateRule[]): () => void {
    return this.bindFor(this.rootCtx).addRules(rules)
  }
  getRules(): readonly WriteGateRule[] {
    return this.ruleSets.flat()
  }
  useCardResolver(resolver: WriteGateCardResolver): () => void {
    return this.bindFor(this.rootCtx).useCardResolver(resolver)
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

export function installSeams(ctx: HostContainer, registry: CapabilityRegistry): void {
  const caps = new CapabilitiesFacetService(ctx, registry)
  const shellUi = new ShellUiRouterService(ctx)
  const entities = new EntityResolverRegistryService(ctx)
  const proxy = new ProxyResolverServiceImpl(ctx)
  const perms = new PermissionBrokerServiceImpl(ctx)
  const downloads = new DownloadBrokerServiceImpl(ctx)
  const writeGate = new WriteGateSourceServiceImpl(ctx)

  ctx.provideScoped('capabilities', caps, (scope) => caps.bindFor(scope))
  ctx.provideScoped('shellUi', shellUi, (scope) => shellUi.bindFor(scope))
  ctx.provideScoped('entityResolvers', entities, (scope) => entities.bindFor(scope))
  ctx.provideScoped('proxyResolver', proxy, (scope) => proxy.bindFor(scope))
  ctx.provideScoped('permissionBroker', perms, (scope) => perms.bindFor(scope))
  ctx.provideScoped('downloadBroker', downloads, (scope) => downloads.bindFor(scope))
  ctx.provideScoped('writeGateSource', writeGate, (scope) => writeGate.bindFor(scope))
}
