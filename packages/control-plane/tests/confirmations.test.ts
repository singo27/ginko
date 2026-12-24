/**
 * 确认卡服务单测（control-plane §5 / 0028）：
 * 六要素脱敏、去重、单一执行者 CAS、渐进授权、写类仅「仅这次」、过期恢复语义。
 */
import { describe, expect, it } from 'vitest'
import { MemoryBrowserStore } from '@ginko/browser-core'
import { ManualClock } from '@ginko/browser-core'
import { ConfirmationService, hmacSensitiveParam, paramsHashOf } from '../src/confirmations'
import { GrantService } from '../src/grants'
import { CONFIRMATION_TTL_MS, MAX_PENDING_CONFIRMATIONS_PER_CLIENT } from '@ginko/browser-core'
import { GinkoError } from '@ginko/browser-core'

const SESSION = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'

const TEST_HMAC_KEY = Buffer.alloc(32, 9)

function setup() {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const grants = new GrantService({ store, clock })
  const confirmations = new ConfirmationService({ store, clock, grants, hmacKey: TEST_HMAC_KEY })
  let counter = 0
  return { store, clock, grants, confirmations, next: () => `conf_${++counter}` }
}

function createInput(overrides: Record<string, unknown> = {}) {
  return {
    clientId: 'harness:one',
    clientDisplayName: '运营主力 Claude',
    capability: 'tab_open',
    tier: 'act' as const,
    description: '在当前身份新开一个标签',
    args: { sessionId: SESSION, url: 'https://fxg.portal-alpha.com/goods', password: 'hunter2-secret' },
    target: { sessionId: SESSION },
    originAuditId: 'aud_1',
    ...overrides,
  }
}

describe('ConfirmationService：六要素、去重与状态机', () => {
  it('生卡：状态 pending、六要素机械生成、敏感值脱敏、明文不落库', () => {
    const { store, confirmations, next } = setup()
    const created = confirmations.create({ ...createInput(), id: next() } as never)
    expect(created.record.status).toBe('pending')
    const six = created.sixElements
    expect(six.whatToDo).toContain('标签')
    expect(six.paramsRedacted).not.toContain('hunter2')
    const persisted = JSON.stringify(store.getConfirmation(created.record.id))
    expect(persisted).not.toContain('hunter2')
    expect(created.record.frozenParamsJson).not.toContain('hunter2')
    expect(created.record.paramsRedactedJson).not.toContain('password')
    expect(created.record.expiresAt).toBe(1_700_000_000_000 + CONFIRMATION_TTL_MS)
  })

  it('同参数重复调用复用同一张卡（去重键）', () => {
    const { confirmations } = setup()
    const first = confirmations.create(createInput() as never)
    const second = confirmations.create(createInput() as never)
    expect(second.record.id).toBe(first.record.id)
    expect(confirmations.listPending()).toHaveLength(1)
  })

  it('去重按 mode 区分：gate_request 卡不与 tool_call 卡复用', () => {
    const { confirmations } = setup()
    const tool = confirmations.create(createInput() as never)
    const gate = confirmations.create(createInput({ mode: 'gate_request' }) as never)
    expect(gate.record.id).not.toBe(tool.record.id)
    expect(confirmations.listPending()).toHaveLength(2)
  })

  it('待决卡上限触发 CAPACITY', () => {
    const { confirmations } = setup()
    for (let index = 0; index < MAX_PENDING_CONFIRMATIONS_PER_CLIENT; index += 1) {
      confirmations.create(
        createInput({
          args: { sessionId: SESSION, url: `https://fxg.portal-alpha.com/goods/${index}` },
        }) as never,
      )
    }
    expect(() =>
      confirmations.create(
        createInput({ args: { sessionId: SESSION, url: 'https://fxg.portal-alpha.com/goods/overflow' } }) as never,
      ),
    ).toThrow(GinkoError)
  })

  it('「仅这次」：批准 -> approved_once -> 严格参数匹配后 CAS 消费唯一一次', () => {
    const { confirmations } = setup()
    const created = confirmations.create(createInput() as never)
    confirmations.approve(created.record.id, 'once')
    const frozen = confirmations.beginConsume({
      confirmationId: created.record.id,
      clientId: 'harness:one',
      capability: 'tab_open',
      args: frozenArgs(),
      target: { sessionId: SESSION },
    })
    expect(frozen.capability).toBe('tab_open')
    expect(frozen.args.password).toBe('hunter2-secret')
    expect(confirmations.get(created.record.id)?.status).toBe('consuming')
    confirmations.finishConsume(created.record.id)
    expect(confirmations.get(created.record.id)?.status).toBe('consumed')
    // 重复消费被拒绝
    expect(() =>
      confirmations.beginConsume({
        confirmationId: created.record.id,
        clientId: 'harness:one',
        capability: 'tab_open',
        args: frozenArgs(),
        target: { sessionId: SESSION },
      }),
    ).toThrow(GinkoError)
  })

  it('参数 / 目标 / 客户端失配 -> PARAMS_MISMATCH 或 NOT_FOUND', () => {
    const { confirmations } = setup()
    const created = confirmations.create(createInput() as never)
    confirmations.approve(created.record.id, 'once')
    expect(() =>
      confirmations.beginConsume({
        confirmationId: created.record.id,
        clientId: 'harness:one',
        capability: 'tab_open',
        args: { sessionId: SESSION, url: 'https://evil.example.com/' },
        target: { sessionId: SESSION },
      }),
    ).toThrow(GinkoError)
    expect(() =>
      confirmations.beginConsume({
        confirmationId: created.record.id,
        clientId: 'harness:other',
        capability: 'tab_open',
        args: frozenArgs(),
        target: { sessionId: SESSION },
      }),
    ).toThrow(GinkoError)
  })

  it('未批准直接消费 -> CONFIRMATION_REQUIRED', () => {
    const { confirmations } = setup()
    const created = confirmations.create(createInput() as never)
    expect(() =>
      confirmations.beginConsume({
        confirmationId: created.record.id,
        clientId: 'harness:one',
        capability: 'tab_open',
        args: frozenArgs(),
        target: { sessionId: SESSION },
      }),
    ).toThrow(GinkoError)
  })

  it('「今天 / 以后」：生成渐进 Grant 并置 approved_grant；写类只允许「仅这次」', () => {
    const { confirmations, grants } = setup()
    const created = confirmations.create(createInput() as never)
    const approved = confirmations.approve(created.record.id, 'day')
    expect(approved.status).toBe('approved_grant')
    expect(approved.grantId).toBeDefined()
    expect(grants.listForClient('harness:one')).toHaveLength(1)
    // 窗口级动作无站点目标：Grant origin 落空数组，不得回落 'all'（control-plane.md §3.1）
    expect(grants.listForClient('harness:one')[0]?.scope.origins).toEqual([])
    const siteCard = confirmations.create(
      createInput({
        args: { sessionId: SESSION, url: 'https://example.com/site' },
        target: { sessionId: SESSION, origin: 'https://example.com' },
      }) as never,
    )
    const siteApproved = confirmations.approve(siteCard.record.id, 'forever')
    expect(siteApproved.grantId).toBeDefined()
    const siteGrant = grants.listForClient('harness:one').find((grant) => grant.id === siteApproved.grantId)
    expect(siteGrant?.scope.origins).toEqual(['https://example.com'])

    const writeCard = confirmations.create(
      createInput({
        capability: 'platform.write.x',
        tier: 'platform.write',
        args: { sessionId: SESSION, amount: 100 },
      }) as never,
    )
    expect(() => confirmations.approve(writeCard.record.id, 'forever')).toThrow(GinkoError)
    expect(confirmations.approve(writeCard.record.id, 'once').status).toBe('approved_once')
  })

  it('拒绝 / 过期：rejected 与 expireStale（重启恢复语义）', () => {
    const { clock, confirmations } = setup()
    const rejectCard = confirmations.create(createInput() as never)
    confirmations.reject(rejectCard.record.id)
    expect(confirmations.get(rejectCard.record.id)?.status).toBe('rejected')

    const staleCard = confirmations.create(
      createInput({ args: { sessionId: SESSION, url: 'https://fxg.portal-alpha.com/other' } }) as never,
    )
    clock.advance(CONFIRMATION_TTL_MS + 1)
    const affected = confirmations.expireStale()
    expect(affected).toBeGreaterThanOrEqual(1)
    expect(confirmations.get(staleCard.record.id)?.status).toBe('expired')
    expect(() => confirmations.approve(staleCard.record.id, 'once')).toThrow(GinkoError)
  })

  it('page_act.value 落库脱敏、内存冻结仍保留原文', () => {
    const { store, confirmations } = setup()
    const created = confirmations.create(
      createInput({
        capability: 'page_act',
        args: { tabId: 'tab_aaaaaaaaaaaaaaaaaaaaaaaaaa', kind: 'fill', ref: 'n1', value: 'CANARY_SECRET' },
        target: { sessionId: SESSION, tabId: 'tab_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
        redactedArgsOverride: {
          tabId: 'tab_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          kind: 'fill',
          ref: 'n1',
          value: '[REDACTED]',
        },
      }) as never,
    )
    const persisted = JSON.stringify(store.getConfirmation(created.record.id))
    expect(persisted).not.toContain('CANARY_SECRET')
    expect(created.record.frozenParamsJson).toContain('[REDACTED]')
    const frozenPersisted = JSON.parse(created.record.frozenParamsJson) as {
      value?: { redacted?: string; hmac?: string }
    }
    expect(frozenPersisted.value).toEqual({
      redacted: '[REDACTED]',
      hmac: hmacSensitiveParam(TEST_HMAC_KEY, 'CANARY_SECRET'),
    })
    const redactedPersisted = JSON.parse(created.record.paramsRedactedJson) as { value?: unknown }
    expect(redactedPersisted.value).toBe('[REDACTED]')
    expect(created.record.paramsRedactedJson).not.toContain('hmac')
    confirmations.approve(created.record.id, 'once')
    const frozen = confirmations.beginConsume({
      confirmationId: created.record.id,
      clientId: 'harness:one',
      capability: 'page_act',
      args: { tabId: 'tab_aaaaaaaaaaaaaaaaaaaaaaaaaa', kind: 'fill', ref: 'n1', value: 'CANARY_SECRET' },
      target: { sessionId: SESSION, tabId: 'tab_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
    })
    expect(frozen.args.value).toBe('CANARY_SECRET')
    confirmations.finishConsume(created.record.id)
    expect(JSON.stringify(store.getConfirmation(created.record.id))).not.toContain('CANARY_SECRET')
  })

  it('收件箱摘要带客户端显示名与长期授权可用性', () => {
    const { confirmations } = setup()
    const created = confirmations.create(createInput() as never)
    const summary = confirmations.toSummary(created.record, '运营主力 Claude')
    expect(summary.clientDisplayName).toBe('运营主力 Claude')
    expect(summary.longTermAllowed).toBe(true)
    expect(summary.onceAllowed).not.toBe(false)
    expect(summary.sixElements.targetScope).toContain(SESSION)
  })

  it('超过 expiresAt 后未调 listPending 直接 approve / beginConsume 立即 CONFIRMATION_EXPIRED 且状态落 expired', () => {
    const { clock, confirmations } = setup()
    const created = confirmations.create(createInput() as never)
    clock.advance(CONFIRMATION_TTL_MS + 1)
    expect(() => confirmations.approve(created.record.id, 'once')).toThrow(GinkoError)
    expect(confirmations.get(created.record.id)?.status).toBe('expired')

    const second = confirmations.create(
      createInput({ args: { sessionId: SESSION, url: 'https://example.com/other' } }) as never,
    )
    confirmations.approve(second.record.id, 'once')
    clock.advance(CONFIRMATION_TTL_MS + 1)
    expect(() =>
      confirmations.beginConsume({
        confirmationId: second.record.id,
        clientId: 'harness:one',
        capability: 'tab_open',
        args: { sessionId: SESSION, url: 'https://example.com/other' },
        target: { sessionId: SESSION },
      }),
    ).toThrow(GinkoError)
    expect(confirmations.get(second.record.id)?.status).toBe('expired')
    try {
      confirmations.beginConsume({
        confirmationId: second.record.id,
        clientId: 'harness:one',
        capability: 'tab_open',
        args: { sessionId: SESSION, url: 'https://example.com/other' },
        target: { sessionId: SESSION },
      })
    } catch (error) {
      expect(error).toBeInstanceOf(GinkoError)
      expect((error as GinkoError).code).toBe('CONFIRMATION_EXPIRED')
    }
  })

  it('不同 hmacKey 产出不同 params_hash；grant_request 点 once 被 INVALID_INPUT 拒绝', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const grantsA = new GrantService({ store, clock })
    const keyA = Buffer.alloc(32, 1)
    const keyB = Buffer.alloc(32, 2)
    const confirmationsA = new ConfirmationService({ store, clock, grants: grantsA, hmacKey: keyA })
    const created = confirmationsA.create(createInput() as never)
    const hashA = created.record.paramsHash
    const hashB = paramsHashOf(
      'tab_open',
      { sessionId: SESSION, url: 'https://fxg.portal-alpha.com/goods', password: 'hunter2-secret' },
      { sessionId: SESSION },
      keyB,
    )
    expect(hashA).not.toBe(hashB)
    expect(hashA).toMatch(/^[0-9a-f]{64}$/)

    const grantCard = confirmationsA.create(
      createInput({
        capability: 'grant_request',
        tier: 'read',
        args: {
          capabilities: ['page_snapshot'],
          scope: { sessions: [SESSION], origins: ['https://example.com'] },
          reason: '分析页面',
        },
        target: { sessionId: SESSION, origin: 'https://example.com' },
        redactedArgsOverride: {
          capabilities: ['page_snapshot'],
          sessions: [SESSION],
          origins: ['https://example.com'],
          reasonLength: 4,
        },
      }) as never,
    )
    expect(confirmationsA.toSummary(grantCard.record, 'Harness').onceAllowed).toBe(false)
    expect(() => confirmationsA.approve(grantCard.record.id, 'once')).toThrow(GinkoError)
    try {
      confirmationsA.approve(grantCard.record.id, 'once')
    } catch (error) {
      expect((error as GinkoError).code).toBe('INVALID_INPUT')
      expect((error as GinkoError).message).toContain('本次允许')
    }
    expect(confirmationsA.get(grantCard.record.id)?.status).toBe('pending')
  })
})

function frozenArgs(): Record<string, unknown> {
  return { sessionId: SESSION, url: 'https://fxg.portal-alpha.com/goods', password: 'hunter2-secret' }
}

describe('ConfirmationService：supersede（标签收回 / 关闭后收口闸门卡）', () => {
  it('pending 与 approved_once 都能被 supersede，之后不可再批准 / 消费', () => {
    const { confirmations } = setup()
    const pending = confirmations.create(createInput() as never)
    expect(confirmations.supersede(pending.record.id)).toBe(true)
    expect(confirmations.get(pending.record.id)?.status).toBe('superseded')
    expect(() => confirmations.approve(pending.record.id, 'once')).toThrow(GinkoError)

    const approved = confirmations.create(createInput() as never)
    confirmations.approve(approved.record.id, 'once')
    expect(confirmations.supersede(approved.record.id)).toBe(true)
    expect(confirmations.get(approved.record.id)?.status).toBe('superseded')
  })

  it('未知 id / 已 superseded 返回 false（幂等收口）', () => {
    const { confirmations } = setup()
    expect(confirmations.supersede('conf_missing')).toBe(false)
    const created = confirmations.create(createInput() as never)
    expect(confirmations.supersede(created.record.id)).toBe(true)
    expect(confirmations.supersede(created.record.id)).toBe(false)
  })
})

describe('ConfirmationService：target 冻结借出代次', () => {
  it('借出代次变化后，已批准的「仅这次」卡不能在新一轮借出里消费', () => {
    const { confirmations } = setup()
    const created = confirmations.create(
      createInput({
        capability: 'page_act',
        target: { sessionId: SESSION, tabId: 'tab_aaaaaaaaaaaaaaaaaaaaaaaaaa', lendGen: 2 },
      }) as never,
    )
    confirmations.approve(created.record.id, 'once')
    const args = createInput({ capability: 'page_act' }).args as Record<string, unknown>
    expect(() =>
      confirmations.beginConsume({
        confirmationId: created.record.id,
        clientId: 'harness:one',
        capability: 'page_act',
        args,
        target: { sessionId: SESSION, tabId: 'tab_aaaaaaaaaaaaaaaaaaaaaaaaaa', lendGen: 3 },
      }),
    ).toThrow(/目标|不一致|PARAMS_MISMATCH/)
  })
})

describe('ConfirmationService：去重时效与卡片 Grant origin', () => {
  it('过期 pending 卡不再参与去重（避免批准必过期的卡）', () => {
    const { clock, confirmations } = setup()
    const first = confirmations.create(createInput() as never)
    clock.advance(CONFIRMATION_TTL_MS + 1)
    expect(confirmations.findPendingDuplicate(createInput() as never)).toBeNull()
    const second = confirmations.create(createInput() as never)
    expect(second.record.id).not.toBe(first.record.id)
  })

  it('https 目标落显式 origin；不可表示的 origin 明确拒绝长期授权，仍可「仅这次」', () => {
    const { confirmations, grants } = setup()
    const httpsCard = confirmations.create(
      createInput({ target: { sessionId: SESSION, origin: 'https://shop.example.com' } }) as never,
    )
    expect(confirmations.approve(httpsCard.record.id, 'day').status).toBe('approved_grant')
    expect(grants.listForClient('harness:one')[0]?.scope.origins).toEqual(['https://shop.example.com'])

    const httpCard = confirmations.create(
      createInput({
        args: { sessionId: SESSION, url: 'http://shop.example.com/goods' },
        target: { sessionId: SESSION, origin: 'http://shop.example.com' },
      }) as never,
    )
    expect(() => confirmations.approve(httpCard.record.id, 'day')).toThrow(/不支持长期授权/)
    expect(confirmations.approve(httpCard.record.id, 'once').status).toBe('approved_once')

    const evilCard = confirmations.create(
      createInput({
        args: { sessionId: SESSION, url: 'http://localhost.evil.com/' },
        target: { sessionId: SESSION, origin: 'http://localhost.evil.com' },
      }) as never,
    )
    expect(() => confirmations.approve(evilCard.record.id, 'forever')).toThrow(/不支持长期授权/)
  })
})
