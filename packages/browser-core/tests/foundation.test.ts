/**
 * 领域基础件契约测试（M1a 步骤 1–2）：
 * 标识符 / URL 规则 / 会话与标签类型不变量 / 内存 Store / 会话注册表。
 *
 * 运行：`pnpm test`（或 node node_modules/vitest/vitest.mjs run tests/core/foundation.test.ts）
 */
import { describe, expect, it, vi } from 'vitest'
import { isValidId, newCallId, newId, parsePartitionKey, partitionKeyForSession } from '../src/ids'
import { ERROR_META, GinkoError, ginkoErrorWithReason, toErrorPayload } from '../src/errors'
import { DEFAULT_LIMITS } from '../src/limits'
import {
  buildSearchUrl,
  classifyAddressBarInput,
  hasDangerousProtocol,
  isAllowedNavigationUrl,
  normalizeOrigin,
  normalizeUrlForCompare,
} from '../src/url'
import { ManualClock } from '../src/time'
import {
  applySessionPatch,
  assertSessionColor,
  createDefaultSessionPolicy,
  normalizeSessionName,
  normalizeProxyBypassList,
  normalizeProxyConfig,
  normalizeProxyHost,
  normalizeSoftwareProxy,
  pickIdentityColor,
  sessionFromRow,
  sessionToRow,
  sortSessionsForDisplay,
  type Session,
} from '../src/session/types'
import { checkSessionStoragePath } from '../src/session/storage-path'
import { SessionRegistry } from '../src/session/session-registry'
import { MemoryBrowserStore } from '../src/store/memory-store'
import { tabComboOf, assertTabRecordInvariants, type TabRecord } from '../src/tab/types'

const SESSION_DATA_DIR = '/var/ginko-fixture/Ginko'
const storagePathFor = (sessionId: string): string => `${SESSION_DATA_DIR}/Partitions/session/${sessionId}`

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    name: 'A 店 · 甲工作台',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: partitionKeyForSession(id),
    storagePath: storagePathFor(id),
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: 1_000,
    lastUsedAt: 1_000,
    pinned: false,
    position: 0,
    ...overrides,
  }
}

describe('ids：小写 ULID 标识符与分区键', () => {
  it('生成合法、唯一、小写且带前缀的 id', () => {
    const a = newId('ses', 1_000)
    const b = newId('ses', 1_000)
    expect(a).not.toBe(b)
    expect(a).toMatch(/^ses_[0-9a-hjkmnp-tv-z]{26}$/)
    expect(a).toBe(a.toLowerCase())
    expect(isValidId('ses', a)).toBe(true)
    expect(isValidId('tab', a)).toBe(false)
    expect(newCallId().startsWith('call_')).toBe(true)
  })

  it('分区键恒为 session:<id> 且可无损反解', () => {
    const id = newId('ses', 2_000)
    const key = partitionKeyForSession(id)
    expect(key).toBe(`session:${id}`)
    expect(parsePartitionKey(key)).toBe(id)
    expect(parsePartitionKey(`session:${id.toUpperCase()}`)).toBeNull()
    expect(parsePartitionKey('shop:123')).toBeNull()
  })
})

describe('errors：统一错误形状', () => {
  it('错误码携带 retryable 与 nextAction，并可转线上载荷', () => {
    const error = new GinkoError('TAB_BUSY', 'tab is busy')
    expect(error.retryable).toBe(true)
    expect(error.nextAction.length).toBeGreaterThan(0)
    const payload = toErrorPayload(error)
    expect(payload).toMatchObject({ code: 'TAB_BUSY', retryable: true })
    expect(toErrorPayload(new Error('boom')).code).toBe('STAGE_UNAVAILABLE')
  })

  it('ELEMENT_NOT_ACTIONABLE 可重试并携带预期 nextAction 与 details', () => {
    expect(ERROR_META.ELEMENT_NOT_ACTIONABLE).toEqual({
      retryable: true,
      nextAction: 'dismiss covering overlay or scroll into view, then call page_snapshot and retry',
    })
    const err = ginkoErrorWithReason('ELEMENT_NOT_ACTIONABLE', 'element_occluded', 'covered by modal', {
      occludedBy: { tag: 'div', role: 'dialog', name: 'Modal' },
    })
    expect(toErrorPayload(err)).toEqual({
      code: 'ELEMENT_NOT_ACTIONABLE',
      message: 'covered by modal',
      retryable: true,
      nextAction: 'dismiss covering overlay or scroll into view, then call page_snapshot and retry',
      details: {
        reason: 'element_occluded',
        occludedBy: { tag: 'div', role: 'dialog', name: 'Modal' },
      },
    })
    expect(DEFAULT_LIMITS.PAGE_READ_MAX_CHARS).toBe(131_072)
    expect(DEFAULT_LIMITS.NETWORK_IDLE_QUIET_MS).toBe(500)
    expect(DEFAULT_LIMITS.NETWORK_IDLE_STALE_REQUEST_MS).toBe(30_000)
  })

  it('WAIT_TIMEOUT 可重试并携带预期 nextAction（决策 0060）', () => {
    expect(ERROR_META.WAIT_TIMEOUT).toEqual({
      retryable: true,
      nextAction:
        'inspect current page via page_snapshot or page_read, then retry page_wait with adjusted condition or timeoutMs',
    })
    const err = new GinkoError('WAIT_TIMEOUT', 'page_wait 等待条件超时', {
      timeoutMs: 1_500,
      conditions: ['textGone', 'load'],
    })
    expect(toErrorPayload(err)).toEqual({
      code: 'WAIT_TIMEOUT',
      message: 'page_wait 等待条件超时',
      retryable: true,
      nextAction:
        'inspect current page via page_snapshot or page_read, then retry page_wait with adjusted condition or timeoutMs',
      details: { timeoutMs: 1_500, conditions: ['textGone', 'load'] },
    })
  })
})

describe('url：导航白名单与地址栏分流', () => {
  it('仅放行 http/https', () => {
    expect(isAllowedNavigationUrl('https://fxg.portal-alpha.com/goods')).toBe(true)
    expect(isAllowedNavigationUrl('http://localhost:3000')).toBe(true)
    expect(isAllowedNavigationUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedNavigationUrl('file:///etc/passwd')).toBe(false)
    expect(hasDangerousProtocol('data:text/html,x')).toBe(true)
  })

  it('origin 规范化去除默认端口并小写 host', () => {
    expect(normalizeOrigin('HTTPS://FXG.Portal-Alpha.com:443/x')).toBe('https://fxg.portal-alpha.com')
    expect(() => normalizeOrigin('file:///tmp')).toThrow(GinkoError)
  })

  it('地址栏分流：域名补 scheme、回环补 http、危险协议拦截、其余走搜索', () => {
    expect(classifyAddressBarInput('https://fxg.portal-alpha.com')).toEqual({
      kind: 'url',
      value: 'https://fxg.portal-alpha.com',
    })
    expect(classifyAddressBarInput('fxg.portal-alpha.com/goods')).toEqual({
      kind: 'url',
      value: 'https://fxg.portal-alpha.com/goods',
    })
    expect(classifyAddressBarInput('localhost:5173')).toEqual({
      kind: 'url',
      value: 'http://localhost:5173',
    })
    expect(classifyAddressBarInput('javascript:alert(1)').kind).toBe('blocked')
    expect(classifyAddressBarInput('甲投放 预算').kind).toBe('search')
    expect(buildSearchUrl('https://www.bing.com/search?q=%s', '甲投放 预算')).toBe(
      'https://www.bing.com/search?q=%E7%94%B2%E6%8A%95%E6%94%BE%20%E9%A2%84%E7%AE%97',
    )
  })

  it('跨身份粘贴比对保留 path / query / hash，不误判', () => {
    expect(normalizeUrlForCompare('  https://FXG.portal-alpha.com:443/a?b=1#c ')).toBe(
      'https://fxg.portal-alpha.com/a?b=1#c',
    )
    expect(normalizeUrlForCompare('https://a.com/x')).not.toBe(normalizeUrlForCompare('https://a.com/x/y'))
  })
})

describe('session/types：会话不变量', () => {
  it('名称与身份色校验拒绝非法值', () => {
    expect(normalizeSessionName('  A 店  ')).toBe('A 店')
    expect(() => normalizeSessionName('   ')).toThrow(GinkoError)
    expect(() => normalizeSessionName('a\nb')).toThrow(GinkoError)
    expect(assertSessionColor('jade')).toBe('jade')
    expect(() => assertSessionColor('neon-pink')).toThrow(GinkoError)
  })

  it('色板优先分配未占用颜色', () => {
    expect(pickIdentityColor([])).toBe('crimson')
    expect(pickIdentityColor(['crimson'])).toBe('tangerine')
    const all = ['crimson', 'tangerine', 'amber', 'lime', 'jade', 'teal', 'azure', 'indigo', 'violet', 'magenta']
    expect(all).toContain(pickIdentityColor(all))
  })

  it('代理配置与默认策略严格校验', () => {
    expect(normalizeProxyConfig(undefined)).toEqual({ mode: 'system' })
    expect(normalizeProxyConfig({ mode: 'inherit' })).toEqual({ mode: 'inherit' })
    const profileId = newId('pxp', 1)
    expect(normalizeProxyConfig({ mode: 'profile', profileId })).toEqual({ mode: 'profile', profileId })
    expect(normalizeProxyConfig({ mode: 'fixed_servers', rules: 'socks5://127.0.0.1:1080' })).toEqual({
      mode: 'fixed_servers',
      rules: 'socks5://127.0.0.1:1080',
    })
    expect(() => normalizeProxyConfig({ mode: 'fixed_servers', rules: ' ' })).toThrow(GinkoError)
    expect(() => normalizeProxyConfig({ mode: 'vpn' })).toThrow(GinkoError)
    expect(() => normalizeProxyConfig({ mode: 'profile', profileId: 'ses_notaprofile' })).toThrow(GinkoError)
    expect(() => normalizeProxyConfig({ mode: 'fixed_servers', rules: 'http://user:pass@127.0.0.1:7890' })).toThrow(
      GinkoError,
    )
    expect(() => normalizeProxyConfig({ mode: 'fixed_servers', rules: 'socks5://10.0.0.1:1080;direct://' })).toThrow(
      GinkoError,
    )
    expect(() => normalizeProxyHost('10.0.0.1;direct://')).toThrow(GinkoError)
    expect(() => normalizeProxyBypassList('*')).toThrow(GinkoError)
    expect(normalizeProxyConfig({ mode: 'fixed_servers', rules: 'http=127.0.0.1:7890;https=127.0.0.1:7890' })).toEqual({
      mode: 'fixed_servers',
      rules: 'http=127.0.0.1:7890;https=127.0.0.1:7890',
    })
    expect(() => normalizeSoftwareProxy({ mode: 'inherit' })).toThrow(GinkoError)
    expect(normalizeSoftwareProxy(undefined)).toEqual({ mode: 'system' })
    expect(createDefaultSessionPolicy()).toEqual({
      downloads: true,
      devicePermissions: {},
      evaluate: false,
    })
  })

  it('健康状态机拒绝非法转移，补丁不可变字段报错', () => {
    const session = makeSession(newId('ses', 1))
    expect(() => applySessionPatch(session, { health: 'valid' })).not.toThrow()
    const valid = applySessionPatch(session, { health: 'valid' })
    expect(valid.health).toBe('valid')
    expect(() => applySessionPatch(valid, { health: 'unknown' })).toThrow(GinkoError)
    expect(applySessionPatch(session, { name: '新名字' }).name).toBe('新名字')
  })

  it('行映射往返一致（proxy/policy JSON 往返、partitionKey 校验）', () => {
    const session = makeSession(newId('ses', 2), {
      accountHint: 'A 店',
      userAgent: 'Mozilla/5.0 Ginko',
      proxy: { mode: 'fixed_servers', rules: 'http=127.0.0.1:7890' },
    })
    const row = sessionToRow(session, 'https://fxg.portal-alpha.com')
    const back = sessionFromRow(row)
    expect(back).toEqual(session)
    expect(() => sessionFromRow({ ...row, partition_key: 'session:other' })).toThrow(GinkoError)
  })

  it('分区路径校验：绝对路径 + Partitions/session/<id> + 末段匹配', () => {
    const id = newId('ses', 3)
    expect(checkSessionStoragePath(storagePathFor(id), id, SESSION_DATA_DIR).valid).toBe(true)
    expect(checkSessionStoragePath(`/tmp/${id}`, id, SESSION_DATA_DIR).valid).toBe(false)
    expect(checkSessionStoragePath(storagePathFor(id), 'ses_otherwrongid000000000000', SESSION_DATA_DIR).valid).toBe(
      false,
    )
    expect(checkSessionStoragePath('relative/path', id).valid).toBe(false)
  })
})

describe('tab/types：三种组合与借出状态机', () => {
  it('human × background 不存在；两种渲染方式不互转', () => {
    expect(tabComboOf('human', 'visible')).toBe('human-visible')
    expect(tabComboOf({ clientId: 'harness:1' }, 'visible')).toBe('client-visible')
    expect(tabComboOf({ clientId: 'harness:1' }, 'background')).toBe('client-background')
    expect(() => tabComboOf('human', 'background')).toThrow(GinkoError)
  })

  it('标签记录不变量：后台标签不得有窗口挂载态与借出', () => {
    const base: TabRecord = {
      tabId: newId('tab', 1),
      sessionId: newId('ses', 1),
      owner: { clientId: 'harness:1' },
      render: 'background',
      mount: 'detached_idle',
      url: 'about:blank',
      title: '',
      loading: false,
      crashed: false,
    }
    expect(() => assertTabRecordInvariants(base)).not.toThrow()
    expect(() => assertTabRecordInvariants({ ...base, mount: 'active_in_window' })).toThrow(GinkoError)
    expect(() => assertTabRecordInvariants({ ...base, owner: 'human' })).toThrow(GinkoError)
  })
})

describe('MemoryBrowserStore：端口语义与事务', () => {
  it('会话 CRUD / lastUsedAt / 上次激活 URL', () => {
    const store = new MemoryBrowserStore()
    const id = newId('ses', 1)
    const session = makeSession(id)
    store.insertSession(session)
    expect(store.getSession(id)).toEqual(session)
    expect(store.listSessions()).toHaveLength(1)
    store.touchSession(id, 2_000)
    expect(store.getSession(id)?.lastUsedAt).toBe(2_000)
    store.setSessionLastActiveTabUrl(id, 'https://fxg.portal-alpha.com')
    expect(store.getSessionLastActiveTabUrl(id)).toBe('https://fxg.portal-alpha.com')
    expect(() => store.updateSession(makeSession(newId('ses', 999)))).toThrow(GinkoError)
  })

  it('墓碑会话 ID 永久退役：insertSession 与 SessionRegistry.create 均拒绝复用已墓碑化 ID（I7）', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const registry = new SessionRegistry({ store, clock, sessionDataDir: '/app/UserData' })
    const retiredId = newId('ses', 42)
    const created = registry.create(
      { name: '已删除店铺', storagePath: `/app/UserData/Partitions/session/${retiredId}` },
      { id: retiredId },
    )
    await registry.deleteSession(created.id, {
      destroySessionTabs: async () => {},
      clearPartitionData: async () => {},
      clearAuthCache: async () => {},
    })
    expect(store.getTombstone(retiredId)).not.toBeNull()

    expect(() => store.insertSession(makeSession(retiredId))).toThrow(GinkoError)
    expect(() =>
      registry.create(
        { name: '企图复用旧 ID', storagePath: `/app/UserData/Partitions/session/${retiredId}` },
        { id: retiredId },
      ),
    ).toThrow(/墓碑/)
  })

  it('proxy_profiles CRUD，被引用时删除失败且不改成 direct', () => {
    const store = new MemoryBrowserStore()
    const created = store.createProxyProfile({ name: '机场', protocol: 'http', host: '127.0.0.1', port: 7890 }, 1_000)
    expect(created.id.startsWith('pxp_')).toBe(true)
    expect(created.hasCredential).toBe(false)
    expect(store.listProxyProfiles()).toEqual([created])
    const updated = store.updateProxyProfile(created.id, { name: '新名', host: '10.0.0.1', port: 1080 }, 2_000)
    expect(updated).toMatchObject({ name: '新名', host: '10.0.0.1', port: 1080, hasCredential: false })
    expect(store.updateProxyProfile(created.id, { hasCredential: true }, 2_500).hasCredential).toBe(true)
    expect(store.updateProxyProfile(created.id, { name: '新名2' }, 2_600).hasCredential).toBe(true)
    const sessionId = newId('ses', 1)
    store.insertSession(makeSession(sessionId, { proxy: { mode: 'profile', profileId: created.id } }))
    expect(() => store.deleteProxyProfile(created.id)).toThrow(GinkoError)
    expect(store.getProxyProfile(created.id)?.id).toBe(created.id)
    expect(store.getSession(sessionId)?.proxy).toEqual({ mode: 'profile', profileId: created.id })
    store.updateSession(makeSession(sessionId, { proxy: { mode: 'direct' } }))
    store.deleteProxyProfile(created.id)
    expect(store.listProxyProfiles()).toEqual([])
  })

  it('transaction 抛错回滚（不留下半截写入）', () => {
    const store = new MemoryBrowserStore()
    store.insertSession(makeSession(newId('ses', 1)))
    expect(() =>
      store.transaction(() => {
        store.insertSession(makeSession(newId('ses', 2)))
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(store.listSessions()).toHaveLength(1)
  })

  it('deleteSessionWithTombstone 级联删除但保留 downloads', () => {
    const store = new MemoryBrowserStore()
    const id = newId('ses', 1)
    const session = makeSession(id)
    store.insertSession(session)
    const tabId = newId('tab', 1)
    store.replaceSessionTabsState(id, [
      {
        id: tabId,
        sessionId: id,
        state: 'open',
        url: 'https://fxg.portal-alpha.com',
        title: '甲工作台',
        position: 0,
        pinned: false,
        muted: false,
        closedAt: null,
      },
    ])
    const bookmarkId = newId('bm', 1)
    store.insertBookmark({
      id: bookmarkId,
      sessionId: id,
      folder: '',
      title: '后台',
      url: 'https://fxg.portal-alpha.com',
      position: 0,
      createdAt: 1,
    })
    expect(store.getBookmark(bookmarkId)?.title).toBe('后台')
    expect(store.getBookmark(newId('bm', 404))).toBeNull()
    store.insertHistoryEntry({
      sessionId: id,
      url: 'https://fxg.portal-alpha.com',
      title: '甲工作台',
      visitedAt: 1,
    })
    store.upsertDownload({
      id: newId('dl', 1),
      sessionId: id,
      url: 'https://example.com/a.xlsx',
      savePath: '/tmp/a.xlsx',
      mimeType: null,
      totalBytes: 1,
      receivedBytes: 1,
      state: 'completed',
      startedAt: 1,
      finishedAt: 2,
    })
    store.upsertWindowSession({
      windowId: newId('win', 1),
      sessionId: id,
      activeTabId: tabId,
      geometryJson: '{}',
      updatedAt: 1,
    })

    const tombstone = {
      sessionId: id,
      partitionKey: partitionKeyForSession(id),
      storagePath: storagePathFor(id),
      deletedAt: 10,
      purgedAt: null,
    }
    store.deleteSessionWithTombstone(id, tombstone)

    expect(store.getSession(id)).toBeNull()
    expect(store.listSessionTabsState(id)).toHaveLength(0)
    expect(store.listBookmarks(id)).toHaveLength(0)
    expect(store.searchHistory({ sessionId: id })).toHaveLength(0)
    expect(store.listWindowSessions()).toHaveLength(0)
    expect(store.listDownloads(id)).toHaveLength(1)
    expect(store.listPendingTombstones()).toEqual([tombstone])
    store.markTombstonePurged(id, 20)
    expect(store.listPendingTombstones()).toHaveLength(0)
    expect(store.getTombstone(id)?.purgedAt).toBe(20)
  })

  it('设置与维护游标支持 JSON 值', () => {
    const store = new MemoryBrowserStore()
    store.setSetting('pageZoom', { 'ses_1|https://a.com': 1.25 }, 1)
    expect(store.getSetting('pageZoom')).toEqual({ 'ses_1|https://a.com': 1.25 })
    store.setMaintenanceState('auditMediaCursor', { at: 1 }, 2)
    expect(store.getMaintenanceState('auditMediaCursor')).toEqual({ at: 1 })
  })
})

describe('SessionRegistry：生命周期、探测与两段式删除', () => {
  function setup(ids: string[] = []) {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const events: string[] = []
    const queue = [...ids]
    const registry = new SessionRegistry({
      store,
      clock,
      sessionDataDir: SESSION_DATA_DIR,
      idGenerator: () => queue.shift() ?? newId('ses', clock.now()),
      onEvent: (event) => events.push(event.type),
    })
    return { store, clock, registry, events }
  }

  it('create 校验路径、自动挑色并落到 Store', () => {
    const id = newId('ses', 1_000)
    const { registry } = setup([id])
    const session = registry.create({
      name: 'A 店 · 甲工作台',
      storagePath: storagePathFor(id),
    })
    expect(registry.list()).toHaveLength(1)
    expect(session.id).toBe(id)
    expect(session.partitionKey).toBe(`session:${id}`)
    expect(() => registry.create({ name: 'B 店', storagePath: '/tmp/bad' })).toThrow(GinkoError)
  })

  it('update 生效、绑定实体后 platform/policy 不可改、evaluate 强制锁死', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const id = newId('ses', 1_000)
    let bound = false
    const registry = new SessionRegistry({
      store,
      clock,
      sessionDataDir: SESSION_DATA_DIR,
      idGenerator: () => id,
      hasEntityBinding: () => bound,
    })
    const session = registry.create({ name: 'A 店', storagePath: storagePathFor(id) })
    registry.update(session.id, { name: 'A 店 · 甲工作台', color: 'jade' })
    expect(registry.get(session.id).color).toBe('jade')

    bound = true
    expect(() => registry.update(session.id, { platform: 'compass' })).toThrow(GinkoError)
    expect(() => registry.update(session.id, { policy: { ...session.policy, evaluate: true } })).toThrow(GinkoError)
    expect(() => registry.update(session.id, { accountHint: 'A 店' })).not.toThrow()
  })

  it('applyProbeResult：identityEpoch 只在指纹变化时 +1，generic 拒绝探测', () => {
    const id = newId('ses', 1_000)
    const genericId = newId('ses', 1_001)
    const { registry } = setup([id, genericId])
    const created = registry.create({
      name: 'A 店',
      platform: 'compass',
      storagePath: storagePathFor(id),
    })
    const probe1 = registry.applyProbeResult(created.id, {
      health: 'valid',
      identityFingerprint: 'shop:12345',
    })
    expect(probe1.health).toBe('valid')
    expect(probe1.identityEpoch).toBe(1)
    const probe2 = registry.applyProbeResult(created.id, {
      health: 'valid',
      identityFingerprint: 'shop:12345',
    })
    expect(probe2.identityEpoch).toBe(1)
    const probe3 = registry.applyProbeResult(created.id, {
      health: 'valid',
      identityFingerprint: 'shop:99999',
    })
    expect(probe3.identityEpoch).toBe(2)
    expect(() => registry.applyProbeResult(created.id, { health: 'unknown', identityFingerprint: 'x' })).toThrow(
      GinkoError,
    )

    const generic = registry.create({ name: '工作号', storagePath: storagePathFor(genericId) })
    expect(() => registry.applyProbeResult(generic.id, { health: 'valid', identityFingerprint: 'x' })).toThrow(
      GinkoError,
    )
    expect(() => registry.markNeedsRelogin(generic.id)).toThrow(GinkoError)
  })

  it('deleteSession：严格按顺序调用端口，清分区失败则中止并保留会话', async () => {
    const id = newId('ses', 1_000)
    const { store, clock, registry } = setup([id])
    const created = registry.create({
      name: '临时比价',
      platform: 'compass',
      storagePath: storagePathFor(id),
    })
    const calls: string[] = []
    const ports: {
      revokeSessionLeases: () => void
      destroySessionTabs: () => Promise<void>
      clearPartitionData: () => Promise<void>
      clearAuthCache: () => Promise<void>
    } = {
      revokeSessionLeases: vi.fn(() => {
        calls.push('revoke')
      }),
      destroySessionTabs: vi.fn(async () => {
        calls.push('destroyTabs')
      }),
      clearPartitionData: vi.fn(async () => {
        calls.push('clearData')
        throw new Error('EBUSY')
      }),
      clearAuthCache: vi.fn(async () => {
        calls.push('clearAuthCache')
      }),
    }
    await expect(registry.deleteSession(created.id, ports)).rejects.toThrow(GinkoError)
    expect(calls).toEqual(['revoke', 'destroyTabs', 'clearData'])
    expect(registry.get(created.id).id).toBe(created.id)

    ports.clearPartitionData = vi.fn(async () => {
      calls.push('clearData-ok')
    })
    calls.length = 0
    const warn = vi.fn()
    const tombstone = await registry.deleteSession(created.id, { ...ports, onWarning: warn })
    expect(calls).toEqual(['revoke', 'destroyTabs', 'clearData-ok', 'clearAuthCache'])
    expect(tombstone.storagePath).toBe(storagePathFor(created.id))
    expect(tombstone.purgedAt).toBeNull()
    expect(store.getSession(created.id)).toBeNull()
    expect(registry.listPendingTombstones()).toHaveLength(1)
    registry.markTombstonePurged(created.id)
    expect(registry.listPendingTombstones()).toHaveLength(0)
    expect(warn).not.toHaveBeenCalled()
    expect(clock.now()).toBeGreaterThan(0)
  })

  it('sortSessionsForDisplay：固定置顶，组内按 position → createdAt → id 稳定排序', () => {
    const s1 = makeSession(newId('ses', 1), { name: '一', pinned: false, position: 1, createdAt: 100 })
    const s2 = makeSession(newId('ses', 2), { name: '二', pinned: false, position: 0, createdAt: 200 })
    const s3 = makeSession(newId('ses', 3), { name: '三', pinned: true, position: 1, createdAt: 300 })
    const s4 = makeSession(newId('ses', 4), { name: '四', pinned: true, position: 0, createdAt: 400 })
    expect(sortSessionsForDisplay([s1, s2, s3, s4]).map((s) => s.name)).toEqual(['四', '三', '二', '一'])
  })

  it('create / togglePin / reorder：固定追加到固定组末尾，取消固定插回普通组首位，拖拽严格同组 clamp', () => {
    const idA = newId('ses', 1_000)
    const idB = newId('ses', 2_000)
    const idC = newId('ses', 3_000)
    const idD = newId('ses', 4_000)
    const { registry } = setup([idA, idB, idC, idD])

    const a = registry.create({ name: 'A', storagePath: storagePathFor(idA) })
    const b = registry.create({ name: 'B', storagePath: storagePathFor(idB) })
    const c = registry.create({ name: 'C', storagePath: storagePathFor(idC) })
    const d = registry.create({ name: 'D', storagePath: storagePathFor(idD) })
    expect(registry.listOrdered().map((s) => s.name)).toEqual(['A', 'B', 'C', 'D'])
    expect([a.position, b.position, c.position, d.position]).toEqual([0, 1, 2, 3])

    // 固定 C → D：固定组为 [C, D]，普通组为 [A, B]
    const pinnedC = registry.togglePin(c.id)
    expect(pinnedC.pinned).toBe(true)
    expect(pinnedC.position).toBe(0)
    const pinnedD = registry.togglePin(d.id)
    expect(pinnedD.pinned).toBe(true)
    expect(pinnedD.position).toBe(1)
    expect(registry.listOrdered().map((s) => s.name)).toEqual(['C', 'D', 'A', 'B'])

    // 组内调整：普通组 B 上移到 index=2；跨组传 toIndex=0 应被 clamp 到普通组首（index=2）
    registry.reorder(b.id, 0)
    expect(registry.listOrdered().map((s) => s.name)).toEqual(['C', 'D', 'B', 'A'])

    // 固定组 D 上移到 0；跨组传 toIndex=99 应被 clamp 到固定组尾（index=1）
    registry.reorder(d.id, 0)
    expect(registry.listOrdered().map((s) => s.name)).toEqual(['D', 'C', 'B', 'A'])
    registry.reorder(d.id, 99)
    expect(registry.listOrdered().map((s) => s.name)).toEqual(['C', 'D', 'B', 'A'])

    // 取消固定 C → 插到普通组首位，列表变为 [D, C, B, A]
    const unpinnedC = registry.togglePin(c.id)
    expect(unpinnedC.pinned).toBe(false)
    expect(unpinnedC.position).toBe(0)
    expect(registry.listOrdered().map((s) => s.name)).toEqual(['D', 'C', 'B', 'A'])

    // 校验错误边界
    expect(() => registry.reorder(c.id, -1)).toThrow(GinkoError)
    expect(() => registry.reorder(c.id, 1.5)).toThrow(GinkoError)
    expect(() => registry.togglePin(newId('ses', 999))).toThrow(GinkoError)
    expect(() => registry.reorder(newId('ses', 999), 0)).toThrow(GinkoError)
  })
})
