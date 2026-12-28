/**
 * SOCKS5 本地回环转发 + RFC 1929 上游认证纯协议共享核心（零 Electron 依赖）：
 * 由主线程进程内模式与 `socks5-loopback.worker.ts` 共同复用，彻底消除重复脚本。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createConnection, createServer, isIP, type Server, type Socket } from 'node:net'

export const SOCKS5_LOOPBACK_HOST = '127.0.0.1' as const
const HANDSHAKE_TIMEOUT_MS = 8_000
const MAX_HTTP_HEADER_BYTES = 64 * 1024
const HTTP_HEADER_DELIMITER = Buffer.from('\r\n\r\n', 'ascii')
const METHOD_USERPASS = 0x02
const ATYP_IPV4 = 0x01
const ATYP_DOMAIN = 0x03
const ATYP_IPV6 = 0x04
const HTTP_400_RESPONSE = Buffer.from(
  'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
  'ascii',
)
const HTTP_407_RESPONSE = Buffer.from(
  'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Ginko Local Proxy"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
  'ascii',
)
const HTTP_200_CONNECT_RESPONSE = Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n', 'ascii')
const HTTP_502_RESPONSE = Buffer.from(
  'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
  'ascii',
)

export type Socks5Upstream = {
  host: string
  port: number
  username: string
  password: string
}

export type Socks5LocalAuth = {
  readonly username: string
  readonly password: string
}

/** 为本机回环 SOCKS5 端口生成高熵一次性随机凭据（防止本机其他进程盗用上游付费代理）。 */
export function generateSocks5LocalAuth(): Socks5LocalAuth {
  return {
    username: `ginko_${randomBytes(12).toString('hex')}`,
    password: randomBytes(24).toString('hex'),
  }
}

function constantTimeBufferEqual(actual: Buffer, expected: Buffer): boolean {
  const actualDigest = createHash('sha256').update(actual).digest()
  const expectedDigest = createHash('sha256').update(expected).digest()
  const digestOk = timingSafeEqual(actualDigest, expectedDigest)
  if (actual.length !== expected.length) return false
  return digestOk && timingSafeEqual(actual, expected)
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

/**
 * Chromium `SOCKS5ClientSocket` 仅支持 `NO_AUTH (0x00)` 且绝不为 `socks5://` 代理触发 `app.on('login')`；
 * 因此本机回环端采用带 407 Basic 强鉴权的 HTTP 代理入口（`http://127.0.0.1:<port>`），
 * 由 Chromium 原生 407 → `app.on('login')` 自动回填每进程随机 `localAuth`，校验通过后再经 RFC 1929 隧道直连上游 SOCKS5。
 */
export function loopbackProxyRules(port: number): string {
  return `http://${SOCKS5_LOOPBACK_HOST}:${port}`
}

export function sameSocks5Upstream(a: Socks5Upstream, b: Socks5Upstream): boolean {
  return a.host === b.host && a.port === b.port && a.username === b.username && a.password === b.password
}

type PendingByteRead =
  | { kind: 'exact'; n: number; ok: (chunk: Buffer) => void; err: (error: Error) => void }
  | { kind: 'until'; delimiter: Buffer; maxBytes: number; ok: (chunk: Buffer) => void; err: (error: Error) => void }

class ByteReader {
  #chunks: Buffer[] = []
  #headOffset = 0
  #totalBytes = 0
  #wait: PendingByteRead | null = null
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
      this.#wait = { kind: 'exact', n, ok, err }
      this.#flush()
    })
  }

  readUntil(delimiter: Buffer, maxBytes: number): Promise<Buffer> {
    return new Promise((ok, err) => {
      this.#wait = { kind: 'until', delimiter, maxBytes, ok, err }
      this.#flush()
    })
  }

  #peekAll(): Buffer {
    if (this.#totalBytes === 0) return Buffer.alloc(0)
    if (this.#chunks.length === 1) {
      const first = this.#chunks[0]!
      return this.#headOffset === 0 ? first : first.subarray(this.#headOffset)
    }
    const merged = Buffer.allocUnsafe(this.#totalBytes)
    let copied = 0
    for (let i = 0; i < this.#chunks.length; i += 1) {
      const chunk = this.#chunks[i]!
      const start = i === 0 ? this.#headOffset : 0
      chunk.copy(merged, copied, start)
      copied += chunk.length - start
    }
    this.#chunks = [merged]
    this.#headOffset = 0
    return merged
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
    const wait = this.#wait
    if (wait === null) return
    if (wait.kind === 'exact') {
      if (this.#totalBytes < wait.n) return
      const out = this.#consume(wait.n)
      this.#wait = null
      wait.ok(out)
      return
    }
    const view = this.#peekAll()
    if (view.length > 0 && (view[0]! < 0x41 || view[0]! > 0x5a)) {
      this.#wait = null
      wait.err(new Error('invalid_http_start'))
      return
    }
    const idx = view.indexOf(wait.delimiter)
    if (idx >= 0) {
      const total = idx + wait.delimiter.length
      if (total > wait.maxBytes) {
        this.#wait = null
        wait.err(new Error('http_header_too_large'))
        return
      }
      const out = this.#consume(total)
      this.#wait = null
      wait.ok(out)
      return
    }
    if (this.#totalBytes >= wait.maxBytes) {
      this.#wait = null
      wait.err(new Error('http_header_too_large'))
    }
  }
}

type ParsedHttpProxyRequest = {
  readonly method: string
  readonly target: string
  readonly version: string
  readonly headers: ReadonlyArray<{ name: string; lowerName: string; value: string }>
  readonly proxyAuthValues: readonly string[]
}

function parseHttpProxyRequest(headBuf: Buffer): ParsedHttpProxyRequest | null {
  const raw = headBuf.subarray(0, headBuf.length - HTTP_HEADER_DELIMITER.length).toString('latin1')
  const lines = raw.split('\r\n')
  const requestLine = lines[0]
  if (requestLine === undefined) return null
  const match = /^([A-Z]+)\s+(\S+)\s+(HTTP\/1\.[01])$/.exec(requestLine)
  if (match === null) return null
  const headers: Array<{ name: string; lowerName: string; value: string }> = []
  const proxyAuthValues: string[] = []
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!
    if (line === '' || line.startsWith(' ') || line.startsWith('\t')) return null
    const colon = line.indexOf(':')
    if (colon <= 0) return null
    const name = line.slice(0, colon).trim()
    if (name === '' || /\s/.test(name)) return null
    const value = line.slice(colon + 1).trim()
    const lowerName = name.toLowerCase()
    if (lowerName === 'proxy-authorization') {
      proxyAuthValues.push(value)
    }
    headers.push({ name, lowerName, value })
  }
  return {
    method: match[1]!,
    target: match[2]!,
    version: match[3]!,
    headers,
    proxyAuthValues,
  }
}

function verifyProxyAuthorization(proxyAuthValues: readonly string[], localAuth: Socks5LocalAuth): boolean {
  if (proxyAuthValues.length !== 1) return false
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(proxyAuthValues[0]!)
  if (match === null) return false
  const decoded = Buffer.from(match[1]!, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if (colon < 0) return false
  const userBuf = Buffer.from(decoded.slice(0, colon), 'utf8')
  const passBuf = Buffer.from(decoded.slice(colon + 1), 'utf8')
  const expectedUserBuf = Buffer.from(localAuth.username, 'utf8')
  const expectedPassBuf = Buffer.from(localAuth.password, 'utf8')
  const userOk = constantTimeBufferEqual(userBuf, expectedUserBuf)
  const passOk = constantTimeBufferEqual(passBuf, expectedPassBuf)
  return userOk && passOk
}

function parseConnectAuthority(target: string): { host: string; port: number } | null {
  let host: string
  let portStr: string
  const v6Match = /^\[([^\]]+)\]:(\d+)$/.exec(target)
  if (v6Match !== null) {
    host = v6Match[1]!
    portStr = v6Match[2]!
  } else {
    const hostPortMatch = /^([^:\s/]+):(\d+)$/.exec(target)
    if (hostPortMatch === null) return null
    host = hostPortMatch[1]!
    portStr = hostPortMatch[2]!
  }
  const port = Number(portStr)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (host === '' || Buffer.byteLength(host, 'utf8') > 255) return null
  return { host, port }
}

function encodeIpv6Bytes(host: string): Buffer | null {
  let addr = host.toLowerCase()
  const lastColon = addr.lastIndexOf(':')
  let tailGroups: number[] = []
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const v4Parts = addr
      .slice(lastColon + 1)
      .split('.')
      .map(Number)
    if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    tailGroups = [(v4Parts[0]! << 8) | v4Parts[1]!, (v4Parts[2]! << 8) | v4Parts[3]!]
    addr = addr.slice(0, lastColon)
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const parsePart = (part: string): number[] | null => {
    if (part === '') return []
    const items = part.split(':')
    const out: number[] = []
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null
      out.push(Number.parseInt(item, 16))
    }
    return out
  }
  const left = parsePart(halves[0]!)
  const right = halves.length === 2 ? parsePart(halves[1]!) : []
  if (left === null || right === null) return null
  const rightAll = [...right, ...tailGroups]
  const totalGroups = left.length + rightAll.length
  let groups: number[]
  if (halves.length === 2) {
    if (totalGroups > 8) return null
    groups = [...left, ...new Array<number>(8 - totalGroups).fill(0), ...rightAll]
  } else {
    if (totalGroups !== 8) return null
    groups = [...left, ...rightAll]
  }
  const out = Buffer.allocUnsafe(16)
  for (let i = 0; i < 8; i += 1) {
    out.writeUInt16BE(groups[i]!, i * 2)
  }
  return out
}

function buildSocks5ConnectRequest(host: string, port: number): Buffer {
  const portBuf = Buffer.from([(port >> 8) & 0xff, port & 0xff])
  const ipKind = isIP(host)
  if (ipKind === 4) {
    const octets = host.split('.').map(Number)
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, ATYP_IPV4, ...octets]), portBuf])
  }
  if (ipKind === 6) {
    const v6 = encodeIpv6Bytes(host)
    if (v6 !== null) {
      return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, ATYP_IPV6]), v6, portBuf])
    }
  }
  const hostBuf = Buffer.from(host, 'utf8')
  if (hostBuf.length === 0 || hostBuf.length > 255) throw new Error('bad_target_host')
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, ATYP_DOMAIN, hostBuf.length]), hostBuf, portBuf])
}

function buildForwardedHttpRequest(parsed: ParsedHttpProxyRequest, urlObj: URL): Buffer {
  const hopByHop = new Set(['proxy-authorization', 'proxy-connection', 'connection', 'keep-alive'])
  for (const header of parsed.headers) {
    if (header.lowerName === 'connection') {
      for (const token of header.value.split(',')) {
        const trimmed = token.trim().toLowerCase()
        if (trimmed !== '') hopByHop.add(trimmed)
      }
    }
  }
  const originForm = `${urlObj.pathname === '' ? '/' : urlObj.pathname}${urlObj.search}`
  const outLines: string[] = [`${parsed.method} ${originForm} ${parsed.version}`]
  let hasHost = false
  for (const header of parsed.headers) {
    if (hopByHop.has(header.lowerName)) continue
    if (header.lowerName === 'host') hasHost = true
    outLines.push(`${header.name}: ${header.value}`)
  }
  if (!hasHost) {
    outLines.push(`Host: ${urlObj.host}`)
  }
  outLines.push('Connection: close')
  return Buffer.from(`${outLines.join('\r\n')}\r\n\r\n`, 'latin1')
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
  localAuth: Socks5LocalAuth,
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
    const headBuf = await reader.readUntil(HTTP_HEADER_DELIMITER, MAX_HTTP_HEADER_BYTES)
    const parsed = parseHttpProxyRequest(headBuf)
    if (parsed === null) {
      client.end(HTTP_400_RESPONSE)
      replied = true
      reader.detach()
      return
    }
    // 严格要求本机 HTTP 代理 407 Basic 鉴权（恒定时间双字段校验），拒绝一切未认证或错口令流量，0 上游外联。
    if (!verifyProxyAuthorization(parsed.proxyAuthValues, localAuth)) {
      client.end(HTTP_407_RESPONSE)
      replied = true
      reader.detach()
      return
    }

    let targetHost: string
    let targetPort: number
    let forwardHead: Buffer | null = null
    if (parsed.method === 'CONNECT') {
      const authority = parseConnectAuthority(parsed.target)
      if (authority === null) {
        client.end(HTTP_400_RESPONSE)
        replied = true
        reader.detach()
        return
      }
      targetHost = authority.host
      targetPort = authority.port
    } else {
      let urlObj: URL
      try {
        urlObj = new URL(parsed.target)
      } catch {
        client.end(HTTP_400_RESPONSE)
        replied = true
        reader.detach()
        return
      }
      if (urlObj.protocol !== 'http:' || urlObj.hostname === '') {
        client.end(HTTP_400_RESPONSE)
        replied = true
        reader.detach()
        return
      }
      const rawHost = urlObj.hostname
      targetHost = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
      targetPort = urlObj.port === '' ? 80 : Number(urlObj.port)
      if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
        client.end(HTTP_400_RESPONSE)
        replied = true
        reader.detach()
        return
      }
      forwardHead = buildForwardedHttpRequest(parsed, urlObj)
    }

    const request = buildSocks5ConnectRequest(targetHost, targetPort)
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
    if (client.destroyed) {
      authed.reader.detach()
      authed.socket.destroy()
      reader.detach()
      return
    }
    if (authed.reply[1] !== 0x00) {
      client.end(HTTP_502_RESPONSE)
      replied = true
      throw new Error('upstream_connect_failed')
    }
    reader.detach()
    authed.reader.detach()
    const clientRest = reader.leftover()
    const remoteRest = authed.reader.leftover()
    if (forwardHead === null) {
      client.write(HTTP_200_CONNECT_RESPONSE)
      replied = true
    } else {
      replied = true
      authed.socket.write(forwardHead)
    }
    pipeSockets(client, authed.socket, clientRest, remoteRest)
  } catch (error) {
    reader.detach()
    remote?.reader.detach()
    remote?.socket.destroy()
    if (!replied && !client.destroyed) {
      try {
        const isClientError =
          error instanceof Error &&
          (error.message === 'http_header_too_large' || error.message === 'invalid_http_start')
        client.end(isClientError ? HTTP_400_RESPONSE : HTTP_502_RESPONSE)
      } catch {
        // 客户端已断开
      }
    }
    if (!client.destroyed) client.destroy()
  }
}

export type LiveSocks5Server = {
  upstream: Socks5Upstream
  localAuth: Socks5LocalAuth
  server: Server
  sockets: Set<Socket>
  pool: Socks5PreAuthPool
  localPort: number
}

export async function startSocks5LoopbackServer(
  upstream: Socks5Upstream,
  poolSize: number,
  poolTtlMs: number,
  localAuth: Socks5LocalAuth = generateSocks5LocalAuth(),
): Promise<LiveSocks5Server> {
  const sockets = new Set<Socket>()
  const pool = new Socks5PreAuthPool(upstream, poolSize, poolTtlMs)
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    void serveSocks5LoopbackClient(socket, upstream, pool, localAuth)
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
  return { upstream, localAuth, server, sockets, pool, localPort: addr.port }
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
