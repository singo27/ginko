/**
 * 带账密 SOCKS5 的主进程纯协议 loopback（0014 D）：
 * 共享协议实现收口在 `./workers/socks5-protocol.ts`，默认卸载至编译期独立工作线程。
 */
import { GinkoError } from '@ginko/browser-core'
import { createWorkerSocks5LoopbackRegistry } from './socks5-loopback-worker'
import {
  SOCKS5_LOOPBACK_HOST,
  closeSocks5LoopbackServer,
  generateSocks5LocalAuth,
  isLoopbackAddress,
  loopbackProxyRules,
  sameSocks5Upstream,
  startSocks5LoopbackServer,
  type LiveSocks5Server,
  type Socks5LocalAuth,
  type Socks5Upstream,
} from './workers/socks5-protocol'

export {
  SOCKS5_LOOPBACK_HOST,
  generateSocks5LocalAuth,
  isLoopbackAddress,
  loopbackProxyRules,
  type Socks5LocalAuth,
  type Socks5Upstream,
}

const DEFAULT_PREAUTH_IDLE_TTL_MS = 15_000

export type Socks5LoopbackOptions = {
  /** 每个活跃 profile 预保持的已完成 RFC 1929 认证热连接数（默认 0，生产连接池传 2）。 */
  preauthPoolSize?: number
  /** 预认证空闲连接最大存活毫秒数（默认 15_000ms）。 */
  preauthIdleTtlMs?: number
  /** 是否卸载至独立 `worker_threads` 线程运行（默认 `true`）。 */
  offloadToWorker?: boolean
  /** worker 异常崩溃退出回调（通知上层重建并重挂已绑会话代理，避免永久指向死端口）。 */
  onWorkerCrash?: (profileIds: readonly string[], reason: string) => void
}

export type Socks5LoopbackHandle = {
  readonly profileId: string
  readonly localHost: typeof SOCKS5_LOOPBACK_HOST
  readonly localPort: number
  /** 本机回环端口的高熵随机 RFC 1929 凭据（供 `app.on('login')` 自动回填，绝不写入 `proxyRules`）。 */
  readonly localAuth: Socks5LocalAuth
  /** Chromium `proxyRules`：仅 `http://127.0.0.1:<port>`（本机 407 Basic 鉴权入口），不含任何 userinfo。 */
  readonly proxyRules: string
  readonly listening: boolean
  close(): Promise<void>
}

export type Socks5LoopbackRegistry = {
  ensure(profileId: string, upstream: Socks5Upstream): Promise<Socks5LoopbackHandle>
  get(profileId: string): Socks5LoopbackHandle | undefined
  close(profileId: string): Promise<void>
  closeAll(): Promise<void>
}

function failListen(profileId: string, cause?: unknown): never {
  const reason = cause instanceof Error ? cause.message : 'listen_failed'
  throw new GinkoError('STAGE_UNAVAILABLE', 'SOCKS5 loopback 监听失败', {
    reason: 'socks5_loopback_listen_failed',
    profileId,
    cause: reason.slice(0, 80),
  })
}

export function createSocks5LoopbackRegistry(options?: Socks5LoopbackOptions): Socks5LoopbackRegistry {
  if (options?.offloadToWorker !== false) {
    return createWorkerSocks5LoopbackRegistry(options)
  }
  return createInProcessSocks5LoopbackRegistry(options)
}

export function createInProcessSocks5LoopbackRegistry(options?: Socks5LoopbackOptions): Socks5LoopbackRegistry {
  const poolSize = Math.max(0, Math.floor(options?.preauthPoolSize ?? 0))
  const poolTtlMs = Math.max(500, Math.floor(options?.preauthIdleTtlMs ?? DEFAULT_PREAUTH_IDLE_TTL_MS))
  const live = new Map<string, { server: LiveSocks5Server; handle: Socks5LoopbackHandle }>()
  const tails = new Map<string, Promise<unknown>>()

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

  const closeUnlocked = async (profileId: string): Promise<void> => {
    const entry = live.get(profileId)
    if (entry === undefined) return
    live.delete(profileId)
    await closeSocks5LoopbackServer(entry.server)
  }

  return {
    get(profileId) {
      const entry = live.get(profileId)
      return entry?.handle.listening === true ? entry.handle : undefined
    },
    async close(profileId) {
      await exclusive(profileId, () => closeUnlocked(profileId))
    },
    async closeAll() {
      const ids = new Set([...live.keys(), ...tails.keys()])
      await Promise.all([...ids].map((id) => exclusive(id, () => closeUnlocked(id))))
    },
    async ensure(profileId, upstream) {
      return exclusive(profileId, async () => {
        const existing = live.get(profileId)
        if (
          existing !== undefined &&
          existing.handle.listening &&
          sameSocks5Upstream(existing.server.upstream, upstream)
        ) {
          return existing.handle
        }
        if (existing !== undefined) await closeUnlocked(profileId)
        let started: LiveSocks5Server
        try {
          started = await startSocks5LoopbackServer(upstream, poolSize, poolTtlMs)
        } catch (error) {
          failListen(profileId, error)
        }
        const handle: Socks5LoopbackHandle = {
          profileId,
          localHost: SOCKS5_LOOPBACK_HOST,
          localPort: started.localPort,
          localAuth: started.localAuth,
          proxyRules: loopbackProxyRules(started.localPort),
          get listening() {
            return started.server.listening
          },
          close: () => exclusive(profileId, () => closeUnlocked(profileId)),
        }
        live.set(profileId, { server: started, handle })
        return handle
      })
    },
  }
}
