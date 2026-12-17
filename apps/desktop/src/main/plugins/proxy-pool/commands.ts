/**
 * `proxy.profile.*`：元数据 CRUD + 一次性 credential（响应只回 hasCredential）。
 */
import type { Context } from '@ginko/cordis'
import {
  GinkoError,
  SOFTWARE_PROXY_SETTING_KEY,
  assertProxyProfileNotInUse,
  normalizeSoftwareProxy,
  type ProxyProfile,
} from '@ginko/browser-core'
import { emitProxyProfilesChanged, markSessionsUsingProfileBlocked, toProfileSummary } from './profiles'
import { closeSocks5Loopback, syncSocks5Loopback } from './loopback'
import {
  deleteProxyCredential,
  getCachedCredential,
  loadProxyCredential,
  normalizeProxyCredential,
  writeProxyCredential,
} from './vault'
import type { ProxyCredential } from './resolver'

async function persistCredentialFlag(ctx: Context, profileId: string, hasCredential: boolean): Promise<ProxyProfile> {
  return ctx.core.store.updateProxyProfile(profileId, { hasCredential }, ctx.core.clock.now())
}

async function attachCredential(
  ctx: Context,
  profile: ProxyProfile,
  credential: ProxyCredential,
): Promise<ProxyProfile> {
  await writeProxyCredential(ctx.core.store, ctx.core.clock, profile.id, credential)
  try {
    return await persistCredentialFlag(ctx, profile.id, true)
  } catch (error) {
    await deleteProxyCredential(ctx.core.store, profile.id)
    throw error
  }
}

async function clearCredential(ctx: Context, profile: ProxyProfile): Promise<ProxyProfile> {
  const previous = getCachedCredential(profile.id)
  await deleteProxyCredential(ctx.core.store, profile.id)
  try {
    return await persistCredentialFlag(ctx, profile.id, false)
  } catch (error) {
    if (previous !== undefined) {
      await writeProxyCredential(ctx.core.store, ctx.core.clock, profile.id, previous)
    }
    markSessionsUsingProfileBlocked(ctx, profile.id)
    throw error
  }
}

function auditProfile(ctx: Context, type: string, profile: ProxyProfile): void {
  ctx.core.onAudit({ type, profileId: profile.id, hasCredential: profile.hasCredential })
}

export function bindProxyProfileCommands(ctx: Context): void {
  const store = ctx.core.store
  ctx.capabilities.bind('proxy.profile.list', () => ({
    profiles: store.listProxyProfiles().map(toProfileSummary),
  }))
  ctx.capabilities.bind('proxy.profile.create', async (input) => {
    const profile = store.createProxyProfile(
      {
        name: input.name,
        protocol: input.protocol,
        host: input.host,
        port: input.port,
        ...(input.bypassList !== undefined ? { bypassList: input.bypassList } : {}),
      },
      ctx.core.clock.now(),
    )
    try {
      const next =
        input.credential === undefined
          ? profile
          : await attachCredential(ctx, profile, normalizeProxyCredential(input.credential))
      await syncSocks5Loopback(next)
      auditProfile(ctx, 'proxy_profile_created', next)
      emitProxyProfilesChanged(ctx)
      return { profile: toProfileSummary(next) }
    } catch (error) {
      await closeSocks5Loopback(profile.id)
      try {
        await deleteProxyCredential(store, profile.id)
      } catch {
        // 金库回滚失败仍要删行，避免半创建
      }
      try {
        store.deleteProxyProfile(profile.id)
      } catch {
        markSessionsUsingProfileBlocked(ctx, profile.id)
      }
      throw error
    }
  })
  ctx.capabilities.bind('proxy.profile.update', async (input) => {
    const previous = store.getProxyProfile(input.profileId)
    if (previous === null) {
      throw new GinkoError('NOT_FOUND', `代理配置不存在：${input.profileId}`)
    }
    let previousCredential: ProxyCredential | undefined
    if (input.credential !== undefined && previous.hasCredential) {
      previousCredential = getCachedCredential(input.profileId)
      if (previousCredential === undefined) {
        try {
          previousCredential = (await loadProxyCredential(store, input.profileId)) ?? undefined
        } catch {
          previousCredential = undefined
        }
      }
    }
    let profile = store.updateProxyProfile(input.profileId, input.patch, ctx.core.clock.now())
    try {
      if (input.credential === null) {
        profile = await clearCredential(ctx, profile)
      } else if (input.credential !== undefined) {
        profile = await attachCredential(ctx, profile, normalizeProxyCredential(input.credential))
      }
      await syncSocks5Loopback(profile)
    } catch (error) {
      if (input.credential !== undefined) {
        try {
          if (previous.hasCredential && previousCredential !== undefined) {
            await writeProxyCredential(store, ctx.core.clock, input.profileId, previousCredential)
          } else if (!previous.hasCredential) {
            await deleteProxyCredential(store, input.profileId)
          }
        } catch {
          // 金库恢复失败仍回滚元数据并标红
        }
      }
      try {
        store.updateProxyProfile(
          input.profileId,
          {
            name: previous.name,
            protocol: previous.protocol,
            host: previous.host,
            port: previous.port,
            bypassList: previous.bypassList ?? null,
            hasCredential: previous.hasCredential,
          },
          ctx.core.clock.now(),
        )
      } catch {
        // 回滚失败仍标红，避免半更新出口
      }
      markSessionsUsingProfileBlocked(ctx, profile.id)
      throw error
    }
    auditProfile(ctx, 'proxy_profile_updated', profile)
    emitProxyProfilesChanged(ctx)
    return { profile: toProfileSummary(profile) }
  })
  ctx.capabilities.bind('proxy.profile.delete', async (input) => {
    const current = store.getProxyProfile(input.profileId)
    if (current === null) throw new GinkoError('NOT_FOUND', `代理配置不存在：${input.profileId}`)
    const assertNotInUse = (): void =>
      assertProxyProfileNotInUse(
        input.profileId,
        store.listSessions(),
        normalizeSoftwareProxy(store.getSetting(SOFTWARE_PROXY_SETTING_KEY)),
      )
    assertNotInUse()
    let snapshot = getCachedCredential(input.profileId)
    if (snapshot === undefined && current.hasCredential) {
      try {
        snapshot = (await loadProxyCredential(store, input.profileId)) ?? undefined
      } catch {
        snapshot = undefined
      }
    }
    assertNotInUse()
    try {
      await deleteProxyCredential(store, input.profileId)
      assertNotInUse()
      store.deleteProxyProfile(input.profileId)
    } catch (error) {
      if (snapshot !== null && snapshot !== undefined) {
        try {
          await writeProxyCredential(store, ctx.core.clock, input.profileId, snapshot)
          if (current.hasCredential) await persistCredentialFlag(ctx, input.profileId, true)
        } catch {
          // 恢复失败则标红引用会话
        }
      }
      markSessionsUsingProfileBlocked(ctx, input.profileId)
      throw error
    }
    await closeSocks5Loopback(input.profileId)
    ctx.core.onAudit({ type: 'proxy_profile_deleted', profileId: input.profileId, hasCredential: false })
    emitProxyProfilesChanged(ctx)
    return { ok: true as const }
  })
}
