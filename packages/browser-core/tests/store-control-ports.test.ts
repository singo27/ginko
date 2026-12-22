/**
 * 控制面三端口（pairings / grants / confirmations）内存实现契约测试。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §3.1（三表 DDL 与语义）；
 * 端口定义：`src/core/store/types.ts`（`PairingStore` / `GrantStore` / `ConfirmationStore`）。
 * SQL 实现同语义测试见 `tests/adapters/sqlite-control-ports.test.ts`。
 *
 * 覆盖：三端口 CRUD / 排序 / 令牌哈希查询 / 撤销幂等 / expireConfirmations 只影响
 * pending + approved_once 并写 resolvedAt / pending 过滤 clientId / NOT_FOUND 语义 /
 * structuredClone 隔离 / 事务回滚覆盖新端口。
 *
 * 运行：`node node_modules/vitest/vitest.mjs run tests/control/store-control-ports.test.ts`
 */
import { describe, expect, it } from 'vitest'

import { GinkoError } from '../src/errors'
import type { ErrorCode } from '../src/errors'
import { MemoryBrowserStore } from '../src/store/memory-store'
import type { ConfirmationRecord, ConfirmationStatus, GrantRecord, PairingRecord } from '../src/store/types'

// ── 测试夹具 ──────────────────────────────────────────────────────────────

const NOW = 1_700_000_000_000

function makePairing(clientId: string, overrides: Partial<PairingRecord> = {}): PairingRecord {
  return {
    clientId,
    displayName: 'Claude Code',
    harnessKind: 'claude-code',
    tokenSha256: `sha256-${clientId}`,
    createdAt: NOW,
    lastSeenAt: null,
    revokedAt: null,
    ...overrides,
  }
}

function makeGrant(id: string, clientId: string, overrides: Partial<GrantRecord> = {}): GrantRecord {
  return {
    id,
    clientId,
    scopeJson: '{"sessions":[],"origins":[],"entities":[]}',
    capabilitiesJson: '["session_status","page_snapshot"]',
    constraintsJson: '{}',
    presence: 'none',
    expiresAt: null,
    source: 'template',
    createdAt: NOW,
    revokedAt: null,
    ...overrides,
  }
}

function makeConfirmation(
  id: string,
  clientId: string,
  overrides: Partial<ConfirmationRecord> = {},
): ConfirmationRecord {
  return {
    id,
    clientId,
    mode: 'tool_call',
    capability: 'page_act',
    tier: 'act',
    targetJson:
      '{"sessionId":"ses_aaaaaaaaaaaaaaaaaaaaaaaaaa","tabId":"tab_aaaaaaaaaaaaaaaaaaaaaaaaaa","leaseGen":1,"identityEpoch":0,"lendGen":0}',
    paramsHash: `hash-${id}`,
    frozenParamsJson: '{"text":"[REDACTED]","hmac":"hmac-x"}',
    paramsRedactedJson: '{"text":"[REDACTED]"}',
    sixElementsJson: '{"action":"click","value":"[REDACTED]"}',
    status: 'pending',
    resultingGrantId: null,
    createdAt: NOW,
    expiresAt: NOW + 60_000,
    consumedAt: null,
    resolvedAt: null,
    originAuditId: `aud_${id}`,
    ...overrides,
  }
}

/** 捕获并断言抛出的是指定错误码的 `GinkoError`。 */
function expectGinkoError(run: () => void, code: ErrorCode): GinkoError {
  try {
    run()
  } catch (error) {
    if (!(error instanceof GinkoError)) throw error
    expect(error.code).toBe(code)
    return error
  }
  throw new Error(`预期抛出 GinkoError(${code})，实际未抛错`)
}

/** 与 SQLite BINARY 排序一致的文本比较（测试 id 均为 ASCII）。 */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

// ── 配对 ──────────────────────────────────────────────────────────────────

describe('MemoryBrowserStore：配对端口', () => {
  it('插入 / 读取 / 按令牌哈希查询 / 排序（createdAt 升序，同时间 clientId 升序）', () => {
    const store = new MemoryBrowserStore()
    const late = makePairing('harness:z', { createdAt: 300 })
    const early = makePairing('harness:b', { createdAt: 100 })
    const tie = makePairing('harness:a', { createdAt: 300 })
    for (const record of [late, early, tie]) store.insertPairing(record)

    expect(store.getPairing('harness:b')).toEqual(early)
    expect(store.getPairing('harness:missing')).toBeNull()
    expect(store.getPairingByTokenHash('sha256-harness:z')).toEqual(late)
    expect(store.getPairingByTokenHash('sha256-missing')).toBeNull()
    expect(store.listPairings()).toEqual(
      [late, early, tie].sort(
        (left, right) => left.createdAt - right.createdAt || compareText(left.clientId, right.clientId),
      ),
    )
  })

  it('clientId 主键与 tokenSha256 唯一索引冲突映射 INVALID_INPUT；返回值为深拷贝', () => {
    const store = new MemoryBrowserStore()
    const pairing = makePairing('harness:a')
    store.insertPairing(pairing)
    expectGinkoError(() => store.insertPairing(makePairing('harness:a')), 'INVALID_INPUT')
    expectGinkoError(
      () => store.insertPairing(makePairing('harness:b', { tokenSha256: pairing.tokenSha256 })),
      'INVALID_INPUT',
    )
    expect(store.listPairings()).toHaveLength(1)

    // structuredClone：外部改返回值不得影响库内状态
    const returned = store.getPairing('harness:a')
    expect(returned).not.toBeNull()
    if (returned) returned.displayName = '被改坏的名字'
    expect(store.getPairing('harness:a')?.displayName).toBe('Claude Code')
    const listed = store.listPairings()
    for (const record of listed) record.displayName = '另一个坏名字'
    expect(store.getPairing('harness:a')?.displayName).toBe('Claude Code')
  })

  it('markPairingSeen 更新 lastSeenAt；缺失配对 NOT_FOUND', () => {
    const store = new MemoryBrowserStore()
    const pairing = makePairing('harness:a')
    store.insertPairing(pairing)
    store.markPairingSeen('harness:a', NOW + 5_000)
    expect(store.getPairing('harness:a')).toEqual({ ...pairing, lastSeenAt: NOW + 5_000 })
    expectGinkoError(() => store.markPairingSeen('harness:missing', 1), 'NOT_FOUND')
  })

  it('revokePairing 幂等：重复撤销不抛错且保留首次 revokedAt；缺失配对 NOT_FOUND', () => {
    const store = new MemoryBrowserStore()
    const pairing = makePairing('harness:a')
    store.insertPairing(pairing)
    store.revokePairing('harness:a', NOW + 1_000)
    store.revokePairing('harness:a', NOW + 2_000)
    expect(store.getPairing('harness:a')).toEqual({ ...pairing, revokedAt: NOW + 1_000 })
    expectGinkoError(() => store.revokePairing('harness:missing', 1), 'NOT_FOUND')
  })

  it('deletePairing：仅允许已吊销配对，同步清理关联 grants；未吊销 INVALID_INPUT、缺失 NOT_FOUND', () => {
    const store = new MemoryBrowserStore()
    const pairing = makePairing('harness:a')
    store.insertPairing(pairing)
    store.insertGrant(makeGrant('grant_a1', 'harness:a'))
    expectGinkoError(() => store.deletePairing('harness:a'), 'INVALID_INPUT')
    expectGinkoError(() => store.deletePairing('harness:missing'), 'NOT_FOUND')

    store.revokePairing('harness:a', NOW + 1_000)
    store.deletePairing('harness:a')
    expect(store.getPairing('harness:a')).toBeNull()
    expect(store.listGrants('harness:a')).toEqual([])
  })
})

// ── 授权 ──────────────────────────────────────────────────────────────────

describe('MemoryBrowserStore：授权端口', () => {
  it('插入 / 读取 / listGrants 全量与 clientId 过滤、createdAt 升序', () => {
    const store = new MemoryBrowserStore()
    const aLate = makeGrant('grant_a2', 'client-a', { createdAt: 300 })
    const aEarly = makeGrant('grant_a1', 'client-a', { createdAt: 100 })
    const bOnly = makeGrant('grant_b1', 'client-b', { createdAt: 200 })
    for (const record of [aLate, aEarly, bOnly]) store.insertGrant(record)

    expect(store.getGrant('grant_a1')).toEqual(aEarly)
    expect(store.getGrant('grant_missing')).toBeNull()
    expect(store.listGrants().map((record) => record.id)).toEqual(['grant_a1', 'grant_b1', 'grant_a2'])
    expect(store.listGrants('client-a').map((record) => record.id)).toEqual(['grant_a1', 'grant_a2'])
    expect(store.listGrants('client-c')).toEqual([])
  })

  it('id 主键冲突映射 INVALID_INPUT；JSON 文本列原样存取（不解析重排）', () => {
    const store = new MemoryBrowserStore()
    // 故意使用非规范 JSON 文本（键序 / 空白均不规整），验证写入即读出、不经 parse 重排
    const scopeJson = '{ "origins" : [ "https://*.portal-alpha.com" ], "sessions":[], "entities":[] }'
    const record = makeGrant('grant_1', 'client-a', {
      scopeJson,
      capabilitiesJson: '["page_act", "session_status"]',
      constraintsJson: '{}',
    })
    store.insertGrant(record)
    expect(store.getGrant('grant_1')).toEqual(record)
    expect(store.getGrant('grant_1')?.scopeJson).toBe(scopeJson)
    expectGinkoError(() => store.insertGrant(makeGrant('grant_1', 'client-b')), 'INVALID_INPUT')
  })

  it('revokeGrant 幂等保留首次 revokedAt；缺失授权 NOT_FOUND', () => {
    const store = new MemoryBrowserStore()
    const grant = makeGrant('grant_1', 'client-a')
    store.insertGrant(grant)
    store.revokeGrant('grant_1', NOW + 1_000)
    store.revokeGrant('grant_1', NOW + 2_000)
    expect(store.getGrant('grant_1')).toEqual({ ...grant, revokedAt: NOW + 1_000 })
    expectGinkoError(() => store.revokeGrant('grant_missing', 1), 'NOT_FOUND')
  })

  it('listGrantsForValidation 返回全部授权（含已撤销），按 createdAt 升序', () => {
    const store = new MemoryBrowserStore()
    const older = makeGrant('grant_1', 'client-a', { createdAt: 100, revokedAt: 200 })
    const newer = makeGrant('grant_2', 'client-b', { createdAt: 300 })
    store.insertGrant(newer)
    store.insertGrant(older)
    expect(store.listGrantsForValidation()).toEqual([older, newer])
    expect(store.listGrantsForValidation()).toEqual(store.listGrants())
  })
})

// ── 确认卡 ────────────────────────────────────────────────────────────────

const NON_PENDING_STATUSES: readonly ConfirmationStatus[] = [
  'consuming',
  'consumed',
  'approved_grant',
  'rejected',
  'expired',
  'superseded',
]

describe('MemoryBrowserStore：确认卡端口', () => {
  it('插入 / 读取往返；重复 id 映射 INVALID_INPUT', () => {
    const store = new MemoryBrowserStore()
    const record = makeConfirmation('conf_1', 'client-a')
    store.insertConfirmation(record)
    expect(store.getConfirmation('conf_1')).toEqual(record)
    expect(store.getConfirmation('conf_missing')).toBeNull()
    expectGinkoError(() => store.insertConfirmation(record), 'INVALID_INPUT')
  })

  it('listPendingConfirmations 只含 pending/approved_once，按 createdAt 升序', () => {
    const store = new MemoryBrowserStore()
    const pendingLate = makeConfirmation('conf_pending_late', 'client-a', { createdAt: 300 })
    const approvedOnce = makeConfirmation('conf_approved_once', 'client-a', {
      status: 'approved_once',
      createdAt: 200,
    })
    const pendingEarly = makeConfirmation('conf_pending_early', 'client-a', { createdAt: 100 })
    store.insertConfirmation(pendingLate)
    store.insertConfirmation(approvedOnce)
    store.insertConfirmation(pendingEarly)
    for (const [index, status] of NON_PENDING_STATUSES.entries()) {
      store.insertConfirmation(makeConfirmation(`conf_${status}`, 'client-a', { status, createdAt: 400 + index }))
    }
    expect(store.listPendingConfirmations().map((record) => record.id)).toEqual([
      'conf_pending_early',
      'conf_approved_once',
      'conf_pending_late',
    ])
  })

  it('listPendingConfirmations 支持 clientId 过滤；不传 clientId 为全局收件箱', () => {
    const store = new MemoryBrowserStore()
    const a1 = makeConfirmation('conf_a1', 'client-a', { createdAt: 100 })
    const a2 = makeConfirmation('conf_a2', 'client-a', { createdAt: 300, status: 'approved_once' })
    const b1 = makeConfirmation('conf_b1', 'client-b', { createdAt: 200 })
    for (const record of [a1, a2, b1]) store.insertConfirmation(record)
    expect(store.listPendingConfirmations('client-a').map((record) => record.id)).toEqual(['conf_a1', 'conf_a2'])
    expect(store.listPendingConfirmations('client-b').map((record) => record.id)).toEqual(['conf_b1'])
    expect(store.listPendingConfirmations('client-missing')).toEqual([])
    expect(store.listPendingConfirmations().map((record) => record.id)).toEqual(['conf_a1', 'conf_b1', 'conf_a2'])
  })

  it('updateConfirmation 整行更新；缺失卡 NOT_FOUND', () => {
    const store = new MemoryBrowserStore()
    const record = makeConfirmation('conf_1', 'client-a')
    store.insertConfirmation(record)
    const resolved: ConfirmationRecord = {
      ...record,
      status: 'consumed',
      resultingGrantId: 'grant_9',
      consumedAt: NOW + 500,
      resolvedAt: NOW + 500,
    }
    store.updateConfirmation(resolved)
    expect(store.getConfirmation('conf_1')).toEqual(resolved)
    expect(store.listPendingConfirmations()).toEqual([])

    expectGinkoError(() => store.updateConfirmation(makeConfirmation('conf_missing', 'client-a')), 'NOT_FOUND')
  })

  it('expireConfirmations 只把 pending/approved_once 置 expired 并写 resolvedAt，返回影响条数', () => {
    const store = new MemoryBrowserStore()
    const pending = makeConfirmation('conf_pending', 'client-a', { createdAt: 100 })
    const approvedOnce = makeConfirmation('conf_approved_once', 'client-b', {
      status: 'approved_once',
      createdAt: 200,
    })
    const consuming = makeConfirmation('conf_consuming', 'client-a', {
      status: 'consuming',
      createdAt: 300,
    })
    const consumed = makeConfirmation('conf_consumed', 'client-a', {
      status: 'consumed',
      consumedAt: NOW + 100,
      resolvedAt: NOW + 100,
      createdAt: 400,
    })
    const rejected = makeConfirmation('conf_rejected', 'client-a', {
      status: 'rejected',
      resolvedAt: NOW + 50,
      createdAt: 500,
    })
    store.insertConfirmation(pending)
    store.insertConfirmation(approvedOnce)
    for (const record of [consuming, consumed, rejected]) store.insertConfirmation(record)

    const expiredAt = NOW + 10_000
    expect(store.expireConfirmations(expiredAt)).toBe(2)
    expect(store.getConfirmation('conf_pending')).toEqual({
      ...pending,
      status: 'expired',
      resolvedAt: expiredAt,
    })
    expect(store.getConfirmation('conf_approved_once')).toEqual({
      ...approvedOnce,
      status: 'expired',
      resolvedAt: expiredAt,
    })
    // 非待决状态原样保留（含各自的 resolvedAt / consumedAt）
    expect(store.getConfirmation('conf_consuming')).toEqual(consuming)
    expect(store.getConfirmation('conf_consumed')).toEqual(consumed)
    expect(store.getConfirmation('conf_rejected')).toEqual(rejected)
    expect(store.listPendingConfirmations()).toEqual([])

    // 第二次调用没有可过期行：返回 0 且不覆盖首次 resolvedAt
    expect(store.expireConfirmations(NOW + 20_000)).toBe(0)
    expect(store.getConfirmation('conf_pending')?.resolvedAt).toBe(expiredAt)
  })
})

// ── 事务回滚覆盖新端口 ────────────────────────────────────────────────────

describe('MemoryBrowserStore：控制面端口参与事务回滚', () => {
  it('事务抛错后配对 / 授权 / 确认卡恢复到进入前快照；正常提交保留', () => {
    const store = new MemoryBrowserStore()
    const existingPairing = makePairing('harness:kept')
    store.insertPairing(existingPairing)

    expect(() =>
      store.transaction(() => {
        store.insertPairing(makePairing('harness:rolled-back'))
        store.insertGrant(makeGrant('grant_rolled_back', 'harness:kept'))
        store.insertConfirmation(makeConfirmation('conf_rolled_back', 'harness:kept'))
        store.expireConfirmations(NOW + 1)
        throw new Error('boom')
      }),
    ).toThrow('boom')

    expect(store.listPairings()).toEqual([existingPairing])
    expect(store.listGrants()).toEqual([])
    expect(store.listPendingConfirmations()).toEqual([])

    store.transaction(() => {
      store.insertGrant(makeGrant('grant_committed', 'harness:kept'))
      store.insertConfirmation(makeConfirmation('conf_committed', 'harness:kept'))
    })
    expect(store.listGrants().map((record) => record.id)).toEqual(['grant_committed'])
    expect(store.listPendingConfirmations().map((record) => record.id)).toEqual(['conf_committed'])
  })
})
