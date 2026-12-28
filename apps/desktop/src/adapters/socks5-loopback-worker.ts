/**
 * SOCKS5 回环代理独立 `worker_threads` 卸载通道（加载编译产物 `socks5-loopback-worker.cjs`）。
 * 线程异常崩溃时清理失效句柄并通知 `onWorkerCrash`，由上层重建端口并重挂已绑会话代理。
 */
import { Worker } from 'node:worker_threads'
import { GinkoError } from '@ginko/browser-core'
import { resolveWorkerScriptPath } from './workers/resolve-worker'
import {
  SOCKS5_LOOPBACK_HOST,
  loopbackProxyRules,
  sameSocks5Upstream,
  type Socks5LocalAuth,
  type Socks5Upstream,
} from './workers/socks5-protocol'

const DEFAULT_PREAUTH_IDLE_TTL_MS = 15_000
const DEFAULT_RPC_TIMEOUT_MS = 10_000

type WorkerSocks5Handle = {
  readonly profileId: string
  readonly localHost: typeof SOCKS5_LOOPBACK_HOST
  readonly localPort: number
  readonly localAuth: Socks5LocalAuth
  readonly proxyRules: string
  readonly listening: boolean
  close(): Promise<void>
}

type WorkerSocks5Registry = {
  ensure(profileId: string, upstream: Socks5Upstream): Promise<WorkerSocks5Handle>
  get(profileId: string): WorkerSocks5Handle | undefined
  close(profileId: string): Promise<void>
  closeAll(): Promise<void>
}

type WorkerSocks5Options = {
  preauthPoolSize?: number
  preauthIdleTtlMs?: number
  rpcTimeoutMs?: number
  onWorkerCrash?: (profileIds: readonly string[], reason: string) => void
}

function failListen(profileId: string, cause?: unknown): never {
  const reason = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : 'listen_failed'
  throw new GinkoError('STAGE_UNAVAILABLE', 'SOCKS5 loopback 监听失败', {
    reason: 'socks5_loopback_listen_failed',
    profileId,
    cause: reason.slice(0, 80),
  })
}

type WorkerRpcReply = {
  localPort?: number
  localAuth?: Socks5LocalAuth
}

type WorkerRpcPending = {
  resolve: (msg: WorkerRpcReply) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

type CachedWorkerHandle = {
  upstream: Socks5Upstream
  listening: boolean
  handle: WorkerSocks5Handle
}

type WorkerSession = {
  readonly worker: Worker
  readonly pending: Map<number, WorkerRpcPending>
  readonly cached: Map<string, CachedWorkerHandle>
  closed: boolean
}

export function createWorkerSocks5LoopbackRegistry(options?: WorkerSocks5Options): WorkerSocks5Registry {
  const poolSize = Math.max(0, Math.floor(options?.preauthPoolSize ?? 0))
  const poolTtlMs = Math.max(500, Math.floor(options?.preauthIdleTtlMs ?? DEFAULT_PREAUTH_IDLE_TTL_MS))
  const rpcTimeoutMs = Math.max(200, Math.floor(options?.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS))
  const tails = new Map<string, Promise<unknown>>()
  let session: WorkerSession | null = null
  let nextRpcId = 1

  const invalidateSession = (target: WorkerSession, reason: string, unexpected: boolean): void => {
    const wasOpen = !target.closed
    const activeProfiles = [...target.cached.keys()]
    target.closed = true
    if (session === target) session = null
    for (const item of target.cached.values()) item.listening = false
    target.cached.clear()
    const error = new Error(reason)
    for (const req of target.pending.values()) {
      clearTimeout(req.timer)
      req.reject(error)
    }
    target.pending.clear()
    if (unexpected && wasOpen && activeProfiles.length > 0) {
      try {
        options?.onWorkerCrash?.(activeProfiles, reason)
      } catch {
        // 上层回调异常不破坏 worker 清理
      }
    }
  }

  const ensureSession = (): WorkerSession => {
    if (session !== null && !session.closed) return session
    const workerPath = resolveWorkerScriptPath('socks5-loopback-worker', 'socks5-loopback.worker.ts')
    const created = new Worker(workerPath)
    created.unref()
    const nextSession: WorkerSession = {
      worker: created,
      pending: new Map(),
      cached: new Map(),
      closed: false,
    }
    created.on(
      'message',
      (msg: { id?: number; ok?: boolean; localPort?: number; localAuth?: Socks5LocalAuth; error?: string }) => {
        const id = msg?.id
        if (typeof id !== 'number') return
        const req = nextSession.pending.get(id)
        if (req === undefined) return
        clearTimeout(req.timer)
        nextSession.pending.delete(id)
        if (msg.ok === true) {
          req.resolve(msg)
        } else {
          req.reject(new Error(msg.error ?? 'socks5_worker_rpc_failed'))
        }
      },
    )
    created.on('error', (error: unknown) => {
      invalidateSession(nextSession, error instanceof Error ? error.message : String(error), true)
    })
    created.on('exit', (code) => {
      if (nextSession.closed && nextSession.pending.size === 0 && nextSession.cached.size === 0) return
      invalidateSession(nextSession, `socks5_worker_exited_${code}`, true)
    })
    session = nextSession
    return nextSession
  }

  const rpcOn = (target: WorkerSession, payload: Record<string, unknown>): Promise<WorkerRpcReply> => {
    if (target.closed) return Promise.reject(new Error('socks5_worker_closed'))
    const id = nextRpcId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!target.pending.delete(id)) return
        reject(new Error('socks5_worker_rpc_timeout'))
      }, rpcTimeoutMs)
      timer.unref?.()
      target.pending.set(id, { resolve, reject, timer })
      try {
        target.worker.postMessage({ id, ...payload })
      } catch (error) {
        clearTimeout(timer)
        target.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  const exclusive = async <T>(profileId: string, work: () => Promise<T>): Promise<T> => {
    const prev = tails.get(profileId) ?? Promise.resolve()
    const next = prev.then(work, work)
    const tracked = next
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (tails.get(profileId) === tracked) tails.delete(profileId)
      })
    tails.set(profileId, tracked)
    return next
  }

  const closeOnSession = async (target: WorkerSession | null, profileId: string): Promise<void> => {
    if (target === null) return
    const entry = target.cached.get(profileId)
    if (entry !== undefined) {
      entry.listening = false
      target.cached.delete(profileId)
    }
    if (target.closed) return
    await rpcOn(target, { type: 'close', profileId }).catch(() => undefined)
  }

  return {
    get(profileId) {
      const entry = session?.cached.get(profileId)
      return entry?.listening === true ? entry.handle : undefined
    },
    async close(profileId) {
      await exclusive(profileId, () => closeOnSession(session, profileId))
    },
    async closeAll() {
      const active = session
      if (active === null) return
      session = null
      active.closed = true
      for (const item of active.cached.values()) item.listening = false
      active.cached.clear()
      try {
        const id = nextRpcId++
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            active.pending.delete(id)
            resolve()
          }, 600)
          timer.unref?.()
          active.pending.set(id, {
            resolve: () => {
              clearTimeout(timer)
              resolve()
            },
            reject: () => {
              clearTimeout(timer)
              resolve()
            },
            timer,
          })
          try {
            active.worker.postMessage({ id, type: 'closeAll' })
          } catch {
            clearTimeout(timer)
            active.pending.delete(id)
            resolve()
          }
        })
      } catch {
        // 忽略退出期关闭错误
      }
      invalidateSession(active, 'socks5_worker_closed', false)
      await active.worker.terminate().catch(() => undefined)
    },
    async ensure(profileId, upstream) {
      return exclusive(profileId, async () => {
        const target = ensureSession()
        const existing = target.cached.get(profileId)
        if (existing !== undefined && existing.listening && sameSocks5Upstream(existing.upstream, upstream)) {
          return existing.handle
        }
        if (existing !== undefined) {
          existing.listening = false
          target.cached.delete(profileId)
        }
        let localPort: number
        let localAuth: Socks5LocalAuth
        try {
          const res = await rpcOn(target, { type: 'ensure', profileId, upstream, poolSize, poolTtlMs })
          if (target.closed || session !== target) {
            throw new Error('socks5_worker_closed')
          }
          if (typeof res.localPort !== 'number' || res.localPort <= 0) {
            throw new Error('listen_failed')
          }
          if (
            res.localAuth === undefined ||
            typeof res.localAuth.username !== 'string' ||
            res.localAuth.username === '' ||
            typeof res.localAuth.password !== 'string' ||
            res.localAuth.password === ''
          ) {
            throw new Error('local_auth_missing')
          }
          localPort = res.localPort
          localAuth = { username: res.localAuth.username, password: res.localAuth.password }
        } catch (error) {
          failListen(profileId, error)
        }
        const entry: CachedWorkerHandle = {
          upstream: { ...upstream },
          listening: true,
          handle: {
            profileId,
            localHost: SOCKS5_LOOPBACK_HOST,
            localPort,
            localAuth,
            proxyRules: loopbackProxyRules(localPort),
            get listening() {
              return entry.listening
            },
            close: () => exclusive(profileId, () => closeOnSession(target, profileId)),
          },
        }
        target.cached.set(profileId, entry)
        return entry.handle
      })
    },
  }
}
