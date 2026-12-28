/**
 * 控制面隐式不变量回归测试（CP-C1 – CP-C6, CP-C8, CP-C9, CP-C11a, CP-C12, CP-C13）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GinkoError, ManualClock, MemoryBrowserStore, MAX_PENDING_CONFIRMATIONS_PER_CLIENT } from '@ginko/browser-core'
import type { JsonSchema } from '@ginko/desktop-contracts'
import { AuditLog, canonicalJson, type AuditWriter } from '../src/audit-log'
import { CapabilityRegistry } from '../src/capabilities'
import { M1_CAPABILITY_SPECS } from '../src/capability-catalog'
import { ConfirmationService, openGrantRequestConfirmation } from '../src/confirmations'
import { ControlGate, type EntityLookup, type TabLookup } from '../src/control-gate'
import { GrantService } from '../src/grants'
import { evaluatePolicy, normalizeOriginPattern, validateGrantShape, type Grant } from '../src/policy'
import { buildToolList } from '../src/tool-schemas'
import { matchGateOriginPattern, matchWriteGateRule, normalizeRequest, type WriteGateRule } from '../src/write-gate'

const SES_A = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'
const SES_B = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb'
const SES_C = 'ses_cccccccccccccccccccccccccc'
const SES_D = 'ses_dddddddddddddddddddddddddd'
const TAB_OWNED = 'tab_owned_aaaaaaaaaaaaaaaaaa'
const TAB_BLANK = 'tab_blank_aaaaaaaaaaaaaaaaaa'
const CLIENT = 'harness:implicit'
const WINDOW = 'win_implicit'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeAuditDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-cp-inv-'))
  tempDirs.push(dir)
  return join(dir, 'audit')
}

function clientCaller() {
  return { kind: 'client' as const, clientId: CLIENT, displayName: 'ImplicitHarness' }
}

function createBaseHarness(
  options: {
    tabs?: Record<string, TabLookup>
    entities?: Record<string, EntityLookup>
    writer?: AuditWriter
    onDeferredDecision?: (decisionId: string, ctx: { intentAuditId: string; capability: string; tier: string }) => void
  } = {},
) {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const grants = new GrantService({ store, clock })
  const confirmations = new ConfirmationService({ store, clock, grants })
  const audit = new AuditLog({ dir: makeAuditDir(), clock, ...(options.writer ? { writer: options.writer } : {}) })
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)

  const tabs: Record<string, TabLookup> = options.tabs ?? {
    [TAB_OWNED]: {
      tabId: TAB_OWNED,
      sessionId: SES_A,
      owner: { clientId: CLIENT },
      origin: 'https://allowed.example.com',
      windowId: WINDOW,
    },
    [TAB_BLANK]: {
      tabId: TAB_BLANK,
      sessionId: SES_A,
      owner: { clientId: CLIENT },
      windowId: WINDOW,
    },
  }
  const entities: Record<string, EntityLookup> = options.entities ?? {
    'workspace.shop:shp_1': { sessionId: SES_A, sessionIds: [SES_A], packageId: 'alpha' },
    'workspace.shop:shp_multi': { sessionId: SES_A, sessionIds: [SES_A, SES_B, SES_C], packageId: 'alpha' },
  }

  const gate = new ControlGate({
    registry,
    grants,
    confirmations,
    audit,
    clock,
    ...(options.onDeferredDecision ? { onDeferredDecision: options.onDeferredDecision } : {}),
    lookups: {
      resolveWindowActiveTarget: () => ({ sessionId: SES_A, tabId: TAB_OWNED }),
      lookupTab: (id) => tabs[id] ?? null,
      lookupBookmark: () => null,
      lookupDownload: () => null,
      lookupSession: (id) => [SES_A, SES_B, SES_C, SES_D].includes(id),
      lookupEntity: (ref) => entities[ref] ?? null,
      windowIdForSession: () => WINDOW,
      lookupConfirmationTraceId: (id) => confirmations.traceIdOf(id) ?? null,
    },
  })

  return { store, clock, grants, confirmations, audit, registry, gate, tabs, entities }
}

describe('CP-C1：page_navigate 目标 origin 强校验（禁凭导航前 origin 逃逸单站点 Grant）', () => {
  it('单站点 operate Grant 不得将自有标签导航至未授权站点，同站点仍放行', async () => {
    const { grants, registry, gate, confirmations } = createBaseHarness()
    const navigatedUrls: string[] = []
    registry.bind('page_navigate', ((input: { url: string }) => {
      navigatedUrls.push(input.url)
      return { url: input.url, title: 'ok' }
    }) as never)

    grants.createAdminPreset({
      clientId: CLIENT,
      scopeKind: 'site',
      depth: 'operate',
      sessionId: SES_A,
      origin: 'https://allowed.example.com',
      ttl: '30d',
    })

    // 同源导航放行
    const sameOrigin = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_navigate',
      rawInput: { tabId: TAB_OWNED, url: 'https://allowed.example.com/dashboard' },
    })
    expect(sameOrigin.ok).toBe(true)
    expect(navigatedUrls).toEqual(['https://allowed.example.com/dashboard'])

    // 跨站导航至未授权 origin：必须落入 CONFIRMATION_REQUIRED，且确认卡目标展示真实目的站点
    const crossOrigin = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_navigate',
      rawInput: { tabId: TAB_OWNED, url: 'https://bank.victim.com/account' },
    })
    expect(crossOrigin.ok).toBe(false)
    if (crossOrigin.ok) throw new Error('expected confirmation')
    expect(crossOrigin.error.code).toBe('CONFIRMATION_REQUIRED')
    const confId = String(crossOrigin.error.details?.confirmationId)
    const card = confirmations.get(confId)
    expect(card?.targetJson).toContain('https://bank.victim.com')
    expect(card?.targetJson).not.toContain('https://allowed.example.com')
    expect(navigatedUrls).toHaveLength(1)

    // 非 http(s) URL（如 file://）同样不得回落到 actual.origin 放行
    const fileNav = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_navigate',
      rawInput: { tabId: TAB_OWNED, url: 'file:///etc/passwd' },
    })
    expect(fileNav.ok).toBe(false)
    if (!fileNav.ok) expect(fileNav.error.code).toBe('CONFIRMATION_REQUIRED')
  })

  it('origins=[] 的 Grant 经空白 tab_open + page_navigate 仍无法越界导航', async () => {
    const { grants, registry, gate } = createBaseHarness()
    registry.bind('tab_open', (() => ({ tabId: TAB_BLANK })) as never)
    registry.bind('page_navigate', ((input: { url: string }) => ({ url: input.url, title: 'x' })) as never)

    grants.createFromRequest({
      clientId: CLIENT,
      capabilities: ['tab_open', 'page_navigate'],
      sessions: [SES_A],
      origins: [],
      expiresAt: null,
    })

    // 省略 url 打开空白标签（about:blank）兼容保留
    const blankOpen = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'tab_open',
      rawInput: { sessionId: SES_A },
    })
    expect(blankOpen.ok).toBe(true)

    // 但试图导航到任意真实站点必须被 origins=[] 拦截
    const navVictim = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_navigate',
      rawInput: { tabId: TAB_BLANK, url: 'https://bank.victim.com/account' },
    })
    expect(navVictim.ok).toBe(false)
    if (!navVictim.ok) expect(navVictim.error.code).toBe('CONFIRMATION_REQUIRED')

    // 显式传非 http(s) url 给 tab_open 也不得绕过 origins=[]
    const fileOpen = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'tab_open',
      rawInput: { sessionId: SES_A, url: 'file:///etc/passwd' },
    })
    expect(fileOpen.ok).toBe(false)
    if (!fileOpen.ok) expect(fileOpen.error.code).toBe('CONFIRMATION_REQUIRED')
  })
})

describe('CP-C2：M1 写档位不可长期授权，data.write 预检不可绕过', () => {
  it('ControlGate / ConfirmationService / GrantService / evaluatePolicy 四层统一拒绝写档位长期 Grant', async () => {
    const { registry, gate, confirmations, grants, clock } = createBaseHarness()
    let precheckCalls = 0
    registry.bind('grant_request', (() => ({ confirmationId: 'conf_stub' })) as never)
    registry.register({
      id: 'alpha_import_file',
      tier: 'data.write',
      targetKind: 'entity',
      description: '导入数据文件',
      inputSchema: {
        type: 'object',
        properties: { entityRef: { type: 'string' }, path: { type: 'string' } },
        required: ['entityRef', 'path'],
        additionalProperties: false,
      },
      precheck: () => {
        precheckCalls += 1
        return { summary: '预检 10 行', details: { entityRef: 'workspace.shop:shp_1' } }
      },
      handler: () => ({ imported: true }),
    })

    // 1. ControlGate.assertGrantRequestInput 拒绝 data.write
    const reqWrite = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'grant_request',
      rawInput: {
        capabilities: ['alpha_import_file'],
        scope: { sessions: [SES_A], origins: [], entities: ['workspace.shop:shp_1'] },
        reason: '申请写权限',
      },
    })
    expect(reqWrite.ok).toBe(false)
    if (!reqWrite.ok) expect(reqWrite.error.code).toBe('INVALID_INPUT')

    // 2. GrantService.createFromRequest 拒绝动态 data.write 与 endpoint:*
    expect(() =>
      grants.createFromRequest({
        clientId: CLIENT,
        capabilities: ['alpha_import_file'],
        sessions: [SES_A],
        origins: [],
        entities: ['workspace.shop:shp_1'],
        expiresAt: null,
      }),
    ).toThrow(GinkoError)
    expect(() =>
      grants.createFromRequest({
        clientId: CLIENT,
        capabilities: ['endpoint:fixture.write'],
        sessions: [SES_A],
        origins: ['https://example.com'],
        expiresAt: null,
      }),
    ).toThrow(GinkoError)

    // 3. ConfirmationService.approveGrantRequest 即使收到历史/伪造含写能力的卡也拒绝落 Grant
    const forgedCard = confirmations.create({
      clientId: CLIENT,
      clientDisplayName: 'Harness',
      capability: 'grant_request',
      tier: 'read',
      description: '伪造申请',
      args: {
        capabilities: ['alpha_import_file'],
        scope: { sessions: [SES_A], origins: [], entities: ['workspace.shop:shp_1'] },
        reason: 'bypass',
      },
      target: { sessionId: SES_A },
      originAuditId: 'aud_forged',
    })
    expect(() => confirmations.approve(forgedCard.record.id, 'forever')).toThrow(GinkoError)
    expect(() => confirmations.approve(forgedCard.record.id, 'day')).toThrow(GinkoError)
    expect(grants.listForClient(CLIENT)).toHaveLength(0)

    // 4. evaluatePolicy 纵深防御：即使直接传入含 data.write 的 Grant，也必走 confirmation
    const legacyWriteGrant: Grant = {
      id: 'grant_legacy',
      clientId: CLIENT,
      scope: { sessions: [SES_A], origins: 'all', entities: ['workspace.shop:shp_1'] },
      capabilities: ['alpha_import_file'],
      constraints: {},
      presence: 'none',
      expiresAt: null,
      source: 'card',
      createdAt: clock.now(),
    }
    expect(
      evaluatePolicy(
        {
          clientId: CLIENT,
          clientKind: 'harness',
          capability: 'alpha_import_file',
          tier: 'data.write',
          requiresTarget: true,
          target: { sessionId: SES_A, entityRef: 'workspace.shop:shp_1' },
          now: clock.now(),
        },
        [legacyWriteGrant],
      ).decision,
    ).toBe('confirmation')

    // 通过网关调用 data.write 必然执行 precheck 并出卡
    const importRes = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'alpha_import_file',
      rawInput: { entityRef: 'workspace.shop:shp_1', path: '/tmp/a.csv' },
    })
    expect(importRes.ok).toBe(false)
    if (!importRes.ok) expect(importRes.error.code).toBe('CONFIRMATION_REQUIRED')
    expect(precheckCalls).toBe(1)
  })
})

describe('CP-C3：result_unknown 熔断覆盖 confirmationId 重调，且重调路径处理 deferredDecision', () => {
  it('熔断期间带已批准 confirmationId 重调被拦截（不消费卡、不执行 handler），解封后执行并触发 onDeferredDecision', async () => {
    const deferredEvents: Array<{ decisionId: string; intentAuditId: string; capability: string; tier: string }> = []
    const { registry, gate, confirmations, audit, grants } = createBaseHarness({
      onDeferredDecision: (decisionId, ctx) => deferredEvents.push({ decisionId, ...ctx }),
    })

    let actCalls = 0
    registry.bind('page_act', (() => {
      actCalls += 1
      return { ok: true, pending: true, decisionId: `dec_${actCalls}` }
    }) as never)
    registry.bind('page_reload', (() => ({ ok: true })) as never)

    // 先生成并批准一张 page_act 的「仅这次」确认卡
    const cardResp = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_act',
      rawInput: { tabId: TAB_OWNED, kind: 'click', ref: 'n1' },
    })
    expect(cardResp.ok).toBe(false)
    if (cardResp.ok) throw new Error('expected confirmation')
    const confId = String(cardResp.error.details?.confirmationId)
    confirmations.approve(confId, 'once')

    // 用另一条已授权的 page_reload 触发该 (CLIENT, TAB_OWNED) 的 result_unknown 熔断
    grants.createFromRequest({
      clientId: CLIENT,
      capabilities: ['page_reload'],
      sessions: [SES_A],
      origins: ['https://allowed.example.com'],
      expiresAt: null,
    })
    const origAppendResult = audit.appendResult.bind(audit)
    ;(audit as unknown as { appendResult: () => never }).appendResult = () => {
      throw new Error('ENOSPC')
    }
    const failReload = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_reload',
      rawInput: { tabId: TAB_OWNED },
    })
    ;(audit as unknown as { appendResult: unknown }).appendResult = origAppendResult
    expect(failReload.ok).toBe(false)

    // 熔断状态下以已批准 confirmationId 重调 page_act：必须被阻断，不执行 handler 且不消耗卡
    const blockedReplay = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_act',
      rawInput: { tabId: TAB_OWNED, kind: 'click', ref: 'n1' },
      confirmationId: confId,
    })
    expect(blockedReplay.ok).toBe(false)
    if (!blockedReplay.ok) {
      expect(blockedReplay.error.code).toBe('STAGE_UNAVAILABLE')
      expect(blockedReplay.error.details?.resultUnknownBlocked).toBe(true)
    }
    expect(actCalls).toBe(0)
    expect(confirmations.get(confId)?.status).toBe('approved_once')

    // 人工解除熔断后重调成功，且 onDeferredDecision 收到 originAuditId 与 decisionId
    gate.clearResultUnknownBlock(CLIENT, TAB_OWNED)
    const replayed = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_act',
      rawInput: { tabId: TAB_OWNED, kind: 'click', ref: 'n1' },
      confirmationId: confId,
    })
    expect(replayed.ok).toBe(true)
    expect(actCalls).toBe(1)
    expect(deferredEvents).toHaveLength(1)
    expect(deferredEvents[0]?.decisionId).toBe('dec_1')
    expect(deferredEvents[0]?.capability).toBe('page_act')
    const deferredLine = audit.readAll().find((l) => l.decisionId === 'dec_1')
    expect(deferredLine?.resultState).toBe('deferred')
  })
})

describe('CP-C4：canonicalJson 往返一致性与 extra.hash 剥离', () => {
  it('undefined 键省略、数组 undefined 转 null、Date/toJSON 与 JSON.stringify 一致，extra.hash 不破坏链校验', async () => {
    const sample = {
      b: 1,
      opt: undefined,
      arr: [1, undefined, 'x'],
      at: new Date(0),
      nested: { keep: true, drop: undefined, fn: () => 1, sym: Symbol('s') },
      custom: { toJSON: () => ({ z: 2, a: undefined }) },
    }
    expect(canonicalJson(sample)).toBe(canonicalJson(JSON.parse(JSON.stringify(sample))))

    const dir = makeAuditDir()
    const clock = new ManualClock(Date.UTC(2026, 3, 10, 12, 0, 0))
    const log = new AuditLog({ dir, clock })
    log.appendIntent({
      clientId: CLIENT,
      capability: 'page_act',
      tier: 'act',
      paramsRedacted: { opt: undefined, arr: [undefined, 2], at: new Date(0) as unknown as string },
      extra: { hash: 'forged_hash', extraUndef: undefined, arr2: [undefined] },
    })
    log.appendEvent({
      clientId: CLIENT,
      capability: 'event.test',
      tier: 'read',
      extra: { hash: 'another_forged', when: new Date(1_700_000_000_000) },
    })
    expect(log.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    expect(await log.verifyChainAsync()).toEqual({ ok: true, brokenAtSeq: null })
    log.close()
  })
})

describe('CP-C5：跨月异步交错顺序与 0 字节最新月文件启动恢复', () => {
  it('异步 intent 在月末入队、同 tick 同步写入跨入次月后，链按字典序文件保持连续完整', async () => {
    const dir = makeAuditDir()
    const clock = new ManualClock(Date.UTC(2026, 0, 31, 23, 59, 59, 999))
    const log = new AuditLog({ dir, clock })

    // Call A 在 2026-01 入队（微任务尚未 flush）
    const pJan = log.appendIntentAsync({
      clientId: CLIENT,
      capability: 'tab_open',
      tier: 'act',
    })
    // 2ms 后跨月，同步写入 2026-02
    clock.advance(2)
    const febEvent = log.appendEvent({
      clientId: 'human',
      capability: 'tab_reclaim',
      tier: 'system',
    })
    const janLine = await pJan

    expect(febEvent.auditSeq).toBe(1)
    expect(janLine.auditSeq).toBe(2)
    expect(log.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    expect(await log.verifyChainAsync()).toEqual({ ok: true, brokenAtSeq: null })

    // 模拟 NTP 时钟回拨回上月：仍写入当前最大月文件，不破坏链序
    clock.set(Date.UTC(2026, 0, 15, 0, 0, 0))
    const afterBackstep = log.appendEvent({
      clientId: 'human',
      capability: 'tab_reclaim',
      tier: 'system',
    })
    expect(afterBackstep.auditSeq).toBe(3)
    expect(log.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    expect(await log.verifyChainAsync()).toEqual({ ok: true, brokenAtSeq: null })
    log.close()
  })

  it('最新月度文件为 0 字节时重启向前扫描恢复真实链头与 auditSeq', async () => {
    const dir = makeAuditDir()
    const clock = new ManualClock(Date.UTC(2026, 0, 20, 0, 0, 0))
    const first = new AuditLog({ dir, clock })
    first.appendIntent({ clientId: CLIENT, capability: 'tab_open', tier: 'act' })
    first.appendIntent({ clientId: CLIENT, capability: 'tab_close', tier: 'act' })
    const headBeforeCrash = first.state.headHash
    first.close()

    // 模拟跨月后刚 openSync 尚未落行就崩溃：留下 0 字节 audit-2026-02.jsonl
    writeFileSync(join(dir, 'audit-2026-02.jsonl'), '', 'utf8')
    clock.set(Date.UTC(2026, 1, 1, 0, 0, 1))

    const reopened = new AuditLog({ dir, clock })
    expect(reopened.state.auditSeq).toBe(2)
    expect(reopened.state.headHash).toBe(headBeforeCrash)
    const next = reopened.appendIntent({ clientId: CLIENT, capability: 'page_act', tier: 'act' })
    expect(next.auditSeq).toBe(3)
    expect(next.prevHash).toBe(headBeforeCrash)
    expect(reopened.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    expect(await reopened.verifyChainAsync()).toEqual({ ok: true, brokenAtSeq: null })
    reopened.close()
  })
})

describe('CP-C6：写端点闸门默认端口通配与 bodyHash 抗碰撞', () => {
  it('端口通配 http://127.0.0.1:* 命中默认端口 80，精确模式归一化 :443/:80', () => {
    const fixtureRule: WriteGateRule = {
      capability: 'endpoint:fixture.write',
      endpointId: 'fixture.write',
      methods: ['POST'],
      originPatterns: ['http://127.0.0.1:*'],
    }
    const port80Req = normalizeRequest({
      requestId: 'r_port80',
      method: 'POST',
      url: 'http://127.0.0.1:80/pay',
      resourceType: 'fetch',
      postData: 'amount=10',
    })!
    expect(port80Req.origin).toBe('http://127.0.0.1')
    expect(matchGateOriginPattern('http://127.0.0.1:*', port80Req.origin)).toBe(true)
    expect(matchWriteGateRule([fixtureRule], port80Req)).toEqual(fixtureRule)
    expect(matchGateOriginPattern('https://api.example.com:443', 'https://api.example.com')).toBe(true)
    expect(matchGateOriginPattern('http://127.0.0.1:*', 'http://127.0.0.1.evil.com:80')).toBe(false)
  })

  it('postData 与 query 定界编码消除 bodyHash 碰撞，连续斜杠 path 归一为 /', () => {
    const a = normalizeRequest({
      requestId: 'r1',
      method: 'POST',
      url: 'https://x.com/p',
      resourceType: 'fetch',
      postData: 'a\nb=1',
    })!
    const b = normalizeRequest({
      requestId: 'r2',
      method: 'POST',
      url: 'https://x.com/p?b=1',
      resourceType: 'fetch',
      postData: 'a',
    })!
    expect(a.bodyHash).not.toBe(b.bodyHash)

    const encoded = normalizeRequest({
      requestId: 'r3',
      method: 'POST',
      url: 'https://x.com/p?a=1%26b%3D2',
      resourceType: 'fetch',
    })!
    const split = normalizeRequest({
      requestId: 'r4',
      method: 'POST',
      url: 'https://x.com/p?a=1&b=2',
      resourceType: 'fetch',
    })!
    expect(encoded.bodyHash).not.toBe(split.bodyHash)

    const slashes = normalizeRequest({
      requestId: 'r5',
      method: 'POST',
      url: 'https://x.com///',
      resourceType: 'fetch',
    })!
    expect(slashes.path).toBe('/')
  })
})

describe('CP-C8：公共托管域通配禁令与严格 origin 解析', () => {
  it('normalizeOriginPattern 拒绝 userinfo(@) / ? / # / 空白 / 非法端口', () => {
    for (const bad of [
      'http://localhost:80@evil.com',
      'https://u:p@example.com?x=1',
      'https://example.com#frag',
      'http://localhost:99999',
      'http://localhost:abc',
      'https://example.com:0',
      'https://bad host.com',
    ]) {
      expect(() => normalizeOriginPattern(bad), bad).toThrow(GinkoError)
    }
    expect(normalizeOriginPattern('http://localhost:80')).toBe('http://localhost')
    expect(normalizeOriginPattern('http://localhost:3000')).toBe('http://localhost:3000')
  })

  it('validateGrantShape 与 grant_request 均禁止公共托管域 / 二级公共后缀通配', async () => {
    const { gate, registry } = createBaseHarness()
    registry.bind('grant_request', (() => ({ confirmationId: 'conf_stub' })) as never)

    for (const blocked of ['https://*.github.io', 'https://*.vercel.app', 'https://*.com.cn']) {
      expect(() =>
        validateGrantShape({
          id: 'grant_pub',
          clientId: CLIENT,
          scope: { sessions: [SES_A], origins: [blocked], entities: [] },
          capabilities: ['page_snapshot'],
          constraints: {},
          presence: 'none',
          expiresAt: null,
          source: 'card',
          createdAt: 1,
        }),
      ).toThrow(GinkoError)

      const req = await gate.execute({
        caller: clientCaller(),
        capabilityId: 'grant_request',
        rawInput: {
          capabilities: ['page_snapshot'],
          scope: { sessions: [SES_A], origins: [blocked] },
          reason: 'wildcard',
        },
      })
      expect(req.ok).toBe(false)
      if (!req.ok) expect(req.error.code).toBe('INVALID_INPUT')
    }
  })
})

describe('CP-C9：两阶段审计零孤儿 intent（并发去重 / 建卡失败 / 过期 / 作废）', () => {
  it('并发同键越界调用在 precheck 后去重时，多余 intent 立即以 deduplicated 闭合', async () => {
    const { registry, gate, audit } = createBaseHarness()
    let releasePrecheck!: () => void
    let precheckStarted = 0
    const bothEntered = new Promise<void>((resolve) => {
      releasePrecheck = resolve
    })
    registry.register({
      id: 'alpha_import_race',
      tier: 'data.write',
      targetKind: 'entity',
      description: '并发预检测试',
      inputSchema: {
        type: 'object',
        properties: { entityRef: { type: 'string' }, path: { type: 'string' } },
        required: ['entityRef', 'path'],
        additionalProperties: false,
      },
      precheck: async () => {
        precheckStarted += 1
        await bothEntered
        return { summary: '导入 1 行', details: { entityRef: 'workspace.shop:shp_1' } }
      },
      handler: () => ({ ok: true }),
    })

    const raw = { entityRef: 'workspace.shop:shp_1', path: '/tmp/race.csv' }
    const p1 = gate.execute({ caller: clientCaller(), capabilityId: 'alpha_import_race', rawInput: raw })
    const p2 = gate.execute({ caller: clientCaller(), capabilityId: 'alpha_import_race', rawInput: raw })
    // 两个调用均已通过 findPendingDuplicate 并进入 precheck
    while (precheckStarted < 2) await Promise.resolve()
    releasePrecheck()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.ok).toBe(false)
    expect(r2.ok).toBe(false)
    if (!r1.ok && !r2.ok) {
      expect(r1.error.details?.confirmationId).toBe(r2.error.details?.confirmationId)
    }

    const lines = audit.readAll().filter((l) => l.capability === 'alpha_import_race')
    const intents = lines.filter((l) => l.phase === 'intent')
    const results = lines.filter((l) => l.phase === 'result')
    expect(intents).toHaveLength(2)
    // 第二条去重 intent 已有 deduplicated 结果闭合
    expect(results).toHaveLength(1)
    expect(results[0]?.resultState).toBe('deduplicated')
    expect(results[0]?.originAuditId).toBe(intents[1]?.auditId)
  })

  it('openGrantRequestConfirmation 遇 CAPACITY 抛错时闭合 intent；expireStale / supersede / expireAllOnStartup 闭合 tool_call intent', async () => {
    const { confirmations, audit, clock } = createBaseHarness()
    // 填满待决上限
    for (let i = 0; i < MAX_PENDING_CONFIRMATIONS_PER_CLIENT; i += 1) {
      confirmations.create({
        clientId: CLIENT,
        clientDisplayName: 'Harness',
        capability: 'tab_open',
        tier: 'act',
        description: `open ${i}`,
        args: { sessionId: SES_A, url: `https://example.com/${i}` },
        target: { sessionId: SES_A },
        originAuditId: audit.appendIntent({
          clientId: CLIENT,
          capability: 'tab_open',
          tier: 'act',
        }).auditId,
      })
    }
    expect(() =>
      openGrantRequestConfirmation({
        confirmations,
        audit,
        clientId: CLIENT,
        clientDisplayName: 'Harness',
        capabilities: ['page_snapshot'],
        sessions: [SES_A],
        origins: ['https://example.com'],
        reason: 'overflow',
      }),
    ).toThrow(GinkoError)

    const grantIntent = audit.readAll().find((l) => l.phase === 'intent' && l.capability === 'grant_request')
    expect(grantIntent).toBeDefined()
    const grantFailedResult = audit
      .readAll()
      .find((l) => l.phase === 'result' && l.originAuditId === grantIntent?.auditId)
    expect(grantFailedResult?.resultCode).toBe('CAPACITY')
    expect(grantFailedResult?.resultState).toBe('failed')

    // supersede 第一张卡 -> 闭合其 originAuditId
    const pending = confirmations.listPending()
    const firstCard = pending[0]!
    expect(confirmations.supersede(firstCard.id)).toBe(true)
    expect(
      audit
        .readAll()
        .some(
          (l) => l.phase === 'result' && l.originAuditId === firstCard.originAuditId && l.resultState === 'superseded',
        ),
    ).toBe(true)

    // expireAllOnStartup 闭合剩余所有 pending 卡的 intent
    const secondCard = pending[1]!
    clock.advance(1_000)
    confirmations.expireAllOnStartup()
    expect(
      audit
        .readAll()
        .some(
          (l) => l.phase === 'result' && l.originAuditId === secondCard.originAuditId && l.resultState === 'expired',
        ),
    ).toBe(true)

    // expireStale 同样闭合超时 tool_call 卡
    const staleIntent = audit.appendIntent({ clientId: CLIENT, capability: 'page_act', tier: 'act' })
    const staleCard = confirmations.create({
      clientId: CLIENT,
      clientDisplayName: 'Harness',
      capability: 'page_act',
      tier: 'act',
      description: 'act',
      args: { tabId: TAB_OWNED, kind: 'click', ref: 'n1' },
      target: { sessionId: SES_A, tabId: TAB_OWNED },
      originAuditId: staleIntent.auditId,
    })
    clock.set(staleCard.record.expiresAt + 1)
    expect(confirmations.expireStale()).toBe(1)
    expect(
      audit
        .readAll()
        .some((l) => l.phase === 'result' && l.originAuditId === staleIntent.auditId && l.resultState === 'expired'),
    ).toBe(true)
  })
})

describe('CP-C11(a)：多会话实体冻结全部 additionalSessionIds', () => {
  it('实体绑定 [s1, s2, s3] 批准后改为 [s1, s2, s4]，重调消费被 PARAMS_MISMATCH 拒绝', async () => {
    const { registry, gate, confirmations, entities } = createBaseHarness()
    registry.register({
      id: 'alpha_multi_write',
      tier: 'data.write',
      targetKind: 'entity',
      description: '多会话写操作',
      inputSchema: {
        type: 'object',
        properties: { entityRef: { type: 'string' } },
        required: ['entityRef'],
        additionalProperties: false,
      },
      handler: () => ({ ok: true }),
    })

    const first = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'alpha_multi_write',
      rawInput: { entityRef: 'workspace.shop:shp_multi' },
    })
    expect(first.ok).toBe(false)
    if (first.ok) throw new Error('expected confirmation')
    const confId = String(first.error.details?.confirmationId)
    confirmations.approve(confId, 'once')

    // 批准后、消费前变更第 3 个关联会话：SES_C -> SES_D
    entities['workspace.shop:shp_multi'] = {
      sessionId: SES_A,
      sessionIds: [SES_A, SES_B, SES_D],
      packageId: 'alpha',
    }

    const replay = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'alpha_multi_write',
      rawInput: { entityRef: 'workspace.shop:shp_multi' },
      confirmationId: confId,
    })
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error.code).toBe('PARAMS_MISMATCH')
  })
})

describe('CP-C12：Schema 边界校验与动态注册前置校验', () => {
  it('ControlGate 拒绝非对象 rawInput、read 能力携带 confirmationId 与非字符串 confirmationId', async () => {
    const { registry, gate } = createBaseHarness()
    registry.bind('session_list', (() => ({ sessions: [] })) as never)
    registry.bind('tab_open', (() => ({ tabId: 'tab_new' })) as never)

    for (const badInput of [123, 'str', [], null]) {
      const res = await gate.execute({
        caller: clientCaller(),
        capabilityId: 'session_list',
        rawInput: badInput,
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('INVALID_INPUT')
    }

    const readWithEvilConf = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'session_list',
      rawInput: { confirmationId: { evil: 1 } },
    })
    expect(readWithEvilConf.ok).toBe(false)
    if (!readWithEvilConf.ok) expect(readWithEvilConf.error.code).toBe('INVALID_INPUT')

    const readWithStrConf = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'session_list',
      rawInput: { confirmationId: 'conf_1' },
    })
    expect(readWithStrConf.ok).toBe(false)
    if (!readWithStrConf.ok) expect(readWithStrConf.error.code).toBe('INVALID_INPUT')

    const actWithObjConf = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'tab_open',
      rawInput: { sessionId: SES_A, confirmationId: { evil: 1 } },
    })
    expect(actWithObjConf.ok).toBe(false)
    if (!actWithObjConf.ok) expect(actWithObjConf.error.code).toBe('INVALID_INPUT')
  })

  it('json-schema 对 additionalProperties: true 的原型链键（toString/constructor）不崩溃', async () => {
    const { registry, gate } = createBaseHarness()
    const openSchema: JsonSchema = {
      type: 'object',
      properties: { entityRef: { type: 'string' } },
      required: ['entityRef'],
      additionalProperties: true,
    }
    registry.register({
      id: 'pkg_open',
      tier: 'read',
      targetKind: 'entity',
      description: '开放扩展字段',
      inputSchema: openSchema,
      handler: () => ({ ok: true }),
    })
    const res = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'pkg_open',
      rawInput: { entityRef: 'workspace.shop:shp_1', toString: 'x', constructor: 'y' },
    })
    expect(res.ok).toBe(true)
  })

  it('CapabilityRegistry.register 前置拒绝缺目标字段或无 schema 的有目标动态工具，保护 tools/list 不崩溃', () => {
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    expect(() =>
      registry.register({
        id: 'pkg_badEntity',
        tier: 'read',
        targetKind: 'entity',
        description: '缺少 entityRef',
        inputSchema: {
          type: 'object',
          properties: { foo: { type: 'string' } },
          required: [],
          additionalProperties: false,
        },
        handler: () => ({}),
      }),
    ).toThrow(GinkoError)

    expect(() =>
      registry.register({
        id: 'pkg_noSchemaEntity',
        tier: 'read',
        targetKind: 'entity',
        description: '完全缺少 schema',
        handler: () => ({}),
      }),
    ).toThrow(GinkoError)

    // 全局 buildToolList 保持可用
    expect(buildToolList(registry.list()).length).toBeGreaterThan(0)
  })
})

describe('CP-C13：AuditLog.recentLines 在重启后并发 appendIntentAsync + readRecent 下无重复 auditSeq', () => {
  it('writeSync 后 fdatasync 挂起期间 readRecent 从盘读到同一行，落盘后 commitInMemory 不产生重复 seq', async () => {
    const dir = makeAuditDir()
    const clock = new ManualClock(Date.UTC(2026, 4, 1, 0, 0, 0))
    const seed = new AuditLog({ dir, clock })
    seed.appendEvent({ clientId: CLIENT, capability: 'seed.1', tier: 'read' })
    seed.appendEvent({ clientId: CLIENT, capability: 'seed.2', tier: 'read' })
    seed.close()

    const files = new Map<string, string>()
    let releaseSync!: () => void
    const syncStarted = new Promise<void>((resolve) => {
      releaseSync = resolve
    })
    let finishSync!: () => void
    const syncGate = new Promise<void>((resolve) => {
      finishSync = resolve
    })

    // 包装真实盘文件：writeSync 先落盘，再挂起 fdatasync
    const { readFileSync, appendFileSync, readdirSync, existsSync, mkdirSync } =
      require('node:fs') as typeof import('node:fs')
    const writer: AuditWriter = {
      ensureDir: (p) => mkdirSync(p, { recursive: true }),
      appendLine: (fp, line) => appendFileSync(fp, line),
      appendLinesDurably: (fp, lines) => {
        for (const line of lines) appendFileSync(fp, line)
        releaseSync()
        return syncGate
      },
      readFile: (fp) => readFileSync(fp, 'utf8'),
      readTailLines: (fp, maxLines) => {
        const raw = readFileSync(fp, 'utf8').trim()
        return raw === '' ? [] : raw.split('\n').slice(-maxLines)
      },
      readdir: (d) => readdirSync(d),
      exists: (fp) => existsSync(fp),
    }
    void files

    const reopened = new AuditLog({ dir, clock, writer })
    const pIntent = reopened.appendIntentAsync({
      clientId: CLIENT,
      capability: 'page_act',
      tier: 'act',
    })
    await syncStarted

    // 此时 seq=3 已写盘但 fdatasync 尚未完成；readRecent 从盘加载 [1, 2, 3]
    const duringSync = reopened.readRecent(10)
    expect(duringSync.map((l) => l.auditSeq)).toEqual([1, 2, 3])

    // fdatasync 完成后 commitInMemory(seq=3) 不得把 seq=3 再 push 一遍
    finishSync()
    await pIntent
    const afterSync = reopened.readRecent(10)
    expect(afterSync.map((l) => l.auditSeq)).toEqual([1, 2, 3])
    reopened.close()
  })
})
