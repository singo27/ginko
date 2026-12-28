/**
 * 全进程唯一控制闸门：壳层 / 菜单 / 快捷键 / MCP / 调度器统一入口。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §1、`docs/decisions/0038`。
 *
 * 固定八步管线，无旁路。
 */
import { asGinkoError, GinkoError, newCallId, tryNormalizeOrigin } from '@ginko/browser-core'
import type { BrowserStore, Clock } from '@ginko/browser-core'
import type {
  CapabilityTargetKind,
  Cause,
  ErrorPayloadView,
  InvokeResult,
  JsonSchema,
  TabAccess,
  ViewKind,
} from '@ginko/desktop-contracts'
import { isCapabilityAllowedForViewKind, normalizeCapabilityId } from '@ginko/desktop-contracts'
import { runCapabilityFrame, setCauseAuditId } from './cause'
import type { AuditLog, AuditTier } from './audit-log'
import { projectAuditParams } from './audit-fields'
import type { CapabilityPrecheck, CapabilityRegistry, PrecheckResult } from './capabilities'
import type { ConfirmationService, ConfirmationTarget } from './confirmations'
import type { GrantService } from './grants'
import { validateAgainstJsonSchema } from './json-schema'
import {
  assertAllowedGrantOriginPattern,
  evaluatePolicy,
  GrantRateLimiter,
  isWriteTierCapability,
  SAFE_DEGRADE_CAPABILITIES,
  type PolicyTier,
} from './policy'
import { ALL_CAPABILITY_SCHEMAS, toolRequiresTarget } from './tool-schemas'
import {
  assertWriteWatchSatisfied,
  EntityWriteLockRegistry,
  WATCH_REQUIRED_REASON,
  type EntityWriteLockHandle,
} from './write-gate'

export type ControlCaller =
  | { kind: 'human'; windowId: string; viewKind: ViewKind }
  | { kind: 'plugin_ui'; windowId: string; packageId: string }
  | { kind: 'client'; clientId: string; displayName: string; clientRole?: 'external' | 'companion' }
  | { kind: 'scheduler'; planId: string }

export type ControlGateExecuteInput = {
  caller: ControlCaller
  capabilityId: string
  rawInput: unknown
  confirmationId?: string
  /**
   * 调用方取消信号（MCP Task 取消 / 断连、宿主超时）：透传进能力 handler 的
   * `InvocationContext.signal`，长任务（导入）在**提交前**检查它并零写入中止（`0013` §3.3 第 6 条）。
   */
  signal?: AbortSignal
}

export type WindowActiveTarget = {
  sessionId?: string
  tabId?: string
}

export type TabLookup = {
  tabId: string
  sessionId: string
  origin?: string
  owner: 'human' | { clientId: string }
  lend?: { status: string; clientId: string; lendGen?: number }
  windowId?: string | null
}

export type EntityLookup = {
  sessionId: string
  sessionIds?: readonly string[]
  packageId?: string
}

export type BookmarkLookup = { scope: 'session'; sessionId: string } | { scope: 'global'; sessionId: null }

export type ControlGateLookups = {
  resolveWindowActiveTarget: (windowId: string) => WindowActiveTarget | null
  lookupTab: (tabId: string) => TabLookup | null
  lookupBookmark: (bookmarkId: string) => BookmarkLookup | EntityLookup | null
  lookupDownload: (downloadId: string) => EntityLookup | null
  lookupSession: (sessionId: string) => boolean
  /**
   * 业务实体反查：`entityRef → 绑定主会话与可选多会话列表`。
   * 未挂载解析器或缺项返回 `null` / `undefined` → `NOT_FOUND`（I2：禁止回退猜测实体）。
   */
  lookupEntity?: (entityRef: string) => EntityLookup | null | undefined
  windowIdForSession?: (sessionId: string) => string | null
  /** `page_evaluate`：会话策略已开启且无业务实体绑定。缺省视为关闭。 */
  isPageEvaluateAllowed?: (sessionId: string) => boolean
  /** 目标会话当前写端点闸门保护态（0063）：供确认卡六要素诚实披露。 */
  lookupWriteGateStatus?: (sessionId: string) => 'active' | 'entity_bound_no_endpoints' | 'unprotected'
  /** 确认卡内存冻结上下文的根 traceId。 */
  lookupConfirmationTraceId?: (confirmationId: string) => string | null
  /** 决定内核的根 traceId。 */
  lookupDecisionTraceId?: (decisionId: string) => string | null
  /** S12：判定目标会话/标签当前是否处于人工可见激活态或后台镜像观看态（watch-mode）。 */
  isTargetWatched?: (target: { sessionId?: string; tabId?: string; entityRef?: string }) => boolean
  /** S12：反查会话绑定的全部业务实体引用，供未显式携带 entityRef 的会话级平台写动作共享实体互斥写锁。 */
  lookupBoundEntitiesForSession?: (sessionId: string) => readonly string[]
  /** 纵深防御：判定目标（或栈顶）浮层是否为受保护的安全/决定浮层，禁止 `plugin_ui` 关闭。 */
  isProtectedSurface?: (windowId: string, surfaceId?: string) => boolean
  /** 纵深防御：校验伴生进程 `companionId` 是否归属调用方插件包 `packageId`。 */
  isOwnCompanion?: (packageId: string, companionId: string) => boolean
}

/**
 * `data.write` 出卡前只读预检的超时上限（毫秒）：预检失败按真实错误返回，
 * 超时以 `STAGE_UNAVAILABLE(details.reason='precheck_timeout')` 收口，绝不「无摘要直接批准」。
 */
export const PRECHECK_TIMEOUT_MS = 5_000

/** 借出标签自动享受 `act.lent` 的页面导航 / 输入能力（control-plane §2）。 */
const LENT_ACT_CAPABILITIES = new Set(['page_act', 'page_navigate', 'page_back', 'page_forward', 'page_reload'])
const SAFE_DEGRADE_SET = new Set(SAFE_DEGRADE_CAPABILITIES)

/** 持久化的 result_unknown 熔断记录键（重启后仍保持阻断，仅人工 `audit_clearResultUnknown` 解除）。 */
export const RESULT_UNKNOWN_BLOCKS_SETTING_KEY = 'control.resultUnknownBlocks' as const

export type ControlGateOptions = {
  registry: CapabilityRegistry
  grants: GrantService
  confirmations: ConfirmationService
  audit: AuditLog
  clock: Clock
  lookups: ControlGateLookups
  /** 可选存储：持久化 `result_unknown` 熔断集合以跨重启生效（I17）。 */
  store?: BrowserStore
  isTabLentTo?: (clientId: string, tabId: string) => boolean
  onExecuted?: (info: { caller: ControlCaller; capabilityId: string; windowId: string | null }) => void
  onDeferredDecision?: (decisionId: string, ctx: { intentAuditId: string; capability: string; tier: AuditTier }) => void
  onConfirmationsChanged?: () => void
  /** 审计终态失败（result_unknown）熔断告警钩子（I17）。 */
  onAlert?: (info: { clientId: string; tabId: string | null; capability: string; reason: string }) => void
  /** 预检超时覆盖（测试注入；缺省 `PRECHECK_TIMEOUT_MS`）。 */
  precheckTimeoutMs?: number
  /** S12：会话与业务实体级互斥在途写锁注册表（缺省自动创建，可与 CDP 写端点闸门共享同一实例）。 */
  writeLocks?: EntityWriteLockRegistry
}

type NormalizedArgs = Record<string, unknown>

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringField(args: NormalizedArgs, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * `plugin_ui`（`ginko-pkg://<packageId>` 工作台视图）允许调用的宿主静态能力白名单（纵深防御第二层）。
 * 严禁包含 `tab_list`/`tab_close`/密码/授权/历史/书签/设置/任意人侧能力。
 */
const PLUGIN_UI_STATIC_ALLOWLIST = new Set([
  'session_list',
  'session_switch',
  'session_create',
  'proxy_profile_list',
  'tab_open',
  'page_wait',
  'ui_setViewMode',
  'ui_openSurface',
  'ui_closeSurface',
  'rpa_companion_control',
  'rpa_companion_status',
  'rpa_companion_syncBindings',
  'platform_identityProbe',
  'platform_signedFetch',
  'platform_downloadFile',
])

const PLUGIN_UI_OWN_PACKAGE_CAPABILITIES = new Set([
  'platform_identityProbe',
  'platform_signedFetch',
  'platform_downloadFile',
  'rpa_companion_syncBindings',
])

function isOwnCompanionDefault(packageId: string, companionId: string): boolean {
  return (
    companionId === packageId ||
    companionId.startsWith(`${packageId}:`) ||
    companionId.startsWith(`${packageId}-`) ||
    companionId.startsWith(`${packageId}_`)
  )
}

function isCapabilityAllowedForPluginUi(
  packageId: string,
  capabilityId: string,
  isDynamic: boolean,
  rawArgs: NormalizedArgs,
  windowId: string,
  lookups: ControlGateLookups,
): boolean {
  if (isDynamic) {
    return capabilityId.startsWith(`${packageId}_`) && capabilityId.length > packageId.length + 1
  }
  if (!PLUGIN_UI_STATIC_ALLOWLIST.has(capabilityId)) return false
  if (PLUGIN_UI_OWN_PACKAGE_CAPABILITIES.has(capabilityId)) {
    return rawArgs['packageId'] === packageId
  }
  if (capabilityId === 'ui_openSurface') {
    const surface = rawArgs['surface']
    if (!isPlainObject(surface) || !isPlainObject(surface['content'])) return false
    return surface['content']['key'] === 'inbox'
  }
  if (capabilityId === 'ui_setViewMode') {
    const mode = rawArgs['mode']
    if (!isPlainObject(mode)) return false
    if (mode['kind'] === 'browse') return true
    return mode['kind'] === 'workspace' && mode['packageId'] === packageId
  }
  if (capabilityId === 'ui_closeSurface') {
    const surfaceId =
      typeof rawArgs['surfaceId'] === 'string' && rawArgs['surfaceId'] !== '' ? rawArgs['surfaceId'] : undefined
    if (lookups.isProtectedSurface?.(windowId, surfaceId) === true) return false
    return true
  }
  if (capabilityId === 'rpa_companion_control') {
    const companionId = typeof rawArgs['companionId'] === 'string' ? rawArgs['companionId'].trim() : ''
    if (companionId === '') return false
    if (lookups.isOwnCompanion !== undefined) {
      return lookups.isOwnCompanion(packageId, companionId)
    }
    return isOwnCompanionDefault(packageId, companionId)
  }
  return true
}

function clientIdOf(caller: ControlCaller): string {
  if (caller.kind === 'human') return 'human'
  if (caller.kind === 'plugin_ui') return `plugin_ui:${caller.packageId}`
  if (caller.kind === 'client') return caller.clientId
  return `scheduler:${caller.planId}`
}

function clientKindOf(caller: ControlCaller): 'human' | 'harness' | 'scheduler' {
  if (caller.kind === 'human') return 'human'
  if (caller.kind === 'scheduler') return 'scheduler'
  return 'harness'
}

function displayNameOf(caller: ControlCaller): string {
  if (caller.kind === 'human') return '人'
  if (caller.kind === 'plugin_ui') return `plugin_ui:${caller.packageId}`
  if (caller.kind === 'client') return caller.displayName
  return `scheduler:${caller.planId}`
}

function schemaOf(definition: { id: string; inputSchema?: JsonSchema }): JsonSchema | undefined {
  return definition.inputSchema ?? ALL_CAPABILITY_SCHEMAS[definition.id]
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function envelopeError(error: unknown): InvokeResult<unknown> {
  const payload = asGinkoError(error).toPayload() as ErrorPayloadView
  return { ok: false, error: payload }
}

function fillHumanDefaults(
  targetKind: CapabilityTargetKind,
  schema: JsonSchema | undefined,
  args: NormalizedArgs,
  windowTarget: WindowActiveTarget | null,
): NormalizedArgs {
  if (windowTarget === null) return args
  const next = { ...args }
  const properties = schema?.properties
  const scopeIsGlobal = stringField(next, 'scope') === 'global'
  const needsSessionId =
    !scopeIsGlobal &&
    targetKind !== 'bookmark' &&
    (properties !== undefined
      ? 'sessionId' in properties
      : targetKind === 'session' || targetKind === 'tab' || targetKind === 'bookmark_scope')
  const needsTabId = properties !== undefined ? 'tabId' in properties : targetKind === 'tab'
  if (stringField(next, 'sessionId') === undefined && windowTarget.sessionId !== undefined && needsSessionId) {
    next.sessionId = windowTarget.sessionId
  }
  if (stringField(next, 'tabId') === undefined && windowTarget.tabId !== undefined && needsTabId) {
    next.tabId = windowTarget.tabId
  }
  if (
    stringField(next, 'targetScope') === 'session' &&
    stringField(next, 'targetSessionId') === undefined &&
    windowTarget.sessionId !== undefined
  ) {
    next.targetSessionId = windowTarget.sessionId
  }
  return next
}

function deferredDecisionIdOf(data: unknown): string | null {
  if (data === null || typeof data !== 'object') return null
  const record = data as { pending?: unknown; kind?: unknown; decisionId?: unknown }
  if (typeof record.decisionId !== 'string') return null
  if (record.pending === true || record.kind === 'confirm-paste') return record.decisionId
  return null
}

function assertTabAccess(access: TabAccess | undefined, clientId: string, tab: TabLookup): void {
  if (access === undefined) return
  const ownerClient = tab.owner === 'human' ? null : tab.owner.clientId
  const lentToCaller = tab.lend?.status === 'active' && tab.lend.clientId === clientId
  if (access === 'any-visible') {
    if (tab.owner === 'human') return
    if (ownerClient === clientId) return
    throw new GinkoError('GRANT_DENIED', '该标签属于其他客户端，不能读取', { tabId: tab.tabId })
  }
  if (access === 'owned-only') {
    if (tab.owner === 'human') {
      if (lentToCaller) {
        throw new GinkoError('GRANT_DENIED', '借出只授予页面导航与输入，标签结构需由人操作')
      }
      throw new GinkoError('NOT_LENT', '人的标签不允许客户端操作；请先 tab_requestLend 借用，或使用自有标签')
    }
    if (ownerClient !== clientId) {
      throw new GinkoError('GRANT_DENIED', '该标签属于其他客户端')
    }
    return
  }
  // owned-or-lent
  if (tab.owner === 'human') {
    if (lentToCaller) return
    throw new GinkoError('NOT_LENT', '该标签未交给当前客户端')
  }
  if (ownerClient !== clientId) {
    throw new GinkoError('GRANT_DENIED', '该标签属于其他客户端')
  }
}

/** 全进程唯一控制闸门。 */
export class ControlGate {
  private readonly registry: CapabilityRegistry
  private readonly grants: GrantService
  private readonly confirmations: ConfirmationService
  private readonly audit: AuditLog
  private readonly clock: Clock
  private readonly lookups: ControlGateLookups
  private readonly isTabLentTo?: (clientId: string, tabId: string) => boolean
  private readonly onExecuted?: ControlGateOptions['onExecuted']
  private readonly onDeferredDecision?: ControlGateOptions['onDeferredDecision']
  private readonly onConfirmationsChanged?: () => void
  private readonly onAlert?: ControlGateOptions['onAlert']
  private readonly precheckTimeoutMs: number
  private readonly store?: BrowserStore
  private readonly rateLimiter = new GrantRateLimiter()
  readonly writeLocks: EntityWriteLockRegistry
  /** I17：result 落盘失败后的 (clientId, tabId) 熔断集合，人工核对前阻断非只读重试（可选持久化到 store）。 */
  private readonly resultUnknownBlocked = new Set<string>()

  constructor(options: ControlGateOptions) {
    this.registry = options.registry
    this.grants = options.grants
    this.confirmations = options.confirmations
    this.audit = options.audit
    this.clock = options.clock
    this.lookups = options.lookups
    if (options.store !== undefined) this.store = options.store
    if (options.isTabLentTo !== undefined) this.isTabLentTo = options.isTabLentTo
    if (options.onExecuted !== undefined) this.onExecuted = options.onExecuted
    if (options.onDeferredDecision !== undefined) this.onDeferredDecision = options.onDeferredDecision
    if (options.onConfirmationsChanged !== undefined) this.onConfirmationsChanged = options.onConfirmationsChanged
    if (options.onAlert !== undefined) this.onAlert = options.onAlert
    this.precheckTimeoutMs = options.precheckTimeoutMs ?? PRECHECK_TIMEOUT_MS
    this.writeLocks = options.writeLocks ?? new EntityWriteLockRegistry()
    this.hydrateResultUnknownBlocks()
    const lookupTier = (capabilityId: string): PolicyTier | undefined =>
      this.registry?.tierOf?.(capabilityId) as PolicyTier | undefined
    this.grants?.setCapabilityTierLookup?.(lookupTier)
    this.confirmations?.setCapabilityTierLookup?.(lookupTier)
    if (this.audit !== undefined) {
      this.confirmations?.setAuditLog?.(this.audit)
    }
  }

  private hydrateResultUnknownBlocks(): void {
    const stored = this.store?.getSetting?.(RESULT_UNKNOWN_BLOCKS_SETTING_KEY)
    if (!Array.isArray(stored)) return
    for (const item of stored) {
      if (typeof item === 'string' && item.includes('::')) {
        this.resultUnknownBlocked.add(item)
      }
    }
  }

  private persistResultUnknownBlocks(): void {
    if (this.store === undefined) return
    try {
      this.store.setSetting(RESULT_UNKNOWN_BLOCKS_SETTING_KEY, [...this.resultUnknownBlocked].sort(), this.clock.now())
    } catch {
      // 落盘失败保留内存熔断态，绝不解除阻断
    }
  }

  /**
   * 显式登记 `result_unknown` 熔断（I17）：供接管/收回未决、审计链断裂、启动崩溃恢复等外部入口调用。
   * - `clientId === '*'` 熔断全部非 human 客户端；
   * - `clientId === 'human'` 仅触发告警，绝不自锁人类操作；
   * - `tabId` 省略或 `null` 表示对该 `clientId` 全标签熔断（`${clientId}::*`）。
   */
  recordResultUnknown(info: { clientId: string; tabId?: string | null; capability: string; reason: string }): void {
    const normalizedTabId = info.tabId ?? null
    if (info.clientId !== 'human') {
      const blockKey = `${info.clientId}::${normalizedTabId ?? '*'}`
      this.resultUnknownBlocked.add(blockKey)
      this.persistResultUnknownBlocks()
    }
    this.onAlert?.({
      clientId: info.clientId,
      tabId: normalizedTabId,
      capability: info.capability,
      reason: info.reason,
    })
  }

  /** 列出当前处于 result_unknown 熔断的 (clientId, tabId) 列表。 */
  listResultUnknownBlocks(): Array<{ clientId: string; tabId: string | null }> {
    const out: Array<{ clientId: string; tabId: string | null }> = []
    for (const key of this.resultUnknownBlocked) {
      const idx = key.indexOf('::')
      if (idx < 0) continue
      const clientId = key.slice(0, idx)
      const tabPart = key.slice(idx + 2)
      out.push({ clientId, tabId: tabPart === '*' ? null : tabPart })
    }
    return out
  }

  /** 人工核对后解除 (clientId, tabId) 的 result_unknown 熔断，返回清除条数。 */
  clearResultUnknownBlock(clientId: string, tabId?: string | null): number {
    let cleared = 0
    if (tabId === undefined) {
      for (const key of [...this.resultUnknownBlocked]) {
        if (key.startsWith(`${clientId}::`)) {
          this.resultUnknownBlocked.delete(key)
          cleared += 1
        }
      }
    } else {
      const exactKey = `${clientId}::${tabId ?? '*'}`
      if (this.resultUnknownBlocked.delete(exactKey)) cleared += 1
    }
    if (cleared > 0) this.persistResultUnknownBlocks()
    return cleared
  }

  private isResultUnknownBlocked(clientId: string, tabId: string | null): boolean {
    if (this.resultUnknownBlocked.has('*::*')) return true
    if (tabId !== null && this.resultUnknownBlocked.has(`*::${tabId}`)) return true
    if (this.resultUnknownBlocked.has(`${clientId}::*`)) return true
    return tabId !== null && this.resultUnknownBlocked.has(`${clientId}::${tabId}`)
  }

  execute(input: ControlGateExecuteInput): Promise<InvokeResult<unknown>> {
    try {
      const out = this.run(input)
      if (isPromiseLike<InvokeResult<unknown>>(out)) {
        return Promise.resolve(out).then(undefined, envelopeError)
      }
      return Promise.resolve(out)
    } catch (error) {
      return Promise.resolve(envelopeError(error))
    }
  }

  private run(input: ControlGateExecuteInput): InvokeResult<unknown> | Promise<InvokeResult<unknown>> {
    let definition = this.registry.get(input.capabilityId)
    if (definition === undefined) {
      const normalizedCapId = normalizeCapabilityId(input.capabilityId)
      if (normalizedCapId !== input.capabilityId) {
        definition = this.registry.get(normalizedCapId)
      }
      if (definition === undefined) {
        throw new GinkoError('NOT_FOUND', `未知能力：${input.capabilityId}`)
      }
    }

    // 1. 通道可见性
    if (input.rawInput !== undefined && !isPlainObject(input.rawInput)) {
      throw new GinkoError('INVALID_INPUT', '入参必须是非数组对象')
    }
    const rawSource: NormalizedArgs = input.rawInput !== undefined ? input.rawInput : {}

    if (input.caller.kind === 'plugin_ui') {
      const pkgId = input.caller.packageId
      if (
        !isCapabilityAllowedForPluginUi(
          pkgId,
          definition.id,
          this.registry.isDynamic(definition.id),
          rawSource,
          input.caller.windowId,
          this.lookups,
        )
      ) {
        const deniedCause = this.newCause()
        return runCapabilityFrame(deniedCause, async () => {
          const intent = await this.audit.appendIntentAsync({
            clientId: clientIdOf(input.caller),
            capability: definition.id,
            tier: definition.tier,
            sessionId: null,
            tabId: null,
            paramsRedacted: { packageId: pkgId },
            authBasis: 'plugin_ui',
            traceId: deniedCause.traceId,
            callId: deniedCause.callId,
          })
          this.audit.appendResult({
            originAuditId: intent.auditId,
            clientId: clientIdOf(input.caller),
            capability: definition.id,
            tier: definition.tier,
            resultCode: 'GRANT_DENIED',
            resultState: 'failed',
            traceId: deniedCause.traceId,
            callId: deniedCause.callId,
          })
          throw new GinkoError('GRANT_DENIED', `插件视图 ${pkgId} 不允许调用 ${definition.id}`)
        })
      }
    } else if (input.caller.kind !== 'human' && (definition.humanOnly || definition.viewAction)) {
      throw new GinkoError('GRANT_DENIED', `工具不存在或不可编程：${input.capabilityId}`)
    }
    if (
      definition.companionOnly &&
      input.caller.kind !== 'human' &&
      input.caller.kind !== 'plugin_ui' &&
      (input.caller.kind !== 'client' || input.caller.clientRole !== 'companion')
    ) {
      throw new GinkoError('GRANT_DENIED', `工具仅对插件伴生进程开放：${input.capabilityId}`)
    }
    if (input.caller.kind === 'human' && !isCapabilityAllowedForViewKind(input.caller.viewKind, definition.id)) {
      const viewKind = input.caller.viewKind
      const deniedCause = this.newCause()
      return runCapabilityFrame(deniedCause, async () => {
        const intent = await this.audit.appendIntentAsync({
          clientId: clientIdOf(input.caller),
          capability: definition.id,
          tier: definition.tier,
          sessionId: null,
          tabId: null,
          paramsRedacted: { viewKind },
          authBasis: 'view_kind',
          traceId: deniedCause.traceId,
          callId: deniedCause.callId,
        })
        this.audit.appendResult({
          originAuditId: intent.auditId,
          clientId: clientIdOf(input.caller),
          capability: definition.id,
          tier: definition.tier,
          resultCode: 'GRANT_DENIED',
          resultState: 'failed',
          traceId: deniedCause.traceId,
          callId: deniedCause.callId,
        })
        throw new GinkoError('GRANT_DENIED', `视图 ${viewKind} 不允许调用 ${definition.id}`)
      })
    }

    if (!this.registry.isBound(definition.id)) {
      throw new GinkoError('STAGE_UNAVAILABLE', `能力当前不可用：${definition.id}`)
    }

    // MCP 轮询重调令牌：只从非 read 且非业务 confirmationId 的客户端通道剥离。
    // `confirmation_status` / 人侧 `confirmation_approve/reject` 的 confirmationId 是业务入参；
    // read 档能力不接受重调令牌，传非法 confirmationId 须交由 Schema 校验拒绝。
    const confirmationIdIsBusinessArg =
      definition.id === 'confirmation_status' ||
      definition.id === 'confirmation_execute' ||
      definition.id === 'confirmation_approve' ||
      definition.id === 'confirmation_reject'
    const allowsReplayConfirmationId =
      input.caller.kind !== 'human' &&
      input.caller.kind !== 'plugin_ui' &&
      definition.tier !== 'read' &&
      !confirmationIdIsBusinessArg
    const confirmationIdFromArgs = allowsReplayConfirmationId ? stringField(rawSource, 'confirmationId') : undefined
    const confirmationId = allowsReplayConfirmationId ? (input.confirmationId ?? confirmationIdFromArgs) : undefined
    let raw: NormalizedArgs
    if (allowsReplayConfirmationId && confirmationIdFromArgs !== undefined) {
      raw = { ...rawSource }
      delete raw.confirmationId
    } else {
      raw = rawSource
    }

    const schema = schemaOf(definition)
    const windowTarget =
      input.caller.kind === 'human' ? this.lookups.resolveWindowActiveTarget(input.caller.windowId) : null

    // 2. 人侧目标补齐 + Schema 强校验（human-only / viewAction 同样强制）
    const filled =
      input.caller.kind === 'human' ? fillHumanDefaults(definition.targetKind, schema, raw, windowTarget) : raw
    if (schema === undefined) {
      throw new GinkoError('INVALID_INPUT', `缺少能力 schema：${definition.id}`)
    }
    validateAgainstJsonSchema(schema, filled)
    if (definition.id === 'grant_request') {
      this.assertGrantRequestInput(filled, input.caller)
    }

    // 3. 权威目标反查：`system` 域只读（纵深防御第一层）——写类能力不得以 `system.*` 为目标。
    //    放在反查之前，避免解析器把只读域误报成 NOT_FOUND（语义应为 read_only_domain）。
    if (
      definition.tier === 'data.write' &&
      typeof filled.entityRef === 'string' &&
      (filled.entityRef === 'system' || filled.entityRef.startsWith('system.'))
    ) {
      throw new GinkoError('INVALID_INPUT', 'system 域只读：写类能力不能以 system.* 为目标', {
        reason: 'read_only_domain',
        entityRef: filled.entityRef,
      })
    }
    const resolved = this.resolveTarget(filled, definition.targetKind)
    if (input.caller.kind === 'plugin_ui' && resolved.tab !== undefined) {
      assertTabAccess('owned-or-lent', clientIdOf(input.caller), resolved.tab)
    } else if (input.caller.kind !== 'human' && definition.tabAccess !== undefined && resolved.tab !== undefined) {
      assertTabAccess(definition.tabAccess, clientIdOf(input.caller), resolved.tab)
    }

    const clientId = clientIdOf(input.caller)

    let cachedConfirmationTarget: ConfirmationTarget | null = null
    const getConfirmationTarget = (): ConfirmationTarget => {
      if (cachedConfirmationTarget !== null) return cachedConfirmationTarget
      const sortedAdditionalSessions =
        resolved.additionalSessionIds !== undefined && resolved.additionalSessionIds.length > 0
          ? [...new Set(resolved.additionalSessionIds)].sort()
          : undefined
      cachedConfirmationTarget = {
        ...(resolved.sessionId !== undefined ? { sessionId: resolved.sessionId } : {}),
        ...(resolved.secondarySessionId !== undefined ? { secondarySessionId: resolved.secondarySessionId } : {}),
        ...(sortedAdditionalSessions !== undefined ? { additionalSessionIds: sortedAdditionalSessions } : {}),
        ...(resolved.globalTarget ? { globalTarget: true } : {}),
        ...(resolved.tabId !== undefined ? { tabId: resolved.tabId } : {}),
        ...(resolved.origin !== undefined ? { origin: resolved.origin } : {}),
        ...(resolved.entityRef !== undefined ? { entityRef: resolved.entityRef } : {}),
        // 冻结借出代次：卡批准后、消费前若发生收回 / 重新借出，target 不再匹配 → 拒绝执行。
        ...(resolved.tab?.lend?.lendGen !== undefined ? { lendGen: resolved.tab.lend.lendGen } : {}),
      }
      return cachedConfirmationTarget
    }

    const auditSessionId = resolved.sessionId ?? windowTarget?.sessionId
    const auditTabId = resolved.tabId ?? windowTarget?.tabId
    let cachedParamsRedacted: Record<string, unknown> | null = null
    const getParamsRedacted = (): Record<string, unknown> => {
      if (cachedParamsRedacted === null) {
        cachedParamsRedacted = projectAuditParams(filled, definition.auditFields)
      }
      return cachedParamsRedacted
    }

    // 4. 因果帧（确认卡 / 决定跨轮次继承根 traceId）
    const inheritedTraceId =
      confirmationId !== undefined
        ? (this.lookups.lookupConfirmationTraceId?.(confirmationId) ?? undefined)
        : this.inheritResolutionTrace(definition.id, filled)
    const cause: Cause = this.newCause(inheritedTraceId)

    this.assertEvaluateAllowed(definition.id, resolved.sessionId)

    return runCapabilityFrame(cause, (): InvokeResult<unknown> | Promise<InvokeResult<unknown>> => {
      // I17：若该客户端/标签已因审计终态失败进入 result_unknown，在任何非只读执行前
      // （含 confirmationId 消费重调）立即熔断；safeDegrade 白名单例外放行。
      if (
        input.caller.kind !== 'human' &&
        definition.tier !== 'read' &&
        this.resultUnknownBlocked.size > 0 &&
        !SAFE_DEGRADE_SET.has(definition.id) &&
        this.isResultUnknownBlocked(clientId, auditTabId ?? null)
      ) {
        throw new GinkoError(
          'STAGE_UNAVAILABLE',
          '存在未落盘的审计结果（result_unknown），已停止自动重试，请人工核对',
          {
            resultUnknown: true,
            resultUnknownBlocked: true,
            clientId,
            tabId: auditTabId ?? null,
          },
        )
      }

      // 已批准「仅这次」重调：继承 traceId，执行冻结参数
      if (confirmationId !== undefined) {
        return (async () => {
          const confirmationTarget = getConfirmationTarget()
          const existingCard = this.confirmations.get(confirmationId)
          if (
            existingCard !== null &&
            existingCard.clientId === clientId &&
            existingCard.status === 'approved_once' &&
            existingCard.expiresAt > this.clock.now() &&
            input.caller.kind !== 'human' &&
            definition.requiresWatch === true
          ) {
            this.assertWatchSatisfied(resolved)
          }
          const writeLock =
            existingCard !== null &&
            existingCard.clientId === clientId &&
            existingCard.status === 'approved_once' &&
            existingCard.expiresAt > this.clock.now() &&
            definition.tier === 'platform.write'
              ? this.acquirePlatformWriteLock(resolved, definition.id, clientId)
              : null
          try {
            const frozen = this.confirmations.beginConsume({
              confirmationId,
              clientId,
              capability: definition.id,
              args: filled,
              target: confirmationTarget,
            })
            const windowId = this.windowIdFor(input.caller, resolved)
            let result: InvokeResult<unknown>
            try {
              result = await this.invokeHandlerMaybeSync(definition.id, frozen.args, clientId, windowId, input.signal)
            } catch (error) {
              // 执行抛错也必须收口 consuming，否则该卡永久不可批准 / 拒绝（只能等重启恢复）。
              this.confirmations.finishConsume(confirmationId)
              throw error
            }
            this.confirmations.finishConsume(confirmationId)
            const deferredDecisionId = result.ok ? deferredDecisionIdOf(result.data) : null
            this.writeResult(frozen.originAuditId, result, {
              clientId,
              capability: definition.id,
              tier: definition.tier,
              sessionId: auditSessionId,
              tabId: auditTabId,
              cause,
              decisionId: deferredDecisionId,
            })
            if (deferredDecisionId !== null) {
              this.onDeferredDecision?.(deferredDecisionId, {
                intentAuditId: frozen.originAuditId,
                capability: definition.id,
                tier: definition.tier,
              })
            }
            this.emitExecuted(input.caller, definition.id, windowId)
            this.onConfirmationsChanged?.()
            return result
          } finally {
            writeLock?.release()
          }
        })()
      }

      const callerPackageId = input.caller.kind === 'plugin_ui' ? input.caller.packageId : undefined

      // 5. 策略求值（借出特例优先；`plugin_ui` 已在入口经显式窄白名单隔离，不可复用 human 身份）
      const tabId = resolved.tabId
      const lent =
        LENT_ACT_CAPABILITIES.has(definition.id) &&
        tabId !== undefined &&
        input.caller.kind !== 'human' &&
        input.caller.kind !== 'plugin_ui' &&
        (this.isTabLentTo?.(clientId, tabId) ?? false)
      const now = this.clock.now()
      let clientGrants: ReturnType<GrantService['listForClient']> | null = null
      const requiresOrigin =
        definition.id.startsWith('page_') ||
        definition.id === 'platform_signedFetch' ||
        definition.id === 'platform_downloadFile' ||
        (definition.id === 'platform_identityProbe' && resolved.tabId !== undefined)
      const decision =
        input.caller.kind === 'human'
          ? { decision: 'allow' as const, reason: 'human_client' as const, grantId: undefined as string | undefined }
          : input.caller.kind === 'plugin_ui'
            ? { decision: 'allow' as const, reason: 'human_client' as const, grantId: undefined as string | undefined }
            : lent
              ? { decision: 'allow' as const, reason: 'grant_match' as const, grantId: undefined as string | undefined }
              : evaluatePolicy(
                  {
                    clientId,
                    clientKind: clientKindOf(input.caller),
                    ...(input.caller.kind === 'client' && input.caller.clientRole !== undefined
                      ? { clientRole: input.caller.clientRole }
                      : {}),
                    capability: definition.id,
                    tier: definition.tier as PolicyTier,
                    requiresTarget: toolRequiresTarget(definition),
                    requiresOrigin,
                    isDynamicCapability: this.registry.isDynamic(definition.id),
                    // resolved 直接包含全部 PolicyTarget 所需字段，免额外对象构造
                    target: resolved,
                    now,
                  },
                  (clientGrants = this.grants.listForClient(clientId)),
                  { rateLimiter: this.rateLimiter },
                )

      if (decision.decision === 'deny') {
        if (decision.reason === 'no_target') {
          throw new GinkoError('INVALID_INPUT', '该能力必须显式传目标（sessionId / tabId / origin / entityRef）')
        }
        if (decision.reason === 'constraint_rate_limited') {
          throw new GinkoError('CAPACITY', '触发授权频率上限（rate limit），请稍后重试', {
            reason: 'constraint_rate_limited',
            ...(decision.grantId !== undefined ? { grantId: decision.grantId } : {}),
          })
        }
        if (decision.reason === 'constraint_time_window') {
          throw new GinkoError('GRANT_DENIED', '当前不在该授权允许的时间窗口内', {
            reason: 'constraint_time_window',
            ...(decision.grantId !== undefined ? { grantId: decision.grantId } : {}),
          })
        }
        throw new GinkoError('GRANT_DENIED', '授权不足，当前客户端没有覆盖该范围的有效 Grant')
      }

      const authBasis = lent
        ? 'lend'
        : decision.grantId !== undefined
          ? `grant:${decision.grantId}`
          : input.caller.kind === 'human'
            ? 'human'
            : input.caller.kind === 'plugin_ui'
              ? 'plugin_ui'
              : decision.reason === 'safe_degrade'
                ? 'safe_degrade'
                : 'policy'
      const auditTier: AuditTier = lent ? 'act.lent' : definition.tier

      // 6+7. 确认卡 / 两阶段审计
      if (decision.decision === 'confirmation') {
        return (async () => {
          const confirmationTarget = getConfirmationTarget()
          const paramsRedacted = getParamsRedacted()
          const watchRequired = input.caller.kind !== 'human' && definition.requiresWatch === true
          const watchUnsatisfied = watchRequired && !this.isTargetCurrentlyWatched(resolved)
          // 先去重：同键已有 pending 卡时直接复用，不重复写 intent（防孤儿审计行）。
          const duplicate = this.confirmations.findPendingDuplicate({
            clientId,
            capability: definition.id,
            args: filled,
            target: confirmationTarget,
            mode: 'tool_call',
          })
          if (duplicate !== null) {
            const approved = duplicate.status === 'approved_once'
            return {
              ok: false,
              error: {
                code: 'CONFIRMATION_REQUIRED',
                message: approved ? '该调用已获批准，等待以 confirmationId 消费' : '已有同键待批准确认卡，复用该卡',
                retryable: false,
                nextAction: approved
                  ? 'retry once with confirmationId and identical frozen params to consume the approved card'
                  : 'do not retry unchanged; ask the user to approve in the inbox, poll confirmation_status, then retry once with confirmationId and identical frozen params',
                details: {
                  confirmationId: duplicate.id,
                  cardStatus: duplicate.status,
                  inboxHint: 'Ginko 全局收件箱',
                  ...(watchUnsatisfied ? { reason: WATCH_REQUIRED_REASON, watchRequired: true } : {}),
                },
              },
            }
          }
          // `data.write` 出卡前只读预检（0013 §3.2）：零副作用、超时受控；摘要并入六要素
          // 「对象与范围」与 `details.precheck`。钩子失败按真实错误返回，不降级为无摘要批准。
          const precheck = await this.runPrecheck(
            definition.id,
            filled,
            clientId,
            this.windowIdFor(input.caller, resolved),
          )
          if (precheck !== null) this.assertPrecheckMatchesTarget(precheck, confirmationTarget)

          const intent = await this.audit.appendIntentAsync({
            clientId,
            capability: definition.id,
            tier: auditTier,
            sessionId: auditSessionId ?? null,
            tabId: auditTabId ?? null,
            paramsRedacted,
            authBasis,
            traceId: cause.traceId,
            callId: cause.callId,
          })
          setCauseAuditId(intent.auditId)
          const writeGateStatus =
            resolved.sessionId !== undefined ? this.lookups.lookupWriteGateStatus?.(resolved.sessionId) : undefined
          const blockLongTerm = decision.reason === 'confirm_each' || decision.reason === 'constraint_time_window'
          let created
          try {
            created = this.confirmations.create({
              clientId,
              clientDisplayName: displayNameOf(input.caller),
              capability: definition.id,
              tier: definition.tier as PolicyTier,
              description: definition.description,
              args: filled,
              redactedArgsOverride: paramsRedacted,
              target: confirmationTarget,
              originAuditId: intent.auditId,
              traceId: cause.traceId,
              ...(precheck !== null ? { precheck } : {}),
              ...(writeGateStatus !== undefined ? { writeGateStatus } : {}),
              ...(watchRequired ? { watchRequired: true } : {}),
              ...(blockLongTerm ? { blockLongTerm: true } : {}),
            })
          } catch (error) {
            // 建卡失败（CAPACITY / 限速 / SQLite 故障）必须闭合 intent，不留孤儿审计行。
            try {
              this.audit.appendResult({
                originAuditId: intent.auditId,
                clientId,
                capability: definition.id,
                tier: auditTier,
                sessionId: auditSessionId ?? null,
                tabId: auditTabId ?? null,
                resultCode: error instanceof GinkoError ? error.code : 'STAGE_UNAVAILABLE',
                resultState: 'failed',
                traceId: cause.traceId,
                callId: cause.callId,
              })
            } catch {
              // 闭合失败不掩盖原始建卡错误
            }
            throw error
          }
          if (created.record.originAuditId !== intent.auditId) {
            // 并发去重：本调用写入的新 intent 未挂到新建卡上，立即以 deduplicated 闭合（消除孤儿 intent）。
            try {
              this.audit.appendResult({
                originAuditId: intent.auditId,
                clientId,
                capability: definition.id,
                tier: auditTier,
                sessionId: auditSessionId ?? null,
                tabId: auditTabId ?? null,
                resultCode: 'CONFIRMATION_REQUIRED',
                resultState: 'deduplicated',
                traceId: cause.traceId,
                callId: cause.callId,
              })
            } catch {
              // 闭合失败不阻塞返回已有待决确认卡
            }
          }
          this.onConfirmationsChanged?.()
          return {
            ok: false,
            error: {
              code: 'CONFIRMATION_REQUIRED',
              message: watchUnsatisfied
                ? '该写操作要求人工在场观看（WATCH_REQUIRED），已在收件箱生成确认卡，请切回目标标签并批准'
                : '已在全局收件箱生成确认卡，等待用户批准',
              retryable: false,
              nextAction:
                'do not retry unchanged; ask the user to approve in the inbox, poll confirmation_status, then retry once with confirmationId and identical frozen params',
              details: {
                confirmationId: created.record.id,
                inboxHint: 'Ginko 全局收件箱',
                ...(precheck !== null ? { precheck: precheckPayload(precheck) } : {}),
                ...(watchUnsatisfied ? { reason: WATCH_REQUIRED_REASON, watchRequired: true } : {}),
              },
            },
          }
        })()
      }

      if (input.caller.kind !== 'human') {
        let watchNeeded = definition.requiresWatch === true
        if (!watchNeeded && decision.grantId !== undefined) {
          const grantsList = clientGrants ?? this.grants.listForClient(clientId)
          for (let i = 0; i < grantsList.length; i += 1) {
            const g = grantsList[i]!
            if (g.id === decision.grantId) {
              watchNeeded = g.presence === 'watch'
              break
            }
          }
        }
        if (watchNeeded) {
          this.assertWatchSatisfied(resolved)
        }
      }

      // 快速同步只读通道（auditTier === 'read' 且非 platform.write）：零中间 Promise / 微任务挂起
      if (auditTier === 'read' && definition.tier !== 'platform.write') {
        const windowId = this.windowIdFor(input.caller, resolved)
        const out = this.invokeHandlerMaybeSync(
          definition.id,
          filled,
          clientId,
          windowId,
          input.signal,
          callerPackageId,
        )
        if (isPromiseLike<InvokeResult<unknown>>(out)) {
          return Promise.resolve(out).then((result) => {
            this.emitExecuted(input.caller, definition.id, windowId)
            return result
          })
        }
        this.emitExecuted(input.caller, definition.id, windowId)
        return out
      }

      return (async () => {
        const writeLock =
          definition.tier === 'platform.write' ? this.acquirePlatformWriteLock(resolved, definition.id, clientId) : null

        try {
          let intentAuditId: string | null = null
          if (auditTier !== 'read') {
            const intent = await this.audit.appendIntentAsync({
              clientId,
              capability: definition.id,
              tier: auditTier,
              sessionId: auditSessionId ?? null,
              tabId: auditTabId ?? null,
              paramsRedacted: getParamsRedacted(),
              authBasis,
              traceId: cause.traceId,
              callId: cause.callId,
            })
            intentAuditId = intent.auditId
            setCauseAuditId(intent.auditId)
          }

          const windowId = this.windowIdFor(input.caller, resolved)
          const result = await this.invokeHandlerMaybeSync(
            definition.id,
            filled,
            clientId,
            windowId,
            input.signal,
            callerPackageId,
          )
          const deferredDecisionId = result.ok ? deferredDecisionIdOf(result.data) : null
          if (intentAuditId !== null) {
            this.writeResult(intentAuditId, result, {
              clientId,
              capability: definition.id,
              tier: auditTier,
              sessionId: auditSessionId,
              tabId: auditTabId,
              cause,
              decisionId: deferredDecisionId,
            })
            if (deferredDecisionId !== null) {
              this.onDeferredDecision?.(deferredDecisionId, {
                intentAuditId,
                capability: definition.id,
                tier: auditTier,
              })
            }
          }
          this.emitExecuted(input.caller, definition.id, windowId)
          return result
        } finally {
          writeLock?.release()
        }
      })()
    })
  }

  private inheritResolutionTrace(capabilityId: string, filled: NormalizedArgs): string | undefined {
    if (capabilityId === 'confirmation_approve' || capabilityId === 'confirmation_reject') {
      const id = stringField(filled, 'confirmationId')
      if (id === undefined) return undefined
      return this.lookups.lookupConfirmationTraceId?.(id) ?? undefined
    }
    if (capabilityId === 'ui_resolveDecision') {
      const id = stringField(filled, 'decisionId')
      if (id === undefined) return undefined
      return this.lookups.lookupDecisionTraceId?.(id) ?? undefined
    }
    return undefined
  }

  private resolveTarget(
    args: NormalizedArgs,
    targetKind?: CapabilityTargetKind,
  ): {
    sessionId?: string
    secondarySessionId?: string
    additionalSessionIds?: readonly string[]
    globalTarget?: boolean
    tabId?: string
    origin?: string
    entityRef?: string
    windowId?: string | null
    tab?: TabLookup
  } {
    const claimedSessionId = stringField(args, 'sessionId')
    const tabId = stringField(args, 'tabId')
    const bookmarkId = stringField(args, 'bookmarkId')
    const downloadId = stringField(args, 'downloadId')
    const entityRef = stringField(args, 'entityRef')

    if (tabId !== undefined) {
      const actual = this.lookups.lookupTab(tabId)
      if (actual === null) throw new GinkoError('NOT_FOUND', `标签不存在：${tabId}`)
      if (claimedSessionId !== undefined && claimedSessionId !== actual.sessionId) {
        throw new GinkoError('INVALID_INPUT', 'sessionId 与标签真实归属不一致', {
          tabId,
          claimedSessionId,
          actualSessionId: actual.sessionId,
        })
      }
      // 导航类能力（如 page_navigate）仅在 goto 动作下以目标 url 为准；
      // back/forward/reload 忽略任何诱饵 args.url，强制以标签真实当前 actual.origin 鉴权（CP-C1）。
      const navAction = stringField(args, 'action')
      const isGotoAction = navAction === undefined || navAction === 'goto'
      const targetOrigin =
        isGotoAction && typeof args.url === 'string'
          ? (originOf(args.url) ?? (args.url.trim() !== '' ? args.url.trim() : 'invalid:'))
          : actual.origin
      return {
        sessionId: actual.sessionId,
        tabId,
        ...(targetOrigin !== undefined ? { origin: targetOrigin } : {}),
        windowId: actual.windowId ?? this.lookups.windowIdForSession?.(actual.sessionId) ?? null,
        tab: actual.tabId === tabId ? actual : { ...actual, tabId },
      }
    }
    if (bookmarkId !== undefined) {
      const actual = this.lookups.lookupBookmark(bookmarkId)
      if (actual === null) throw new GinkoError('NOT_FOUND', `书签不存在：${bookmarkId}`)
      const targetScope = stringField(args, 'targetScope')
      const targetSessionId = stringField(args, 'targetSessionId')
      if (targetScope === undefined && targetSessionId !== undefined) {
        throw new GinkoError('INVALID_INPUT', '指定 targetSessionId 时必须同时指定 targetScope 为 session', {
          bookmarkId,
          targetSessionId,
        })
      }
      if (targetScope === 'global' && targetSessionId !== undefined) {
        throw new GinkoError('INVALID_INPUT', '目标为全局书签时不能指定 targetSessionId', {
          bookmarkId,
          targetSessionId,
        })
      }
      if (targetScope === 'session') {
        if (targetSessionId === undefined) {
          throw new GinkoError('INVALID_INPUT', '目标为身份书签时必须指定 targetSessionId', { bookmarkId })
        }
        if (!this.lookups.lookupSession(targetSessionId)) {
          throw new GinkoError('NOT_FOUND', `目标身份不存在：${targetSessionId}`)
        }
      }
      if (actual.sessionId === null) {
        if (claimedSessionId !== undefined) {
          throw new GinkoError('INVALID_INPUT', '全局书签不能指定 sessionId', {
            bookmarkId,
            claimedSessionId,
          })
        }
        return {
          globalTarget: true,
          ...(targetScope === 'session' && targetSessionId !== undefined ? { sessionId: targetSessionId } : {}),
          windowId:
            targetScope === 'session' && targetSessionId !== undefined
              ? (this.lookups.windowIdForSession?.(targetSessionId) ?? null)
              : null,
        }
      }
      if (claimedSessionId !== undefined && claimedSessionId !== actual.sessionId) {
        throw new GinkoError('INVALID_INPUT', 'sessionId 与书签真实归属不一致', {
          bookmarkId,
          claimedSessionId,
          actualSessionId: actual.sessionId,
        })
      }
      const crossSessionTarget =
        targetScope === 'session' && targetSessionId !== undefined && targetSessionId !== actual.sessionId
          ? targetSessionId
          : undefined
      return {
        sessionId: actual.sessionId,
        ...(crossSessionTarget !== undefined ? { secondarySessionId: crossSessionTarget } : {}),
        ...(targetScope === 'global' ? { globalTarget: true } : {}),
        windowId: this.lookups.windowIdForSession?.(actual.sessionId) ?? null,
      }
    }
    if (targetKind === 'bookmark_scope') {
      const scope = stringField(args, 'scope') ?? 'session'
      if (scope === 'global') {
        if (claimedSessionId !== undefined) {
          throw new GinkoError('INVALID_INPUT', '全局书签不能指定 sessionId', { claimedSessionId })
        }
        return { globalTarget: true, windowId: null }
      }
      if (claimedSessionId === undefined) {
        throw new GinkoError('INVALID_INPUT', '身份书签必须显式指定 sessionId')
      }
      if (!this.lookups.lookupSession(claimedSessionId)) {
        throw new GinkoError('NOT_FOUND', `身份不存在：${claimedSessionId}`)
      }
      return {
        sessionId: claimedSessionId,
        windowId: this.lookups.windowIdForSession?.(claimedSessionId) ?? null,
      }
    }
    if (downloadId !== undefined) {
      const actual = this.lookups.lookupDownload(downloadId)
      if (actual === null) throw new GinkoError('NOT_FOUND', `下载记录不存在：${downloadId}`)
      if (claimedSessionId !== undefined && claimedSessionId !== actual.sessionId) {
        throw new GinkoError('INVALID_INPUT', 'sessionId 与下载记录真实归属不一致', {
          downloadId,
          claimedSessionId,
          actualSessionId: actual.sessionId,
        })
      }
      return {
        sessionId: actual.sessionId,
        windowId: this.lookups.windowIdForSession?.(actual.sessionId) ?? null,
      }
    }
    if (entityRef !== undefined) {
      const actual = this.lookups.lookupEntity?.(entityRef) ?? null
      if (actual === null) {
        // 未挂载解析器与实体不存在同样收口 `NOT_FOUND`（I2：绝不回退猜测实体）。
        throw new GinkoError('NOT_FOUND', `业务实体不存在或实体反查未挂载：${entityRef}`, { entityRef })
      }
      if (claimedSessionId !== undefined && claimedSessionId !== actual.sessionId) {
        throw new GinkoError('INVALID_INPUT', 'sessionId 与实体绑定会话不一致', {
          entityRef,
          claimedSessionId,
          actualSessionId: actual.sessionId,
        })
      }
      const extraSessionIds: string[] = []
      const pushExtraSession = (sid: string): void => {
        if (sid !== '' && sid !== actual.sessionId && !extraSessionIds.includes(sid)) {
          extraSessionIds.push(sid)
        }
      }
      if (actual.sessionIds !== undefined) {
        for (const sid of actual.sessionIds) {
          if (typeof sid === 'string') pushExtraSession(sid.trim())
        }
      }
      const targetSessionId = stringField(args, 'targetSessionId')
      if (targetSessionId !== undefined) {
        const trimmedTarget = targetSessionId.trim()
        if (!this.lookups.lookupSession(trimmedTarget)) {
          throw new GinkoError('NOT_FOUND', `关联的浏览器身份不存在：${trimmedTarget}`, {
            entityRef,
            targetSessionId: trimmedTarget,
          })
        }
        pushExtraSession(trimmedTarget)
      }
      if (Array.isArray(args.sessionIds)) {
        for (const rawSid of args.sessionIds) {
          if (typeof rawSid !== 'string' || rawSid.trim() === '') {
            throw new GinkoError('INVALID_INPUT', 'sessionIds[] 必须是非空字符串', { entityRef })
          }
          const trimmed = rawSid.trim()
          if (!this.lookups.lookupSession(trimmed)) {
            throw new GinkoError('NOT_FOUND', `关联的浏览器身份不存在：${trimmed}`, {
              entityRef,
              sessionId: trimmed,
            })
          }
          pushExtraSession(trimmed)
        }
      }
      const secondarySessionId =
        targetSessionId !== undefined && targetSessionId.trim() !== actual.sessionId
          ? targetSessionId.trim()
          : extraSessionIds[0]
      return {
        sessionId: actual.sessionId,
        ...(secondarySessionId !== undefined ? { secondarySessionId } : {}),
        ...(extraSessionIds.length > 0 ? { additionalSessionIds: extraSessionIds } : {}),
        entityRef,
        windowId: this.lookups.windowIdForSession?.(actual.sessionId) ?? null,
      }
    }
    if (claimedSessionId !== undefined) {
      if (!this.lookups.lookupSession(claimedSessionId)) {
        throw new GinkoError('NOT_FOUND', `身份不存在：${claimedSessionId}`)
      }
      const extraSessionIds: string[] = []
      if (Array.isArray(args.sessionIds)) {
        for (const rawSid of args.sessionIds) {
          if (typeof rawSid !== 'string' || rawSid.trim() === '') {
            throw new GinkoError('INVALID_INPUT', 'sessionIds[] 必须是非空字符串')
          }
          const trimmed = rawSid.trim()
          if (!this.lookups.lookupSession(trimmed)) {
            throw new GinkoError('NOT_FOUND', `关联的浏览器身份不存在：${trimmed}`, {
              sessionId: trimmed,
            })
          }
          if (trimmed !== claimedSessionId && !extraSessionIds.includes(trimmed)) {
            extraSessionIds.push(trimmed)
          }
        }
      }
      const urlArg = typeof args.url === 'string' ? args.url.trim() : undefined
      const origin =
        urlArg !== undefined && urlArg !== ''
          ? (originOf(urlArg) ?? urlArg)
          : typeof args.origin === 'string'
            ? args.origin
            : undefined
      return {
        sessionId: claimedSessionId,
        ...(extraSessionIds[0] !== undefined ? { secondarySessionId: extraSessionIds[0] } : {}),
        ...(extraSessionIds.length > 0 ? { additionalSessionIds: extraSessionIds } : {}),
        windowId: this.lookups.windowIdForSession?.(claimedSessionId) ?? null,
        ...(origin !== undefined && origin !== '' ? { origin } : {}),
      }
    }
    return {}
  }

  private assertGrantRequestInput(args: NormalizedArgs, caller: ControlCaller): void {
    const capabilities = args.capabilities
    if (!Array.isArray(capabilities) || capabilities.length === 0) {
      throw new GinkoError('INVALID_INPUT', 'capabilities 不能为空')
    }
    const isCompanionCaller = caller.kind === 'client' && caller.clientRole === 'companion'
    const requestable = new Set<string>(
      this.registry
        .list()
        .filter(
          (capability) =>
            !capability.humanOnly &&
            !capability.viewAction &&
            (!capability.companionOnly || isCompanionCaller) &&
            !isWriteTierCapability(capability.id, () => capability.tier as PolicyTier),
        )
        .map((capability) => capability.id),
    )
    for (const capabilityId of capabilities) {
      if (typeof capabilityId !== 'string' || capabilityId === '' || !requestable.has(capabilityId)) {
        throw new GinkoError('INVALID_INPUT', `不可申请的能力：${String(capabilityId)}`)
      }
    }
    const scope = args.scope
    if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) {
      throw new GinkoError('INVALID_INPUT', 'scope 必须是对象')
    }
    if ('allSessions' in scope || 'excludeSessions' in scope || 'allSessionEntities' in scope) {
      throw new GinkoError('INVALID_INPUT', 'grant_request 禁止申请 allSessions / excludeSessions / allSessionEntities')
    }
    const globalScope = (scope as { global?: unknown }).global
    if (globalScope !== undefined && typeof globalScope !== 'boolean') {
      throw new GinkoError('INVALID_INPUT', 'scope.global 必须是布尔值')
    }
    const sessions = (scope as { sessions?: unknown }).sessions
    if (!Array.isArray(sessions) || (sessions.length === 0 && globalScope !== true)) {
      throw new GinkoError('INVALID_INPUT', 'scope.sessions 不能为空')
    }
    for (const sessionId of sessions) {
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new GinkoError('INVALID_INPUT', 'scope.sessions 含非法 sessionId')
      }
      if (sessionId.trim() === '*') {
        throw new GinkoError('INVALID_INPUT', 'scope.sessions 禁止通配符')
      }
      if (!this.lookups.lookupSession(sessionId)) {
        throw new GinkoError('INVALID_INPUT', `身份不存在：${sessionId}`)
      }
    }
    const origins = (scope as { origins?: unknown }).origins
    if (origins !== undefined) {
      if (!Array.isArray(origins)) {
        throw new GinkoError('INVALID_INPUT', 'scope.origins 必须是数组，且不得为 all')
      }
      for (const pattern of origins) {
        if (typeof pattern !== 'string' || pattern === 'all') {
          throw new GinkoError('INVALID_INPUT', 'scope.origins 含非法项或 all')
        }
        assertAllowedGrantOriginPattern(pattern)
      }
    }
    // 实体目标（`targetKind: 'entity'` 的 `data.*`）：申请时必须逐个真实存在，人批准后落
    // `scope.entities`（`control-plane.md` §3.1 / §5.1）。绝不回退猜测实体（I2）。
    const entities = (scope as { entities?: unknown }).entities
    if (entities === undefined) return
    if (!Array.isArray(entities)) {
      throw new GinkoError('INVALID_INPUT', 'scope.entities 必须是数组')
    }
    for (const entityRef of entities) {
      if (typeof entityRef !== 'string' || entityRef === '') {
        throw new GinkoError('INVALID_INPUT', 'scope.entities 含非法 entityRef')
      }
      if ((this.lookups.lookupEntity?.(entityRef) ?? null) === null) {
        throw new GinkoError('NOT_FOUND', `业务实体不存在或实体反查未挂载：${entityRef}`, { entityRef })
      }
    }
  }

  /**
   * `data.write` 出卡前只读预检：仅当能力挂了钩子且档位为 `data.write` 时执行。
   * `null` = 未挂载；抛错按真实错误返回；超时以 `STAGE_UNAVAILABLE` 收口。
   */
  private async runPrecheck(
    capabilityId: string,
    args: NormalizedArgs,
    clientId: string,
    windowId: string,
  ): Promise<PrecheckResult | null> {
    const precheck: CapabilityPrecheck | undefined = this.registry.precheckOf(capabilityId)
    if (precheck === undefined) return null
    const definition = this.registry.get(capabilityId)
    if (definition === undefined || definition.tier !== 'data.write') return null
    let timer: ReturnType<typeof setTimeout> | undefined
    // 超时不只是「抛错走人」：必须 abort 钩子，读流 / 子进程预检才会真的停下（H2）。
    const controller = new AbortController()
    const timeout = new Promise<never>((_resolve, reject) => {
      const timeoutMs = this.precheckTimeoutMs
      timer = setTimeout(() => {
        controller.abort()
        reject(
          new GinkoError('STAGE_UNAVAILABLE', `能力预检超时（${capabilityId}，>${timeoutMs}ms）`, {
            reason: 'precheck_timeout',
            capability: capabilityId,
          }),
        )
      }, timeoutMs)
      timer.unref?.()
    })
    try {
      const result = await Promise.race([
        Promise.resolve(precheck(args, { clientId, windowId, signal: controller.signal })),
        timeout,
      ])
      if (result === null) {
        throw new GinkoError('STAGE_UNAVAILABLE', `能力预检未返回摘要：${capabilityId}`, {
          reason: 'precheck_missing',
          capability: capabilityId,
        })
      }
      return result
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /** 预检摘要若声明了 `entityRef`，必须与实际冻结目标一致（防止「批准 A 写成 B」）。 */
  private assertPrecheckMatchesTarget(precheck: PrecheckResult, target: ConfirmationTarget): void {
    const precheckEntity = precheck.details?.['entityRef']
    if (typeof precheckEntity === 'string' && target.entityRef !== undefined && precheckEntity !== target.entityRef) {
      throw new GinkoError('INVALID_INPUT', '预检对象与实际目标实体不一致', {
        reason: 'precheck_target_mismatch',
        entityRef: target.entityRef,
      })
    }
  }

  private assertEvaluateAllowed(capabilityId: string, sessionId: string | undefined): void {
    if (capabilityId !== 'page_evaluate') return
    if (sessionId === undefined || this.lookups.isPageEvaluateAllowed?.(sessionId) !== true) {
      throw new GinkoError(
        'GRANT_DENIED',
        'page_evaluate 默认关闭：仅无业务实体绑定的 generic 会话经人显式开启后可用',
        { sessionId: sessionId ?? null },
      )
    }
  }

  private isTargetCurrentlyWatched(resolved: { sessionId?: string; tabId?: string; entityRef?: string }): boolean {
    if (this.lookups.isTargetWatched === undefined) return false
    return this.lookups.isTargetWatched({
      ...(resolved.sessionId !== undefined ? { sessionId: resolved.sessionId } : {}),
      ...(resolved.tabId !== undefined ? { tabId: resolved.tabId } : {}),
      ...(resolved.entityRef !== undefined ? { entityRef: resolved.entityRef } : {}),
    })
  }

  private assertWatchSatisfied(resolved: { sessionId?: string; tabId?: string; entityRef?: string }): void {
    assertWriteWatchSatisfied(this.isTargetCurrentlyWatched(resolved), {
      ...(resolved.sessionId !== undefined ? { sessionId: resolved.sessionId } : {}),
      ...(resolved.tabId !== undefined ? { tabId: resolved.tabId } : {}),
      ...(resolved.entityRef !== undefined ? { entityRef: resolved.entityRef } : {}),
    })
  }

  private acquirePlatformWriteLock(
    resolved: {
      sessionId?: string
      additionalSessionIds?: readonly string[]
      entityRef?: string
    },
    capabilityId: string,
    holderId: string,
  ): EntityWriteLockHandle {
    const extraEntityRefs: string[] = []
    if (resolved.sessionId !== undefined && this.lookups.lookupBoundEntitiesForSession !== undefined) {
      for (const ref of this.lookups.lookupBoundEntitiesForSession(resolved.sessionId)) {
        extraEntityRefs.push(ref)
      }
    }
    for (const sid of resolved.additionalSessionIds ?? []) {
      if (this.lookups.lookupBoundEntitiesForSession !== undefined) {
        for (const ref of this.lookups.lookupBoundEntitiesForSession(sid)) {
          extraEntityRefs.push(ref)
        }
      }
    }
    return this.writeLocks.acquireOrThrow(
      {
        ...(resolved.entityRef !== undefined ? { entityRef: resolved.entityRef } : {}),
        ...(extraEntityRefs.length > 0 ? { extraEntityRefs } : {}),
        ...(resolved.sessionId !== undefined ? { sessionId: resolved.sessionId } : {}),
        ...(resolved.additionalSessionIds !== undefined ? { additionalSessionIds: resolved.additionalSessionIds } : {}),
      },
      { capability: capabilityId, holderId, now: this.clock.now() },
    )
  }

  private windowIdFor(caller: ControlCaller, resolved: { windowId?: string | null }): string {
    if (caller.kind === 'human' || caller.kind === 'plugin_ui') return caller.windowId
    return resolved.windowId ?? ''
  }

  private invokeHandlerMaybeSync(
    capabilityId: string,
    args: NormalizedArgs,
    clientId: string,
    windowId: string,
    signal?: AbortSignal,
    callerPackageId?: string,
  ): InvokeResult<unknown> | Promise<InvokeResult<unknown>> {
    return this.registry.invokeMaybeSync(capabilityId, args, {
      clientId,
      windowId,
      ...(signal === undefined ? {} : { signal }),
      ...(callerPackageId === undefined ? {} : { callerPackageId }),
    })
  }

  private newCause(inheritedTraceId?: string): Cause {
    const callId = newCallId(this.clock.now())
    return { traceId: inheritedTraceId ?? callId, callId }
  }

  private writeResult(
    originAuditId: string,
    result: InvokeResult<unknown>,
    ctx: {
      clientId: string
      capability: string
      tier: AuditTier
      sessionId?: string
      tabId?: string
      cause: Cause
      decisionId?: string | null
    },
  ): void {
    try {
      this.audit.appendResult({
        originAuditId,
        clientId: ctx.clientId,
        capability: ctx.capability,
        tier: ctx.tier,
        sessionId: ctx.sessionId ?? null,
        tabId: ctx.tabId ?? null,
        resultCode: result.ok ? 'OK' : result.error.code,
        resultState: result.ok
          ? ctx.decisionId !== undefined && ctx.decisionId !== null
            ? 'deferred'
            : 'succeeded'
          : 'failed',
        traceId: ctx.cause.traceId,
        callId: ctx.cause.callId,
        ...(ctx.decisionId !== undefined && ctx.decisionId !== null
          ? { decisionId: ctx.decisionId, extra: { pending: true, decisionId: ctx.decisionId } }
          : {}),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        this.audit.markResultUnknown(originAuditId, message)
      } catch {
        // 审计仍不可写：保留原始失败，下面统一 fail-closed。
      }
      this.recordResultUnknown({
        clientId: ctx.clientId,
        tabId: ctx.tabId ?? null,
        capability: ctx.capability,
        reason: message,
      })
      // I17：result 落盘失败即结果未知——客户端必须收到 STAGE_UNAVAILABLE，禁止按成功返回。
      throw new GinkoError('STAGE_UNAVAILABLE', `审计结果落盘失败，动作结果未知：${message}`, {
        resultUnknown: true,
        capability: ctx.capability,
      })
    }
  }

  private emitExecuted(caller: ControlCaller, capabilityId: string, windowId: string): void {
    this.onExecuted?.({ caller, capabilityId, windowId: windowId === '' ? null : windowId })
  }
}

/** 预检结果 → 错误 `details.precheck`（只含摘要与结构化明细，不含敏感明文）。 */
function precheckPayload(precheck: PrecheckResult): Record<string, unknown> {
  return {
    summary: precheck.summary,
    ...(precheck.details !== undefined ? { details: precheck.details } : {}),
  }
}

function originOf(url: string): string | undefined {
  return tryNormalizeOrigin(url) ?? undefined
}
