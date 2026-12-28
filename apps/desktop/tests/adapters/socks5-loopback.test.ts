/**
 * 0014 D：带账密 SOCKS5 loopback（mock 假上游，禁止打公网）。
 */
import dns from 'node:dns'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSocks5LoopbackRegistry,
  isLoopbackAddress,
  loopbackProxyRules,
  type Socks5LoopbackRegistry,
} from '../../src/adapters/socks5-loopback'
import {
  GinkoError,
  MemoryBrowserStore,
  createDefaultSessionPolicy,
  newId,
  partitionKeyForSession,
} from '@ginko/browser-core'
import { profileToFixedServers, resolveEffectiveProxy } from '../../src/main/plugins/proxy-pool/resolver'

const CANARY = 'GINKO_0014C_CANARY_PROXY_PASSWORD'
const DEST_HOST = 'loopback-atyp.invalid'
const DEST_PORT = 80

type UpstreamConnect = { atyp: 'ipv4' | 'domain' | 'ipv6' | 'other'; host: string | null; port: number | null }

function parseConnect(buffer: Buffer): (UpstreamConnect & { consumed: number }) | null {
  if (buffer.length < 8 || buffer[0] !== 0x05) return null
  const atyp = buffer[3]
  if (atyp === 0x01) {
    if (buffer.length < 10) return null
    return {
      atyp: 'ipv4',
      host: `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`,
      port: buffer.readUInt16BE(8),
      consumed: 10,
    }
  }
  if (atyp === 0x03) {
    const len = buffer[4]
    if (len === undefined || buffer.length < 7 + len) return null
    return {
      atyp: 'domain',
      host: buffer.subarray(5, 5 + len).toString('utf8'),
      port: buffer.readUInt16BE(5 + len),
      consumed: 7 + len,
    }
  }
  if (atyp === 0x04) {
    if (buffer.length < 22) return null
    return { atyp: 'ipv6', host: 'ipv6', port: buffer.readUInt16BE(20), consumed: 22 }
  }
  return { atyp: 'other', host: null, port: null, consumed: buffer.length }
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        reject(new Error('no port'))
        return
      }
      resolve(addr.port)
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, 500)
    server.close(() => {
      clearTimeout(timer)
      resolve()
    })
    server.closeAllConnections?.()
  })
}

function startFakeSocksUpstream(username: string, password: string) {
  const connects: UpstreamConnect[] = []
  let authOk = 0
  let authFail = 0
  const server = createServer((socket) => {
    let buf = Buffer.alloc(0)
    let stage: 'greeting' | 'auth' | 'request' | 'pipe' = 'greeting'
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (stage === 'greeting') {
        if (buf.length < 2 || buf.length < 2 + buf[1]!) return
        const nmethods = buf[1]!
        const methods = buf.subarray(2, 2 + nmethods)
        buf = buf.subarray(2 + nmethods)
        if (!methods.includes(0x02)) {
          socket.write(Buffer.from([0x05, 0xff]))
          socket.end()
          return
        }
        socket.write(Buffer.from([0x05, 0x02]))
        stage = 'auth'
      }
      if (stage === 'auth') {
        if (buf.length < 2) return
        const ulen = buf[1]!
        if (buf.length < 3 + ulen) return
        const plen = buf[2 + ulen]!
        if (buf.length < 3 + ulen + plen) return
        const user = buf.subarray(2, 2 + ulen).toString('utf8')
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8')
        buf = buf.subarray(3 + ulen + plen)
        if (user !== username || pass !== password) {
          authFail += 1
          socket.write(Buffer.from([0x01, 0x01]))
          socket.end()
          return
        }
        authOk += 1
        socket.write(Buffer.from([0x01, 0x00]))
        stage = 'request'
      }
      if (stage === 'request') {
        const parsed = parseConnect(buf)
        if (parsed === null) return
        connects.push({ atyp: parsed.atyp, host: parsed.host, port: parsed.port })
        buf = buf.subarray(parsed.consumed)
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        stage = 'pipe'
      }
      if (stage === 'pipe' && buf.length > 0) {
        socket.write(buf)
        buf = Buffer.alloc(0)
      }
    })
    socket.on('error', () => {})
  })
  return { server, connects, stats: () => ({ authOk, authFail }) }
}

function connectTcp(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

function readUntilDelimiter(socket: Socket, delimiter: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('read timeout')), 3_000)
    let buf = Buffer.alloc(0)
    const done = (error?: Error, data?: Buffer) => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onErr)
      socket.off('close', onClose)
      if (error !== undefined) reject(error)
      else resolve(data!)
    }
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf(delimiter)
      if (idx >= 0) done(undefined, buf.subarray(0, idx + delimiter.length))
    }
    const onErr = (error: Error) => done(error)
    const onClose = () => done(new Error(`closed after ${String(buf.length)} bytes: ${buf.toString('latin1')}`))
    socket.on('data', onData)
    socket.on('error', onErr)
    socket.on('close', onClose)
  })
}

function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
}

async function httpProxyConnect(
  port: number,
  localAuth: { username: string; password: string },
  destHost: string,
  destPort: number,
): Promise<Socket> {
  const socket = await connectTcp(port)
  const req = [
    `CONNECT ${destHost}:${destPort} HTTP/1.1`,
    `Host: ${destHost}:${destPort}`,
    `Proxy-Authorization: ${basicAuthHeader(localAuth.username, localAuth.password)}`,
    '',
    '',
  ].join('\r\n')
  socket.write(req)
  const head = (await readUntilDelimiter(socket, Buffer.from('\r\n\r\n'))).toString('latin1')
  const statusMatch = /^HTTP\/1\.1 (\d{3}) /.exec(head)
  const status = statusMatch ? Number(statusMatch[1]) : 0
  if (status !== 200) {
    socket.destroy()
    throw new Error(`http_proxy_status_${String(status)}`)
  }
  return socket
}

function expectConnRefused(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      reject(new Error('still listening'))
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') resolve()
      else reject(error)
    })
  })
}

describe('isLoopbackAddress', () => {
  it('只认本机回环，拒绝空地址与公网', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('127.0.0.2')).toBe(true)
    expect(isLoopbackAddress('::1')).toBe(true)
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('0.0.0.0')).toBe(false)
    expect(isLoopbackAddress('10.0.0.1')).toBe(false)
    expect(isLoopbackAddress(undefined)).toBe(false)
  })
})

describe('socks5 loopback', () => {
  const registries: Socks5LoopbackRegistry[] = []
  const servers: Server[] = []

  afterEach(async () => {
    await Promise.all(registries.splice(0).map((item) => item.closeAll()))
    await Promise.all(servers.splice(0).map((item) => closeServer(item)))
    vi.restoreAllMocks()
  })

  it('上游 CONNECT 是域名 ATYP，且不 dns.lookup 目的主机', async () => {
    const fake = startFakeSocksUpstream('alice', CANARY)
    servers.push(fake.server)
    const upstreamPort = await listen(fake.server)
    const registry = createSocks5LoopbackRegistry()
    registries.push(registry)
    const handle = await registry.ensure('pxp_1', {
      host: '127.0.0.1',
      port: upstreamPort,
      username: 'alice',
      password: CANARY,
    })
    expect(handle.proxyRules).toBe(loopbackProxyRules(handle.localPort))
    expect(handle.proxyRules).not.toContain(CANARY)
    expect(handle.proxyRules).not.toContain('alice')
    const lookupSpy = vi.spyOn(dns, 'lookup')
    const lookupPromiseSpy = vi.spyOn(dns.promises, 'lookup')
    const client = await httpProxyConnect(handle.localPort, handle.localAuth, DEST_HOST, DEST_PORT)
    await vi.waitFor(() => expect(fake.connects.length).toBeGreaterThan(0))
    expect(fake.connects[0]).toEqual({ atyp: 'domain', host: DEST_HOST, port: DEST_PORT })
    expect(fake.stats().authOk).toBe(1)
    expect(lookupSpy.mock.calls.filter((call) => call[0] === DEST_HOST)).toEqual([])
    expect(lookupPromiseSpy.mock.calls.filter((call) => call[0] === DEST_HOST)).toEqual([])
    client.destroy()
  })

  it('同一 profile 并发 ensure 只留一个 listen', async () => {
    const fake = startFakeSocksUpstream('alice', CANARY)
    servers.push(fake.server)
    const upstreamPort = await listen(fake.server)
    const registry = createSocks5LoopbackRegistry()
    registries.push(registry)
    const upstream = { host: '127.0.0.1', port: upstreamPort, username: 'alice', password: CANARY }
    const [first, second] = await Promise.all([registry.ensure('pxp_1', upstream), registry.ensure('pxp_1', upstream)])
    expect(first.localPort).toBe(second.localPort)
    expect(first.listening).toBe(true)
    expect(registry.get('pxp_1')?.localPort).toBe(first.localPort)
    const port = first.localPort
    await registry.close('pxp_1')
    await expectConnRefused(port)
  })

  it('RFC 1929 失败则不转发 CONNECT', async () => {
    const fake = startFakeSocksUpstream('alice', CANARY)
    servers.push(fake.server)
    const upstreamPort = await listen(fake.server)
    const registry = createSocks5LoopbackRegistry()
    registries.push(registry)
    const handle = await registry.ensure('pxp_1', {
      host: '127.0.0.1',
      port: upstreamPort,
      username: 'alice',
      password: 'wrong-password',
    })
    await expect(httpProxyConnect(handle.localPort, handle.localAuth, DEST_HOST, DEST_PORT)).rejects.toThrow(
      /http_proxy_status_502/,
    )
    expect(fake.connects).toEqual([])
    expect(fake.stats().authFail).toBe(1)
    expect(JSON.stringify(fake.connects)).not.toContain(CANARY)
  })

  it('只绑 127.0.0.1；close 后 listening=false 且再 connect 失败', async () => {
    const fake = startFakeSocksUpstream('alice', CANARY)
    servers.push(fake.server)
    const upstreamPort = await listen(fake.server)
    const registry = createSocks5LoopbackRegistry()
    registries.push(registry)
    const handle = await registry.ensure('pxp_1', {
      host: '127.0.0.1',
      port: upstreamPort,
      username: 'alice',
      password: CANARY,
    })
    expect(handle.localHost).toBe('127.0.0.1')
    expect(handle.listening).toBe(true)
    const port = handle.localPort
    await handle.close()
    expect(handle.listening).toBe(false)
    expect(registry.get('pxp_1')).toBeUndefined()
    await expectConnRefused(port)
  })

  it('上游 listen 关掉后 ensure 仍可听本地；resolve 在 close 后抛错且 stored 仍是 profile', async () => {
    const fake = startFakeSocksUpstream('alice', CANARY)
    servers.push(fake.server)
    const upstreamPort = await listen(fake.server)
    const registry = createSocks5LoopbackRegistry()
    registries.push(registry)
    const store = new MemoryBrowserStore()
    const profile = store.createProxyProfile(
      { name: 'SOCKS 带密', protocol: 'socks5', host: '10.0.0.1', port: 1080 },
      1,
    )
    store.updateProxyProfile(profile.id, { hasCredential: true }, 2)
    const sessionId = newId('ses', 1)
    store.insertSession({
      id: sessionId,
      name: 'A 店',
      color: 'crimson',
      platform: 'generic',
      proxy: { mode: 'profile', profileId: profile.id },
      partitionKey: partitionKeyForSession(sessionId),
      storagePath: `/tmp/Partitions/session/${sessionId}`,
      health: 'unknown',
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
      pinned: false,
      position: 0,
    })
    const cred = { username: 'alice', password: CANARY }
    const handle = await registry.ensure(profile.id, {
      host: '127.0.0.1',
      port: upstreamPort,
      username: cred.username,
      password: cred.password,
    })
    const effective = resolveEffectiveProxy(
      store,
      store.getSession(sessionId)!,
      () => cred,
      (id) => registry.get(id)?.proxyRules,
    )
    expect(effective.config).toEqual({ mode: 'fixed_servers', rules: handle.proxyRules })
    expect(JSON.stringify(effective)).not.toContain(CANARY)
    await closeServer(fake.server)
    await registry.close(profile.id)
    expect(() =>
      resolveEffectiveProxy(
        store,
        store.getSession(sessionId)!,
        () => cred,
        (id) => registry.get(id)?.proxyRules,
      ),
    ).toThrow(GinkoError)
    expect(store.getSession(sessionId)?.proxy).toEqual({ mode: 'profile', profileId: profile.id })
  })

  it('P0-06：本地 HTTP 回环代理拒绝缺凭据/错口令(407)与原始 SOCKS5(400)，0 次外联上游；明文 HTTP 剥离 Proxy-Authorization；worker 重启轮换口令', async () => {
    const fake = startFakeSocksUpstream('alice', CANARY)
    servers.push(fake.server)
    const upstreamPort = await listen(fake.server)
    const registry = createSocks5LoopbackRegistry({ offloadToWorker: true })
    registries.push(registry)
    const upstream = { host: '127.0.0.1', port: upstreamPort, username: 'alice', password: CANARY }
    const handle = await registry.ensure('pxp_auth', upstream)
    expect(handle.proxyRules).toBe(`http://127.0.0.1:${handle.localPort}`)
    expect(handle.localAuth.username.startsWith('ginko_')).toBe(true)
    expect(handle.localAuth.password.length).toBeGreaterThanOrEqual(32)

    // 1. 缺 Proxy-Authorization -> 407 + Proxy-Authenticate: Basic，0 上游连接
    const noAuthSock = await connectTcp(handle.localPort)
    noAuthSock.write(`CONNECT ${DEST_HOST}:${DEST_PORT} HTTP/1.1\r\nHost: ${DEST_HOST}:${DEST_PORT}\r\n\r\n`)
    const noAuthResp = (await readUntilDelimiter(noAuthSock, Buffer.from('\r\n\r\n'))).toString('latin1')
    expect(noAuthResp).toContain('HTTP/1.1 407 Proxy Authentication Required')
    expect(noAuthResp).toContain('Proxy-Authenticate: Basic')
    noAuthSock.destroy()

    // 2. 错误用户名/密码 -> 407，0 上游连接
    const badPassSock = await connectTcp(handle.localPort)
    badPassSock.write(
      `CONNECT ${DEST_HOST}:${DEST_PORT} HTTP/1.1\r\nHost: ${DEST_HOST}:${DEST_PORT}\r\nProxy-Authorization: ${basicAuthHeader(handle.localAuth.username, 'wrong-local-password')}\r\n\r\n`,
    )
    const badPassResp = (await readUntilDelimiter(badPassSock, Buffer.from('\r\n\r\n'))).toString('latin1')
    expect(badPassResp).toContain('HTTP/1.1 407 Proxy Authentication Required')
    badPassSock.destroy()

    const badUserSock = await connectTcp(handle.localPort)
    badUserSock.write(
      `CONNECT ${DEST_HOST}:${DEST_PORT} HTTP/1.1\r\nHost: ${DEST_HOST}:${DEST_PORT}\r\nProxy-Authorization: ${basicAuthHeader('wrong_user', handle.localAuth.password)}\r\n\r\n`,
    )
    const badUserResp = (await readUntilDelimiter(badUserSock, Buffer.from('\r\n\r\n'))).toString('latin1')
    expect(badUserResp).toContain('HTTP/1.1 407 Proxy Authentication Required')
    badUserSock.destroy()

    // 3. 原始 SOCKS5 字节 [0x05, 0x01, 0x00] -> 快速 400 拒绝，0 上游连接
    const rawSocksSock = await connectTcp(handle.localPort)
    rawSocksSock.write(Buffer.from([0x05, 1, 0x00]))
    const rawResp = (await readUntilDelimiter(rawSocksSock, Buffer.from('\r\n\r\n'))).toString('latin1')
    expect(rawResp).toContain('HTTP/1.1 400 Bad Request')
    rawSocksSock.destroy()

    expect(fake.connects).toEqual([])
    expect(fake.stats().authOk).toBe(0)

    // 4. 正确 Basic 凭据 CONNECT -> 200 Connection Established，经 RFC 1929 隧道直连上游
    const okSock = await httpProxyConnect(handle.localPort, handle.localAuth, DEST_HOST, DEST_PORT)
    await vi.waitFor(() => expect(fake.connects.length).toBe(1))
    expect(fake.stats().authOk).toBe(1)
    okSock.destroy()

    // 5. 明文 HTTP 代理请求：剥离 Proxy-Authorization / Proxy-Connection 并改写为 origin-form，绝不把本地口令透传给目标站
    const plainSock = await connectTcp(handle.localPort)
    plainSock.write(
      [
        `GET http://${DEST_HOST}:${DEST_PORT}/orders?id=1 HTTP/1.1`,
        `Host: ${DEST_HOST}`,
        `Proxy-Authorization: ${basicAuthHeader(handle.localAuth.username, handle.localAuth.password)}`,
        'Proxy-Connection: keep-alive',
        'X-Custom: ok',
        '',
        '',
      ].join('\r\n'),
    )
    // fake upstream 收到 CONNECT 后把后续数据原样回显，因此客户端读回的正是发往目标站的改写后 HTTP 头
    const echoedHttp = (await readUntilDelimiter(plainSock, Buffer.from('\r\n\r\n'))).toString('latin1')
    expect(echoedHttp).toContain('GET /orders?id=1 HTTP/1.1\r\n')
    expect(echoedHttp).toContain(`Host: ${DEST_HOST}\r\n`)
    expect(echoedHttp).toContain('X-Custom: ok\r\n')
    expect(echoedHttp).toContain('Connection: close\r\n')
    expect(echoedHttp.toLowerCase()).not.toContain('proxy-authorization')
    expect(echoedHttp.toLowerCase()).not.toContain('proxy-connection')
    expect(echoedHttp).not.toContain(handle.localAuth.password)
    plainSock.destroy()

    // 6. 关闭并重建 worker -> localAuth 轮换
    const prevAuth = handle.localAuth
    await registry.closeAll()
    const restarted = await registry.ensure('pxp_auth', upstream)
    expect(restarted.localAuth.password).not.toBe(prevAuth.password)
    expect(restarted.localAuth.username).not.toBe(prevAuth.username)
  })

  it('worker 模式 closeAll() 与并发 ensure() 交错时隔离新旧 worker 状态，不误杀新拉起的监听句柄', async () => {
    const fake = startFakeSocksUpstream('alice', CANARY)
    const upstreamPort = await listen(fake.server)
    const registry = createSocks5LoopbackRegistry({ offloadToWorker: true })
    const upstream = { host: '127.0.0.1', port: upstreamPort, username: 'alice', password: CANARY }

    try {
      const oldHandle = await registry.ensure('px_old', upstream)
      expect(oldHandle.listening).toBe(true)

      // closeAll() 立即摘除旧会话，同 tick 并发 ensure 新 profile 应落入独立的新 worker 会话
      const closePromise = registry.closeAll()
      const newHandlePromise = registry.ensure('px_new', upstream)

      const [, newHandle] = await Promise.all([closePromise, newHandlePromise])
      expect(oldHandle.listening).toBe(false)
      expect(registry.get('px_old')).toBeUndefined()
      expect(newHandle.listening).toBe(true)
      expect(registry.get('px_new')?.localPort).toBe(newHandle.localPort)
    } finally {
      await registry.closeAll()
      await closeServer(fake.server)
    }
  })
})

describe('profileToFixedServers socks5 D', () => {
  it('无密 SOCKS5 仍走原生 host:port，不被 loopback 劫持', () => {
    const store = new MemoryBrowserStore()
    const profile = store.createProxyProfile(
      { name: '无密 SOCKS', protocol: 'socks5', host: '10.0.0.1', port: 1080 },
      1,
    )
    expect(profileToFixedServers(profile, undefined, () => 'http://127.0.0.1:59999')).toEqual({
      mode: 'fixed_servers',
      rules: 'socks5://10.0.0.1:1080',
    })
  })

  it('带密 SOCKS5 的 Chromium rules 不含上游金丝雀密码', () => {
    const store = new MemoryBrowserStore()
    const profile = store.createProxyProfile(
      { name: '带密 SOCKS', protocol: 'socks5', host: '10.0.0.1', port: 1080 },
      1,
    )
    store.updateProxyProfile(profile.id, { hasCredential: true }, 2)
    const cred = { username: 'alice', password: CANARY }
    const rules = 'http://127.0.0.1:23456'
    const config = profileToFixedServers(profile, cred, (id) => (id === profile.id ? rules : undefined))
    expect(config).toEqual({ mode: 'fixed_servers', rules })
    expect(JSON.stringify(config)).not.toContain(CANARY)
    expect(JSON.stringify(config)).not.toContain('10.0.0.1')
  })
})
