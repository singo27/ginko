/**
 * 会话分区挂载适配器契约测试（M1a）：
 * 路径构造唯一性 / `getStoragePath()` 回填与不一致告警 / proxy 与 UA 映射 /
 * 设备权限默认全拒 + 白名单放行（request & check 两个 handler）/
 * 导航协议白名单 / 失败语义（STAGE_UNAVAILABLE）/ 在线清空失败透传 / 实值查询。
 *
 * 运行：`node node_modules/vitest/vitest.mjs run tests/adapters/partition.test.ts`
 */
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SessionPartitionHost,
  toProxyConfigLike,
  type ElectronSessionLike,
  type ProxyConfigLike,
  type SessionFactoryLike,
  type SessionPartitionAuditEvent,
  type SessionPartitionHostOptions,
} from '../../src/adapters/partition'
import { GinkoError } from '@ginko/browser-core'
import { partitionKeyForSession } from '@ginko/browser-core'
import { createDefaultSessionPolicy, type PermissionKind, type ProxyConfig, type Session } from '@ginko/browser-core'

const SESSION_DATA_DIR = resolve('/var/ginko-fixture/Ginko')
const SESSION_ID = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5w'
const SESSION_ID_B = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5x'

const partitionPathFor = (sessionId: string): string => join(SESSION_DATA_DIR, 'Partitions', 'session', sessionId)

type PermissionRequestHandler = Parameters<ElectronSessionLike['setPermissionRequestHandler']>[0]
type PermissionCheckHandler = Parameters<ElectronSessionLike['setPermissionCheckHandler']>[0]
type WebRequestLike = NonNullable<ElectronSessionLike['webRequest']>
type BeforeRequestListener = Parameters<WebRequestLike['onBeforeRequest']>[1]

type WarningRecord = { message: string; details?: Record<string, unknown> }

function makeSession(id: string = SESSION_ID, overrides: Partial<Session> = {}): Session {
  return {
    id,
    name: 'A 店 · 甲工作台',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: partitionKeyForSession(id),
    storagePath: partitionPathFor(id),
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: 1_000,
    lastUsedAt: 1_000,
    ...overrides,
  }
}

const NATIVE_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.207 Electron/45.3.3 Safari/537.36'
const STRIPPED_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.207 Safari/537.36'

/** 记录调用的 fake Electron Session（不 import electron）。 */
class FakeSession implements ElectronSessionLike {
  readonly storagePath: string
  readonly proxyCalls: ProxyConfigLike[] = []
  readonly userAgentCalls: string[] = []
  nativeUserAgent = NATIVE_UA
  clearDataCalls = 0
  clearAuthCacheCalls = 0
  permissionRequestHandler: PermissionRequestHandler | null = null
  permissionCheckHandler: PermissionCheckHandler | null = null
  navigationFilter: { urls: string[] } | null = null
  navigationListener: BeforeRequestListener | null = null
  readonly webRequest: WebRequestLike | undefined
  setProxyError: unknown = null
  setUserAgentError: unknown = null
  clearDataError: unknown = null
  clearAuthCacheError: unknown = null

  constructor(storagePath: string, options: { withWebRequest?: boolean } = {}) {
    this.storagePath = storagePath
    this.webRequest =
      options.withWebRequest === false
        ? undefined
        : {
            onBeforeRequest: (filter, listener) => {
              this.navigationFilter = filter
              this.navigationListener = listener
            },
          }
  }

  getStoragePath(): string {
    return this.storagePath
  }

  async clearData(): Promise<void> {
    this.clearDataCalls += 1
    if (this.clearDataError !== null) throw this.clearDataError
  }

  async clearAuthCache(): Promise<void> {
    this.clearAuthCacheCalls += 1
    if (this.clearAuthCacheError !== null) throw this.clearAuthCacheError
  }

  async setProxy(config: ProxyConfigLike): Promise<void> {
    if (this.setProxyError !== null) throw this.setProxyError
    this.proxyCalls.push(config)
  }

  getUserAgent(): string {
    return this.nativeUserAgent
  }

  setUserAgent(userAgent: string): void {
    if (this.setUserAgentError !== null) throw this.setUserAgentError
    this.userAgentCalls.push(userAgent)
  }

  setPermissionRequestHandler(handler: PermissionRequestHandler): void {
    this.permissionRequestHandler = handler
  }

  setPermissionCheckHandler(handler: PermissionCheckHandler): void {
    this.permissionCheckHandler = handler
  }
}

class FakeFactory implements SessionFactoryLike {
  readonly paths: string[] = []
  private readonly build: (path: string) => ElectronSessionLike

  constructor(build: (path: string) => ElectronSessionLike) {
    this.build = build
  }

  fromPath(path: string): ElectronSessionLike {
    this.paths.push(path)
    return this.build(path)
  }
}

type Harness = {
  host: SessionPartitionHost
  factory: FakeFactory
  sessions: FakeSession[]
  warnings: WarningRecord[]
  audits: SessionPartitionAuditEvent[]
}

function createHarness(
  options: {
    buildSession?: (path: string) => FakeSession
    isPermissionAllowed?: SessionPartitionHostOptions['isPermissionAllowed']
    requestPermission?: SessionPartitionHostOptions['requestPermission']
    shouldHideClientUserAgent?: SessionPartitionHostOptions['shouldHideClientUserAgent']
  } = {},
): Harness {
  const sessions: FakeSession[] = []
  const buildSession = options.buildSession ?? ((path: string) => new FakeSession(path))
  const factory = new FakeFactory((path) => {
    const session = buildSession(path)
    sessions.push(session)
    return session
  })
  const warnings: WarningRecord[] = []
  const audits: SessionPartitionAuditEvent[] = []
  const host = new SessionPartitionHost({
    sessionDataDir: SESSION_DATA_DIR,
    factory,
    isPermissionAllowed: options.isPermissionAllowed ?? (() => false),
    ...(options.requestPermission !== undefined ? { requestPermission: options.requestPermission } : {}),
    ...(options.shouldHideClientUserAgent !== undefined
      ? { shouldHideClientUserAgent: options.shouldHideClientUserAgent }
      : {}),
    onWarning: (message, details) => {
      warnings.push({ message, details })
    },
    onAudit: (event) => {
      audits.push(event)
    },
  })
  return { host, factory, sessions, warnings, audits }
}

function firstSession(harness: Harness): FakeSession {
  const session = harness.sessions[0]
  if (session === undefined) throw new Error('fake session 未创建')
  return session
}

/** 断言 promise 以 `STAGE_UNAVAILABLE(reason)` 失败并返回错误对象。 */
async function expectStageUnavailable(promise: Promise<unknown>, reason: string): Promise<GinkoError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(GinkoError)
    const ginkoError = error as GinkoError
    expect(ginkoError.code).toBe('STAGE_UNAVAILABLE')
    expect(ginkoError.details).toMatchObject({ reason })
    return ginkoError
  }
  throw new Error(`预期抛出 STAGE_UNAVAILABLE（reason=${reason}），但调用成功`)
}

/** 触发权限 request handler 并取回 callback 结果。 */
function invokeRequestPermission(handler: PermissionRequestHandler, permission: string, details: unknown): boolean {
  const results: boolean[] = []
  handler(
    null,
    permission,
    (granted) => {
      results.push(granted)
    },
    details,
  )
  const result = results[0]
  if (result === undefined) throw new Error('权限 request handler 未调用 callback')
  return result
}

describe('partition：物理路径与 storagePath 实值', () => {
  it('分区路径只在 mount 内按 sessionDataDir 拼接一次，并回填 getStoragePath() 实值', async () => {
    const harness = createHarness()
    const mounted = await harness.host.mount(makeSession())

    expect(harness.factory.paths).toEqual([partitionPathFor(SESSION_ID)])
    expect(mounted.storagePath).toBe(partitionPathFor(SESSION_ID))
    expect(harness.host.getLiveStoragePath(SESSION_ID)).toBe(partitionPathFor(SESSION_ID))
    expect(harness.host.mountedSessionIds()).toEqual([SESSION_ID])
    // 库内记录与实值一致时不得告警
    expect(harness.warnings).toEqual([])
  })

  it('重复 mount 同一会话幂等：不再 fromPath、不重复注册 handler', async () => {
    const harness = createHarness()
    const first = await harness.host.mount(makeSession())
    const second = await harness.host.mount(makeSession())

    expect(harness.factory.paths).toHaveLength(1)
    expect(second.storagePath).toBe(first.storagePath)
    expect(second.electronSession).toBe(first.electronSession)
  })

  it('getStoragePath() 实值与库内 storagePath 不一致时告警、不抛错、以实值为准', async () => {
    const harness = createHarness()
    const recordedPath = '/legacy/Partitions/session/ses_01jz5r2k7m8n9p0q1r2s3t4v5w'
    const mounted = await harness.host.mount(makeSession(SESSION_ID, { storagePath: recordedPath }))

    expect(mounted.storagePath).toBe(partitionPathFor(SESSION_ID))
    const warning = harness.warnings.find((item) => item.message.includes('不一致'))
    expect(warning).toBeDefined()
    expect(warning?.details).toMatchObject({
      sessionId: SESSION_ID,
      recorded: recordedPath,
      live: partitionPathFor(SESSION_ID),
    })
  })

  it('getStoragePath() 返回空值时抛 STAGE_UNAVAILABLE 且不登记为已挂载', async () => {
    const harness = createHarness({ buildSession: () => new FakeSession('') })
    const error = await expectStageUnavailable(harness.host.mount(makeSession()), 'partition_storage_path_unavailable')
    expect(error.message).toContain('空值')
    expect(harness.host.getLiveStoragePath(SESSION_ID)).toBeNull()
    expect(harness.host.mountedSessionIds()).toEqual([])
  })

  it('非法 sessionId 拒绝拼接分区路径（路径穿越防护）', async () => {
    const harness = createHarness()
    await expect(harness.host.mount(makeSession('../../evil'))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    expect(harness.factory.paths).toEqual([])
  })

  it('getLiveStoragePath 只返回已挂载会话实值，mountedSessionIds 保持挂载顺序', async () => {
    const harness = createHarness()
    expect(harness.host.getLiveStoragePath(SESSION_ID)).toBeNull()

    await harness.host.mount(makeSession(SESSION_ID))
    await harness.host.mount(makeSession(SESSION_ID_B))

    expect(harness.host.mountedSessionIds()).toEqual([SESSION_ID, SESSION_ID_B])
    expect(harness.host.getLiveStoragePath(SESSION_ID)).toBe(partitionPathFor(SESSION_ID))
    expect(harness.host.getLiveStoragePath(SESSION_ID_B)).toBe(partitionPathFor(SESSION_ID_B))
    expect(harness.host.getLiveStoragePath('ses_01jz5r2k7m8n9p0q1r2s3t4v5z')).toBeNull()
  })
})

describe('partition：proxy / UA 同步挂载', () => {
  it('按 proxy.mode 精确映射 setProxy，不夹带多余字段', async () => {
    const cases: { proxy: ProxyConfig; expected: ProxyConfigLike }[] = [
      { proxy: { mode: 'system' }, expected: { mode: 'system' } },
      { proxy: { mode: 'direct' }, expected: { mode: 'direct' } },
      {
        proxy: {
          mode: 'fixed_servers',
          rules: 'http=127.0.0.1:7890;https=127.0.0.1:7890',
          bypassList: 'localhost,127.0.0.1',
        },
        expected: {
          mode: 'fixed_servers',
          proxyRules: 'http=127.0.0.1:7890;https=127.0.0.1:7890',
          proxyBypassRules: 'localhost,127.0.0.1',
        },
      },
      {
        proxy: { mode: 'fixed_servers', rules: 'socks5://127.0.0.1:1080' },
        expected: { mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:1080' },
      },
    ]

    for (const testCase of cases) {
      const harness = createHarness()
      await harness.host.mount(makeSession(SESSION_ID, { proxy: testCase.proxy }))
      expect(firstSession(harness).proxyCalls).toEqual([testCase.expected])
    }
  })

  it('未配置 userAgent 时写入剥离 Electron/ 的内置 UA，禁止空串', async () => {
    const harness = createHarness()
    await harness.host.mount(makeSession())
    expect(firstSession(harness).userAgentCalls).toEqual([STRIPPED_UA])
    expect(harness.host.getNativeUserAgent(SESSION_ID)).toBe(NATIVE_UA)
  })

  it('显式 userAgent 覆盖优先生效', async () => {
    const harness = createHarness()
    await harness.host.mount(makeSession(SESSION_ID, { userAgent: 'GinkoTest/1.0' }))
    expect(firstSession(harness).userAgentCalls).toEqual(['GinkoTest/1.0'])
  })

  it('userAgent 空串视为未覆盖，写入剥离后的内置 UA', async () => {
    const harness = createHarness()
    await harness.host.mount(makeSession(SESSION_ID, { userAgent: '' }))
    expect(firstSession(harness).userAgentCalls).toEqual([STRIPPED_UA])
  })

  it('开启 shouldHideClientUserAgent 时同时剥离 Ginko/ 与 Electron/，保留原始 nativeUserAgent', async () => {
    const rawNative =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Ginko/0.3.0 Chrome/156.0.8078.100 Electron/45.3.3 Safari/537.36'
    const cleanUa =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.100 Safari/537.36'
    const harness = createHarness({
      buildSession: (path) => {
        const fake = new FakeSession(path)
        fake.nativeUserAgent = rawNative
        return fake
      },
      shouldHideClientUserAgent: () => true,
    })
    await harness.host.mount(makeSession())
    expect(firstSession(harness).userAgentCalls).toEqual([cleanUa])
    expect(harness.host.getNativeUserAgent(SESSION_ID)).toBe(rawNative)
  })

  it('内置 UA 为空时挂载失败且不调用 setUserAgent 空串', async () => {
    const harness = createHarness({
      buildSession: (path) => {
        const fake = new FakeSession(path)
        fake.nativeUserAgent = ''
        return fake
      },
    })
    await expectStageUnavailable(harness.host.mount(makeSession()), 'partition_set_user_agent_failed')
    expect(firstSession(harness).userAgentCalls).toEqual([])
  })

  it('toProxyConfigLike 对 fixed_servers 只在提供 bypassList 时携带该字段', () => {
    expect(toProxyConfigLike({ mode: 'system' })).toEqual({ mode: 'system' })
    expect(toProxyConfigLike({ mode: 'fixed_servers', rules: 'socks5://127.0.0.1:1080' })).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'socks5://127.0.0.1:1080',
    })
  })
})

describe('partition：设备权限默认全拒（security.md S4）', () => {
  const ALLOWED_ORIGIN = 'https://fxg.portal-alpha.com'

  it('request 与 check 两个 handler 共用白名单判定，其余默认全拒', async () => {
    const decisions: { sessionId: string; origin: string; permission: PermissionKind }[] = []
    const harness = createHarness({
      isPermissionAllowed: (args) => {
        decisions.push(args)
        return args.origin === ALLOWED_ORIGIN && args.permission === 'camera'
      },
    })
    await harness.host.mount(makeSession())
    const fake = firstSession(harness)
    expect(fake.permissionRequestHandler).not.toBeNull()
    expect(fake.permissionCheckHandler).not.toBeNull()

    const requestHandler = fake.permissionRequestHandler
    const checkHandler = fake.permissionCheckHandler
    if (requestHandler === null || checkHandler === null) throw new Error('权限 handler 未注册')

    // request：未入白名单的 origin 默认拒绝
    expect(
      invokeRequestPermission(requestHandler, 'camera', {
        securityOrigin: 'https://evil.example',
      }),
    ).toBe(false)
    // request：命中白名单放行（details.securityOrigin 大小写 / 默认端口由判定层规范化）
    expect(
      invokeRequestPermission(requestHandler, 'camera', {
        securityOrigin: 'HTTPS://FXG.Portal-Alpha.com:443',
        requestingUrl: 'https://fxg.portal-alpha.com/goods',
      }),
    ).toBe(true)
    // check：入参 requestingOrigin 命中放行
    expect(checkHandler(null, 'camera', ALLOWED_ORIGIN, {})).toBe(true)
    expect(checkHandler(null, 'camera', 'https://other.example', {})).toBe(false)
    // 缺失 / 非法 origin 一律拒绝
    expect(checkHandler(null, 'camera', '', {})).toBe(false)
    expect(invokeRequestPermission(requestHandler, 'camera', { securityOrigin: 'file:///etc/passwd' })).toBe(false)

    // 白名单判定拿到的是规范化 origin 与 PermissionKind
    expect(decisions).toContainEqual({
      sessionId: SESSION_ID,
      origin: ALLOWED_ORIGIN,
      permission: 'camera',
    })

    // 非白名单权限种类（如 fullscreen）永远拒绝，且不调用判定回调
    const decisionsBefore = decisions.length
    expect(
      invokeRequestPermission(requestHandler, 'fullscreen', {
        securityOrigin: ALLOWED_ORIGIN,
      }),
    ).toBe(false)
    expect(decisions.length).toBe(decisionsBefore)
  })

  it('策略拒绝时异步等待人工裁决，callback 只调用一次', async () => {
    const calls: { origin: string; permission: PermissionKind; webContentsId?: number }[] = []
    const harness = createHarness({
      isPermissionAllowed: () => false,
      requestPermission: async (args) => {
        calls.push(args)
        return true
      },
    })
    await harness.host.mount(makeSession())
    const requestHandler = firstSession(harness).permissionRequestHandler
    if (requestHandler === null) throw new Error('权限 request handler 未注册')

    const results: boolean[] = []
    await new Promise<void>((resolve) => {
      requestHandler(
        { id: 7 },
        'camera',
        (granted) => {
          results.push(granted)
          resolve()
        },
        { securityOrigin: ALLOWED_ORIGIN },
      )
    })
    expect(results).toEqual([true])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      sessionId: SESSION_ID,
      origin: ALLOWED_ORIGIN,
      permission: 'camera',
      webContentsId: 7,
    })
  })

  it('人工裁决拒绝 / 抛错时按拒绝收尾', async () => {
    const denyHarness = createHarness({
      isPermissionAllowed: () => false,
      requestPermission: async () => false,
    })
    await denyHarness.host.mount(makeSession())
    const denyHandler = firstSession(denyHarness).permissionRequestHandler
    if (denyHandler === null) throw new Error('权限 request handler 未注册')
    const denied = await new Promise<boolean>((resolve) => {
      denyHandler(null, 'camera', resolve, { securityOrigin: ALLOWED_ORIGIN })
    })
    expect(denied).toBe(false)

    const throwHarness = createHarness({
      isPermissionAllowed: () => false,
      requestPermission: async () => {
        throw new Error('prompt failed')
      },
    })
    await throwHarness.host.mount(makeSession())
    const throwHandler = firstSession(throwHarness).permissionRequestHandler
    if (throwHandler === null) throw new Error('权限 request handler 未注册')
    const errored = await new Promise<boolean>((resolve) => {
      throwHandler(null, 'camera', resolve, { securityOrigin: ALLOWED_ORIGIN })
    })
    expect(errored).toBe(false)
  })

  it('白名单判定抛错时按默认全拒处理并告警', async () => {
    const harness = createHarness({
      isPermissionAllowed: () => {
        throw new Error('policy exploded')
      },
    })
    await harness.host.mount(makeSession())
    const requestHandler = firstSession(harness).permissionRequestHandler
    if (requestHandler === null) throw new Error('权限 request handler 未注册')

    expect(invokeRequestPermission(requestHandler, 'camera', { securityOrigin: ALLOWED_ORIGIN })).toBe(false)
    expect(harness.warnings.some((item) => item.message.includes('全拒'))).toBe(true)
  })
})

describe('partition：导航协议白名单（security.md S3）', () => {
  it('顶层 / 子框架导航只放行 http/https，其余 cancel 并审计 navigation_blocked', async () => {
    const harness = createHarness()
    await harness.host.mount(makeSession())
    const fake = firstSession(harness)
    expect(fake.navigationFilter).toEqual({ urls: ['<all_urls>'] })
    const listener = fake.navigationListener
    if (listener === null) throw new Error('onBeforeRequest 未注册')

    const decide = (url: string, resourceType = 'mainFrame'): boolean => {
      const results: { cancel: boolean }[] = []
      listener({ url, resourceType }, (result) => {
        results.push(result)
      })
      const result = results[0]
      if (result === undefined) throw new Error('onBeforeRequest 未调用 callback')
      return result.cancel
    }

    expect(decide('https://fxg.portal-alpha.com/goods')).toBe(false)
    expect(decide('http://localhost:3000/')).toBe(false)
    expect(decide('javascript:alert(1)')).toBe(true)
    expect(decide('file:///etc/passwd')).toBe(true)
    expect(decide('file:///etc/passwd', 'subFrame')).toBe(true)

    const blocked = harness.audits.filter((event) => event.type === 'navigation_blocked')
    expect(blocked).toHaveLength(3)
    expect(blocked[0]).toMatchObject({
      type: 'navigation_blocked',
      sessionId: SESSION_ID,
      url: 'javascript:alert(1)',
      resourceType: 'mainFrame',
    })
    expect(blocked[1]).toMatchObject({ url: 'file:///etc/passwd', resourceType: 'mainFrame' })
    expect(blocked[2]).toMatchObject({ resourceType: 'subFrame' })

    // 子资源不是导航，不在 S3 导航白名单边界内（避免误伤 data: 图片 / WebSocket）
    expect(decide('data:image/png;base64,AAAA', 'image')).toBe(false)
    expect(decide('wss://example.com/socket', 'other')).toBe(false)

    // Electron 独立 DevTools 窗口内置前端仅在无网页来源时放行；网页发起或非 bundled 路径仍拦截
    expect(decide('devtools://devtools/bundled/devtools_app.html?experiments=true', 'mainFrame')).toBe(false)
    const blockedRef: { cancel: boolean }[] = []
    listener(
      {
        url: 'devtools://devtools/bundled/devtools_app.html',
        resourceType: 'mainFrame',
        referrer: 'https://evil.example/',
      } as never,
      (res) => blockedRef.push(res),
    )
    expect(blockedRef[0]?.cancel).toBe(true)
    expect(decide('devtools://evil/index.html', 'mainFrame')).toBe(true)
  })

  it('Session 上无 webRequest 时告警但不阻断挂载（Electron 45 可选能力）', async () => {
    const harness = createHarness({
      buildSession: (path) => new FakeSession(path, { withWebRequest: false }),
    })
    const mounted = await harness.host.mount(makeSession())

    expect(mounted.storagePath).toBe(partitionPathFor(SESSION_ID))
    expect(harness.warnings.some((item) => item.message.includes('webRequest'))).toBe(true)
    expect(harness.host.mountedSessionIds()).toEqual([SESSION_ID])
  })
})

describe('partition：失败语义与在线清空', () => {
  it('fromPath 抛错 → STAGE_UNAVAILABLE(partition_from_path_failed)', async () => {
    const warnings: WarningRecord[] = []
    const host = new SessionPartitionHost({
      sessionDataDir: SESSION_DATA_DIR,
      factory: {
        fromPath: () => {
          throw new Error('fromPath exploded')
        },
      },
      isPermissionAllowed: () => false,
      onWarning: (message, details) => {
        warnings.push({ message, details })
      },
    })

    const error = await expectStageUnavailable(host.mount(makeSession()), 'partition_from_path_failed')
    expect(error.message).toContain('fromPath exploded')
    expect(warnings.some((item) => item.details?.reason === 'partition_from_path_failed')).toBe(true)
    expect(host.mountedSessionIds()).toEqual([])
  })

  it('setProxy 失败 → STAGE_UNAVAILABLE(partition_set_proxy_failed) 且不登记已挂载', async () => {
    const harness = createHarness({
      buildSession: (path) => {
        const session = new FakeSession(path)
        session.setProxyError = new Error('proxy boom')
        return session
      },
    })

    const error = await expectStageUnavailable(harness.host.mount(makeSession()), 'partition_set_proxy_failed')
    expect(error.message).toContain('proxy boom')
    expect(harness.host.getLiveStoragePath(SESSION_ID)).toBeNull()
    expect(harness.host.mountedSessionIds()).toEqual([])
  })

  it('setProxy 失败的 cause 去掉 URL userinfo，不把账密写进 warning', async () => {
    const canary = 'GINKO_0014C_CANARY_PROXY_PASSWORD'
    const harness = createHarness({
      buildSession: (path) => {
        const session = new FakeSession(path)
        session.setProxyError = new Error(`failed rules=http://u:${canary}@10.0.0.1:7890`)
        return session
      },
    })
    const error = await expectStageUnavailable(harness.host.mount(makeSession()), 'partition_set_proxy_failed')
    expect(JSON.stringify(error)).not.toContain(canary)
    expect(JSON.stringify(harness.warnings)).not.toContain(canary)
    expect(error.message).toContain('http://10.0.0.1:7890')
  })

  it('destroyPartitionData 成功后仍保留实值供 SessionRegistry 复核（0028）', async () => {
    const harness = createHarness()
    await harness.host.mount(makeSession())
    const fake = firstSession(harness)

    await harness.host.destroyPartitionData({ id: SESSION_ID })

    expect(fake.clearDataCalls).toBe(1)
    expect(fake.clearAuthCacheCalls).toBe(1)
    // 墓碑写库前仍可复核 getStoragePath() 实值
    expect(harness.host.getLiveStoragePath(SESSION_ID)).toBe(partitionPathFor(SESSION_ID))
  })

  it('clearData / clearAuthCache 失败原样抛出（上层中止删除）', async () => {
    const clearDataHarness = createHarness()
    await clearDataHarness.host.mount(makeSession())
    const clearDataFake = firstSession(clearDataHarness)
    const clearDataError = new Error('clearData failed')
    clearDataFake.clearDataError = clearDataError

    await expect(clearDataHarness.host.destroyPartitionData({ id: SESSION_ID })).rejects.toBe(clearDataError)
    expect(clearDataFake.clearAuthCacheCalls).toBe(0)

    const clearAuthHarness = createHarness()
    await clearAuthHarness.host.mount(makeSession())
    const clearAuthFake = firstSession(clearAuthHarness)
    const clearAuthError = new Error('clearAuthCache failed')
    clearAuthFake.clearAuthCacheError = clearAuthError

    await expect(clearAuthHarness.host.destroyPartitionData({ id: SESSION_ID })).rejects.toBe(clearAuthError)
  })

  it('未挂载会话的 destroyPartitionData 为空操作（物理目录交给启动期墓碑清理）', async () => {
    const harness = createHarness()
    await expect(harness.host.destroyPartitionData({ id: SESSION_ID })).resolves.toBeUndefined()
    expect(harness.sessions).toEqual([])
  })
})

describe('partition：媒体权限映射（camera / microphone）', () => {
  const ORIGIN = 'https://meet.example'

  it('media 按 details.mediaTypes 拆分；允许的类型不再重复询问', async () => {
    const calls: PermissionKind[] = []
    const harness = createHarness({
      isPermissionAllowed: (args) => args.origin === ORIGIN && args.permission === 'microphone',
      requestPermission: async (args) => {
        calls.push(args.permission)
        return args.permission === 'camera'
      },
    })
    await harness.host.mount(makeSession())
    const requestHandler = firstSession(harness).permissionRequestHandler
    if (requestHandler === null) throw new Error('权限 request handler 未注册')

    // 只要麦克风且白名单已允许 → 直接放行，不再询问
    const audioOnly = await new Promise<boolean>((resolve) => {
      requestHandler(null, 'media', resolve, { securityOrigin: ORIGIN, mediaTypes: ['audio'] })
    })
    expect(audioOnly).toBe(true)
    expect(calls).toEqual([])

    // 同时要摄像头 + 麦克风：只询问未允许的摄像头，且按种类传给人侧裁决
    calls.length = 0
    const both = await new Promise<boolean>((resolve) => {
      requestHandler(null, 'media', resolve, { securityOrigin: ORIGIN, mediaTypes: ['video', 'audio'] })
    })
    expect(both).toBe(true)
    expect(calls).toEqual(['camera'])
  })

  it('check handler 对 media 要求所有请求类型都命中白名单', async () => {
    const harness = createHarness({
      isPermissionAllowed: (args) => args.origin === ORIGIN && args.permission === 'camera',
    })
    await harness.host.mount(makeSession())
    const checkHandler = firstSession(harness).permissionCheckHandler
    if (checkHandler === null) throw new Error('权限 check handler 未注册')
    expect(checkHandler(null, 'media', ORIGIN, { mediaTypes: ['video'] })).toBe(true)
    expect(checkHandler(null, 'media', ORIGIN, { mediaTypes: ['video', 'audio'] })).toBe(false)
    expect(checkHandler(null, 'media', ORIGIN, { mediaTypes: ['audio'] })).toBe(false)
    // Chromium 的 check 常不带 mediaTypes：只要任一类型命中就放行，否则 getUserMedia 会挂起
    expect(checkHandler(null, 'media', ORIGIN, {})).toBe(true)
  })
})
