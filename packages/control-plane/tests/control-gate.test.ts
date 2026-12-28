/**
 * ControlGate 八步管线：P0-1 金丝雀、P0-2 越权、零死锁、人侧审计（docs/design/02-control/control-plane.md）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GinkoError, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import type { JsonSchema } from '@ginko/desktop-contracts'
import { AuditLog } from '../src/audit-log'
import { CapabilityRegistry } from '../src/capabilities'
import { M1_CAPABILITY_SPECS } from '../src/capability-catalog'
import { ConfirmationService } from '../src/confirmations'
import { ControlGate, type TabLookup } from '../src/control-gate'
import { GrantService } from '../src/grants'
import { buildToolList, TOOL_INPUT_SCHEMAS } from '../src/tool-schemas'

const SES_A = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'
const SES_B = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb'
const TAB_HUMAN = 'tab_human_aaaaaaaaaaaaaaaaaa'
const TAB_OWNED = 'tab_owned_aaaaaaaaaaaaaaaaaa'
const TAB_OTHER = 'tab_other_aaaaaaaaaaaaaaaaaa'
const BM_A = 'bm_aaaaaaaaaaaaaaaaaaaaaaaaaa'
const DL_A = 'dl_aaaaaaaaaaaaaaaaaaaaaaaaaa'
const CLIENT = 'harness:one'
const OTHER_CLIENT = 'harness:two'
const CANARY = 'CANARY_SECRET_P0_1'
const WINDOW = 'win_1'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function auditDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-gate-'))
  tempDirs.push(dir)
  return join(dir, 'audit')
}

function tab(tabId: string, sessionId: string, owner: TabLookup['owner']): TabLookup {
  return {
    tabId,
    sessionId,
    owner,
    origin: 'https://example.com',
    windowId: WINDOW,
  }
}

function minArgs(schema: JsonSchema): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  for (const key of schema.required) {
    const property = schema.properties[key]
    if (property === undefined) continue
    if (property.type === 'string') {
      if (key === 'sessionId') args[key] = SES_A
      else if (key === 'tabId') args[key] = TAB_OWNED
      else if (key === 'bookmarkId') args[key] = BM_A
      else if (key === 'downloadId') args[key] = DL_A
      else if (key === 'url' || key === 'origin') args[key] = 'https://example.com/'
      else if (key === 'kind') args[key] = 'click'
      else if (key === 'ref') args[key] = 'n1'
      else if (property.enum !== undefined) args[key] = property.enum[0]
      else args[key] = 'x'
    } else if (property.type === 'boolean') args[key] = true
    else if (property.type === 'number' || property.type === 'integer') args[key] = property.minimum ?? 1
    else if (property.type === 'object' && 'properties' in property) {
      const nested: Record<string, unknown> = {}
      for (const nestedKey of property.required) {
        const nestedProp = property.properties[nestedKey]
        if (nestedProp?.type === 'string') nested[nestedKey] = nestedProp.enum?.[0] ?? 'x'
        else if (nestedProp?.type === 'boolean') nested[nestedKey] = true
        else nested[nestedKey] = 1
      }
      args[key] = nested
    } else if (property.type === 'array') args[key] = []
  }
  return args
}

function setup(options: { lastActValue?: { value?: string }; evaluateSessions?: Set<string> } = {}) {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const grants = new GrantService({ store, clock })
  const confirmations = new ConfirmationService({ store, clock, grants })
  const audit = new AuditLog({ dir: auditDir(), clock })
  const lastAct = options.lastActValue ?? {}
  const createSessionCalls: unknown[][] = []
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
  for (const spec of M1_CAPABILITY_SPECS) {
    registry.bind(spec.id, ((input: unknown, ctx: { clientId: string; windowId: string }) => {
      if (spec.id === 'page_act') {
        lastAct.value = (input as { value?: string }).value
        return { ok: true, interceptedWrites: [] }
      }
      if (spec.id === 'session_list') return { sessions: [] }
      if (spec.id === 'tab_list') return { tabs: [] }
      if (spec.id === 'bookmark_list') return { bookmarks: [] }
      if (spec.id === 'history_search') return { entries: [] }
      if (spec.id === 'download_list') return { downloads: [] }
      if (spec.id === 'page_snapshot') {
        return {
          untrusted: true,
          origin: 'https://example.com',
          url: 'https://example.com/',
          docGen: 'g1',
          title: '',
          nodes: [],
          truncated: false,
          omitted: { nodes: 0, chars: 0 },
        }
      }
      if (spec.id === 'tab_open') return { tabId: 'tab_opened' }
      if (spec.id === 'bookmark_add') {
        return {
          bookmark: { bookmarkId: 'bm_new', sessionId: SES_A, title: 't', url: 'https://example.com/', folder: '' },
        }
      }
      if (spec.id === 'history_clear') return { deletedCount: 1 }
      if (spec.id === 'session_create') {
        createSessionCalls.push([input, ctx.clientId, ctx.windowId])
        return { sessionId: SES_A }
      }
      if (spec.id === 'confirmation_approve') {
        const args = input as { confirmationId: string; mode: 'once' | 'day' | 'forever' }
        confirmations.approve(args.confirmationId, args.mode)
        return { ok: true }
      }
      if (spec.id === 'confirmation_reject') {
        confirmations.reject((input as { confirmationId: string }).confirmationId)
        return { ok: true }
      }
      if (spec.id === 'confirmation_status') {
        confirmations.expireStale()
        const confirmationId = (input as { confirmationId: string }).confirmationId
        const record = confirmations.get(confirmationId)
        if (record === null || record.clientId !== ctx.clientId) {
          throw new GinkoError('NOT_FOUND', `确认卡不存在：${confirmationId}`)
        }
        return {
          status: record.status,
          ...(record.resultingGrantId !== null ? { resultingGrantId: record.resultingGrantId } : {}),
          ...(record.status === 'rejected' ? { errorCode: 'GRANT_DENIED' } : {}),
          ...(record.status === 'expired' || record.status === 'superseded'
            ? { errorCode: 'CONFIRMATION_EXPIRED' }
            : {}),
        }
      }
      if (spec.id === 'grant_request') return { confirmationId: 'conf_requested' }
      if (spec.id === 'page_evaluate') {
        return { untrusted: true, origin: 'https://example.com', result: 1 }
      }
      return { ok: true }
    }) as never)
  }
  const gate = new ControlGate({
    registry,
    grants,
    confirmations,
    audit,
    clock,
    lookups: {
      resolveWindowActiveTarget: () => ({ sessionId: SES_A, tabId: TAB_HUMAN }),
      lookupTab: (tabId) => {
        if (tabId === TAB_HUMAN) return tab(TAB_HUMAN, SES_A, 'human')
        if (tabId === TAB_OWNED) return tab(TAB_OWNED, SES_A, { clientId: CLIENT })
        if (tabId === TAB_OTHER) return tab(TAB_OTHER, SES_A, { clientId: OTHER_CLIENT })
        return null
      },
      lookupBookmark: (id) =>
        id === BM_A ? { sessionId: SES_A } : id === 'bm_global' ? { scope: 'global', sessionId: null } : null,
      lookupDownload: (id) => (id === DL_A ? { sessionId: SES_A } : null),
      lookupSession: (id) => id === SES_A || id === SES_B,
      windowIdForSession: () => WINDOW,
      isPageEvaluateAllowed: (sessionId) => options.evaluateSessions?.has(sessionId) === true,
      lookupConfirmationTraceId: (id) => confirmations.traceIdOf(id) ?? null,
    },
  })
  return { store, grants, confirmations, audit, gate, registry, lastAct, createSessionCalls }
}

function clientCaller() {
  return { kind: 'client' as const, clientId: CLIENT, displayName: 'Harness' }
}

describe('ControlGate 审计 fail-closed', () => {
  it('result 落盘失败：客户端收到 STAGE_UNAVAILABLE + resultUnknown，严禁按成功返回', async () => {
    const { audit, gate } = setup()
    const original = audit.appendResult.bind(audit)
    ;(audit as unknown as { appendResult: () => never }).appendResult = () => {
      throw new Error('disk full')
    }
    const result = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'history_clear',
      rawInput: { sessionId: SES_A },
    })
    ;(audit as unknown as { appendResult: unknown }).appendResult = original
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('审计失败必须 fail-closed')
    expect(result.error.code).toBe('STAGE_UNAVAILABLE')
    expect(result.error.details?.resultUnknown).toBe(true)
  })
})

describe('ControlGate 确认卡去重', () => {
  it('同键重复越界调用复用同一张卡且只写一条 intent（不产生孤儿审计）', async () => {
    const { audit, gate } = setup()
    const raw = { tabId: TAB_OWNED, kind: 'click', ref: 'n1' }
    const first = await gate.execute({ caller: clientCaller(), capabilityId: 'page_act', rawInput: raw })
    const second = await gate.execute({ caller: clientCaller(), capabilityId: 'page_act', rawInput: raw })
    expect(first.ok).toBe(false)
    expect(second.ok).toBe(false)
    if (first.ok || second.ok) throw new Error('应当出卡')
    expect(first.error.details?.confirmationId).toBe(second.error.details?.confirmationId)
    const intents = audit.readAll().filter((line) => line.phase === 'intent' && line.capability === 'page_act')
    expect(intents).toHaveLength(1)
  })
})

describe('ControlGate Phase 0+1', () => {
  it('P0-1：无 Grant 的 page_act 建卡路径金丝雀不落盘，批准后重调拿到原文', async () => {
    const { store, confirmations, audit, gate, lastAct } = setup()
    const raw = { tabId: TAB_OWNED, kind: 'fill', ref: 'n1', value: CANARY }
    const denied = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_act',
      rawInput: raw,
    })
    expect(denied.ok).toBe(false)
    if (denied.ok) throw new Error('应当出卡')
    expect(denied.error.code).toBe('CONFIRMATION_REQUIRED')
    const confirmationId = denied.error.details?.confirmationId
    expect(typeof confirmationId).toBe('string')
    if (typeof confirmationId !== 'string') return
    const persisted = JSON.stringify(store.getConfirmation(confirmationId))
    expect(persisted).not.toContain(CANARY)
    expect(persisted).toContain('[REDACTED]')
    expect(JSON.stringify(audit.readAll())).not.toContain(CANARY)
    confirmations.approve(confirmationId, 'once')
    const executed = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_act',
      rawInput: raw,
      confirmationId,
    })
    expect(executed.ok).toBe(true)
    expect(lastAct.value).toBe(CANARY)
    expect(JSON.stringify(store.getConfirmation(confirmationId))).not.toContain(CANARY)
    expect(JSON.stringify(audit.readAll())).not.toContain(CANARY)
  })

  it('P0-2：伪造 sessionId、未声明字段、跨客户端读自有标签全部被拒', async () => {
    const { grants, gate } = setup()
    grants.createFromTemplate({
      clientId: CLIENT,
      template: 'readonly',
      sessions: [SES_B],
      origins: 'all',
    })
    const confusedTab = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_snapshot',
      rawInput: { tabId: TAB_HUMAN, sessionId: SES_B },
    })
    expect(confusedTab.ok).toBe(false)
    if (!confusedTab.ok) expect(confusedTab.error.code).toBe('INVALID_INPUT')

    const confusedBookmark = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'bookmark_remove',
      rawInput: { bookmarkId: BM_A, sessionId: SES_B },
    })
    expect(confusedBookmark.ok).toBe(false)
    if (!confusedBookmark.ok) expect(confusedBookmark.error.code).toBe('INVALID_INPUT')

    const extraField = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_snapshot',
      rawInput: { tabId: TAB_HUMAN, extra: true },
    })
    expect(extraField.ok).toBe(false)
    if (!extraField.ok) expect(extraField.error.code).toBe('INVALID_INPUT')

    const crossClient = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_snapshot',
      rawInput: { tabId: TAB_OTHER },
    })
    expect(crossClient.ok).toBe(false)
    if (!crossClient.ok) expect(crossClient.error.code).toBe('GRANT_DENIED')
  })

  it('遍历 tools/list：最小合法必填参调用不落入 no_target', async () => {
    const { gate, registry } = setup()
    const tools = buildToolList(registry.list())
    expect(tools.length).toBeGreaterThan(0)
    for (const tool of tools) {
      const schema = TOOL_INPUT_SCHEMAS[tool.name]
      expect(schema, tool.name).toBeDefined()
      if (schema === undefined) continue
      const result = await gate.execute({
        caller: clientCaller(),
        capabilityId: tool.name,
        rawInput: minArgs(schema),
      })
      const code = result.ok ? 'OK' : result.error.code
      const message = result.ok ? '' : result.error.message
      expect(message, `${tool.name} 落入 no_target：${code} ${message}`).not.toContain('必须显式传目标')
    }
  })

  it('人侧 confirmation_approve 保留业务 confirmationId，不当成 MCP 重调令牌', async () => {
    const { confirmations, gate } = setup()
    const created = confirmations.create({
      clientId: CLIENT,
      clientDisplayName: 'Harness',
      capability: 'tab_open',
      tier: 'act',
      description: '开标签',
      args: { sessionId: SES_A, url: 'https://example.com/' },
      target: { sessionId: SES_A },
      originAuditId: 'aud_1',
    })
    const result = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'confirmation_approve',
      rawInput: { confirmationId: created.record.id, mode: 'once' },
    })
    expect(result.ok).toBe(true)
    expect(confirmations.get(created.record.id)?.status).toBe('approved_once')
  })

  it('人侧 bookmark_add / history_clear / tab_close 审计含非空 sessionId、traceId、callId', async () => {
    const { audit, gate } = setup()
    const add = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'bookmark_add',
      rawInput: { title: '首页', url: 'https://example.com/' },
    })
    expect(add.ok).toBe(true)
    const clear = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'history_clear',
      rawInput: {},
    })
    expect(clear.ok).toBe(true)
    const close = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'tab_close',
      rawInput: { tabId: TAB_HUMAN },
    })
    expect(close.ok).toBe(true)
    const lines = audit.readAll().filter((line) => line.phase === 'intent')
    for (const capability of ['bookmark_add', 'history_clear', 'tab_close']) {
      const line = lines.find((item) => item.capability === capability)
      expect(line, capability).toBeDefined()
      if (line === undefined) continue
      expect(line.sessionId, capability).toBe(SES_A)
      expect(typeof line.traceId).toBe('string')
      expect(line.traceId).not.toBe('')
      expect(typeof line.callId).toBe('string')
      expect(line.callId).not.toBe('')
    }
  })

  it('confirmation_status 轮询闭环：pending → 批准 → approved_once', async () => {
    const { confirmations, gate } = setup()
    const created = confirmations.create({
      clientId: CLIENT,
      clientDisplayName: 'Harness',
      capability: 'tab_open',
      tier: 'act',
      description: '开标签',
      args: { sessionId: SES_A, url: 'https://example.com/' },
      target: { sessionId: SES_A },
      originAuditId: 'aud_status',
    })
    const pending = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'confirmation_status',
      rawInput: { confirmationId: created.record.id },
    })
    expect(pending.ok).toBe(true)
    if (pending.ok) expect(pending.data).toMatchObject({ status: 'pending' })
    confirmations.approve(created.record.id, 'once')
    const approved = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'confirmation_status',
      rawInput: { confirmationId: created.record.id },
    })
    expect(approved.ok).toBe(true)
    if (approved.ok) expect(approved.data).toMatchObject({ status: 'approved_once' })
    const foreign = await gate.execute({
      caller: { kind: 'client', clientId: OTHER_CLIENT, displayName: 'Other' },
      capabilityId: 'confirmation_status',
      rawInput: { confirmationId: created.record.id },
    })
    expect(foreign.ok).toBe(false)
    if (!foreign.ok) expect(foreign.error.code).toBe('NOT_FOUND')
  })

  it('confirmation_status 即使外层显式传 confirmationId 也不误入消费路径（pending / approved_once / approved_grant）', async () => {
    const { confirmations, gate } = setup()
    const firstTry = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'tab_open',
      rawInput: { sessionId: SES_A, url: 'https://example.com/', render: 'visible' },
    })
    expect(firstTry.ok).toBe(false)
    if (firstTry.ok) return
    expect(firstTry.error.code).toBe('CONFIRMATION_REQUIRED')
    const onceCardId = String(firstTry.error.details?.confirmationId)

    const pending = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'confirmation_status',
      rawInput: { confirmationId: onceCardId },
      confirmationId: onceCardId,
    })
    expect(pending.ok).toBe(true)
    if (pending.ok) expect(pending.data).toMatchObject({ status: 'pending' })

    confirmations.approve(onceCardId, 'once')
    const approvedOnce = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'confirmation_status',
      rawInput: { confirmationId: onceCardId },
      confirmationId: onceCardId,
    })
    expect(approvedOnce.ok).toBe(true)
    if (approvedOnce.ok) expect(approvedOnce.data).toMatchObject({ status: 'approved_once' })
    // 轮询不得消耗原确认卡：仍可用冻结参数成功消费一次。
    expect(confirmations.get(onceCardId)?.status).toBe('approved_once')
    const consumed = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'tab_open',
      rawInput: { sessionId: SES_A, url: 'https://example.com/', render: 'visible' },
      confirmationId: onceCardId,
    })
    expect(consumed.ok).toBe(true)
    expect(confirmations.get(onceCardId)?.status).toBe('consumed')

    const secondTry = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'tab_open',
      rawInput: { sessionId: SES_A, url: 'https://example.org/', render: 'background' },
    })
    expect(secondTry.ok).toBe(false)
    if (secondTry.ok) return
    const grantCardId = String(secondTry.error.details?.confirmationId)
    confirmations.approve(grantCardId, 'forever')
    const approvedGrant = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'confirmation_status',
      rawInput: { confirmationId: grantCardId },
      confirmationId: grantCardId,
    })
    expect(approvedGrant.ok).toBe(true)
    if (approvedGrant.ok) expect(approvedGrant.data).toMatchObject({ status: 'approved_grant' })
  })

  it('page_evaluate 默认锁死，确认卡不能突破；未开启会话恒 GRANT_DENIED', async () => {
    const { gate, confirmations } = setup()
    const denied = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_evaluate',
      rawInput: { tabId: TAB_OWNED, expression: '1+1' },
    })
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('GRANT_DENIED')
    const created = confirmations.create({
      clientId: CLIENT,
      clientDisplayName: 'Harness',
      capability: 'page_evaluate',
      tier: 'act',
      description: '执行表达式',
      args: { tabId: TAB_OWNED, expression: '1+1' },
      target: { sessionId: SES_A, tabId: TAB_OWNED },
      originAuditId: 'aud_eval',
    })
    confirmations.approve(created.record.id, 'once')
    const retry = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_evaluate',
      rawInput: { tabId: TAB_OWNED, expression: '1+1' },
      confirmationId: created.record.id,
    })
    expect(retry.ok).toBe(false)
    if (!retry.ok) expect(retry.error.code).toBe('GRANT_DENIED')
  })

  it('page_evaluate 仅在无绑定会话经人开启后放行', async () => {
    const { gate, grants } = setup({ evaluateSessions: new Set([SES_A]) })
    grants.createFromRequest({
      clientId: CLIENT,
      capabilities: ['page_evaluate'],
      sessions: [SES_A],
      origins: ['https://example.com'],
      expiresAt: null,
    })
    const allowed = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'page_evaluate',
      rawInput: { tabId: TAB_OWNED, expression: '1+1' },
    })
    expect(allowed.ok).toBe(true)
  })

  it('人侧 human-only 会话能力按 targetKind 补齐 sessionId（无需 MCP schema）', async () => {
    const { gate } = setup()
    const result = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'app_clearSiteData',
      rawInput: { origin: 'https://example.com' },
    })
    expect(result.ok).toBe(true)
  })

  it('human-only / viewAction 传入非法类型或未知字段被 Schema 校验拦截', async () => {
    const { gate } = setup()
    const extra = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'nav_go',
      rawInput: { input: 'https://example.com/', extra: true },
    })
    expect(extra.ok).toBe(false)
    if (!extra.ok) expect(extra.error.code).toBe('INVALID_INPUT')

    const badMode = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'confirmation_approve',
      rawInput: { confirmationId: 'conf_x', mode: 1 },
    })
    expect(badMode.ok).toBe(false)
    if (!badMode.ok) expect(badMode.error.code).toBe('INVALID_INPUT')

    const badTheme = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'ui_setThemePreference',
      rawInput: { preference: 'invalid' },
    })
    expect(badTheme.ok).toBe(false)
    if (!badTheme.ok) expect(badTheme.error.code).toBe('INVALID_INPUT')

    const extraView = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'ui_setThemePreference',
      rawInput: { preference: 'dark', unknown: true },
    })
    expect(extraView.ok).toBe(false)
    if (!extraView.ok) expect(extraView.error.code).toBe('INVALID_INPUT')
  })

  it('overlay 承载设置中心弹窗后可读写代理配置，调用主壳专属能力（如 session_reorder）仍 GRANT_DENIED', async () => {
    const { gate, audit } = setup()
    const listed = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'overlay' },
      capabilityId: 'proxy_profile_list',
      rawInput: {},
    })
    expect(listed.ok).toBe(true)

    const created = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'overlay' },
      capabilityId: 'proxy_profile_create',
      rawInput: { name: '住宅', protocol: 'http', host: '127.0.0.1', port: 7890 },
    })
    expect(created.ok).toBe(true)

    const reordered = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'overlay' },
      capabilityId: 'session_reorder',
      rawInput: { sessionIds: ['ses_1'] },
    })
    expect(reordered.ok).toBe(false)
    if (reordered.ok) throw new Error('unreachable')
    expect(reordered.error.code).toBe('GRANT_DENIED')
    expect(reordered.error.message).toContain('overlay')
    expect(
      audit.readAll().some((line) => line.capability === 'session_reorder' && line.resultCode === 'GRANT_DENIED'),
    ).toBe(true)
  })

  it('overlay 视图调用非白名单能力（如 tab_reorder）返回 GRANT_DENIED 并写拒绝审计', async () => {
    const { gate, audit } = setup()
    const result = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'overlay' },
      capabilityId: 'tab_reorder',
      rawInput: { tabId: 'tab_1', toIndex: 0 },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.error.code).toBe('GRANT_DENIED')
    const lines = audit.readAll()
    expect(lines.some((line) => line.capability === 'tab_reorder' && line.resultCode === 'GRANT_DENIED')).toBe(true)
  })

  it('session_create 把 clientId / windowId 传给 bridge；MCP 不带窗口', async () => {
    const { gate, grants, createSessionCalls } = setup()
    const human = await gate.execute({
      caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
      capabilityId: 'session_create',
      rawInput: { name: '人建身份' },
    })
    expect(human.ok).toBe(true)
    expect(createSessionCalls.at(-1)).toEqual([{ name: '人建身份' }, 'human', WINDOW])

    grants.createFromCard({
      clientId: CLIENT,
      capability: 'session_create',
      tier: 'system',
      mode: 'day',
    })
    const mcp = await gate.execute({
      caller: clientCaller(),
      capabilityId: 'session_create',
      rawInput: { name: '机建身份' },
    })
    expect(mcp.ok).toBe(true)
    expect(createSessionCalls.at(-1)).toEqual([{ name: '机建身份' }, CLIENT, ''])
  })

  it('human 调用全局书签增改移删（targetKind=bookmark）时不误注入活跃窗口 sessionId', async () => {
    const { gate } = setup()
    for (const [capabilityId, rawInput] of [
      ['bookmark_remove', { bookmarkId: 'bm_global' }],
      ['bookmark_update', { bookmarkId: 'bm_global', title: '新全局标题' }],
      ['bookmark_move', { bookmarkId: 'bm_global', parentId: '', root: 'other' }],
    ] as const) {
      const res = await gate.execute({
        caller: { kind: 'human', windowId: WINDOW, viewKind: 'chrome' },
        capabilityId,
        rawInput,
      })
      expect(res.ok, `${capabilityId} 应放行全局书签`).toBe(true)
    }
  })
})
