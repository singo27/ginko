/**
 * 0025 MCP 握手 instructions、端口冲突回退标志与热重绑单测。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from 'node:http'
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
import { GINKO_MCP_INSTRUCTIONS, McpServer } from '../../src/adapters/mcp/mcp-server'
import {
  createAdminGrant,
  listAdminGrants,
  listClientGrants,
  revokeAdminGrant,
} from '../../src/main/plugins/control-mcp/grants'
import { setMcpHttpPort } from '../../src/main/plugins/control-mcp/http-port'
import { readMcpRuntimeInfo } from '../../src/mcp/runtime-info'
import type { Context } from '../../src/main/bedrock/api'

const activeServers: McpServer[] = []
const blockers: HttpServer[] = []
const tempDirs: string[] = []

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop()
    if (s !== undefined) await s.stop()
  }
  while (blockers.length > 0) {
    const b = blockers.pop()
    if (b !== undefined) await new Promise<void>((resolve) => b.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function postRpc(port: number, token: string, body: Record<string, unknown>, sessionId?: string) {
  return new Promise<{ statusCode: number; sessionId?: string; json: Record<string, unknown> }>((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp',
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...(sessionId !== undefined ? { 'Mcp-Session-Id': sessionId } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const rawHeader = res.headers['mcp-session-id']
          const returnedSessionId = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
          resolve({
            statusCode: res.statusCode ?? 0,
            ...(returnedSessionId !== undefined ? { sessionId: returnedSessionId } : {}),
            json: JSON.parse(text) as Record<string, unknown>,
          })
        })
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
}

async function createMcpHarness(preferredPort: number) {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-0025-'))
  tempDirs.push(dir)
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const registry = new CapabilityRegistry()
  registry.loadCatalog(M1_CAPABILITY_SPECS)
  registry.bind('session_list', () => ({ sessions: [] }))
  const pairing = new PairingService({ store, clock })
  const grants = new GrantService({ store, clock })
  const auditLog = new AuditLog({ dir: join(dir, 'audit'), clock })
  const confirmations = new ConfirmationService({ store, clock })
  const gate = new ControlGate({ registry, grants, confirmations, auditLog, clock })
  const created = pairing.create({ displayName: '0025-test', harnessKind: 'generic' })
  const server = new McpServer({
    socketPath: '',
    http: { enabled: true, preferredPort },
    registry,
    pairing,
    grants,
    gate,
    version: '0.2.5',
  })
  activeServers.push(server)
  await server.start()
  return { server, token: created.token, clientId: created.pairing.clientId, dir, store, clock, pairing, grants }
}

async function occupyLoopbackPort(): Promise<number> {
  const blocker = createHttpServer((_req, res) => res.end('busy'))
  blockers.push(blocker)
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()))
  return (blocker.address() as AddressInfo).port
}

describe('0025 MCP 握手 instructions 与端口管理', () => {
  it('initialize 与 server/discover 均返回非空 instructions 并反映活跃客户端', async () => {
    const { server, token, clientId } = await createMcpHarness(0)
    const port = server.httpPort!
    expect(server.httpPortFallback).toBe(false)

    const init = await postRpc(port, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    })
    expect(init.statusCode).toBe(200)
    const initResult = init.json['result'] as Record<string, unknown>
    expect(initResult['instructions']).toBe(GINKO_MCP_INSTRUCTIONS)
    expect(server.activeClientIds()).toContain(clientId)

    const discover = await postRpc(
      port,
      token,
      { jsonrpc: '2.0', id: 2, method: 'server/discover', params: {} },
      init.sessionId,
    )
    expect(discover.statusCode).toBe(200)
    const discoverRes = discover.json['result'] as Record<string, unknown>
    expect(discoverRes['instructions']).toBe(GINKO_MCP_INSTRUCTIONS)
  })

  it('首选端口被占时回退随机端口并标明 portFallback=true；热重绑失败保留旧监听、成功切换新端口', async () => {
    const busyPort = await occupyLoopbackPort()
    const { server, token } = await createMcpHarness(busyPort)

    expect(server.httpConfiguredPort).toBe(busyPort)
    expect(server.httpPort).not.toBe(busyPort)
    expect(server.httpPortFallback).toBe(true)

    const originalPort = server.httpPort!
    // 热重绑到已占用端口：必须报错且原监听不中断
    await expect(server.rebindHttpPort(busyPort)).rejects.toThrow(/已被占用/)
    expect(server.httpPort).toBe(originalPort)
    const stillAlive = await postRpc(originalPort, token, { jsonrpc: '2.0', id: 1, method: 'ping' })
    expect(stillAlive.statusCode).toBe(200)

    // 先找一个可用空闲端口后释放，再热重绑上去
    const probe = createHttpServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()))
    const freePort = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))

    const rebound = await server.rebindHttpPort(freePort)
    expect(rebound.actualPort).toBe(freePort)
    expect(rebound.configuredPort).toBe(freePort)
    expect(rebound.portFallback).toBe(false)
    expect(server.httpPortFallback).toBe(false)

    const onNewPort = await postRpc(freePort, token, { jsonrpc: '2.0', id: 2, method: 'ping' })
    expect(onNewPort.statusCode).toBe(200)
  })

  it('全浏览器 Grant 在 tools/list 与 grant_list 中可见；grant_admin_* CRUD 与 mcp_setHttpPort 护栏完整生效', async () => {
    const { server, token, clientId, dir, store, clock, pairing, grants } = await createMcpHarness(0)
    const port = server.httpPort!
    const validSessions = new Set(['ses_shop', 'ses_bank'])
    const audits: Array<Record<string, unknown>> = []
    let broadcasts = 0

    const ctx = {
      core: {
        store,
        clock,
        pairing,
        grants,
        paths: {
          userDataDir: dir,
          mcpSocketPath: join(dir, 'mcp.sock'),
          mcpHttpPort: port,
          mcpHttpUrl: server.httpUrl,
          mcpHttpDisabledByEnv: false,
          mcpHttpOverriddenByEnv: false,
        },
        onAudit: (e: Record<string, unknown>) => audits.push(e),
      },
      sessionHost: {
        sessions: { has: (id: string) => validSessions.has(id) },
      },
      windowManager: {
        broadcastAll: () => {
          broadcasts += 1
        },
      },
    } as unknown as Context

    // grant_admin_create 拒绝不存在的排除身份与不存在的凭据
    await expect(
      createAdminGrant(ctx, {
        clientId: 'harness:missing',
        scopeKind: 'all_sessions',
        depth: 'readonly',
        ttl: '30d',
      }),
    ).rejects.toThrow(/有效凭据不存在/)
    await expect(
      createAdminGrant(ctx, {
        clientId,
        scopeKind: 'all_sessions',
        depth: 'readonly',
        excludeSessions: ['ses_ghost'],
        ttl: '30d',
      }),
    ).rejects.toThrow(/排除的身份不存在/)

    // 创建全浏览器授权并排除隐私身份 ses_bank
    const created = await createAdminGrant(ctx, {
      clientId,
      scopeKind: 'all_sessions',
      depth: 'operate',
      excludeSessions: ['ses_bank'],
      ttl: '30d',
    })
    expect(created.grant.allSessions).toBe(true)
    expect(created.grant.excludeSessions).toEqual(['ses_bank'])
    expect(listAdminGrants(ctx, clientId).grants).toHaveLength(1)

    // MCP 客户端调用 grant_list 与 tools/list 都能看到全浏览器授权（不误报 no sessions authorized）
    const clientView = listClientGrants(ctx, clientId)
    expect(clientView.grants[0]?.allSessions).toBe(true)
    expect(clientView.grants[0]?.excludeSessions).toEqual(['ses_bank'])

    const toolsResp = await postRpc(port, token, { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} })
    const tools = (toolsResp.json['result'] as { tools: Array<{ name: string; description: string }> }).tools
    expect(tools.some((t) => t.name === 'grant_admin_create')).toBe(false)
    // 0032 / 决策 0067：外部 Agent tools/list 不再重复拼接授权后缀，且隐藏伴生专用内部工具
    expect(tools.some((t) => t.name === 'rpa_companion_reportState')).toBe(false)
    expect(tools.some((t) => t.name === 'platform_signedFetch')).toBe(false)
    expect(tools.some((t) => t.name === 'ginko_overview')).toBe(true)
    expect(tools.some((t) => t.name === 'pkg_skill')).toBe(true)
    expect(tools[0]?.description).not.toContain('no sessions authorized')
    expect(tools[0]?.description).not.toContain('other scopes require inbox confirmation')

    // 撤销 Grant 即时生效
    await revokeAdminGrant(ctx, created.grant.grantId)
    expect(listAdminGrants(ctx, clientId).grants).toHaveLength(0)

    // mcp_setHttpPort 热重绑同步 app_settings 与 mcp-runtime.json；环境变量覆写时拒绝
    const probe = createHttpServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()))
    const freePort = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))

    const updated = await setMcpHttpPort(ctx, server, freePort)
    expect(updated.mcpHttp.actualPort).toBe(freePort)
    expect(store.getSetting('mcp.httpPort')).toBe(freePort)
    expect(readMcpRuntimeInfo(dir)?.actualPort).toBe(freePort)
    expect(broadcasts).toBeGreaterThan(0)
    expect(audits.some((e) => e.type === 'mcp_http_port_updated')).toBe(true)

    ctx.core.paths.mcpHttpOverriddenByEnv = true
    await expect(setMcpHttpPort(ctx, server, freePort)).rejects.toThrow(/环境变量/)
  })
})
