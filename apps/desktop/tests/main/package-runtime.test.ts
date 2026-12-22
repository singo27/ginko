/**
 * 平台包运行时（M2 D1 / P1）：组件图挂载、可逆注册、幂等、并发串行与版本切换。
 *
 * 用真实 `new Context()` + 真实 `ctx.effect` / `fiber.dispose()`，不 mock Cordis。
 */
import { Context } from '@ginko/cordis'
import {
  gateSatisfactionKey,
  type EndpointDecl,
  type PackageComponent,
  type PlatformPackageManifest,
  type ScriptManifest,
  type SourceDecl,
  type ToolDecl,
} from '@ginko/contracts'
import { describe, expect, it } from 'vitest'
import type { LoadedPackage, PackageDeclarations } from '../../src/main/plugins/packages/loader'
import { PackageRuntime, type PackageSnapshot, type PackageStartResult } from '../../src/main/plugins/packages/runtime'

const READY_EXTERNAL_KEYS: ReadonlySet<string> = new Set([
  'service:signedFetch',
  'service:scriptRuns',
  'domain:commerce@^1',
])

const PLATFORM: PackageComponent = {
  id: 'compass.platform',
  kind: 'platform',
  activation: 'required',
  requires: [],
  provides: ['platform:compass'],
}

const IDENTITY: PackageComponent = {
  id: 'compass.identity',
  kind: 'identity',
  activation: 'required',
  requires: ['platform:compass', 'service:signedFetch'],
  provides: ['identity:compass'],
}

const ENDPOINTS_FINANCE: PackageComponent = {
  id: 'compass.endpoints.finance',
  kind: 'endpoints',
  activation: 'required',
  requires: ['platform:compass', 'service:signedFetch'],
  provides: ['endpoint:alpha.compass.get_shop_info', 'endpoint:alpha.compass.download_file_sync'],
}

const SCRIPTS_FINANCE: PackageComponent = {
  id: 'compass.scripts.finance',
  kind: 'script',
  activation: 'optional',
  requires: ['identity:compass', 'endpoint:alpha.compass.download_file_sync', 'service:scriptRuns'],
  provides: ['script:compass-finance-analysis'],
}

const SOURCES_FINANCE: PackageComponent = {
  id: 'compass.sources.finance',
  kind: 'source',
  activation: 'optional',
  requires: ['script:compass-finance-analysis', 'domain:commerce@^1'],
  provides: ['source:alpha-compass-finance-analysis'],
}

const ENDPOINTS_ORDERS: PackageComponent = {
  id: 'compass.endpoints.orders',
  kind: 'endpoints',
  activation: 'gated',
  gate: { reason: 'not-recorded' },
  requires: ['platform:compass', 'service:signedFetch'],
  provides: ['endpoint:alpha.compass.order_export', 'endpoint:alpha.compass.order_export_status'],
}

const SCRIPTS_ORDERS: PackageComponent = {
  id: 'compass.scripts.orders',
  kind: 'script',
  activation: 'gated',
  gate: { reason: 'not-recorded' },
  requires: ['identity:compass', 'endpoint:alpha.compass.order_export'],
  provides: ['script:compass-orders'],
}

const SOURCES_ORDERS: PackageComponent = {
  id: 'compass.sources.orders',
  kind: 'source',
  activation: 'optional',
  requires: ['script:compass-orders', 'domain:commerce@^1'],
  provides: ['source:alpha-compass-orders'],
}

const OPTIONAL_MISSING: PackageComponent = {
  id: 'compass.scripts.optional-missing',
  kind: 'script',
  activation: 'optional',
  requires: ['service:writeGate'],
  provides: ['script:compass-optional-missing'],
}

/** 故意打乱书写顺序：拓扑必须由 requires 决定，而不是数组顺序。 */
function createManifest(version = '1.0.0'): PlatformPackageManifest {
  return {
    id: 'alpha',
    version,
    sdk: 1,
    kind: 'platform',
    origins: ['https://compass.portal-alpha.com'],
    dependencies: { workspace: '^1' },
    components: [
      SOURCES_FINANCE,
      SCRIPTS_FINANCE,
      ENDPOINTS_ORDERS,
      ENDPOINTS_FINANCE,
      IDENTITY,
      PLATFORM,
      SCRIPTS_ORDERS,
      SOURCES_ORDERS,
      OPTIONAL_MISSING,
    ],
  }
}

function createLoaded(version = '1.0.0', hash = `hash-${version}`): LoadedPackage {
  return { dir: `/tmp/alpha@${version}`, hash, manifest: createManifest(version), declarations: createDeclarations() }
}

/** 只有 platform 节点、没有内容声明的最小包（验证三字段显式空数组）。 */
function createMinimalLoaded(): LoadedPackage {
  const manifest: PlatformPackageManifest = {
    id: 'alpha',
    version: '1.0.0',
    sdk: 1,
    kind: 'platform',
    origins: ['https://compass.portal-alpha.com'],
    components: [PLATFORM],
  }
  return { dir: '/tmp/alpha@1.0.0', hash: 'hash-minimal', manifest }
}

function endpointDecl(id: string, patch: Partial<EndpointDecl> = {}): EndpointDecl {
  return {
    id,
    method: 'GET',
    origin: 'https://compass.portal-alpha.com',
    pathTemplate: '/api/shop/common/get_shop_info',
    effect: 'read',
    response: { kind: 'json', schema: './schemas/shop-info.json', maxBytes: 1_048_576 },
    ...patch,
  }
}

function scriptManifest(id: string): ScriptManifest {
  return {
    id,
    label: id,
    entry: './main.js',
    session: { platform: 'compass', requireHealth: 'valid' },
    permissions: ['nav', 'output'],
    outputs: [{ kind: 'file', name: id }],
    limits: {
      step_timeout_ms: 30_000,
      total_timeout_ms: 900_000,
      max_steps: 500,
      max_poll_attempts: 120,
      max_artifact_bytes: 10_485_760,
    },
  }
}

function sourceDecl(id: string): SourceDecl {
  return {
    id,
    artifact: { kind: 'xlsx' },
    entity: 'workspace.income_expense',
    grain: 'day',
    nullPolicy: 'nullable',
  }
}

/** 与 `components[].provides` 齐平的声明集：全部 active provides 都能闭合。 */
function createDeclarations(): PackageDeclarations {
  const endpoints = new Map<string, EndpointDecl>([
    ['compass.get_shop_info', endpointDecl('compass.get_shop_info')],
    ['compass.download_file_sync', endpointDecl('compass.download_file_sync', { pathTemplate: '/api/download' })],
    [
      'compass.order_export',
      endpointDecl('compass.order_export', { method: 'POST', pathTemplate: '/api/order/export' }),
    ],
    [
      'compass.order_export_status',
      endpointDecl('compass.order_export_status', { pathTemplate: '/api/order/export/status' }),
    ],
  ])
  const scripts = new Map<string, ScriptManifest>([
    ['compass-finance-analysis', scriptManifest('compass-finance-analysis')],
    ['compass-orders', scriptManifest('compass-orders')],
  ])
  const sources = new Map<string, SourceDecl>([
    ['alpha-compass-finance-analysis', sourceDecl('alpha-compass-finance-analysis')],
    ['alpha-compass-orders', sourceDecl('alpha-compass-orders')],
  ])
  const tools: ToolDecl[] = [
    { name: 'alpha_compass_getShopInfo', uses: 'endpoint:compass.get_shop_info' },
    { name: 'alpha_compass_collectFinanceAnalysis', uses: 'script:compass-finance-analysis' },
    { name: 'alpha_compass_identity', uses: 'identity:compass' },
    { name: 'alpha_compass_exportOrders', uses: 'endpoint:compass.order_export' },
  ]
  return { endpoints, sources, scripts, tools, schemas: new Map() }
}

function createLoadedWithDeclarations(): LoadedPackage {
  return { ...createLoaded(), declarations: createDeclarations() }
}

function createRecorder() {
  const registered: string[] = []
  const disposed: string[] = []
  return {
    registered,
    disposed,
    registrar: (node: PackageComponent) => {
      registered.push(node.id)
      return () => {
        disposed.push(node.id)
      }
    },
  }
}

function expectStarted(result: PackageStartResult): asserts result is { ok: true; snapshot: PackageSnapshot } {
  if (!result.ok) throw new Error(`预期启动成功：${JSON.stringify(result.issues)}`)
}

function expectFailed(result: PackageStartResult): readonly { code: string; message: string }[] {
  if (result.ok) throw new Error('预期启动失败')
  return result.issues
}

describe('package runtime', () => {
  it('合法图按拓扑注册 active 节点，optional/gated 未满足时不注册且写入 inactive 快照', async () => {
    const ctx = new Context()
    const recorder = createRecorder()
    const runtime = new PackageRuntime(ctx, { registrar: recorder.registrar })

    const result = await runtime.start(createLoaded(), READY_EXTERNAL_KEYS)
    expectStarted(result)

    expect(result.snapshot).toMatchObject({
      id: 'alpha',
      version: '1.0.0',
      hash: 'hash-1.0.0',
      status: 'active',
      frozenDeps: { workspace: '^1' },
    })

    expect(result.snapshot.tools).toEqual([
      { name: 'alpha_compass_getShopInfo', uses: 'endpoint:compass.get_shop_info', tier: 'read' },
      { name: 'alpha_compass_collectFinanceAnalysis', uses: 'script:compass-finance-analysis', tier: 'act' },
      { name: 'alpha_compass_identity', uses: 'identity:compass', tier: 'read' },
    ])
    expect(result.snapshot.inactiveTools).toEqual([
      { name: 'alpha_compass_exportOrders', uses: 'endpoint:compass.order_export', reason: 'not-recorded' },
    ])
    expect(result.snapshot.toolIssues).toEqual([])

    expect(new Set(result.snapshot.activeNodes)).toEqual(
      new Set([
        'compass.platform',
        'compass.identity',
        'compass.endpoints.finance',
        'compass.scripts.finance',
        'compass.sources.finance',
      ]),
    )
    expect(recorder.registered).toEqual([...result.snapshot.activeNodes])
    expect(recorder.registered).not.toContain('compass.endpoints.orders')
    expect(recorder.registered).not.toContain('compass.scripts.orders')
    expect(recorder.registered).not.toContain('compass.sources.orders')
    expect(recorder.registered).not.toContain('compass.scripts.optional-missing')

    // 拓扑：包内提供的依赖必须先于依赖者注册。
    const providerOf = new Map<string, string>()
    for (const node of createManifest().components) {
      for (const key of node.provides) providerOf.set(key, node.id)
    }
    for (const [index, id] of recorder.registered.entries()) {
      const node = createManifest().components.find((component) => component.id === id)
      if (node === undefined) throw new Error(`未知节点：${id}`)
      for (const key of node.requires) {
        const providerId = providerOf.get(key)
        if (providerId !== undefined) {
          expect(recorder.registered.indexOf(providerId), `${key} 必须先于 ${id}`).toBeLessThan(index)
        }
      }
    }

    const inactive = new Map(result.snapshot.inactiveNodes.map((entry) => [entry.componentId, entry.reason]))
    expect(inactive.get('compass.endpoints.orders')).toBe('not-recorded')
    expect(inactive.get('compass.scripts.orders')).toBe('dependency-missing')
    expect(inactive.get('compass.sources.orders')).toBe('dependency-missing')
    expect(inactive.get('compass.scripts.optional-missing')).toBe('dependency-missing')
  })

  it('没有 declarations 的最小包也显式写三个空工具字段', async () => {
    const ctx = new Context()
    const runtime = new PackageRuntime(ctx)

    const result = await runtime.start(createMinimalLoaded(), READY_EXTERNAL_KEYS)
    expectStarted(result)
    expect(result.snapshot.tools).toEqual([])
    expect(result.snapshot.inactiveTools).toEqual([])
    expect(result.snapshot.toolIssues).toEqual([])
  })

  it('有 declarations 时快照投影 active / inactive 工具与空 issue，stop 后快照为空', async () => {
    const ctx = new Context()
    const runtime = new PackageRuntime(ctx)

    const result = await runtime.start(createLoadedWithDeclarations(), READY_EXTERNAL_KEYS)
    expectStarted(result)

    expect(result.snapshot.tools).toEqual([
      { name: 'alpha_compass_getShopInfo', uses: 'endpoint:compass.get_shop_info', tier: 'read' },
      { name: 'alpha_compass_collectFinanceAnalysis', uses: 'script:compass-finance-analysis', tier: 'act' },
      { name: 'alpha_compass_identity', uses: 'identity:compass', tier: 'read' },
    ])
    expect(result.snapshot.inactiveTools).toEqual([
      { name: 'alpha_compass_exportOrders', uses: 'endpoint:compass.order_export', reason: 'not-recorded' },
    ])
    expect(result.snapshot.toolIssues).toEqual([])

    await runtime.stop('alpha')
    expect(runtime.snapshot()).toEqual([])
  })

  it('传入 gate 键后 gated 节点激活，未激活的只有真正缺依赖的 optional 节点', async () => {
    const ctx = new Context()
    const recorder = createRecorder()
    const runtime = new PackageRuntime(ctx, { registrar: recorder.registrar })

    const externalKeys = new Set([
      ...READY_EXTERNAL_KEYS,
      gateSatisfactionKey('compass.endpoints.orders'),
      gateSatisfactionKey('compass.scripts.orders'),
    ])
    const result = await runtime.start(createLoaded(), externalKeys)
    expectStarted(result)

    expect(recorder.registered).toContain('compass.endpoints.orders')
    expect(recorder.registered).toContain('compass.scripts.orders')
    expect(recorder.registered).toContain('compass.sources.orders')
    expect(result.snapshot.inactiveNodes).toEqual([
      { componentId: 'compass.scripts.optional-missing', reason: 'dependency-missing' },
    ])
  })

  it('required 缺依赖时启动失败，零注册、零快照', async () => {
    const ctx = new Context()
    const recorder = createRecorder()
    const runtime = new PackageRuntime(ctx, { registrar: recorder.registrar })

    const result = await runtime.start(createLoaded(), new Set<string>())
    const issues = expectFailed(result)

    expect(issues.map((issue) => issue.code)).toContain('required-inactive')
    expect(recorder.registered).toEqual([])
    expect(runtime.snapshot()).toEqual([])
  })

  it('active provides 缺声明时启动失败（引用闭合），零注册、零快照', async () => {
    const ctx = new Context()
    const recorder = createRecorder()
    const runtime = new PackageRuntime(ctx, { registrar: recorder.registrar })

    const loaded = createLoaded()
    delete loaded.declarations
    const issues = expectFailed(await runtime.start(loaded, READY_EXTERNAL_KEYS))

    expect(issues.some((issue) => issue.message.includes('endpoint') || issue.message.includes('端点'))).toBe(true)
    expect(recorder.registered).toEqual([])
    expect(runtime.snapshot()).toEqual([])
  })

  it('gated 满足但声明缺失时启动失败（激活时才闭合）', async () => {
    const ctx = new Context()
    const runtime = new PackageRuntime(ctx)
    const loaded = createLoaded()
    // 订单端点 / 脚本未录制：声明缺失；gated 未满足时可加载，满足后必须失败。
    const declarations = createDeclarations()
    declarations.endpoints.delete('compass.order_export')
    declarations.endpoints.delete('compass.order_export_status')
    declarations.scripts.delete('compass-orders')
    declarations.sources.delete('alpha-compass-orders')
    loaded.declarations = declarations

    const gatedOnly = await runtime.start(loaded, READY_EXTERNAL_KEYS)
    expectStarted(gatedOnly)
    expect(gatedOnly.snapshot.inactiveNodes).toContainEqual({
      componentId: 'compass.endpoints.orders',
      reason: 'not-recorded',
    })
    await runtime.stop('alpha')

    const gateKeys = new Set([
      ...READY_EXTERNAL_KEYS,
      gateSatisfactionKey('compass.endpoints.orders'),
      gateSatisfactionKey('compass.scripts.orders'),
    ])
    const issues = expectFailed(await runtime.start(loaded, gateKeys))
    expect(issues.some((issue) => issue.componentId === 'compass.endpoints.orders')).toBe(true)
    expect(runtime.snapshot()).toEqual([])
  })

  it('registrar 抛错时回滚已注册节点，不留下 fiber / 快照', async () => {
    const ctx = new Context()
    const disposed: string[] = []
    const runtime = new PackageRuntime(ctx, {
      registrar: (node) => {
        if (node.id === 'compass.identity') throw new Error('registrar exploded')
        return () => {
          disposed.push(node.id)
        }
      },
    })

    await expect(runtime.start(createLoaded(), READY_EXTERNAL_KEYS)).rejects.toThrow('registrar exploded')
    expect(disposed).toEqual(['compass.endpoints.finance', 'compass.platform'])
    expect(runtime.snapshot()).toEqual([])
  })

  it('stop 逆序 dispose 注册面并清空快照；再次 start 重新注册且不重复', async () => {
    const ctx = new Context()
    const recorder = createRecorder()
    const runtime = new PackageRuntime(ctx, { registrar: recorder.registrar })

    const first = await runtime.start(createLoaded(), READY_EXTERNAL_KEYS)
    expectStarted(first)
    const activeNodes = [...first.snapshot.activeNodes]

    await runtime.stop('alpha')
    expect(recorder.disposed).toEqual([...activeNodes].reverse())
    expect(runtime.snapshot()).toEqual([])

    // stop 未知 id 幂等。
    await expect(runtime.stop('alpha')).resolves.toBeUndefined()

    recorder.registered.length = 0
    recorder.disposed.length = 0
    const restarted = await runtime.start(createLoaded(), READY_EXTERNAL_KEYS)
    expectStarted(restarted)
    expect(recorder.registered).toEqual(activeNodes)
    expect(runtime.snapshot()).toHaveLength(1)
  })

  it('同 id 同版本重复 start 幂等，不重复触发 registrar', async () => {
    const ctx = new Context()
    const recorder = createRecorder()
    const runtime = new PackageRuntime(ctx, { registrar: recorder.registrar })

    const first = await runtime.start(createLoaded(), READY_EXTERNAL_KEYS)
    expectStarted(first)
    const registeredAfterFirst = [...recorder.registered]

    const second = await runtime.start(createLoaded(), READY_EXTERNAL_KEYS)
    expectStarted(second)

    expect(recorder.registered).toEqual(registeredAfterFirst)
    expect(second.snapshot).toBe(first.snapshot)
    expect(runtime.snapshot()).toHaveLength(1)
  })

  it('并发重复 start 按包 id 串行：只挂一棵 fiber，stop 只 dispose 一次', async () => {
    const ctx = new Context()
    const recorder = createRecorder()
    const runtime = new PackageRuntime(ctx, { registrar: recorder.registrar })

    const results = await Promise.all([
      runtime.start(createLoaded(), READY_EXTERNAL_KEYS),
      runtime.start(createLoaded(), READY_EXTERNAL_KEYS),
      runtime.start(createLoaded(), READY_EXTERNAL_KEYS),
    ])
    for (const result of results) expectStarted(result)

    const first = results[0]
    if (first === undefined || !first.ok) throw new Error('预期首个 start 成功')
    const activeNodes = [...first.snapshot.activeNodes]
    expect(runtime.snapshot()).toHaveLength(1)
    // 并发三次 start 只注册一棵 fiber：registrar 每个 active 节点恰好一次。
    expect(recorder.registered).toEqual(activeNodes)
    expect(results[1]?.ok === true ? results[1].snapshot : undefined).toBe(first.snapshot)
    expect(results[2]?.ok === true ? results[2].snapshot : undefined).toBe(first.snapshot)

    await runtime.stop('alpha')
    expect(recorder.disposed).toEqual([...activeNodes].reverse())
    expect(runtime.snapshot()).toEqual([])
  })

  it('一个包 id 换版本时先停旧版本，注册面只保留新版本', async () => {
    const ctx = new Context()
    const recorder = createRecorder()
    const runtime = new PackageRuntime(ctx, { registrar: recorder.registrar })

    const first = await runtime.start(createLoaded('1.0.0', 'hash-v1'), READY_EXTERNAL_KEYS)
    expectStarted(first)
    const firstNodes = [...first.snapshot.activeNodes]
    expect(recorder.registered).toHaveLength(firstNodes.length)

    const second = await runtime.start(createLoaded('2.0.0', 'hash-v2'), READY_EXTERNAL_KEYS)
    expectStarted(second)

    expect(recorder.disposed).toEqual([...firstNodes].reverse())
    expect(recorder.registered).toHaveLength(firstNodes.length * 2)
    expect(runtime.snapshot()).toHaveLength(1)
    expect(second.snapshot).toMatchObject({ id: 'alpha', version: '2.0.0', hash: 'hash-v2' })
  })

  it('换版本失败时尝试恢复旧版本：旧快照仍在、无半套状态', async () => {
    const ctx = new Context()
    const recorder = createRecorder()
    let explodeOnIdentity = false
    const runtime = new PackageRuntime(ctx, {
      registrar: (node) => {
        if (explodeOnIdentity && node.id === 'compass.identity') {
          explodeOnIdentity = false
          throw new Error('v2 exploded')
        }
        recorder.registrar(node)
      },
    })

    const first = await runtime.start(createLoaded('1.0.0', 'hash-v1'), READY_EXTERNAL_KEYS)
    expectStarted(first)
    const firstActive = [...first.snapshot.activeNodes]

    explodeOnIdentity = true
    await expect(runtime.start(createLoaded('2.0.0', 'hash-v2'), READY_EXTERNAL_KEYS)).rejects.toThrow('v2 exploded')

    const snapshots = runtime.snapshot()
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toMatchObject({ id: 'alpha', version: '1.0.0', hash: 'hash-v1' })
    expect(snapshots[0]?.activeNodes).toEqual(firstActive)
    // 恢复后的旧版本注册面完整（v2 注册了 platform 后失败 → 恢复 v1 全部节点）。
    expect(recorder.registered.at(-firstActive.length) === 'compass.platform').toBe(true)
    expect(recorder.registered.slice(-firstActive.length)).toEqual(firstActive)
  })

  it('外部键变化时重新解析：optional 节点从 inactive 变 active', async () => {
    const ctx = new Context()
    const recorder = createRecorder()
    const runtime = new PackageRuntime(ctx, { registrar: recorder.registrar })
    const manifest: PlatformPackageManifest = {
      id: 'alpha',
      version: '1.0.0',
      sdk: 1,
      kind: 'platform',
      origins: ['https://compass.portal-alpha.com'],
      components: [
        PLATFORM,
        {
          id: 'compass.scripts.needs-runs',
          kind: 'script',
          activation: 'optional',
          requires: ['service:scriptRuns'],
          provides: ['script:compass-needs-runs'],
        },
      ],
    }
    const declarations: PackageDeclarations = {
      endpoints: new Map(),
      sources: new Map(),
      scripts: new Map([['compass-needs-runs', scriptManifest('compass-needs-runs')]]),
      tools: [],
      schemas: new Map(),
    }
    const loaded: LoadedPackage = { dir: '/tmp/alpha@1.0.0', hash: 'hash-1.0.0', manifest, declarations }

    const first = await runtime.start(loaded, new Set<string>())
    expectStarted(first)
    expect(first.snapshot.activeNodes).toEqual(['compass.platform'])
    expect(first.snapshot.inactiveNodes).toEqual([
      { componentId: 'compass.scripts.needs-runs', reason: 'dependency-missing' },
    ])

    const second = await runtime.start(loaded, new Set(['service:scriptRuns']))
    expectStarted(second)
    expect(second.snapshot.activeNodes).toEqual(['compass.platform', 'compass.scripts.needs-runs'])
    expect(second.snapshot.inactiveNodes).toEqual([])
    expect(recorder.disposed).toContain('compass.platform')
  })
})
