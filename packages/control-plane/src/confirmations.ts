/**
 * 确认卡服务：机械六要素、冻结参数、单一执行者与渐进授权落地。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §5（六要素 / 单一执行者 / 四个按钮）、
 * §3.1（confirmations 表）、`docs/decisions/0028`（M1 只开放「仅这次」给写类）。
 *
 * 安全纪律：
 * - 卡片展示与落库只用**脱敏参数**（`[REDACTED]`），完整明文只存在于 main 内存的待决上下文；
 * - 一次批准只能 CAS 消费一次；`consumed` 后无论执行成功失败都不再重开；
 * - main 重启后所有 pending / approved_once 卡置 `expired`（`expireStale` 启动调用）。
 */
import {
  GATE_SUSPEND_TIMEOUT_MS,
  GinkoError,
  GRANT_TEMPLATE_TTL_DAYS,
  newId,
  CONFIRMATION_CREATE_RATE_PER_CLIENT,
  CONFIRMATION_CREATE_RATE_WINDOW_MS,
  CONFIRMATION_TTL_MS,
  MAX_PENDING_CONFIRMATIONS_PER_CLIENT,
} from '@ginko/browser-core'

import type { BrowserStore, Clock, ConfirmationRecord, ConfirmationStatus } from '@ginko/browser-core'
import type { Cause, ConfirmationSixElements, ConfirmationSummary } from '@ginko/desktop-contracts'
import { endOfLocalDay, type GrantService } from './grants'
import { isWriteTierCapability, type GrantConstraints, type PolicyTier } from './policy'
import { ApprovalEngine } from './approval-engine'
import { canonicalJson, type AuditLog, type AuditTier } from './audit-log'
import { REDACTED_AUDIT_FIELDS, isRedactedAuditField, projectAuditParams } from './audit-fields'
import { getCurrentCause, newRootCause } from './cause'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export type ConfirmationTarget = {
  sessionId?: string | null
  secondarySessionId?: string | null
  /** 多会话联合操作涉及的全部附加身份（规范化排序冻结，防止批准后变更第 3+ 会话绕过校验）。 */
  additionalSessionIds?: readonly string[]
  globalTarget?: boolean
  tabId?: string | null
  origin?: string | null
  entityRef?: string | null
  /** 生卡时的借出代次：收回 / 重新借出后卡自动失效（superseded 之外的第二道保险）。 */
  lendGen?: number | null
}

export type FrozenCall = {
  confirmationId: string
  clientId: string
  capability: string
  tier: PolicyTier
  description: string
  /** 冻结的实际参数（仅 main 内存持有；落库只存脱敏/H MAC 形态）。 */
  args: Record<string, unknown>
  target: ConfirmationTarget
  paramsHash: string
  originAuditId: string
  /** 生卡时的根因果 ID；「仅这次」重调继承，不落 SQLite DDL。 */
  traceId?: string
  /** 生卡时的写端点闸门保护态（0063；结构化透出到 ConfirmationSummary，不落 SQLite DDL）。 */
  writeGateStatus?: WriteGateDisclosure
  /** S12：该确认卡对应的动作在消费执行时是否要求人工在场观看（WATCH_REQUIRED）。 */
  watchRequired?: boolean
  /** 若该卡由 GrantConstraints（confirmEach / constraint_time_window）触发，禁止经卡片批准「今日/永久」绕过约束。 */
  blockLongTerm?: boolean
}

/**
 * 卡片长期授权只接受可精确表示的站点 origin：https，或 http://localhost（与
 * `normalizeOriginPattern` 同口径）。返回 `null` 表示「该 origin 无法落成站点 Grant」。
 */
function explicitGrantOriginOf(origin: string | null | undefined): string | null {
  if (typeof origin !== 'string' || origin === '') return null
  try {
    const parsed = new URL(origin)
    if (parsed.protocol === 'https:') return parsed.origin
    if (parsed.protocol === 'http:' && parsed.hostname === 'localhost') return parsed.origin
  } catch {
    return null
  }
  return null
}

export type WriteGateDisclosure = 'active' | 'entity_bound_no_endpoints' | 'unprotected'

export type CreateConfirmationInput = {
  clientId: string
  clientDisplayName: string
  capability: string
  tier: PolicyTier
  description: string
  args: Record<string, unknown>
  target: ConfirmationTarget
  originAuditId: string
  /** 生卡时的根因果 ID（内存冻结上下文保存，供重调继承）。 */
  traceId?: string
  /** 客户端附带的不可信理由（放末栏并加不可信视觉框）。 */
  reason?: string
  /** 卡类型：工具调用 / 写端点闸门（`gate_request`）。 */
  mode?: 'tool_call' | 'gate_request'
  /** 闸门卡附加信息（精确 requestId 与请求指纹）。 */
  gate?: { requestId: string; method: string; origin: string; path: string; bodyHash: string }
  /** 覆盖六要素展示 / 落库用的参数（必须已是白名单投影；冻结执行仍用 args）。 */
  redactedArgsOverride?: Record<string, unknown>
  /** `data.write` 生卡前只读预检（0013 §3.2）：摘要并入六要素「对象与范围」。 */
  precheck?: { summary: string; details?: Record<string, unknown> }
  /** 目标会话当前写端点闸门保护态（0063）：在六要素「档位与副作用」栏诚实披露。 */
  writeGateStatus?: WriteGateDisclosure
  /** S12：该写动作是否要求人工在场观看（WATCH_REQUIRED）。 */
  watchRequired?: boolean
  /** 由 GrantConstraints（confirmEach / constraint_time_window）触发的确认卡只允许「仅这次」。 */
  blockLongTerm?: boolean
}

export type ApproveMode = 'once' | 'day' | 'forever'

export type ConfirmationServiceOptions = {
  store: BrowserStore
  clock: Clock
  grants: GrantService
  idGenerator?: (now: number) => string
  /**
   * 每安装随机 HMAC 密钥（32 字节高熵）。缺省生成随机密钥（单测可用）；
   * 生产由 main 从 `safeStorage` / `app_settings` 注入，保证同安装跨进程稳定。
   */
  hmacKey?: Buffer | string
  /** 可选能力档位反查（拦截动态写类能力经 grant_request 生成长期授权）。 */
  lookupCapabilityTier?: (capabilityId: string) => PolicyTier | undefined
  /** 可选审计日志引用：用于确认卡过期 / 作废时闭合 `originAuditId`（消除孤儿 intent）。 */
  audit?: AuditLog
  /** 启动恢复发现 `consuming` 崩溃残留卡时触发的 result_unknown 熔断回调。 */
  onResultUnknown?: (info: { clientId: string; tabId?: string | null; capability: string; reason: string }) => void
}

const WRITE_TIERS: ReadonlySet<PolicyTier> = new Set(['platform.write', 'data.write'])
const SENSITIVE_PARAM_DOMAIN = 'ginko:sensitive-param:v1\0'
const PARAMS_HASH_DOMAIN = 'ginko:params-hash:v1\0'

export function sha256HexOf(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function domainHmacSha256Hex(hmacKey: Buffer | string, domain: string, value: string): string {
  return createHmac('sha256', hmacKey).update(domain, 'utf8').update(value, 'utf8').digest('hex')
}

function timingSafeHexEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

/** 敏感字段不可逆摘要：域分隔 HMAC-SHA256，输出 64 位 hex。 */
export function hmacSensitiveParam(hmacKey: Buffer | string, value: unknown): string {
  return domainHmacSha256Hex(hmacKey, SENSITIVE_PARAM_DOMAIN, typeof value === 'string' ? value : String(value))
}

function stripConfirmationIdField(args: Record<string, unknown>): Record<string, unknown> {
  const rest: Record<string, unknown> = {}
  for (const key in args) {
    if (key === 'confirmationId' || !Object.hasOwn(args, key)) continue
    rest[key] = args[key]
  }
  return rest
}

/** 确认卡 `params_hash`：每安装 HMAC，消除无盐 SHA-256 离线字典攻击面。 */
export function paramsHashOf(
  capability: string,
  args: Record<string, unknown>,
  target: ConfirmationTarget,
  hmacKey: Buffer | string,
): string {
  const cleanArgs =
    args.confirmationId !== undefined || Object.hasOwn(args, 'confirmationId') ? stripConfirmationIdField(args) : args
  const payload = `{"args":${canonicalJson(cleanArgs)},"capability":${JSON.stringify(capability)},"target":${canonicalJson(target)}}`
  return domainHmacSha256Hex(hmacKey, PARAMS_HASH_DOMAIN, payload)
}

function resolveHmacKey(key: Buffer | string | undefined): Buffer {
  if (key === undefined) return randomBytes(32)
  return typeof key === 'string' ? Buffer.from(key, 'utf8') : key
}

/** 落库冻结参数：白名单脱敏投影 + 敏感字段 `{ redacted, hmac }`（§8.2）。 */
export function projectFrozenParams(
  rawArgs: Record<string, unknown>,
  redacted: Record<string, unknown>,
  hmacKey: Buffer | string,
): Record<string, unknown> {
  void isRedactedAuditField
  const frozen: Record<string, unknown> = { ...redacted }
  for (let i = 0; i < REDACTED_AUDIT_FIELDS.length; i += 1) {
    const field = REDACTED_AUDIT_FIELDS[i]!
    const rawValue = rawArgs[field]
    if (rawValue === undefined || !Object.hasOwn(rawArgs, field)) continue
    frozen[field] = {
      redacted: '[REDACTED]',
      hmac: hmacSensitiveParam(hmacKey, rawValue),
    }
  }
  return frozen
}

function targetLabel(target: ConfirmationTarget): string {
  const parts: string[] = []
  if (target.globalTarget) parts.push('全局书签（所有身份共享）')
  if (target.sessionId !== undefined && target.sessionId !== null) parts.push(`身份 ${target.sessionId}`)
  if (target.secondarySessionId !== undefined && target.secondarySessionId !== null) {
    parts.push(`目标身份 ${target.secondarySessionId}`)
  }
  if (target.additionalSessionIds !== undefined && target.additionalSessionIds.length > 0) {
    const extra = target.additionalSessionIds.filter(
      (sid) => sid !== target.sessionId && sid !== target.secondarySessionId,
    )
    if (extra.length > 0) parts.push(`附加身份 ${extra.join(', ')}`)
  }
  if (target.tabId !== undefined && target.tabId !== null) parts.push(`标签 ${target.tabId}`)
  if (target.origin !== undefined && target.origin !== null && target.origin !== '') {
    parts.push(`站点 ${target.origin}`)
  }
  if (target.entityRef !== undefined && target.entityRef !== null) parts.push(`实体 ${target.entityRef}`)
  return parts.length === 0 ? '不限定目标（自描述 / 管理能力）' : parts.join(' · ')
}

function tierSideEffect(tier: PolicyTier): string {
  switch (tier) {
    case 'platform.write':
      return '直接修改外部平台真实状态，不可物理撤销，仅支持反向补偿'
    case 'data.write':
      return '写入本机数据内核，支持按批次 / 归因撤销'
    case 'system':
      return '修改本机浏览器配置 / 书签 / 历史 / 计划等本机状态'
    case 'act':
    case 'act.lent':
      return '在浏览器标签内导航 / 点击 / 输入'
    case 'read':
      return '只读'
    default:
      return '授予权限或交出控制权（human-only，不出现在本通道）'
  }
}

/** 六要素「对象与范围」里的预检摘要上限（防超长文本撑爆卡片）。 */
const PRECHECK_SUMMARY_MAX_CHARS = 400

function shouldDiscloseWriteGate(
  capability: string,
  tier: PolicyTier,
  writeGateStatus: WriteGateDisclosure | undefined,
): writeGateStatus is WriteGateDisclosure {
  if (writeGateStatus === undefined) return false
  return tier === 'act' || tier === 'act.lent' || tier === 'platform.write' || capability === 'grant_request'
}

export function buildSixElements(input: {
  capabilityDescription: string
  capability: string
  tier: PolicyTier
  target: ConfirmationTarget
  args: Record<string, unknown>
  clientDisplayName: string
  reason?: string
  /** `data.write` 生卡前只读预检摘要（0013 §3.2）；并入「对象与范围」。 */
  precheck?: { summary: string }
  /** 目标会话当前写端点闸门保护态（0063）。 */
  writeGateStatus?: WriteGateDisclosure
  /** S12：执行前是否要求人工在场观看目标会话/标签（WATCH_REQUIRED）。 */
  watchRequired?: boolean
}): ConfirmationSixElements {
  const scopeLabel = targetLabel(input.target)
  const precheckSummary = input.precheck?.summary.trim() ?? ''
  const disclosedWriteGate = shouldDiscloseWriteGate(input.capability, input.tier, input.writeGateStatus)
    ? input.writeGateStatus
    : undefined
  const writeGateNote =
    disclosedWriteGate === 'entity_bound_no_endpoints'
      ? '｜写保护提示：该身份已绑定业务实体，但当前未挂载平台写端点闸门规则，未声明写请求不会在网络层自动拦截'
      : disclosedWriteGate === 'unprotected'
        ? '｜此站点无写端点闸门保护'
        : ''
  const watchNote =
    input.watchRequired === true
      ? '｜在场要求（S12）：执行前需人工在场观看目标会话/标签或开启镜像（WATCH_REQUIRED）'
      : ''
  return {
    whatToDo: input.capabilityDescription,
    targetScope:
      precheckSummary === ''
        ? scopeLabel
        : `${scopeLabel}｜预检：${precheckSummary.slice(0, PRECHECK_SUMMARY_MAX_CHARS)}`,
    tierAndSideEffect: `档位 ${input.tier}：${tierSideEffect(input.tier)}${writeGateNote}${watchNote}`,
    undoOrCompensate:
      input.tier === 'platform.write'
        ? '不可物理撤销；审批通过后记录补偿动作（M2 起提供一键补偿）'
        : input.tier === 'data.write'
          ? '支持按批次 / 归因撤销'
          : '无自动撤销（本机状态变更，可在对应界面手动恢复）',
    paramsRedacted: JSON.stringify(input.args),
    triggeredBy:
      input.reason !== undefined && input.reason.trim() !== ''
        ? `${input.clientDisplayName}（附带理由：${input.reason.trim().slice(0, 200)}）`
        : input.clientDisplayName,
  }
}

/** 确认卡服务。所有状态迁移经唯一 SQLite 审批引擎 `ApprovalEngine` 严格 CAS 执行。 */
export class ConfirmationService {
  private readonly store: BrowserStore
  private readonly approvalEngine: ApprovalEngine
  private readonly clock: Clock
  private readonly grants: GrantService
  private readonly idGenerator: (now: number) => string
  private readonly hmacKey: Buffer
  private lookupCapabilityTier?: (capabilityId: string) => PolicyTier | undefined
  private audit?: AuditLog
  private onResultUnknown?: ConfirmationServiceOptions['onResultUnknown']
  /** 完整冻结参数只存在 main 内存（落库只有脱敏 + 哈希）。 */
  private readonly frozen = new Map<string, FrozenCall>()
  /** 每客户端建卡速率窗口。 */
  private readonly rateWindows = new Map<string, number[]>()

  constructor(options: ConfirmationServiceOptions) {
    this.store = options.store
    this.clock = options.clock
    this.approvalEngine = new ApprovalEngine({ store: options.store, clock: options.clock })
    this.grants = options.grants
    this.idGenerator = options.idGenerator ?? ((now) => newId('conf', now))
    this.hmacKey = resolveHmacKey(options.hmacKey)
    if (options.lookupCapabilityTier !== undefined) {
      this.lookupCapabilityTier = options.lookupCapabilityTier
    }
    if (options.audit !== undefined) {
      this.audit = options.audit
    }
    if (options.onResultUnknown !== undefined) {
      this.onResultUnknown = options.onResultUnknown
    }
  }

  /** 挂载能力档位反查（供 `ControlGate` 自动关联动态注册表，已显式注入时不覆盖）。 */
  setCapabilityTierLookup(lookup: (capabilityId: string) => PolicyTier | undefined): void {
    if (this.lookupCapabilityTier === undefined) {
      this.lookupCapabilityTier = lookup
    }
  }

  /** 挂载审计日志（供 `ControlGate` 自动关联，用于卡过期/作废时闭合 `originAuditId`）。 */
  setAuditLog(audit: AuditLog): void {
    if (this.audit === undefined) {
      this.audit = audit
    }
  }

  /** 挂载 result_unknown 熔断回调（启动恢复 consuming 残留卡时联动 ControlGate 熔断器）。 */
  setOnResultUnknown(
    handler: (info: { clientId: string; tabId?: string | null; capability: string; reason: string }) => void,
  ): void {
    this.onResultUnknown = handler
  }

  /**
   * 查同键 pending 卡（不建卡、不写审计）：供 `ControlGate` 在建卡前判重，
   * 避免「先写 intent、后发现复用」产生无 result 的孤儿审计行。
   */
  findPendingDuplicate(
    input: Pick<CreateConfirmationInput, 'clientId' | 'capability' | 'args' | 'target' | 'mode' | 'gate'>,
  ): ConfirmationRecord | null {
    const paramsHash = paramsHashOf(input.capability, input.args, input.target, this.hmacKey)
    const targetJson = JSON.stringify(
      input.gate !== undefined && input.gate !== null
        ? { ...input.target, requestId: input.gate.requestId }
        : input.target,
    )
    return this.findPendingDuplicateOf(input, paramsHash, targetJson)
  }

  private findPendingDuplicateOf(
    input: Pick<CreateConfirmationInput, 'clientId' | 'capability' | 'mode'>,
    paramsHash: string,
    targetJson: string,
  ): ConfirmationRecord | null {
    const mode = input.mode ?? 'tool_call'
    const now = this.clock.now()
    const existing = this.store.listPendingConfirmations(input.clientId).find(
      (record) =>
        (record.status === 'pending' || record.status === 'approved_once') &&
        // 过期但尚未被惰性清扫的卡不得复用：否则客户端拿到的是一张批准必过期的卡。
        record.expiresAt > now &&
        record.mode === mode &&
        record.capability === input.capability &&
        record.targetJson === targetJson &&
        record.paramsHash === paramsHash,
    )
    return existing ?? null
  }

  /** 新建确认卡（去重 + 每客户端待决上限 + 建卡速率上限）。 */
  create(input: CreateConfirmationInput): { record: ConfirmationRecord; sixElements: ConfirmationSixElements } {
    const now = this.clock.now()
    const mode = input.mode ?? 'tool_call'
    const gate = input.gate ?? null
    this.sixElementsCache.delete(input.capability) // 防止误用缓存；占位
    const projectedForCard =
      input.redactedArgsOverride ??
      (gate !== null
        ? {
            method: gate.method,
            origin: gate.origin,
            path: gate.path,
            bodyHash: gate.bodyHash,
            requestId: gate.requestId,
          }
        : projectAuditParams(input.args))
    const sixElements = buildSixElements({
      capabilityDescription: input.description,
      capability: input.capability,
      tier: input.tier,
      target: input.target,
      args: projectedForCard,
      clientDisplayName: input.clientDisplayName,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.precheck !== undefined ? { precheck: input.precheck } : {}),
      ...(input.writeGateStatus !== undefined ? { writeGateStatus: input.writeGateStatus } : {}),
      ...(input.watchRequired === true ? { watchRequired: true } : {}),
    })
    const paramsHash = paramsHashOf(input.capability, input.args, input.target, this.hmacKey)
    const targetJson = JSON.stringify(gate !== null ? { ...input.target, requestId: gate.requestId } : input.target)

    // 去重：同 client + mode + capability + target + params_hash 的 pending 卡复用
    const existing = this.findPendingDuplicateOf(input, paramsHash, targetJson)
    if (existing !== null) {
      return {
        record: existing,
        sixElements: JSON.parse(existing.sixElementsJson) as ConfirmationSixElements,
      }
    }

    // 待决上限前先清过期卡，避免过期卡占满配额永久锁死建卡；再校验待决上限与建卡速率
    this.expireStale(now)
    const pendingCount = this.store.listPendingConfirmations(input.clientId).length
    if (pendingCount >= MAX_PENDING_CONFIRMATIONS_PER_CLIENT) {
      throw new GinkoError('CAPACITY', '待决确认卡已达上限', {
        reason: 'confirmation_rate_limited',
        pendingCount,
      })
    }
    const windowStart = now - CONFIRMATION_CREATE_RATE_WINDOW_MS
    const window = (this.rateWindows.get(input.clientId) ?? []).filter((ts) => ts > windowStart)
    if (window.length >= CONFIRMATION_CREATE_RATE_PER_CLIENT) {
      throw new GinkoError('CAPACITY', '确认卡创建速率超限', {
        reason: 'confirmation_rate_limited',
      })
    }
    window.push(now)
    this.rateWindows.set(input.clientId, window)

    const disclosedWriteGate = shouldDiscloseWriteGate(input.capability, input.tier, input.writeGateStatus)
      ? input.writeGateStatus
      : undefined
    const frozen: FrozenCall = {
      confirmationId: this.idGenerator(now),
      clientId: input.clientId,
      capability: input.capability,
      tier: input.tier,
      description: input.description,
      args: { ...input.args },
      target: { ...input.target },
      paramsHash,
      originAuditId: input.originAuditId,
      ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
      ...(disclosedWriteGate !== undefined ? { writeGateStatus: disclosedWriteGate } : {}),
      ...(input.watchRequired === true ? { watchRequired: true } : {}),
      ...(input.blockLongTerm === true ? { blockLongTerm: true } : {}),
    }
    const paramsRedactedJson = JSON.stringify(projectedForCard)
    const frozenParamsJson = JSON.stringify(projectFrozenParams(input.args, projectedForCard, this.hmacKey))
    const record: ConfirmationRecord = {
      id: frozen.confirmationId,
      clientId: input.clientId,
      mode,
      capability: input.capability,
      tier: input.tier,
      targetJson,
      paramsHash,
      frozenParamsJson,
      paramsRedactedJson,
      sixElementsJson: JSON.stringify(sixElements),
      status: 'pending',
      resultingGrantId: null,
      createdAt: now,
      expiresAt:
        mode === 'gate_request'
          ? now + Math.min(GATE_SUSPEND_TIMEOUT_MS, CONFIRMATION_TTL_MS)
          : now + CONFIRMATION_TTL_MS,
      consumedAt: null,
      resolvedAt: null,
      originAuditId: input.originAuditId,
    }
    this.store.insertConfirmation(record)
    this.frozen.set(record.id, frozen)
    return { record, sixElements }
  }

  /** 全局收件箱：全部 pending / approved_once 卡（按 createdAt 升序）。 */
  listPending(): ConfirmationRecord[] {
    this.expireStale()
    return this.store.listPendingConfirmations()
  }

  get(confirmationId: string): ConfirmationRecord | null {
    return this.store.getConfirmation(confirmationId)
  }

  /** 生卡时保存在内存冻结上下文的根 traceId（不落 SQLite）。 */
  traceIdOf(confirmationId: string): string | undefined {
    return this.frozen.get(confirmationId)?.traceId
  }

  /** 读取服务端冻结调用（供 `confirmation_execute` 续跑，无需客户端复述原参数）。 */
  getFrozenCall(confirmationId: string): FrozenCall | null {
    const frozen = this.frozen.get(confirmationId)
    if (frozen === undefined) return null
    return { ...frozen, args: { ...frozen.args }, target: { ...frozen.target } }
  }

  /** 消费并清理 `approved_grant` 后的服务端续跑缓存（防同一 confirmationId 重复续跑）。 */
  consumeGrantContinuation(confirmationId: string): FrozenCall | null {
    const frozen = this.frozen.get(confirmationId)
    if (frozen === undefined) return null
    this.frozen.delete(confirmationId)
    return { ...frozen, args: { ...frozen.args }, target: { ...frozen.target } }
  }

  /**
   * 人批准：`once` 只放行冻结的这一次；`day` / `forever` 生成渐进 Grant 并直接放行后续调用。
   * M1：写类（`platform.write` / `data.write`）只允许 `once`。
   */
  approve(confirmationId: string, mode: ApproveMode): { status: ConfirmationStatus; grantId?: string } {
    const record = this.requirePending(confirmationId)
    const now = this.clock.now()
    if (record.capability === 'grant_request') {
      return this.approveGrantRequest(record, mode, now)
    }
    if (mode === 'once') {
      const next: ConfirmationRecord = { ...record, status: 'approved_once', resolvedAt: now }
      this.approvalEngine.transitionConfirmationOrThrow(next, 'pending')
      return { status: 'approved_once' }
    }
    const tier = record.tier as PolicyTier
    if (WRITE_TIERS.has(tier)) {
      throw new GinkoError('INVALID_INPUT', '写类确认卡在 M1 只允许「仅这次」（0028）')
    }
    const frozen = this.frozen.get(confirmationId)
    if (frozen === undefined) {
      throw new GinkoError('CONFIRMATION_EXPIRED', '确认卡冻结上下文已丢失（可能 main 已重启）')
    }
    if (frozen.blockLongTerm === true) {
      throw new GinkoError('INVALID_INPUT', '受约束策略（confirmEach / timeWindows）触发的确认卡只允许「仅这次」')
    }
    if (
      frozen.target.globalTarget === true ||
      frozen.target.secondarySessionId !== undefined ||
      (frozen.target.additionalSessionIds !== undefined && frozen.target.additionalSessionIds.length > 0)
    ) {
      throw new GinkoError('INVALID_INPUT', '全局书签写操作或跨身份书签移动只允许「仅这次」')
    }
    const targetOrigin = frozen.target.origin
    // 'all' 只能由人在向导/手工编辑产生（control-plane.md §3.1）：卡片只落显式 origin；
    // 窗口级动作无站点目标时落空数组（不创建 origin 维度），不得悄悄放大为 'all'。
    // 有站点目标却无法精确表示时**明确拒绝**长期授权，避免「批准成功但永不生效」的静默失败。
    const explicitOrigin = explicitGrantOriginOf(targetOrigin)
    if (typeof targetOrigin === 'string' && targetOrigin !== '' && explicitOrigin === null) {
      throw new GinkoError('INVALID_INPUT', '该站点不支持长期授权（仅 https 或 http://localhost），请选择「仅这次」', {
        origin: targetOrigin,
      })
    }
    const grant = this.store.transaction(() => {
      const createdGrant = this.grants.createFromCard({
        clientId: record.clientId,
        capability: record.capability,
        tier,
        sessionId: frozen.target.sessionId ?? null,
        origin: explicitOrigin,
        // 实体目标来自冻结的确认卡（`targetKind: 'entity'`）：批准「今天/以后」即落 scope.entities。
        entityRef: frozen.target.entityRef ?? null,
        mode,
      })
      const next: ConfirmationRecord = {
        ...record,
        status: 'approved_grant',
        resultingGrantId: createdGrant.id,
        resolvedAt: now,
      }
      this.approvalEngine.transitionConfirmationOrThrow(next, 'pending')
      return createdGrant
    })
    return { status: 'approved_grant', grantId: grant.id }
  }

  private approveGrantRequest(
    record: ConfirmationRecord,
    mode: ApproveMode,
    now: number,
  ): { status: ConfirmationStatus; grantId?: string } {
    if (mode === 'once') {
      throw new GinkoError('INVALID_INPUT', '授权范围申请不支持「本次允许」，请选择「今日允许」或「始终允许」')
    }
    const frozen = this.frozen.get(record.id)
    if (frozen === undefined) {
      throw new GinkoError('CONFIRMATION_EXPIRED', '确认卡冻结上下文已丢失（可能 main 已重启）')
    }
    const args = frozen.args
    const capabilities = Array.isArray(args.capabilities)
      ? args.capabilities.filter((item): item is string => typeof item === 'string' && item !== '')
      : []
    for (const capability of capabilities) {
      if (isWriteTierCapability(capability, this.lookupCapabilityTier)) {
        throw new GinkoError(
          'INVALID_INPUT',
          `写类能力在 M1 只允许「仅这次」，禁止经 grant_request 生成长期 Grant：${capability}`,
        )
      }
    }
    const scope = args.scope
    const sessions =
      scope !== null && typeof scope === 'object' && Array.isArray((scope as { sessions?: unknown }).sessions)
        ? (scope as { sessions: unknown[] }).sessions.filter(
            (item): item is string => typeof item === 'string' && item !== '',
          )
        : []
    const origins =
      scope !== null && typeof scope === 'object' && Array.isArray((scope as { origins?: unknown }).origins)
        ? (scope as { origins: unknown[] }).origins.filter(
            (item): item is string => typeof item === 'string' && item !== '',
          )
        : []
    const entities =
      scope !== null && typeof scope === 'object' && Array.isArray((scope as { entities?: unknown }).entities)
        ? (scope as { entities: unknown[] }).entities.filter(
            (item): item is string => typeof item === 'string' && item !== '',
          )
        : []
    const globalScope = scope !== null && typeof scope === 'object' && (scope as { global?: unknown }).global === true
    const rawConstraints =
      args.constraints !== undefined && args.constraints !== null && typeof args.constraints === 'object'
        ? (args.constraints as GrantConstraints)
        : undefined
    const expiresAt = mode === 'forever' ? now + GRANT_TEMPLATE_TTL_DAYS * 24 * 60 * 60 * 1000 : endOfLocalDay(now)
    const grant = this.store.transaction(() => {
      const createdGrant = this.grants.createFromRequest({
        clientId: record.clientId,
        capabilities,
        sessions,
        origins,
        entities,
        ...(globalScope ? { global: true } : {}),
        ...(rawConstraints !== undefined ? { constraints: rawConstraints } : {}),
        expiresAt,
      })
      const next: ConfirmationRecord = {
        ...record,
        status: 'approved_grant',
        resultingGrantId: createdGrant.id,
        resolvedAt: now,
      }
      this.approvalEngine.transitionConfirmationOrThrow(next, 'pending')
      return createdGrant
    })
    this.frozen.delete(record.id)
    return { status: 'approved_grant', grantId: grant.id }
  }

  /**
   * 让一张卡失效（不执行副作用）：标签收回 / 关闭 / 接管时，闸门卡对应的挂起请求已经没了，
   * 卡片必须离开 pending / approved_once，否则人点批准会永久报错、卡片永久占收件箱。
   */
  supersede(confirmationId: string, options?: { skipAudit?: boolean }): boolean {
    const record = this.store.getConfirmation(confirmationId)
    if (record === null) return false
    if (record.status === 'consumed' || record.status === 'consuming' || record.status === 'superseded') return false
    const traceId = this.frozen.get(confirmationId)?.traceId
    const updated = this.store.transitionConfirmationStatus(
      {
        ...record,
        status: 'superseded',
        resolvedAt: this.clock.now(),
      },
      record.status,
    )
    if (!updated) return false
    this.frozen.delete(confirmationId)
    if (options?.skipAudit !== true) {
      this.closeAuditIntentQuietly(record, { resultCode: 'CONFIRMATION_EXPIRED', resultState: 'superseded' }, traceId)
    }
    return true
  }

  reject(confirmationId: string): void {
    const record = this.requirePending(confirmationId)
    this.approvalEngine.transitionConfirmationOrThrow(
      {
        ...record,
        status: 'rejected',
        resolvedAt: this.clock.now(),
      },
      'pending',
    )
    this.frozen.delete(confirmationId)
  }

  /** 客户端配对撤销或断连清理：作废其全部待决卡，并清空内存冻结上下文（含 `approved_grant` 续跑项）。 */
  revokeForClient(clientId: string): number {
    let superseded = 0
    for (const record of this.store.listPendingConfirmations(clientId)) {
      if (this.supersede(record.id)) superseded += 1
    }
    for (const [id, frozen] of [...this.frozen.entries()]) {
      if (frozen.clientId === clientId) this.frozen.delete(id)
    }
    return superseded
  }

  /**
   * 轮询模式消费：校验 `params_hash + target` 完全一致后 CAS `approved_once -> consuming`。
   * 返回冻结调用（执行者据此执行唯一一次）。
   */
  beginConsume(input: {
    confirmationId: string
    clientId: string
    capability: string
    args: Record<string, unknown>
    target: ConfirmationTarget
  }): FrozenCall {
    const record = this.store.getConfirmation(input.confirmationId)
    if (record === null) throw new GinkoError('NOT_FOUND', '确认卡不存在')
    if (record.clientId !== input.clientId) throw new GinkoError('NOT_FOUND', '确认卡不属于该客户端')
    if (record.status === 'consumed' || record.status === 'consuming') {
      throw new GinkoError('CONFIRMATION_ALREADY_CONSUMED', '确认卡已被消费')
    }
    if (record.status === 'expired' || record.status === 'superseded') {
      throw new GinkoError('CONFIRMATION_EXPIRED', '确认卡已过期 / 失效')
    }
    if (record.status !== 'approved_once') {
      throw new GinkoError('CONFIRMATION_REQUIRED', '确认卡尚未被人批准')
    }
    this.assertNotExpired(record)
    const frozen = this.frozen.get(input.confirmationId)
    if (frozen === undefined) {
      throw new GinkoError('CONFIRMATION_EXPIRED', '确认卡冻结上下文已丢失')
    }
    if (
      frozen.capability !== input.capability ||
      frozen.clientId !== input.clientId ||
      !timingSafeHexEquals(paramsHashOf(input.capability, input.args, input.target, this.hmacKey), frozen.paramsHash) ||
      canonicalJson(input.target) !== canonicalJson(frozen.target)
    ) {
      throw new GinkoError('PARAMS_MISMATCH', '重调参数 / 目标与冻结值不一致')
    }
    const next: ConfirmationRecord = {
      ...record,
      status: 'consuming',
      consumedAt: this.clock.now(),
    }
    if (!this.store.transitionConfirmationStatus(next, 'approved_once')) {
      throw new GinkoError('CONFIRMATION_ALREADY_CONSUMED', '确认卡已被消费')
    }
    return frozen
  }

  /** 执行结束：严格 CAS 落 `consumed`（tool_call：`consuming -> consumed`；gate_request 放行凭证已签发：`approved_once -> consumed`）。 */
  finishConsume(confirmationId: string): void {
    const record = this.store.getConfirmation(confirmationId)
    if (record === null) {
      this.frozen.delete(confirmationId)
      return
    }
    const now = this.clock.now()
    if (record.status === 'consuming') {
      this.store.transitionConfirmationStatus(
        {
          ...record,
          status: 'consumed',
          resolvedAt: now,
        },
        'consuming',
      )
    } else if (record.mode === 'gate_request' && record.status === 'approved_once') {
      this.store.transitionConfirmationStatus(
        {
          ...record,
          status: 'consumed',
          consumedAt: now,
          resolvedAt: now,
        },
        'approved_once',
      )
    }
    this.frozen.delete(confirmationId)
  }

  /**
   * 启动恢复语义（0028 + I17 + I19）：
   * 1. 先恢复上次进程中断残留的 `consuming` 卡：CAS 置 `expired`，写 `result_unknown` 审计并触发熔断；
   * 2. 再将全部残留 `pending` / `approved_once` 卡逐条 CAS 置 `expired` 并闭合 `originAuditId`（零孤儿 intent）。
   */
  expireAllOnStartup(now: number = this.clock.now()): number {
    let affected = 0
    for (const record of this.store.listConsumingConfirmations()) {
      const transitioned = this.store.transitionConfirmationStatus(
        { ...record, status: 'expired', resolvedAt: now },
        'consuming',
      )
      if (!transitioned) continue
      if (this.audit !== undefined && record.originAuditId !== '') {
        this.audit.markResultUnknown(record.originAuditId, 'process_crashed_while_consuming')
      }
      let tabId: string | null = null
      try {
        const parsedTarget = JSON.parse(record.targetJson) as { tabId?: unknown }
        if (typeof parsedTarget.tabId === 'string' && parsedTarget.tabId !== '') tabId = parsedTarget.tabId
      } catch {
        // 忽略损坏 targetJson
      }
      try {
        this.onResultUnknown?.({
          clientId: record.clientId,
          tabId,
          capability: record.capability,
          reason: 'process_crashed_while_consuming',
        })
      } catch {
        // 回调异常不阻断启动恢复
      }
      this.frozen.delete(record.id)
      affected += 1
    }

    for (const record of this.store.listPendingConfirmations()) {
      const traceId = this.frozen.get(record.id)?.traceId
      const transitioned = this.store.transitionConfirmationStatus(
        { ...record, status: 'expired', resolvedAt: now },
        record.status,
      )
      if (!transitioned) continue
      this.closeAuditIntentQuietly(record, { resultCode: 'CONFIRMATION_EXPIRED', resultState: 'expired' }, traceId)
      this.frozen.delete(record.id)
      affected += 1
    }

    this.frozen.clear()
    return affected
  }

  /** 惰性 TTL 过期：严格 CAS 清理已到 `expiresAt` 的待决卡并统一闭合 `originAuditId`，同时回收已过期/已吊销的 `approved_grant` 冻结上下文。 */
  expireStale(now: number = this.clock.now()): number {
    let affected = 0
    for (const record of this.store.listPendingConfirmations()) {
      if (record.expiresAt > now) continue
      const traceId = this.frozen.get(record.id)?.traceId
      const transitioned = this.store.transitionConfirmationStatus(
        { ...record, status: 'expired', resolvedAt: now },
        record.status,
      )
      if (!transitioned) continue
      this.frozen.delete(record.id)
      this.closeAuditIntentQuietly(record, { resultCode: 'CONFIRMATION_EXPIRED', resultState: 'expired' }, traceId)
      affected += 1
    }
    this.sweepStaleFrozenEntries(now)
    return affected
  }

  private sweepStaleFrozenEntries(now: number): void {
    for (const id of [...this.frozen.keys()]) {
      const record = this.store.getConfirmation(id)
      if (record === null) {
        this.frozen.delete(id)
        continue
      }
      if (record.status === 'approved_grant') {
        if (record.expiresAt <= now) {
          this.frozen.delete(id)
          continue
        }
        if (record.resultingGrantId !== null) {
          const grant = this.store.getGrant(record.resultingGrantId)
          if (grant === null || grant.revokedAt !== null || (grant.expiresAt !== null && grant.expiresAt <= now)) {
            this.frozen.delete(id)
          }
        }
        continue
      }
      if (record.status !== 'pending' && record.status !== 'approved_once' && record.status !== 'consuming') {
        this.frozen.delete(id)
      }
    }
  }

  /** 收件箱展示用摘要（含客户端显示名）。 */
  toSummary(record: ConfirmationRecord, clientDisplayName: string): ConfirmationSummary {
    const sixElements = JSON.parse(record.sixElementsJson) as ConfirmationSixElements
    let target: {
      sessionId?: string
      secondarySessionId?: string
      globalTarget?: boolean
      tabId?: string
      origin?: string
    } = {}
    try {
      target = JSON.parse(record.targetJson) as {
        sessionId?: string
        secondarySessionId?: string
        globalTarget?: boolean
        tabId?: string
        origin?: string
      }
    } catch {
      target = {}
    }
    const session = target.sessionId === undefined ? null : this.store.getSession(target.sessionId)
    const sessionName =
      target.globalTarget === true && target.sessionId === undefined ? '全局书签' : (session?.name ?? '未知身份')
    const longTermAllowed =
      record.capability === 'grant_request' ||
      (!WRITE_TIERS.has(record.tier as PolicyTier) &&
        this.frozen.get(record.id)?.blockLongTerm !== true &&
        target.globalTarget !== true &&
        target.secondarySessionId === undefined &&
        !(
          Array.isArray((target as { additionalSessionIds?: unknown }).additionalSessionIds) &&
          (target as { additionalSessionIds: unknown[] }).additionalSessionIds.length > 0
        ))
    const writeGateStatus = this.frozen.get(record.id)?.writeGateStatus
    return {
      confirmationId: record.id,
      ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
      sessionName,
      ...(session !== null ? { sessionColor: session.color } : {}),
      ...(target.tabId !== undefined ? { tabId: target.tabId } : {}),
      ...(target.origin !== undefined ? { origin: target.origin } : {}),
      clientId: record.clientId,
      clientDisplayName,
      capability: record.capability,
      tier: record.tier,
      status: record.status,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      sixElements,
      longTermAllowed,
      onceAllowed: record.capability !== 'grant_request',
      ...(writeGateStatus !== undefined ? { writeGateStatus } : {}),
    }
  }

  private requirePending(confirmationId: string): ConfirmationRecord {
    const record = this.store.getConfirmation(confirmationId)
    if (record === null) throw new GinkoError('NOT_FOUND', '确认卡不存在')
    if (record.status === 'expired' || record.status === 'superseded') {
      throw new GinkoError('CONFIRMATION_EXPIRED', '确认卡已过期 / 失效')
    }
    this.assertNotExpired(record)
    if (record.status !== 'pending') {
      throw new GinkoError('INVALID_INPUT', `确认卡状态不可批准：${record.status}`)
    }
    return record
  }

  /** 未走 `listPending` 时也拒绝已超时的卡，并经 CAS 落 `expired` 且统一闭合审计。 */
  private assertNotExpired(record: ConfirmationRecord): void {
    const now = this.clock.now()
    if (record.expiresAt > now) return
    const traceId = this.frozen.get(record.id)?.traceId
    const transitioned = this.store.transitionConfirmationStatus(
      { ...record, status: 'expired', resolvedAt: now },
      record.status,
    )
    this.frozen.delete(record.id)
    if (transitioned) {
      this.closeAuditIntentQuietly(record, { resultCode: 'CONFIRMATION_EXPIRED', resultState: 'expired' }, traceId)
    }
    throw new GinkoError('CONFIRMATION_EXPIRED', '确认卡已过期')
  }

  private closeAuditIntentQuietly(
    record: ConfirmationRecord,
    outcome: ConfirmationResolutionOutcome,
    traceId?: string,
  ): void {
    if (this.audit === undefined || record.originAuditId === '') return
    try {
      const cause = traceId !== undefined ? { traceId, callId: traceId } : getCurrentCause()
      appendConfirmationResolution(this.audit, record, outcome, cause)
    } catch {
      // 审计补写失败不阻断过期 / 作废状态收口
    }
  }

  /** 占位缓存（保持接口未来扩展；当前不做能力描述缓存）。 */
  private readonly sixElementsCache = new Map<string, ConfirmationSixElements>()
}

export type GrantRequestCardInput = {
  confirmations: ConfirmationService
  audit: AuditLog
  clientId: string
  clientDisplayName: string
  capabilities: string[]
  sessions: string[]
  origins: string[]
  /** 申请的实体目标（`targetKind: 'entity'` 的 `data.*` 能力必需；人批准后落 `scope.entities`）。 */
  entities?: readonly string[]
  /** 是否同时申请全局共享只读域（如读取全局书签；人批准后落 `scope.global`）。 */
  global?: boolean
  /** 涉及受控操作的目标会话写端点闸门保护态（0063）。 */
  writeGateStatus?: WriteGateDisclosure
  reason: string
  constraints?: Record<string, unknown>
}

/**
 * 生 `grant_request` 卡：先判同键重复（复用既有卡、不新写 intent），否则写 `audit.intent`
 * 并带上当前因果帧的 `traceId` / `callId`。
 */
export function openGrantRequestConfirmation(input: GrantRequestCardInput): {
  confirmationId: string
  originAuditId: string
  traceId: string
} {
  const cause = getCurrentCause() ?? newRootCause()
  const entities = input.entities ?? []
  const globalScope = input.global === true
  const redacted = {
    capabilities: input.capabilities,
    sessions: input.sessions,
    origins: input.origins,
    entities,
    ...(globalScope ? { global: true } : {}),
    reasonLength: input.reason.length,
  }
  const cardArgs = {
    capabilities: input.capabilities,
    scope: {
      sessions: input.sessions,
      origins: input.origins,
      entities,
      ...(globalScope ? { global: true } : {}),
    },
    reason: input.reason,
    ...(input.constraints !== undefined ? { constraints: input.constraints } : {}),
  }
  const target: ConfirmationTarget = {
    ...(globalScope ? { globalTarget: true } : {}),
    ...(input.sessions.length > 0 ? { sessionId: input.sessions.join(', ') } : {}),
    ...(input.origins.length > 0 ? { origin: input.origins.join(', ') } : {}),
  }
  const duplicate = input.confirmations.findPendingDuplicate({
    clientId: input.clientId,
    capability: 'grant_request',
    args: cardArgs,
    target,
    mode: 'tool_call',
  })
  if (duplicate !== null) {
    return { confirmationId: duplicate.id, originAuditId: duplicate.originAuditId, traceId: cause.traceId }
  }
  const intent = input.audit.appendIntent({
    clientId: input.clientId,
    capability: 'grant_request',
    tier: 'read',
    paramsRedacted: redacted,
    authBasis: 'policy',
    traceId: cause.traceId,
    callId: cause.callId,
  })
  let created
  try {
    created = input.confirmations.create({
      clientId: input.clientId,
      clientDisplayName: input.clientDisplayName,
      capability: 'grant_request',
      tier: 'read',
      description: '申请能力授权',
      args: cardArgs,
      redactedArgsOverride: redacted,
      target,
      originAuditId: intent.auditId,
      traceId: cause.traceId,
      reason: input.reason,
      ...(input.writeGateStatus !== undefined ? { writeGateStatus: input.writeGateStatus } : {}),
    })
  } catch (error) {
    try {
      input.audit.appendResult({
        originAuditId: intent.auditId,
        clientId: input.clientId,
        capability: 'grant_request',
        tier: 'read',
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
    try {
      input.audit.appendResult({
        originAuditId: intent.auditId,
        clientId: input.clientId,
        capability: 'grant_request',
        tier: 'read',
        resultCode: 'CONFIRMATION_REQUIRED',
        resultState: 'deduplicated',
        traceId: cause.traceId,
        callId: cause.callId,
      })
    } catch {
      // 闭合失败不阻塞返回已有确认卡
    }
    return { confirmationId: created.record.id, originAuditId: created.record.originAuditId, traceId: cause.traceId }
  }
  return { confirmationId: created.record.id, originAuditId: intent.auditId, traceId: cause.traceId }
}

export type ConfirmationResolutionOutcome = {
  resultCode: string
  resultState: string
}

/** 确认卡批准 / 拒绝 / 超时的 `audit.result` 闭合（继承卡上的 `originAuditId` 与当前帧因果）。 */
export function appendConfirmationResolution(
  audit: AuditLog,
  record: {
    originAuditId: string
    clientId: string
    capability: string
    tier: string
    targetJson?: string
  },
  outcome: ConfirmationResolutionOutcome,
  cause?: Cause | null,
): void {
  if (record.originAuditId === '') return
  let sessionId: string | null = null
  let tabId: string | null = null
  if (record.targetJson !== undefined && record.targetJson !== '') {
    try {
      const target = JSON.parse(record.targetJson) as { sessionId?: unknown; tabId?: unknown }
      if (typeof target.sessionId === 'string' && target.sessionId !== '') sessionId = target.sessionId
      if (typeof target.tabId === 'string' && target.tabId !== '') tabId = target.tabId
    } catch {
      // 目标 JSON 损坏时仍写结果行，只是不带 session/tab
    }
  }
  audit.appendResult({
    originAuditId: record.originAuditId,
    clientId: record.clientId,
    capability: record.capability,
    tier: record.tier as AuditTier,
    sessionId,
    tabId,
    resultCode: outcome.resultCode,
    resultState: outcome.resultState,
    traceId: cause?.traceId ?? null,
    callId: cause?.callId ?? null,
  })
}
