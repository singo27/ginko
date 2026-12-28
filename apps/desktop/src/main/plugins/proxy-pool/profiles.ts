/**
 * 代理配置投影、引用扫描与变更通知。
 */
import {
  SOFTWARE_PROXY_SETTING_KEY,
  normalizeSoftwareProxy,
  type ProxyProfile,
  type Session,
  type SoftwareProxy,
} from '@ginko/browser-core'
import type { ProxyProfileSummary } from '@ginko/desktop-contracts'
import type { Context } from '../../bedrock/api'
import { applyProxySinkhole } from '../../bedrock/api'

export function toProfileSummary(profile: ProxyProfile): ProxyProfileSummary {
  const summary: ProxyProfileSummary = {
    id: profile.id,
    name: profile.name,
    protocol: profile.protocol,
    host: profile.host,
    port: profile.port,
    hasCredential: profile.hasCredential,
  }
  if (profile.bypassList !== undefined) summary.bypassList = profile.bypassList
  return summary
}

export function emitProxyProfilesChanged(ctx: Context): void {
  ctx.emit('ginko:proxy/profiles-changed')
  ctx.windowManager.broadcastAll()
}

export function sessionUsesProxyProfile(
  session: Pick<Session, 'proxy'>,
  profileId: string,
  software: SoftwareProxy,
): boolean {
  if (session.proxy.mode === 'profile' && session.proxy.profileId === profileId) return true
  return session.proxy.mode === 'inherit' && software.mode === 'profile' && software.profileId === profileId
}

export function markSessionsUsingProfileBlocked(ctx: Context, profileId: string): void {
  const software = normalizeSoftwareProxy(ctx.core.store.getSetting(SOFTWARE_PROXY_SETTING_KEY))
  for (const session of ctx.core.store.listSessions()) {
    if (!sessionUsesProxyProfile(session, profileId, software)) continue
    ctx.sessionHost.proxyBlocked.add(session.id)
    const mounted = ctx.sessionHost.electronSessions.get(session.id) as
      | { setProxy(config: unknown): Promise<unknown>; closeAllConnections?(): Promise<unknown> | void }
      | undefined
    if (mounted !== undefined) void applyProxySinkhole(mounted)
    ctx.core.onAudit({ type: 'session_proxy_blocked', sessionId: session.id, profileId })
  }
  ctx.windowManager.broadcastAll()
}
