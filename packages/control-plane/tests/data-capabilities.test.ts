/**
 * 动态 `<packageId>_*` 插件能力完整回归单测：
 * - 动态注册 → `buildToolList` 导出（含 `inputSchema`、`taskSupport: 'optional'`、非 read 附加 `confirmationId`）→ 可逆卸载；
 * - 多层嵌套 JSON Schema 与对象型数组 `items` 在 `ControlGate` 入口强校验；
 * - 多会话 `entityRef`（`lookupEntity` 返回 `sessionIds`）与通用参数 `sessionIds` / `targetSessionId` 的跨会话 Grant 范围与平台无关会话存在性校验；
 * - `tier: 'data.write'` 只读预检钩子（摘要入卡、失败短路、超时 abort 信号、预检目标一致性校验）与确认卡消费闭环。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type { JsonSchema } from '@ginko/desktop-contracts'
import { AuditLog } from '../src/audit-log'
import { CapabilityRegistry, type CapabilityPrecheck } from '../src/capabilities'
import { M1_CAPABILITY_SPECS } from '../src/capability-catalog'
import { ConfirmationService, openGrantRequestConfirmation } from '../src/confirmations'
import { ControlGate, type EntityLookup } from '../src/control-gate'
import { GrantService } from '../src/grants'
import { evaluatePolicy } from '../src/policy'
import { buildToolList } from '../src/tool-schemas'

const SES_A = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'
const SES_B = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb'
const SES_C = 'ses_cccccccccccccccccccccccccc'
const ENTITY_SINGLE = 'workspace.shop:shp_01'
const ENTITY_MULTI = 'workspace.shop:shp_multi'
const CLIENT = 'harness:plugin'
const WINDOW = 'win_plugin'

const DYNAMIC_QUERY_ID = 'alpha-workspace_query'
const DYNAMIC_IMPORT_ID = 'alpha-workspace_import_file'
const DYNAMIC_REVERT_ID = 'alpha-workspace_ingest_revert'
const DYNAMIC_ENTITY_UPDATE_ID = 'alpha-workspace_entity_update'

const QUERY_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    entityRef: { type: 'string', description: '目标店铺实体引用' },
    dateRange: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    ast: {
      type: 'object',
      properties: {
        groupBy: { type: 'array', items: { type: 'string' } },
        filter: {
          type: 'object',
          nullable: true,
          properties: {
            metricId: { type: 'string' },
            minCents: { type: 'integer', minimum: 0 },
          },
          required: ['metricId'],
          additionalProperties: false,
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  required: ['entityRef', 'dateRange'],
  additionalProperties: false,
}

const IMPORT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    entityRef: { type: 'string' },
    sourceId: { type: 'string' },
    path: { type: 'string' },
    precheckId: { type: 'string' },
  },
  required: ['entityRef'],
  additionalProperties: false,
}

const REVERT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    entityRef: { type: 'string' },
    batchId: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['entityRef', 'batchId', 'reason'],
  additionalProperties: false,
}

const ENTITY_UPDATE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    entityRef: { type: 'string' },
    displayName: { type: 'string' },
    targetSessionId: { type: 'string' },
    sessionIds: { type: 'array', items: { type: 'string' } },
    adAccounts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          advertiserId: { type: 'string' },
          sessionId: { type: 'string' },
          displayName: { type: 'string' },
        },
        required: ['advertiserId', 'sessionId', 'displayName'],
        additionalProperties: false,
      },
    },
  },
  required: ['entityRef'],
  additionalProperties: false,
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function auditDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-dyn-pkg-gate-'))
  tempDirs.push(dir)
  return join(dir, 'audit')
}

type SetupOptions = {
  precheck?: CapabilityPrecheck
  precheckTimeoutMs?: number
  entities?: Record<string, EntityLookup>
}

function setup(options: SetupOptions = {}) {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const grants = new GrantService({ store, clock })
  const confirmations = new ConfirmationService({ store, clock, grants })
  const audit = new AuditLog({ dir: auditDir(), clock })
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)

  const invoked: Array<{ id: string; input: Record<string, unknown> }> = []
  const contexts: Array<{ id: string; signal?: AbortSignal | undefined }> = []

  const disposeQuery = registry.register({
    id: DYNAMIC_QUERY_ID,
    tier: 'read',
    targetKind: 'entity',
    description: '按受约束 AST 查询领域包经营视图',
    auditFields: ['entityRef'],
    inputSchema: QUERY_SCHEMA,
    handler: (input, context) => {
      invoked.push({ id: DYNAMIC_QUERY_ID, input })
      contexts.push({ id: DYNAMIC_QUERY_ID, signal: context.signal })
      return { rows: [{ metricValue: 12_800 }] }
    },
    ...(options.precheck !== undefined ? { precheck: options.precheck } : {}),
  })

  const disposeImport = registry.register({
    id: DYNAMIC_IMPORT_ID,
    tier: 'data.write',
    targetKind: 'entity',
    taskSupport: 'optional',
    description: '导入外部文件至插件存储',
    auditFields: ['entityRef', 'sourceId', 'precheckId'],
    inputSchema: IMPORT_SCHEMA,
    handler: (input, context) => {
      invoked.push({ id: DYNAMIC_IMPORT_ID, input })
      contexts.push({ id: DYNAMIC_IMPORT_ID, signal: context.signal })
      return { status: 'completed', importId: 'imp_01' }
    },
    ...(options.precheck !== undefined ? { precheck: options.precheck } : {}),
  })

  const disposeRevert = registry.register({
    id: DYNAMIC_REVERT_ID,
    tier: 'data.write',
    targetKind: 'entity',
    description: '撤销插件导入批次',
    auditFields: ['entityRef', 'batchId', 'reason'],
    inputSchema: REVERT_SCHEMA,
    handler: (input, context) => {
      invoked.push({ id: DYNAMIC_REVERT_ID, input })
      contexts.push({ id: DYNAMIC_REVERT_ID, signal: context.signal })
      return { reverted: true, batchId: input.batchId }
    },
    ...(options.precheck !== undefined ? { precheck: options.precheck } : {}),
  })

  const disposeEntityUpdate = registry.register({
    id: DYNAMIC_ENTITY_UPDATE_ID,
    tier: 'data.write',
    targetKind: 'entity',
    description: '更新业务实体展示名与关联浏览器会话列表',
    auditFields: ['entityRef', 'targetSessionId'],
    inputSchema: ENTITY_UPDATE_SCHEMA,
    handler: (input) => {
      invoked.push({ id: DYNAMIC_ENTITY_UPDATE_ID, input })
      return { ok: true, entityRef: input.entityRef }
    },
  })

  const entityMap: Record<string, EntityLookup> = options.entities ?? {
    [ENTITY_SINGLE]: { sessionId: SES_A, sessionIds: [SES_A], packageId: 'alpha-commerce' },
    [ENTITY_MULTI]: { sessionId: SES_A, sessionIds: [SES_A, SES_B], packageId: 'alpha-commerce' },
  }

  const gate = new ControlGate({
    registry,
    grants,
    confirmations,
    audit,
    clock,
    ...(options.precheckTimeoutMs === undefined ? {} : { precheckTimeoutMs: options.precheckTimeoutMs }),
    lookups: {
      resolveWindowActiveTarget: () => ({ sessionId: SES_A }),
      lookupTab: () => null,
      lookupBookmark: () => null,
      lookupDownload: () => null,
      lookupSession: (id) => id === SES_A || id === SES_B || id === SES_C,
      lookupEntity: (entityRef) => entityMap[entityRef],
      windowIdForSession: () => WINDOW,
      lookupConfirmationTraceId: (id) => confirmations.traceIdOf(id) ?? null,
    },
  })

  return {
    store,
    grants,
    confirmations,
    audit,
    gate,
    registry,
    invoked,
    contexts,
    disposers: { disposeQuery, disposeImport, disposeRevert, disposeEntityUpdate },
  }
}

const client = { kind: 'client' as const, clientId: CLIENT, displayName: 'CommerceHarness' }
const human = { kind: 'human' as const, windowId: WINDOW, viewKind: 'chrome' as const }

describe('动态 <packageId>_* 工具注册 → buildToolList 导出 → 可逆卸载', () => {
  it('动态工具进入 tools/list（保留嵌套 inputSchema、taskSupport 与非 read 的 confirmationId），卸载后立即消失', async () => {
    const { registry, gate, disposers } = setup()
    const tools = buildToolList(registry.list())
    // 25 条默认非隐藏工具（21 外部 + 4 伴生）+ 4 条动态插件工具 = 29 条
    expect(tools).toHaveLength(29)

    const queryTool = tools.find((t) => t.name === DYNAMIC_QUERY_ID)
    expect(queryTool).toBeDefined()
    expect(Object.hasOwn(queryTool!.inputSchema.properties, 'confirmationId')).toBe(false)
    expect(queryTool?.taskSupport).toBeUndefined()

    const importTool = tools.find((t) => t.name === DYNAMIC_IMPORT_ID)
    expect(importTool).toBeDefined()
    expect(importTool?.taskSupport).toBe('optional')
    expect(Object.hasOwn(importTool!.inputSchema.properties, 'confirmationId')).toBe(true)
    expect(importTool?.inputSchema.required).toEqual(['entityRef'])

    // 卸载动态工具后，buildToolList 回到 25 条静态工具，ControlGate 调用返回 NOT_FOUND
    disposers.disposeQuery()
    disposers.disposeImport()
    disposers.disposeRevert()
    disposers.disposeEntityUpdate()

    expect(buildToolList(registry.list())).toHaveLength(25)
    const afterDispose = await gate.execute({
      caller: human,
      capabilityId: DYNAMIC_QUERY_ID,
      rawInput: { entityRef: ENTITY_SINGLE, dateRange: { from: '2026-07-01', to: '2026-07-02' } },
    })
    expect(afterDispose.ok).toBe(false)
    if (!afterDispose.ok) expect(afterDispose.error.code).toBe('NOT_FOUND')
  })
})

describe('ControlGate 动态工具多层嵌套 JSON Schema 校验与取消信号透传', () => {
  it('放行多层嵌套 AST 与 nullable 嵌套对象，并把 AbortSignal 透传给动态 handler', async () => {
    const { gate, grants, contexts } = setup()
    grants.createFromRequest({
      clientId: CLIENT,
      capabilities: [DYNAMIC_QUERY_ID],
      sessions: [SES_A],
      origins: [],
      entities: [ENTITY_SINGLE],
      expiresAt: null,
    })
    const controller = new AbortController()
    const okRes = await gate.execute({
      caller: client,
      capabilityId: DYNAMIC_QUERY_ID,
      rawInput: {
        entityRef: ENTITY_SINGLE,
        dateRange: { from: '2026-07-01', to: '2026-07-07' },
        ast: {
          groupBy: ['goods_id'],
          filter: { metricId: 'gmv_cents', minCents: 1000 },
        },
      },
      signal: controller.signal,
    })
    expect(okRes.ok).toBe(true)
    expect(contexts.find((entry) => entry.id === DYNAMIC_QUERY_ID)?.signal).toBe(controller.signal)

    // nullable 嵌套对象显式传 null 也合法
    const nullFilterRes = await gate.execute({
      caller: client,
      capabilityId: DYNAMIC_QUERY_ID,
      rawInput: {
        entityRef: ENTITY_SINGLE,
        dateRange: { from: '2026-07-01', to: '2026-07-07' },
        ast: { filter: null },
      },
    })
    expect(nullFilterRes.ok).toBe(true)
  })

  it('在网关入口拦截三层嵌套对象的缺参、越界或野字段以及对象数组元素畸形', async () => {
    const { gate } = setup()
    const badNested = await gate.execute({
      caller: human,
      capabilityId: DYNAMIC_QUERY_ID,
      rawInput: {
        entityRef: ENTITY_SINGLE,
        dateRange: { from: '2026-07-01', to: '2026-07-07' },
        ast: {
          filter: { metricId: 'gmv_cents', unknownSql: 'DROP TABLE' },
        },
      },
    })
    expect(badNested.ok).toBe(false)
    if (!badNested.ok) {
      expect(badNested.error.code).toBe('INVALID_INPUT')
      expect(badNested.error.message).toContain('ast.filter.unknownSql')
    }

    const badArrayItem = await gate.execute({
      caller: human,
      capabilityId: DYNAMIC_ENTITY_UPDATE_ID,
      rawInput: {
        entityRef: ENTITY_SINGLE,
        adAccounts: [{ advertiserId: 'adv_1', sessionId: SES_B }],
      },
    })
    expect(badArrayItem.ok).toBe(false)
    if (!badArrayItem.ok) {
      expect(badArrayItem.error.code).toBe('INVALID_INPUT')
      expect(badArrayItem.error.message).toContain('adAccounts[0].displayName')
    }
  })
})

describe('多会话 entityRef 解析与 Grant 会话范围校验', () => {
  const multiQueryInput = {
    entityRef: ENTITY_MULTI,
    dateRange: { from: '2026-07-01', to: '2026-07-02' },
  }

  it('entityRef 满足 PolicyTarget 有目标判据，且未知实体返回 NOT_FOUND', async () => {
    expect(
      evaluatePolicy(
        {
          clientId: CLIENT,
          clientKind: 'harness',
          capability: DYNAMIC_QUERY_ID,
          tier: 'read',
          requiresTarget: true,
          now: 1,
        },
        [],
      ),
    ).toMatchObject({ decision: 'deny', reason: 'no_target' })

    const { gate } = setup()
    const unknown = await gate.execute({
      caller: client,
      capabilityId: DYNAMIC_QUERY_ID,
      rawInput: { entityRef: 'workspace.shop:missing', dateRange: { from: '2026-07-01', to: '2026-07-02' } },
    })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.error.code).toBe('NOT_FOUND')
  })

  it('多会话关联实体（lookupEntity 返回 sessionIds=[SES_A, SES_B]）要求 Grant 同时覆盖全部关联会话', async () => {
    const { gate, grants, confirmations, audit } = setup()

    // 仅授权主会话 SES_A（未覆盖附加会话 SES_B）→ read 被拒（不跨会话泄露数据）
    grants.createFromRequest({
      clientId: CLIENT,
      capabilities: [DYNAMIC_QUERY_ID],
      sessions: [SES_A],
      origins: [],
      entities: [ENTITY_MULTI],
      expiresAt: null,
    })
    const partialDenied = await gate.execute({
      caller: client,
      capabilityId: DYNAMIC_QUERY_ID,
      rawInput: multiQueryInput,
    })
    expect(partialDenied.ok).toBe(false)
    if (!partialDenied.ok) expect(partialDenied.error.code).toBe('GRANT_DENIED')

    // 经 grant_request 申请覆盖 [SES_A, SES_B] + [ENTITY_MULTI] 并获批后放行
    const opened = openGrantRequestConfirmation({
      confirmations,
      audit,
      clientId: CLIENT,
      clientDisplayName: 'CommerceHarness',
      capabilities: [DYNAMIC_QUERY_ID],
      sessions: [SES_A, SES_B],
      origins: [],
      entities: [ENTITY_MULTI],
      reason: '跨店铺与广告主会话联合查询',
    })
    expect(confirmations.approve(opened.confirmationId, 'forever').status).toBe('approved_grant')

    const allowed = await gate.execute({
      caller: client,
      capabilityId: DYNAMIC_QUERY_ID,
      rawInput: multiQueryInput,
    })
    expect(allowed.ok).toBe(true)
  })

  it('通用参数 sessionIds / targetSessionId 校验会话存在性（平台无关错误文案）并纳入跨会话 Grant 校验', async () => {
    const { gate, grants, registry } = setup()

    // 传入不存在的关联会话 → NOT_FOUND 且使用平台无关文案「关联的浏览器身份不存在」
    const missingSession = await gate.execute({
      caller: human,
      capabilityId: DYNAMIC_ENTITY_UPDATE_ID,
      rawInput: {
        entityRef: ENTITY_SINGLE,
        sessionIds: [SES_A, 'ses_ghost'],
      },
    })
    expect(missingSession.ok).toBe(false)
    if (!missingSession.ok) {
      expect(missingSession.error.code).toBe('NOT_FOUND')
      expect(missingSession.error.message).toContain('关联的浏览器身份不存在：ses_ghost')
      expect(missingSession.error.message).not.toContain('甲投放')
    }

    const missingTarget = await gate.execute({
      caller: human,
      capabilityId: DYNAMIC_ENTITY_UPDATE_ID,
      rawInput: {
        entityRef: ENTITY_SINGLE,
        targetSessionId: 'ses_ghost_target',
      },
    })
    expect(missingTarget.ok).toBe(false)
    if (!missingTarget.ok) {
      expect(missingTarget.error.code).toBe('NOT_FOUND')
      expect(missingTarget.error.message).toContain('关联的浏览器身份不存在：ses_ghost_target')
    }

    // 显式传 sessionIds: [SES_A, SES_C] 时，仅覆盖 SES_A 的 Grant 无法直接放行，必须出确认卡
    // （data.write 在 M1 不可经 createFromRequest 生成长期 Grant，用 act 档动态能力验证跨会话 Grant 校验）
    const disposeAct = registry.register({
      id: 'alpha-workspace.entity.sync',
      tier: 'act',
      targetKind: 'entity',
      description: '跨会话同步实体视图',
      inputSchema: ENTITY_UPDATE_SCHEMA,
      handler: (input) => ({ ok: true, entityRef: input.entityRef }),
    })
    try {
      grants.createFromRequest({
        clientId: CLIENT,
        capabilities: ['alpha-workspace.entity.sync'],
        sessions: [SES_A],
        origins: [],
        entities: [ENTITY_SINGLE],
        expiresAt: null,
      })
      const outOfScopeCard = await gate.execute({
        caller: client,
        capabilityId: 'alpha-workspace.entity.sync',
        rawInput: {
          entityRef: ENTITY_SINGLE,
          sessionIds: [SES_A, SES_C],
        },
      })
      expect(outOfScopeCard.ok).toBe(false)
      if (!outOfScopeCard.ok) expect(outOfScopeCard.error.code).toBe('CONFIRMATION_REQUIRED')
    } finally {
      disposeAct()
    }
  })

  it('grant_request 支持申请动态注册的非写 <packageId>_* 能力，拒绝写档位与未知实体', async () => {
    const { gate, registry } = setup()
    registry.bind('grant_request', (() => ({ confirmationId: 'conf_dyn_stub' })) as never)

    const validReq = await gate.execute({
      caller: client,
      capabilityId: 'grant_request',
      rawInput: {
        capabilities: [DYNAMIC_QUERY_ID],
        scope: { sessions: [SES_A], origins: [], entities: [ENTITY_SINGLE] },
        reason: '申请动态插件只读权限',
      },
    })
    expect(validReq.ok).toBe(true)

    const writeTierReq = await gate.execute({
      caller: client,
      capabilityId: 'grant_request',
      rawInput: {
        capabilities: [DYNAMIC_IMPORT_ID],
        scope: { sessions: [SES_A], origins: [], entities: [ENTITY_SINGLE] },
        reason: '试图申请 data.write 长期授权',
      },
    })
    expect(writeTierReq.ok).toBe(false)
    if (!writeTierReq.ok) expect(writeTierReq.error.code).toBe('INVALID_INPUT')

    const missingEntityReq = await gate.execute({
      caller: client,
      capabilityId: 'grant_request',
      rawInput: {
        capabilities: [DYNAMIC_QUERY_ID],
        scope: { sessions: [SES_A], origins: [], entities: ['workspace.shop:not_found'] },
        reason: '越界实体',
      },
    })
    expect(missingEntityReq.ok).toBe(false)
    if (!missingEntityReq.ok) expect(missingEntityReq.error.code).toBe('NOT_FOUND')
  })
})

describe('动态 data.write 能力的只读预检、确认卡消费与只读域保护', () => {
  it('预检摘要并入 details.precheck 与六要素，批准「仅这次」后以 confirmationId 重调执行一次', async () => {
    const { gate, confirmations, invoked } = setup({
      precheck: (input) => ({
        summary: `预检 ${String(input['batchId'])} 将撤销 2 个分片`,
        details: { entityRef: ENTITY_SINGLE },
      }),
    })
    const rawInput = { entityRef: ENTITY_SINGLE, batchId: 'batch_9', reason: '误导入' }
    const first = await gate.execute({
      caller: client,
      capabilityId: DYNAMIC_REVERT_ID,
      rawInput,
    })
    expect(first.ok).toBe(false)
    if (first.ok) throw new Error('未命中 Grant 的 data.write 必须出卡')
    expect(first.error.code).toBe('CONFIRMATION_REQUIRED')
    expect(first.error.details?.precheck).toMatchObject({ summary: '预检 batch_9 将撤销 2 个分片' })

    const confirmationId = first.error.details?.confirmationId
    if (typeof confirmationId !== 'string') throw new Error('缺确认卡 id')
    const record = confirmations.get(confirmationId)
    expect(record?.tier).toBe('data.write')
    expect(record?.targetJson).toContain(ENTITY_SINGLE)
    expect(record?.sixElementsJson).toContain('预检 batch_9 将撤销 2 个分片')

    // 批准「仅这次」并携带 confirmationId 消费
    confirmations.approve(confirmationId, 'once')
    const consumed = await gate.execute({
      caller: client,
      capabilityId: DYNAMIC_REVERT_ID,
      rawInput,
      confirmationId,
    })
    expect(consumed.ok).toBe(true)
    expect(invoked).toHaveLength(1)
    expect(invoked[0]?.id).toBe(DYNAMIC_REVERT_ID)
  })

  it('预检失败按真实错误返回（不出卡、不写孤儿 intent）；预检超时触发 signal.aborted', async () => {
    const failing = setup({
      precheck: () => {
        throw new Error('预检文件不可读')
      },
    })
    const failedRes = await failing.gate.execute({
      caller: client,
      capabilityId: DYNAMIC_IMPORT_ID,
      rawInput: { entityRef: ENTITY_SINGLE, sourceId: 'alpha-records', path: '/tmp/x.csv' },
    })
    expect(failedRes.ok).toBe(false)
    if (!failedRes.ok) expect(failedRes.error.code).toBe('STAGE_UNAVAILABLE')
    expect(failing.confirmations.listPending()).toHaveLength(0)
    expect(failing.audit.readAll().filter((line) => line.capability === DYNAMIC_IMPORT_ID)).toHaveLength(0)

    let seenSignal: AbortSignal | undefined
    const hanging = setup({
      precheckTimeoutMs: 20,
      precheck: (_input, context) => {
        seenSignal = context.signal
        return new Promise(() => undefined)
      },
    })
    const timeoutRes = await hanging.gate.execute({
      caller: client,
      capabilityId: DYNAMIC_IMPORT_ID,
      rawInput: { entityRef: ENTITY_SINGLE, path: '/tmp/订单.csv', sourceId: 'alpha-records' },
    })
    expect(timeoutRes.ok).toBe(false)
    if (!timeoutRes.ok) {
      expect(timeoutRes.error.code).toBe('STAGE_UNAVAILABLE')
      expect(timeoutRes.error.details?.['reason']).toBe('precheck_timeout')
    }
    expect(seenSignal?.aborted).toBe(true)
  })

  it('预检目标不匹配与 system.* 只读域写操作均被拦截；非 data.write 不触发预检', async () => {
    const mismatch = setup({
      precheck: () => ({ summary: '篡改目标', details: { entityRef: 'workspace.shop:other' } }),
    })
    const mismatchRes = await mismatch.gate.execute({
      caller: client,
      capabilityId: DYNAMIC_REVERT_ID,
      rawInput: { entityRef: ENTITY_SINGLE, batchId: 'batch_1', reason: '误导入' },
    })
    expect(mismatchRes.ok).toBe(false)
    if (!mismatchRes.ok) {
      expect(mismatchRes.error.code).toBe('INVALID_INPUT')
      expect(mismatchRes.error.details?.['reason']).toBe('precheck_target_mismatch')
    }

    const systemWriteRes = await mismatch.gate.execute({
      caller: human,
      capabilityId: DYNAMIC_REVERT_ID,
      rawInput: { entityRef: 'system.history', batchId: 'batch_1', reason: '越权写系统域' },
    })
    expect(systemWriteRes.ok).toBe(false)
    if (!systemWriteRes.ok) {
      expect(systemWriteRes.error.code).toBe('INVALID_INPUT')
      expect(systemWriteRes.error.details?.['reason']).toBe('read_only_domain')
    }

    let precheckCount = 0
    const nonWrite = setup({
      precheck: () => {
        precheckCount += 1
        return { summary: '不该触发' }
      },
    })
    nonWrite.grants.createFromRequest({
      clientId: CLIENT,
      capabilities: [DYNAMIC_QUERY_ID],
      sessions: [SES_A],
      origins: [],
      entities: [ENTITY_SINGLE],
      expiresAt: null,
    })
    const readRes = await nonWrite.gate.execute({
      caller: client,
      capabilityId: DYNAMIC_QUERY_ID,
      rawInput: { entityRef: ENTITY_SINGLE, dateRange: { from: '2026-07-01', to: '2026-07-02' } },
    })
    expect(readRes.ok).toBe(true)
    expect(precheckCount).toBe(0)
  })
})
