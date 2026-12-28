/**
 * Stage L2 回归测试：严格 JSON Schema 校验、AuditLog 原子回滚/EOF 隔离/媒体轮转、
 * 策略收紧（缺失 origin fail-closed、单站点预设不含全会话书签/历史/下载、PSL 后缀、真 GrantConstraints）、
 * 启动期确认卡零孤儿 intent、跨重启持久化 result_unknown 熔断。
 */
import {
  mkdtempSync,
  mkdirSync,
  appendFileSync,
  existsSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GinkoError, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type { JsonSchema } from '@ginko/desktop-contracts'
import {
  ADMIN_SITE_GRANT_PRESET_CAPABILITIES,
  assertValidJsonSchema,
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  evaluatePolicy,
  GrantRateLimiter,
  GrantService,
  isPublicHostingDomain,
  M1_CAPABILITY_SPECS,
  RESULT_UNKNOWN_BLOCKS_SETTING_KEY,
  validateAgainstJsonSchema,
  type AuditWriter,
} from '../src'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Stage L2: 严格 JSON Schema 校验', () => {
  it('未支持关键字（$ref / if / patternProperties）在注册/编译期 fail-closed', () => {
    expect(() =>
      assertValidJsonSchema({
        type: 'object',
        properties: {
          x: { $ref: '#/defs/foo' } as unknown as JsonSchema['properties'] extends Record<string, infer V> ? V : never,
        },
        additionalProperties: false,
      }),
    ).toThrow(GinkoError)

    expect(() =>
      assertValidJsonSchema({
        type: 'object',
        properties: { a: { type: 'string' } },
        if: { required: ['a'] },
      } as unknown as JsonSchema),
    ).toThrow(/未受支持的关键字/)
  })

  it('校验 pattern / minLength / maxLength / oneOf / anyOf / uniqueItems 且省略 required 时不崩溃', () => {
    const schema = {
      type: 'object',
      properties: {
        day: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', minLength: 10, maxLength: 10 },
        tags: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 3, uniqueItems: true },
        target: {
          oneOf: [
            { type: 'string', pattern: '^ses_[a-z0-9]+$' },
            { type: 'integer', minimum: 1 },
          ],
        },
      },
      additionalProperties: false,
    } as unknown as JsonSchema

    expect(() => validateAgainstJsonSchema(schema, {})).not.toThrow()
    expect(() =>
      validateAgainstJsonSchema(schema, { day: '2026-12-28', tags: ['a', 'b'], target: 'ses_123' }),
    ).not.toThrow()
    expect(() => validateAgainstJsonSchema(schema, { day: '2026/12/28' })).toThrow(/格式要求/)
    expect(() => validateAgainstJsonSchema(schema, { tags: ['a', 'a'] })).toThrow(/重复/)
    expect(() => validateAgainstJsonSchema(schema, { target: 'bad_id' })).toThrow(/oneOf/)
  })
})

describe('Stage L2: AuditLog 哈希链原子回滚、损坏尾行隔离与媒体轮转', () => {
  it('异步批量 fdatasync 失败时回滚 seq/headHash，后续写入零哈希链分叉', async () => {
    const clock = new ManualClock(1_700_000_000_000)
    const files = new Map<string, string[]>()
    let failNextDurable = true
    const writer: AuditWriter = {
      ensureDir() {},
      appendLine(filePath, line) {
        const arr = files.get(filePath) ?? []
        arr.push(line)
        files.set(filePath, arr)
      },
      appendLinesDurably(filePath, lines) {
        if (failNextDurable) {
          failNextDurable = false
          return Promise.reject(new Error('ENOSPC simulated'))
        }
        const arr = files.get(filePath) ?? []
        for (const line of lines) arr.push(line)
        files.set(filePath, arr)
        return Promise.resolve()
      },
      readFile(filePath) {
        return (files.get(filePath) ?? []).join('')
      },
      readdir() {
        return [...files.keys()].map((p) => p.split('/').pop()!)
      },
      exists(filePath) {
        return files.has(filePath)
      },
    }

    const audit = new AuditLog({ dir: '/virtual/audit-rollback', clock, writer })
    audit.appendEvent({ clientId: 'c1', capability: 'e1', tier: 'read' })

    await expect(audit.appendIntentAsync({ clientId: 'c1', capability: 'page_act', tier: 'act' })).rejects.toThrow(
      /审计写入失败/,
    )

    // 回滚后下一条写入 seq 应紧接 2 且整条哈希链校验 100% 通过
    const next = await audit.appendIntentAsync({ clientId: 'c1', capability: 'page_act', tier: 'act' })
    expect(next.auditSeq).toBe(2)
    expect(audit.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    audit.close()
  })

  it('启动发现截断尾行时将其隔离为 quarantine 副本、截断回合法链头并写入 event.audit_eof_recovered', () => {
    const dir = makeTempDir('ginko-audit-eof-')
    const clock = new ManualClock(1_700_000_000_000)
    const first = new AuditLog({ dir, clock })
    first.appendEvent({ clientId: 'c1', capability: 'e1', tier: 'read' })
    first.appendEvent({ clientId: 'c1', capability: 'e2', tier: 'read' })
    first.close()

    const jsonlFile = readdirSync(dir).find((f) => f.endsWith('.jsonl'))!
    appendFileSync(join(dir, jsonlFile), '{"auditSeq":3,"broken_half_json', 'utf8')

    const recovered = new AuditLog({ dir, clock })
    const quarantine = readdirSync(dir).find((f) => f.startsWith('quarantine-') && f.endsWith('.corrupt'))
    expect(quarantine).toBeDefined()
    expect(recovered.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    const lines = recovered.readAll()
    expect(lines.some((l) => l.capability === 'event.audit_eof_recovered')).toBe(true)
    recovered.close()
  })

  it('rotate() 按 retentionDays 清理过期 audit/media 文件并返回 mediaPurged', () => {
    const dir = makeTempDir('ginko-audit-rotate-')
    const mediaDir = join(dir, 'media')
    mkdirSync(mediaDir, { recursive: true })
    const now = 1_700_000_000_000
    const oldShot = join(mediaDir, 'old.png')
    const freshShot = join(mediaDir, 'fresh.png')
    writeFileSync(oldShot, Buffer.from('old'))
    writeFileSync(freshShot, Buffer.from('fresh'))
    const oldDate = new Date(now - 45 * 86_400_000)
    const freshDate = new Date(now - 2 * 86_400_000)
    utimesSync(oldShot, oldDate, oldDate)
    utimesSync(freshShot, freshDate, freshDate)

    const audit = new AuditLog({ dir, clock: new ManualClock(now) })
    const res = audit.rotate({ retentionDays: 30 })
    expect(res.mediaPurged).toBe(1)
    expect(existsSync(oldShot)).toBe(false)
    expect(existsSync(freshShot)).toBe(true)
    audit.close()
  })
})

describe('Stage L2: 策略收紧、真 GrantConstraints、启动零孤儿 intent 与跨重启 result_unknown 熔断', () => {
  it('PSL 后缀拦截、单站点预设不含全会话书签/历史/下载、缺失 origin 时单站点 Grant fail-closed', () => {
    expect(isPublicHostingDomain('s3.amazonaws.com')).toBe(true)
    expect(isPublicHostingDomain('co.uk')).toBe(true)
    expect(isPublicHostingDomain('pages.dev')).toBe(true)
    expect(isPublicHostingDomain('com.cn')).toBe(true)
    expect(isPublicHostingDomain('shop.example.com')).toBe(false)

    for (const leakedCap of ['bookmark_list', 'bookmark_tree', 'history_search', 'download_list']) {
      expect(ADMIN_SITE_GRANT_PRESET_CAPABILITIES.readonly).not.toContain(leakedCap)
      expect(ADMIN_SITE_GRANT_PRESET_CAPABILITIES.operate).not.toContain(leakedCap)
    }

    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const grants = new GrantService({ store, clock })
    const siteGrant = grants.createAdminPreset({
      clientId: 'harness:site',
      scopeKind: 'site',
      depth: 'readonly',
      sessionId: 'ses_1',
      origin: 'https://shop.example.com',
      ttl: 'today',
    })
    expect(siteGrant.capabilities).not.toContain('history_search')
    expect(siteGrant.capabilities).not.toContain('bookmark_list')

    // target.origin 缺失且 requiresOrigin=true 时单站点 Grant 必须 fail-closed 拒绝
    const missingOrigin = evaluatePolicy(
      {
        clientId: 'harness:site',
        clientKind: 'harness',
        capability: 'page_snapshot',
        tier: 'read',
        requiresTarget: true,
        requiresOrigin: true,
        target: { sessionId: 'ses_1' },
        now: clock.now(),
      },
      grants.listForClient('harness:site'),
    )
    expect(missingOrigin.decision).toBe('deny')
  })

  it('通用 GrantConstraints（rate / timeWindows / confirmEach）真实生效', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(Date.UTC(2026, 6, 15, 10, 30, 0)) // 10:30 UTC
    const grants = new GrantService({ store, clock })
    const limiter = new GrantRateLimiter()

    grants.createAdminPreset({
      clientId: 'harness:constrained',
      scopeKind: 'session',
      depth: 'operate',
      sessionId: 'ses_1',
      ttl: '30d',
      constraints: {
        timeWindows: [{ startHHMM: '09:00', endHHMM: '18:00', tz: 'UTC' }],
        rate: { maxCalls: 2, windowSeconds: 60 },
      },
    })

    const req = (now: number) =>
      evaluatePolicy(
        {
          clientId: 'harness:constrained',
          clientKind: 'harness',
          capability: 'page_act',
          tier: 'act',
          requiresTarget: true,
          requiresOrigin: true,
          target: { sessionId: 'ses_1', origin: 'https://shop.example.com' },
          now,
        },
        grants.listForClient('harness:constrained'),
        { rateLimiter: limiter },
      )

    expect(req(clock.now()).decision).toBe('allow')
    expect(req(clock.now() + 1_000).decision).toBe('allow')
    expect(req(clock.now() + 2_000)).toMatchObject({ decision: 'deny', reason: 'constraint_rate_limited' })
    // 窗口过期后恢复
    expect(req(clock.now() + 65_000).decision).toBe('allow')
    // 移出允许时间窗（22:00 UTC）后：act 档位回退确认卡，read 档位拒绝
    expect(req(Date.UTC(2026, 6, 15, 22, 0, 0))).toMatchObject({
      decision: 'confirmation',
      reason: 'constraint_time_window',
    })

    // confirmEach: 每次必出确认卡
    grants.createAdminPreset({
      clientId: 'harness:confirm-each',
      scopeKind: 'session',
      depth: 'operate',
      sessionId: 'ses_1',
      ttl: '30d',
      constraints: { confirmEach: true },
    })
    expect(
      evaluatePolicy(
        {
          clientId: 'harness:confirm-each',
          clientKind: 'harness',
          capability: 'page_act',
          tier: 'act',
          requiresTarget: true,
          requiresOrigin: true,
          target: { sessionId: 'ses_1', origin: 'https://shop.example.com' },
          now: clock.now(),
        },
        grants.listForClient('harness:confirm-each'),
      ),
    ).toMatchObject({ decision: 'confirmation', reason: 'confirm_each' })
  })

  it('启动期 expireAllOnStartup 立即闭合所有残留确认卡的 originAuditId（零孤儿 intent）', () => {
    const dir = makeTempDir('ginko-startup-orphan-')
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const audit = new AuditLog({ dir, clock })
    const grants = new GrantService({ store, clock })

    const firstConfirmations = new ConfirmationService({ store, clock, grants, audit })
    const intent = audit.appendIntent({
      clientId: 'harness:c1',
      capability: 'tab_open',
      tier: 'act',
      sessionId: 'ses_1',
    })
    firstConfirmations.create({
      clientId: 'harness:c1',
      clientDisplayName: 'C1',
      capability: 'tab_open',
      tier: 'act',
      description: 'open',
      args: { sessionId: 'ses_1', url: 'https://example.com' },
      target: { sessionId: 'ses_1', origin: 'https://example.com' },
      originAuditId: intent.auditId,
    })

    // 模拟重启：先传入 audit 再执行 expireAllOnStartup
    const restarted = new ConfirmationService({ store, clock, grants, audit })
    restarted.expireAllOnStartup()

    const results = audit.readAll().filter((l) => l.phase === 'result' && l.originAuditId === intent.auditId)
    expect(results).toHaveLength(1)
    expect(results[0]?.resultCode).toBe('CONFIRMATION_EXPIRED')
    audit.close()
  })

  it('result_unknown 熔断持久化到 BrowserStore，跨 ControlGate 重建后仍阻断直到人工 clearResultUnknownBlock', async () => {
    const dir = makeTempDir('ginko-result-unknown-')
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    registry.bind('tab_open', () => ({ tabId: 'tab_1' }))
    const grants = new GrantService({ store, clock })
    grants.createAdminPreset({
      clientId: 'harness:c1',
      scopeKind: 'session',
      depth: 'operate',
      sessionId: 'ses_1',
      ttl: '30d',
    })

    const audit = new AuditLog({ dir, clock })
    const confirmations = new ConfirmationService({ store, clock, grants, audit })
    // 强制 appendResult 失败触发 result_unknown 熔断
    const originalAppendResult = audit.appendResult.bind(audit)
    let failResultOnce = true
    audit.appendResult = ((input: Parameters<AuditLog['appendResult']>[0]) => {
      if (failResultOnce) {
        failResultOnce = false
        throw new Error('disk full')
      }
      return originalAppendResult(input)
    }) as AuditLog['appendResult']

    const makeGate = () =>
      new ControlGate({
        registry,
        grants,
        confirmations,
        audit,
        clock,
        store,
        lookups: {
          resolveWindowActiveTarget: () => null,
          lookupTab: () => null,
          lookupBookmark: () => null,
          lookupDownload: () => null,
          lookupSession: (id) => id === 'ses_1',
        },
      })

    const gate1 = makeGate()
    const first = await gate1.execute({
      caller: { kind: 'client', clientId: 'harness:c1', displayName: 'C1' },
      capabilityId: 'tab_open',
      rawInput: { sessionId: 'ses_1', url: 'https://example.com' },
    })
    expect(first.ok).toBe(false)
    expect(store.getSetting(RESULT_UNKNOWN_BLOCKS_SETTING_KEY)).toEqual(['harness:c1::*'])

    // 模拟进程重启后重建 ControlGate：熔断依然生效
    const gate2 = makeGate()
    expect(gate2.listResultUnknownBlocks()).toEqual([{ clientId: 'harness:c1', tabId: null }])
    const blockedAfterRestart = await gate2.execute({
      caller: { kind: 'client', clientId: 'harness:c1', displayName: 'C1' },
      capabilityId: 'tab_open',
      rawInput: { sessionId: 'ses_1', url: 'https://example.com' },
    })
    expect(blockedAfterRestart.ok).toBe(false)
    if (!blockedAfterRestart.ok) {
      expect(blockedAfterRestart.error.details?.['resultUnknownBlocked']).toBe(true)
    }

    // 人工清除后放行并从持久化中移除
    expect(gate2.clearResultUnknownBlock('harness:c1')).toBe(1)
    expect(store.getSetting(RESULT_UNKNOWN_BLOCKS_SETTING_KEY)).toEqual([])
    const resumed = await gate2.execute({
      caller: { kind: 'client', clientId: 'harness:c1', displayName: 'C1' },
      capabilityId: 'tab_open',
      rawInput: { sessionId: 'ses_1', url: 'https://example.com' },
    })
    expect(resumed.ok).toBe(true)
    audit.close()
  })
})
