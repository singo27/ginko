/**
 * `@ginko/browser-core` 隐含不变量回归测试
 * （BC-03 ~ BC-07、BC-11 ~ BC-17、BC-19 ~ BC-23、BC-25 ~ BC-26）。
 */
import { describe, expect, it } from 'vitest'
import {
  assertId,
  checkSessionStoragePath,
  classifyAddressBarInput,
  classifyDownloadRisk,
  createDefaultSessionPolicy,
  createSessionRecord,
  DOWNLOAD_FILE_NAME_MAX,
  downloadNameWithSuffix,
  flattenBookmarkNodes,
  GinkoError,
  isAllowedNavigationUrl,
  isPrivateOrLoopbackHost,
  isSafeFaviconFetchUrl,
  isValidId,
  ManualClock,
  MemoryBrowserStore,
  newId,
  parseChromeBookmarksHtml,
  parseChromeBookmarksJson,
  SessionLockManager,
  SessionRegistry,
  TabLeaseManager,
  TabRegistry,
  type BookmarkNode,
  type ErrorCode,
} from '../src'

const SESSION_DATA_DIR = '/app/UserData'
const storagePathFor = (id: string) => `${SESSION_DATA_DIR}/Partitions/session/${id}`

function expectGinkoCode(fn: () => unknown, code: ErrorCode): void {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(GinkoError)
    expect((err as GinkoError).code).toBe(code)
    return
  }
  throw new Error(`期望抛出 GinkoError(${code})，但未抛错`)
}

async function expectGinkoCodeAsync(fn: () => Promise<unknown>, code: ErrorCode): Promise<void> {
  try {
    await fn()
  } catch (err) {
    expect(err).toBeInstanceOf(GinkoError)
    expect((err as GinkoError).code).toBe(code)
    return
  }
  throw new Error(`期望异步抛出 GinkoError(${code})，但未抛错`)
}

describe('BC-03 · withSessionLock 在同回合 promote + revokeSession 下绝不进入 fn()', () => {
  it('等待者在转正微任务恢复前被吊销时抛 LEASE_LOST 且不与新持锁者并发', async () => {
    const mgr = new SessionLockManager()
    const relA = await mgr.acquire('ses_1', 'write')

    let fnBEntered = false
    const pB = mgr.withSessionLock('ses_1', 'write', () => {
      fnBEntered = true
      return 'should-not-run'
    })

    // 同一同步回合：先释放 A（把 B 转正并排入微任务），紧接着吊销 ses_1，再由 C 获取新锁
    relA()
    mgr.revokeSession('ses_1')
    const relC = await mgr.acquire('ses_1', 'identity')

    await expectGinkoCodeAsync(() => pB, 'LEASE_LOST')
    expect(fnBEntered).toBe(false)
    expect(mgr.stats('ses_1')).toEqual({ identityHeld: true, writeHeld: false, waiters: 0 })
    relC()
    expect(mgr.stats('ses_1')).toEqual({ identityHeld: false, writeHeld: false, waiters: 0 })
  })
})

describe('BC-04 · SessionLockManager 规范化 sessionId 键', () => {
  it('首尾空白等价的 sessionId 竞争同一把锁，stats / revokeSession 一致归一化', async () => {
    const mgr = new SessionLockManager()
    const rel1 = await mgr.acquire('ses_1', 'write')

    let secondGranted = false
    const p2 = mgr.acquire('  ses_1  ', 'write').then((rel) => {
      secondGranted = true
      return rel
    })
    await Promise.resolve()
    expect(secondGranted).toBe(false)
    expect(mgr.stats(' ses_1 ')).toEqual({ identityHeld: false, writeHeld: true, waiters: 1 })

    mgr.revokeSession('  ses_1  ')
    await expectGinkoCodeAsync(() => p2, 'LEASE_LOST')
    expect(mgr.stats('ses_1')).toEqual({ identityHeld: false, writeHeld: false, waiters: 0 })
    rel1()
  })
})

describe('BC-05 · generic health 不变量、identityEpoch 单调性与 I21 policy.evaluate 锁死', () => {
  it('拒绝把 generic 会话 health 设为非 unknown，切回 generic 时归零 health', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const registry = new SessionRegistry({ store, clock, sessionDataDir: SESSION_DATA_DIR })

    const genericId = newId('ses', 1)
    registry.create({ name: '通用', storagePath: storagePathFor(genericId) }, { id: genericId })
    expectGinkoCode(() => registry.update(genericId, { health: 'valid' }), 'INVALID_INPUT')
    expect(registry.get(genericId).health).toBe('unknown')

    const alphaId = newId('ses', 2)
    registry.create({ name: '甲工作台', platform: 'alpha', storagePath: storagePathFor(alphaId) }, { id: alphaId })
    registry.applyProbeResult(alphaId, { health: 'valid', identityFingerprint: 'shop:1' })
    expect(registry.get(alphaId).health).toBe('valid')

    const switched = registry.update(alphaId, { platform: 'generic' })
    expect(switched.platform).toBe('generic')
    expect(switched.health).toBe('unknown')
  })

  it('identityEpoch 严格单调不减，拒绝回退', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const registry = new SessionRegistry({ store, clock, sessionDataDir: SESSION_DATA_DIR })

    const id = newId('ses', 3)
    registry.create({ name: '甲工作台', platform: 'alpha', storagePath: storagePathFor(id) }, { id })
    registry.update(id, { identityEpoch: 3 })
    expect(registry.get(id).identityEpoch).toBe(3)
    expectGinkoCode(() => registry.update(id, { identityEpoch: 0 }), 'INVALID_INPUT')
    expectGinkoCode(() => registry.update(id, { identityEpoch: 2 }), 'INVALID_INPUT')
    expect(registry.update(id, { identityEpoch: 3 }).identityEpoch).toBe(3)
  })

  it('markEntityBound 在标记绑定前强制把 policy.evaluate 落库置为 false（I21）', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const registry = new SessionRegistry({ store, clock, sessionDataDir: SESSION_DATA_DIR })

    const id = newId('ses', 4)
    registry.create(
      {
        name: '甲工作台',
        platform: 'alpha',
        storagePath: storagePathFor(id),
        policy: { ...createDefaultSessionPolicy(), evaluate: true },
      },
      { id },
    )
    expect(registry.get(id).policy.evaluate).toBe(true)

    registry.markEntityBound(id)
    expect(registry.isBound(id)).toBe(true)
    expect(registry.get(id).policy.evaluate).toBe(false)
    expectGinkoCode(
      () => registry.update(id, { policy: { ...createDefaultSessionPolicy(), evaluate: true } }),
      'INVALID_INPUT',
    )
  })
})

describe('BC-06 · 分区路径收敛、UNC 一致性、墓碑 livePath 复核与会话 ID 校验', () => {
  it('checkSessionStoragePath 拒绝 Partitions/session 下额外嵌套目录，并与 createSessionRecord 对 UNC 一致', () => {
    expect(checkSessionStoragePath('/app/Partitions/session/nested/dir/ses_abc', 'ses_abc').valid).toBe(false)
    expect(checkSessionStoragePath('/app/Partitions/session/ses_abc', 'ses_abc').valid).toBe(true)

    const uncPath = '\\\\srv\\share\\Partitions\\session\\ses_abc'
    expect(checkSessionStoragePath(uncPath, 'ses_abc').valid).toBe(true)
    expect(() => createSessionRecord({ name: 'UNC 会话', storagePath: uncPath }, 'ses_abc', 1_000)).not.toThrow()
  })

  it('deleteSession 对不合法的 livePath 回退建库实值而不写入危险墓碑路径', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const registry = new SessionRegistry({ store, clock, sessionDataDir: SESSION_DATA_DIR })
    const id = newId('ses', 10)
    const recorded = storagePathFor(id)
    registry.create({ name: '测试', storagePath: recorded }, { id })

    const warnings: string[] = []
    const tombstone = await registry.deleteSession(id, {
      destroySessionTabs: async () => {},
      clearPartitionData: async () => {},
      clearAuthCache: async () => {},
      getLiveStoragePath: () => '/',
      onWarning: (msg) => warnings.push(msg),
    })

    expect(tombstone.storagePath).toBe(recorded)
    expect(warnings.length).toBeGreaterThan(0)
  })

  it('SessionRegistry.create 拒绝大写/路径穿越/空白等非法自定义 ID，放行小写 ses_ 夹具', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const registry = new SessionRegistry({ store, clock })

    for (const badId of ['UPPER_ID', 'ses_UPPER', '../escape', 'ses/a', ' ses_1 ', '']) {
      expectGinkoCode(
        () => registry.create({ name: '坏ID', storagePath: `/app/Partitions/session/${badId}` }, { id: badId }),
        'INVALID_INPUT',
      )
    }
    expect(() =>
      registry.create({ name: '短夹具', storagePath: '/app/Partitions/session/ses_a' }, { id: 'ses_a' }),
    ).not.toThrow()
  })
})

describe('BC-07 · deleteSession 并发与删除期间写入防护', () => {
  it('并发 deleteSession 与删除中 update / applyProbeResult 均返回 SESSION_BUSY', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const registry = new SessionRegistry({ store, clock, sessionDataDir: SESSION_DATA_DIR })
    const id = newId('ses', 20)
    registry.create({ name: '待删', platform: 'alpha', storagePath: storagePathFor(id) }, { id })

    let releaseClear!: () => void
    const clearGate = new Promise<void>((resolve) => {
      releaseClear = resolve
    })

    const firstDelete = registry.deleteSession(id, {
      destroySessionTabs: async () => {},
      clearPartitionData: () => clearGate,
      clearAuthCache: async () => {},
    })
    await Promise.resolve()

    await expectGinkoCodeAsync(
      () =>
        registry.deleteSession(id, {
          destroySessionTabs: async () => {},
          clearPartitionData: async () => {},
          clearAuthCache: async () => {},
        }),
      'SESSION_BUSY',
    )
    expectGinkoCode(() => registry.update(id, { name: '改名' }), 'SESSION_BUSY')
    expectGinkoCode(() => registry.applyProbeResult(id, { health: 'valid', identityFingerprint: 'fp' }), 'SESSION_BUSY')

    releaseClear()
    const tombstone = await firstDelete
    expect(tombstone.sessionId).toBe(id)
  })
})

describe('BC-11 ~ BC-14 · TabRegistry 跨会话隔离、容量、保活不变量与 clientId 哨兵', () => {
  function setupTabs(maxVisible = 20) {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const sessions = new SessionRegistry({ store, clock, sessionDataDir: SESSION_DATA_DIR })
    const leases = new TabLeaseManager({ clock })
    const tabs = new TabRegistry({ store, clock, leases, limits: { MAX_VISIBLE_TABS_PER_SESSION: maxVisible } })
    const idA = newId('ses', 1)
    const idB = newId('ses', 2)
    const sA = sessions.create({ name: 'A', storagePath: storagePathFor(idA) }, { id: idA }).id
    const sB = sessions.create({ name: 'B', storagePath: storagePathFor(idB) }, { id: idB }).id
    return { store, clock, sessions, leases, tabs, sA, sB }
  }

  it('BC-11 · 关闭会话 A 标签不会抹掉会话 B 的最近关闭恢复位置', () => {
    const { store, tabs, sA, sB } = setupTabs()
    const b0 = tabs.openHumanTab(sB, { url: 'https://b0.example/' })
    tabs.openHumanTab(sB, { url: 'https://b1.example/' })
    tabs.closeTab(b0.tabId) // 记录 b0 在 sB 的位置 0

    const a0 = tabs.openHumanTab(sA, { url: 'https://a0.example/' })
    tabs.closeTab(a0.tabId) // 不得清理 sB 的 closedPositions

    const restoredB = tabs.restoreRecentlyClosed(sB)
    const openB = store.listSessionTabsState(sB, 'open')
    expect(openB[0]?.id).toBe(restoredB.tabId)
    expect(openB[0]?.url).toBe('https://b0.example/')
  })

  it('BC-12 · restoreRecentlyClosed 受 MAX_VISIBLE_TABS_PER_SESSION 约束', () => {
    const { tabs, sA } = setupTabs(2)
    tabs.openHumanTab(sA, { url: 'https://t1.example/' })
    const t2 = tabs.openHumanTab(sA, { url: 'https://t2.example/' })
    tabs.closeTab(t2.tabId)
    tabs.openHumanTab(sA, { url: 'https://t3.example/' })
    expect(tabs.countVisibleTabsInSession(sA)).toBe(2)

    expectGinkoCode(() => tabs.restoreRecentlyClosed(sA), 'CAPACITY')
    expect(tabs.countVisibleTabsInSession(sA)).toBe(2)
    // 最近关闭栈未被误弹空
    expect(tabs.listRecentlyClosed(sA)).toHaveLength(1)
  })

  it('BC-13 · 未借出人标签禁止 parked_keepalive；finishReclaim / expireSuspended / takeOverByHuman 降级 mount', () => {
    const { clock, tabs, sA } = setupTabs()
    const human = tabs.openHumanTab(sA, { url: 'https://h.example/' })
    expectGinkoCode(() => tabs.setMount(human.tabId, 'parked_keepalive'), 'INVALID_INPUT')

    // 借出后可 parked_keepalive；finishReclaim 后必须降级为 detached_idle
    tabs.requestLend(human.tabId, 'client:1')
    tabs.approveLend(human.tabId)
    expect(tabs.parkKeepalive(human.tabId).mount).toBe('parked_keepalive')
    expect(tabs.finishReclaim(human.tabId).mount).toBe('detached_idle')

    // 再次借出 → parked_keepalive → suspend → 宽限到期 expireSuspended → 降级为 detached_idle
    tabs.requestLend(human.tabId, 'client:1')
    tabs.approveLend(human.tabId)
    expect(tabs.parkKeepalive(human.tabId).mount).toBe('parked_keepalive')
    tabs.suspendLend(human.tabId, 'client:1')
    clock.advance(60 * 60 * 1_000)
    const expired = tabs.expireSuspended()
    expect(expired).toHaveLength(1)
    expect(expired[0]?.mount).toBe('detached_idle')

    // 客户端可见标签 ② 处于 parked_keepalive 时被人类接管 → 降级为 detached_idle
    const clientTab = tabs.openClientTab(sA, 'client:1', { url: 'https://c.example/', render: 'visible' })
    expect(tabs.parkKeepalive(clientTab.tabId).mount).toBe('parked_keepalive')
    const taken = tabs.takeOverByHuman(clientTab.tabId)
    expect(taken.tab.owner).toBe('human')
    expect(taken.tab.mount).toBe('detached_idle')
  })

  it('BC-14 · openClientTab 拒绝保留字 clientId="human"', () => {
    const { tabs, sA } = setupTabs()
    expectGinkoCode(
      () => tabs.openClientTab(sA, 'human', { url: 'https://a.example/', render: 'visible' }),
      'INVALID_INPUT',
    )
    expectGinkoCode(
      () => tabs.openClientTab(sA, ' human ', { url: 'https://a.example/', render: 'visible' }),
      'INVALID_INPUT',
    )
  })
})

describe('BC-15 / BC-16 / BC-17 / BC-19 · MemoryBrowserStore 书签树与 SQLite UNIQUE 对齐', () => {
  function setupStore() {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const sessions = new SessionRegistry({ store, clock, sessionDataDir: SESSION_DATA_DIR })
    const s1 = sessions.create({ name: 'S1', storagePath: storagePathFor('ses_s1') }, { id: 'ses_s1' }).id
    return { store, s1 }
  }

  it('BC-15 & BC-17 · moveBookmarkNode 计入子树高度，createBookmarkFolder 校验深度与重 ID，insertImportedTree 事务回滚', () => {
    const { store, s1 } = setupStore()
    // 构造 40 层目标链
    let targetParent = ''
    for (let i = 0; i < 40; i += 1) {
      targetParent = store.createBookmarkFolder({
        sessionId: s1,
        parentId: targetParent,
        root: 'toolbar',
        kind: 'folder',
        title: `T${i}`,
      }).id
    }
    // 构造 30 层待移动子树（40 + 30 = 70 > 64）
    const moveRoot = store.createBookmarkFolder({
      sessionId: s1,
      parentId: '',
      root: 'other',
      kind: 'folder',
      title: 'M0',
    })
    let cur = moveRoot.id
    for (let i = 1; i < 30; i += 1) {
      cur = store.createBookmarkFolder({
        sessionId: s1,
        parentId: cur,
        root: 'other',
        kind: 'folder',
        title: `M${i}`,
      }).id
    }
    expectGinkoCode(
      () => store.moveBookmarkNode(moveRoot.id, { parentId: targetParent, root: 'toolbar' }, 2_000),
      'INVALID_INPUT',
    )

    // createBookmarkFolder 拒绝重复 ID（防覆盖与建环）
    expectGinkoCode(
      () =>
        store.createBookmarkFolder({
          id: moveRoot.id,
          sessionId: s1,
          parentId: cur,
          root: 'other',
          kind: 'folder',
          title: 'dup',
        }),
      'INVALID_INPUT',
    )

    // createBookmarkFolder 拒绝超过 64 层
    let deep = targetParent
    for (let i = 40; i < 64; i += 1) {
      deep = store.createBookmarkFolder({
        sessionId: s1,
        parentId: deep,
        root: 'toolbar',
        kind: 'folder',
        title: `T${i}`,
      }).id
    }
    expectGinkoCode(
      () =>
        store.createBookmarkFolder({
          sessionId: s1,
          parentId: deep,
          root: 'toolbar',
          kind: 'folder',
          title: 'T64',
        }),
      'INVALID_INPUT',
    )

    // insertImportedTree 原子性：第二条缺 URL 抛错时第一条必须回滚，且 domainVersion 不变
    const verBefore = store.domainVersion('bookmarks')
    const validId = newId('bm', 5_000)
    expectGinkoCode(
      () =>
        store.insertImportedTree([
          {
            id: validId,
            sessionId: s1,
            parentId: '',
            root: 'toolbar',
            kind: 'url',
            title: 'ok',
            url: 'https://ok.example/',
            position: 99,
          },
          {
            id: newId('bm', 5_001),
            sessionId: s1,
            parentId: '',
            root: 'toolbar',
            kind: 'url',
            title: 'bad',
            url: '',
            position: 100,
          },
        ]),
      'INVALID_INPUT',
    )
    expect(store.getBookmarkNode(validId)).toBeNull()
    expect(store.domainVersion('bookmarks')).toBe(verBefore)
  })

  it('BC-16 · listBookmarkUrls 不重复追加，clearBookmarks 返回会话树节点实际删除数', () => {
    const { store, s1 } = setupStore()
    store.insertImportedTree([
      {
        id: newId('bm', 100),
        sessionId: s1,
        parentId: '',
        root: 'toolbar',
        kind: 'url',
        title: 'One',
        url: 'https://one.example/',
        position: 0,
      },
    ])
    expect(store.listBookmarkUrls(s1)).toEqual(['https://one.example/'])
    expect(store.clearBookmarks(s1)).toBe(1)
    expect(store.clearBookmarks(s1)).toBe(0)
  })

  it('BC-17 · flattenBookmarkNodes 比较器满足自反性（等 id 不破坏排序）', () => {
    const dupNode: BookmarkNode = {
      id: 'bm_same',
      scope: 'session',
      sessionId: 'ses_1',
      parentId: '',
      root: 'toolbar',
      kind: 'url',
      title: 'A',
      url: 'https://a.example/',
      position: 0,
      createdAt: 1_000,
      updatedAt: 1_000,
    }
    const flat = flattenBookmarkNodes([dupNode, { ...dupNode }])
    expect(flat).toHaveLength(2)
    expect(flat.map((r) => r.id)).toEqual(['bm_same', 'bm_same'])
  })

  it('BC-19 · MemoryBrowserStore 与 SQLite UNIQUE 索引对齐', () => {
    const { store, s1 } = setupStore()
    // 1. history (session_id, url, visited_at) 唯一
    store.insertHistoryEntry({ sessionId: s1, url: 'https://a.example/', title: 'A', visitedAt: 1_000 })
    expectGinkoCode(
      () => store.insertHistoryEntry({ sessionId: s1, url: 'https://a.example/', title: 'A2', visitedAt: 1_000 }),
      'INVALID_INPUT',
    )

    // 2. bookmark_nodes (scope, session_id, root, parent_id, position) 唯一
    store.insertImportedTree([
      {
        id: newId('bm', 200),
        sessionId: s1,
        parentId: '',
        root: 'toolbar',
        kind: 'url',
        title: 'A',
        url: 'https://a.example/',
        position: 0,
      },
    ])
    expectGinkoCode(
      () =>
        store.insertImportedTree([
          {
            id: newId('bm', 201),
            sessionId: s1,
            parentId: '',
            root: 'toolbar',
            kind: 'url',
            title: 'B',
            url: 'https://b.example/',
            position: 0,
          },
        ]),
      'INVALID_INPUT',
    )

    // 3. session_tombstones partition_key 唯一
    store.insertTombstone({
      sessionId: 'ses_old',
      partitionKey: 'session:ses_s1',
      storagePath: storagePathFor('ses_old'),
      deletedAt: 500,
      purgedAt: null,
    })
    expectGinkoCode(
      () =>
        store.deleteSessionWithTombstone(s1, {
          sessionId: s1,
          partitionKey: 'session:ses_s1',
          storagePath: storagePathFor(s1),
          deletedAt: 1_000,
          purgedAt: null,
        }),
      'INVALID_INPUT',
    )
    expect(store.getSession(s1)).not.toBeNull()
  })
})

describe('BC-20 · ULID 80-bit 独立随机熵、时间域与 assertId GinkoError', () => {
  it('encodeRandom 16 字符无相邻位耦合，负/小数时间安全处理，非有限时间与非法 assertId 抛 GinkoError', () => {
    const alphabet = '0123456789abcdefghjkmnpqrstvwxyz'
    let mismatchObserved = false
    for (let i = 0; i < 64; i += 1) {
      const id = newId('ses', 1_700_000_000_000)
      expect(isValidId('ses', id)).toBe(true)
      const rand = id.slice('ses_'.length + 10)
      for (let k = 0; k < 8; k += 1) {
        const hi = alphabet.indexOf(rand[2 * k]!)
        const lo = alphabet.indexOf(rand[2 * k + 1]!)
        if ((hi & 3) !== lo >> 3) mismatchObserved = true
      }
    }
    // 旧实现恒满足 (hi & 3) === (lo >> 3)，80 位独立熵下 512 对几乎必有不相等
    expect(mismatchObserved).toBe(true)

    expect(isValidId('ses', newId('ses', -1))).toBe(true)
    expect(isValidId('ses', newId('ses', 1.5))).toBe(true)
    expectGinkoCode(() => newId('ses', Number.NaN), 'INVALID_INPUT')
    expectGinkoCode(() => newId('ses', Number.POSITIVE_INFINITY), 'INVALID_INPUT')
    expectGinkoCode(() => assertId('ses', 'bad_id'), 'INVALID_INPUT')
  })
})

describe('BC-21 · classifyAddressBarInput 返回 url 时必满足 isAllowedNavigationUrl', () => {
  it('伪域名 / 越界端口 / 非法 IP 回落为 search', () => {
    for (const input of ['999.999.999.999', 'example.com:99999', 'custom:foo.com']) {
      const classified = classifyAddressBarInput(input)
      expect(classified.kind).toBe('search')
    }
    const ok = classifyAddressBarInput('example.com/path')
    expect(ok.kind).toBe('url')
    expect(isAllowedNavigationUrl(ok.value)).toBe(true)
  })
})

describe('BC-22 · 下载风险判定单调性与 downloadNameWithSuffix 长度上限', () => {
  it('尾部点/空格/控制字符绕过仍被 classifyDownloadRisk 检出，后缀名不超过 180 字符', () => {
    expect(classifyDownloadRisk('invoice.exe.').needsConfirmation).toBe(true)
    expect(classifyDownloadRisk('invoice.exe. ').needsConfirmation).toBe(true)
    expect(classifyDownloadRisk('invoice.exe\u0000').needsConfirmation).toBe(true)

    const longName = `${'a'.repeat(176)}.pdf`
    const suffixed = downloadNameWithSuffix(longName, 12)
    expect(suffixed.length).toBeLessThanOrEqual(DOWNLOAD_FILE_NAME_MAX)
    expect(suffixed.endsWith(' (12).pdf')).toBe(true)
  })
})

describe('BC-23 · Favicon SSRF 拦截 IPv4-compatible / NAT64 / 多播 / 广播 / 整数 IPv4', () => {
  it('阻断全部非公网地址变体，放行真实公网地址', () => {
    const blockedUrls = [
      'https://[::127.0.0.1]/a.png',
      'https://[::7f00:1]/a.png',
      'https://[64:ff9b::127.0.0.1]/a.png',
      'https://[64:ff9b::7f00:1]/a.png',
      'https://224.0.0.1/a.png',
      'https://255.255.255.255/a.png',
      'https://[ff02::1]/a.png',
    ]
    for (const url of blockedUrls) {
      expect(isSafeFaviconFetchUrl(url, 'https://public.example'), `应拦截 ${url}`).toBe(false)
    }
    expect(isPrivateOrLoopbackHost('2130706433')).toBe(true)
    expect(isPrivateOrLoopbackHost('0x7f000001')).toBe(true)
    expect(isPrivateOrLoopbackHost('224.0.0.1')).toBe(true)
    expect(isPrivateOrLoopbackHost('255.255.255.255')).toBe(true)
    expect(isPrivateOrLoopbackHost('2606:4700:4700::1111')).toBe(false)
  })
})

describe('BC-25 / BC-26 · 书签迁移解析器栈同步、自闭合深度门与超深/环防护', () => {
  it('BC-25 · HTML 解析器超过 64 层关闭 DL 后 rootStack 仍保持 toolbar，且拦截超深自闭合 <A />', () => {
    const deepOpen = '<DT><H3>D</H3><DL><p>'.repeat(70)
    const deepClose = '</DL><p>'.repeat(70)
    const html = [
      '<DL><p>',
      '<DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>',
      '<DL><p>',
      deepOpen,
      '<DT><A HREF="https://too-deep.example/" />',
      deepClose,
      '<DT><A HREF="https://after.example/">After</A>',
      '</DL><p>',
      '</DL><p>',
    ].join('')

    const parsed = parseChromeBookmarksHtml(html)
    expect(parsed.entries.some((e) => e.url === 'https://too-deep.example/')).toBe(false)
    const after = parsed.entries.find((e) => e.url === 'https://after.example/')
    expect(after).toBeDefined()
    expect(after?.root).toBe('toolbar')
  })

  it('BC-26 · Chrome JSON 空名深层嵌套（15,000 层）与循环对象不会栈溢出', () => {
    let deep: Record<string, unknown> = {
      type: 'url',
      name: 'Leaf',
      url: 'https://leaf.example/',
    }
    for (let i = 0; i < 15_000; i += 1) {
      deep = { type: 'folder', name: '', children: [deep] }
    }
    const parsed = parseChromeBookmarksJson({
      roots: {
        bookmark_bar: { type: 'folder', name: 'Bookmarks Bar', children: [deep] },
      },
    })
    expect(parsed.entries).toHaveLength(0)
    expect(parsed.ignoredCount).toBe(1)
    expect(parsed.errors.length).toBeGreaterThan(0)

    // 循环 JS 对象不栈溢出
    const cyclic: Record<string, unknown> = { type: 'folder', name: 'Loop', children: [] }
    ;(cyclic.children as unknown[]).push(cyclic)
    expect(() =>
      parseChromeBookmarksJson({
        roots: { bookmark_bar: { type: 'folder', name: 'Bar', children: [cyclic] } },
      }),
    ).not.toThrow()
  })
})
