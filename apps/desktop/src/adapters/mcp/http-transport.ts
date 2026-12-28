/**
 * 本机回环 MCP Streamable HTTP 传输层（`docs/decisions/04-control-mcp-and-security.md`）。
 *
 * 定位：让任意支持 Streamable HTTP 的外部 harness 仅凭「URL + Bearer 令牌」并发接入，
 * 不暴露任何本地文件路径 / `app.asar`，也不依赖宿主机安装 Node.js。
 *
 * 安全硬约束（`docs/design/02-control/mcp-protocol.md` §1、`security.md` S8）：
 * 1. 仅监听 `127.0.0.1` 回环地址，绝不监听 `0.0.0.0` 或公网接口；
 * 2. 强校验 `Host` 头必须精确匹配本机回环 + 实际监听端口（防 DNS Rebinding）；
 * 3. 拒绝一切携带 `Origin` 头的请求、不输出任何 CORS 放行头（防浏览器网页 CSRF）；
 * 4. 强校验 `Authorization: Bearer <token>` 命中未吊销 `pairings`（失败返 401 `PAIRING_INVALID`）；
 * 5. 单请求体硬上限 + 活跃会话上限 + 配对吊销即时中止在途调用与关联 Tasks。
 */
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { GinkoError } from '@ginko/browser-core'
import type { PairingService } from '@ginko/control-plane'

export const DEFAULT_MCP_HTTP_PORT = 47_821
export const MCP_HTTP_PATH = '/mcp'

export const MAX_HTTP_SESSIONS = 64
export const MAX_HTTP_SESSIONS_PER_CLIENT = 16
const HTTP_SESSION_IDLE_TTL_MS = 30 * 60 * 1_000
const HTTP_SESSION_SWEEP_INTERVAL_MS = 60_000
const MAX_IN_FLIGHT_PER_SESSION = 8
const MAX_JSONRPC_BATCH_SIZE = 32
const MAX_SSE_STREAMS_PER_SESSION = 2
const MAX_SSE_STREAMS_TOTAL = 64
const MAX_SSE_BUFFERED_BYTES = 64 * 1024
const SSE_HEARTBEAT_INTERVAL_MS = 25_000
const HTTP_HEADERS_TIMEOUT_MS = 10_000
const HTTP_REQUEST_TIMEOUT_MS = 30_000
const HTTP_KEEPALIVE_TIMEOUT_MS = 60_000

type ActiveRequestEntry = {
  clientId: string
  persistent: boolean
  abortController: AbortController
}

type SseStreamEntry = {
  sessionId: string
  clientId: string
  res: ServerResponse
  heartbeat: ReturnType<typeof setInterval>
}

export type McpRpcSession = {
  clientId: string | null
  clientDisplayName: string | null
  connectionId: string
  inFlight: number
  abortController: AbortController
  /** 按握手阶段协商的协议版本（`server/discover` = modern，`initialize` = legacy）。 */
  negotiatedProtocolVersion?: string
}

export type JsonRpcRequest = {
  jsonrpc: '2.0'
  id?: number | string | null
  method: string
  params?: Record<string, unknown>
}

export type HttpSessionRecord = McpRpcSession & {
  sessionId: string
  clientId: string
  clientDisplayName: string
  lastUsedAt: number
}

export type McpHttpTransportOptions = {
  /** 优先绑定的回环端口；0 表示由系统分配随机端口，端口占用时自动回退 0。 */
  preferredPort: number
  maxBodyBytes: number
  pairing: PairingService
  dispatchRpc: (session: McpRpcSession, request: JsonRpcRequest) => Promise<Record<string, unknown> | null>
  hasTasksForConnection: (connectionId: string) => boolean
  onSessionOpened?: (clientId: string) => void
  onSessionClosed?: (session: McpRpcSession) => void
  onClientActivity?: (clientId: string) => void
}

/** 严格校验 Host：仅允许回环主机且端口精确匹配实际监听端口（防 DNS Rebinding）。 */
export function isAllowedLoopbackHost(hostHeader: string | undefined, listeningPort: number): boolean {
  if (hostHeader === undefined) return false
  const normalized = hostHeader.trim().toLowerCase()
  return (
    normalized === `127.0.0.1:${listeningPort}` ||
    normalized === `localhost:${listeningPort}` ||
    normalized === `[::1]:${listeningPort}`
  )
}

/** 拒绝一切携带 Origin 头的请求（含 `Origin: null`，防网页 CSRF）。 */
export function hasForbiddenOrigin(originHeader: string | string[] | undefined): boolean {
  if (originHeader === undefined) return false
  if (Array.isArray(originHeader)) return originHeader.some((item) => item.trim() !== '')
  return originHeader.trim() !== ''
}

/** 提取 `Authorization: Bearer <token>`；格式不符返 null。 */
export function extractBearerToken(authHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader
  if (raw === undefined) return null
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim())
  return match?.[1] ?? null
}

function isJsonContentType(contentType: string | string[] | undefined): boolean {
  const raw = Array.isArray(contentType) ? contentType[0] : contentType
  if (raw === undefined) return false
  const mime = raw.split(';', 1)[0]?.trim().toLowerCase()
  return mime === 'application/json'
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined
  const raw = Array.isArray(value) ? value[0] : value
  const trimmed = raw?.trim()
  return trimmed === '' ? undefined : trimmed
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

function writeEmpty(res: ServerResponse, statusCode: number, extraHeaders?: Record<string, string>): void {
  if (res.writableEnded) return
  res.writeHead(statusCode, {
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end()
}

function isRpcObject(value: unknown): value is JsonRpcRequest {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`request body exceeds limit (${maxBytes} bytes)`)
  }
}

class RequestAbortedError extends Error {
  constructor(reason?: unknown) {
    super(reason instanceof Error ? reason.message : 'request aborted')
  }
}

async function readBodyText(req: IncomingMessage, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new RequestAbortedError(signal.reason)
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onDisconnect)
      req.off('close', onDisconnect)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (done) return
      done = true
      cleanup()
      req.resume()
      reject(new RequestAbortedError(signal?.reason))
    }
    const onData = (chunk: Buffer | string) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        done = true
        cleanup()
        req.resume()
        reject(new BodyTooLargeError(maxBytes))
        return
      }
      chunks.push(buf)
    }
    const onEnd = () => {
      if (done) return
      done = true
      cleanup()
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const onError = (error: Error) => {
      if (done) return
      done = true
      cleanup()
      reject(error)
    }
    const onDisconnect = () => {
      if (done || req.complete) return
      done = true
      cleanup()
      reject(new RequestAbortedError('request aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onDisconnect)
    req.on('close', onDisconnect)
  })
}

async function listenLoopback(server: Server, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      const addr = server.address() as AddressInfo | null
      if (addr === null || typeof addr === 'string') {
        reject(new Error('HTTP server address unavailable'))
        return
      }
      resolve(addr.port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

/** 本机回环 Streamable HTTP 传输实现。 */
export class McpHttpTransport {
  private readonly options: McpHttpTransportOptions
  private server: Server | null = null
  private listeningPort = 0
  private configuredPreferredPort: number
  private readonly sessions = new Map<string, HttpSessionRecord>()
  private readonly activeRequests = new Set<ActiveRequestEntry>()
  private readonly sseStreams = new Set<SseStreamEntry>()
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private rebindQueue: Promise<unknown> = Promise.resolve()
  private stopped = false

  constructor(options: McpHttpTransportOptions) {
    this.options = options
    this.configuredPreferredPort = Math.max(0, Math.floor(options.preferredPort))
  }

  get url(): string {
    return this.listeningPort > 0 ? `http://127.0.0.1:${this.listeningPort}${MCP_HTTP_PATH}` : ''
  }

  get port(): number {
    return this.listeningPort
  }

  get configuredPort(): number {
    return this.configuredPreferredPort
  }

  get portFallback(): boolean {
    return (
      this.listeningPort > 0 && this.configuredPreferredPort > 0 && this.listeningPort !== this.configuredPreferredPort
    )
  }

  get sessionCount(): number {
    return this.sessions.size
  }

  activeClientIds(): string[] {
    const ids = new Set<string>()
    for (const session of this.sessions.values()) {
      ids.add(session.clientId)
    }
    return [...ids].sort()
  }

  hasActiveClient(clientId: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.clientId === clientId) return true
    }
    return false
  }

  /** 向已建立 Streamable HTTP `GET /mcp` SSE 流的活跃会话实时推送 JSON-RPC 通知（如 `list_changed`）。 */
  notifyAll(notification: Record<string, unknown>): void {
    if (this.sseStreams.size === 0) return
    const frame = `event: message\ndata: ${JSON.stringify(notification)}\n\n`
    for (const stream of [...this.sseStreams]) {
      this.writeSseFrame(stream, frame)
    }
  }

  private writeSseFrame(stream: SseStreamEntry, frame: string): void {
    if (stream.res.writableEnded || stream.res.destroyed || stream.res.writableLength > MAX_SSE_BUFFERED_BYTES) {
      this.closeSseStream(stream, stream.res.writableLength > MAX_SSE_BUFFERED_BYTES)
      return
    }
    try {
      const ok = stream.res.write(frame)
      if (!ok && stream.res.writableLength > MAX_SSE_BUFFERED_BYTES) {
        this.closeSseStream(stream, true)
      }
    } catch {
      this.closeSseStream(stream, true)
    }
  }

  get sseStreamCount(): number {
    return this.sseStreams.size
  }

  private configureServerTimeouts(server: Server): void {
    server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS
    server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS
    server.keepAliveTimeout = HTTP_KEEPALIVE_TIMEOUT_MS
  }

  async start(): Promise<string> {
    if (this.server !== null) return this.url
    this.stopped = false
    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((error) => {
        writeJson(res, 500, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        })
      })
    })
    this.configureServerTimeouts(server)
    this.server = server
    try {
      const preferred = this.configuredPreferredPort
      try {
        this.listeningPort = await listenLoopback(server, preferred)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (preferred > 0 && (code === 'EADDRINUSE' || code === 'EACCES')) {
          this.listeningPort = await listenLoopback(server, 0)
        } else {
          throw error
        }
      }
      if (this.stopped) {
        this.server = null
        this.listeningPort = 0
        ;(server as Server & { closeAllConnections?: () => void }).closeAllConnections?.()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        throw new GinkoError('STAGE_UNAVAILABLE', '本机 MCP HTTP 服务已停止')
      }
      this.startSessionSweeper()
      return this.url
    } catch (error) {
      if (this.server === server) {
        this.server = null
        this.listeningPort = 0
      }
      ;(server as Server & { closeAllConnections?: () => void }).closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw error
    }
  }

  /**
   * 原子热重绑固定端口（0025）：串行互斥执行；先尝试绑定新端口，失败保留旧监听原样运行不中断服务。
   */
  async rebindPort(nextPort: number): Promise<string> {
    const run = this.rebindQueue.then(() => this.rebindPortInner(nextPort))
    this.rebindQueue = run.catch(() => {})
    return run
  }

  private async rebindPortInner(nextPort: number): Promise<string> {
    if (this.stopped) {
      throw new GinkoError('STAGE_UNAVAILABLE', '本机 MCP HTTP 服务已停止')
    }
    const target = Math.floor(nextPort)
    if (!Number.isInteger(target) || target < 1024 || target > 65_535) {
      throw new GinkoError('INVALID_INPUT', '端口必须是 1024–65535 之间的整数')
    }
    if (this.server !== null && this.listeningPort === target) {
      this.configuredPreferredPort = target
      return this.url
    }
    const nextServer = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((error) => {
        writeJson(res, 500, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        })
      })
    })
    this.configureServerTimeouts(nextServer)
    let boundPort: number
    try {
      boundPort = await listenLoopback(nextServer, target)
    } catch (error) {
      await new Promise<void>((resolve) => nextServer.close(() => resolve()))
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE' || code === 'EACCES') {
        throw new GinkoError('CAPACITY', `端口 ${target} 已被占用或无权监听，请更换其他端口`, {
          port: target,
          code,
        })
      }
      throw error
    }
    if (this.stopped) {
      ;(nextServer as Server & { closeAllConnections?: () => void }).closeAllConnections?.()
      await new Promise<void>((resolve) => nextServer.close(() => resolve()))
      throw new GinkoError('STAGE_UNAVAILABLE', '本机 MCP HTTP 服务已停止')
    }
    const prevServer = this.server
    this.server = nextServer
    this.listeningPort = boundPort
    this.configuredPreferredPort = target
    if (this.sweepTimer === null) this.startSessionSweeper()
    if (prevServer !== null) {
      ;(prevServer as Server & { closeAllConnections?: () => void }).closeAllConnections?.()
      await new Promise<void>((resolve) => prevServer.close(() => resolve()))
    }
    return this.url
  }

  disconnectClient(clientId: string): void {
    for (const stream of [...this.sseStreams]) {
      if (stream.clientId === clientId) this.closeSseStream(stream)
    }
    const victims: HttpSessionRecord[] = []
    for (const session of this.sessions.values()) {
      if (session.clientId === clientId) victims.push(session)
    }
    for (const session of victims) {
      this.closeSessionRecord(session, 'pairing_revoked')
    }
    for (const entry of this.activeRequests) {
      if (entry.clientId === clientId) {
        entry.abortController.abort(new Error('pairing_revoked'))
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.stopSessionSweeper()
    for (const stream of [...this.sseStreams]) {
      this.closeSseStream(stream)
    }
    const snapshot = [...this.sessions.values()]
    this.sessions.clear()
    for (const session of snapshot) {
      session.abortController.abort(new Error('server_stopped'))
      this.options.onSessionClosed?.(session)
    }
    for (const entry of this.activeRequests) {
      entry.abortController.abort(new Error('server_stopped'))
    }
    this.activeRequests.clear()
    const server = this.server
    this.server = null
    this.listeningPort = 0
    if (server !== null) {
      ;(server as Server & { closeAllConnections?: () => void }).closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    // 等待在途 rebindPort 感知 stopped 并关闭临时监听器，保证 stop() 后零残留监听。
    await this.rebindQueue.catch(() => {})
  }

  // ── HTTP 请求入口 ────────────────────────────────────────────────────────

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 1. 严格回环 Host 校验（防 DNS Rebinding）
    if (!isAllowedLoopbackHost(req.headers.host, this.listeningPort)) {
      writeJson(res, 403, { error: 'FORBIDDEN_HOST', message: '仅允许本机回环 Host 访问' })
      return
    }
    // 2. 拒绝一切浏览器 Origin（防 CSRF，不开放任何 CORS）
    if (hasForbiddenOrigin(req.headers.origin)) {
      writeJson(res, 403, { error: 'FORBIDDEN_ORIGIN', message: '禁止浏览器页面 Origin 访问本机 MCP 端点' })
      return
    }
    // 3. 路径匹配
    const pathname = (req.url ?? '').split('?', 1)[0]
    if (pathname !== MCP_HTTP_PATH) {
      writeJson(res, 404, { error: 'NOT_FOUND', message: `仅提供 ${MCP_HTTP_PATH} 端点` })
      return
    }
    // 4. Bearer 令牌鉴权
    const token = extractBearerToken(req.headers.authorization)
    const pairing = token !== null ? this.options.pairing.authenticate(token) : null
    if (pairing === null) {
      writeJson(
        res,
        401,
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32001,
            message: 'PAIRING_INVALID',
            data: { code: 'PAIRING_INVALID', message: '令牌未知或已吊销，请在 Ginko 设置中重新生成配对令牌' },
          },
        },
        { 'WWW-Authenticate': 'Bearer realm="ginko-mcp"' },
      )
      return
    }

    const method = (req.method ?? '').toUpperCase()
    if (method === 'GET') {
      this.handleGetSse(req, res, pairing.clientId)
      return
    }
    if (method === 'DELETE') {
      this.handleDelete(req, res, pairing.clientId)
      return
    }
    if (method !== 'POST') {
      writeEmpty(res, 405, { Allow: 'GET, POST, DELETE' })
      return
    }

    await this.handlePost(req, res, pairing.clientId, pairing.displayName)
  }

  private handleGetSse(req: IncomingMessage, res: ServerResponse, clientId: string): void {
    const accept = singleHeader(req.headers.accept) ?? ''
    if (!accept.toLowerCase().includes('text/event-stream')) {
      writeJson(res, 406, {
        error: 'NOT_ACCEPTABLE',
        message: 'GET /mcp SSE 通知流要求 Accept: text/event-stream',
      })
      return
    }
    const sessionId = singleHeader(req.headers['mcp-session-id'])
    if (sessionId === undefined) {
      writeJson(res, 400, { error: 'INVALID_INPUT', message: 'GET /mcp 需要 Mcp-Session-Id 头' })
      return
    }
    const session = this.sessions.get(sessionId)
    if (session === undefined) {
      writeJson(res, 404, { error: 'NOT_FOUND', message: 'MCP 会话不存在或已过期' })
      return
    }
    if (session.clientId !== clientId) {
      writeJson(res, 403, { error: 'GRANT_DENIED', message: '无权订阅其他客户端的 MCP 会话' })
      return
    }
    if (this.sseStreams.size >= MAX_SSE_STREAMS_TOTAL) {
      writeJson(res, 503, { error: 'CAPACITY', message: `活跃 SSE 通知流已达上限（${MAX_SSE_STREAMS_TOTAL}）` })
      return
    }
    let sessionStreams = 0
    for (const item of this.sseStreams) {
      if (item.sessionId === sessionId) sessionStreams += 1
    }
    if (sessionStreams >= MAX_SSE_STREAMS_PER_SESSION) {
      writeJson(res, 429, { error: 'CAPACITY', message: `单会话 SSE 通知流已达上限（${MAX_SSE_STREAMS_PER_SESSION}）` })
      return
    }

    req.setTimeout(0)
    res.setTimeout(0)
    session.lastUsedAt = Date.now()
    this.options.onClientActivity?.(clientId)
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'Mcp-Session-Id': session.sessionId,
    })
    res.flushHeaders?.()
    res.write(': ginko-mcp-stream-ready\n\n')

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        this.closeSseStream(entry)
        return
      }
      session.lastUsedAt = Date.now()
      this.writeSseFrame(entry, ': keepalive\n\n')
    }, SSE_HEARTBEAT_INTERVAL_MS)
    heartbeat.unref?.()

    const entry: SseStreamEntry = { sessionId: session.sessionId, clientId, res, heartbeat }
    this.sseStreams.add(entry)
    const onDone = () => this.closeSseStream(entry)
    res.once('close', onDone)
    req.once('close', onDone)
  }

  private closeSseStream(entry: SseStreamEntry, forceDestroy = false): void {
    if (!this.sseStreams.delete(entry)) return
    clearInterval(entry.heartbeat)
    if (!entry.res.writableEnded && !entry.res.destroyed) {
      try {
        if (forceDestroy) entry.res.destroy()
        else entry.res.end()
      } catch {
        // 忽略已断开响应
      }
    }
  }

  private handleDelete(req: IncomingMessage, res: ServerResponse, clientId: string): void {
    const sessionId = singleHeader(req.headers['mcp-session-id'])
    if (sessionId === undefined) {
      writeJson(res, 400, { error: 'INVALID_INPUT', message: 'DELETE /mcp 需要 Mcp-Session-Id 头' })
      return
    }
    const session = this.sessions.get(sessionId)
    if (session === undefined) {
      writeJson(res, 404, { error: 'NOT_FOUND', message: '会话不存在或已过期' })
      return
    }
    if (session.clientId !== clientId) {
      writeJson(res, 403, { error: 'GRANT_DENIED', message: '无权关闭其他客户端的 MCP 会话' })
      return
    }
    this.closeSessionRecord(session, 'client_closed')
    writeEmpty(res, 204)
  }

  private writeAbortedPostResponse(res: ServerResponse, clientId: string): void {
    if (res.writableEnded) return
    const revoked = this.options.pairing.get(clientId)?.revokedAt !== null
    if (revoked) {
      writeJson(res, 401, {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32001,
          message: 'PAIRING_INVALID',
          data: { code: 'PAIRING_INVALID', message: '令牌未知或已吊销，请在 Ginko 设置中重新生成配对令牌' },
        },
      })
    } else {
      writeJson(res, 503, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'MCP 会话已中止' },
      })
    }
  }

  private async handlePost(
    req: IncomingMessage,
    res: ServerResponse,
    clientId: string,
    displayName: string,
  ): Promise<void> {
    if (!isJsonContentType(req.headers['content-type'])) {
      writeJson(res, 415, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Content-Type 必须为 application/json' },
      })
      return
    }

    // 读请求体前先校验 Mcp-Session-Id 归属并立即占住在途并发槽位，避免并发慢速大包绕过并发上限。
    const requestedSessionId = singleHeader(req.headers['mcp-session-id'])
    let preReservedSession: HttpSessionRecord | null = null
    if (requestedSessionId !== undefined) {
      const existing = this.sessions.get(requestedSessionId)
      if (existing === undefined) {
        writeJson(res, 404, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'MCP 会话不存在或已失效，请重新初始化' },
        })
        return
      }
      if (existing.clientId !== clientId) {
        writeJson(res, 403, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Mcp-Session-Id 不属于当前配对令牌' },
        })
        return
      }
      if (existing.inFlight >= MAX_IN_FLIGHT_PER_SESSION) {
        writeJson(res, 429, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `单会话在途调用过多（上限 ${MAX_IN_FLIGHT_PER_SESSION}）` },
        })
        return
      }
      preReservedSession = existing
      preReservedSession.inFlight += 1
    } else if (this.countStatelessInFlightForClient(clientId) >= MAX_IN_FLIGHT_PER_SESSION) {
      writeJson(res, 429, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: `单客户端无状态在途调用过多（上限 ${MAX_IN_FLIGHT_PER_SESSION}）` },
      })
      return
    }

    // 每请求独立子 AbortController：单 POST 客户端断开仅中止本次调用，不误杀同持久会话其他在途请求；
    // 持久会话关闭 / 配对吊销 / 停机则级联中止所有子控制器（含正在上传的请求体）。
    const reqAbort = new AbortController()
    const activeEntry: ActiveRequestEntry = {
      clientId,
      persistent: preReservedSession !== null,
      abortController: reqAbort,
    }
    this.activeRequests.add(activeEntry)
    let boundSession: McpRpcSession | null = preReservedSession
    let boundPersistent = preReservedSession !== null
    const sessionAbortRef: { cleanup: (() => void) | null } = { cleanup: null }
    const clearSessionAbort = () => {
      sessionAbortRef.cleanup?.()
      sessionAbortRef.cleanup = null
    }
    const bindSessionAbort = (target: McpRpcSession) => {
      clearSessionAbort()
      const onSessionAbort = () => {
        reqAbort.abort(target.abortController.signal.reason)
      }
      if (target.abortController.signal.aborted) {
        reqAbort.abort(target.abortController.signal.reason)
      } else {
        target.abortController.signal.addEventListener('abort', onSessionAbort, { once: true })
        sessionAbortRef.cleanup = () => target.abortController.signal.removeEventListener('abort', onSessionAbort)
      }
    }
    if (preReservedSession !== null) bindSessionAbort(preReservedSession)
    const onResponseClose = () => {
      if (!res.writableEnded) {
        reqAbort.abort(new Error('client_disconnected'))
      }
    }
    res.once('close', onResponseClose)

    let session: McpRpcSession | null = null
    let persistent = false
    let sessionIdHeader: string | undefined
    let isBatch = false
    const responses: Array<Record<string, unknown>> = []
    try {
      let rawBody: string
      try {
        rawBody = await readBodyText(req, this.options.maxBodyBytes, reqAbort.signal)
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          writeJson(res, 413, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: `frame too large（上限 ${this.options.maxBodyBytes} 字节）` },
          })
          return
        }
        if (error instanceof RequestAbortedError || reqAbort.signal.aborted) {
          this.writeAbortedPostResponse(res, clientId)
          return
        }
        throw error
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(rawBody)
      } catch {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'parse error' },
        })
        return
      }

      isBatch = Array.isArray(parsed)
      const rawItems: unknown[] = Array.isArray(parsed) ? (parsed as unknown[]) : [parsed]
      if (rawItems.length === 0 || !rawItems.every(isRpcObject)) {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'invalid JSON-RPC request' },
        })
        return
      }
      if (isBatch && rawItems.length > MAX_JSONRPC_BATCH_SIZE) {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `批量请求超过上限（${MAX_JSONRPC_BATCH_SIZE}）` },
        })
        return
      }
      const requests: readonly JsonRpcRequest[] = rawItems

      const sessionResult = this.resolveSession(req, clientId, displayName, requests)
      if (!sessionResult.ok) {
        writeJson(res, sessionResult.statusCode, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: sessionResult.message },
        })
        return
      }

      session = sessionResult.session
      persistent = sessionResult.persistent
      sessionIdHeader = sessionResult.sessionIdHeader

      if (session !== preReservedSession) {
        session.inFlight += 1
        boundSession = session
        boundPersistent = persistent
        activeEntry.persistent = persistent
        bindSessionAbort(session)
      }

      this.options.onClientActivity?.(clientId)
      const rpcSession: McpRpcSession = {
        clientId: session.clientId,
        clientDisplayName: session.clientDisplayName,
        connectionId: session.connectionId,
        inFlight: session.inFlight,
        abortController: reqAbort,
        ...(session.negotiatedProtocolVersion !== undefined
          ? { negotiatedProtocolVersion: session.negotiatedProtocolVersion }
          : {}),
      }
      for (const rpc of requests) {
        if (reqAbort.signal.aborted) break
        const reply = await this.options.dispatchRpc(rpcSession, rpc)
        if (rpcSession.negotiatedProtocolVersion !== undefined) {
          session.negotiatedProtocolVersion = rpcSession.negotiatedProtocolVersion
        }
        if (reply !== null) responses.push(reply)
      }
    } finally {
      res.off('close', onResponseClose)
      clearSessionAbort()
      this.activeRequests.delete(activeEntry)
      if (boundSession !== null) {
        boundSession.inFlight -= 1
        if (boundPersistent) {
          const persisted = this.sessions.get(boundSession.connectionId)
          if (persisted !== undefined) persisted.lastUsedAt = Date.now()
        }
      }
    }

    if (session === null) return

    if (reqAbort.signal.aborted) {
      if (!persistent && this.options.hasTasksForConnection(session.connectionId)) {
        this.options.onSessionClosed?.(session)
      }
      this.writeAbortedPostResponse(res, clientId)
      return
    }

    // 若无状态单次请求创建了 Tasks，复核未吊销且会话未超上限后再提升为持久化会话。
    let effectiveSessionId = sessionIdHeader
    if (!persistent && this.options.hasTasksForConnection(session.connectionId)) {
      const pairingRecord = this.options.pairing.get(clientId)
      if (pairingRecord === null || pairingRecord.revokedAt !== null) {
        this.options.onSessionClosed?.(session)
        writeJson(res, 401, {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32001,
            message: 'PAIRING_INVALID',
            data: { code: 'PAIRING_INVALID', message: '令牌未知或已吊销，请在 Ginko 设置中重新生成配对令牌' },
          },
        })
        return
      }
      if (this.sessions.size >= MAX_HTTP_SESSIONS) {
        this.options.onSessionClosed?.(session)
        writeJson(res, 503, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `活跃 MCP 会话已达上限（${MAX_HTTP_SESSIONS}）` },
        })
        return
      }
      if (this.countSessionsForClient(clientId) >= MAX_HTTP_SESSIONS_PER_CLIENT) {
        this.options.onSessionClosed?.(session)
        writeJson(res, 429, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `单客户端活跃 MCP 会话已达上限（${MAX_HTTP_SESSIONS_PER_CLIENT}）` },
        })
        return
      }
      const promoted: HttpSessionRecord = {
        ...session,
        sessionId: session.connectionId,
        clientId,
        clientDisplayName: displayName,
        lastUsedAt: Date.now(),
      }
      this.sessions.set(promoted.sessionId, promoted)
      this.options.onSessionOpened?.(clientId)
      effectiveSessionId = promoted.sessionId
    }

    const headers = effectiveSessionId !== undefined ? { 'Mcp-Session-Id': effectiveSessionId } : undefined
    if (responses.length === 0) {
      writeEmpty(res, 202, headers)
      return
    }
    writeJson(res, 200, isBatch ? responses : responses[0], headers)
  }

  private resolveSession(
    req: IncomingMessage,
    clientId: string,
    displayName: string,
    requests: readonly JsonRpcRequest[],
  ):
    | { ok: true; session: McpRpcSession; persistent: boolean; sessionIdHeader?: string }
    | { ok: false; statusCode: number; message: string } {
    const requestedSessionId = singleHeader(req.headers['mcp-session-id'])
    if (requestedSessionId !== undefined) {
      const existing = this.sessions.get(requestedSessionId)
      if (existing === undefined) {
        return { ok: false, statusCode: 404, message: 'MCP 会话不存在或已失效，请重新初始化' }
      }
      if (existing.clientId !== clientId) {
        return { ok: false, statusCode: 403, message: 'Mcp-Session-Id 不属于当前配对令牌' }
      }
      existing.lastUsedAt = Date.now()
      return { ok: true, session: existing, persistent: true, sessionIdHeader: existing.sessionId }
    }

    const shouldCreatePersistent = requests.some(
      (item) => item.method === 'initialize' || item.method === 'server/discover',
    )
    if (shouldCreatePersistent) {
      if (this.sessions.size >= MAX_HTTP_SESSIONS) {
        return { ok: false, statusCode: 503, message: `活跃 MCP 会话已达上限（${MAX_HTTP_SESSIONS}）` }
      }
      if (this.countSessionsForClient(clientId) >= MAX_HTTP_SESSIONS_PER_CLIENT) {
        return {
          ok: false,
          statusCode: 429,
          message: `单客户端活跃 MCP 会话已达上限（${MAX_HTTP_SESSIONS_PER_CLIENT}）`,
        }
      }
      const sessionId = `mcp_${randomUUID().replace(/-/g, '')}`
      const created: HttpSessionRecord = {
        sessionId,
        connectionId: sessionId,
        clientId,
        clientDisplayName: displayName,
        inFlight: 0,
        abortController: new AbortController(),
        lastUsedAt: Date.now(),
      }
      this.sessions.set(sessionId, created)
      this.options.onSessionOpened?.(clientId)
      return { ok: true, session: created, persistent: true, sessionIdHeader: sessionId }
    }

    // 兼容不维护 Mcp-Session-Id 的无状态客户端：按单次请求临时上下文执行。
    const ephemeralId = `http_${randomUUID().replace(/-/g, '')}`
    return {
      ok: true,
      session: {
        connectionId: ephemeralId,
        clientId,
        clientDisplayName: displayName,
        inFlight: 0,
        abortController: new AbortController(),
      },
      persistent: false,
    }
  }

  private countSessionsForClient(clientId: string): number {
    let count = 0
    for (const session of this.sessions.values()) {
      if (session.clientId === clientId) count += 1
    }
    return count
  }

  private countStatelessInFlightForClient(clientId: string): number {
    let count = 0
    for (const entry of this.activeRequests) {
      if (!entry.persistent && entry.clientId === clientId) count += 1
    }
    return count
  }

  private closeSessionRecord(session: HttpSessionRecord, reason: string): void {
    if (!this.sessions.delete(session.sessionId)) return
    for (const stream of [...this.sseStreams]) {
      if (stream.sessionId === session.sessionId) this.closeSseStream(stream)
    }
    session.abortController.abort(new Error(reason))
    this.options.onSessionClosed?.(session)
  }

  private startSessionSweeper(): void {
    if (this.sweepTimer !== null) return
    const timer = setInterval(() => {
      const now = Date.now()
      for (const session of [...this.sessions.values()]) {
        if (session.inFlight > 0) continue
        if (this.options.hasTasksForConnection(session.connectionId)) continue
        if (now - session.lastUsedAt >= HTTP_SESSION_IDLE_TTL_MS) {
          this.closeSessionRecord(session, 'session_idle_timeout')
        }
      }
    }, HTTP_SESSION_SWEEP_INTERVAL_MS)
    timer.unref?.()
    this.sweepTimer = timer
  }

  private stopSessionSweeper(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
  }
}
