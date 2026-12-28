/**
 * 本机回环 MCP Streamable HTTP 传输层回归测试（`decisions/0057`）：
 * 1. 协议闭环：modern `server/discover`、legacy `initialize`、notification 202、`tools/list`、`tools/call`、`DELETE` 204、`GET` 405；
 * 2. 同一令牌多路并发接入（独立 `Mcp-Session-Id`，互不干扰，全关才触发 `onClientDisconnected`）；
 * 3. 安全红线：Host 校验（防 DNS Rebinding）、拒绝 Origin（防 CSRF）、Bearer 鉴权、跨令牌冒用 session、吊销即踢；
 * 4. 端口冲突自动回退随机回环端口。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  request as httpRequest,
  type Server as HttpServer,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  GrantService,
  M1_CAPABILITY_SPECS,
  PairingService,
} from '@ginko/control-plane'
import { McpServer } from '../../src/adapters/mcp/mcp-server'

type RawHttpResponse = {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

function sendRawHttp(options: {
  port: number
  method: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        })
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

type TestHarness = {
  server: McpServer
  pairing: PairingService
  token: string
  clientId: string
  port: number
  connectedEvents: string[]
  disconnectedEvents: string[]
}

const activeServers: McpServer[] = []
const extraHttpServers: HttpServer[] = []
const tempDirs: string[] = []

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop()
    if (s !== undefined) await s.stop()
  }
  while (extraHttpServers.length > 0) {
    const s = extraHttpServers.pop()
    if (s !== undefined) await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

async function createHttpHarness(
  preferredPort = 0,
  overrides: {
    onSessionList?: (input: unknown, inv: { signal?: AbortSignal }) => Promise<unknown>
    onSettingsGet?: (input: unknown, inv: { signal?: AbortSignal }) => Promise<unknown>
  } = {},
): Promise<
  TestHarness & {
    registry: CapabilityRegistry
    grants: GrantService
  }
> {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
  const pairing = new PairingService({ store, clock })
  const grants = new GrantService({ store, clock })
  const confirmations = new ConfirmationService({ store, grants, clock })
  const auditDir = mkdtempSync(join(tmpdir(), 'ginko-http-audit-'))
  tempDirs.push(auditDir)
  const audit = new AuditLog({ dir: auditDir, clock })
  const gate = new ControlGate({
    registry,
    grants,
    confirmations,
    audit,
    clock,
    lookups: {
      lookupSession: () => true,
      lookupTab: () => null,
      lookupBookmark: () => null,
      lookupDownload: () => null,
      lookupEntity: () => ({ sessionId: 'ses_1' }),
      resolveWindowActiveTarget: () => null,
      isPageEvaluateAllowed: () => false,
    },
  })
  registry.bind('session_list', (input, inv) =>
    overrides.onSessionList ? overrides.onSessionList(input, inv) : Promise.resolve({ sessions: [] }),
  )
  registry.bind('settings_get', (input, inv) =>
    overrides.onSettingsGet ? overrides.onSettingsGet(input, inv) : Promise.resolve({ theme: 'system' }),
  )

  const connectedEvents: string[] = []
  const disconnectedEvents: string[] = []
  const server = new McpServer({
    socketPath: '',
    http: { enabled: true, preferredPort },
    registry,
    pairing,
    grants,
    gate,
    version: '0.2.1-test',
    onClientConnected: (clientId) => connectedEvents.push(clientId),
    onClientDisconnected: (clientId) => disconnectedEvents.push(clientId),
  })
  await server.start()
  activeServers.push(server)

  const created = pairing.create({ displayName: '通用 MCP 接入', harnessKind: 'generic' })
  const url = new URL(server.httpUrl)
  return {
    server,
    pairing,
    registry,
    grants,
    token: created.token,
    clientId: created.pairing.clientId,
    port: Number(url.port),
    connectedEvents,
    disconnectedEvents,
  }
}

describe('MCP 本机回环 Streamable HTTP 传输层', () => {
  it('完整闭环：discover / initialize / notification 202 / tools/list / tools/call / GET 405 / DELETE 204', async () => {
    const h = await createHttpHarness()
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${h.token}`,
    }

    // 1. modern server/discover 建会话并返回 Mcp-Session-Id
    const discover = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }),
    })
    expect(discover.statusCode).toBe(200)
    const sessionId = discover.headers['mcp-session-id']
    expect(typeof sessionId).toBe('string')
    expect(JSON.parse(discover.body)).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2026-07-28', serverInfo: { name: 'ginko' } },
    })

    // 2. legacy initialize 回显代次
    const init = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { ...authHeaders, 'Mcp-Session-Id': String(sessionId) },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      }),
    })
    expect(init.statusCode).toBe(200)
    expect(JSON.parse(init.body)).toMatchObject({
      result: { protocolVersion: '2025-11-25' },
    })

    // 3. notification（无 id）返 202
    const notif = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { ...authHeaders, 'Mcp-Session-Id': String(sessionId) },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    expect(notif.statusCode).toBe(202)
    expect(notif.body).toBe('')

    // 4. tools/list 与 tools/call（legacy initialize 会话严格隔离 modern 扩展字段，外部工具收敛为 20 条）
    const list = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { ...authHeaders, 'Mcp-Session-Id': String(sessionId) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    })
    expect(list.statusCode).toBe(200)
    const listBody = JSON.parse(list.body) as { result: { tools: unknown[]; resultType?: string } }
    expect(listBody.result.resultType).toBeUndefined()
    expect(listBody.result.tools).toHaveLength(20)

    const call = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { ...authHeaders, 'Mcp-Session-Id': String(sessionId) },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'session_list', arguments: {} },
      }),
    })
    expect(call.statusCode).toBe(200)
    const callBody = JSON.parse(call.body) as { result: { isError: boolean; content: Array<{ text: string }> } }
    expect(callBody.result.isError).toBe(false)
    expect(JSON.parse(callBody.result.content[0]?.text ?? '{}')).toEqual({ ok: true, data: { sessions: [] } })

    // 5. GET /mcp 缺少 Accept: text/event-stream 时返回 406（携带 SSE Accept + Session 时开启真正 SSE 流）
    const getRes = await sendRawHttp({
      port: h.port,
      method: 'GET',
      path: '/mcp',
      headers: { Authorization: `Bearer ${h.token}`, 'Mcp-Session-Id': String(sessionId) },
    })
    expect(getRes.statusCode).toBe(406)

    // 6. DELETE /mcp 返 204，再复用该 sessionId 返 404
    const delRes = await sendRawHttp({
      port: h.port,
      method: 'DELETE',
      path: '/mcp',
      headers: { Authorization: `Bearer ${h.token}`, 'Mcp-Session-Id': String(sessionId) },
    })
    expect(delRes.statusCode).toBe(204)
    expect(h.disconnectedEvents).toEqual([h.clientId])

    const stale = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { ...authHeaders, 'Mcp-Session-Id': String(sessionId) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
    })
    expect(stale.statusCode).toBe(404)
  })

  it('同一配对令牌支持多客户端并发会话；兼容无 Mcp-Session-Id 的无状态请求', async () => {
    const h = await createHttpHarness()
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${h.token}`,
    }

    const [initA, initB] = await Promise.all([
      sendRawHttp({
        port: h.port,
        method: 'POST',
        path: '/mcp',
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 'a1', method: 'initialize', params: {} }),
      }),
      sendRawHttp({
        port: h.port,
        method: 'POST',
        path: '/mcp',
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 'b1', method: 'initialize', params: {} }),
      }),
    ])
    const sidA = String(initA.headers['mcp-session-id'])
    const sidB = String(initB.headers['mcp-session-id'])
    expect(sidA).not.toBe(sidB)
    expect(h.server.connectionCount).toBe(2)

    // 两个会话并发调用 + 一个无状态调用并行执行
    const [resA, resB, resStateless] = await Promise.all([
      sendRawHttp({
        port: h.port,
        method: 'POST',
        path: '/mcp',
        headers: { ...authHeaders, 'Mcp-Session-Id': sidA },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'a2',
          method: 'tools/call',
          params: { name: 'session_list', arguments: {} },
        }),
      }),
      sendRawHttp({
        port: h.port,
        method: 'POST',
        path: '/mcp',
        headers: { ...authHeaders, 'Mcp-Session-Id': sidB },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'b2',
          method: 'tools/call',
          params: { name: 'settings_get', arguments: {} },
        }),
      }),
      sendRawHttp({
        port: h.port,
        method: 'POST',
        path: '/mcp',
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 's1', method: 'ping' }),
      }),
    ])
    expect(resA.statusCode).toBe(200)
    expect(resB.statusCode).toBe(200)
    expect(resStateless.statusCode).toBe(200)
    expect(JSON.parse(resStateless.body)).toEqual({ jsonrpc: '2.0', id: 's1', result: {} })

    // 关闭会话 A：因会话 B 仍在线，不得误报下线
    await sendRawHttp({
      port: h.port,
      method: 'DELETE',
      path: '/mcp',
      headers: { Authorization: `Bearer ${h.token}`, 'Mcp-Session-Id': sidA },
    })
    expect(h.disconnectedEvents).toEqual([])
    expect(h.server.connectionCount).toBe(1)

    // 关闭最后一个会话 B：触发下线
    await sendRawHttp({
      port: h.port,
      method: 'DELETE',
      path: '/mcp',
      headers: { Authorization: `Bearer ${h.token}`, 'Mcp-Session-Id': sidB },
    })
    expect(h.disconnectedEvents).toEqual([h.clientId])
  })

  it('安全防线：拒绝非回环 Host、拒绝浏览器 Origin、拒绝无效/吊销令牌与跨令牌冒用会话', async () => {
    const h = await createHttpHarness()

    // 1. 伪造非回环 Host（DNS Rebinding）→ 403
    const badHost = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `evil.example:${h.port}`,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(badHost.statusCode).toBe(403)

    // 2. 携带浏览器 Origin（CSRF）→ 403 且无 CORS 放行头
    for (const origin of ['https://evil.example', `http://127.0.0.1:${h.port}`, 'null']) {
      const withOrigin = await sendRawHttp({
        port: h.port,
        method: 'POST',
        path: '/mcp',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${h.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
      expect(withOrigin.statusCode).toBe(403)
      expect(withOrigin.headers['access-control-allow-origin']).toBeUndefined()
    }

    // 3. 缺令牌 / 错令牌 → 401 PAIRING_INVALID
    const noAuth = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(noAuth.statusCode).toBe(401)
    expect(JSON.parse(noAuth.body)).toMatchObject({ error: { message: 'PAIRING_INVALID' } })

    // 4. 跨配对令牌冒用他人的 Mcp-Session-Id → 403
    const init = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${h.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    const sid = String(init.headers['mcp-session-id'])
    const other = h.pairing.create({ displayName: '其他客户端', harnessKind: 'generic' })
    const hijack = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${other.token}`,
        'Mcp-Session-Id': sid,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    })
    expect(hijack.statusCode).toBe(403)

    // 5. 吊销配对并 disconnectClient → 立刻失效且返回 401
    h.pairing.revoke(h.clientId)
    h.server.disconnectClient(h.clientId)
    expect(h.server.connectionCount).toBe(0)
    const afterRevoke = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.token}`,
        'Mcp-Session-Id': sid,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    })
    expect(afterRevoke.statusCode).toBe(401)
  })

  it('首选端口被占用时自动回退随机回环端口，不阻断启动', async () => {
    const blocker = createHttpServer()
    extraHttpServers.push(blocker)
    const occupiedPort = await new Promise<number>((resolve, reject) => {
      blocker.once('error', reject)
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address() as AddressInfo
        resolve(addr.port)
      })
    })

    const h = await createHttpHarness(occupiedPort)
    expect(h.port).toBeGreaterThan(0)
    expect(h.port).not.toBe(occupiedPort)
    expect(h.server.httpUrl).toBe(`http://127.0.0.1:${h.port}/mcp`)

    const res = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${h.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(res.statusCode).toBe(200)
  })

  it('吊销配对立即中止无状态在途请求与批量请求后续项，且不晋升超限会话', async () => {
    let releaseCall!: () => void
    let callStarted!: () => void
    const startedPromise = new Promise<void>((resolve) => {
      callStarted = resolve
    })
    const abortedSignals: boolean[] = []
    const h = await createHttpHarness(0, {
      onSessionList: async (_input, inv) => {
        callStarted()
        await new Promise<void>((resolve) => {
          if (inv.signal?.aborted) {
            abortedSignals.push(true)
            resolve()
            return
          }
          inv.signal?.addEventListener(
            'abort',
            () => {
              abortedSignals.push(true)
              resolve()
            },
            { once: true },
          )
          releaseCall = resolve
        })
        return { sessions: [] }
      },
    })

    // 1. 无状态在途请求遭遇 revoke + disconnectClient → abortSignal 触发，返回 401，且不建持久化会话
    const inFlightPromise = sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${h.token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'session_list', arguments: {} },
      }),
    })
    await startedPromise
    h.pairing.revoke(h.clientId)
    h.server.disconnectClient(h.clientId)
    releaseCall?.()
    const inFlightRes = await inFlightPromise
    expect(abortedSignals).toEqual([true])
    expect(inFlightRes.statusCode).toBe(401)
    expect(h.server.connectionCount).toBe(0)

    // 2. 批量请求超过上限（>32）→ 400；第 1 条执行期间被吊销则不执行第 2 条
    let secondCallCount = 0
    let batchStarted!: () => void
    const batchStartedPromise = new Promise<void>((resolve) => {
      batchStarted = resolve
    })
    const hBatch = await createHttpHarness(0, {
      onSessionList: async (_input, inv) => {
        batchStarted()
        await new Promise<void>((resolve) => {
          inv.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return { sessions: [] }
      },
      onSettingsGet: async () => {
        secondCallCount += 1
        return { theme: 'system' }
      },
    })
    const oversizeBatch = await sendRawHttp({
      port: hBatch.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hBatch.token}` },
      body: JSON.stringify(Array.from({ length: 33 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }))),
    })
    expect(oversizeBatch.statusCode).toBe(400)

    const batchPromise = sendRawHttp({
      port: hBatch.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hBatch.token}` },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 'b1', method: 'tools/call', params: { name: 'session_list', arguments: {} } },
        { jsonrpc: '2.0', id: 'b2', method: 'tools/call', params: { name: 'settings_get', arguments: {} } },
      ]),
    })
    await batchStartedPromise
    hBatch.pairing.revoke(hBatch.clientId)
    hBatch.server.disconnectClient(hBatch.clientId)
    const batchRes = await batchPromise
    expect(batchRes.statusCode).toBe(401)
    expect(secondCallCount).toBe(0)

    // 3. 会话达全局上限（64，每客户端上限 16，用 4 个配对客户端填满）时无状态请求创建 Task 不突破上限（返回 503 并清理任务）
    const hCap = await createHttpHarness()
    const capTokens = [
      hCap.token,
      hCap.pairing.create({ displayName: 'CapClient-2', harnessKind: 'generic' }).token,
      hCap.pairing.create({ displayName: 'CapClient-3', harnessKind: 'generic' }).token,
      hCap.pairing.create({ displayName: 'CapClient-4', harnessKind: 'generic' }).token,
    ]
    for (let c = 0; c < capTokens.length; c += 1) {
      for (let i = 0; i < 16; i += 1) {
        const initRes = await sendRawHttp({
          port: hCap.port,
          method: 'POST',
          path: '/mcp',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${capTokens[c]}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: c * 16 + i, method: 'initialize', params: {} }),
        })
        expect(initRes.statusCode).toBe(200)
      }
    }
    expect(hCap.server.connectionCount).toBe(64)

    hCap.registry.register({
      id: 'alpha_import_file',
      tier: 'data.write',
      description: '动态插件导入文件',
      targetKind: 'entity',
      taskSupport: 'optional',
      inputSchema: {
        type: 'object',
        properties: {
          entityRef: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['entityRef', 'path'],
        additionalProperties: false,
      },
      handler: async () => ({ imported: 1 }),
    })
    const overflowTask = await sendRawHttp({
      port: hCap.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hCap.token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'task_overflow',
        method: 'tools/call',
        params: {
          name: 'alpha_import_file',
          arguments: { entityRef: 'workspace.shop:shp_1', path: '/tmp/a.csv' },
          _meta: {
            'io.modelcontextprotocol/clientCapabilities': {
              extensions: { 'io.modelcontextprotocol/tasks': {} },
            },
          },
        },
      }),
    })
    expect(overflowTask.statusCode).toBe(503)
    expect(hCap.server.connectionCount).toBe(64)

    // 4. 空闲 keep-alive 连接不阻塞 stop() 停机
    const agent = new HttpAgent({ keepAlive: true })
    try {
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: hCap.port,
            method: 'POST',
            path: '/mcp',
            agent,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hCap.token}` },
          },
          (res) => {
            res.resume()
            res.on('end', () => resolve())
          },
        )
        req.on('error', reject)
        req.write(JSON.stringify({ jsonrpc: '2.0', id: 'ka', method: 'ping' }))
        req.end()
      })
      const startedStopAt = Date.now()
      await hCap.server.stop()
      expect(Date.now() - startedStopAt).toBeLessThan(1_000)
    } finally {
      agent.destroy()
    }
  })
})
