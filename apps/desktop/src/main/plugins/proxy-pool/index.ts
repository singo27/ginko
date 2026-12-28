/**
 * Tier A `proxy-pool`：命名代理配置池 + inherit 解析 + 凭据金库 + SOCKS5 loopback（0014 D）。
 */
import type { Context, Plugin } from '../../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import { bindProxyProfileCommands } from './commands'
import { createProxyLoopbackManager } from './loopback'
import { resolveEffectiveProxy, lookupSessionProxyCredential } from './resolver'
import { createProxyCredentialVault } from './vault'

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
    const vault = createProxyCredentialVault()
    const loopbacks = createProxyLoopbackManager(vault, {
      onWorkerCrash: (profileIds, reason) => {
        ctx.core.onWarning('SOCKS5 loopback 工作线程异常退出，正在自动重建并重挂会话代理', {
          profileIds,
          reason,
        })
        void loopbacks
          .warmup(ctx.core.store)
          .catch(() => undefined)
          .finally(() => {
            ctx.emit('ginko:proxy/profiles-changed')
          })
      },
    })
    bindProxyProfileCommands(ctx, vault, loopbacks)
    ctx.on('ginko:app/before-quit', () => {
      void loopbacks.closeAll()
    })
    ctx.effect(
      () => () => {
        vault.clearAll()
        return loopbacks.closeAll()
      },
      'proxy-pool.socks5-loopback',
    )
    return (async () => {
      await vault.warmup(ctx.core.store)
      await loopbacks.warmup(ctx.core.store)
      ctx.proxyResolver.useProvider({
        resolve: (session) =>
          resolveEffectiveProxy(
            ctx.core.store,
            session,
            (profileId) => vault.getCached(profileId),
            (profileId) => loopbacks.getProxyRules(profileId),
          ),
        lookupProxyCredential: (session, host, port) =>
          lookupSessionProxyCredential(ctx.core.store, session, host, port, (profileId) => vault.getCached(profileId)),
        onDidChange: (listener) => ctx.on('ginko:proxy/profiles-changed', listener),
      })
    })()
  },
}
