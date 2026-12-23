/**
 * `BrowserStore` 全端口契约对等测试套件（`MemoryBrowserStore` vs `:memory:` `SqliteBrowserStore`）。
 *
 * 每一条行为断言均以完全相同的输入、顺序与期望值同时在两个存储实现上执行，
 * 覆盖全 17 类子端口、错误码（`INVALID_INPUT` / `NOT_FOUND`）、排序稳定性、
 * `domainVersion` 递增、两段式墓碑级联与事务抛错回滚。
 */
import { describe, expect, it } from 'vitest'
import {
  createDefaultSessionPolicy,
  GinkoError,
  MemoryBrowserStore,
  newId,
  partitionKeyForSession,
  SOFTWARE_PROXY_SETTING_KEY,
  type BrowserStore,
  type ConfirmationRecord,
  type ErrorCode,
  type GrantRecord,
  type PairingRecord,
  type PersistedDecisionRecord,
  type Session,
} from '@ginko/browser-core'
import { SqliteBrowserStore } from '../../src/adapters/sqlite-store'

const NOW = 1_700_000_000_000

type StoreFactory = {
  readonly label: 'MemoryBrowserStore' | 'SqliteBrowserStore(:memory:)'
  readonly create: () => BrowserStore
}

const STORE_FACTORIES: readonly StoreFactory[] = [
  {
    label: 'MemoryBrowserStore',
    create: () => new MemoryBrowserStore(),
  },
  {
    label: 'SqliteBrowserStore(:memory:)',
    create: () => new SqliteBrowserStore({ dbPath: ':memory:', now: NOW }),
  },
]

function expectGinkoError(run: () => void, code: ErrorCode): void {
  let caught: unknown
  try {
    run()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(GinkoError)
  expect((caught as GinkoError).code).toBe(code)
}

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    name: `身份-${id}`,
    color: 'jade',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: partitionKeyForSession(id),
    storagePath: `/var/ginko-test/Partitions/session/${id}`,
    health: 'unknown',
    identityEpoch: 0,
    identityFingerprint: 'generic',
    policy: createDefaultSessionPolicy(),
    createdAt: NOW,
    lastUsedAt: NOW,
    pinned: false,
    position: 0,
    ...overrides,
  }
}

function makePairing(clientId: string, overrides: Partial<PairingRecord> = {}): PairingRecord {
  return {
    clientId,
    displayName: `Client ${clientId}`,
    harnessKind: 'codex',
    tokenSha256: `sha256:${clientId}`,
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
    targetJson: '{"sessionId":"ses_1","tabId":"tab_1","leaseGen":1,"identityEpoch":0,"lendGen":0}',
    paramsHash: `hash:${id}`,
    frozenParamsJson: '{"value":"[REDACTED]","hmac":"h1"}',
    paramsRedactedJson: '{"value":"[REDACTED]"}',
    sixElementsJson: '{"action":"click"}',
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

function makeDecision(decisionId: string, overrides: Partial<PersistedDecisionRecord> = {}): PersistedDecisionRecord {
  return {
    decisionId,
    kind: 'security',
    scope: { sessionId: 'ses_a', windowId: 'win_1' },
    state: 'pending',
    title: '设备权限确认',
    message: 'https://portal.example 请求麦克风权限',
    detail: '仅在受信任页面放行',
    actions: [
      { id: 'allow', label: '允许', tone: 'primary' },
      { id: 'deny', label: '拒绝', tone: 'danger', isDefault: true },
    ],
    defaultActionId: 'deny',
    cancelable: true,
    presentation: { windowId: 'win_1', surfaceId: 'surf_1' },
    audit: { intentAuditId: `aud_${decisionId}` },
    cause: { traceId: `trace_${decisionId}`, callId: `call_${decisionId}` },
    createdAt: NOW,
    expiresAt: NOW + 120_000,
    ...overrides,
  }
}

describe.each(STORE_FACTORIES)('Store 契约对等套件：$label', ({ create }) => {
  it('会话、墓碑防复用（I7）、标签栈、窗口恢复与 domainVersion 行为一致', () => {
    const store = create()
    try {
      const sesA = makeSession(newId('ses', 10), { createdAt: 200, pinned: true, position: 1 })
      const sesB = makeSession(newId('ses', 11), { createdAt: 100, pinned: false, position: 0 })

      const v0 = store.domainVersion?.('sessions') ?? 0
      store.insertSession(sesA)
      store.insertSession(sesB)
      expect((store.domainVersion?.('sessions') ?? 0) - v0).toBe(2)

      // createdAt 升序
      expect(store.listSessions().map((s) => s.id)).toEqual([sesB.id, sesA.id])
      expectGinkoError(() => store.insertSession(sesA), 'INVALID_INPUT')
      expectGinkoError(
        () => store.insertSession(makeSession(newId('ses', 12), { partitionKey: sesA.partitionKey })),
        'INVALID_INPUT',
      )

      store.setSessionLastActiveTabUrl(sesA.id, 'https://example.org/dashboard')
      store.updateSession({ ...sesA, name: '重命名身份' })
      // updateSession 不得覆盖 last_active_tab_url
      expect(store.getSessionLastActiveTabUrl(sesA.id)).toBe('https://example.org/dashboard')
      expect(store.getSession(sesA.id)?.name).toBe('重命名身份')

      store.touchSession(sesB.id, 9_999)
      expect(store.getSession(sesB.id)?.lastUsedAt).toBe(9_999)
      expectGinkoError(() => store.touchSession('ses_missing', 1), 'NOT_FOUND')

      store.replaceSessionTabsState(sesA.id, [
        {
          id: 'tab_2',
          sessionId: sesA.id,
          state: 'open',
          url: 'https://example.org/2',
          title: 'Two',
          position: 1,
          pinned: false,
          muted: true,
          closedAt: null,
        },
        {
          id: 'tab_1',
          sessionId: sesA.id,
          state: 'recently_closed',
          url: 'https://example.org/1',
          title: 'One',
          position: 0,
          pinned: true,
          muted: false,
          closedAt: 500,
        },
      ])
      expect(store.listSessionTabsState(sesA.id).map((t) => t.id)).toEqual(['tab_1', 'tab_2'])
      expect(store.listSessionTabsState(sesA.id, 'open').map((t) => t.id)).toEqual(['tab_2'])

      store.upsertWindowSession({
        windowId: 'win_a',
        sessionId: sesA.id,
        activeTabId: 'tab_2',
        geometryJson: '{"x":10,"y":20,"width":1200,"height":800}',
        contentJson: '{"kind":"browse"}',
        updatedAt: 500,
      })
      store.upsertWindowSession({
        windowId: 'win_b',
        sessionId: sesB.id,
        activeTabId: null,
        geometryJson: '{"x":0,"y":0,"width":1000,"height":700}',
        updatedAt: 900,
      })
      expect(store.listWindowSessions().map((w) => w.windowId)).toEqual(['win_b', 'win_a'])

      // 两段式墓碑删除：级联清 tabs / window_sessions，保留墓碑且永久禁止同 sessionId 复用
      store.deleteSessionWithTombstone(sesA.id, {
        sessionId: sesA.id,
        partitionKey: sesA.partitionKey,
        storagePath: sesA.storagePath,
        deletedAt: 10_000,
        purgedAt: null,
      })
      expect(store.getSession(sesA.id)).toBeNull()
      expect(store.listSessionTabsState(sesA.id)).toEqual([])
      expect(store.listWindowSessions().map((w) => w.windowId)).toEqual(['win_b'])
      expect(store.listPendingTombstones()).toHaveLength(1)
      expectGinkoError(() => store.insertSession(sesA), 'INVALID_INPUT')

      store.markTombstonePurged(sesA.id, 12_000)
      expect(store.listPendingTombstones()).toEqual([])
      expect(store.getTombstone(sesA.id)?.purgedAt).toBe(12_000)
    } finally {
      store.close()
    }
  })

  it('双作用域书签树、跨根移动、站点图标与已保存凭据行为一致', () => {
    const store = create()
    try {
      const sesA = makeSession(newId('ses', 20))
      const sesB = makeSession(newId('ses', 21))
      store.insertSession(sesA)
      store.insertSession(sesB)

      expectGinkoError(
        () =>
          store.createBookmarkFolder({
            scope: 'session',
            sessionId: 'ses_nonexistent',
            parentId: '',
            root: 'toolbar',
            kind: 'folder',
            title: '缺失身份',
          }),
        'NOT_FOUND',
      )

      const globalFolder = store.createBookmarkFolder({
        id: 'bm_g_folder',
        scope: 'global',
        sessionId: null,
        parentId: '',
        root: 'toolbar',
        kind: 'folder',
        title: '公共导航',
        createdAt: 100,
      })
      const sessionFolder = store.createBookmarkFolder({
        id: 'bm_s_folder',
        scope: 'session',
        sessionId: sesA.id,
        parentId: '',
        root: 'toolbar',
        kind: 'folder',
        title: '工作台目录',
        createdAt: 110,
      })
      expect(
        store.insertImportedTree([
          {
            id: 'bm_g_url',
            scope: 'global',
            sessionId: null,
            parentId: globalFolder.id,
            root: 'toolbar',
            kind: 'url',
            title: '  Ginko Docs  ',
            url: 'https://docs.example.org/',
            position: 0,
            createdAt: 120,
          },
          {
            id: 'bm_s_url',
            scope: 'session',
            sessionId: sesA.id,
            parentId: sessionFolder.id,
            root: 'toolbar',
            kind: 'url',
            title: '工作台首页',
            url: 'https://console.example.org/',
            position: 0,
            createdAt: 130,
          },
        ]),
      ).toBe(2)

      expect(store.getBookmarkNode('bm_g_url')?.title).toBe('Ginko Docs')
      expect(store.isUrlBookmarked(sesB.id, 'https://docs.example.org/')).toBe(true)
      expect(store.isUrlBookmarked(sesB.id, 'https://console.example.org/')).toBe(false)

      // 跨作用域把身份文件夹迁到全局 other 根，子孙节点一并迁移
      store.moveBookmarkNode(sessionFolder.id, { scope: 'global', sessionId: null, parentId: '', root: 'other' }, 200)
      expect(store.getBookmarkNode('bm_s_url')).toMatchObject({
        scope: 'global',
        sessionId: null,
        root: 'other',
      })
      expect(store.clearBookmarks({ scope: 'global' })).toBe(4)
      expect(store.listBookmarkTree({ scope: 'global' })).toEqual([])

      // 站点图标缓存
      expect(
        store.upsertSiteFavicon({
          sessionId: sesA.id,
          origin: 'https://console.example.org',
          dataUrl: 'data:image/png;base64,AAAA',
          updatedAt: 100,
        }),
      ).toBe(true)
      expect(
        store.upsertSiteFavicon({
          sessionId: sesA.id,
          origin: 'https://console.example.org',
          dataUrl: 'data:image/png;base64,AAAA',
          updatedAt: 200,
        }),
      ).toBe(false)
      expect(store.listSiteFavicons(sesA.id)).toEqual({
        'https://console.example.org': 'data:image/png;base64,AAAA',
      })

      // 已保存凭据（global + session）
      const credG = store.upsertSavedCredential({
        id: 'cred_g1',
        scope: 'global',
        sessionId: null,
        origin: 'https://login.example.org',
        username: 'alice',
        passwordCiphertext: 'cipher:v1',
        createdAt: 100,
        updatedAt: 100,
      })
      expect(credG.updated).toBe(false)
      const credGUpdated = store.upsertSavedCredential({
        id: 'cred_g1_dup',
        scope: 'global',
        sessionId: null,
        origin: 'https://login.example.org',
        username: 'alice',
        passwordCiphertext: 'cipher:v2',
        createdAt: 200,
        updatedAt: 200,
      })
      expect(credGUpdated.updated).toBe(true)
      expect(credGUpdated.record.id).toBe('cred_g1')
      expect(credGUpdated.record.passwordCiphertext).toBe('cipher:v2')

      store.upsertSavedCredential({
        id: 'cred_s1',
        scope: 'session',
        sessionId: sesA.id,
        origin: 'https://login.example.org',
        username: 'bob',
        passwordCiphertext: 'cipher:s1',
        createdAt: 150,
        updatedAt: 150,
      })
      expect(store.listSavedCredentials({ scope: 'all', sessionId: sesB.id }).map((c) => c.id)).toEqual(['cred_g1'])
      expect(store.listSavedCredentials({ query: 'BOB' }).map((c) => c.id)).toEqual(['cred_s1'])
    } finally {
      store.close()
    }
  })

  it('历史检索（含中文子串/复合游标）、下载对账、应用设置与代理配置池行为一致', () => {
    const store = create()
    try {
      const ses = makeSession(newId('ses', 30))
      store.insertSession(ses)

      const h1 = store.insertHistoryEntry({
        sessionId: ses.id,
        url: 'https://portal.example.org/orders',
        title: '订单工作台中心',
        visitedAt: 1_000,
      })
      const h2 = store.insertHistoryEntry({
        sessionId: ses.id,
        url: 'https://portal.example.org/analytics',
        title: '数据分析看板',
        visitedAt: 1_000,
      })
      expect(
        store.insertHistoryEntryIfAbsent({
          sessionId: ses.id,
          url: 'https://portal.example.org/orders',
          title: '重复写入',
          visitedAt: 1_000,
        }),
      ).toBe(0)

      expect(store.searchHistory({ sessionId: ses.id, query: '订单工作台' }).map((e) => e.id)).toEqual([h1])
      expect(store.searchHistory({ sessionId: ses.id, beforeTs: 1_000, beforeId: h2 }).map((e) => e.id)).toEqual([h1])

      store.upsertDownload({
        id: 'dl_1',
        sessionId: ses.id,
        url: 'https://portal.example.org/export.csv',
        savePath: '/tmp/export.csv',
        mimeType: 'text/csv',
        totalBytes: 512,
        receivedBytes: 128,
        state: 'progressing',
        startedAt: 500,
        finishedAt: null,
      })
      expect(store.interruptStaleDownloads(800)).toBe(1)
      expect(store.getDownload('dl_1')).toMatchObject({ state: 'interrupted', finishedAt: 800 })
      expect(store.clearDownloads(ses.id)).toBe(1)

      store.setSetting('theme', { dark: true }, 100)
      expect(store.getSetting('theme')).toEqual({ dark: true })
      expectGinkoError(() => store.setSetting('bad', undefined, 100), 'INVALID_INPUT')

      const proxy = store.createProxyProfile(
        { name: '办公出口', protocol: 'socks5', host: '127.0.0.1', port: 1080, bypassList: 'localhost' },
        500,
      )
      store.setSetting(SOFTWARE_PROXY_SETTING_KEY, { mode: 'profile', profileId: proxy.id }, 600)
      // 被软件默认代理引用时禁止删除
      expectGinkoError(() => store.deleteProxyProfile(proxy.id), 'INVALID_INPUT')
      store.setSetting(SOFTWARE_PROXY_SETTING_KEY, { mode: 'direct' }, 700)
      store.deleteProxyProfile(proxy.id)
      expect(store.getProxyProfile(proxy.id)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('控制面三表、DecisionStore（CAS / 淘汰 / 元数据往返）与嵌套事务回滚行为一致', () => {
    const store = create()
    try {
      const pairing = makePairing('harness:alpha')
      store.insertPairing(pairing)
      expect(store.getPairingByTokenHash(pairing.tokenSha256)).toEqual(pairing)

      const grant = makeGrant('gr_1', pairing.clientId)
      store.insertGrant(grant)
      store.revokeGrant(grant.id, NOW + 10)
      store.revokeGrant(grant.id, NOW + 999)
      expect(store.getGrant(grant.id)?.revokedAt).toBe(NOW + 10)

      // 未吊销配对禁止直接删除；吊销后删除同事务清理 grants
      expectGinkoError(() => store.deletePairing(pairing.clientId), 'INVALID_INPUT')
      store.revokePairing(pairing.clientId, NOW + 20)
      store.deletePairing(pairing.clientId)
      expect(store.getPairing(pairing.clientId)).toBeNull()
      expect(store.listGrants(pairing.clientId)).toEqual([])

      const conf = makeConfirmation('cnf_1', 'harness:alpha')
      store.insertConfirmation(conf)
      expect(
        store.transitionConfirmationStatus({ ...conf, status: 'approved_once', resolvedAt: NOW + 5 }, 'pending'),
      ).toBe(true)
      expect(store.transitionConfirmationStatus({ ...conf, status: 'consuming' }, 'pending')).toBe(false)
      expect(store.expireConfirmations(NOW + 100)).toBe(1)
      expect(store.getConfirmation('cnf_1')?.status).toBe('expired')

      // DecisionStore 契约对等：纯 DecisionRecord 与带 hasContinuation/auditMeta 的记录均精确往返
      const pureDecision = makeDecision('dec_pure', { createdAt: NOW + 20, presentation: null })
      const metaDecision = makeDecision('dec_meta', {
        createdAt: NOW + 10,
        reasonRequired: true,
        hasContinuation: true,
        auditMeta: {
          capability: 'download',
          tier: 'act',
          intentAuditId: 'aud_intent_1',
          paramsRedacted: { sessionId: 'ses_a' },
        },
      })
      store.insertDecision(pureDecision)
      store.insertDecision(metaDecision)
      expectGinkoError(() => store.insertDecision(pureDecision), 'INVALID_INPUT')

      expect(store.getDecision('dec_pure')).toEqual(pureDecision)
      expect(store.getDecision('dec_meta')).toEqual(metaDecision)
      expect(store.listPendingDecisions().map((d) => d.decisionId)).toEqual(['dec_meta', 'dec_pure'])

      const resolvedPure: PersistedDecisionRecord = {
        ...pureDecision,
        state: 'resolved',
        resolvedAt: NOW + 50,
        resolution: { decisionId: 'dec_pure', actionId: 'allow', at: NOW + 50 },
      }
      expect(store.transitionDecisionState(resolvedPure, 'expired')).toBe(false)
      expect(store.transitionDecisionState(resolvedPure, 'pending')).toBe(true)
      expect(store.transitionDecisionState(resolvedPure, 'pending')).toBe(false)

      // 终态淘汰：只删最旧终态，pending 保留
      store.upsertDecision(
        makeDecision('dec_old_term', {
          state: 'cancelled',
          createdAt: NOW - 500,
          resolvedAt: NOW - 400,
          presentation: null,
          resolution: { decisionId: 'dec_old_term', actionId: null, reason: 'cancelled', at: NOW - 400 },
        }),
      )
      expect(store.pruneTerminalDecisions(1)).toBe(1)
      expect(store.getDecision('dec_old_term')).toBeNull()
      expect(store.getDecision('dec_pure')?.state).toBe('resolved')
      expect(store.getDecision('dec_meta')?.state).toBe('pending')

      // 事务抛错完整回滚
      expectGinkoError(
        () =>
          store.transaction(() => {
            store.upsertDecision(makeDecision('dec_rolled_back'))
            store.setSetting('tx_key', 'tx_val', NOW)
            throw new GinkoError('INVALID_INPUT', 'rollback')
          }),
        'INVALID_INPUT',
      )
      expect(store.getDecision('dec_rolled_back')).toBeNull()
      expect(store.getSetting('tx_key')).toBeNull()
    } finally {
      store.close()
    }
  })
})
