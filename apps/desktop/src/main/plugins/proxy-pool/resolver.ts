/**
 * 把会话四态解析成 Electron 可吃的 `AppliedProxyConfig`
 * （0014 C：HTTP 带密只活在内存；0014 D：SOCKS5 带密走 loopback rules）。
 */
import {
  GinkoError,
  SOFTWARE_PROXY_SETTING_KEY,
  normalizeSoftwareProxy,
  type AppliedProxyConfig,
  type BrowserStore,
  type ProxyProfile,
  type Session,
  type SoftwareProxy,
} from '@ginko/browser-core'
import type { EffectiveProxy } from '../../bedrock/api'

export type ProxyCredential = { username: string; password: string }
export type CredentialLookup = (profileId: string) => ProxyCredential | undefined
export type LoopbackRulesLookup = (profileId: string) => string | undefined

const noCredential: CredentialLookup = () => undefined
const noLoopback: LoopbackRulesLookup = () => undefined

const LOOPBACK_RULES = /^socks5:\/\/127\.0\.0\.1:\d+$/

export function readSoftwareProxy(store: Pick<BrowserStore, 'getSetting'>): SoftwareProxy {
  return normalizeSoftwareProxy(store.getSetting(SOFTWARE_PROXY_SETTING_KEY))
}

export function encodeProxyUserinfo(credential: ProxyCredential): string {
  return `${encodeURIComponent(credential.username)}:${encodeURIComponent(credential.password)}`
}

function withBypass(profile: ProxyProfile, rules: string): AppliedProxyConfig {
  const config: AppliedProxyConfig = { mode: 'fixed_servers', rules }
  if (profile.bypassList !== undefined && profile.bypassList !== '') {
    config.bypassList = profile.bypassList
  }
  return config
}

function assertLoopbackRules(profileId: string, rules: string): string {
  if (!LOOPBACK_RULES.test(rules)) {
    throw new GinkoError('STAGE_UNAVAILABLE', 'SOCKS5 loopback 规则无效', {
      reason: 'socks5_loopback_rules_invalid',
      profileId,
    })
  }
  return rules
}

function proxyEndpoint(host: string, port: number): string {
  const wrapped = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `${wrapped}:${port}`
}

export function profileToFixedServers(
  profile: ProxyProfile,
  credential?: ProxyCredential,
  getLoopbackRules: LoopbackRulesLookup = noLoopback,
): AppliedProxyConfig {
  if (profile.hasCredential && credential === undefined) {
    throw new GinkoError('STAGE_UNAVAILABLE', '代理凭据不可用', {
      reason: 'proxy_vault_unavailable',
      profileId: profile.id,
    })
  }
  if (profile.protocol === 'socks5' && credential !== undefined) {
    const rules = getLoopbackRules(profile.id)
    if (rules === undefined || rules === '') {
      throw new GinkoError('STAGE_UNAVAILABLE', 'SOCKS5 loopback 不可用', {
        reason: 'socks5_loopback_unavailable',
        profileId: profile.id,
      })
    }
    return withBypass(profile, assertLoopbackRules(profile.id, rules))
  }
  const scheme = profile.protocol === 'socks5' ? 'socks5' : profile.protocol
  const userinfo =
    credential !== undefined && (profile.protocol === 'http' || profile.protocol === 'https')
      ? `${encodeProxyUserinfo(credential)}@`
      : ''
  return withBypass(profile, `${scheme}://${userinfo}${proxyEndpoint(profile.host, profile.port)}`)
}

function resolveProfile(
  profileId: string,
  store: Pick<BrowserStore, 'getProxyProfile'>,
  source: EffectiveProxy['source'],
  getCredential: CredentialLookup,
  getLoopbackRules: LoopbackRulesLookup,
): EffectiveProxy {
  const profile = store.getProxyProfile(profileId)
  if (profile === null) {
    throw new GinkoError('NOT_FOUND', `代理配置不存在：${profileId}`)
  }
  return {
    config: profileToFixedServers(profile, getCredential(profile.id), getLoopbackRules),
    source,
    label: profile.name,
  }
}

function resolveSoftware(
  store: Pick<BrowserStore, 'getSetting' | 'getProxyProfile'>,
  getCredential: CredentialLookup,
  getLoopbackRules: LoopbackRulesLookup,
): EffectiveProxy {
  const software = readSoftwareProxy(store)
  if (software.mode === 'direct') return { config: { mode: 'direct' }, source: 'software', label: '直连' }
  if (software.mode === 'system') return { config: { mode: 'system' }, source: 'software', label: '跟随系统' }
  return resolveProfile(software.profileId, store, 'software', getCredential, getLoopbackRules)
}

/** `inherit` → `source:'software'`；缺失 profile / 金库 / loopback 失败抛错，不改 `direct`。 */
export function resolveEffectiveProxy(
  store: Pick<BrowserStore, 'getSetting' | 'getProxyProfile'>,
  session: Session,
  getCredential: CredentialLookup = noCredential,
  getLoopbackRules: LoopbackRulesLookup = noLoopback,
): EffectiveProxy {
  const proxy = session.proxy
  if (proxy.mode === 'inherit') return resolveSoftware(store, getCredential, getLoopbackRules)
  if (proxy.mode === 'profile') {
    return resolveProfile(proxy.profileId, store, 'session', getCredential, getLoopbackRules)
  }
  if (proxy.mode === 'system') return { config: { mode: 'system' }, source: 'system' }
  return { config: proxy, source: 'session' }
}
