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

const WORKER_CRASH_BACKOFF_MS: readonly number[] = [200, 1_000, 3_000, 10_000]
const MAX_CONSECUTIVE_WORKER_CRASHES = 5
const WORKER_CRASH_RESET_WINDOW_MS = 60_000

export const proxyPoolPlugin: Plugin = {
  name: 'proxy-pool',
  inject: ['core', 'capabilities', 'proxyResolver', 'windowManager', 'sessionHost'],
  apply(ctx: Context) {
    const vault = createProxyCredentialVault()
    let disposed = false
    let crashTimer: ReturnType<typeof setTimeout> | null = null
    let consecutiveCrashes = 0
    let lastCrashAt = 0

    const clearCrashTimer = (): void => {
      if (crashTimer !== null) {
        clearTimeout(crashTimer)
        crashTimer = null
      }
    }

    const loopbacks = createProxyLoopbackManager(vault, {
      onWorkerCrash: (profileIds, reason) => {
        if (disposed) return
        const now = ctx.core.clock.now()
        if (lastCrashAt > 0 && now - lastCrashAt > WORKER_CRASH_RESET_WINDOW_MS) {
          consecutiveCrashes = 0
        }
        lastCrashAt = now
        consecutiveCrashes += 1
        if (consecutiveCrashes > MAX_CONSECUTIVE_WORKER_CRASHES) {
          clearCrashTimer()
          ctx.core.onWarning('SOCKS5 loopback 工作线程连续崩溃已达熔断上限，停止自动重启（受影响会话已阻断）', {
            profileIds,
            reason,
            consecutiveCrashes,
          })
          ctx.emit('ginko:proxy/profiles-changed')
          return
        }
        const delayMs =
          WORKER_CRASH_BACKOFF_MS[Math.min(consecutiveCrashes - 1, WORKER_CRASH_BACKOFF_MS.length - 1)] ?? 10_000
        ctx.core.onWarning('SOCKS5 loopback 工作线程异常退出，将按退避策略重建并重挂会话代理', {
          profileIds,
          reason,
          attempt: consecutiveCrashes,
          delayMs,
        })
        if (crashTimer !== null) return
        crashTimer = setTimeout(() => {
          crashTimer = null
          if (disposed) return
          void loopbacks
            .warmup(ctx.core.store)
            .catch(() => undefined)
            .finally(() => {
              if (!disposed) ctx.emit('ginko:proxy/profiles-changed')
            })
        }, delayMs)
        crashTimer.unref?.()
      },
    })
    bindProxyProfileCommands(ctx, vault, loopbacks)
    ctx.on('ginko:app/before-quit', () => {
      disposed = true
      clearCrashTimer()
      void loopbacks.closeAll()
    })
    ctx.effect(
      () => () => {
        disposed = true
        clearCrashTimer()
        vault.clearAll()
        return loopbacks.closeAll()
      },
      'proxy-pool.socks5-loopback',
    )
    return (async () => {
      await vault.warmup(ctx.core.store)
      if (disposed) return
      await loopbacks.warmup(ctx.core.store)
      if (disposed) return
      ctx.proxyResolver.useProvider({
        resolve: (session) =>
          resolveEffectiveProxy(
            ctx.core.store,
            session,
            (profileId) => vault.getCached(profileId),
            (profileId) => loopbacks.getProxyRules(profileId),
          ),
        lookupProxyCredential: (session, host, port) =>
          lookupSessionProxyCredential(
            ctx.core.store,
            session,
            host,
            port,
            (profileId) => vault.getCached(profileId),
            (profileId) => loopbacks.getLoopbackEndpoint(profileId),
          ),
        onDidChange: (listener) => ctx.on('ginko:proxy/profiles-changed', listener),
      })
    })()
  },
}
