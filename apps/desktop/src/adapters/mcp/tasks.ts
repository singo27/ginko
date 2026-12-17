/**
 * MCP Tasks 扩展（`io.modelcontextprotocol/tasks`，SEP-2663）的服务端状态机
 * （`docs/design/02-control/mcp-protocol.md` §5）。
 *
 * 归属：Task 对象 / `tasks/*` / 协商在 `adapters/mcp/`（协议层、零 Electron）；确认等待
 * 仍归 `control-plane` 的 `ConfirmationService`（本模块只按 `confirmationId` 查状态）；
 * 导入执行 / 进度 / 取消在 `data-runtime` 与 `data-kernel` 插件。三层不各存一份权威状态：
 * 这里存的是**协议层任务句柄**，终态只引用执行结果 / 错误信封。
 *
 * 状态机：`working ⇄ input_required(confirmationId) → completed / failed / cancelled`。
 * 判定只依据每个请求的 `_meta` 声明（`params._meta['io.modelcontextprotocol/clientCapabilities']
 * .extensions['io.modelcontextprotocol/tasks']`），绝不按客户端名 / UA 猜。
 */
import { randomUUID } from 'node:crypto'

/** 扩展标识（SEP-2663 保留名）。 */
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks'

/** modern 代次（`server/discover` 协商；legacy `initialize` 仍回显客户端代次）。 */
export const MODERN_PROTOCOL_VERSION = '2026-07-28'

/** 任务 TTL / 轮询建议（协议层常量，不进文档默认值表）。 */
export const DEFAULT_TASK_TTL_MS = 30 * 60_000
export const DEFAULT_TASK_POLL_INTERVAL_MS = 1_000

export type TaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled'

/** 一个等待输入的 server→client 请求（当前只有确认等待）。 */
export type TaskInputRequest = {
  readonly method: string
  readonly params: Record<string, unknown>
}

/** JSON-RPC 错误（Task `failed` 用；`data` 携带 Ginko 错误载荷）。 */
export type TaskError = {
  readonly code: number
  readonly message: string
  readonly data?: Record<string, unknown>
}

/** 协议层任务记录（含内部执行上下文；出网前由 `taskWire` 投影）。 */
export type McpTaskRecord = {
  readonly taskId: string
  readonly capability: string
  readonly clientId: string
  /** 创建该任务的连接（断连即取消；防跨连接污染）。 */
  readonly connectionId: string
  /** 冻结的调用参数（与确认卡冻结参数一致；不落盘）。 */
  readonly args: Record<string, unknown>
  status: TaskStatus
  statusMessage?: string
  readonly createdAt: number
  lastUpdatedAt: number
  readonly ttlMs: number
  readonly pollIntervalMs: number
  inputRequests?: Record<string, TaskInputRequest>
  confirmationId?: string
  result?: unknown
  error?: TaskError
  /** 是否已发起执行（`working` 期间防重复执行；确认批准后由 `tasks/get` 续跑）。 */
  executing: boolean
}

export type CreateTaskInput = {
  readonly capability: string
  readonly clientId: string
  readonly connectionId: string
  readonly args: Record<string, unknown>
}

/** 从请求参数判定客户端是否声明 Tasks 扩展（只依据声明，不猜客户端）。 */
export function clientDeclaresTasks(params: unknown): boolean {
  if (typeof params !== 'object' || params === null) return false
  const meta = (params as Record<string, unknown>)['_meta']
  if (typeof meta !== 'object' || meta === null) return false
  const capabilities = (meta as Record<string, unknown>)['io.modelcontextprotocol/clientCapabilities']
  if (typeof capabilities !== 'object' || capabilities === null) return false
  const extensions = (capabilities as Record<string, unknown>)['extensions']
  if (typeof extensions !== 'object' || extensions === null) return false
  // `{ tasks: false }` 是显式「不支持」，不能按「键存在」判成声明（L3）。
  const declared = (extensions as Record<string, unknown>)[TASKS_EXTENSION]
  return declared !== undefined && declared !== false
}

/** Task wire 形状（`tasks/get` 的 DetailedTask；`resultType:'complete'`）。 */
export function taskWire(record: McpTaskRecord): Record<string, unknown> {
  return {
    resultType: 'complete',
    taskId: record.taskId,
    status: record.status,
    ...(record.statusMessage === undefined ? {} : { statusMessage: record.statusMessage }),
    createdAt: new Date(record.createdAt).toISOString(),
    lastUpdatedAt: new Date(record.lastUpdatedAt).toISOString(),
    ttlMs: record.ttlMs,
    pollIntervalMs: record.pollIntervalMs,
    ...(record.inputRequests === undefined ? {} : { inputRequests: record.inputRequests }),
    ...(record.result === undefined ? {} : { result: record.result }),
    ...(record.error === undefined ? {} : { error: record.error }),
  }
}

/** `CreateTaskResult`（`tools/call` 的任务化返回；`resultType:'task'`）。 */
export function createTaskResult(record: McpTaskRecord): Record<string, unknown> {
  return {
    resultType: 'task',
    taskId: record.taskId,
    status: record.status,
    ...(record.statusMessage === undefined ? {} : { statusMessage: record.statusMessage }),
    createdAt: new Date(record.createdAt).toISOString(),
    lastUpdatedAt: new Date(record.lastUpdatedAt).toISOString(),
    ttlMs: record.ttlMs,
    pollIntervalMs: record.pollIntervalMs,
  }
}

/** 单连接同时活跃（`working` / `input_required`）任务上限：超额直接拒收，不排队。 */
export const MAX_ACTIVE_TASKS_PER_CONNECTION = 4

/** 全进程同时活跃任务上限：挡住「多连接轮着刷」绕过单连接额度。 */
export const MAX_ACTIVE_TASKS_TOTAL = 32

/** 活跃任务空闲上限：超过即收口为 failed（弃养的 `input_required` 不再永久驻留）。 */
export const DEFAULT_TASK_ACTIVE_TTL_MS = 30 * 60_000

/** 内存任务表（单 MCP Server 实例；断连 / 终态按 TTL 清理）。 */
export class McpTaskStore {
  readonly #tasks = new Map<string, McpTaskRecord>()
  readonly #now: () => number

  constructor(options: { readonly now?: () => number; readonly maxTasks?: number } = {}) {
    this.#now = options.now ?? Date.now
    this.maxTasks = options.maxTasks ?? 256
  }

  /** 在途任务上限（超出淘汰最旧终态；防单客户端刷爆 main）。 */
  readonly maxTasks: number

  create(input: CreateTaskInput): McpTaskRecord {
    this.prune()
    const now = this.#now()
    const record: McpTaskRecord = {
      taskId: `task_${randomUUID().replace(/-/g, '')}`,
      capability: input.capability,
      clientId: input.clientId,
      connectionId: input.connectionId,
      args: { ...input.args },
      status: 'working',
      createdAt: now,
      lastUpdatedAt: now,
      ttlMs: DEFAULT_TASK_TTL_MS,
      pollIntervalMs: DEFAULT_TASK_POLL_INTERVAL_MS,
      executing: false,
    }
    this.#tasks.set(record.taskId, record)
    this.trim()
    return record
  }

  get(taskId: string): McpTaskRecord | null {
    this.prune()
    return this.#tasks.get(taskId) ?? null
  }

  /** 只允许创建者连接查询 / 取消（taskId 当不可猜句柄；无 `tasks/list`）。 */
  getOwned(taskId: string, connectionId: string): McpTaskRecord | null {
    const record = this.get(taskId)
    return record === null || record.connectionId !== connectionId ? null : record
  }

  markWorking(record: McpTaskRecord, statusMessage?: string): void {
    if (isTerminalStatus(record.status)) return
    record.status = 'working'
    record.executing = true
    record.inputRequests = undefined
    record.statusMessage = statusMessage
    record.lastUpdatedAt = this.#now()
  }

  markInputRequired(
    record: McpTaskRecord,
    confirmationId: string,
    statusMessage: string,
    precheck?: Record<string, unknown>,
  ): void {
    if (isTerminalStatus(record.status)) return
    record.status = 'input_required'
    record.executing = false
    record.confirmationId = confirmationId
    record.statusMessage = statusMessage
    record.inputRequests = {
      confirmation: {
        method: 'ginko/confirmation',
        params: {
          confirmationId,
          inboxHint: 'Ginko 全局收件箱',
          capability: record.capability,
          ...(precheck !== undefined ? { precheck } : {}),
        },
      },
    }
    record.lastUpdatedAt = this.#now()
  }

  complete(record: McpTaskRecord, result: unknown, statusMessage?: string): void {
    if (isTerminalStatus(record.status)) return
    record.status = 'completed'
    record.executing = false
    record.result = result
    record.inputRequests = undefined
    if (statusMessage !== undefined) record.statusMessage = statusMessage
    record.lastUpdatedAt = this.#now()
  }

  fail(record: McpTaskRecord, error: TaskError, statusMessage?: string): void {
    if (isTerminalStatus(record.status)) return
    record.status = 'failed'
    record.executing = false
    record.error = error
    record.inputRequests = undefined
    if (statusMessage !== undefined) record.statusMessage = statusMessage
    record.lastUpdatedAt = this.#now()
  }

  /** 取消（幂等）：终态不再变更；调用方负责回收确认卡。 */
  cancel(record: McpTaskRecord, reason = '任务已由客户端取消'): void {
    if (isTerminalStatus(record.status)) return
    record.status = 'cancelled'
    record.executing = false
    record.inputRequests = undefined
    record.statusMessage = reason
    record.lastUpdatedAt = this.#now()
  }

  /** 断连：取消该连接创建的全部未终结任务（不拖死内核 / 不长期占待决卡）。 */
  cancelForConnection(connectionId: string, reason = '客户端已断开'): McpTaskRecord[] {
    const cancelled: McpTaskRecord[] = []
    for (const record of this.#tasks.values()) {
      if (record.connectionId !== connectionId) continue
      if (record.status === 'completed' || record.status === 'failed' || record.status === 'cancelled') continue
      this.cancel(record, reason)
      cancelled.push(record)
    }
    return cancelled
  }

  /** 当前任务数（含在途；诊断 / 测试用）。 */
  size(): number {
    return this.#tasks.size
  }

  /** 清掉超过 TTL 的终态任务（在途任务由 `sweepStale` 收口，不在这里静默删除）。 */
  prune(): void {
    const now = this.#now()
    for (const [taskId, record] of this.#tasks) {
      if (record.status === 'working' || record.status === 'input_required') continue
      if (now - record.createdAt > record.ttlMs) this.#tasks.delete(taskId)
    }
  }

  /** 活跃任务数（`working` / `input_required`），可按连接过滤。 */
  activeCount(connectionId?: string): number {
    let count = 0
    for (const record of this.#tasks.values()) {
      if (record.status !== 'working' && record.status !== 'input_required') continue
      if (connectionId !== undefined && record.connectionId !== connectionId) continue
      count += 1
    }
    return count
  }

  /**
   * 收口「被弃养」的在途任务：超过 `ttlMs` 没有状态更新（客户端既不轮询也不取消）即判
   * failed。返回被收口的记录，调用方负责 abort 中止器并回收确认卡。
   */
  sweepStale(ttlMs: number): McpTaskRecord[] {
    const now = this.#now()
    const swept: McpTaskRecord[] = []
    for (const record of this.#tasks.values()) {
      if (record.status !== 'working' && record.status !== 'input_required') continue
      if (now - record.lastUpdatedAt <= ttlMs) continue
      record.status = 'failed'
      record.executing = false
      record.statusMessage = '任务长时间无进展，已收口（可重新发起）'
      record.lastUpdatedAt = now
      record.inputRequests = undefined
      swept.push(record)
    }
    return swept
  }

  private trim(): void {
    if (this.#tasks.size <= this.maxTasks) return
    for (const [taskId, record] of this.#tasks) {
      if (this.#tasks.size <= this.maxTasks) break
      if (record.status === 'working' || record.status === 'input_required') continue
      this.#tasks.delete(taskId)
    }
  }
}

/** 任务状态是否终态。 */
export function isTerminalStatus(status: TaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}
