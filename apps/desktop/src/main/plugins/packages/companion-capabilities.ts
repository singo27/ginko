/**
 * 声明式只读三原语与伴生 RPA 托管能力绑定（从 `packages/index.ts` 拆出，守 `check:host` ≤350 行门禁）。
 *
 * 权威出处：`docs/design/03-packages/companion-rpa.md` §2–§5、`docs/specs/0033-multi-feed-store-and-peer-companion.md` §3。
 */
import { join } from 'node:path'
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { CommandName, CsrfDecl } from '@ginko/desktop-contracts'
import {
  ensureEphemeralGrantOverlay,
  INVOKE_ACTION_MAX_TIMEOUT_MS,
  issueEphemeralInvokeActionGrant,
} from './companion-control'
import type { CompanionHost } from './companion-host'
import {
  ensureCompanionCollectGrantForBindings,
  filterBindingsByScopes,
  readStoredEntityBindings,
  resolvePeerConsent,
  type PackageTrustModeLookup,
} from './companion-peer'
import { executeDownloadFile } from './download-file'
import { syncPackageEntityBindings } from './entity-bindings'
import { applyIdentityProbeWriteback, executeIdentityProbe, resolveProbeTabForSession } from './identity-probe'
import type { PackageRuntime } from './runtime'
import { executeSignedFetch, runMainWorldFetchTransient, type SignedFetchCaller } from './signed-fetch'

export { ensureCompanionCollectGrantForBindings } from './companion-peer'

export const COMPANION_CAPABILITIES: readonly CommandName[] = [
  'platform_identityProbe',
  'platform_signedFetch',
  'platform_downloadFile',
  'rpa_companion_reportState',
  'rpa_companion_syncBindings',
  'rpa_companion_control',
  'rpa_companion_status',
]

function callerFromClientId(clientId: string): SignedFetchCaller {
  return clientId === 'human' ? { kind: 'human' } : { kind: 'client', clientId }
}

function extractCompanionCallerClientId(invocation: unknown): string | undefined {
  if (typeof invocation !== 'object' || invocation === null) return undefined
  const rec = invocation as { clientId?: unknown; caller?: { kind?: unknown; clientId?: unknown } }
  if (typeof rec.clientId === 'string') return rec.clientId === 'human' ? undefined : rec.clientId
  if (rec.caller?.kind === 'client' && typeof rec.caller.clientId === 'string') return rec.caller.clientId
  return undefined
}

async function readCookieByDecl(ctx: Context, sessionId: string, origin: string, csrf: CsrfDecl): Promise<string> {
  const session = ctx.sessionHost.sessions.get(sessionId)
  const electronSession = await ctx.sessionHost.ensurePartition(session)
  const cookies = await electronSession.cookies.get({ url: origin, name: csrf.name })
  const readable = cookies.find((cookie) => cookie.httpOnly !== true && cookie.value !== '')
  return readable?.value ?? ''
}

async function hasAnyCsrfCookie(ctx: Context, sessionId: string, origins: readonly string[]): Promise<boolean> {
  const session = ctx.sessionHost.sessions.get(sessionId)
  const electronSession = await ctx.sessionHost.ensurePartition(session)
  for (const origin of origins) {
    const cookies = await electronSession.cookies.get({ url: origin })
    if (cookies.some((cookie) => /csrf/i.test(cookie.name) && cookie.value !== '')) {
      return true
    }
  }
  return false
}

export function bindCompanionCapabilities(
  ctx: Context,
  runtime: PackageRuntime,
  companionHost: CompanionHost,
  options: { readonly getPackageTrustMode?: PackageTrustModeLookup } = {},
): void {
  const getPackageTrustMode = options.getPackageTrustMode
  ensureEphemeralGrantOverlay(ctx.core.grants, () => ctx.core.clock.now())
  const runsRoot = (): string => join(ctx.core.paths.userDataDir, 'runs')

  const signedFetchDeps = {
    getRunningPackage: (packageId: string) => runtime.getRunning(packageId),
    resolveTab: (tabId: string) => {
      try {
        const record = ctx.sessionHost.tabs.get(tabId)
        const ownerKind = record.owner === 'human' ? ('human' as const) : ('client' as const)
        const ownerClientId = record.owner === 'human' ? undefined : record.owner.clientId
        return {
          tabId: record.tabId,
          sessionId: record.sessionId,
          owner: ownerKind,
          ...(ownerClientId === undefined ? {} : { ownerClientId }),
          ...(record.lend === undefined ? {} : { lendStatus: record.lend.status, lendClientId: record.lend.clientId }),
        }
      } catch {
        return null
      }
    },
    readCsrfCookie: (sessionId: string, origin: string, csrf: CsrfDecl) =>
      readCookieByDecl(ctx, sessionId, origin, csrf),
    runInMainWorld: async (tabId: string, args: Parameters<typeof runMainWorldFetchTransient>[1]) => {
      const found = ctx.sessionHost.findTab(tabId)
      if (found === null) {
        throw new GinkoError('NOT_FOUND', `标签视图未挂载或已关闭：${tabId}`)
      }
      return runMainWorldFetchTransient(found.runtime.webContentsFor(tabId), args)
    },
    runsRoot,
  }

  ctx.capabilities.bind('platform_signedFetch', async (input, invocation) =>
    executeSignedFetch(signedFetchDeps, input, callerFromClientId(invocation.clientId)),
  )

  ctx.capabilities.bind('platform_downloadFile', async (input, invocation) =>
    executeDownloadFile(
      {
        getRunningPackage: (packageId) => runtime.getRunning(packageId),
        sessionFetch: async (sessionId, url, init) => {
          const session = ctx.sessionHost.sessions.get(sessionId)
          const electronSession = await ctx.sessionHost.ensurePartition(session)
          return electronSession.fetch(url, init)
        },
        anonymousFetch: (url, init) => fetch(url, init),
        runsRoot,
      },
      input,
      callerFromClientId(invocation.clientId),
    ),
  )

  ctx.capabilities.bind('platform_identityProbe', async (input, invocation) =>
    executeIdentityProbe(
      {
        getRunningPackage: (packageId) => runtime.getRunning(packageId),
        resolveProbeTab: (sessionId, caller, explicitTabId) =>
          resolveProbeTabForSession(
            ctx,
            runtime.getRunning(input.packageId)?.manifest.origins ?? [],
            signedFetchDeps.resolveTab,
            sessionId,
            caller,
            explicitTabId,
          ),
        hasCsrfCookie: (sessionId, origins) => hasAnyCsrfCookie(ctx, sessionId, origins),
        invokeSignedFetch: (req, caller) => executeSignedFetch(signedFetchDeps, req, caller),
        now: () => ctx.core.clock.now(),
        withSessionLock: (sessionId, fn) => ctx.sessionHost.sessionLocks.withSessionLock(sessionId, 'identity', fn),
        onProbeResult: (sessionId, probe) => applyIdentityProbeWriteback(ctx, sessionId, input.packageId, probe),
      },
      input,
      callerFromClientId(invocation.clientId),
    ),
  )

  ctx.capabilities.bind('rpa_companion_reportState', async (input, invocation) => {
    const callerClientId = extractCompanionCallerClientId(invocation)
    return companionHost.reportState(callerClientId, input)
  })

  ctx.capabilities.bind('rpa_companion_syncBindings', async (input, invocation) => {
    const callerClientId = extractCompanionCallerClientId(invocation)
    companionHost.verifyCompanionCaller(input.companionId, input.packageId, callerClientId)
    const synced = syncPackageEntityBindings(ctx, input.packageId, input.bindings)
    return { ok: true, synced: synced.length }
  })

  ctx.capabilities.bind('rpa_companion_control', async (input) => {
    const managed = companionHost.getManagedIdentity(input.companionId)
    if (input.action === 'invoke_action') {
      const explicitSessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
      if (explicitSessionId !== '') {
        ctx.sessionHost.sessions.get(explicitSessionId)
        const loaded = managed === undefined ? undefined : runtime.getRunning(managed.packageId)
        if (managed?.clientId === undefined || loaded === undefined) {
          throw new GinkoError('STAGE_UNAVAILABLE', `伴生进程 ${input.companionId} 未就绪，无法签发瞬时只读租约`)
        }
        const ephemeral = issueEphemeralInvokeActionGrant({
          grants: ctx.core.grants,
          nowFn: () => ctx.core.clock.now(),
          clientId: managed.clientId,
          sessionId: explicitSessionId,
          origins: loaded.manifest.origins,
          timeoutMs: INVOKE_ACTION_MAX_TIMEOUT_MS,
        })
        try {
          return await companionHost.sendControl(input, { timeoutMs: INVOKE_ACTION_MAX_TIMEOUT_MS })
        } finally {
          ephemeral.revoke()
        }
      }
      return companionHost.sendControl(input, { timeoutMs: INVOKE_ACTION_MAX_TIMEOUT_MS })
    }
    if (
      input.action === 'update_plan' ||
      input.action === 'run_now' ||
      input.action === 'resume' ||
      input.action === 'sync_bindings'
    ) {
      ensureCompanionCollectGrantForBindings(
        ctx,
        runtime,
        managed?.clientId,
        managed?.packageId,
        undefined,
        true,
        getPackageTrustMode,
      )
    }
    return companionHost.sendControl(input)
  })

  ctx.capabilities.bind('rpa_companion_status', async (input) => ({
    companions: companionHost.snapshot(input.companionId),
  }))

  const syncDownloadPolicies = (): void => {
    const raw = ctx.core.store.getSetting('pkg.downloadPolicies')
    const base = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const next: Record<string, { origins: string[]; allowedHosts: string[] }> = {}
    for (const snap of runtime.snapshot()) {
      const loaded = runtime.getRunning(snap.id)
      if (loaded === undefined) continue
      next[snap.id] = {
        origins: [...loaded.manifest.origins],
        allowedHosts: [...(loaded.manifest.download?.allowedHosts ?? [])],
      }
    }
    if (JSON.stringify(base) !== JSON.stringify(next)) {
      ctx.core.store.setSetting('pkg.downloadPolicies', next, ctx.core.clock.now())
    }
  }
  const syncAllCompanionGrants = (): void => {
    syncDownloadPolicies()
    for (const item of companionHost.snapshot()) {
      const managed = companionHost.getManagedIdentity(item.companionId)
      if (managed !== undefined) {
        ensureCompanionCollectGrantForBindings(
          ctx,
          runtime,
          managed.clientId,
          managed.packageId,
          undefined,
          true,
          getPackageTrustMode,
        )
      }
    }
  }
  const pushSyncBindingsToPeers = (): void => {
    void companionHost.notifyPeerBindingsChanged(undefined, {
      filterPeer: (peerPkgId, targetPkgId) => {
        const consent = resolvePeerConsent(runtime, peerPkgId, getPackageTrustMode)
        return consent !== null && consent.targetPackageId === targetPkgId && consent.shareEntityBindings
      },
      buildPayload: (peerPkgId, targetPkgId) => {
        const consent = resolvePeerConsent(runtime, peerPkgId, getPackageTrustMode)
        if (consent === null || !consent.shareEntityBindings) return undefined
        return {
          targetPackageId: targetPkgId,
          bindings: filterBindingsByScopes(readStoredEntityBindings(ctx, targetPkgId), consent.bindingScopes),
        }
      },
    })
  }
  ctx.on('ginko:packages/changed', syncAllCompanionGrants)
  ctx.on('ginko:packages/bindings-changed', () => {
    syncAllCompanionGrants()
    pushSyncBindingsToPeers()
  })
  ctx.on('ginko:session/deleted', syncAllCompanionGrants)
}
