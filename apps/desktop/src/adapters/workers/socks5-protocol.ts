/**
 * SOCKS5 本地回环转发 + RFC 1929 上游认证纯协议共享核心（零 Electron 依赖）：
 * 由主线程进程内模式与 `socks5-loopback.worker.ts` 共同复用，彻底消除重复脚本。
 */
import { createConnection, createServer, type Server, type Socket } from 'node:net'

export const SOCKS5_LOOPBACK_HOST = '127.0.0.1' as const
const HANDSHAKE_TIMEOUT_MS = 8_000
const METHOD_NO_AUTH = 0x00
const METHOD_USERPASS = 0x02
const ATYP_IPV4 = 0x01
const ATYP_DOMAIN = 0x03
const ATYP_IPV6 = 0x04

export type Socks5Upstream = {
  host: string
  port: number
  username: string
  password: string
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

export function sameSocks5Upstream(a: Socks5Upstream, b: Socks5Upstream): boolean {
  return a.host === b.host && a.port === b.port && a.username === b.username && a.password === b.password
}

class ByteReader {
  #chunks: Buffer[] = []
  #headOffset = 0
  #totalBytes = 0
  #wait: { n: number; ok: (chunk: Buffer) => void; err: (error: Error) => void } | null = null
  readonly leftover = (): Buffer => {
    if (this.#totalBytes === 0) return Buffer.alloc(0)
    return this.#consume(this.#totalBytes)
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

function connectUpstream(upstream: Socks5Upstream): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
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

export class Socks5PreAuthPool {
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

export async function serveSocks5LoopbackClient(
  client: Socket,
  upstream: Socks5Upstream,
  pool: Socks5PreAuthPool,
): Promise<void> {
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

export type LiveSocks5Server = {
  upstream: Socks5Upstream
  server: Server
  sockets: Set<Socket>
  pool: Socks5PreAuthPool
  localPort: number
}

export async function startSocks5LoopbackServer(
  upstream: Socks5Upstream,
  poolSize: number,
  poolTtlMs: number,
): Promise<LiveSocks5Server> {
  const sockets = new Set<Socket>()
  const pool = new Socks5PreAuthPool(upstream, poolSize, poolTtlMs)
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    void serveSocks5LoopbackClient(socket, upstream, pool)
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
    throw error
  }
  server.on('error', () => {
    // 监听后瞬时 EMFILE/accept 错误不崩溃共享工作线程
  })
  const addr = server.address()
  if (addr === null || typeof addr === 'string' || !isLoopbackAddress(addr.address) || addr.port <= 0) {
    server.close()
    throw new Error('listen_failed')
  }
  return { upstream, server, sockets, pool, localPort: addr.port }
}

export function closeSocks5LoopbackServer(entry: LiveSocks5Server): Promise<void> {
  entry.pool.close()
  for (const socket of entry.sockets) socket.destroy()
  entry.sockets.clear()
  if (!entry.server.listening) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 500)
    timer.unref?.()
    entry.server.close(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}
