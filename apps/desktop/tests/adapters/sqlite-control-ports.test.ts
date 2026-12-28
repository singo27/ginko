/**
 * 控制面三端口（pairings / grants / confirmations）SQLite 实现契约测试。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §3.1（三表 DDL 与语义）；
 * 端口定义：`src/core/store/types.ts`；内存实现同语义测试见
 * `tests/control/store-control-ports.test.ts`。
 *
 * 覆盖：三端口 CRUD / 排序 / token_sha256 唯一索引查询与冲突 / 撤销幂等 /
 * expireConfirmations 单条 UPDATE 语义 / pending 过滤 clientId / NOT_FOUND 语义 /
 * 约束（PK、UNIQUE、FK）→ INVALID_INPUT / JSON 文本列原样存取 / 关闭重开续读 /
 * 与 MemoryBrowserStore 语义对齐。
 *
 * 运行：`node node_modules/vitest/vitest.mjs run tests/adapters/sqlite-control-ports.test.ts`
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SqliteBrowserStore } from '../../src/adapters/sqlite-store'
import { GinkoError } from '@ginko/browser-core'
import type { ErrorCode } from '@ginko/browser-core'
import { MemoryBrowserStore } from '@ginko/browser-core'
import type {
  BrowserStore,
  ConfirmationRecord,
  ConfirmationStatus,
  GrantRecord,
  PairingRecord,
} from '@ginko/browser-core'

// ── 测试夹具 ──────────────────────────────────────────────────────────────

const NOW = 1_700_000_000_000

let tempDir = ''
let dbPath = ''
const openedStores: SqliteBrowserStore[] = []

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ginko-sqlite-control-ports-'))
  dbPath = join(tempDir, 'browser.db')
})

afterEach(() => {
  for (const store of openedStores.splice(0)) store.close()
  rmSync(tempDir, { recursive: true, force: true })
})

/** 打开并登记一个 Store（afterEach 统一关闭；重复 close 幂等）。 */
function newStore(): SqliteBrowserStore {
  const store = new SqliteBrowserStore({ dbPath, now: NOW })
  openedStores.push(store)
  return store
}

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

/** 与内存实现一致的文本比较（测试 id 均为 ASCII，等价于 SQLite BINARY 排序）。 */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** 直接读库断言原始列（验证 snake_case 列名与单条 UPDATE 的落库结果）。 */
function withRawDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

// ── 配对 ──────────────────────────────────────────────────────────────────

describe('SqliteBrowserStore：配对端口', () => {
  it('插入 / 读取 / token_sha256 查询 / 排序（created_at 升序，同时间 client_id 升序）', () => {
    const store = newStore()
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
    // DDL 列名 / 可空列落库形态
    expect(
      withRawDb((db) =>
        db
          .prepare('SELECT client_id, token_sha256, last_seen_at, revoked_at FROM pairings WHERE client_id = ?')
          .get('harness:b'),
      ),
    ).toEqual({
      client_id: 'harness:b',
      token_sha256: 'sha256-harness:b',
      last_seen_at: null,
      revoked_at: null,
    })
  })

  it('client_id 主键与 token_sha256 唯一索引冲突映射 INVALID_INPUT', () => {
    const store = newStore()
    const pairing = makePairing('harness:a')
    store.insertPairing(pairing)
    expectGinkoError(() => store.insertPairing(makePairing('harness:a')), 'INVALID_INPUT')
    expectGinkoError(
      () => store.insertPairing(makePairing('harness:b', { tokenSha256: pairing.tokenSha256 })),
      'INVALID_INPUT',
    )
    expect(store.listPairings()).toHaveLength(1)
  })

  it('markPairingSeen 更新 last_seen_at；缺失配对 NOT_FOUND', () => {
    const store = newStore()
    const pairing = makePairing('harness:a')
    store.insertPairing(pairing)
    store.markPairingSeen('harness:a', NOW + 5_000)
    expect(store.getPairing('harness:a')).toEqual({ ...pairing, lastSeenAt: NOW + 5_000 })
    // 相同值重复写入不应被误判为「行不存在」
    store.markPairingSeen('harness:a', NOW + 5_000)
    expectGinkoError(() => store.markPairingSeen('harness:missing', 1), 'NOT_FOUND')
  })

  it('revokePairing 幂等：重复撤销不抛错且保留首次 revoked_at；缺失配对 NOT_FOUND', () => {
    const store = newStore()
    const pairing = makePairing('harness:a')
    store.insertPairing(pairing)
    store.revokePairing('harness:a', NOW + 1_000)
    store.revokePairing('harness:a', NOW + 2_000)
    expect(store.getPairing('harness:a')).toEqual({ ...pairing, revokedAt: NOW + 1_000 })
    expect(
      withRawDb((db) => db.prepare('SELECT revoked_at FROM pairings WHERE client_id = ?').get('harness:a')),
    ).toEqual({ revoked_at: NOW + 1_000 })
    expectGinkoError(() => store.revokePairing('harness:missing', 1), 'NOT_FOUND')
  })

  it('deletePairing：仅允许已吊销配对，事务内同步清理关联 grants 解除外键约束', () => {
    const store = newStore()
    store.insertPairing(makePairing('harness:a'))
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

describe('SqliteBrowserStore：授权端口', () => {
  it('插入 / 读取 / listGrants 全量与 clientId 过滤、created_at 升序；JSON 文本原样存取', () => {
    const store = newStore()
    for (const record of [makePairing('client-a'), makePairing('client-b')]) {
      store.insertPairing(record)
    }
    // 故意使用非规范 JSON 文本（键序 / 空白均不规整），验证原样存取、不经 parse 重排
    const scopeJson = '{ "origins" : [ "https://*.portal-alpha.com" ], "sessions":[], "entities":[] }'
    const aLate = makeGrant('grant_a2', 'client-a', { createdAt: 300 })
    const aEarly = makeGrant('grant_a1', 'client-a', { createdAt: 100, scopeJson })
    const bOnly = makeGrant('grant_b1', 'client-b', { createdAt: 200 })
    for (const record of [aLate, aEarly, bOnly]) store.insertGrant(record)

    expect(store.getGrant('grant_a1')).toEqual(aEarly)
    expect(store.getGrant('grant_a1')?.scopeJson).toBe(scopeJson)
    expect(store.getGrant('grant_missing')).toBeNull()
    expect(store.listGrants().map((record) => record.id)).toEqual(['grant_a1', 'grant_b1', 'grant_a2'])
    expect(store.listGrants('client-a').map((record) => record.id)).toEqual(['grant_a1', 'grant_a2'])
    expect(store.listGrants('client-c')).toEqual([])
    expect(withRawDb((db) => db.prepare('SELECT scope_json FROM grants WHERE id = ?').get('grant_a1'))).toEqual({
      scope_json: scopeJson,
    })
  })

  it('主键冲突与「未配对 client」的 FK 冲突均映射 INVALID_INPUT', () => {
    const store = newStore()
    store.insertPairing(makePairing('client-a'))
    store.insertGrant(makeGrant('grant_1', 'client-a'))
    expectGinkoError(() => store.insertGrant(makeGrant('grant_1', 'client-a')), 'INVALID_INPUT')
    // grants.client_id REFERENCES pairings(client_id)，foreign_keys=ON
    expectGinkoError(() => store.insertGrant(makeGrant('grant_ghost', 'client-ghost')), 'INVALID_INPUT')
    expect(store.listGrants().map((record) => record.id)).toEqual(['grant_1'])
  })

  it('revokeGrant 幂等保留首次 revokedAt；缺失授权 NOT_FOUND', () => {
    const store = newStore()
    store.insertPairing(makePairing('client-a'))
    const grant = makeGrant('grant_1', 'client-a')
    store.insertGrant(grant)
    store.revokeGrant('grant_1', NOW + 1_000)
    store.revokeGrant('grant_1', NOW + 2_000)
    expect(store.getGrant('grant_1')).toEqual({ ...grant, revokedAt: NOW + 1_000 })
    expectGinkoError(() => store.revokeGrant('grant_missing', 1), 'NOT_FOUND')
  })

  it('listGrantsForValidation 返回全部授权（含已撤销），按 createdAt 升序', () => {
    const store = newStore()
    store.insertPairing(makePairing('client-a'))
    store.insertPairing(makePairing('client-b'))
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

describe('SqliteBrowserStore：确认卡端口', () => {
  it('插入 / 读取全字段往返；重复 id 映射 INVALID_INPUT', () => {
    const store = newStore()
    const gateRequest = makeConfirmation('conf_gate', 'client-a', {
      mode: 'gate_request',
      capability: 'endpoint:alpha-shop.order.write',
      tier: 'platform.write',
      resultingGrantId: null,
      expiresAt: NOW + 60_000,
    })
    store.insertConfirmation(gateRequest)
    expect(store.getConfirmation('conf_gate')).toEqual(gateRequest)
    expect(store.getConfirmation('conf_missing')).toBeNull()
    expectGinkoError(() => store.insertConfirmation(gateRequest), 'INVALID_INPUT')
    // 状态 / 模式落入唯一 SQLite 审批表 approvals（category='confirmation'）
    expect(
      withRawDb((db) =>
        db
          .prepare(
            "SELECT category, kind, status, expires_at, consumed_at, resolved_at FROM approvals WHERE id = ? AND category = 'confirmation'",
          )
          .get('conf_gate'),
      ),
    ).toEqual({
      category: 'confirmation',
      kind: 'gate_request',
      status: 'pending',
      expires_at: NOW + 60_000,
      consumed_at: null,
      resolved_at: null,
    })
  })

  it('listPendingConfirmations 只含 pending/approved_once，按 created_at 升序', () => {
    const store = newStore()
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
    const store = newStore()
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
    const store = newStore()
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
    // 整行相同内容再更新一次不应被 changes=0 误判为 NOT_FOUND
    store.updateConfirmation(resolved)
    expectGinkoError(() => store.updateConfirmation(makeConfirmation('conf_missing', 'client-a')), 'NOT_FOUND')
  })

  it('expireConfirmations 单条 UPDATE 只影响 pending/approved_once 并写 resolved_at，返回影响条数', () => {
    const store = newStore()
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
    // 单条 UPDATE 的落库结果：expired 行走 resolved_at，其他行未被改写
    expect(
      withRawDb((db) =>
        db
          .prepare(
            "SELECT id, status, resolved_at FROM approvals WHERE category = 'confirmation' AND status = ? ORDER BY id ASC",
          )
          .all('expired'),
      ),
    ).toEqual([
      { id: 'conf_approved_once', status: 'expired', resolved_at: expiredAt },
      { id: 'conf_pending', status: 'expired', resolved_at: expiredAt },
    ])
    expect(
      withRawDb((db) =>
        db.prepare("SELECT resolved_at FROM approvals WHERE category = 'confirmation' AND id = ?").get('conf_rejected'),
      ),
    ).toEqual({ resolved_at: NOW + 50 })

    // 第二次调用没有可过期行：返回 0 且不覆盖首次 resolved_at
    expect(store.expireConfirmations(NOW + 20_000)).toBe(0)
    expect(store.getConfirmation('conf_pending')?.resolvedAt).toBe(expiredAt)
  })
})

// ── 关闭重开续读 ──────────────────────────────────────────────────────────

describe('SqliteBrowserStore：控制面数据关闭重开续读', () => {
  it('close 后重新打开同一 dbPath，配对 / 授权 / 确认卡全字段读回一致', () => {
    const store = newStore()
    const pairings: PairingRecord[] = [
      makePairing('client-a', { lastSeenAt: NOW + 10 }),
      makePairing('client-b', { harnessKind: 'codex', revokedAt: NOW + 20 }),
    ]
    for (const record of pairings) store.insertPairing(record)

    const grants: GrantRecord[] = [
      makeGrant('grant_1', 'client-a', { expiresAt: NOW + 90_000, source: 'wizard' }),
      makeGrant('grant_2', 'client-b', { presence: 'watch', revokedAt: NOW + 30 }),
    ]
    for (const record of grants) store.insertGrant(record)

    const confirmations: ConfirmationRecord[] = [
      makeConfirmation('conf_pending', 'client-a', { createdAt: 100 }),
      makeConfirmation('conf_consumed', 'client-b', {
        status: 'consumed',
        consumedAt: NOW + 40,
        resolvedAt: NOW + 40,
        resultingGrantId: 'grant_1',
      }),
    ]
    for (const record of confirmations) store.insertConfirmation(record)
    expect(store.expireConfirmations(NOW + 50)).toBe(1)

    const expectedPairings = store.listPairings()
    const expectedGrants = store.listGrants()
    const expectedConfirmations = [store.getConfirmation('conf_pending'), store.getConfirmation('conf_consumed')]
    store.close()

    const reopened = newStore()
    expect(reopened.listPairings()).toEqual(expectedPairings)
    expect(reopened.listGrants()).toEqual(expectedGrants)
    expect(reopened.listGrantsForValidation()).toEqual(expectedGrants)
    expect(reopened.getConfirmation('conf_pending')).toEqual(expectedConfirmations[0])
    expect(reopened.getConfirmation('conf_consumed')).toEqual(expectedConfirmations[1])
    expect(reopened.listPendingConfirmations()).toEqual([])
    expect(reopened.getPairingByTokenHash('sha256-client-a')).toEqual(pairings[0])
  })
})

// ── 与内存实现语义对齐 ────────────────────────────────────────────────────

/** 同一操作序列（固定 id / 时间戳，避免随机值造成假差异）。 */
function exerciseControlPorts(store: BrowserStore): void {
  for (const record of [
    makePairing('client-a', { createdAt: 200 }),
    makePairing('client-b', { createdAt: 200 }),
    makePairing('client-c', { createdAt: 300, harnessKind: 'codex' }),
  ]) {
    store.insertPairing(record)
  }
  store.markPairingSeen('client-a', 250)
  store.revokePairing('client-c', 350)
  store.revokePairing('client-c', 360)

  for (const record of [
    makeGrant('grant_a1', 'client-a', { createdAt: 100 }),
    makeGrant('grant_b1', 'client-b', { createdAt: 150, source: 'wizard' }),
    makeGrant('grant_a2', 'client-a', { createdAt: 300, revokedAt: 400 }),
    makeGrant('grant_a3', 'client-a', { createdAt: 300 }),
  ]) {
    store.insertGrant(record)
  }
  store.revokeGrant('grant_a1', 500)
  store.revokeGrant('grant_a1', 600)

  for (const record of [
    makeConfirmation('conf_a1', 'client-a', { createdAt: 100 }),
    makeConfirmation('conf_b1', 'client-b', { createdAt: 150, status: 'approved_once' }),
    makeConfirmation('conf_a2', 'client-a', { createdAt: 200, status: 'consumed' }),
    makeConfirmation('conf_a3', 'client-a', { createdAt: 250, status: 'rejected' }),
  ]) {
    store.insertConfirmation(record)
  }
  store.updateConfirmation(makeConfirmation('conf_b1', 'client-b', { createdAt: 150, status: 'consuming' }))
  store.expireConfirmations(700)
}

/** 两个实现的可观察状态（字段级一致）。 */
function collectControlPortsState(store: BrowserStore): unknown {
  return {
    pairings: store.listPairings(),
    pairingsByHash: ['sha256-client-a', 'sha256-client-c', 'sha256-missing'].map((hash) =>
      store.getPairingByTokenHash(hash),
    ),
    pairingById: ['client-a', 'client-b', 'missing'].map((clientId) => store.getPairing(clientId)),
    grants: store.listGrants(),
    grantsA: store.listGrants('client-a'),
    grantsC: store.listGrants('client-c'),
    grantsForValidation: store.listGrantsForValidation(),
    grantById: ['grant_a1', 'grant_a3', 'missing'].map((grantId) => store.getGrant(grantId)),
    pending: store.listPendingConfirmations(),
    pendingA: store.listPendingConfirmations('client-a'),
    pendingB: store.listPendingConfirmations('client-b'),
    confirmationById: ['conf_a1', 'conf_a2', 'conf_a3', 'conf_b1', 'missing'].map((id) => store.getConfirmation(id)),
  }
}

describe('控制面端口：两个实现语义对齐', () => {
  it('同一操作序列下 MemoryBrowserStore 与 SqliteBrowserStore 可观察状态逐字段一致', () => {
    const memory = new MemoryBrowserStore()
    const sqlite = newStore()
    exerciseControlPorts(memory)
    exerciseControlPorts(sqlite)
    expect(collectControlPortsState(sqlite)).toEqual(collectControlPortsState(memory))
  })
})

describe('SqliteBrowserStore：consuming 卡启动恢复', () => {
  it('expireConsumingConfirmations 只收口 consuming，且不误伤 pending', () => {
    const store = newStore()
    const consuming = makeConfirmation('conf_consuming', 'client-a', { status: 'consuming', createdAt: 100 })
    const pending = makeConfirmation('conf_pending', 'client-a', { createdAt: 200 })
    store.insertConfirmation(consuming)
    store.insertConfirmation(pending)
    expect(store.expireConsumingConfirmations(NOW + 10)).toBe(1)
    expect(store.getConfirmation('conf_consuming')).toMatchObject({ status: 'expired', resolvedAt: NOW + 10 })
    expect(store.getConfirmation('conf_pending')?.status).toBe('pending')
    expect(store.expireConsumingConfirmations(NOW + 20)).toBe(0)
  })

  it('启动自动迁移旧版点分能力名（tab.open / page.screenshot）为下划线，同时保留 plugin:*:read 与档位名', () => {
    const store = newStore()
    store.insertPairing(makePairing('client-legacy'))
    store.insertGrant(
      makeGrant('grant_legacy', 'client-legacy', {
        capabilitiesJson: JSON.stringify(['tab.open', 'tab_open', 'page.screenshot', 'plugin:*:read', 'endpoint:a.b']),
      }),
    )
    store.insertConfirmation(
      makeConfirmation('conf_legacy', 'client-legacy', {
        capability: 'tab.open',
      }),
    )
    store.insertConfirmation(
      makeConfirmation('conf_gate', 'client-legacy', {
        mode: 'gate_request',
        capability: 'platform.write',
      }),
    )
    store.close()

    const reopened = newStore()
    expect(reopened.getGrant('grant_legacy')?.capabilitiesJson).toBe(
      JSON.stringify(['tab_open', 'page_screenshot', 'plugin:*:read', 'endpoint:a.b']),
    )
    expect(reopened.getConfirmation('conf_legacy')?.capability).toBe('tab_open')
    expect(reopened.getConfirmation('conf_gate')?.capability).toBe('platform.write')
  })
})
