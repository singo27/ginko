/**
 * 分区挂载：有效代理、单一 `will-download` 入口、代理变更全量重算。
 */
import { join } from 'node:path'
import type { Context } from '@ginko/cordis'
import {
  createDefaultSessionPolicy,
  GinkoError,
  newId,
  partitionKeyForSession,
  pickIdentityColor,
  type Session,
} from '@ginko/browser-core'
import type { Session as ElectronSession } from 'electron'
import { runSystemEventFrame } from '../event/cause'
import { logRecord } from '../diagnostics'
import { applyProxySinkhole, PROXY_SINKHOLE, readSpellcheckPreference, toElectronProxy } from './tab-summary'
import type { SessionCreateInputLite, SessionHostService } from './types'

export type ProxySession = {
  setProxy(config: unknown): Promise<unknown>
  closeAllConnections?(): Promise<unknown> | void
  on?(event: string, listener: (...args: never[]) => void): void
}

export type SessionMountHost = SessionHostService & {
  downloadWired: Set<string>
  sessionDataDir: string
  onAuditFn: (event: { type: string; [key: string]: unknown }) => void
}

export function markSessionProxyBlocked(
  host: Pick<SessionHostService, 'proxyBlocked'>,
  ctx: Context,
  sessionId: string,
): void {
  host.proxyBlocked.add(sessionId)
  ctx.core.onAudit({ type: 'session_proxy_blocked', sessionId })
}

export function clearSessionProxyBlocked(host: Pick<SessionHostService, 'proxyBlocked'>, sessionId: string): void {
  host.proxyBlocked.delete(sessionId)
}

function applyWebRtcAfterProxy(host: SessionMountHost, sessionId: string, mode: string): void {
  host.sessionRuntime.get(sessionId)?.applyWebRtcForSession(sessionId, mode)
}

export function requireElectronSessionOf(host: SessionMountHost, sessionId: string): ElectronSession {
  const session = host.electronSessions.get(sessionId)
  if (session === undefined) throw new GinkoError('STAGE_UNAVAILABLE', `分区未挂载：${sessionId}`)
  return session
}

export function wireWillDownloadOf(
  host: SessionMountHost,
  ctx: Context,
  sessionId: string,
  electronSession: ProxySession,
): void {
  if (host.downloadWired.has(sessionId) || typeof electronSession.on !== 'function') return
  host.downloadWired.add(sessionId)
  electronSession.on('will-download', ((_event: unknown, item: import('electron').DownloadItem) => {
    runSystemEventFrame('will-download', { sessionId }, () => {
      ctx.downloadBroker.dispatchWillDownload(sessionId, item)
    })
  }) as never)
}

const mountInFlight = new WeakMap<SessionMountHost, Map<string, Promise<ElectronSession>>>()

type ProxySyncState = {
  epoch: number
  running: Promise<void> | null
  pendingAll: boolean
  pendingSessions: Map<string, { session: Session; ctx: Context }>
  latestCtx: Context | null
}

const proxySyncStates = new WeakMap<SessionMountHost, ProxySyncState>()

function proxySyncOf(host: SessionMountHost): ProxySyncState {
  let state = proxySyncStates.get(host)
  if (state === undefined) {
    state = { epoch: 0, running: null, pendingAll: false, pendingSessions: new Map(), latestCtx: null }
    proxySyncStates.set(host, state)
  }
  return state
}

function isQuitting(ctx: Context): boolean {
  return ctx.core?.quitting === true
}

async function applyEffectiveProxyToSession(
  host: SessionMountHost,
  ctx: Context,
  session: Session,
  target: ProxySession,
): Promise<void> {
  if (isQuitting(ctx)) return
  try {
    const effective = ctx.proxyResolver.resolve(session)
    await target.setProxy(toElectronProxy(effective.config))
    await target.closeAllConnections?.()
    clearSessionProxyBlocked(host, session.id)
    applyWebRtcAfterProxy(host, session.id, effective.config.mode)
  } catch {
    await applyProxySinkhole(target)
    markSessionProxyBlocked(host, ctx, session.id)
    applyWebRtcAfterProxy(host, session.id, 'fixed_servers')
    ctx.core.onWarning('代理重算失败', { sessionId: session.id, reason: 'proxy_blocked' })
  }
}

function drainProxySync(host: SessionMountHost, fallbackCtx: Context): Promise<void> {
  const state = proxySyncOf(host)
  if (state.running !== null) return state.running
  let finished = false
  let loop: Promise<void> | null = null
  loop = (async (): Promise<void> => {
    try {
      while (state.pendingAll || state.pendingSessions.size > 0) {
        if (state.pendingAll) {
          state.pendingAll = false
          state.pendingSessions.clear()
          const activeCtx = state.latestCtx ?? fallbackCtx
          if (isQuitting(activeCtx)) return
          for (const [sessionId, electronSession] of [...host.electronSessions.entries()]) {
            if (isQuitting(activeCtx)) return
            const session = activeCtx.core.store.getSession(sessionId)
            if (session === null) continue
            await applyEffectiveProxyToSession(host, activeCtx, session, electronSession as unknown as ProxySession)
          }
          if (!isQuitting(activeCtx)) activeCtx.windowManager?.broadcastAll?.()
        } else {
          const batch = [...state.pendingSessions.entries()]
          state.pendingSessions.clear()
          for (const [sessionId, item] of batch) {
            if (isQuitting(item.ctx)) return
            const electronSession = host.electronSessions.get(sessionId)
            if (electronSession === undefined) continue
            const latestSession = item.ctx.core.store?.getSession?.(sessionId) ?? item.session
            await applyEffectiveProxyToSession(
              host,
              item.ctx,
              latestSession,
              electronSession as unknown as ProxySession,
            )
          }
          if (!isQuitting(fallbackCtx)) fallbackCtx.windowManager?.broadcastAll?.()
        }
      }
    } finally {
      finished = true
      if (loop !== null && state.running === loop) state.running = null
    }
  })()
  if (!finished) state.running = loop
  return loop
}

function inFlightMapOf(host: SessionMountHost): Map<string, Promise<ElectronSession>> {
  let map = mountInFlight.get(host)
  if (map === undefined) {
    map = new Map()
    mountInFlight.set(host, map)
  }
  return map
}

export async function ensurePartitionOf(
  host: SessionMountHost,
  ctx: Context,
  session: Session,
  options?: { commitBeforePublish?: () => void },
): Promise<ElectronSession> {
  const existing = host.electronSessions.get(session.id)
  if (existing !== undefined) return existing
  const inFlight = inFlightMapOf(host)
  const pending = inFlight.get(session.id)
  if (pending !== undefined) return pending
  const task = (async (): Promise<ElectronSession> => {
    const startedAt = Date.now()
    const proxySync = proxySyncOf(host)
    const mountEpoch = proxySync.epoch
    let mounted: { electronSession: unknown }
    let blocked = false
    try {
      const effective = ctx.proxyResolver.resolve(session)
      mounted = await host.partitions.mount({ ...session, proxy: effective.config })
    } catch (error) {
      blocked = true
      try {
        mounted = await host.partitions.mount({ ...session, proxy: PROXY_SINKHOLE })
      } catch {
        throw error
      }
    }
    // BR-SH2：创建会话时先落库再发布 electronSessions 与 ginko:session/mounted，失败回滚分区登记。
    if (options?.commitBeforePublish !== undefined) {
      try {
        options.commitBeforePublish()
      } catch (error) {
        ;(host.partitions as { unmount?: (id: string) => void }).unmount?.(session.id)
        throw error
      }
    }
    ctx.core.logger?.write(
      logRecord(
        {
          level: 'info',
          subsystem: 'session.partition',
          event: 'partition.mounted',
          msg: '分区挂载完成',
          durationMs: Date.now() - startedAt,
        },
        { sessionId: session.id },
      ),
    )
    const electronSession = mounted.electronSession as unknown as ElectronSession
    const projection = typeof ctx.get === 'function' ? ctx.get('projection') : ctx.projection
    const spellcheckEnabled = readSpellcheckPreference(
      projection?.getPreferences?.() ?? ctx.core?.store?.getSetting?.('preferences'),
    )
    ;(
      electronSession as ElectronSession & { setSpellCheckerEnabled?: (value: boolean) => void }
    ).setSpellCheckerEnabled?.(spellcheckEnabled)
    host.electronSessions.set(session.id, electronSession)
    wireWillDownloadOf(host, ctx, session.id, electronSession as unknown as ProxySession)
    host.tabGuard?.trackSession(electronSession)
    if (blocked) markSessionProxyBlocked(host, ctx, session.id)
    // BR-SH1：挂载期间若发生代理变更，补跑一次序列化重算，避免落盘陈旧代理。
    if (proxySync.epoch !== mountEpoch) {
      proxySync.pendingSessions.set(session.id, { session, ctx })
      await drainProxySync(host, ctx)
    }
    ctx.emit('ginko:session/mounted', session.id, electronSession)
    return electronSession
  })()
  inFlight.set(session.id, task)
  try {
    return await task
  } finally {
    inFlight.delete(session.id)
  }
}

export async function createSessionInternalOf(
  host: SessionMountHost,
  ctx: Context,
  input: SessionCreateInputLite,
): Promise<Session> {
  const now = ctx.core.clock.now()
  const id = newId('ses', now)
  const placeholderPath = join(host.sessionDataDir, 'Partitions', 'session', id)
  const provisional: Session = {
    id,
    name: input.name,
    color: input.color ?? pickIdentityColor(host.sessions.list().map((item) => item.color)),
    platform: 'generic',
    proxy: input.proxy ?? { mode: 'inherit' },
    partitionKey: partitionKeyForSession(id),
    storagePath: placeholderPath,
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: now,
    lastUsedAt: now,
    pinned: false,
    position: 0,
  }
  if (input.accountHint !== undefined) provisional.accountHint = input.accountHint
  if (input.userAgent !== undefined) provisional.userAgent = input.userAgent
  let created: Session | undefined
  await ensurePartitionOf(host, ctx, provisional, {
    commitBeforePublish: () => {
      created = host.sessions.create(
        {
          name: input.name,
          color: provisional.color,
          ...(provisional.accountHint !== undefined ? { accountHint: provisional.accountHint } : {}),
          ...(provisional.userAgent !== undefined ? { userAgent: provisional.userAgent } : {}),
          proxy: provisional.proxy,
          storagePath: host.partitions.getLiveStoragePath(id) ?? provisional.storagePath,
        },
        { id },
      )
    },
  })
  const session = created ?? host.sessions.get(id)
  host.onAuditFn({ type: 'session_created', sessionId: session.id })
  return session
}

export async function reapplyProxiesOf(host: SessionMountHost, ctx: Context): Promise<void> {
  const state = proxySyncOf(host)
  state.epoch += 1
  state.pendingAll = true
  state.latestCtx = ctx
  await drainProxySync(host, ctx)
}
