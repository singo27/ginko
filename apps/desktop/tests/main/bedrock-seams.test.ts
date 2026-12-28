import { describe, expect, it, vi } from 'vitest'
import { Context } from '../../src/main/bedrock/api'
import { createDefaultSessionPolicy, type Session } from '@ginko/browser-core'
import type { CommandName } from '@ginko/desktop-contracts'
import { CapabilityRegistry, type CapabilityHandler, type WriteGateRule } from '@ginko/control-plane'
import { installSeams } from '../../src/main/bedrock/seams'
import type {
  DownloadBrokerHandler,
  EffectiveProxy,
  PermissionBrokerProvider,
  ProxyResolverProvider,
  WriteGateCardResolver,
} from '../../src/main/bedrock/types'

function sessionWith(proxy: Session['proxy']): Session {
  return {
    id: 'ses_a',
    name: 'A',
    color: 'crimson',
    platform: 'generic',
    proxy,
    partitionKey: 'session:ses_a',
    storagePath: '/tmp/ses_a',
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: 1,
    lastUsedAt: 1,
  }
}

function fakeRegistry() {
  const bound = new Map<string, unknown>()
  return {
    bind(id: string, handler: unknown) {
      bound.set(id, handler)
      return () => {
        bound.delete(id)
      }
    },
    register(definition: { id: string; handler: unknown }) {
      bound.set(definition.id, definition.handler)
      return () => {
        bound.delete(definition.id)
      }
    },
    isBound(id: string) {
      return bound.has(id)
    },
    bound,
  }
}

describe('bedrock seams', () => {
  it('CapabilitiesFacet bind/register 挂到调用方 fiber，dispose 后自动解绑', async () => {
    const ctx = new Context()
    const registry = fakeRegistry()
    installSeams(ctx, registry as unknown as CapabilityRegistry)
    const fiber = ctx.plugin({
      inject: ['capabilities'],
      apply(scope) {
        scope.capabilities.bind(
          'layout_reportViewport' as CommandName,
          (async () => ({
            ok: true,
          })) as CapabilityHandler<CommandName>,
        )
        scope.capabilities.register({
          id: 'test_ping' as CommandName,
          tier: 'read',
          description: 'ping',
          handler: (async () => ({ ok: true })) as CapabilityHandler<CommandName>,
        })
      },
    })
    await fiber
    expect(registry.isBound('layout_reportViewport')).toBe(true)
    expect(registry.isBound('test_ping')).toBe(true)
    await fiber.dispose()
    expect(registry.isBound('layout_reportViewport')).toBe(false)
    expect(registry.isBound('test_ping')).toBe(false)
  })

  it('ProxyResolverService 缺省 system/session，useProvider 覆盖并在卸载时回滚', async () => {
    const ctx = new Context()
    installSeams(ctx, fakeRegistry() as unknown as CapabilityRegistry)
    const system = ctx.proxyResolver.resolve(sessionWith({ mode: 'system' }))
    expect(system).toEqual({ config: { mode: 'system' }, source: 'system' })
    const sessionProxy = ctx.proxyResolver.resolve(sessionWith({ mode: 'direct' }))
    expect(sessionProxy).toEqual({ config: { mode: 'direct' }, source: 'session' })
    const fixed = ctx.proxyResolver.resolve(
      sessionWith({ mode: 'fixed_servers', rules: 'http://127.0.0.1:7890', bypassList: 'localhost' }),
    )
    expect(fixed.source).toBe('session')
    expect(fixed.config).toEqual({ mode: 'fixed_servers', rules: 'http://127.0.0.1:7890', bypassList: 'localhost' })

    const changes: EffectiveProxy['source'][] = []
    ctx.proxyResolver.onDidChange(() => {
      changes.push(ctx.proxyResolver.resolve(sessionWith({ mode: 'system' })).source)
    })
    const provider: ProxyResolverProvider = {
      resolve: () => ({ config: { mode: 'direct' }, source: 'software', label: 'node-a' }),
    }
    const fiber = ctx.plugin({
      inject: ['proxyResolver'],
      apply(scope) {
        scope.proxyResolver.useProvider(provider)
      },
    })
    await fiber
    const overridden = ctx.proxyResolver.resolve(sessionWith({ mode: 'system' }))
    expect(overridden).toEqual({ config: { mode: 'direct' }, source: 'software', label: 'node-a' })
    expect(changes).toEqual(['software'])
    await fiber.dispose()
    expect(ctx.proxyResolver.resolve(sessionWith({ mode: 'system' })).source).toBe('system')
    expect(changes).toEqual(['software', 'system'])
  })

  it('PermissionBrokerService 缺省 fail-closed，useProvider 可逆', async () => {
    const ctx = new Context()
    installSeams(ctx, fakeRegistry() as unknown as CapabilityRegistry)
    const args = { sessionId: 'ses_a', origin: 'https://example.com', permission: 'camera' as const }
    expect(ctx.permissionBroker.check(args)).toBe(false)
    await expect(ctx.permissionBroker.request(args)).resolves.toBe(false)
    const provider: PermissionBrokerProvider = {
      check: () => true,
      request: async () => true,
    }
    const fiber = ctx.plugin({
      inject: ['permissionBroker'],
      apply(scope) {
        scope.permissionBroker.useProvider(provider)
      },
    })
    await fiber
    expect(ctx.permissionBroker.check(args)).toBe(true)
    await expect(ctx.permissionBroker.request(args)).resolves.toBe(true)
    await fiber.dispose()
    expect(ctx.permissionBroker.check(args)).toBe(false)
    await expect(ctx.permissionBroker.request(args)).resolves.toBe(false)
  })

  it('DownloadBrokerService 无 Provider 时同步 cancel，接管后卸载回滚', async () => {
    const ctx = new Context()
    installSeams(ctx, fakeRegistry() as unknown as CapabilityRegistry)
    const idle = { cancel: vi.fn() }
    ctx.downloadBroker.dispatchWillDownload('ses_a', idle as never)
    expect(idle.cancel).toHaveBeenCalledTimes(1)

    const handled: string[] = []
    const handler: DownloadBrokerHandler = (sessionId, item) => {
      handled.push(sessionId)
      void item
    }
    const fiber = ctx.plugin({
      inject: ['downloadBroker'],
      apply(scope) {
        scope.downloadBroker.useProvider(handler)
      },
    })
    await fiber
    const taken = { cancel: vi.fn() }
    ctx.downloadBroker.dispatchWillDownload('ses_a', taken as never)
    expect(taken.cancel).not.toHaveBeenCalled()
    expect(handled).toEqual(['ses_a'])
    await fiber.dispose()
    const after = { cancel: vi.fn() }
    ctx.downloadBroker.dispatchWillDownload('ses_a', after as never)
    expect(after.cancel).toHaveBeenCalledTimes(1)
  })

  it('WriteGateSourceService addRules / useCardResolver 可逆，supersedeForTab 转发', async () => {
    const ctx = new Context()
    installSeams(ctx, fakeRegistry() as unknown as CapabilityRegistry)
    const rules: WriteGateRule[] = [
      {
        capability: 'endpoint:fixture.write',
        endpointId: 'fixture.write',
        methods: ['POST'],
        originPatterns: ['http://127.0.0.1:*'],
      },
    ]
    const superseded: string[] = []
    const resolver: WriteGateCardResolver = {
      hasPending: () => false,
      approve: () => false,
      deny: () => {},
      sweep: () => {},
      supersedeForTab: (tabId) => {
        superseded.push(tabId)
      },
      handleGatedRequest: async () => 'hold',
    }
    expect(
      await ctx.writeGateSource.handleGatedRequest('tab_a', {
        requestId: '1',
        method: 'POST',
        url: 'http://x',
        resourceType: 'xhr',
      }),
    ).toBe('continue')
    const fiber = ctx.plugin({
      inject: ['writeGateSource'],
      apply(scope) {
        scope.writeGateSource.addRules(rules)
        scope.writeGateSource.useCardResolver(resolver)
      },
    })
    await fiber
    expect(ctx.writeGateSource.getRules()).toEqual(rules)
    expect(
      await ctx.writeGateSource.handleGatedRequest('tab_a', {
        requestId: '1',
        method: 'POST',
        url: 'http://x',
        resourceType: 'xhr',
      }),
    ).toBe('hold')
    ctx.writeGateSource.supersedeForTab('tab_a')
    expect(superseded).toEqual(['tab_a'])
    await fiber.dispose()
    expect(ctx.writeGateSource.getRules()).toEqual([])
    expect(
      await ctx.writeGateSource.handleGatedRequest('tab_a', {
        requestId: '1',
        method: 'POST',
        url: 'http://x',
        resourceType: 'xhr',
      }),
    ).toBe('continue')
  })

  it('EntityResolverRegistry 可逆挂载，卸载后 lookup 返回 null', async () => {
    const ctx = new Context()
    installSeams(ctx, fakeRegistry() as unknown as CapabilityRegistry)
    expect(ctx.entityResolvers.lookupBookmark('bm_1')).toBeNull()
    expect(ctx.entityResolvers.lookupDownload('dl_1')).toBeNull()
    const fiber = ctx.plugin({
      inject: ['entityResolvers'],
      apply(scope) {
        scope.entityResolvers.useBookmarkResolver((id) => (id === 'bm_1' ? { sessionId: 'ses_a' } : null))
        scope.entityResolvers.useDownloadResolver((id) => (id === 'dl_1' ? { sessionId: 'ses_b' } : null))
      },
    })
    await fiber
    expect(ctx.entityResolvers.lookupBookmark('bm_1')).toEqual({ sessionId: 'ses_a' })
    expect(ctx.entityResolvers.lookupDownload('dl_1')).toEqual({ sessionId: 'ses_b' })
    await fiber.dispose()
    expect(ctx.entityResolvers.lookupBookmark('bm_1')).toBeNull()
    expect(ctx.entityResolvers.lookupDownload('dl_1')).toBeNull()
  })
})
