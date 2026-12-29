/**
 * MCP 协议层与传输层隐式不变量回归测试（CP-C7, CP-C10, CP-C12, CP-C14）。
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'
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
import { MAX_HTTP_SESSIONS_PER_CLIENT } from '../../src/adapters/mcp/http-transport'
import { McpServer } from '../../src/adapters/mcp/mcp-server'
import { McpTaskStore } from '../../src/adapters/mcp/tasks'
import { resolveMcpEndpointPath } from '../../src/mcp/socket-path'

function testMcpEndpoint(dir: string): string {
  return resolveMcpEndpointPath(process.platform, dir, randomUUID().replace(/-/g, '').slice(0, 12))
}

const TASKS_META = {
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
}

const activeServers: McpServer[] = []
const extraServers: HttpServer[] = []
const openSockets: Socket[] = []
const tempDirs: string[] = []

afterEach(async () => {
  while (openSockets.length > 0) openSockets.pop()?.destroy()
  while (activeServers.length > 0) {
    const s = activeServers.pop()
    if (s !== undefined) await s.stop()
  }
  while (extraServers.length > 0) {
    const s = extraServers.pop()
    if (s !== undefined) await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()
    if (d !== undefined) rmSync(d, { recursive: true, force: true })
  }
})

function sendRawHttp(options: {
  port: number
  method: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }> {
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
        res.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk))
        res.on('end', () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function createFullHarness(
  options: {
    uds?: boolean
    http?: boolean
    onSessionList?: (input: unknown, inv: { signal?: AbortSignal }) => Promise<unknown>
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-mcp-inv-'))
  tempDirs.push(dir)
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
  const pairing = new PairingService({ store, clock })
  const grants = new GrantService({ store, clock })
  const confirmations = new ConfirmationService({ store, clock, grants })
  const audit = new AuditLog({ dir: join(dir, 'audit'), clock })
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
    },
  })
  registry.bind('session_list', ((input: unknown, inv: { signal?: AbortSignal }) =>
    options.onSessionList ? options.onSessionList(input, inv) : Promise.resolve({ sessions: [] })) as never)
  const socketPath = options.uds ? testMcpEndpoint(dir) : ''
  const server = new McpServer({
    socketPath,
    ...(options.http ? { http: { enabled: true, preferredPort: 0 } } : {}),
    registry,
    pairing,
    grants,
    gate,
    version: '0.2.5-test',
  })
  await server.start()
  activeServers.push(server)
  const created = pairing.create({ displayName: 'ClientA', harnessKind: 'generic' })
  return {
    server,
    socketPath,
    port: server.httpPort ?? 0,
    pairing,
    grants,
    registry,
    gate,
    clientId: created.pairing.clientId,
    token: created.token,
  }
}

describe('CP-C7：UDS 与 HTTP 配对吊销语义一致（未调 disconnectClient 亦立即阻断）', () => {
  it('已握手 UDS 连接在 pairing_revoke 后，下一次 tools/list 或 tools/call 立即返 PAIRING_INVALID', async () => {
    const h = await createFullHarness({ uds: true })
    const socket = connect(h.socketPath)
    openSockets.push(socket)
    socket.setEncoding('utf8')

    let buf = ''
    const replies: Array<Record<string, unknown>> = []
    let waiter: ((msg: Record<string, unknown>) => void) | null = null
    socket.on('data', (chunk: string) => {
      buf += chunk
      for (;;) {
        const idx = buf.indexOf('\n')
        if (idx < 0) return
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line === '') continue
        const parsed = JSON.parse(line) as Record<string, unknown>
        if (waiter !== null) {
          const fn = waiter
          waiter = null
          fn(parsed)
        } else {
          replies.push(parsed)
        }
      }
    })
    const nextMsg = () =>
      replies.length > 0
        ? Promise.resolve(replies.shift()!)
        : new Promise<Record<string, unknown>>((resolve) => {
            waiter = resolve
          })

    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve())
      socket.once('error', reject)
    })
    socket.write(`${JSON.stringify({ type: 'hello', token: h.token })}\n`)
    const hello = await nextMsg()
    expect(hello['ok']).toBe(true)

    // 吊销前 tools/call 正常返回
    socket.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_list', arguments: {} } })}\n`,
    )
    const before = await nextMsg()
    expect((before['result'] as { isError: boolean }).isError).toBe(false)

    // 只吊销 pairing，故意不调用 server.disconnectClient(h.clientId)
    h.pairing.revoke(h.clientId)

    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`)
    const after = await nextMsg()
    expect(after['error']).toMatchObject({ code: -32001, message: 'PAIRING_INVALID' })
  })
})

describe('CP-C10：McpTaskStore 与 McpServer 终态吸收（terminal status 永不回退）', () => {
  it('McpTaskStore 终态 completed / failed / cancelled 拒绝所有后续状态覆写', () => {
    const store = new McpTaskStore()
    const t1 = store.create({ capability: 'alpha_import_file', clientId: 'c1', connectionId: 'conn1', args: {} })
    store.fail(t1, { code: -32000, message: 'swept' }, '已超时')
    expect(t1.status).toBe('failed')

    store.markWorking(t1, 'reopen')
    expect(t1.status).toBe('failed')
    store.markInputRequired(t1, 'conf_x', 'need input')
    expect(t1.status).toBe('failed')
    expect(t1.inputRequests).toBeUndefined()
    store.complete(t1, { ok: true })
    expect(t1.status).toBe('failed')
    expect(t1.result).toBeUndefined()
    store.cancel(t1)
    expect(t1.status).toBe('failed')

    const t2 = store.create({ capability: 'alpha_import_file', clientId: 'c1', connectionId: 'conn1', args: {} })
    store.complete(t2, { ok: true })
    store.fail(t2, { code: -32000, message: 'late fail' })
    expect(t2.status).toBe('completed')
  })

  it('在途任务被 sweepStale 置 failed 后，迟到的 gate.execute 结果不得覆盖终态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-task-term-'))
    tempDirs.push(dir)
    const socketPath = testMcpEndpoint(dir)

    let resolveGate!: (value: { ok: true; data: { done: true } }) => void
    const gatePromise = new Promise<{ ok: true; data: { done: true } }>((resolve) => {
      resolveGate = resolve
    })
    const fakeGate = {
      execute: () => gatePromise,
    }
    const registry = new CapabilityRegistry()
    registry.register({
      id: 'alpha_import_file',
      tier: 'data.write',
      targetKind: 'entity',
      taskSupport: 'optional',
      description: '导入',
      inputSchema: {
        type: 'object',
        properties: { entityRef: { type: 'string' } },
        required: ['entityRef'],
        additionalProperties: false,
      },
      handler: () => ({ done: true }),
    })

    const server = new McpServer({
      socketPath,
      registry,
      pairing: {
        authenticate: () => ({ clientId: 'c1', displayName: 'C1' }),
      } as unknown as PairingService,
      grants: { listForClient: () => [] } as unknown as GrantService,
      gate: fakeGate as unknown as ControlGate,
      version: '0.0.0-test',
    })
    await server.start()
    activeServers.push(server)

    const socket = connect(socketPath)
    openSockets.push(socket)
    socket.setEncoding('utf8')
    let buf = ''
    const queue: Array<Record<string, unknown>> = []
    let waiter: ((m: Record<string, unknown>) => void) | null = null
    socket.on('data', (chunk: string) => {
      buf += chunk
      for (;;) {
        const idx = buf.indexOf('\n')
        if (idx < 0) return
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line === '') continue
        const parsed = JSON.parse(line) as Record<string, unknown>
        if (waiter !== null) {
          const fn = waiter
          waiter = null
          fn(parsed)
        } else queue.push(parsed)
      }
    })
    const nextMsg = () =>
      queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<Record<string, unknown>>((resolve) => {
            waiter = resolve
          })

    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve())
      socket.once('error', reject)
    })
    socket.write(`${JSON.stringify({ type: 'hello', token: 'tok' })}\n`)
    await nextMsg()

    socket.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'alpha_import_file', arguments: { entityRef: 'workspace.shop:shp_1' }, _meta: TASKS_META },
      })}\n`,
    )
    const created = await nextMsg()
    const taskId = String((created['result'] as Record<string, unknown>)['taskId'])

    // 模拟 sweepStale 将任务收口为 failed（通过内部 tasks 触发）
    const internalTasks = (server as unknown as { tasks: McpTaskStore }).tasks
    const record = internalTasks.get(taskId)!
    internalTasks.fail(record, { code: -32000, message: 'swept_stale' }, '已超时')
    expect(record.status).toBe('failed')

    // 迟到的 gate.execute 完成返回 ok: true，不能把 failed 覆写回 completed
    resolveGate({ ok: true, data: { done: true } })
    await new Promise((r) => setTimeout(r, 20))

    socket.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { taskId, _meta: TASKS_META } })}\n`,
    )
    const finalResp = await nextMsg()
    expect((finalResp['result'] as Record<string, unknown>)['status']).toBe('failed')
  })
})

describe('CP-C12（MCP 侧）：tools/call 非对象 arguments 被拒绝', () => {
  it('arguments 为数字 / 数组 / null 时返回 INVALID_INPUT 工具错误', async () => {
    const h = await createFullHarness({ http: true })
    for (const badArgs of [123, [], null]) {
      const res = await sendRawHttp({
        port: h.port,
        method: 'POST',
        path: '/mcp',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${h.token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'session_list', arguments: badArgs },
        }),
      })
      expect(res.statusCode).toBe(200)
      const parsed = JSON.parse(res.body) as { result: { isError: boolean; content: Array<{ text: string }> } }
      expect(parsed.result.isError).toBe(true)
      expect(JSON.parse(parsed.result.content[0]!.text)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
  })
})

describe('CP-C14：McpHttpTransport 停机静默、断连中止、并发追踪与单客户端会话配额', () => {
  it('(a) rebindHttpPort 与 stop() 并发竞争后零残留监听器', async () => {
    const h = await createFullHarness({ http: true })
    const probe = createHttpServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()))
    const targetPort = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))

    const rebindPromise = h.server.rebindHttpPort(targetPort)
    const stopPromise = h.server.stop()
    await Promise.allSettled([rebindPromise, stopPromise])

    // targetPort 必须无人监听（可立刻重新绑定）
    const verifyFree = createHttpServer()
    extraServers.push(verifyFree)
    await new Promise<void>((resolve, reject) => {
      verifyFree.once('error', reject)
      verifyFree.listen(targetPort, '127.0.0.1', () => resolve())
    })
  })

  it('(b)(c) 断开单个 POST 连接仅中止该调用而不杀持久会话；并发 POST1 结束后 POST2 仍受 disconnectClient 追踪', async () => {
    let callIndex = 0
    const signals: AbortSignal[] = []
    const resolvers: Array<() => void> = []
    const started: Array<() => void> = []
    const startedPromises = [
      new Promise<void>((r) => started.push(r)),
      new Promise<void>((r) => started.push(r)),
      new Promise<void>((r) => started.push(r)),
    ]

    const h = await createFullHarness({
      http: true,
      onSessionList: async (_input, inv) => {
        const idx = callIndex++
        if (inv.signal) signals[idx] = inv.signal
        started[idx]?.()
        await new Promise<void>((resolve) => {
          resolvers[idx] = resolve
          inv.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return { sessions: [] }
      },
    })

    // 建立持久会话
    const initRes = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${h.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    const sid = String(initRes.headers['mcp-session-id'])

    // (b) 发起 POST #0 后客户端主动断开 socket → signal[0] 立即 aborted，但持久会话仍存活
    const req0 = httpRequest({
      host: '127.0.0.1',
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.token}`,
        'Mcp-Session-Id': sid,
      },
    })
    req0.on('error', () => {})
    req0.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'drop',
        method: 'tools/call',
        params: { name: 'session_list', arguments: {} },
      }),
    )
    await startedPromises[0]
    expect(signals[0]?.aborted).toBe(false)
    req0.destroy()
    const deadline = Date.now() + 2_000
    while (!signals[0]?.aborted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(signals[0]?.aborted).toBe(true)

    // 同一持久会话仍可发起并发 POST #1 与 POST #2
    const p1 = sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.token}`,
        'Mcp-Session-Id': sid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'c1',
        method: 'tools/call',
        params: { name: 'session_list', arguments: {} },
      }),
    })
    const p2 = sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.token}`,
        'Mcp-Session-Id': sid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'c2',
        method: 'tools/call',
        params: { name: 'session_list', arguments: {} },
      }),
    })
    await Promise.all([startedPromises[1], startedPromises[2]])

    // POST #1 先正常完成，POST #2 仍在途
    resolvers[1]?.()
    const res1 = await p1
    expect(res1.statusCode).toBe(200)
    expect(signals[2]?.aborted).toBe(false)

    // 此时 disconnectClient 仍必须命中并中止仍在途的 POST #2
    h.pairing.revoke(h.clientId)
    h.server.disconnectClient(h.clientId)
    const res2 = await p2
    expect(signals[2]?.aborted).toBe(true)
    expect(res2.statusCode).toBe(401)
  })

  it('(d) 单客户端会话上限（MAX_HTTP_SESSIONS_PER_CLIENT）防占满全局 64 槽位；无状态并发受上限约束', async () => {
    const h = await createFullHarness({ http: true })
    for (let i = 0; i < MAX_HTTP_SESSIONS_PER_CLIENT; i += 1) {
      const ok = await sendRawHttp({
        port: h.port,
        method: 'POST',
        path: '/mcp',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${h.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'initialize', params: {} }),
      })
      expect(ok.statusCode).toBe(200)
    }
    // 同一客户端第 17 个会话被 429 拒绝
    const overflow = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${h.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params: {} }),
    })
    expect(overflow.statusCode).toBe(429)

    // 另一独立配对客户端仍可正常建会话（未被单客户端耗尽全局槽位）
    const other = h.pairing.create({ displayName: 'ClientB', harnessKind: 'generic' })
    const otherOk = await sendRawHttp({
      port: h.port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${other.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'initialize', params: {} }),
    })
    expect(otherOk.statusCode).toBe(200)
  })
})
