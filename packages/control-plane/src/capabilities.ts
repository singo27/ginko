/**
 * 可逆能力注册表：静态目录绑定、动态注册、按 id 调用、统一错误信封。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §1–§2；
 * `docs/design/02-control/mcp-protocol.md` §3；`docs/design/invariants.md` I13、I16。
 * 历史依据：`docs/design/host-composition.md`。
 *
 * 纪律：静态元数据在 `capability-catalog.ts`；本文件只提供 `CapabilityRegistry`。
 * 壳层不存在绕过注册表的私有写 IPC（I13）。未预期异常收敛为 `STAGE_UNAVAILABLE`。
 * `human-only` 能力在 MCP 工具面物理不存在。
 */
import { asGinkoError, GinkoError } from '@ginko/browser-core'
import type {
  CapabilitySpec,
  CapabilityTargetKind,
  CapabilityTier,
  CommandInput,
  CommandName,
  CommandOutput,
  InvokeResult,
  JsonSchema,
  TabAccess,
} from '@ginko/contracts'
import { ALL_CAPABILITY_SCHEMAS, assertTargetFieldInSchema } from './tool-schemas'

export type { CapabilitySpec, CapabilityTargetKind, CapabilityTier, TabAccess }

/** 调用上下文：谁是调用方、在哪个窗口发起的。 */
export type InvocationContext = {
  clientId: string
  windowId: string
  /**
   * 只读预检的中止信号（`data.write` 生卡前钩子）：闸门超时会 abort，钩子必须立刻
   * `stream.destroy()` / 取消内核请求，禁止「超时只抛错、读流继续跑」。
   */
  readonly signal?: AbortSignal
}

export type CapabilityHandler<C extends CommandName> = (
  input: CommandInput<C>,
  context: InvocationContext,
) => CommandOutput<C> | Promise<CommandOutput<C>>

export type DynamicCapabilityHandler = (input: Record<string, unknown>, context: InvocationContext) => unknown

/**
 * 只读预检结果（`control-plane.md` §5.1）：`summary` 进确认卡六要素「对象与范围」，
 * `details` 进 `CONFIRMATION_REQUIRED.details.precheck`（Task `input_required` 同带）。
 */
export type PrecheckResult = {
  summary: string
  details?: Record<string, unknown>
}

/**
 * 能力只读预检（生卡前执行、零副作用、超时受控）：`data.write` 出卡前由 `ControlGate` 调用，
 * 让「人批准的对象」与「将要写入的对象」一致（0013 §3.2）。抛错按真实错误返回，
 * 绝不降级为「无摘要直接批准」。
 */
export type CapabilityPrecheck = (
  input: Record<string, unknown>,
  context: InvocationContext,
) => PrecheckResult | null | Promise<PrecheckResult | null>

/** `bind` 的可选挂载面（M2：只读预检钩子）。 */
export type CapabilityBindOptions = {
  precheck?: CapabilityPrecheck
}

/** 能力注册项：在 `CapabilitySpec` 上挂执行器。`targetKind` 缺省 `none`。 */
export type CapabilityDefinition<C extends string = string> = Omit<CapabilitySpec, 'id' | 'targetKind'> & {
  id: C
  targetKind?: CapabilityTargetKind
  handler: [C] extends [CommandName] ? CapabilityHandler<C> : DynamicCapabilityHandler
  precheck?: CapabilityPrecheck
}

export type CapabilityInfo = {
  id: string
  tier: CapabilityTier
  description: string
  humanOnly: boolean
  viewAction: boolean
  companionOnly: boolean
  requiresWatch: boolean
  targetKind: CapabilityTargetKind
  tabAccess?: TabAccess
  auditFields?: readonly string[]
  inputSchema?: JsonSchema
  taskSupport?: 'optional'
  precheck?: CapabilityPrecheck
}

type Binding = { token: symbol; handler: DynamicCapabilityHandler; precheck?: CapabilityPrecheck }
type StoredSpec = CapabilityInfo & { dynamicToken?: symbol }

function toCapabilityInfo(entry: StoredSpec): CapabilityInfo {
  const { dynamicToken: _, ...info } = entry
  return info
}

function resolveSpec(spec: CapabilitySpec, id: string): CapabilityInfo {
  const inputSchema = spec.inputSchema ?? ALL_CAPABILITY_SCHEMAS[id]
  return {
    id,
    tier: spec.tier,
    description: spec.description,
    humanOnly: spec.humanOnly === true,
    viewAction: spec.viewAction === true,
    companionOnly: spec.companionOnly === true,
    requiresWatch: spec.requiresWatch === true,
    targetKind: spec.targetKind,
    ...(spec.tabAccess !== undefined ? { tabAccess: spec.tabAccess } : {}),
    ...(spec.auditFields !== undefined ? { auditFields: spec.auditFields } : {}),
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    ...(spec.taskSupport !== undefined ? { taskSupport: spec.taskSupport } : {}),
  }
}

function once(dispose: () => void): () => void {
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    dispose()
  }
}

/** 能力注册表：静态目录可逆绑定、动态注册、按 id 调用、统一错误信封。 */
export class CapabilityRegistry {
  private readonly catalog = new Map<string, StoredSpec>()
  private readonly dynamic = new Map<string, StoredSpec>()
  private readonly bindings = new Map<string, Binding>()
  private readonly dynamicChangeListeners = new Set<() => void>()

  /** 装载静态目录（未绑 handler 的条目处于 unbound 态；`list()` 立即可用）。 */
  loadCatalog(specs: readonly CapabilitySpec[]): this {
    for (const spec of specs) {
      const id = spec.id
      if (this.catalog.has(id) || this.dynamic.has(id)) {
        throw new GinkoError('INVALID_INPUT', `能力重复注册：${id}`)
      }
      this.catalog.set(id, resolveSpec(spec, id))
    }
    return this
  }

  has(id: string): boolean {
    return this.catalog.has(id) || this.dynamic.has(id)
  }

  /** 是否为运行期动态注册的插件能力（非静态内置目录能力）。 */
  isDynamic(id: string): boolean {
    return this.dynamic.has(id)
  }

  /** 按能力 id 查档位（静态目录与动态能力统一覆盖，未知返回 undefined）。 */
  tierOf(id: string): CapabilityTier | undefined {
    return this.catalog.get(id)?.tier ?? this.dynamic.get(id)?.tier
  }

  /** 订阅动态可见能力注册/卸载变化（供 MCP Server 推送 `notifications/tools/list_changed`）。 */
  onDidChangeDynamic(listener: () => void): () => void {
    this.dynamicChangeListeners.add(listener)
    return () => {
      this.dynamicChangeListeners.delete(listener)
    }
  }

  private emitDynamicChanged(): void {
    for (const listener of [...this.dynamicChangeListeners]) {
      try {
        listener()
      } catch {
        // 监听异常不反杀注册表主流程
      }
    }
  }

  /** 该能力已在目录/动态表中且当前绑有活跃 handler。 */
  isBound(id: string): boolean {
    return this.has(id) && this.bindings.has(id)
  }

  list(): CapabilityInfo[] {
    return [...this.catalog.values(), ...this.dynamic.values()].map(toCapabilityInfo)
  }

  /** M1b `tools/list`：全部非 `human-only` 且非纯视图动作的能力。 */
  listExposedCapabilities(): CapabilityInfo[] {
    return this.list().filter((capability) => !capability.humanOnly && !capability.viewAction)
  }

  /** 当前未绑 handler 的目录能力 id（不含动态注册项）。 */
  listUnboundIds(filter?: (id: CommandName) => boolean): CommandName[] {
    const ids: CommandName[] = []
    for (const rawId of this.catalog.keys()) {
      if (this.bindings.has(rawId)) continue
      const id = rawId as CommandName
      if (filter !== undefined && !filter(id)) continue
      ids.push(id)
    }
    return ids
  }

  /** 绑定执行器。重复绑定抛 `INVALID_INPUT`。返回单次幂等 disposer。 */
  bind<C extends CommandName>(id: C, handler: CapabilityHandler<C>, options: CapabilityBindOptions = {}): () => void {
    if (!this.catalog.has(id)) throw new GinkoError('INVALID_INPUT', `能力未在目录中：${id}`)
    if (this.bindings.has(id)) throw new GinkoError('INVALID_INPUT', `能力已绑定：${id}`)
    const token = Symbol(id)
    this.bindings.set(id, {
      token,
      handler: handler as unknown as DynamicCapabilityHandler,
      ...(options.precheck !== undefined ? { precheck: options.precheck } : {}),
    })
    return once(() => {
      const current = this.bindings.get(id)
      if (current?.token === token) this.bindings.delete(id)
    })
  }

  /** 已绑定能力挂载的只读预检钩子（未绑定 / 未挂载返回 `undefined`）。 */
  precheckOf(id: string): CapabilityPrecheck | undefined {
    return this.bindings.get(id)?.precheck
  }

  /** 动态注册元数据 + 执行器（支持内置 `CommandName` 与插件 `<packageId>_*` 动态能力）。返回的 disposer 同时移除 handler 与定义。 */
  register<C extends string = string>(definition: CapabilityDefinition<C>): () => void {
    if (this.catalog.has(definition.id) || this.dynamic.has(definition.id)) {
      throw new GinkoError('INVALID_INPUT', `能力重复注册：${definition.id}`)
    }
    const token = Symbol(definition.id)
    const spec = resolveSpec(
      {
        id: definition.id,
        tier: definition.tier,
        description: definition.description,
        targetKind: definition.targetKind ?? 'none',
        ...(definition.humanOnly !== undefined ? { humanOnly: definition.humanOnly } : {}),
        ...(definition.viewAction !== undefined ? { viewAction: definition.viewAction } : {}),
        ...(definition.companionOnly !== undefined ? { companionOnly: definition.companionOnly } : {}),
        ...(definition.requiresWatch !== undefined ? { requiresWatch: definition.requiresWatch } : {}),
        ...(definition.tabAccess !== undefined ? { tabAccess: definition.tabAccess } : {}),
        ...(definition.auditFields !== undefined ? { auditFields: definition.auditFields } : {}),
        ...(definition.inputSchema !== undefined ? { inputSchema: definition.inputSchema } : {}),
        ...(definition.taskSupport !== undefined ? { taskSupport: definition.taskSupport } : {}),
      },
      definition.id,
    )
    const exposesTool = !spec.humanOnly && !spec.viewAction
    if (exposesTool) {
      if (spec.targetKind !== 'none' && spec.inputSchema === undefined) {
        throw new GinkoError(
          'INVALID_INPUT',
          `动态能力 ${definition.id} 缺少 inputSchema（targetKind=${spec.targetKind}）`,
        )
      }
      if (spec.inputSchema !== undefined) {
        assertTargetFieldInSchema(spec, spec.inputSchema)
      }
    }
    this.dynamic.set(definition.id, {
      ...spec,
      ...(definition.precheck !== undefined ? { precheck: definition.precheck } : {}),
      dynamicToken: token,
    })
    this.bindings.set(definition.id, {
      token,
      handler: definition.handler as unknown as DynamicCapabilityHandler,
      ...(definition.precheck !== undefined ? { precheck: definition.precheck } : {}),
    })
    if (exposesTool) this.emitDynamicChanged()
    return once(() => {
      const current = this.bindings.get(definition.id)
      if (current?.token === token) this.bindings.delete(definition.id)
      const entry = this.dynamic.get(definition.id)
      const removed = entry?.dynamicToken === token && this.dynamic.delete(definition.id)
      if (removed && exposesTool) this.emitDynamicChanged()
    })
  }

  /** 调用能力；所有异常收敛为统一错误信封，绝不把原始异常抛给 IPC / MCP 层。 */
  async invoke(id: string, input: unknown, context: InvocationContext): Promise<InvokeResult<unknown>> {
    if (!this.has(id)) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `未知能力：${id}`,
          retryable: false,
          nextAction: 'check the capability list',
        },
      }
    }
    const binding = this.bindings.get(id)
    if (binding === undefined) {
      return { ok: false, error: new GinkoError('STAGE_UNAVAILABLE', `能力当前不可用：${id}`).toPayload() }
    }
    try {
      return { ok: true, data: await binding.handler(input as Record<string, unknown>, context) }
    } catch (error) {
      return { ok: false, error: asGinkoError(error).toPayload() }
    }
  }
}
