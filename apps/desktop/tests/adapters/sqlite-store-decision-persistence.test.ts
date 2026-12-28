/**
 * `DecisionService` + `SqliteBrowserStore` 跨重启持久化与 I19 对账单测：
 * - 创建、呈现绑定/解绑、解析/取消/取代全生命周期实时落盘到 `browser.db`；
 * - 正常停机（`expireAll('app_exit')`）保留无内存闭包的未过期安全类决定，跨重启恢复进全局收件箱（`presentation: null`）并继承剩余 TTL；
 * - 进程崩溃重启时：已逾期 `pending` 决定置 `expired`；绑定内存 `continuation` 的孤儿 `pending` 决定按 `I19` 置 `expired`（`reason: 'restart_orphaned'`）并闭合原 `intentAuditId`；
 * - 历史 `browser.db`（v10 -> v11）平滑迁移，重启后对已过期/已消费决定再次 `resolve` 返回精确 `CONFIRMATION_EXPIRED` / `CONFIRMATION_ALREADY_CONSUMED`。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { GinkoError, ManualClock, SCHEMA_VERSION, statementsForVersion } from '@ginko/browser-core'
import { AuditLog } from '@ginko/control-plane'
import { SqliteBrowserStore } from '../../src/adapters/sqlite-store'
import { DecisionService } from '@ginko/control-plane'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-dec-persist-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('DecisionService + SqliteBrowserStore 跨重启持久化与 I19 对账', () => {
  it('未逾期安全类决定跨正常退出/重启恢复进收件箱并可解析；已解析与已过期决定重启后保持精确 CAS 错误码', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'browser.db')
    const auditDir = join(dir, 'audit')
    const clock1 = new ManualClock(10_000)
    const store1 = new SqliteBrowserStore({ dbPath, now: 10_000 })
    const audit1 = new AuditLog({ dir: auditDir, clock: clock1, installId: 'inst_test_1' })
    const service1 = new DecisionService({ clock: clock1, store: store1, audit: audit1 })

    // 1) 创建一个无内存 continuation 的安全类待决决定（模拟已绑定某窗口浮层）
    const surviving = service1.create(
      {
        kind: 'security',
        title: '跨重启保留的安全确认',
        message: '请确认是否放行高风险导出',
        actions: [
          { id: 'approve', label: '批准', tone: 'primary' },
          { id: 'reject', label: '拒绝', tone: 'danger', isDefault: true },
        ],
        timeoutMs: 60_000,
        scope: { sessionId: 'ses_alpha', windowId: 'win_old' },
      },
      undefined,
      { capability: 'pkg_trial', tier: 'human-only', intentAuditId: 'aud_origin_surviving' },
    )
    service1.bindPresentation(surviving.decisionId, 'win_old', 'surf_old')

    // 2) 创建一个在重启前已人工解析的决定
    const alreadyResolved = service1.create({
      kind: 'grant',
      title: '重启前已批准',
      actions: [{ id: 'ok', label: '确定' }],
      timeoutMs: 60_000,
    })
    service1.resolve(alreadyResolved.decisionId, 'ok')

    // 3) 模拟正常退出（shutdown.ts -> expireAll('app_exit')）并关闭数据库
    service1.expireAll('app_exit')
    audit1.close()
    store1.close()

    // 4) 第二次进程启动（前进 15s，仍在 60s TTL 内）
    const clock2 = new ManualClock(25_000)
    const store2 = new SqliteBrowserStore({ dbPath, now: 25_000 })
    const audit2 = new AuditLog({ dir: auditDir, clock: clock2, installId: 'inst_test_1' })
    const service2 = new DecisionService({ clock: clock2, store: store2, audit: audit2 })

    // 未逾期安全决定已恢复，且旧窗口 presentation 自动解绑为 null 以便出现在全局收件箱
    const rehydrated = service2.get(surviving.decisionId)
    expect(rehydrated).not.toBeNull()
    expect(rehydrated?.state).toBe('pending')
    expect(rehydrated?.presentation).toBeNull()
    expect(service2.listPending().map((d) => d.decisionId)).toEqual([surviving.decisionId])
    expect(service2.getTraceId(surviving.decisionId)).toBe(surviving.cause.traceId)

    // 重启后用户在收件箱完成解析 → 落盘并写入携带原 originAuditId 的终态审计
    const resolution = service2.resolve(surviving.decisionId, 'approve')
    expect(resolution.actionId).toBe('approve')
    expect(store2.getDecision(surviving.decisionId)?.state).toBe('resolved')

    // 重启前已消费的决定再次解析必须返回 CONFIRMATION_ALREADY_CONSUMED（而非 NOT_FOUND）
    let consumedCode = ''
    try {
      service2.resolve(alreadyResolved.decisionId, 'ok')
    } catch (error) {
      consumedCode = error instanceof GinkoError ? error.code : 'other'
    }
    expect(consumedCode).toBe('CONFIRMATION_ALREADY_CONSUMED')

    expect(audit2.verifyChain().ok).toBe(true)
    audit2.close()
    store2.close()
  })

  it('非正常崩溃重启对账：逾期决定置 expired，带内存 continuation 的孤儿决定按 I19 置 restart_orphaned 并闭合审计哈希链', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'browser.db')
    const auditDir = join(dir, 'audit')
    const clock1 = new ManualClock(50_000)
    const store1 = new SqliteBrowserStore({ dbPath, now: 50_000 })
    const audit1 = new AuditLog({ dir: auditDir, clock: clock1, installId: 'inst_crash_1' })
    const service1 = new DecisionService({ clock: clock1, store: store1, audit: audit1 })

    const intent1 = audit1.appendIntent({
      clientId: 'human',
      capability: 'download',
      tier: 'act',
      paramsRedacted: { sessionId: 'ses_1' },
      authBasis: 'human',
    })
    const orphanedWithContinuation = service1.create(
      {
        kind: 'security',
        title: '危险文件下载',
        actions: [
          { id: 'download', label: '继续下载' },
          { id: 'cancel', label: '取消', isDefault: true },
        ],
        timeoutMs: 120_000,
        scope: { sessionId: 'ses_1' },
      },
      () => {
        // 进程内 DownloadItem.resume() 闭包：崩溃后无法跨进程存活
      },
      { capability: 'download', tier: 'act', intentAuditId: intent1.auditId, paramsRedacted: { sessionId: 'ses_1' } },
    )

    const overdueNoContinuation = service1.create({
      kind: 'security',
      title: '短期确认',
      actions: [{ id: 'ok', label: '好' }],
      timeoutMs: 10_000,
    })

    // 模拟进程崩溃：不调用 expireAll('app_exit')，直接关闭底层句柄
    audit1.close()
    store1.close()

    // 70_000 时重启：overdueNoContinuation 已过期（50_000 + 10_000 <= 70_000），orphanedWithContinuation 未超 TTL 但闭包已孤儿化
    const clock2 = new ManualClock(70_000)
    const store2 = new SqliteBrowserStore({ dbPath, now: 70_000 })
    const audit2 = new AuditLog({ dir: auditDir, clock: clock2, installId: 'inst_crash_1' })
    const service2 = new DecisionService({ clock: clock2 })
    const bootReport = service2.attachStore(store2)
    expect(bootReport).toEqual({
      rehydrated: 0,
      expiredOverdue: 1,
      expiredOrphaned: 1,
    })
    expect(service2.listPending()).toEqual([])

    const storedOrphan = store2.getDecision(orphanedWithContinuation.decisionId)
    expect(storedOrphan?.state).toBe('expired')
    expect(storedOrphan?.resolution?.reason).toBe('restart_orphaned')
    expect(storedOrphan?.hasContinuation).toBeUndefined()

    const storedOverdue = store2.getDecision(overdueNoContinuation.decisionId)
    expect(storedOverdue?.state).toBe('expired')
    expect(storedOverdue?.resolution?.reason).toBe('expired')

    // 重启后若外部再次尝试 resolve 已孤儿过期的决定，返回 CONFIRMATION_EXPIRED
    let expiredCode = ''
    try {
      service2.resolve(orphanedWithContinuation.decisionId, 'download')
    } catch (error) {
      expiredCode = error instanceof GinkoError ? error.code : 'other'
    }
    expect(expiredCode).toBe('CONFIRMATION_EXPIRED')
    expect(service2.listHistory()).toHaveLength(2)

    expect(audit2.verifyChain().ok).toBe(true)
    audit2.close()
    store2.close()
  })

  it('历史 v10 / v11 browser.db 平滑升级到 v12 唯一 approvals 表：无损迁移 confirmations 与 decisions 并移除旧双表', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'browser.db')
    const raw = new DatabaseSync(dbPath)
    try {
      for (const v of [1, 2, 4, 5, 8, 10, 11]) {
        for (const stmt of statementsForVersion(v)) raw.exec(stmt)
      }
      raw.exec("INSERT INTO app_settings (key, value_json, updated_at) VALUES ('legacyKey', '\"kept\"', 123)")
      raw
        .prepare(
          `INSERT INTO confirmations (
            id, client_id, mode, capability, tier, target_json, params_hash,
            frozen_params_json, params_redacted_json, six_elements_json,
            status, resulting_grant_id, created_at, expires_at, consumed_at, resolved_at, origin_audit_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'conf_v11_legacy',
          'harness:legacy',
          'tool_call',
          'tab_open',
          'act',
          '{"sessionId":"ses_1"}',
          'hash_v11',
          '{}',
          '{}',
          '{"whatToDo":"open"}',
          'pending',
          null,
          10_000,
          70_000,
          null,
          null,
          'aud_v11_1',
        )
      raw
        .prepare(
          `INSERT INTO decisions (
            decision_id, kind, state, scope_json, title, message, detail, actions_json,
            default_action_id, reason_required, cancelable, presentation_json, audit_json,
            cause_json, created_at, expires_at, resolved_at, resolution_json, has_continuation, audit_meta_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'dec_v11_legacy',
          'security',
          'pending',
          '{"sessionId":"ses_1"}',
          '旧库决定',
          '迁移保留',
          null,
          '[{"id":"ok","label":"确认"}]',
          'ok',
          null,
          1,
          null,
          '{"intentAuditId":"aud_dec_1"}',
          '{"traceId":"tr_1","callId":"call_1"}',
          11_000,
          99_000,
          null,
          null,
          0,
          '{"capability":"pkg_install","tier":"human-only","intentAuditId":"aud_dec_1"}',
        )
      raw.exec('PRAGMA user_version = 11')
    } finally {
      raw.close()
    }

    const store = new SqliteBrowserStore({ dbPath, now: 90_000 })
    expect(store.schemaVersion).toBe(SCHEMA_VERSION)
    expect(store.getSetting('legacyKey')).toBe('kept')
    expect(store.getConfirmation('conf_v11_legacy')).toMatchObject({
      id: 'conf_v11_legacy',
      clientId: 'harness:legacy',
      capability: 'tab_open',
      status: 'pending',
      originAuditId: 'aud_v11_1',
    })
    expect(store.getDecision('dec_v11_legacy')).toMatchObject({
      decisionId: 'dec_v11_legacy',
      kind: 'security',
      state: 'pending',
      title: '旧库决定',
      auditMeta: { capability: 'pkg_install', tier: 'human-only', intentAuditId: 'aud_dec_1' },
    })
    expect(store.listPendingApprovals()).toHaveLength(2)

    // 真实 SQLite CAS 冲突测试：外部抢先将决定置为 expired，DecisionService.resolve 绝不退化 upsert 覆盖
    const clock = new ManualClock(20_000)
    const service = new DecisionService({ clock, store })
    const rawDec = store.getDecision('dec_v11_legacy')!
    expect(store.transitionDecisionState({ ...rawDec, state: 'expired', resolvedAt: 20_000 }, 'pending')).toBe(true)
    expect(() => service.resolve('dec_v11_legacy', 'ok')).toThrow(GinkoError)
    expect(store.getDecision('dec_v11_legacy')?.state).toBe('expired')
    store.close()

    // 旧表 confirmations / decisions 已彻底删除，只留唯一 approvals 表
    const verifyDb = new DatabaseSync(dbPath)
    try {
      const names = verifyDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String((r as Record<string, unknown>)['name']))
      expect(names).toContain('approvals')
      expect(names).not.toContain('confirmations')
      expect(names).not.toContain('decisions')
    } finally {
      verifyDb.close()
    }
  })
})
