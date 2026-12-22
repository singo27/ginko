/**
 * 0014 F：session_inspectExposure 默认不外发、探测走 mock、审计无账密、无标签不抛。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  GinkoError,
  createDefaultSessionPolicy,
  newId,
  partitionKeyForSession,
  type Session,
} from '@ginko/browser-core'
import {
  EXIT_PROBE_URL,
  inspectSessionExposure,
  redactProxyUserinfo,
  type InspectExposureDeps,
} from '../../src/main/plugins/sessions/inspect-exposure'

const CANARY = 'GINKO_0014F_CANARY_PROXY_PASSWORD'

function makeSession(overrides: Partial<Session> = {}): Session {
  const id = overrides.id ?? newId('ses', 1)
  return {
    id,
    name: 'A 店',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'direct' },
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

function makeDeps(session: Session, patch: Partial<InspectExposureDeps> = {}): InspectExposureDeps {
  return {
    sessions: {
      get: (sessionId) => {
        if (sessionId !== session.id) throw new GinkoError('NOT_FOUND', `会话不存在：${sessionId}`)
        return session
      },
    },
    getElectronSession: () => undefined,
    proxyBlocked: new Set<string>(),
    getNativeUserAgent: () => null,
    getPageRuntime: () => null,
    resolveProxy: () => ({ config: { mode: 'direct' }, source: 'session', label: '直连' }),
    onAudit: () => undefined,
    ...patch,
  }
}

describe('redactProxyUserinfo', () => {
  it('去掉 URL userinfo，不留下 user:pass@', () => {
    expect(redactProxyUserinfo(`http://u:${CANARY}@10.0.0.1:7890`)).toBe('http://10.0.0.1:7890')
    expect(redactProxyUserinfo(`http=http://u:${CANARY}@h:1;https=http://u:${CANARY}@h:1`)).toBe(
      'http=http://h:1;https=http://h:1',
    )
    expect(redactProxyUserinfo('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080')
  })
})

describe('inspectSessionExposure', () => {
  it('session 不存在 → NOT_FOUND', async () => {
    const session = makeSession()
    await expect(inspectSessionExposure(makeDeps(session), { sessionId: 'ses_missing' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('默认 probeExit 不触发 fetch，也不写探测审计', async () => {
    const session = makeSession()
    const fetch = vi.fn()
    const onAudit = vi.fn()
    const report = await inspectSessionExposure(
      makeDeps(session, {
        getElectronSession: () => ({ getUserAgent: () => 'Mozilla/5.0 GinkoTest', fetch }),
        onAudit,
      }),
      { sessionId: session.id },
    )
    expect(fetch).not.toHaveBeenCalled()
    expect(onAudit).not.toHaveBeenCalled()
    expect(report.exit).toBeUndefined()
    expect(report.userAgent).toEqual({ value: 'Mozilla/5.0 GinkoTest', from: 'session' })
    expect(report.timeZone.from).toBe('os')
    expect(report.language.from).toBe('os')
    expect(report.userAgentData).toBeNull()
    expect(report.userAgentDataNote).toBe('页面未暴露')
    expect(report.webRtcPolicy).toBe('default')
    expect(report.sharedSurfaces.every((item) => item.shared === true)).toBe(true)
    expect(report.sharedSurfaces.map((item) => item.id)).toEqual([
      'gpu',
      'canvas',
      'webgl',
      'font',
      'screen',
      'chromium',
      'tls',
    ])
  })

  it('probeExit: true 走 mock fetch，审计不含金丝雀密码', async () => {
    const session = makeSession({ proxy: { mode: 'profile', profileId: 'pxp_1' } })
    const fetch = vi.fn(async (url: string) => {
      expect(url).toBe(EXIT_PROBE_URL)
      return { ok: true, text: async () => 'ip=203.0.113.9\ncolo=SJC\nloc=US\n' }
    })
    const audits: unknown[] = []
    const rules = `http://u:${CANARY}@10.0.0.1:7890`
    const report = await inspectSessionExposure(
      makeDeps(session, {
        getElectronSession: () => ({ getUserAgent: () => 'Mozilla/5.0', fetch }),
        resolveProxy: () => ({
          config: { mode: 'fixed_servers', rules },
          source: 'session',
          label: '住宅 A',
        }),
        onAudit: (event) => audits.push(event),
      }),
      { sessionId: session.id, probeExit: true },
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(report.exit).toEqual({ probed: true, ip: '203.0.113.9', colo: 'SJC', loc: 'US' })
    expect(report.proxyMode).toBe('fixed_servers')
    expect(report.proxyLabel).toBe('住宅 A')
    expect(report.proxyRules).toBe('http://10.0.0.1:7890')
    expect(JSON.stringify(report)).not.toContain(CANARY)
    expect(JSON.stringify(report)).not.toContain('user:pass@')
    expect(report.proxyRules).not.toMatch(/[^/@\s]+:[^/@\s]+@/)
    expect(audits).toEqual([{ type: 'session_exposure_probed', sessionId: session.id }])
    expect(JSON.stringify(audits)).not.toContain(CANARY)
    expect(report.webRtcPolicy).toBe('disable_non_proxied_udp')
  })

  it('返回的 proxy 结构无 user:pass@（含内存拼密的 EffectiveProxy）', async () => {
    const session = makeSession()
    const report = await inspectSessionExposure(
      makeDeps(session, {
        resolveProxy: () => ({
          config: { mode: 'fixed_servers', rules: `https://alice:${CANARY}@proxy.example:8443` },
          source: 'software',
          label: '公司出口',
        }),
      }),
      { sessionId: session.id },
    )
    expect(report.proxySource).toBe('software')
    expect(report.proxyRules).toBe('https://proxy.example:8443')
    expect(JSON.stringify(report)).not.toMatch(/\/\/[^/]+@/)
    expect(JSON.stringify(report)).not.toContain(CANARY)
  })

  it('无标签会话仍返回 session/OS 层字段而不抛', async () => {
    const session = makeSession({ userAgent: 'CustomUA/1.0' })
    const executeJavaScript = vi.fn()
    const report = await inspectSessionExposure(
      makeDeps(session, {
        getElectronSession: () => ({ getUserAgent: () => 'CustomUA/1.0' }),
        getPageRuntime: () => ({ listAllForSession: () => [], webContentsFor: () => ({ executeJavaScript }) }),
      }),
      { sessionId: session.id },
    )
    expect(executeJavaScript).not.toHaveBeenCalled()
    expect(report.userAgent).toEqual({ value: 'CustomUA/1.0', from: 'session' })
    expect(report.timeZone.from).toBe('os')
    expect(report.timeZone.value.length).toBeGreaterThan(0)
    expect(report.language.from).toBe('os')
    expect(report.languages.from).toBe('os')
    expect(report.exit).toBeUndefined()
  })

  it('分区未挂载不 fromPath，仍给元数据 + partition_unmounted', async () => {
    const session = makeSession({ userAgent: 'Explicit/1' })
    const report = await inspectSessionExposure(makeDeps(session), { sessionId: session.id, probeExit: true })
    expect(report.unavailable).toContain('partition_unmounted')
    expect(report.userAgent).toEqual({ value: 'Explicit/1', from: 'session' })
    expect(report.exit).toEqual({ probed: false, error: 'partition_unmounted' })
  })

  it('proxy 解析失败按非直连 WebRTC，并标 proxyBlocked', async () => {
    const session = makeSession({ proxy: { mode: 'inherit' } })
    const report = await inspectSessionExposure(
      makeDeps(session, {
        resolveProxy: () => {
          throw new GinkoError('STAGE_UNAVAILABLE', `vault boom ${CANARY}`)
        },
      }),
      { sessionId: session.id },
    )
    expect(report.proxyBlocked).toBe(true)
    expect(report.unavailable).toContain('proxy_resolve_failed')
    expect(report.webRtcPolicy).toBe('disable_non_proxied_udp')
    expect(JSON.stringify(report)).not.toContain(CANARY)
  })

  it('proxyBlocked 时 probeExit 不外发', async () => {
    const session = makeSession({ proxy: { mode: 'profile', profileId: 'pxp_1' } })
    const fetch = vi.fn(async () => ({ ok: true, text: async () => 'ip=203.0.113.9\n' }))
    const audits: unknown[] = []
    const report = await inspectSessionExposure(
      makeDeps(session, {
        getElectronSession: () => ({ fetch }),
        proxyBlocked: new Set([session.id]),
        onAudit: (event) => audits.push(event),
      }),
      { sessionId: session.id, probeExit: true },
    )
    expect(fetch).not.toHaveBeenCalled()
    expect(report.exit).toEqual({ probed: false, error: 'proxy_blocked' })
    expect(audits).toEqual([])
  })

  it('有标签时优先读页面 navigator，UA-CH 读不到则注明页面未暴露', async () => {
    const session = makeSession()
    const report = await inspectSessionExposure(
      makeDeps(session, {
        getPageRuntime: () => ({
          listAllForSession: () => [{ tabId: 'tab_1' }],
          webContentsFor: () => ({
            executeJavaScript: async () => ({
              userAgent: 'Mozilla/5.0 Page',
              language: 'zh-CN',
              languages: ['zh-CN', 'en'],
              timeZone: 'Asia/Shanghai',
              userAgentData: null,
            }),
          }),
        }),
      }),
      { sessionId: session.id },
    )
    expect(report.userAgent).toEqual({ value: 'Mozilla/5.0 Page', from: 'page' })
    expect(report.timeZone).toEqual({ value: 'Asia/Shanghai', from: 'page' })
    expect(report.language).toEqual({ value: 'zh-CN', from: 'page' })
    expect(report.languages).toEqual({ value: ['zh-CN', 'en'], from: 'page' })
    expect(report.userAgentData).toBeNull()
    expect(report.userAgentDataNote).toBe('页面未暴露')
  })
})
