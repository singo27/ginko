/**
 * Tier A `proxy-pool`：命名代理配置池 + inherit 解析 + 凭据金库 + SOCKS5 loopback（0014 D）。
 */
import type { Context, Plugin } from '@ginko/cordis'
import type { CommandName } from '@ginko/desktop-contracts'
import { bindProxyProfileCommands } from './commands'
import { closeAllSocks5Loopbacks, getLoopbackProxyRules, warmupSocks5Loopbacks } from './loopback'
import { resolveEffectiveProxy } from './resolver'
import { clearProxyVaultCache, getCachedCredential, warmupProxyVault } from './vault'

export const PROXY_POOL_CAPABILITIES: readonly CommandName[] = [
  'proxy_profile_list',
  'proxy_profile_create',
  'proxy_profile_update',
  'proxy_profile_delete',
]

export const proxyPoolPlugin: Plugin = {
  name: 'proxy-pool',
  inject: ['core', 'capabilities', 'proxyResolver', 'windowManager', 'sessionHost'],
  apply(ctx: Context) {
    bindProxyProfileCommands(ctx)
    ctx.on('ginko:app/before-quit', () => {
      void closeAllSocks5Loopbacks()
    })
    ctx.effect(
      () => () => {
        clearProxyVaultCache()
        return closeAllSocks5Loopbacks()
      },
      'proxy-pool.socks5-loopback',
    )
    return (async () => {
      await warmupProxyVault(ctx.core.store)
      await warmupSocks5Loopbacks(ctx.core.store)
      ctx.proxyResolver.useProvider({
        resolve: (session) =>
          resolveEffectiveProxy(ctx.core.store, session, getCachedCredential, getLoopbackProxyRules),
        onDidChange: (listener) => ctx.on('ginko:proxy/profiles-changed', listener),
      })
    })()
  },
}
