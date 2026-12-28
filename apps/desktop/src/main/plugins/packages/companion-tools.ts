/**
 * 伴生进程动态 `<packageId>_*` 工具校验、注册与回环 HTTP 网关转发（守 `check:host` ≤350 行门禁）。
 * - `id` 必以 `${packageId}_` 开头且禁覆盖内置能力；档位禁 `human-only`，全程经 `ControlGate` 审计与预检；
 * - 重复 `reportState` 幂等对账，停伴生/停包时调用 disposer 彻底卸载。
 */
import { ERROR_META, GinkoError, type ErrorCode } from '@ginko/browser-core'
import {
  ALL_CAPABILITY_SCHEMAS,
  type CapabilityDefinition,
  type InvocationContext,
  type PrecheckResult,
} from '@ginko/control-plane'
import type { CapabilityTier, CompanionDynamicToolSpec } from '@ginko/desktop-contracts'
import { assertLoopbackControlEndpoint, type CompanionControlFetchFn } from './companion-discovery'

export const COMPANION_TOOL_DEFAULT_TIMEOUT_MS = 30_000
export const COMPANION_TOOL_IMPORT_TIMEOUT_MS = 600_000
export const COMPANION_TOOL_PRECHECK_TIMEOUT_MS = 10_000

const ALLOWED_DYNAMIC_TIERS = new Set<Exclude<CapabilityTier, 'human-only'>>([
  'read',
  'act',
  'act.lent',
  'platform.write',
  'data.write',
  'system',
])

const ALLOWED_TARGET_KINDS = new Set<CompanionDynamicToolSpec['targetKind']>(['none', 'session', 'entity'])
const DYNAMIC_TOOL_SUFFIX_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,95}$/

export type CompanionToolEndpoint = {
  readonly controlEndpoint?: string
  readonly controlSecret?: string
}

export type CompanionToolRegistrarDeps = {
  readonly registerCapability: (definition: CapabilityDefinition<string>) => () => void
  readonly hasRegisteredCapability: (id: string) => boolean
  readonly fetchFn: CompanionControlFetchFn
  readonly getEndpoint: (companionId: string) => CompanionToolEndpoint | undefined
  /** 按 `clientId` 反查当前托管运行中伴生所属 `packageId`（用于跨包转发注入宿主签认 `peer_companion`）。 */
  readonly resolveCompanionPackageId?: (clientId: string) => string | undefined
  readonly onWarning?: (message: string, details?: Record<string, unknown>) => void
}

export type CompanionToolCallerPayload =
  | { kind: 'human' }
  | { kind: 'scheduler' }
  | { kind: 'client'; clientId: string }
  | { kind: 'peer_companion'; clientId: string; peerPackageId: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function specSignature(spec: CompanionDynamicToolSpec): string {
  return JSON.stringify({
    id: spec.id,
    tier: spec.tier,
    description: spec.description,
    targetKind: spec.targetKind,
    inputSchema: spec.inputSchema,
    auditFields: spec.auditFields ?? [],
    taskSupport: spec.taskSupport ?? null,
  })
}

function callerPayloadOf(
  invocation: InvocationContext,
  targetPackageId: string,
  resolveCompanionPackageId?: (clientId: string) => string | undefined,
): CompanionToolCallerPayload {
  if (invocation.clientId === 'human') return { kind: 'human' }
  if (invocation.clientId.startsWith('scheduler:')) return { kind: 'scheduler' }
  const peerPackageId = resolveCompanionPackageId?.(invocation.clientId)
  if (peerPackageId !== undefined && peerPackageId !== '' && peerPackageId !== targetPackageId) {
    return { kind: 'peer_companion', clientId: invocation.clientId, peerPackageId }
  }
  return { kind: 'client', clientId: invocation.clientId }
}

function throwCompanionToolError(rawError: unknown, fallbackMessage: string): never {
  if (isRecord(rawError)) {
    const rawCode = rawError['code']
    const code: ErrorCode =
      typeof rawCode === 'string' && Object.hasOwn(ERROR_META, rawCode) ? (rawCode as ErrorCode) : 'STAGE_UNAVAILABLE'
    const message =
      typeof rawError['message'] === 'string' && rawError['message'] !== '' ? rawError['message'] : fallbackMessage
    const rawDetails = isRecord(rawError['details']) ? { ...rawError['details'] } : undefined
    const details =
      code === rawCode || typeof rawCode !== 'string'
        ? rawDetails
        : { ...(rawDetails ?? {}), companionErrorCode: rawCode }
    throw new GinkoError(code, message, details)
  }
  throw new GinkoError('STAGE_UNAVAILABLE', fallbackMessage)
}

function timeoutForTool(tool: CompanionDynamicToolSpec, phase: 'precheck' | 'execute'): number {
  if (phase === 'precheck') return COMPANION_TOOL_PRECHECK_TIMEOUT_MS
  if (tool.taskSupport === 'optional' || tool.id.toLowerCase().includes('import')) {
    return COMPANION_TOOL_IMPORT_TIMEOUT_MS
  }
  return COMPANION_TOOL_DEFAULT_TIMEOUT_MS
}

async function postCompanionToolInvoke(
  fetchFn: CompanionControlFetchFn,
  endpoint: CompanionToolEndpoint | undefined,
  tool: CompanionDynamicToolSpec,
  bodyPayload: Record<string, unknown>,
  phase: 'precheck' | 'execute',
  outerSignal?: AbortSignal,
): Promise<unknown> {
  if (endpoint?.controlEndpoint === undefined || endpoint.controlEndpoint.trim() === '') {
    throw new GinkoError('STAGE_UNAVAILABLE', `伴生进程尚未就绪或离线，无法执行 ${tool.id}`)
  }
  if (outerSignal?.aborted) {
    throw new GinkoError('STAGE_UNAVAILABLE', `工具调用已取消：${tool.id}`, { reason: 'aborted' })
  }
  const url = assertLoopbackControlEndpoint(endpoint.controlEndpoint)
  const controller = new AbortController()
  const timeoutMs = timeoutForTool(tool, phase)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()
  const onOuterAbort = (): void => controller.abort()
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true })

  try {
    let resp: Awaited<ReturnType<CompanionControlFetchFn>>
    try {
      resp = await fetchFn(url.toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(endpoint.controlSecret === undefined ? {} : { 'x-ginko-control-secret': endpoint.controlSecret }),
        },
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      })
    } catch (error) {
      if (outerSignal?.aborted) {
        throw new GinkoError('STAGE_UNAVAILABLE', `工具调用已取消：${tool.id}`, { reason: 'aborted' })
      }
      if (timedOut) {
        throw new GinkoError('WAIT_TIMEOUT', `伴生工具执行超时（${tool.id}，>${timeoutMs}ms）`, {
          toolId: tool.id,
          timeoutMs,
        })
      }
      throw new GinkoError(
        'STAGE_UNAVAILABLE',
        `伴生工具网关调用失败（${tool.id}）：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const parsed = await resp.json().catch(() => null)
    if (isRecord(parsed) && parsed['ok'] === false) {
      throwCompanionToolError(parsed['error'], `伴生工具返回错误（${tool.id}）`)
    }
    if (!resp.ok) {
      throw new GinkoError('STAGE_UNAVAILABLE', `伴生工具网关返回 HTTP ${resp.status}（${tool.id}）`)
    }
    return parsed
  } finally {
    clearTimeout(timer)
    outerSignal?.removeEventListener('abort', onOuterAbort)
  }
}

function toPrecheckResult(toolId: string, raw: unknown): PrecheckResult {
  const payload = isRecord(raw) && raw['ok'] === true && isRecord(raw['data']) ? raw['data'] : raw
  if (isRecord(payload)) {
    const directSummary = typeof payload['summary'] === 'string' ? payload['summary'].trim() : ''
    const targetSummary = typeof payload['targetSummary'] === 'string' ? payload['targetSummary'].trim() : ''
    const impactSummary = typeof payload['impactSummary'] === 'string' ? payload['impactSummary'].trim() : ''
    const summary = directSummary || [targetSummary, impactSummary].filter((s) => s !== '').join(' · ') || toolId
    const details: Record<string, unknown> = {
      ...(isRecord(payload['details']) ? payload['details'] : {}),
      ...(targetSummary !== '' ? { targetSummary } : {}),
      ...(impactSummary !== '' ? { impactSummary } : {}),
      ...(typeof payload['entityRef'] === 'string' ? { entityRef: payload['entityRef'] } : {}),
    }
    return Object.keys(details).length > 0 ? { summary, details } : { summary }
  }
  return { summary: toolId }
}

type RegisteredToolEntry = {
  readonly signature: string
  readonly dispose: () => void
}

/** 管理所有伴生实例动态注册的 `<packageId>_*` 工具及其可逆 disposer。 */
export class CompanionToolRegistrar {
  private readonly byCompanion = new Map<string, Map<string, RegisteredToolEntry>>()

  constructor(private readonly deps: CompanionToolRegistrarDeps) {}

  validateToolSpec(companionId: string, packageId: string, spec: CompanionDynamicToolSpec): string | null {
    const prefix = `${packageId}_`
    if (typeof spec.id !== 'string' || !spec.id.startsWith(prefix))
      return `工具 id 必须以 "${prefix}" 开头：${String(spec.id)}`
    if (!DYNAMIC_TOOL_SUFFIX_PATTERN.test(spec.id.slice(prefix.length))) return `工具 id 后缀非法：${spec.id}`
    if (Object.hasOwn(ALL_CAPABILITY_SCHEMAS, spec.id)) return `禁止覆盖宿主静态内置能力：${spec.id}`
    if (!this.byCompanion.get(companionId)?.has(spec.id) && this.deps.hasRegisteredCapability(spec.id)) {
      return `能力已被注册（静态或其他伴生占用）：${spec.id}`
    }
    if (!ALLOWED_DYNAMIC_TIERS.has(spec.tier)) return `非法动态工具档位：${String(spec.tier)}`
    if (!ALLOWED_TARGET_KINDS.has(spec.targetKind)) return `非法动态工具 targetKind：${String(spec.targetKind)}`
    if (typeof spec.description !== 'string' || spec.description.trim() === '')
      return `动态工具缺少 description：${spec.id}`
    if (!isRecord(spec.inputSchema) || spec.inputSchema['type'] !== 'object')
      return `动态工具缺少合法 object inputSchema：${spec.id}`
    return null
  }

  /** 按伴生上报的 `tools` 幂等对账注册/更新/卸载，返回当前生效的工具 id 列表。 */
  reconcile(companionId: string, packageId: string, tools: readonly CompanionDynamicToolSpec[]): string[] {
    let current = this.byCompanion.get(companionId)
    if (current === undefined) {
      current = new Map()
      this.byCompanion.set(companionId, current)
    }

    const validSpecs = new Map<string, { spec: CompanionDynamicToolSpec; sig: string }>()
    for (const spec of tools) {
      if (!isRecord(spec)) continue
      const problem = this.validateToolSpec(companionId, packageId, spec)
      if (problem !== null) {
        this.deps.onWarning?.(`拒绝注册非法伴生动态工具（${companionId}）：${problem}`, {
          companionId,
          packageId,
          toolId: typeof spec.id === 'string' ? spec.id : 'unknown',
        })
        continue
      }
      if (!validSpecs.has(spec.id)) {
        validSpecs.set(spec.id, { spec, sig: specSignature(spec) })
      }
    }

    // 1. 先卸载本轮已移除或元数据变更的旧工具
    for (const [toolId, existing] of [...current.entries()]) {
      const incoming = validSpecs.get(toolId)
      if (incoming === undefined || incoming.sig !== existing.signature) {
        existing.dispose()
        current.delete(toolId)
      }
    }

    // 2. 注册新增或变更后的工具
    for (const [toolId, { spec, sig }] of validSpecs) {
      if (current.has(toolId)) continue
      const definition: CapabilityDefinition<string> = {
        id: spec.id,
        tier: spec.tier,
        description: spec.description,
        targetKind: spec.targetKind,
        inputSchema: spec.inputSchema,
        ...(spec.auditFields !== undefined ? { auditFields: [...spec.auditFields] } : {}),
        ...(spec.taskSupport !== undefined ? { taskSupport: spec.taskSupport } : {}),
        ...(spec.tier === 'data.write'
          ? {
              precheck: async (input, invocation) => {
                const raw = await postCompanionToolInvoke(
                  this.deps.fetchFn,
                  this.deps.getEndpoint(companionId),
                  spec,
                  { kind: 'tool_invoke', toolId: spec.id, input, phase: 'precheck' },
                  'precheck',
                  invocation.signal,
                )
                return toPrecheckResult(spec.id, raw)
              },
            }
          : {}),
        handler: async (input, invocation) => {
          const raw = await postCompanionToolInvoke(
            this.deps.fetchFn,
            this.deps.getEndpoint(companionId),
            spec,
            {
              kind: 'tool_invoke',
              toolId: spec.id,
              input,
              caller: callerPayloadOf(invocation, packageId, this.deps.resolveCompanionPackageId),
              phase: 'execute',
            },
            'execute',
            invocation.signal,
          )
          if (isRecord(raw) && raw['ok'] === true && 'data' in raw) return raw['data']
          return raw
        },
      }
      try {
        const dispose = this.deps.registerCapability(definition)
        current.set(toolId, { signature: sig, dispose })
      } catch (error) {
        this.deps.onWarning?.(
          `注册伴生动态工具失败（${spec.id}）：${error instanceof Error ? error.message : String(error)}`,
          { companionId, packageId, toolId: spec.id },
        )
      }
    }

    return [...current.keys()]
  }

  listRegistered(companionId: string): string[] {
    const current = this.byCompanion.get(companionId)
    return current === undefined ? [] : [...current.keys()]
  }

  unregisterForCompanion(companionId: string): void {
    const current = this.byCompanion.get(companionId)
    if (current === undefined) return
    this.byCompanion.delete(companionId)
    for (const entry of current.values()) {
      try {
        entry.dispose()
      } catch {
        // 已卸载忽略
      }
    }
  }

  unregisterAll(): void {
    for (const companionId of [...this.byCompanion.keys()]) {
      this.unregisterForCompanion(companionId)
    }
  }
}
