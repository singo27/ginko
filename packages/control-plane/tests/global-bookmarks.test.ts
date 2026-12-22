import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManualClock, MemoryBrowserStore, newId } from '@ginko/browser-core'
import {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  GrantService,
  M1_CAPABILITY_SPECS,
  openGrantRequestConfirmation,
} from '../src/index'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function setupHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-global-bm-'))
  tempDirs.push(dir)
  const clock = new ManualClock(1_700_000_000_000)
  const store = new MemoryBrowserStore()
  const sesId = newId('ses', clock.now())
  store.insertSession({
    id: sesId,
    name: '测试身份',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: `session:${sesId}`,
    storagePath: `/tmp/ginko/${sesId}`,
    health: 'unknown',
    identityEpoch: 0,
    identityFingerprint: 'generic',
    policy: { downloads: true, devicePermissions: {}, evaluate: false },
    createdAt: clock.now(),
    lastUsedAt: clock.now(),
    pinned: false,
    position: 0,
  })
  const audit = new AuditLog({ dir, clock })
  const grants = new GrantService({ store, clock })
  const confirmations = new ConfirmationService({
    store,
    clock,
    grants,
    hmacKey: Buffer.alloc(32, 7),
  })
  const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
  for (const id of [
    'bookmark_list',
    'bookmark_tree',
    'bookmark_add',
    'bookmark_createFolder',
    'bookmark_move',
  ] as const) {
    registry.bind(id, async () => ({ ok: true }) as never)
  }
  const globalFolder = store.createBookmarkFolder({
    scope: 'global',
    sessionId: null,
    parentId: '',
    root: 'toolbar',
    kind: 'folder',
    title: '全局文件夹',
    createdAt: clock.now(),
  })
  const sessionFolder = store.createBookmarkFolder({
    scope: 'session',
    sessionId: sesId,
    parentId: '',
    root: 'toolbar',
    kind: 'folder',
    title: '身份文件夹',
    createdAt: clock.now(),
  })

  const gate = new ControlGate({
    registry,
    grants,
    confirmations,
    audit,
    clock,
    lookups: {
      resolveWindowActiveTarget: () => ({ sessionId: sesId, tabId: 'tab_focus' }),
      lookupTab: () => null,
      lookupBookmark: (bookmarkId) => {
        const node = store.getBookmarkNode(bookmarkId)
        if (node === null) return null
        return node.scope === 'global'
          ? { scope: 'global', sessionId: null }
          : { scope: 'session', sessionId: node.sessionId! }
      },
      lookupDownload: () => null,
      lookupSession: (id) => store.getSession(id) !== null,
    },
  })

  return { store, sesId, audit, grants, confirmations, gate, globalFolder, sessionFolder }
}

describe('ControlGate：双作用域书签与显式 scope.global（0061 / 0063）', () => {
  it('单身份只读 Grant 不隐式授予全局书签读取；显式 scope.global=true 获批后可读，但写仍必走确认卡', async () => {
    const { gate, audit, grants, confirmations, sesId } = setupHarness()
    const caller = { kind: 'client' as const, clientId: 'mcp_1', displayName: 'Codex' }

    const deniedNoGrant = await gate.execute({
      caller,
      capabilityId: 'bookmark_list',
      rawInput: { scope: 'global' },
    })
    expect(deniedNoGrant).toMatchObject({ ok: false, error: { code: 'GRANT_DENIED' } })

    grants.createFromTemplate({
      clientId: 'mcp_1',
      template: 'readonly',
      sessions: [sesId],
      origins: [],
    })

    // 0063：仅持有单身份 sessions 的 Grant 不再隐式放行全局书签读取
    const deniedSessionOnly = await gate.execute({
      caller,
      capabilityId: 'bookmark_list',
      rawInput: { scope: 'global' },
    })
    expect(deniedSessionOnly).toMatchObject({ ok: false, error: { code: 'GRANT_DENIED' } })

    // 通过纯全局 grant_request（sessions=[], origins=[], global=true）申请并批准
    const opened = openGrantRequestConfirmation({
      confirmations,
      audit,
      clientId: 'mcp_1',
      clientDisplayName: 'Codex',
      capabilities: ['bookmark_list', 'bookmark_tree'],
      sessions: [],
      origins: [],
      global: true,
      reason: '读取全局常用书签',
    })
    const reqCard = confirmations.get(opened.confirmationId)!
    expect(reqCard.sixElementsJson).toContain('全局书签（所有身份共享）')
    expect(confirmations.toSummary(reqCard, 'Codex').longTermAllowed).toBe(true)
    const approved = confirmations.approve(opened.confirmationId, 'forever')
    expect(approved.status).toBe('approved_grant')
    expect(grants.get(approved.grantId!)?.scope.global).toBe(true)

    const allowed = await gate.execute({
      caller,
      capabilityId: 'bookmark_list',
      rawInput: { scope: 'global' },
    })
    expect(allowed.ok).toBe(true)
  })

  it('绑店无端点会话出卡时在六要素中诚实披露 entity_bound_no_endpoints（0063）', async () => {
    const { store, sesId, audit, grants, confirmations } = setupHarness()
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    registry.bind('tab_open', async () => ({ tabId: 'tab_new' }) as never)
    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock: new ManualClock(1_700_000_000_000),
      lookups: {
        resolveWindowActiveTarget: () => ({ sessionId: sesId }),
        lookupTab: () => null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: (id) => store.getSession(id) !== null,
        lookupWriteGateStatus: () => 'entity_bound_no_endpoints',
      },
    })
    const res = await gate.execute({
      caller: { kind: 'client', clientId: 'mcp_bound', displayName: 'Codex' },
      capabilityId: 'tab_open',
      rawInput: { sessionId: sesId, url: 'https://fxg.portal-alpha.com/' },
    })
    expect(res).toMatchObject({ ok: false, error: { code: 'CONFIRMATION_REQUIRED' } })
    if (res.ok) throw new Error('expected CONFIRMATION_REQUIRED')
    const confId = (res.error.details as { confirmationId: string }).confirmationId
    const card = confirmations.get(confId)!
    expect(card.sixElementsJson).toContain('未挂载平台写端点闸门规则')
    expect(card.sixElementsJson).not.toContain('entity_bound_no_endpoints')
    expect(confirmations.toSummary(card, 'Codex').writeGateStatus).toBe('entity_bound_no_endpoints')
  })

  it('MCP 缺 sessionId 且未指定 scope=global 时拒绝回退焦点身份（I2）', async () => {
    const { gate } = setupHarness()
    const caller = { kind: 'client' as const, clientId: 'mcp_1', displayName: 'Codex' }

    const missing = await gate.execute({
      caller,
      capabilityId: 'bookmark_list',
      rawInput: {},
    })
    expect(missing).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  })

  it('scope=global 与 sessionId 混传、或对全局书签传 sessionId 一律 INVALID_INPUT', async () => {
    const { gate, sesId, globalFolder } = setupHarness()
    const caller = { kind: 'client' as const, clientId: 'mcp_1', displayName: 'Codex' }

    const conflictList = await gate.execute({
      caller,
      capabilityId: 'bookmark_list',
      rawInput: { scope: 'global', sessionId: sesId },
    })
    expect(conflictList).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })

    const conflictMove = await gate.execute({
      caller,
      capabilityId: 'bookmark_move',
      rawInput: { bookmarkId: globalFolder.id, sessionId: sesId, parentId: '', root: 'toolbar' },
    })
    expect(conflictMove).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  })

  it('MCP 写全局书签（含跨作用域 move）必出带「全局书签」标记的确认卡', async () => {
    const { gate, grants, sesId, sessionFolder, confirmations } = setupHarness()
    const caller = { kind: 'client' as const, clientId: 'mcp_1', displayName: 'Codex' }
    grants.createFromTemplate({
      clientId: 'mcp_1',
      template: 'autobrowse',
      sessions: [sesId],
      origins: ['https://example.com'],
    })

    const addRes = await gate.execute({
      caller,
      capabilityId: 'bookmark_add',
      rawInput: { scope: 'global', title: 'Ginko', url: 'https://ginko.example/' },
    })
    expect(addRes).toMatchObject({ ok: false, error: { code: 'CONFIRMATION_REQUIRED' } })
    if (addRes.ok) throw new Error('expected CONFIRMATION_REQUIRED')
    const addConfId = (addRes.error.details as { confirmationId: string }).confirmationId
    const addCard = confirmations.listPending().find((c) => c.id === addConfId)
    expect(addCard?.sixElementsJson).toContain('全局书签（所有身份共享）')
    const addSummary = confirmations.toSummary(addCard!, 'Codex')
    expect(addSummary.sessionName).toBe('全局书签')
    expect(addSummary.longTermAllowed).toBe(false)
    expect(() => confirmations.approve(addConfId, 'day')).toThrow(/仅这次/)

    const moveRes = await gate.execute({
      caller,
      capabilityId: 'bookmark_move',
      rawInput: {
        bookmarkId: sessionFolder.id,
        parentId: '',
        root: 'toolbar',
        targetScope: 'global',
      },
    })
    expect(moveRes).toMatchObject({ ok: false, error: { code: 'CONFIRMATION_REQUIRED' } })
    if (moveRes.ok) throw new Error('expected CONFIRMATION_REQUIRED')
    const moveConfId = (moveRes.error.details as { confirmationId: string }).confirmationId
    const moveCard = confirmations.listPending().find((c) => c.id === moveConfId)
    expect(moveCard?.sixElementsJson).toContain('全局书签（所有身份共享）')
    expect(confirmations.toSummary(moveCard!, 'Codex').longTermAllowed).toBe(false)
  })

  it('跨身份 bookmark_move 必须同时授权源与目标身份，且省略 targetScope 传 targetSessionId 报 INVALID_INPUT', async () => {
    const { store, gate, grants, sesId, sessionFolder, confirmations } = setupHarness()
    const sesB = newId('ses', 1_700_000_000_100)
    store.insertSession({
      id: sesB,
      name: '目标身份 B',
      color: 'crimson',
      platform: 'generic',
      proxy: { mode: 'system' },
      partitionKey: `session:${sesB}`,
      storagePath: `/tmp/ginko/${sesB}`,
      health: 'unknown',
      identityEpoch: 0,
      identityFingerprint: 'generic',
      policy: { downloads: true, devicePermissions: {}, evaluate: false },
      createdAt: 1_700_000_000_100,
      lastUsedAt: 1_700_000_000_100,
      pinned: false,
      position: 1,
    })
    const caller = { kind: 'client' as const, clientId: 'mcp_cross', displayName: 'Codex' }
    grants.createFromRequest({
      clientId: 'mcp_cross',
      capabilities: ['bookmark_move'],
      sessions: [sesId],
      origins: [],
      expiresAt: null,
    })

    // 省略 targetScope 但传入 targetSessionId -> INVALID_INPUT
    const missingScope = await gate.execute({
      caller,
      capabilityId: 'bookmark_move',
      rawInput: {
        bookmarkId: sessionFolder.id,
        parentId: '',
        root: 'toolbar',
        targetSessionId: sesB,
      },
    })
    expect(missingScope).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })

    // 仅持有源身份 Grant 时跨身份移动到 sesB -> 必出确认卡（不可免卡放行）
    const crossDenied = await gate.execute({
      caller,
      capabilityId: 'bookmark_move',
      rawInput: {
        bookmarkId: sessionFolder.id,
        parentId: '',
        root: 'toolbar',
        targetScope: 'session',
        targetSessionId: sesB,
      },
    })
    expect(crossDenied).toMatchObject({ ok: false, error: { code: 'CONFIRMATION_REQUIRED' } })
    if (crossDenied.ok) throw new Error('expected CONFIRMATION_REQUIRED')
    const crossConfId = (crossDenied.error.details as { confirmationId: string }).confirmationId
    const crossCard = confirmations.listPending().find((c) => c.id === crossConfId)
    expect(crossCard?.sixElementsJson).toContain(`目标身份 ${sesB}`)
    expect(confirmations.toSummary(crossCard!, 'Codex').longTermAllowed).toBe(false)

    // 同时持有源与目标身份 Grant 后放行
    grants.createFromRequest({
      clientId: 'mcp_cross',
      capabilities: ['bookmark_move'],
      sessions: [sesId, sesB],
      origins: [],
      expiresAt: null,
    })
    const crossAllowed = await gate.execute({
      caller,
      capabilityId: 'bookmark_move',
      rawInput: {
        bookmarkId: sessionFolder.id,
        parentId: '',
        root: 'toolbar',
        targetScope: 'session',
        targetSessionId: sesB,
      },
    })
    expect(crossAllowed.ok).toBe(true)
  })
})
