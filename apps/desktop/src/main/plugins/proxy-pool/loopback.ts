/**
 * 把 0014 D 的 socks5 loopback 接到配置池：按 profile 热身 / 同步 / 释放。
 */
import { createSocks5LoopbackRegistry } from '../../../adapters/socks5-loopback'
import { GinkoError, type BrowserStore, type ProxyProfile } from '@ginko/browser-core'
import { getCachedCredential } from './vault'

const registry = createSocks5LoopbackRegistry({ preauthPoolSize: 2 })

export function getLoopbackProxyRules(profileId: string): string | undefined {
  return registry.get(profileId)?.proxyRules
}

export async function syncSocks5Loopback(profile: ProxyProfile): Promise<void> {
  if (profile.protocol !== 'socks5' || !profile.hasCredential) {
    await registry.close(profile.id)
    return
  }
  const credential = getCachedCredential(profile.id)
  if (credential === undefined) {
    await registry.close(profile.id)
    throw new GinkoError('STAGE_UNAVAILABLE', '代理凭据不可用', {
      reason: 'proxy_vault_unavailable',
      profileId: profile.id,
    })
  }
  await registry.ensure(profile.id, {
    host: profile.host,
    port: profile.port,
    username: credential.username,
    password: credential.password,
  })
}

export async function closeSocks5Loopback(profileId: string): Promise<void> {
  await registry.close(profileId)
}

export async function closeAllSocks5Loopbacks(): Promise<void> {
  await registry.closeAll()
}

/** 启动热身：listen 失败不抛，留给 resolve 走 proxyBlocked。 */
export async function warmupSocks5Loopbacks(store: Pick<BrowserStore, 'listProxyProfiles'>): Promise<void> {
  for (const profile of store.listProxyProfiles()) {
    try {
      await syncSocks5Loopback(profile)
    } catch {
      await registry.close(profile.id)
    }
  }
}
