/**
 * MCP Tasks 双模（`docs/design/02-control/mcp-protocol.md` §5）：
 * - modern `server/discover` 协商（只有 Tasks 开关打开才声明 `io.modelcontextprotocol/tasks`）；
 * - legacy `initialize` 回显客户端代次（不固定 modern 修订）；
 * - `_meta` 声明判定 → `alpha_import_file` 任务状态机 `working ⇄ input_required → completed / failed / cancelled`；
 * - 未声明 Tasks 的客户端 → 轮询降级（`CONFIRMATION_REQUIRED` + 确认卡 + 带 `confirmationId` 重调）；
 * - 批准后续跑（不死锁）、拒绝 / 过期 / 取消 / 断连都收口到终态。
 *
 * 纯 Node：本机 socket + 假注册表 / 配对 / Grant / 闸门，不 import electron。
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CapabilityRegistry,
  type CapabilityInfo,
  type ControlGate,
  type GrantService,
  type PairingService,
} from '@ginko/control-plane'
import type { InvokeResult } from '@ginko/desktop-contracts'
import { McpServer, LEGACY_MCP_PROTOCOL_VERSIONS, MCP_PROTOCOL_VERSION } from '../../src/adapters/mcp/mcp-server'
import { resolveMcpEndpointPath } from '../../src/mcp/socket-path'

function testMcpEndpoint(dir: string): string {
  return resolveMcpEndpointPath(process.platform, dir, randomUUID().replace(/-/g, '').slice(0, 12))
}
import {
  DEFAULT_TASK_ACTIVE_TTL_MS,
  MAX_ACTIVE_TASKS_PER_CONNECTION,
  McpTaskStore,
  clientDeclaresTasks,
} from '../../src/adapters/mcp/tasks'

const TASKS_META = {
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
}

type GateResult = InvokeResult<unknown>
type GateScript = (input: {
  capabilityId: string
  rawInput: Record<string, unknown>
  confirmationId?: string
}) => GateResult | Promise<GateResult>

function confirmationRequired(confirmationId: string, precheck?: Record<string, unknown>): GateResult {
  return {
    ok: false,
    error: {
      code: 'CONFIRMATION_REQUIRED',
      message: '等待人批准',
      retryable: false,
      nextAction: 'poll confirmation_status',
      details: {
        confirmationId,
        inboxHint: 'Ginko 全局收件箱',
        ...(precheck !== undefined ? { precheck } : {}),
      },
    },
  }
}

const IMPORT_CAPABILITY: CapabilityInfo = {
  id: 'alpha_import_file',
  tier: 'data.write',
  description: '导入本地文件',
  humanOnly: false,
  viewAction: false,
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
}

class FakeGate {
  readonly calls: Array<{ capabilityId: string; confirmationId?: string; rawInput: Record<string, unknown> }> = []
  script: GateScript = () => ({ ok: true, data: { importId: 'imp_default', status: 'completed' } })

  /** 最近一次执行的取消信号（H4：tasks/cancel 必须真的 abort 执行中的导入）。 */
  lastSignal: AbortSignal | undefined

  async execute(input: {
    capabilityId: string
    rawInput?: unknown
    confirmationId?: string
    signal?: AbortSignal
  }): Promise<GateResult> {
    this.lastSignal = input.signal
    const rawInput =
      input.rawInput !== null && typeof input.rawInput === 'object' ? (input.rawInput as Record<string, unknown>) : {}
    this.calls.push({
      capabilityId: input.capabilityId,
      rawInput,
      ...(input.confirmationId === undefined ? {} : { confirmationId: input.confirmationId }),
    })
    return await this.script({
      capabilityId: input.capabilityId,
      rawInput,
      ...(input.confirmationId === undefined ? {} : { confirmationId: input.confirmationId }),
    })
  }
}

type ServerHarness = {
  readonly server: McpServer
  readonly socketPath: string
  readonly gate: FakeGate
  readonly rejections: Array<{ clientId: string; confirmationId: string }>
  readonly warnings: string[]
}

const harnesses: ServerHarness[] = []
const clients: McpTestClient[] = []
const tempDirs: string[] = []

class McpTestClient {
  private buffer = ''
  private nextId = 1
  private readonly pending = new Map<number, (value: Record<string, unknown>) => void>()
  private readonly notifications: Array<Record<string, unknown>> = []
  private readonly notificationWaiters: Array<(msg: Record<string, unknown>) => void> = []
  private helloResolve: ((value: Record<string, unknown>) => void) | null = null
  readonly socket: Socket

  private constructor(socket: Socket) {
    this.socket = socket
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      this.buffer += chunk
      for (;;) {
        const index = this.buffer.indexOf('\n')
        if (index < 0) return
        const line = this.buffer.slice(0, index).trim()
        this.buffer = this.buffer.slice(index + 1)
        if (line === '') continue
        const message = JSON.parse(line) as Record<string, unknown>
        if (message['type'] === 'hello') {
          const resolveHello = this.helloResolve
          this.helloResolve = null
          resolveHello?.(message)
          continue
        }
        const id = message['id']
        if (typeof id === 'number') {
          const resolve = this.pending.get(id)
          this.pending.delete(id)
          resolve?.(message)
        } else if (typeof message['method'] === 'string') {
          const waiter = this.notificationWaiters.shift()
          if (waiter !== undefined) waiter(message)
          else this.notifications.push(message)
        }
      }
    })
  }

  static async connect(socketPath: string, token = 'tok_test'): Promise<McpTestClient> {
    const socket = connect(socketPath)
    const client = new McpTestClient(socket)
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve())
      socket.once('error', reject)
    })
    const hello = await client.sendHello(token)
    expect(hello['ok']).toBe(true)
    clients.push(client)
    return client
  }

  sendHello(token: string): Promise<Record<string, unknown>> {
    const promise = new Promise<Record<string, unknown>>((resolve) => {
      this.helloResolve = resolve
    })
    this.socket.write(`${JSON.stringify({ type: 'hello', token })}\n`)
    return promise
  }

  sendRaw(payload: unknown): Promise<Record<string, unknown>> {
    const id = this.nextId++
    const promise = new Promise<Record<string, unknown>>((resolve) => {
      this.pending.set(id, resolve)
    })
    this.socket.write(`${JSON.stringify({ ...(payload as object), id })}\n`)
    return promise
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const response = await this.sendRaw({ jsonrpc: '2.0', method, params })
    return response
  }

  waitForNotification(timeoutMs = 2_000): Promise<Record<string, unknown>> {
    const queued = this.notifications.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.notificationWaiters.indexOf(onMsg)
        if (idx >= 0) this.notificationWaiters.splice(idx, 1)
        reject(new Error('等待服务端通知超时'))
      }, timeoutMs)
      const onMsg = (msg: Record<string, unknown>) => {
        clearTimeout(timer)
        resolve(msg)
      }
      this.notificationWaiters.push(onMsg)
    })
  }

  close(): void {
    this.socket.destroy()
  }
}

async function startServer(options: {
  script?: GateScript
  tasksEnabled?: boolean
  lookupConfirmation?: (clientId: string, confirmationId: string) => { status: string; errorCode?: string } | null
  rejectConfirmationFails?: boolean
}): Promise<ServerHarness> {
  const dir = await mkdtemp(join(tmpdir(), 'ginko-mcp-tasks-'))
  tempDirs.push(dir)
  const socketPath = testMcpEndpoint(dir)
  const gate = new FakeGate()
  if (options.script !== undefined) gate.script = options.script
  const rejections: ServerHarness['rejections'] = []
  const warnings: string[] = []
  const registry = {
    list: () => [IMPORT_CAPABILITY],
    isBound: () => true,
  } as unknown as never
  const server = new McpServer({
    socketPath,
    registry: registry as never,
    pairing: {
      authenticate: (token: string) =>
        token === 'tok_test' ? { clientId: 'harness:tasks', displayName: 'TasksHarness' } : null,
    } as unknown as PairingService,
    grants: { listForClient: () => [] } as unknown as GrantService,
    gate: gate as unknown as ControlGate,
    version: '0.0.0-test',
    onWarning: (event) => warnings.push(event),
    tasks: {
      enabled: options.tasksEnabled !== false,
      lookupConfirmation: options.lookupConfirmation ?? (() => null),
      rejectConfirmation: (clientId, confirmationId) => {
        rejections.push({ clientId, confirmationId })
        if (options.rejectConfirmationFails === true) throw new Error('storage unavailable')
      },
    },
  })
  await server.start()
  const harness: ServerHarness = { server, socketPath, gate, rejections, warnings }
  harnesses.push(harness)
  return harness
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close()
  for (const harness of harnesses.splice(0)) await harness.server.stop()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function waitForTaskStatus(
  client: McpTestClient,
  taskId: string,
  status: string,
  timeoutMs = 2_000,
): Promise<Record<string, unknown>> {
  const startedAt = Date.now()
  for (;;) {
    const response = await client.request('tasks/get', { taskId, _meta: TASKS_META })
    const result = response['result'] as Record<string, unknown>
    if (result['status'] === status) return result
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`等待任务状态 ${status} 超时（当前 ${String(result['status'])}）`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('MCP modern / legacy 协商', () => {
  it('server/discover 返回 modern 代次与支持列表；Tasks 开启时声明扩展与 tools.listChanged', async () => {
    const { socketPath } = await startServer({})
    const client = await McpTestClient.connect(socketPath)
    const response = await client.request('server/discover', {})
    const result = response['result'] as Record<string, unknown>
    expect(result['protocolVersion']).toBe(MCP_PROTOCOL_VERSION)
    expect(result['supportedVersions']).toEqual([MCP_PROTOCOL_VERSION, ...LEGACY_MCP_PROTOCOL_VERSIONS])
    const capabilities = result['capabilities'] as Record<string, unknown>
    expect(capabilities['tools']).toEqual({ listChanged: true })
    expect(capabilities['extensions']).toEqual({ 'io.modelcontextprotocol/tasks': {} })
  })

  it('Tasks 开关关闭 → discover 不声明扩展（客户端走轮询降级）', async () => {
    const { socketPath } = await startServer({ tasksEnabled: false })
    const client = await McpTestClient.connect(socketPath)
    const response = await client.request('server/discover', {})
    const capabilities = (response['result'] as Record<string, unknown>)['capabilities'] as Record<string, unknown>
    expect(capabilities['extensions']).toBeUndefined()
  })

  it('modern 响应带 resultType 判别符（官方 MCP SDK v2 规范要求）', async () => {
    const script: GateScript = () => ({ ok: true, data: { ok: true } })
    const { socketPath } = await startServer({ script })
    const client = await McpTestClient.connect(socketPath)
    const discovered = await client.request('server/discover', {})
    expect((discovered['result'] as Record<string, unknown>)['protocolVersion']).toBe(MCP_PROTOCOL_VERSION)
    const listed = await client.request('tools/list', {})
    const listedResult = listed['result'] as {
      resultType: string
      tools: Array<{ name: string; taskSupport?: string }>
    }
    expect(listedResult.resultType).toBe('complete')
    expect(listedResult.tools.find((t) => t.name === 'alpha_import_file')?.taskSupport).toBe('optional')
    const called = await client.request('tools/call', {
      name: 'alpha_import_file',
      arguments: { entityRef: 'e', path: '/p.csv' },
    })
    expect(called['result']).toMatchObject({ resultType: 'complete', isError: false })
  })

  it('legacy initialize 回显客户端请求代次；未知回退最新 legacy', async () => {
    const { socketPath } = await startServer({})
    const client = await McpTestClient.connect(socketPath)
    const echoed = await client.request('initialize', { protocolVersion: '2025-11-25' })
    const echoedResult = echoed['result'] as Record<string, unknown>
    expect(echoedResult['protocolVersion']).toBe('2025-11-25')
    expect((echoedResult['capabilities'] as Record<string, unknown>)['tools']).toEqual({ listChanged: true })
    const fallback = await client.request('initialize', { protocolVersion: '1999-01-01' })
    expect((fallback['result'] as Record<string, unknown>)['protocolVersion']).toBe(LEGACY_MCP_PROTOCOL_VERSIONS[0])
  })

  it('动态注册与卸载工具时向持久连接推送 notifications/tools/list_changed；无连接时安全 no-op', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ginko-mcp-list-changed-'))
    tempDirs.push(dir)
    const socketPath = testMcpEndpoint(dir)
    const registry = new CapabilityRegistry()
    const gate = new FakeGate()
    const server = new McpServer({
      socketPath,
      registry,
      pairing: {
        authenticate: (token: string) =>
          token === 'tok_test' ? { clientId: 'harness:notify', displayName: 'NotifyHarness' } : null,
      } as unknown as PairingService,
      grants: { listForClient: () => [] } as unknown as GrantService,
      gate: gate as unknown as ControlGate,
      version: '0.0.0-test',
    })
    await server.start()
    harnesses.push({ server, socketPath, gate, rejections: [], warnings: [] })

    // 无连接时调用 notifyToolsListChanged 安全 no-op 不抛错
    expect(() => server.notifyToolsListChanged()).not.toThrow()

    const client = await McpTestClient.connect(socketPath)
    const dispose = registry.register({
      id: 'alpha_query',
      tier: 'read',
      targetKind: 'entity',
      description: '动态查询工具',
      inputSchema: {
        type: 'object',
        properties: { entityRef: { type: 'string' } },
        required: ['entityRef'],
        additionalProperties: false,
      },
      handler: () => ({ ok: true }),
    })

    const addedNotif = await client.waitForNotification()
    expect(addedNotif).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })

    const listed = await client.request('tools/list', {})
    const tools = (listed['result'] as { tools: Array<{ name: string; taskSupport?: string }> }).tools
    expect(tools.find((t) => t.name === 'alpha_query')).toBeDefined()
    expect(tools.find((t) => t.name === 'alpha_query')?.taskSupport).toBeUndefined()

    dispose()
    const removedNotif = await client.waitForNotification()
    expect(removedNotif).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
  })
})

describe('MCP Tasks 状态机（alpha_import_file）', () => {
  it('未声明 _meta → 轮询降级：CONFIRMATION_REQUIRED → 确认后带 confirmationId 重调成功', async () => {
    const script: GateScript = ({ confirmationId, rawInput }) => {
      if (confirmationId === undefined && rawInput['confirmationId'] === undefined) {
        return confirmationRequired('conf_poll_1')
      }
      return { ok: true, data: { importId: 'imp_poll_1', status: 'completed', batchId: 'batch_1' } }
    }
    const harness = await startServer({ script })
    const client = await McpTestClient.connect(harness.socketPath)
    const args = { entityRef: 'workspace.shop:shp_01', path: '/tmp/订单.csv' }

    const first = await client.request('tools/call', { name: 'alpha_import_file', arguments: args })
    const firstResult = first['result'] as { isError: boolean; content: Array<{ text: string }> }
    expect(firstResult.isError).toBe(true)
    expect(JSON.parse(firstResult.content[0]!.text)).toMatchObject({
      ok: false,
      error: { code: 'CONFIRMATION_REQUIRED', details: { confirmationId: 'conf_poll_1' } },
    })

    const retried = await client.request('tools/call', {
      name: 'alpha_import_file',
      arguments: { ...args, confirmationId: 'conf_poll_1' },
    })
    const retriedResult = retried['result'] as { isError: boolean; content: Array<{ text: string }> }
    expect(retriedResult.isError).toBe(false)
    expect(JSON.parse(retriedResult.content[0]!.text)).toMatchObject({
      ok: true,
      data: { importId: 'imp_poll_1' },
    })
    expect(harness.gate.calls.map((call) => call.confirmationId ?? call.rawInput['confirmationId'])).toEqual([
      undefined,
      'conf_poll_1',
    ])
    // 非任务通道不得出现 Task 形状（`resultType:task` 只给声明扩展的客户端）；
    // modern 修订要求普通结果带 `resultType:'complete'`。
    expect((first['result'] as Record<string, unknown>)['resultType']).toBe('complete')
  })

  it('声明 _meta → 返回 CreateTaskResult；input_required → 批准后续跑 → completed（不死锁）', async () => {
    let releaseExecution: (() => void) | null = null
    const executionGate = new Promise<GateResult>((resolve) => {
      releaseExecution = () =>
        resolve({ ok: true, data: { importId: 'imp_task_1', status: 'completed', batchId: 'batch_task_1' } })
    })
    const script: GateScript = ({ confirmationId }) =>
      confirmationId === undefined ? confirmationRequired('conf_task_1') : (executionGate as unknown as GateResult)
    let confirmationState: { status: string; errorCode?: string } | null = { status: 'pending' }
    const harness = await startServer({
      script,
      lookupConfirmation: () => confirmationState,
    })
    const client = await McpTestClient.connect(harness.socketPath)
    const created = await client.request('tools/call', {
      name: 'alpha_import_file',
      arguments: { entityRef: 'workspace.shop:shp_01', path: '/tmp/订单.csv' },
      _meta: TASKS_META,
    })
    const task = created['result'] as Record<string, unknown>
    expect(task['resultType']).toBe('task')
    expect(task['status']).toBe('working')
    const taskId = task['taskId'] as string

    const waiting = await waitForTaskStatus(client, taskId, 'input_required')
    const confirmationParams = (waiting['inputRequests'] as Record<string, { params: Record<string, unknown> }>)[
      'confirmation'
    ]!.params
    expect(confirmationParams['confirmationId']).toBe('conf_task_1')
    expect(confirmationParams['precheck']).toBeUndefined()
    // 等卡期间不占连接在途槽位：仍可并发发其它请求。
    const ping = await client.request('ping', {})
    expect((ping['result'] as Record<string, unknown>) ?? {}).toBeDefined()

    confirmationState = { status: 'approved_once' }
    const resumed = await waitForTaskStatus(client, taskId, 'working')
    expect(resumed['resultType']).toBe('complete')
    releaseExecution?.()
    const completed = await waitForTaskStatus(client, taskId, 'completed')
    const result = completed['result'] as { isError: boolean; content: Array<{ text: string }> }
    expect(result.isError).toBe(false)
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ ok: true, data: { importId: 'imp_task_1' } })
    // 批准后只用 confirmationId 执行一次（单一执行者）。
    expect(harness.gate.calls.filter((call) => call.confirmationId === 'conf_task_1')).toHaveLength(1)
  })

  it('CONFIRMATION_REQUIRED 带 precheck 时透传至 inputRequests.confirmation.params', async () => {
    const precheckPayload = {
      summary: '将导入 120 行订单数据',
      details: { entityRef: 'workspace.shop:shp_01', rowCount: 120 },
    }
    const script: GateScript = () => confirmationRequired('conf_precheck_1', precheckPayload)
    const harness = await startServer({ script, lookupConfirmation: () => ({ status: 'pending' }) })
    const client = await McpTestClient.connect(harness.socketPath)
    const created = await client.request('tools/call', {
      name: 'alpha_import_file',
      arguments: { entityRef: 'workspace.shop:shp_01', path: '/tmp/订单.csv' },
      _meta: TASKS_META,
    })
    const taskId = (created['result'] as Record<string, unknown>)['taskId'] as string
    const waiting = await waitForTaskStatus(client, taskId, 'input_required')
    expect(
      (waiting['inputRequests'] as Record<string, { params: Record<string, unknown> }>)['confirmation']!.params,
    ).toMatchObject({
      confirmationId: 'conf_precheck_1',
      capability: 'alpha_import_file',
      precheck: precheckPayload,
    })
  })

  it('人拒绝 → 任务 failed 且带错误码；卡过期同样终态', async () => {
    const script: GateScript = () => confirmationRequired('conf_reject_1')
    let state: { status: string; errorCode?: string } = { status: 'pending' }
    const harness = await startServer({ script, lookupConfirmation: () => state })
    const client = await McpTestClient.connect(harness.socketPath)
    const created = await client.request('tools/call', {
      name: 'alpha_import_file',
      arguments: { entityRef: 'workspace.shop:shp_01', path: '/tmp/订单.csv' },
      _meta: TASKS_META,
    })
    const taskId = (created['result'] as Record<string, unknown>)['taskId'] as string
    await waitForTaskStatus(client, taskId, 'input_required')
    state = { status: 'rejected' }
    const failed = await waitForTaskStatus(client, taskId, 'failed')
    expect((failed['error'] as Record<string, unknown>)['data']).toMatchObject({ code: 'GRANT_DENIED' })
  })

  it('tasks/cancel 收口并回收待决确认卡；非声明客户端的 tasks/* → -32021', async () => {
    const script: GateScript = () => confirmationRequired('conf_cancel_1')
    const harness = await startServer({ script, lookupConfirmation: () => ({ status: 'pending' }) })
    const client = await McpTestClient.connect(harness.socketPath)
    const created = await client.request('tools/call', {
      name: 'alpha_import_file',
      arguments: { entityRef: 'workspace.shop:shp_01', path: '/tmp/订单.csv' },
      _meta: TASKS_META,
    })
    const taskId = (created['result'] as Record<string, unknown>)['taskId'] as string
    await waitForTaskStatus(client, taskId, 'input_required')
    const cancelled = await client.request('tasks/cancel', { taskId, _meta: TASKS_META })
    expect((cancelled['result'] as Record<string, unknown>)['resultType']).toBe('complete')
    const task = await waitForTaskStatus(client, taskId, 'cancelled')
    expect(task['statusMessage']).toContain('取消')
    expect(harness.rejections).toEqual([{ clientId: 'harness:tasks', confirmationId: 'conf_cancel_1' }])

    // 同请求不带扩展声明 → 协议错误 -32021（只按声明判定，不猜客户端）。
    const denied = await client.request('tasks/get', { taskId })
    expect((denied['error'] as Record<string, unknown>)['code']).toBe(-32021)
  })

  it('确认卡回收失败不静默吞错：告警 onWarning，任务取消仍成功（H4(b)）', async () => {
    const script: GateScript = () => confirmationRequired('conf_fail_1')
    const harness = await startServer({
      script,
      lookupConfirmation: () => ({ status: 'pending' }),
      rejectConfirmationFails: true,
    })
    const client = await McpTestClient.connect(harness.socketPath)
    const created = await client.request('tools/call', {
      name: 'alpha_import_file',
      arguments: { entityRef: 'workspace.shop:shp_01', path: '/tmp/订单.csv' },
      _meta: TASKS_META,
    })
    const taskId = (created['result'] as Record<string, unknown>)['taskId'] as string
    await waitForTaskStatus(client, taskId, 'input_required')
    const cancelled = await client.request('tasks/cancel', { taskId, _meta: TASKS_META })
    expect((cancelled['result'] as Record<string, unknown>)['resultType']).toBe('complete')
    await waitForTaskStatus(client, taskId, 'cancelled')
    expect(harness.warnings).toContain('confirmation_reject.failed')
  })

  it('tasks/cancel 真的 abort 执行中的导入（H4：不是只标状态）', async () => {
    // 模拟长导入：执行挂起，直到信号 abort 才收口。
    const script: GateScript = (): Promise<GateResult> =>
      new Promise(() => {
        // 永不 resolve：由取消信号命中 abort 后，任务以 cancelled 收口。
      })
    const harness = await startServer({ script, lookupConfirmation: () => ({ status: 'pending' }) })
    const client = await McpTestClient.connect(harness.socketPath)
    const created = await client.request('tools/call', {
      name: 'alpha_import_file',
      arguments: { entityRef: 'workspace.shop:shp_01', path: '/tmp/订单.csv' },
      _meta: TASKS_META,
    })
    const taskId = (created['result'] as Record<string, unknown>)['taskId'] as string
    await waitForTaskStatus(client, taskId, 'working')
    expect(harness.gate.lastSignal?.aborted).toBe(false)

    await client.request('tasks/cancel', { taskId, _meta: TASKS_META })
    await waitForTaskStatus(client, taskId, 'cancelled')
    expect(harness.gate.lastSignal?.aborted).toBe(true)
  })

  it('客户端断连 → 未终结任务取消并回收待决确认卡（不拖死内核）', async () => {
    const script: GateScript = () => confirmationRequired('conf_drop_1')
    const harness = await startServer({ script, lookupConfirmation: () => ({ status: 'pending' }) })
    const client = await McpTestClient.connect(harness.socketPath)
    const created = await client.request('tools/call', {
      name: 'alpha_import_file',
      arguments: { entityRef: 'workspace.shop:shp_01', path: '/tmp/订单.csv' },
      _meta: TASKS_META,
    })
    expect((created['result'] as Record<string, unknown>)['resultType']).toBe('task')
    client.close()
    const startedAt = Date.now()
    while (harness.rejections.length === 0 && Date.now() - startedAt < 2_000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(harness.rejections).toEqual([{ clientId: 'harness:tasks', confirmationId: 'conf_drop_1' }])
  })
})

describe('活跃任务上限与主动清扫（H5 / L3）', () => {
  it('单连接活跃任务达上限后直接拒收（不排队、不无限堆）', async () => {
    // 每个任务都挂在执行中（永不 resolve），活跃数不会自行下降。
    const script: GateScript = (): Promise<GateResult> => new Promise(() => undefined)
    const harness = await startServer({ script, lookupConfirmation: () => ({ status: 'pending' }) })
    const client = await McpTestClient.connect(harness.socketPath)
    for (let index = 0; index < MAX_ACTIVE_TASKS_PER_CONNECTION; index += 1) {
      const created = await client.request('tools/call', {
        name: 'alpha_import_file',
        arguments: { entityRef: 'workspace.shop:shp_01', path: '/tmp/订单.csv' },
        _meta: TASKS_META,
      })
      expect((created['result'] as Record<string, unknown>)['resultType']).toBe('task')
    }
    const overflow = await client.request('tools/call', {
      name: 'alpha_import_file',
      arguments: { entityRef: 'workspace.shop:shp_01', path: '/tmp/订单.csv' },
      _meta: TASKS_META,
    })
    const result = overflow['result'] as Record<string, unknown>
    expect(result['isError']).toBe(true)
    expect(JSON.parse((result['content'] as Array<{ text: string }>)[0]!.text)).toMatchObject({
      error: { code: 'CAPACITY' },
    })
  })

  it('sweepStale 收口长时间无进展的在途任务（TTL 不再只被动 prune）', () => {
    let now = 1_700_000_000_000
    const store = new McpTaskStore({ now: () => now })
    const first = store.create({ capability: 'alpha_import_file', clientId: 'c1', connectionId: 'conn_1', args: {} })
    const second = store.create({ capability: 'alpha_import_file', clientId: 'c1', connectionId: 'conn_1', args: {} })
    expect(store.activeCount()).toBe(2)
    expect(store.activeCount('conn_1')).toBe(2)
    expect(store.activeCount('conn_2')).toBe(0)

    // 未超时：不动。
    now += DEFAULT_TASK_ACTIVE_TTL_MS - 1
    expect(store.sweepStale(DEFAULT_TASK_ACTIVE_TTL_MS)).toHaveLength(0)
    expect(store.activeCount()).toBe(2)

    // 超时：两个都被收口为 failed，活跃数归零。
    now += 2
    const swept = store.sweepStale(DEFAULT_TASK_ACTIVE_TTL_MS)
    expect(swept.map((record) => record.taskId).sort()).toEqual([first.taskId, second.taskId].sort())
    expect(store.activeCount()).toBe(0)
    expect(swept.every((record) => record.status === 'failed')).toBe(true)
  })
})

describe('Tasks 声明判定（L3）', () => {
  it('显式 false / undefined 不算声明；只有真实对象才算', () => {
    const meta = (value: unknown): unknown => ({
      _meta: {
        'io.modelcontextprotocol/clientCapabilities': {
          extensions: { 'io.modelcontextprotocol/tasks': value },
        },
      },
    })
    expect(clientDeclaresTasks(meta({}))).toBe(true)
    expect(clientDeclaresTasks(meta({ supported: true }))).toBe(true)
    expect(clientDeclaresTasks(meta(false))).toBe(false)
    expect(clientDeclaresTasks(meta(undefined))).toBe(false)
    expect(clientDeclaresTasks({})).toBe(false)
    expect(clientDeclaresTasks(null)).toBe(false)
  })
})
