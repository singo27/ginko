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
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { GinkoError, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type { JsonSchema } from '@ginko/desktop-contracts'
import {
  ADMIN_SITE_GRANT_PRESET_CAPABILITIES,
  ApprovalEngine,
  assertValidJsonSchema,
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  DecisionService,
  evaluatePolicy,
  GrantRateLimiter,
  GrantService,
  isPublicHostingDomain,
  M1_CAPABILITY_SPECS,
  matchWriteGateRule,
  normalizeRequest,
  RESULT_UNKNOWN_BLOCKS_SETTING_KEY,
  validateAgainstJsonSchema,
  writeGateRulesFromEndpoints,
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

  it('Ajv 预编译校验加固：nullable 不跳过 combinator、oneOf/enum 正确放行 null、非法约束值与 ReDoS fail-closed', () => {
    // 1) nullable: true 搭配 oneOf 必须放行 null 且对非 null 值仍执行 oneOf
    const nullableOneOf = {
      type: 'object',
      properties: {
        v: {
          nullable: true,
          oneOf: [
            { type: 'string', minLength: 2 },
            { type: 'integer', minimum: 10 },
          ],
        },
      },
      additionalProperties: false,
    } as unknown as JsonSchema
    expect(() => validateAgainstJsonSchema(nullableOneOf, { v: null })).not.toThrow()
    expect(() => validateAgainstJsonSchema(nullableOneOf, { v: 'ok' })).not.toThrow()
    expect(() => validateAgainstJsonSchema(nullableOneOf, { v: 'x' })).toThrow(GinkoError)

    // 2) oneOf / enum 包含 null 分支必须合法放行 null
    const unionNull = {
      type: 'object',
      properties: {
        a: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        b: { enum: ['on', null] },
      },
      additionalProperties: false,
    } as unknown as JsonSchema
    expect(() => validateAgainstJsonSchema(unionNull, { a: null, b: null })).not.toThrow()
    expect(() => validateAgainstJsonSchema(unionNull, { a: 123, b: null })).toThrow(GinkoError)

    // 3) 非法约束值类型在编译期 fail-closed
    expect(() =>
      assertValidJsonSchema({
        type: 'object',
        properties: { s: { type: 'string', maxLength: '10' } },
      } as unknown as JsonSchema),
    ).toThrow(GinkoError)
    expect(() =>
      assertValidJsonSchema({
        type: 'object',
        properties: { n: { type: 'number', multipleOf: 0 } },
      } as unknown as JsonSchema),
    ).toThrow(GinkoError)
    // 4) ReDoS 嵌套量词正则在编译期拒绝
    expect(() =>
      assertValidJsonSchema({
        type: 'object',
        properties: { s: { type: 'string', pattern: '(a+)+$' } },
      } as unknown as JsonSchema),
    ).toThrow(GinkoError)

    // 5) 支持 draft-2020-12 / draft-2019-09 / draft-07 的 $schema 声明，且相同 $id 的多份独立 Schema 编译不冲突
    const draft2020SchemaA = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://ginko.local/schemas/shared-id.json',
      type: 'object',
      properties: { accountId: { type: 'string', minLength: 1 } },
      required: ['accountId'],
      additionalProperties: false,
    } as unknown as JsonSchema
    const draft2020SchemaB = {
      $schema: 'https://json-schema.org/draft/2020-12/schema#',
      $id: 'https://ginko.local/schemas/shared-id.json',
      type: 'object',
      properties: { count: { type: 'integer', minimum: 0 } },
      required: ['count'],
      additionalProperties: false,
    } as unknown as JsonSchema
    expect(() => validateAgainstJsonSchema(draft2020SchemaA, { accountId: 'acc_1' })).not.toThrow()
    expect(() => validateAgainstJsonSchema(draft2020SchemaB, { count: 3 })).not.toThrow()
    expect(() => validateAgainstJsonSchema(draft2020SchemaA, { accountId: '' })).toThrow(GinkoError)

    // 非标准 $schema 或空 $id 仍 fail-closed 拒绝
    expect(() =>
      assertValidJsonSchema({
        $schema: 'https://evil.example.com/custom-meta-schema',
        type: 'object',
        properties: {},
      } as unknown as JsonSchema),
    ).toThrow(/未受支持的 \$schema/)
    expect(() =>
      assertValidJsonSchema({
        $id: '   ',
        type: 'object',
        properties: {},
      } as unknown as JsonSchema),
    ).toThrow(/\$id 必须是非空字符串/)
  })

  it('真实 PSL (tldts) + 多租户云根域覆盖公用托管域，且静态源码零 fsyncSync', () => {
    for (const host of [
      'github.io',
      'vercel.app',
      'pages.dev',
      's3.amazonaws.com',
      'amazonaws.com',
      'aliyuncs.com',
      'oss-cn-hangzhou.aliyuncs.com',
      'myqcloud.com',
      'cos.ap-shanghai.myqcloud.com',
      'blob.core.windows.net',
      'storage.googleapis.com',
      'a.run.app',
      'r.appspot.com',
      'co.uk',
      'com.cn',
    ]) {
      expect(isPublicHostingDomain(host), host).toBe(true)
    }
    expect(isPublicHostingDomain('shop.example.com')).toBe(false)
    expect(isPublicHostingDomain('seller.mybrand.cn')).toBe(false)

    // 静态断言：audit-log.ts 彻底零 fsyncSync 导入或调用（全走串行异步 fdatasync）
    const here = dirname(fileURLToPath(import.meta.url))
    const auditSrc = readFileSync(join(here, '../src/audit-log.ts'), 'utf8')
    expect(auditSrc).not.toMatch(/\bfsyncSync\s*\(|\bimport\b[\s\S]*?\bfsyncSync\b/)
  })

  it('AuditLog 跨月首行 EOF 截断承接上月链头；完整 JSON 篡改尾行 fail-closed；回滚失败锁链并触发 onChainBroken', async () => {
    // 1) 跨月首行截断恢复：绝不归零 seq / GENESIS_HASH
    const dir = makeTempDir('ginko-audit-crossmonth-')
    const clock = new ManualClock(Date.UTC(2026, 4, 31, 23, 59, 0)) // 2026-05
    const first = new AuditLog({ dir, clock })
    first.appendEvent({ clientId: 'c1', capability: 'e1', tier: 'read' })
    first.appendEvent({ clientId: 'c1', capability: 'e2', tier: 'read' })
    const prevHeadHash = first.state.headHash
    first.close()

    // 模拟跨入 2026-06 月份首行写入断电截断
    writeFileSync(join(dir, 'audit-2026-06.jsonl'), '{"auditSeq":3,"partial_first_line', 'utf8')
    clock.set(Date.UTC(2026, 5, 1, 0, 1, 0))
    const recovered = new AuditLog({ dir, clock })
    expect(recovered.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    const allLines = recovered.readAll()
    expect(allLines).toHaveLength(3)
    expect(allLines[2]?.auditSeq).toBe(3)
    expect(allLines[2]?.prevHash).toBe(prevHeadHash)
    expect(allLines[2]?.capability).toBe('event.audit_eof_recovered')
    recovered.close()

    // 2) 篡改完整 JSON 尾行（非断电截断）必须 fail-closed 拒绝启动，绝不静默隔离
    const tamperDir = makeTempDir('ginko-audit-tamper-')
    const tLog = new AuditLog({ dir: tamperDir, clock })
    tLog.appendEvent({ clientId: 'c1', capability: 'e1', tier: 'read' })
    tLog.close()
    const tFile = readdirSync(tamperDir).find((f) => f.endsWith('.jsonl'))!
    const raw = readFileSync(join(tamperDir, tFile), 'utf8').replace('"e1"', '"e_tampered"')
    writeFileSync(join(tamperDir, tFile), raw, 'utf8')
    expect(() => new AuditLog({ dir: tamperDir, clock })).toThrow(/哈希校验失败/)

    // 3) 截断回滚失败必须永久锁链（isChainBroken=true）并触发 onChainBroken
    const brokenEvents: Array<{ reason: string; cause: string }> = []
    const brokenWriter: AuditWriter = {
      ensureDir() {},
      appendLine() {},
      appendLinesDurably() {
        const err = Object.assign(new Error('ftruncate failed after EIO'), { truncateRollbackFailed: true })
        return Promise.reject(err)
      },
      readFile: () => '',
      readdir: () => [],
      exists: () => false,
    }
    const lockedLog = new AuditLog({
      dir: '/virtual/locked',
      clock,
      writer: brokenWriter,
      onChainBroken: (info) => brokenEvents.push(info),
    })
    await expect(lockedLog.appendIntentAsync({ clientId: 'c1', capability: 'page_act', tier: 'act' })).rejects.toThrow(
      /锁定拒绝/,
    )
    expect(lockedLog.isChainBroken).toBe(true)
    expect(brokenEvents).toHaveLength(1)
    expect(() => lockedLog.appendEvent({ clientId: 'c1', capability: 'e2', tier: 'read' })).toThrow(/锁定拒绝/)
  })

  it('唯一审批引擎严格 CAS（绝不退化 upsert）、consuming 崩溃恢复联动 result_unknown 与 confirm_each 禁止长期批准', async () => {
    const dir = makeTempDir('ginko-approval-cas-')
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const audit = new AuditLog({ dir, clock })
    const grants = new GrantService({ store, clock })
    const engine = new ApprovalEngine({ store, clock })

    // 1) DecisionService 并发 CAS 冲突绝不退化为 upsert 覆盖
    const decisions = new DecisionService({ clock, store, audit })
    const dec = decisions.create({
      kind: 'security',
      title: '测试并发 CAS',
      actions: [
        { id: 'ok', label: '同意' },
        { id: 'no', label: '拒绝' },
      ],
      timeoutMs: 60_000,
    })
    // 模拟并发竞争者在底层 store 先行把决定置为 expired
    const rawDec = store.getDecision(dec.decisionId)!
    expect(store.transitionDecisionState({ ...rawDec, state: 'expired', resolvedAt: clock.now() }, 'pending')).toBe(
      true,
    )
    expect(() => decisions.resolve(dec.decisionId, 'ok')).toThrow(GinkoError)
    // 底层行必须保持 expired，绝不被 upsert 改写为 resolved
    expect(store.getDecision(dec.decisionId)?.state).toBe('expired')
    expect(engine.get(dec.decisionId)?.category).toBe('decision')

    // 2) 启动恢复 consuming 残留卡：写 result_unknown 审计 + 触发 ControlGate 熔断
    const unknownTriggers: Array<{ clientId: string; tabId?: string | null; capability: string; reason: string }> = []
    const confirmations = new ConfirmationService({
      store,
      clock,
      grants,
      audit,
      onResultUnknown: (info) => unknownTriggers.push(info),
    })
    const crashIntent = audit.appendIntent({
      clientId: 'harness:crash',
      capability: 'page_act',
      tier: 'act',
      tabId: 'tab_crash',
    })
    store.insertConfirmation({
      id: 'conf_crashed_consuming',
      clientId: 'harness:crash',
      mode: 'tool_call',
      capability: 'page_act',
      tier: 'act',
      targetJson: JSON.stringify({ sessionId: 'ses_1', tabId: 'tab_crash' }),
      paramsHash: 'h',
      frozenParamsJson: '{}',
      paramsRedactedJson: '{}',
      sixElementsJson: '{}',
      status: 'consuming',
      resultingGrantId: null,
      createdAt: clock.now() - 5_000,
      expiresAt: clock.now() + 60_000,
      consumedAt: clock.now() - 1_000,
      resolvedAt: null,
      originAuditId: crashIntent.auditId,
    })
    expect(confirmations.expireAllOnStartup(clock.now())).toBe(1)
    expect(store.getConfirmation('conf_crashed_consuming')?.status).toBe('expired')
    expect(audit.readAll().some((l) => l.phase === 'result_unknown' && l.originAuditId === crashIntent.auditId)).toBe(
      true,
    )
    expect(unknownTriggers).toEqual([
      {
        clientId: 'harness:crash',
        tabId: 'tab_crash',
        capability: 'page_act',
        reason: 'process_crashed_while_consuming',
      },
    ])

    // 3) confirm_each 确认卡禁止批准 'day' / 'forever' 绕过约束
    const card = confirmations.create({
      clientId: 'harness:ce',
      clientDisplayName: 'CE',
      capability: 'page_act',
      tier: 'act',
      description: 'act',
      args: { tabId: 'tab_1' },
      target: { sessionId: 'ses_1', tabId: 'tab_1', origin: 'https://shop.example.com' },
      originAuditId: 'aud_ce',
      blockLongTerm: true,
    })
    expect(() => confirmations.approve(card.record.id, 'day')).toThrow(/仅这次/)
    expect(() => confirmations.approve(card.record.id, 'forever')).toThrow(/仅这次/)
    expect(confirmations.approve(card.record.id, 'once')).toEqual({ status: 'approved_once' })
    audit.close()
  })

  it('ControlGate 纵深加固：伴生无 tabId platform_identityProbe 放行、page_navigate 诱饵 url 拦截、plugin_ui 越权拒绝、recordResultUnknown 通配熔断与 wsPolicy 映射', async () => {
    const dir = makeTempDir('ginko-cg-depth-')
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const audit = new AuditLog({ dir, clock })
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock, grants, audit })
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)

    registry.bind(
      'platform_identityProbe',
      () =>
        ({
          matched: true,
          origin: 'https://allowed.example.com',
          entityId: 'ent_1',
        }) as never,
    )
    registry.bind('page_navigate', () => ({ url: 'https://allowed.example.com', title: 'OK' }))
    registry.bind('ui_setViewMode', () => ({ ok: true }))
    registry.bind('ui_closeSurface', () => ({ ok: true }))
    registry.bind('rpa_companion_control', () => ({ ok: true, companionId: 'pkg-a', action: 'pause', accepted: true }))
    registry.bind('tab_open', () => ({ tabId: 'tab_new' }))

    grants.createCompanionCollectGrant({
      clientId: 'companion:demo',
      sessions: ['ses_1'],
      origins: ['https://allowed.example.com'],
      entities: ['shop:demo_1'],
    })
    grants.createAdminPreset({
      clientId: 'harness:nav',
      scopeKind: 'site',
      depth: 'operate',
      sessionId: 'ses_1',
      origin: 'https://allowed.example.com',
      ttl: '30d',
    })

    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock,
      store,
      lookups: {
        resolveWindowActiveTarget: () => null,
        lookupTab: (tabId) =>
          tabId === 'tab_evil'
            ? {
                tabId: 'tab_evil',
                sessionId: 'ses_1',
                origin: 'https://evil.example.com',
                owner: { clientId: 'harness:nav' },
              }
            : null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: (id) => id === 'ses_1',
        isProtectedSurface: (_win, surfaceId) => surfaceId === 'surf_decision' || surfaceId === undefined,
      },
    })

    // 1) 伴生进程不传 tabId 调用 platform_identityProbe 不被误拒
    const probeRes = await gate.execute({
      caller: { kind: 'client', clientId: 'companion:demo', displayName: 'Demo', clientRole: 'companion' },
      capabilityId: 'platform_identityProbe',
      rawInput: { packageId: 'demo', sessionId: 'ses_1', platformId: 'console' },
    })
    expect(probeRes.ok).toBe(true)

    // 2) page_navigate action=reload 携带合法诱饵 url 时，仍按标签真实 origin（evil.example.com）鉴权拦截
    const decoyNav = await gate.execute({
      caller: { kind: 'client', clientId: 'harness:nav', displayName: 'Nav' },
      capabilityId: 'page_navigate',
      rawInput: { tabId: 'tab_evil', action: 'reload', url: 'https://allowed.example.com' },
    })
    expect(decoyNav.ok).toBe(false)
    if (!decoyNav.ok) expect(['CONFIRMATION_REQUIRED', 'GRANT_DENIED']).toContain(decoyNav.error.code)

    // 3) plugin_ui 纵深防御：禁切 settings/他包 workspace、禁关安全决定浮层、禁控他包伴生
    const setSettings = await gate.execute({
      caller: { kind: 'plugin_ui', windowId: 'win_1', packageId: 'pkg-a' },
      capabilityId: 'ui_setViewMode',
      rawInput: { mode: { kind: 'settings' } },
    })
    expect(setSettings.ok).toBe(false)
    const setOtherPkg = await gate.execute({
      caller: { kind: 'plugin_ui', windowId: 'win_1', packageId: 'pkg-a' },
      capabilityId: 'ui_setViewMode',
      rawInput: { mode: { kind: 'workspace', packageId: 'pkg-b' } },
    })
    expect(setOtherPkg.ok).toBe(false)
    const setOwnPkg = await gate.execute({
      caller: { kind: 'plugin_ui', windowId: 'win_1', packageId: 'pkg-a' },
      capabilityId: 'ui_setViewMode',
      rawInput: { mode: { kind: 'workspace', packageId: 'pkg-a' } },
    })
    expect(setOwnPkg.ok).toBe(true)

    const closeDecision = await gate.execute({
      caller: { kind: 'plugin_ui', windowId: 'win_1', packageId: 'pkg-a' },
      capabilityId: 'ui_closeSurface',
      rawInput: { surfaceId: 'surf_decision' },
    })
    expect(closeDecision.ok).toBe(false)
    const closeNonProtected = await gate.execute({
      caller: { kind: 'plugin_ui', windowId: 'win_1', packageId: 'pkg-a' },
      capabilityId: 'ui_closeSurface',
      rawInput: { surfaceId: 'surf_normal' },
    })
    expect(closeNonProtected.ok).toBe(true)

    const foreignCompanion = await gate.execute({
      caller: { kind: 'plugin_ui', windowId: 'win_1', packageId: 'pkg-a' },
      capabilityId: 'rpa_companion_control',
      rawInput: { companionId: 'pkg-b', action: 'pause' },
    })
    expect(foreignCompanion.ok).toBe(false)
    const ownCompanion = await gate.execute({
      caller: { kind: 'plugin_ui', windowId: 'win_1', packageId: 'pkg-a' },
      capabilityId: 'rpa_companion_control',
      rawInput: { companionId: 'pkg-a', action: 'pause' },
    })
    expect(ownCompanion.ok).toBe(true)

    // 4) recordResultUnknown('*') 熔断全部非 human 客户端，但绝不自锁 human
    gate.recordResultUnknown({ clientId: '*', capability: 'audit_log', reason: 'chain_broken' })
    const blockedAnyClient = await gate.execute({
      caller: { kind: 'client', clientId: 'harness:nav', displayName: 'Nav' },
      capabilityId: 'tab_open',
      rawInput: { sessionId: 'ses_1', url: 'https://allowed.example.com' },
    })
    expect(blockedAnyClient.ok).toBe(false)
    if (!blockedAnyClient.ok) expect(blockedAnyClient.error.details?.['resultUnknownBlocked']).toBe(true)
    const humanStillWorks = await gate.execute({
      caller: { kind: 'human', windowId: 'win_1', viewKind: 'chrome' },
      capabilityId: 'tab_open',
      rawInput: { sessionId: 'ses_1', url: 'https://allowed.example.com' },
    })
    expect(humanStillWorks.ok).toBe(true)
    expect(gate.clearResultUnknownBlock('*')).toBe(1)

    // 5) writeGateRulesFromEndpoints 正确透传 wsPolicy，且路径规避（// / %70 / %2570 / ;foo）一律命中或 fail-closed
    const derivedRules = writeGateRulesFromEndpoints('acme', [
      {
        id: 'goods.price',
        method: 'POST',
        origin: 'https://shop.example.com',
        pathTemplate: '/api/v1/goods/{id}/price',
        effect: 'write',
        gate: { capability: 'endpoint:acme.goods.price', wsPolicy: 'deny' },
      },
    ])
    expect(derivedRules[0]?.wsPolicy).toBe('deny')
    for (const bypassUrl of [
      'https://shop.example.com//api//v1/goods/123/price',
      'https://shop.example.com/api/v1/goods/123/%70rice',
      'https://shop.example.com/api/v1/goods/123/%2570rice',
      'https://shop.example.com/api/v1/goods/123/price;bypass=1',
      'https://shop.example.com/api/v1/goods/123/%ZZprice',
    ]) {
      const req = normalizeRequest({ requestId: 'r', method: 'POST', url: bypassUrl, resourceType: 'fetch' })
      expect(req, bypassUrl).not.toBeNull()
      expect(matchWriteGateRule(derivedRules, req!), bypassUrl).not.toBeNull()
    }
    audit.close()
  })
})
