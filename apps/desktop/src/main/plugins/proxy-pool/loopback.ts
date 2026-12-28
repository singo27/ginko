/**
 * 把 SOCKS5 loopback 接到配置池：按作用域实例热身 / 同步 / 释放（零模块级全局单例）。
 */
import { createSocks5LoopbackRegistry, type Socks5LoopbackRegistry } from '../../../adapters/socks5-loopback'
import { GinkoError, type BrowserStore, type ProxyProfile } from '@ginko/browser-core'
import type { ProxyCredentialVault } from './vault'

export class ProxyLoopbackManager {
  private readonly registry: Socks5LoopbackRegistry

  constructor(
    private readonly vault: ProxyCredentialVault,
    options?: { onWorkerCrash?: (profileIds: readonly string[], reason: string) => void },
  ) {
    this.registry = createSocks5LoopbackRegistry({
      preauthPoolSize: 2,
      ...(options?.onWorkerCrash !== undefined ? { onWorkerCrash: options.onWorkerCrash } : {}),
    })
  }

  getProxyRules(profileId: string): string | undefined {
    return this.registry.get(profileId)?.proxyRules
  }

  getLoopbackEndpoint(
    profileId: string,
  ): { localPort: number; localAuth: { username: string; password: string } } | undefined {
    const handle = this.registry.get(profileId)
    if (handle === undefined || !handle.listening) return undefined
    return {
      localPort: handle.localPort,
      localAuth: handle.localAuth,
    }
  }

  async sync(profile: ProxyProfile): Promise<void> {
    if (profile.protocol !== 'socks5' || !profile.hasCredential) {
      await this.registry.close(profile.id)
      return
    }
    const credential = this.vault.getCached(profile.id)
    if (credential === undefined) {
      await this.registry.close(profile.id)
      throw new GinkoError('STAGE_UNAVAILABLE', '代理凭据不可用', {
        reason: 'proxy_vault_unavailable',
        profileId: profile.id,
      })
    }
    await this.registry.ensure(profile.id, {
      host: profile.host,
      port: profile.port,
      username: credential.username,
      password: credential.password,
    })
  }

  async close(profileId: string): Promise<void> {
    await this.registry.close(profileId)
  }

  async closeAll(): Promise<void> {
    await this.registry.closeAll()
  }

  /** 启动热身：listen 失败不抛，留给 resolve 走 proxyBlocked。 */
  async warmup(store: Pick<BrowserStore, 'listProxyProfiles'>): Promise<void> {
    for (const profile of store.listProxyProfiles()) {
      try {
        await this.sync(profile)
      } catch {
        await this.registry.close(profile.id)
      }
    }
  }
}

export function createProxyLoopbackManager(
  vault: ProxyCredentialVault,
  options?: { onWorkerCrash?: (profileIds: readonly string[], reason: string) => void },
): ProxyLoopbackManager {
  return new ProxyLoopbackManager(vault, options)
}
