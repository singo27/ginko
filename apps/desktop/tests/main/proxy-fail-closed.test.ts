/**
 * 0014 C fail-closed：reapplyProxiesOf 单会话失败标 proxyBlocked，不改 stored mode，不 dump 账密。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  GinkoError,
  MemoryBrowserStore,
  createDefaultSessionPolicy,
  newId,
  partitionKeyForSession,
  type Session,
} from '@ginko/browser-core'
import { reapplyProxiesOf } from '../../src/main/bedrock/session-host-mount'
import { encodeProxyUserinfo } from '../../src/main/plugins/proxy-pool/resolver'
import { PROXY_SINKHOLE_RULES, toElectronProxy } from '../../src/main/bedrock/tab-summary'

const CANARY = 'GINKO_0014C_CANARY_PROXY_PASSWORD'

function makeSession(overrides: Partial<Session> = {}): Session {
  const id = overrides.id ?? newId('ses', 1)
  return {
    id,
    name: 'A 店',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'profile', profileId: 'pxp_1' },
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

describe('reapplyProxiesOf fail-closed', () => {
  it('setProxy 失败 → 该会话 proxyBlocked，stored mode 仍是 profile', async () => {
    const store = new MemoryBrowserStore()
    const session = makeSession()
    store.insertSession(session)
    const audits: unknown[] = []
    const warnings: unknown[] = []
    const applyWebRtc = vi.fn()
    const closeAllConnections = vi.fn(async () => undefined)
    const setProxy = vi.fn(async (config: { proxyRules?: string }) => {
      if (config.proxyRules === PROXY_SINKHOLE_RULES) return
      throw new Error(`proxy boom ${CANARY}`)
    })
    const host = {
      electronSessions: new Map([[session.id, { setProxy, closeAllConnections }]]),
      proxyBlocked: new Set<string>(),
      sessionRuntime: { get: () => ({ applyWebRtcForSession: applyWebRtc }) },
    }
    const ctx = {
      core: {
        store,
        onAudit: (event: unknown) => audits.push(event),
        onWarning: (message: string, details?: unknown) => warnings.push({ message, details }),
      },
      proxyResolver: {
        resolve: () => ({
          config: { mode: 'fixed_servers' as const, rules: `http://u:${CANARY}@10.0.0.1:7890` },
          source: 'session' as const,
        }),
      },
    }
    await reapplyProxiesOf(host as never, ctx as never)
    expect(host.proxyBlocked.has(session.id)).toBe(true)
    expect(store.getSession(session.id)?.proxy).toEqual({ mode: 'profile', profileId: 'pxp_1' })
    expect(setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers',
      proxyRules: PROXY_SINKHOLE_RULES,
      proxyBypassRules: '',
    })
    expect(closeAllConnections).toHaveBeenCalled()
    expect(applyWebRtc).toHaveBeenCalledWith(session.id, 'fixed_servers')
    expect(JSON.stringify(audits)).not.toContain(CANARY)
    expect(JSON.stringify(warnings)).not.toContain(CANARY)
    expect(audits).toContainEqual({ type: 'session_proxy_blocked', sessionId: session.id })
  })

  it('成功 setProxy 含 encode userinfo，调用后入参不进审计 / warning', async () => {
    const store = new MemoryBrowserStore()
    const session = makeSession({ proxy: { mode: 'inherit' } })
    store.insertSession(session)
    const audits: unknown[] = []
    const warnings: unknown[] = []
    const userinfo = encodeProxyUserinfo({ username: 'alice', password: CANARY })
    const rules = `http://${userinfo}@10.0.0.1:7890`
    const setProxy = vi.fn(async () => undefined)
    const closeAllConnections = vi.fn(async () => undefined)
    const applyWebRtc = vi.fn()
    const host = {
      electronSessions: new Map([[session.id, { setProxy, closeAllConnections }]]),
      proxyBlocked: new Set<string>([session.id]),
      sessionRuntime: { get: () => ({ applyWebRtcForSession: applyWebRtc }) },
    }
    const ctx = {
      core: {
        store,
        onAudit: (event: unknown) => audits.push(event),
        onWarning: (message: string, details?: unknown) => warnings.push({ message, details }),
      },
      proxyResolver: {
        resolve: () => ({ config: { mode: 'fixed_servers' as const, rules }, source: 'software' as const }),
      },
    }
    await reapplyProxiesOf(host as never, ctx as never)
    expect(setProxy).toHaveBeenCalledWith(toElectronProxy({ mode: 'fixed_servers', rules }))
    expect(setProxy.mock.calls[0]?.[0]).toEqual({
      mode: 'fixed_servers',
      proxyRules: rules,
      proxyBypassRules: '',
    })
    expect(host.proxyBlocked.has(session.id)).toBe(false)
    expect(store.getSession(session.id)?.proxy.mode).toBe('inherit')
    expect(applyWebRtc).toHaveBeenCalledWith(session.id, 'fixed_servers')
    expect(JSON.stringify(audits)).not.toContain(CANARY)
    expect(JSON.stringify(warnings)).not.toContain(CANARY)
  })

  it('resolve 抛错也标 proxyBlocked，不改 stored inherit', async () => {
    const store = new MemoryBrowserStore()
    const session = makeSession({ proxy: { mode: 'inherit' } })
    store.insertSession(session)
    const setProxy = vi.fn(async () => undefined)
    const closeAllConnections = vi.fn(async () => undefined)
    const host = {
      electronSessions: new Map([[session.id, { setProxy, closeAllConnections }]]),
      proxyBlocked: new Set<string>(),
      sessionRuntime: { get: () => null },
    }
    const ctx = {
      core: {
        store,
        onAudit: vi.fn(),
        onWarning: vi.fn(),
      },
      proxyResolver: {
        resolve: () => {
          throw new GinkoError('NOT_FOUND', '代理配置不存在')
        },
      },
    }
    await reapplyProxiesOf(host as never, ctx as never)
    expect(host.proxyBlocked.has(session.id)).toBe(true)
    expect(store.getSession(session.id)?.proxy.mode).toBe('inherit')
    expect(setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers',
      proxyRules: PROXY_SINKHOLE_RULES,
      proxyBypassRules: '',
    })
    expect(closeAllConnections).toHaveBeenCalled()
  })
})
