'use strict'

/**
 * Ginko 最小参考伴生进程（纯 Node 24 零第三方依赖）：
 * 1. 监听本机随机回环口 127.0.0.1:0，校验 `x-ginko-control-secret` 并响应动态工具 `hello_ping` 与 `hello_bindEntity`；
 * 2. 经 `GINKO_MCP_URL` + `GINKO_COMPANION_TOKEN_FILE` 完成 MCP 配对握手并周期上报 `rpa_companion_reportState`。
 */
const { timingSafeEqual } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { createServer } = require('node:http')

const COMPANION_ID = process.env.GINKO_COMPANION_ID || 'hello-companion'
const PACKAGE_ID = process.env.GINKO_PACKAGE_ID || 'hello'
const VERSION = '1.0.0'
const HEARTBEAT_MS = 30_000

const DYNAMIC_TOOLS = [
  {
    id: 'hello_ping',
    tier: 'read',
    description: '示例平台插件连通性与动态 MCP 工具回显探针',
    targetKind: 'none',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '可选回显消息' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    id: 'hello_bindEntity',
    tier: 'data.write',
    description: '示例实体会话绑定记录（本地记录并返回待前端/人工经 rpa_companion_syncBindings 同步的绑定摘要）',
    targetKind: 'session',
    auditFields: ['sessionId', 'bindingKey'],
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标浏览器身份会话 ID' },
        bindingKey: { type: 'string', description: '示例实体绑定键（如 hello.workspace:demo_1）' },
      },
      required: ['sessionId', 'bindingKey'],
      additionalProperties: false,
    },
  },
]

function secretMatches(provided, expected) {
  if (!provided || !expected) return false
  const a = Buffer.from(String(provided), 'utf8')
  const b = Buffer.from(String(expected), 'utf8')
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

function startControlServer(controlSecret, onBindEntity) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      if (req.headers.origin) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'origin_forbidden' }))
        return
      }
      if (!secretMatches(req.headers['x-ginko-control-secret'], controlSecret)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }))
        return
      }
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        let body = {}
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'invalid_json' }))
          return
        }
        if (body.kind === 'tool_invoke') {
          if (body.toolId === 'hello_ping') {
            const msg = body.input && typeof body.input.message === 'string' ? body.input.message : 'pong'
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            res.end(
              JSON.stringify({
                ok: true,
                data: {
                  pong: true,
                  companionId: COMPANION_ID,
                  packageId: PACKAGE_ID,
                  version: VERSION,
                  echo: msg,
                  pid: process.pid,
                },
              }),
            )
            return
          }
          if (body.toolId === 'hello_bindEntity') {
            const sessionId = String((body.input && body.input.sessionId) || '').trim()
            const entityRef = String((body.input && body.input.bindingKey) || '').trim()
            if (body.phase === 'precheck') {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              res.end(
                JSON.stringify({
                  ok: true,
                  data: { targetSummary: entityRef, impactSummary: `绑定至会话 ${sessionId}` },
                }),
              )
              return
            }
            onBindEntity(sessionId, entityRef)
              .then((syncedBindings) => {
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
                res.end(
                  JSON.stringify({
                    ok: true,
                    data: {
                      entityRef,
                      sessionId,
                      bindingSyncPending: true,
                      bindings: syncedBindings,
                    },
                  }),
                )
              })
              .catch((err) => {
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
                res.end(
                  JSON.stringify({
                    ok: false,
                    error: {
                      code: 'STAGE_UNAVAILABLE',
                      message: err && err.message ? err.message : String(err),
                      retryable: false,
                    },
                  }),
                )
              })
            return
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              ok: false,
              error: { code: 'NOT_FOUND', message: `未知工具：${String(body.toolId)}`, retryable: false },
            }),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ accepted: true }))
      })
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({ server, endpoint: `http://127.0.0.1:${String(port)}/control` })
    })
  })
}

async function createMcpClient(mcpUrl, token) {
  let sessionId = null
  let nextId = 1

  async function rpc(method, params) {
    const id = nextId++
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    }
    if (sessionId) headers['mcp-session-id'] = sessionId
    const resp = await fetch(mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    const sid = resp.headers.get('mcp-session-id')
    if (sid) sessionId = sid
    if (!resp.ok) throw new Error(`MCP HTTP ${String(resp.status)}`)
    return resp.json()
  }

  await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: COMPANION_ID, version: VERSION },
  })
  const notifyHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
  }
  if (sessionId) notifyHeaders['mcp-session-id'] = sessionId
  await fetch(mcpUrl, {
    method: 'POST',
    headers: notifyHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
  }).catch(() => undefined)

  return {
    callTool(name, args) {
      return rpc('tools/call', { name, arguments: args })
    },
  }
}

async function main() {
  const mcpUrl = (process.env.GINKO_MCP_URL || '').trim()
  const tokenFile = (process.env.GINKO_COMPANION_TOKEN_FILE || '').trim()
  const controlSecret = (process.env.GINKO_COMPANION_CONTROL_SECRET || '').trim()
  if (!mcpUrl || !tokenFile || !controlSecret) {
    process.stderr.write('[hello-companion] 缺少宿主环境变量，退出\n')
    process.exit(1)
  }
  const token = readFileSync(tokenFile, 'utf8').trim()
  const bindings = []

  // v0.6.0 契约：rpa_companion_syncBindings 已收归 human-only（仅人工/本包 plugin_ui 同步），
  // 伴生进程绝不自签会话绑定，仅记录本地状态并返回给前端工作台完成宿主同步。
  const control = await startControlServer(controlSecret, async (sessionId, entityRef) => {
    const idx = bindings.findIndex((b) => b.entityRef === entityRef)
    const next = { entityRef, primarySessionId: sessionId, sessionIds: [sessionId] }
    if (idx >= 0) bindings[idx] = next
    else bindings.push(next)
    return bindings.slice()
  })
  const mcp = await createMcpClient(mcpUrl, token)

  const report = () =>
    mcp
      .callTool('rpa_companion_reportState', {
        companionId: COMPANION_ID,
        packageId: PACKAGE_ID,
        version: VERSION,
        heartbeatAt: Date.now(),
        controlEndpoint: control.endpoint,
        plans: [],
        tools: DYNAMIC_TOOLS,
      })
      .catch(() => undefined)

  await report()
  const timer = setInterval(report, HEARTBEAT_MS)
  if (typeof timer.unref === 'function') timer.unref()

  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    clearInterval(timer)
    control.server.close(() => process.exit(0))
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main().catch((err) => {
  process.stderr.write(`[hello-companion] 启动异常：${err && err.message ? err.message : String(err)}\n`)
  process.exit(1)
})
