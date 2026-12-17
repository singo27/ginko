/**
 * 带账密 SOCKS5 的主进程纯协议 loopback（0014 D）。
 *
 * Chromium 不支持 RFC 1929：本地不要求账密，秘密是 `127.0.0.1` + 仅该 profile
 * 持有的 ephemeral 端口，并拒绝非本机 peer。上游才走 SOCKS5h + RFC 1929。
 * 零第三方 native；禁止 `dns.lookup` 目的主机；禁止把上游账密写进 proxyRules。
 */
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { GinkoError } from '@ginko/browser-core'
import { createWorkerSocks5LoopbackRegistry } from './socks5-loopback-worker'

export const SOCKS5_LOOPBACK_HOST = '127.0.0.1' as const
const HANDSHAKE_TIMEOUT_MS = 8_000
const DEFAULT_PREAUTH_IDLE_TTL_MS = 15_000
const METHOD_NO_AUTH = 0x00
const METHOD_USERPASS = 0x02
const ATYP_IPV4 = 0x01
const ATYP_DOMAIN = 0x03
const ATYP_IPV6 = 0x04

export type Socks5LoopbackOptions = {
  /** 每个活跃 profile 预保持的已完成 RFC 1929 认证热连接数（默认 0，生产连接池传 2）。 */
  preauthPoolSize?: number
  /** 预认证空闲连接最大存活毫秒数（默认 15_000ms）。 */
  preauthIdleTtlMs?: number
  /** 是否卸载至独立 `worker_threads` 线程运行（默认 `true`，见 `docs/design/01-browser/session-model.md` §3.1）。 */
  offloadToWorker?: boolean
}

export type Socks5Upstream = {
  host: string
  port: number
  username: string
  password: string
}

export type Socks5LoopbackHandle = {
  readonly profileId: string
  readonly localHost: typeof SOCKS5_LOOPBACK_HOST
  readonly localPort: number
  /** Chromium `proxyRules`：仅 `socks5://127.0.0.1:<port>`，不含任何 userinfo。 */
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

export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined || address === '') return false
  if (address.startsWith('::ffff:')) return isLoopbackAddress(address.slice(7))
  if (address === '::1' || address === 'localhost') return true
  const parts = address.split('.')
  if (parts.length !== 4 || parts[0] !== '127') return false
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false
    const value = Number(part)
    return value >= 0 && value <= 255
  })
}

export function loopbackProxyRules(port: number): string {
  return `socks5://${SOCKS5_LOOPBACK_HOST}:${port}`
}

function sameUpstream(a: Socks5Upstream, b: Socks5Upstream): boolean {
  return a.host === b.host && a.port === b.port && a.username === b.username && a.password === b.password
}

function failListen(profileId: string, cause?: unknown): never {
  const reason = cause instanceof Error ? cause.message : 'listen_failed'
  throw new GinkoError('STAGE_UNAVAILABLE', 'SOCKS5 loopback 监听失败', {
    reason: 'socks5_loopback_listen_failed',
    profileId,
    cause: reason.slice(0, 80),
  })
}

class ByteReader {
  #chunks: Buffer[] = []
  #headOffset = 0
  #totalBytes = 0
  #wait: { n: number; ok: (chunk: Buffer) => void; err: (error: Error) => void } | null = null
  readonly leftover = (): Buffer => {
    if (this.#totalBytes === 0) return Buffer.alloc(0)
    const out = this.#consume(this.#totalBytes)
    return out
  }
  readonly detach: () => void

  constructor(socket: Socket, timeoutMs: number) {
    const onData = (chunk: Buffer) => {
      if (chunk.length === 0) return
      this.#chunks.push(chunk)
      this.#totalBytes += chunk.length
      this.#flush()
    }
    const onFail = (error?: Error) => {
      this.#wait?.err(error ?? new Error('socket_closed'))
      this.#wait = null
    }
    const timer = setTimeout(() => {
      onFail(new Error('socks_handshake_timeout'))
      socket.destroy()
    }, timeoutMs)
    timer.unref?.()
    const onClose = () => onFail()
    socket.on('data', onData)
    socket.on('error', onFail)
    socket.on('close', onClose)
    this.detach = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onFail)
      socket.off('close', onClose)
    }
  }

  read(n: number): Promise<Buffer> {
    return new Promise((ok, err) => {
      this.#wait = { n, ok, err }
      this.#flush()
    })
  }

  #consume(n: number): Buffer {
    const first = this.#chunks[0]!
    const availableInFirst = first.length - this.#headOffset
    if (availableInFirst >= n) {
      const slice = first.subarray(this.#headOffset, this.#headOffset + n)
      this.#headOffset += n
      this.#totalBytes -= n
      if (this.#headOffset === first.length) {
        this.#chunks.shift()
        this.#headOffset = 0
      }
      return slice
    }
    const merged = Buffer.allocUnsafe(n)
    let copied = 0
    while (copied < n) {
      const head = this.#chunks[0]!
      const take = Math.min(head.length - this.#headOffset, n - copied)
      head.copy(merged, copied, this.#headOffset, this.#headOffset + take)
      copied += take
      this.#headOffset += take
      this.#totalBytes -= take
      if (this.#headOffset === head.length) {
        this.#chunks.shift()
        this.#headOffset = 0
      }
    }
    return merged
  }

  #flush(): void {
    if (this.#wait === null || this.#totalBytes < this.#wait.n) return
    const n = this.#wait.n
    const out = this.#consume(n)
    const { ok } = this.#wait
    this.#wait = null
    ok(out)
  }
}

function socksReply(rep: number): Buffer {
  return Buffer.from([0x05, rep, 0x00, ATYP_IPV4, 0, 0, 0, 0, 0, 0])
}

async function readSocksAddr(reader: ByteReader, atyp: number): Promise<Buffer> {
  if (atyp === ATYP_IPV4) return reader.read(6)
  if (atyp === ATYP_IPV6) return reader.read(18)
  if (atyp === ATYP_DOMAIN) {
    const len = await reader.read(1)
    return Buffer.concat([len, await reader.read(len[0]! + 2)])
  }
  throw new Error('bad_atyp')
}

function encodeUserPass(username: string, password: string): Buffer {
  const user = Buffer.from(username, 'utf8')
  const pass = Buffer.from(password, 'utf8')
  if (user.length > 255 || pass.length > 255) throw new Error('credential_too_long')
  return Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass])
}

function pipeSockets(left: Socket, right: Socket, leftRest: Buffer, rightRest: Buffer): void {
  const tear = () => {
    if (!left.destroyed) left.destroy()
    if (!right.destroyed) right.destroy()
  }
  left.on('error', tear)
  right.on('error', tear)
  // BR-S5-1：任一端彻底关闭（含 closeServer 销毁客户端 socket）时同步拆毁对端，杜绝上游 TCP 泄漏。
  left.on('close', tear)
  right.on('close', tear)
  if (leftRest.length > 0) left.unshift(leftRest)
  if (rightRest.length > 0) right.unshift(rightRest)
  left.pipe(right)
  right.pipe(left)
}

async function connectUpstream(upstream: Socks5Upstream): Promise<Socket> {
  return await new Promise<Socket>((resolve, reject) => {
    const socket = createConnection({ host: upstream.host, port: upstream.port })
    socket.setNoDelay(true)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('upstream_timeout'))
    }, HANDSHAKE_TIMEOUT_MS)
    timer.unref?.()
    socket.once('connect', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

type PreAuthedUpstream = {
  socket: Socket
  disposeIdle: () => void
}

/** 完成上游 TCP 建连 + SOCKS5 方法协商 + RFC 1929 账密校验前两步（不含目的地址 CONNECT）。 */
async function authenticateUpstream(upstream: Socks5Upstream): Promise<{ socket: Socket; reader: ByteReader }> {
  const socket = await connectUpstream(upstream)
  const reader = new ByteReader(socket, HANDSHAKE_TIMEOUT_MS)
  try {
    socket.write(Buffer.from([0x05, 1, METHOD_USERPASS]))
    const method = await reader.read(2)
    if (method[0] !== 0x05 || method[1] !== METHOD_USERPASS) throw new Error('upstream_auth_required')
    socket.write(encodeUserPass(upstream.username, upstream.password))
    const auth = await reader.read(2)
    if (auth[0] !== 0x01 || auth[1] !== 0x00) throw new Error('upstream_auth_failed')
    return { socket, reader }
  } catch (error) {
    reader.detach()
    socket.destroy()
    throw error
  }
}

async function sendConnectOnAuthed(
  authed: { socket: Socket; reader: ByteReader },
  request: Buffer,
): Promise<{ socket: Socket; reader: ByteReader; reply: Buffer }> {
  try {
    authed.socket.write(request)
    const head = await authed.reader.read(4)
    if (head[0] !== 0x05) throw new Error('upstream_bad_reply')
    const addr = await readSocksAddr(authed.reader, head[3]!)
    return { socket: authed.socket, reader: authed.reader, reply: Buffer.concat([head, addr]) }
  } catch (error) {
    authed.reader.detach()
    authed.socket.destroy()
    throw error
  }
}

async function handshakeUpstream(
  upstream: Socks5Upstream,
  request: Buffer,
): Promise<{ socket: Socket; reader: ByteReader; reply: Buffer }> {
  const authed = await authenticateUpstream(upstream)
  return sendConnectOnAuthed(authed, request)
}

class PreAuthPool {
  readonly #upstream: Socks5Upstream
  readonly #capacity: number
  readonly #ttlMs: number
  readonly #idle: PreAuthedUpstream[] = []
  #inflight = 0
  #closed = false

  constructor(upstream: Socks5Upstream, capacity: number, ttlMs: number) {
    this.#upstream = upstream
    this.#capacity = Math.max(0, Math.floor(capacity))
    this.#ttlMs = Math.max(500, Math.floor(ttlMs))
  }

  take(): { socket: Socket; reader: ByteReader } | null {
    while (this.#idle.length > 0) {
      const item = this.#idle.shift()!
      item.disposeIdle()
      if (!item.socket.destroyed && item.socket.readable && item.socket.writable) {
        return { socket: item.socket, reader: new ByteReader(item.socket, HANDSHAKE_TIMEOUT_MS) }
      }
      item.socket.destroy()
    }
    return null
  }

  replenish(): void {
    if (this.#closed || this.#capacity <= 0) return
    while (this.#idle.length + this.#inflight < this.#capacity) {
      this.#inflight += 1
      void authenticateUpstream(this.#upstream)
        .then(({ socket, reader }) => {
          this.#inflight -= 1
          const extra = reader.leftover()
          reader.detach()
          if (this.#closed || extra.length > 0 || this.#idle.length >= this.#capacity || socket.destroyed) {
            socket.destroy()
            return
          }
          const evict = () => {
            const idx = this.#idle.indexOf(entry)
            if (idx >= 0) this.#idle.splice(idx, 1)
            entry.disposeIdle()
            socket.destroy()
          }
          const timer = setTimeout(evict, this.#ttlMs)
          timer.unref?.()
          const entry: PreAuthedUpstream = {
            socket,
            disposeIdle: () => {
              clearTimeout(timer)
              socket.off('close', evict)
              socket.off('error', evict)
              socket.off('end', evict)
            },
          }
          socket.on('close', evict)
          socket.on('error', evict)
          socket.on('end', evict)
          this.#idle.push(entry)
        })
        .catch(() => {
          this.#inflight -= 1
        })
    }
  }

  close(): void {
    this.#closed = true
    while (this.#idle.length > 0) {
      const item = this.#idle.shift()!
      item.disposeIdle()
      item.socket.destroy()
    }
  }
}

async function serveClient(client: Socket, upstream: Socks5Upstream, pool: PreAuthPool): Promise<void> {
  if (!isLoopbackAddress(client.remoteAddress)) {
    client.destroy()
    return
  }
  client.setNoDelay(true)
  const reader = new ByteReader(client, HANDSHAKE_TIMEOUT_MS)
  let remote: { socket: Socket; reader: ByteReader } | undefined
  let replied = false
  try {
    const hello = await reader.read(2)
    if (hello[0] !== 0x05) throw new Error('bad_ver')
    const methods = await reader.read(hello[1]!)
    if (!methods.includes(METHOD_NO_AUTH)) throw new Error('no_anonymous_method')
    client.write(Buffer.from([0x05, METHOD_NO_AUTH]))
    const reqHead = await reader.read(4)
    if (reqHead[0] !== 0x05) throw new Error('bad_ver')
    const reqAddr = await readSocksAddr(reader, reqHead[3]!)
    if (reqHead[1] !== 0x01) {
      client.write(socksReply(0x07))
      replied = true
      throw new Error('cmd_unsupported')
    }
    const request = Buffer.concat([reqHead, reqAddr])
    let authed: { socket: Socket; reader: ByteReader; reply: Buffer }
    const warm = pool.take()
    if (warm !== null) {
      try {
        authed = await sendConnectOnAuthed(warm, request)
      } catch {
        // 预认证空闲连接已失效时透明回退全新握手
        authed = await handshakeUpstream(upstream, request)
      }
    } else {
      authed = await handshakeUpstream(upstream, request)
    }
    pool.replenish()
    remote = authed
    client.write(authed.reply[1] === 0x00 ? authed.reply : socksReply(authed.reply[1]!))
    replied = true
    if (authed.reply[1] !== 0x00) throw new Error('upstream_connect_failed')
    reader.detach()
    authed.reader.detach()
    pipeSockets(client, authed.socket, reader.leftover(), authed.reader.leftover())
  } catch {
    reader.detach()
    remote?.reader.detach()
    remote?.socket.destroy()
    if (!replied && !client.destroyed) {
      try {
        client.write(socksReply(0x01))
      } catch {
        // 客户端已断开
      }
    }
    if (!client.destroyed) client.destroy()
  }
}

type LiveEntry = {
  upstream: Socks5Upstream
  handle: Socks5LoopbackHandle
  server: Server
  sockets: Set<Socket>
  pool: PreAuthPool
}

function closeServer(entry: LiveEntry): Promise<void> {
  entry.pool.close()
  for (const socket of entry.sockets) socket.destroy()
  entry.sockets.clear()
  if (!entry.server.listening) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 500)
    entry.server.close(() => {
      clearTimeout(timer)
      resolve()
    })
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
  const live = new Map<string, LiveEntry>()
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
    await closeServer(entry)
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
        if (existing !== undefined && existing.handle.listening && sameUpstream(existing.upstream, upstream)) {
          return existing.handle
        }
        if (existing !== undefined) await closeUnlocked(profileId)
        const sockets = new Set<Socket>()
        const pool = new PreAuthPool(upstream, poolSize, poolTtlMs)
        const server = createServer((socket) => {
          sockets.add(socket)
          socket.on('close', () => sockets.delete(socket))
          void serveClient(socket, upstream, pool)
        })
        try {
          await new Promise<void>((resolve, reject) => {
            const onError = (error: Error) => {
              server.off('listening', onListen)
              reject(error)
            }
            const onListen = () => {
              server.off('error', onError)
              resolve()
            }
            server.once('error', onError)
            server.listen(0, SOCKS5_LOOPBACK_HOST, onListen)
          })
        } catch (error) {
          server.close()
          failListen(profileId, error)
        }
        const addr = server.address()
        if (addr === null || typeof addr === 'string' || !isLoopbackAddress(addr.address) || addr.port <= 0) {
          server.close()
          failListen(profileId)
        }
        const localPort = addr.port
        const handle: Socks5LoopbackHandle = {
          profileId,
          localHost: SOCKS5_LOOPBACK_HOST,
          localPort,
          proxyRules: loopbackProxyRules(localPort),
          get listening() {
            return server.listening
          },
          close: () => exclusive(profileId, () => closeUnlocked(profileId)),
        }
        live.set(profileId, { upstream, handle, server, sockets, pool })
        return handle
      })
    },
  }
}
