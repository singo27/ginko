/**
 * 0014 B 代理解析：inherit → 软件默认；profile → Electron 可吃的 fixed_servers；缺失不变 direct。
 */
import { describe, expect, it } from 'vitest'
import {
  GinkoError,
  MemoryBrowserStore,
  SOFTWARE_PROXY_SETTING_KEY,
  createDefaultSessionPolicy,
  newId,
  partitionKeyForSession,
  type Session,
} from '@ginko/browser-core'
import {
  encodeProxyUserinfo,
  lookupSessionProxyCredential,
  profileToFixedServers,
  resolveEffectiveProxy,
} from '../../src/main/plugins/proxy-pool/resolver'

function makeSession(overrides: Partial<Session> = {}): Session {
  const id = overrides.id ?? newId('ses', 1)
  return {
    id,
    name: 'A 店',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: partitionKeyForSession(id),
    storagePath: `/tmp/Partitions/session/${id}`,
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: 1,
    lastUsedAt: 1,
    ...overrides,
  }
}

describe('proxy-pool resolver', () => {
  it('inherit 解到软件默认，source 为 software', () => {
    const store = new MemoryBrowserStore()
    const session = makeSession({ proxy: { mode: 'inherit' } })
    expect(resolveEffectiveProxy(store, session)).toEqual({
      config: { mode: 'system' },
      source: 'software',
      label: '跟随系统',
    })
    store.setSetting(SOFTWARE_PROXY_SETTING_KEY, { mode: 'direct' }, 1)
    expect(resolveEffectiveProxy(store, session)).toEqual({
      config: { mode: 'direct' },
      source: 'software',
      label: '直连',
    })
  })

  it('profile 吐出 HTTP/HTTPS 原生 fixed_servers，SOCKS5 无密走 socks5://', () => {
    const store = new MemoryBrowserStore()
    const http = store.createProxyProfile({ name: 'HTTP 节点', protocol: 'http', host: '127.0.0.1', port: 7890 }, 1)
    const https = store.createProxyProfile(
      { name: 'HTTPS 节点', protocol: 'https', host: 'proxy.example', port: 443, bypassList: 'localhost' },
      2,
    )
    const socks = store.createProxyProfile({ name: 'SOCKS 节点', protocol: 'socks5', host: '127.0.0.1', port: 1080 }, 3)
    expect(profileToFixedServers(http)).toEqual({ mode: 'fixed_servers', rules: 'http://127.0.0.1:7890' })
    expect(resolveEffectiveProxy(store, makeSession({ proxy: { mode: 'profile', profileId: http.id } }))).toEqual({
      config: { mode: 'fixed_servers', rules: 'http://127.0.0.1:7890' },
      source: 'session',
      label: 'HTTP 节点',
    })
    expect(resolveEffectiveProxy(store, makeSession({ proxy: { mode: 'profile', profileId: https.id } }))).toEqual({
      config: { mode: 'fixed_servers', rules: 'https://proxy.example:443', bypassList: 'localhost' },
      source: 'session',
      label: 'HTTPS 节点',
    })
    expect(resolveEffectiveProxy(store, makeSession({ proxy: { mode: 'profile', profileId: socks.id } }))).toEqual({
      config: { mode: 'fixed_servers', rules: 'socks5://127.0.0.1:1080' },
      source: 'session',
      label: 'SOCKS 节点',
    })
  })

  it('inherit + 软件默认 profile 把 source 标成 software', () => {
    const store = new MemoryBrowserStore()
    const profile = store.createProxyProfile({ name: '机场', protocol: 'http', host: '10.0.0.1', port: 7890 }, 1)
    store.setSetting(SOFTWARE_PROXY_SETTING_KEY, { mode: 'profile', profileId: profile.id }, 1)
    expect(resolveEffectiveProxy(store, makeSession({ proxy: { mode: 'inherit' } }))).toEqual({
      config: { mode: 'fixed_servers', rules: 'http://10.0.0.1:7890' },
      source: 'software',
      label: '机场',
    })
  })

  it('缺失 profile 抛错，不把 stored proxy 改成 direct', () => {
    const store = new MemoryBrowserStore()
    const missingId = newId('pxp', 9)
    const session = makeSession({ proxy: { mode: 'profile', profileId: missingId } })
    store.insertSession(session)
    expect(() => resolveEffectiveProxy(store, session)).toThrow(GinkoError)
    try {
      resolveEffectiveProxy(store, session)
    } catch (error) {
      expect(error).toBeInstanceOf(GinkoError)
      expect((error as GinkoError).code).toBe('NOT_FOUND')
    }
    expect(store.getSession(session.id)?.proxy).toEqual({ mode: 'profile', profileId: missingId })
  })

  it('direct / system / fixed_servers 保持会话语义，config 不含 inherit', () => {
    const store = new MemoryBrowserStore()
    expect(resolveEffectiveProxy(store, makeSession({ proxy: { mode: 'direct' } }))).toEqual({
      config: { mode: 'direct' },
      source: 'session',
    })
    expect(resolveEffectiveProxy(store, makeSession({ proxy: { mode: 'system' } }))).toEqual({
      config: { mode: 'system' },
      source: 'system',
    })
    const fixed = resolveEffectiveProxy(
      store,
      makeSession({ proxy: { mode: 'fixed_servers', rules: 'http://127.0.0.1:7890' } }),
    )
    expect(fixed.source).toBe('session')
    expect(fixed.config).toEqual({ mode: 'fixed_servers', rules: 'http://127.0.0.1:7890' })
    expect('mode' in fixed.config && fixed.config.mode !== 'inherit').toBe(true)
  })

  it('HTTP 带密：setProxy 规则不含 userinfo（避免 Chromium 忽略或泄漏），改由 407 login 查金库凭据', () => {
    const store = new MemoryBrowserStore()
    const canary = 'GINKO_0014C_CANARY_PROXY_PASSWORD'
    const profile = store.createProxyProfile({ name: '带密 HTTP', protocol: 'http', host: '10.0.0.1', port: 7890 }, 1)
    store.updateProxyProfile(profile.id, { hasCredential: true }, 2)
    const credential = { username: 'user+name', password: canary }
    const cache = new Map([[profile.id, credential]])
    const session = makeSession({ proxy: { mode: 'profile', profileId: profile.id } })
    const effective = resolveEffectiveProxy(store, session, (id) => cache.get(id))
    const userinfo = encodeProxyUserinfo(credential)
    expect(userinfo).toBe(`${encodeURIComponent('user+name')}:${encodeURIComponent(canary)}`)
    expect(effective.config).toEqual({
      mode: 'fixed_servers',
      rules: 'http://10.0.0.1:7890',
    })
    expect(JSON.stringify(effective)).not.toContain(canary)
    expect(lookupSessionProxyCredential(store, session, '10.0.0.1', 7890, (id) => cache.get(id))).toEqual(credential)
    expect(lookupSessionProxyCredential(store, session, '10.0.0.2', 7890, (id) => cache.get(id))).toBeNull()
  })

  it('SOCKS5+credential 走 loopback rules，不含上游账密；缺 listen 则抛错且 stored 不变', () => {
    const store = new MemoryBrowserStore()
    const canary = 'GINKO_0014C_CANARY_PROXY_PASSWORD'
    const profile = store.createProxyProfile(
      { name: 'SOCKS 带密', protocol: 'socks5', host: '10.0.0.1', port: 1080 },
      1,
    )
    store.updateProxyProfile(profile.id, { hasCredential: true }, 2)
    const session = makeSession({ proxy: { mode: 'profile', profileId: profile.id } })
    store.insertSession(session)
    const cache = new Map([[profile.id, { username: 'u', password: canary }]])
    const loopback = new Map([[profile.id, 'socks5://127.0.0.1:23456']])
    const effective = resolveEffectiveProxy(
      store,
      session,
      (id) => cache.get(id),
      (id) => loopback.get(id),
    )
    expect(effective.config).toEqual({ mode: 'fixed_servers', rules: 'socks5://127.0.0.1:23456' })
    expect(JSON.stringify(effective)).not.toContain(canary)
    expect(JSON.stringify(effective)).not.toContain('10.0.0.1')
    expect(() => resolveEffectiveProxy(store, session, (id) => cache.get(id))).toThrow(GinkoError)
    try {
      profileToFixedServers(store.getProxyProfile(profile.id)!, cache.get(profile.id))
    } catch (error) {
      expect(error).toBeInstanceOf(GinkoError)
      expect((error as GinkoError).code).toBe('STAGE_UNAVAILABLE')
      expect((error as GinkoError).details?.reason).toBe('socks5_loopback_unavailable')
      expect(JSON.stringify(error)).not.toContain(canary)
    }
    expect(store.getSession(session.id)?.proxy).toEqual({ mode: 'profile', profileId: profile.id })
  })

  it('hasCredential 但缓存未命中：抛错，不改 stored proxy', () => {
    const store = new MemoryBrowserStore()
    const profile = store.createProxyProfile({ name: '缺缓存', protocol: 'https', host: 'proxy.example', port: 443 }, 1)
    store.updateProxyProfile(profile.id, { hasCredential: true }, 2)
    const session = makeSession({ proxy: { mode: 'profile', profileId: profile.id } })
    store.insertSession(session)
    expect(() => resolveEffectiveProxy(store, session, () => undefined)).toThrow(GinkoError)
    expect(store.getSession(session.id)?.proxy.mode).toBe('profile')
  })

  it('SOCKS5 loopback rules 必须是精确 socks5://127.0.0.1:port，密码子串不误杀', () => {
    const store = new MemoryBrowserStore()
    const profile = store.createProxyProfile(
      { name: 'SOCKS 带密', protocol: 'socks5', host: '10.0.0.1', port: 1080 },
      1,
    )
    store.updateProxyProfile(profile.id, { hasCredential: true }, 2)
    const credential = { username: 'u', password: '127.0.0.1' }
    expect(profileToFixedServers(profile, credential, () => 'socks5://127.0.0.1:23456')).toEqual({
      mode: 'fixed_servers',
      rules: 'socks5://127.0.0.1:23456',
    })
    expect(() => profileToFixedServers(profile, credential, () => 'socks5://user:pass@127.0.0.1:23456')).toThrow(
      GinkoError,
    )
  })

  it('IPv6 host 写入规则时加方括号', () => {
    const store = new MemoryBrowserStore()
    const profile = store.createProxyProfile({ name: 'v6', protocol: 'http', host: '2001:db8::1', port: 7890 }, 1)
    expect(profileToFixedServers(profile)).toEqual({
      mode: 'fixed_servers',
      rules: 'http://[2001:db8::1]:7890',
    })
  })
})
