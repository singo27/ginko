/**
 * 声明式只读三原语与伴生 RPA 托管能力绑定（从 `packages/index.ts` 拆出，守 `check:host` ≤350 行门禁）。
 *
 * 权威出处：`docs/design/03-packages/companion-rpa.md` §2–§5。
 */
import { join } from 'node:path'
import type { Context } from '@ginko/cordis'
import { GinkoError } from '@ginko/browser-core'
import { COMPANION_COLLECT_CAPABILITIES } from '@ginko/control-plane'
import type { CommandName, CsrfDecl } from '@ginko/contracts'
import type { CompanionHost } from './companion-host'
import { executeDownloadFile } from './download-file'
import { readPackageEntityBindings, syncPackageEntityBindings } from './entity-bindings'
import { applyIdentityProbeWriteback, executeIdentityProbe, resolveProbeTabForSession } from './identity-probe'
import type { PackageRuntime } from './runtime'
import { executeSignedFetch, runMainWorldFetchTransient, type SignedFetchCaller } from './signed-fetch'

export const COMPANION_CAPABILITIES: readonly CommandName[] = [
  'platform.identityProbe',
  'platform.signedFetch',
  'platform.downloadFile',
  'rpa.companion.reportState',
  'rpa.companion.syncBindings',
  'rpa.companion.control',
  'rpa.companion.status',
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

type StoredEntityBinding = {
  readonly entityRef: string
  readonly sessionIds: readonly string[]
}

function sessionStillExists(ctx: Context, sessionId: string): boolean {
  try {
    ctx.sessionHost.sessions.get(sessionId)
    return true
  } catch {
    return false
  }
}

function readStoredEntityBindings(ctx: Context, packageId: string, entityRefFilter?: string): StoredEntityBinding[] {
  const records = readPackageEntityBindings(ctx, packageId)
  const result: StoredEntityBinding[] = []
  for (const rec of records) {
    if (entityRefFilter !== undefined && entityRefFilter !== '' && rec.entityRef !== entityRefFilter) continue
    const liveSids = rec.sessionIds.filter((sid) => sessionStillExists(ctx, sid))
    if (liveSids.length === 0) continue
    result.push({ entityRef: rec.entityRef, sessionIds: liveSids })
  }
  return result
}

function isCollectGrant(capabilities: readonly string[]): boolean {
  for (const cap of COMPANION_COLLECT_CAPABILITIES) {
    if (!capabilities.includes(cap)) return false
  }
  return true
}

function sameStringSet(actual: readonly string[], expected: ReadonlySet<string>): boolean {
  const actualSet = new Set(actual)
  if (actualSet.size !== expected.size) return false
  for (const value of expected) {
    if (!actualSet.has(value)) return false
  }
  return true
}

/**
 * 为已托管伴生进程按已绑定实体补齐/对账最小采集 Grant（显式主会话 ∪ 关联附加会话 / origins / entities，零通配）。
 */
export function ensureCompanionCollectGrantForBindings(
  ctx: Context,
  runtime: PackageRuntime,
  clientId: string | undefined,
  packageId: string | undefined,
  explicit?: { readonly entityRef?: string; readonly sessionId?: string },
  reconcile = false,
): void {
  if (clientId === undefined || clientId === '' || packageId === undefined || packageId === '') return
  const loaded = runtime.getRunning(packageId)
  if (loaded === undefined || loaded.manifest.origins.length === 0) return

  const allowedOrigins = [
    ...new Set([
      ...loaded.manifest.origins,
      ...(loaded.manifest.download?.allowedHosts ?? []).map((host) => `https://${host.trim().toLowerCase()}`),
    ]),
  ]

  const bindings = readStoredEntityBindings(ctx, packageId, reconcile ? undefined : explicit?.entityRef)
  const sessions = new Set<string>()
  const entities = new Set<string>()
  for (const b of bindings) {
    for (const sid of b.sessionIds) sessions.add(sid)
    entities.add(b.entityRef)
  }
  if (
    explicit?.entityRef !== undefined &&
    explicit.entityRef.trim() !== '' &&
    explicit.sessionId !== undefined &&
    explicit.sessionId.trim() !== ''
  ) {
    entities.add(explicit.entityRef.trim())
    sessions.add(explicit.sessionId.trim())
  }

  const existingGrants = ctx.core.grants.listForClient(clientId)
  const expectedOrigins = new Set(allowedOrigins.map((origin) => origin.toLowerCase()))
  const collectGrants = existingGrants.filter((grant) => isCollectGrant(grant.capabilities))
  if (reconcile) {
    const first = collectGrants[0]
    const exactMatch =
      sessions.size > 0 &&
      entities.size > 0 &&
      collectGrants.length === 1 &&
      first !== undefined &&
      first.scope.origins !== 'all' &&
      sameStringSet(first.scope.origins, expectedOrigins) &&
      sameStringSet(first.scope.sessions, sessions) &&
      sameStringSet(first.scope.entities, entities)
    if (exactMatch) return
    for (const stale of collectGrants) {
      try {
        ctx.core.grants.revoke(stale.id)
      } catch {
        // 已吊销忽略
      }
    }
    if (sessions.size === 0 || entities.size === 0) return
  } else {
    if (sessions.size === 0 || entities.size === 0) return
    const alreadyCovered = collectGrants.some(
      (grant) =>
        grant.scope.origins !== 'all' &&
        [...expectedOrigins].every((origin) => grant.scope.origins.includes(origin)) &&
        [...sessions].every((sid) => grant.scope.sessions.includes(sid)) &&
        [...entities].every((ref) => grant.scope.entities.includes(ref)),
    )
    if (alreadyCovered) return
  }

  ctx.core.grants.createCompanionCollectGrant({
    clientId,
    sessions: [...sessions],
    origins: allowedOrigins,
    entities: [...entities],
    expiresAt: null,
  })
}

export function bindCompanionCapabilities(ctx: Context, runtime: PackageRuntime, companionHost: CompanionHost): void {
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

  ctx.capabilities.bind('platform.signedFetch', async (input, invocation) =>
    executeSignedFetch(signedFetchDeps, input, callerFromClientId(invocation.clientId)),
  )

  ctx.capabilities.bind('platform.downloadFile', async (input, invocation) =>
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

  ctx.capabilities.bind('platform.identityProbe', async (input, invocation) =>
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

  ctx.capabilities.bind('rpa.companion.reportState', async (input, invocation) => {
    const callerClientId = extractCompanionCallerClientId(invocation)
    return companionHost.reportState(callerClientId, input)
  })

  ctx.capabilities.bind('rpa.companion.syncBindings', async (input, invocation) => {
    const callerClientId = extractCompanionCallerClientId(invocation)
    companionHost.verifyCompanionCaller(input.companionId, input.packageId, callerClientId)
    const synced = syncPackageEntityBindings(ctx, input.packageId, input.bindings)
    return { ok: true, synced: synced.length }
  })

  ctx.capabilities.bind('rpa.companion.control', async (input) => {
    if (input.action === 'update_plan' || input.action === 'run_now' || input.action === 'resume') {
      const managed = companionHost.getManagedIdentity(input.companionId)
      ensureCompanionCollectGrantForBindings(ctx, runtime, managed?.clientId, managed?.packageId, undefined, true)
    }
    return companionHost.sendControl(input)
  })

  ctx.capabilities.bind('rpa.companion.status', async (input) => ({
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
        ensureCompanionCollectGrantForBindings(ctx, runtime, managed.clientId, managed.packageId, undefined, true)
      }
    }
  }
  ctx.on('ginko:packages/changed', syncDownloadPolicies)
  ctx.on('ginko:packages/bindings-changed', syncAllCompanionGrants)
  ctx.on('ginko:session/deleted', syncAllCompanionGrants)
}
