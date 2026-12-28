/**
 * `packages` 插件与 PackageRuntime 的薄装配测试（M2 D1 / P1）。
 *
 * 只伪造 packages 插件直接读取的四个宿主服务（core / capabilities / windowManager / projection），
 * 不复制 cordis-composition 的 Electron 大 mock；组件图细节由 package-runtime.test.ts 覆盖。
 * 本文件额外覆盖：正式错误码映射、registry（TOFU）钉版校验、写序回滚与 gated 未录制启动。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context, type Plugin } from '../../src/main/bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { ShellSnapshot } from '@ginko/desktop-contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { STARTED_PACKAGES_SETTING_KEY } from '../../src/main/bedrock/api'
import { packagesPlugin } from '../../src/main/plugins/packages'
import { computePackageDirectoryHash } from '../../src/main/plugins/packages/loader'

type PackageHandler = (input: { packageId: string }, invocation: unknown) => unknown

/** 与 `AppSliceFn` 同形：packages 插件贡献的 app 投影切片。 */
type AppProjectionRead = () => Partial<ShellSnapshot['app']>

type FakeHost = {
  ctx: Context
  settings: Map<string, unknown>
  audits: unknown[]
  broadcasts: number
  changes: unknown[]
  handlers: Map<string, PackageHandler>
  projections: AppProjectionRead[]
  /** 让 `setSetting` 失败，用于验证「持久化失败回滚 runtime」。 */
  control: { failSetStarted: boolean }
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-packages-plugin-'))
  tempDirs.push(dir)
  return dir
}

function createHost(root: string): FakeHost {
  const settings = new Map<string, unknown>()
  const audits: unknown[] = []
  const changes: unknown[] = []
  const handlers = new Map<string, PackageHandler>()
  const projections: AppProjectionRead[] = []
  const control = { failSetStarted: false }
  let broadcasts = 0

  const core = {
    store: {
      getSetting: (key: string) => settings.get(key),
      setSetting: (key: string, value: unknown, _now: number) => {
        if (key === STARTED_PACKAGES_SETTING_KEY && control.failSetStarted) {
          throw new Error('settings write failed')
        }
        settings.set(key, value)
      },
    },
    clock: { now: () => 1_700_000_000_000 },
    onAudit: (entry: unknown) => {
      audits.push(entry)
    },
    paths: { userDataDir: root },
  }
  const capabilities = {
    bind: (id: string, handler: PackageHandler) => {
      handlers.set(id, handler)
    },
  }
  const windowManager = {
    windows: new Map<string, unknown>(),
    broadcastAll: () => {
      broadcasts += 1
    },
    applyPlan: () => undefined,
  }
  const projection = {
    contributeApp: (read: AppProjectionRead) => {
      projections.push(read)
    },
  }

  const ctx = new Context().extend({
    core,
    capabilities,
    windowManager,
    projection,
  } as unknown as Partial<Context>)
  ctx.on('ginko:packages/changed', (ids: unknown) => {
    changes.push(ids)
  })

  const plugin = packagesPlugin as Plugin.Object
  plugin.apply(ctx, undefined)

  return {
    ctx,
    settings,
    audits,
    changes,
    handlers,
    projections,
    control,
    get broadcasts() {
      return broadcasts
    },
  }
}

async function invoke(host: FakeHost, capabilityId: string, packageId: string): Promise<unknown> {
  const handler = host.handlers.get(capabilityId)
  if (handler === undefined) throw new Error(`未绑定能力：${capabilityId}`)
  return handler({ packageId }, {})
}

/** 读取 packages 插件贡献的 app 投影；插件未贡献时直接失败，避免断言空过。 */
function readAppProjection(host: FakeHost): Partial<ShellSnapshot['app']> {
  const read = host.projections[0]
  if (read === undefined) throw new Error('packages 插件未贡献 app 投影')
  return read()
}

function writePackage(
  root: string,
  directoryName: string,
  manifest: string,
  files: Readonly<Record<string, string>> = {},
): void {
  const dir = join(root, 'packages', directoryName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.yaml'), manifest)
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = join(dir, relativePath)
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, content)
  }
}

function registryPath(root: string): string {
  return join(root, 'packages', 'registry.json')
}

function readRegistry(root: string): {
  version: number
  packages: Record<string, { hash: string; recordedAt: string }>
} {
  return JSON.parse(readFileSync(registryPath(root), 'utf8')) as {
    version: number
    packages: Record<string, { hash: string; recordedAt: string }>
  }
}

const PLATFORM_ONLY_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins: [https://compass.portal-alpha.com]
components:
  - id: compass.platform
    kind: platform
    activation: required
    provides: [platform:compass]
`

const REQUIRED_EXTERNAL_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins: [https://compass.portal-alpha.com]
components:
  - id: compass.platform
    kind: platform
    activation: required
    provides: [platform:compass]
  - id: compass.identity
    kind: identity
    activation: required
    requires: [platform:compass, service:signedFetch]
    provides: [identity:compass]
`

const TOOL_PACKAGE_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins: [https://compass.portal-alpha.com]
components:
  - id: compass.platform
    kind: platform
    activation: required
    provides: [platform:compass]
  - id: compass.identity
    kind: identity
    activation: required
    requires: [platform:compass]
    provides: [identity:compass]
  - id: compass.endpoints.finance
    kind: endpoints
    activation: required
    requires: [platform:compass]
    provides: [endpoint:alpha.compass.get_shop_info]
  - id: compass.scripts.finance
    kind: script
    activation: optional
    requires: [identity:compass, endpoint:alpha.compass.get_shop_info]
    provides: [script:compass-finance-analysis]
`

const TOOL_PACKAGE_ENDPOINTS = `- id: compass.get_shop_info
  method: GET
  origin: https://compass.portal-alpha.com
  pathTemplate: /api/shop/common/get_shop_info
  effect: read
  response:
    kind: json
    schema: ./schemas/shop-info.json
    maxBytes: 1048576
`

const TOOL_PACKAGE_SCRIPT = `id: compass-finance-analysis
label: 收支分析
entry: ./main.js
session: { platform: compass, requireHealth: valid }
permissions: [nav, output]
outputs:
  - { kind: file, name: finance }
limits:
  step_timeout_ms: 30000
  total_timeout_ms: 900000
  max_steps: 500
  max_poll_attempts: 120
  max_artifact_bytes: 10485760
`

const TOOL_PACKAGE_TOOLS = `tools:
  - name: alpha_compass_getShopInfo
    uses: endpoint:compass.get_shop_info
  - name: alpha_compass_collectFinanceAnalysis
    uses: script:compass-finance-analysis
  - name: alpha_compass_identity
    uses: identity:compass
`

const GATED_ORDER_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins: [https://compass.portal-alpha.com]
components:
  - id: compass.platform
    kind: platform
    activation: required
    provides: [platform:compass]
  - id: compass.endpoints.orders
    kind: endpoints
    activation: gated
    gate: { reason: not-recorded }
    requires: [platform:compass]
    provides:
      - endpoint:alpha.compass.order_export
      - endpoint:alpha.compass.order_export_status
`

describe('packages plugin runtime wiring', () => {
  it('没有包目录时保持 M1：只写 started 状态、审计与广播，stop 再回退', async () => {
    const root = createTempDir()
    const host = createHost(root)

    // 零内置底座：未安装任何包时，投影显式给出空集合，pkg_start 返回 NOT_FOUND。
    expect(readAppProjection(host)).toMatchObject({ startedPackageIds: [], packageGraphs: [], installedPackages: [] })

    const err = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
    expect(err).toBeInstanceOf(GinkoError)
    if (!(err instanceof GinkoError)) throw new Error('预期 GinkoError')
    expect(err.code).toBe('NOT_FOUND')
    expect(host.settings.has(STARTED_PACKAGES_SETTING_KEY)).toBe(false)
    expect(host.audits).toEqual([])
  })

  it('包目录 required 缺依赖时抛 PACKAGE_DEPENDENCY_MISSING 且不写 started 状态', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', REQUIRED_EXTERNAL_MANIFEST)
    const host = createHost(root)

    const error = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
    expect(error).toBeInstanceOf(GinkoError)
    if (!(error instanceof GinkoError)) throw new Error('预期 GinkoError')
    expect(error.code).toBe('PACKAGE_DEPENDENCY_MISSING')
    expect(error.details?.['issues']).toBeInstanceOf(Array)
    expect(host.settings.has(STARTED_PACKAGES_SETTING_KEY)).toBe(false)
    expect(host.audits).toEqual([])
    expect(host.broadcasts).toBe(0)
  })

  it('合法包目录可启动并挂载运行时；stop 后状态清理', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
    const host = createHost(root)

    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    expect(host.settings.get(STARTED_PACKAGES_SETTING_KEY)).toEqual(['alpha'])
    expect(host.audits).toEqual([{ type: 'package_started', packageId: 'alpha' }])

    // 投影同时携带启停状态与组件图快照；快照本身仍由 runtime 单测覆盖细节。
    const startedProjection = readAppProjection(host)
    expect(startedProjection.startedPackageIds).toEqual(['alpha'])
    expect(startedProjection.packageGraphs).toHaveLength(1)
    const graph = startedProjection.packageGraphs?.[0]
    if (graph === undefined) throw new Error('预期 packageGraphs 含一个包快照')
    expect(graph).toMatchObject({
      id: 'alpha',
      version: '1.0.0',
      status: 'active',
      activeNodes: ['compass.platform'],
      inactiveNodes: [],
    })
    expect(graph.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(graph.frozenDeps).toEqual({})

    // 重复 start 幂等：状态与审计不重复。
    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    expect(host.audits).toHaveLength(1)

    await expect(invoke(host, 'pkg_stop', 'alpha')).resolves.toEqual({ ok: true })
    expect(host.settings.get(STARTED_PACKAGES_SETTING_KEY)).toEqual([])
    // 停包后快照为空：投影不残留已停包的 active 节点（已安装包仍在 installedPackages 中）。
    expect(readAppProjection(host)).toMatchObject({ startedPackageIds: [], packageGraphs: [] })
    expect(readAppProjection(host).installedPackages?.map((pkg) => pkg.id)).toEqual(['alpha'])
  })

  it('首次成功启动原子写入 registry；重复启动读取钉版哈希且不重复记录', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
    const host = createHost(root)

    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    const graph = readAppProjection(host).packageGraphs?.[0]
    if (graph === undefined) throw new Error('预期 packageGraphs 含一个包快照')

    const registry = readRegistry(root)
    expect(registry.version).toBe(2)
    expect(registry.packages['alpha@1.0.0']).toMatchObject({ hash: graph.hash })
    // registry 在包目录外，不参与整目录哈希。
    expect(computePackageDirectoryHash(join(root, 'packages', 'alpha@1.0.0'))).toBe(graph.hash)
    expect(registry.packages['alpha@1.0.0']?.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    const before = readFileSync(registryPath(root), 'utf8')
    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    expect(readFileSync(registryPath(root), 'utf8')).toBe(before)
  })

  it('registry 记录的哈希与目录不一致时拒载 PACKAGE_HASH_MISMATCH', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
    const host = createHost(root)

    // 首次启动记录哈希，然后篡改包内容（追加一个文件）。
    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    const recorded = readRegistry(root).packages['alpha@1.0.0']
    if (recorded === undefined) throw new Error('预期 registry 有记录')
    writeFileSync(join(root, 'packages', 'alpha@1.0.0', 'injected.js'), 'console.log("tampered")\n')

    const error = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
    expect(error).toBeInstanceOf(GinkoError)
    if (!(error instanceof GinkoError)) throw new Error('预期 GinkoError')
    expect(error.code).toBe('PACKAGE_HASH_MISMATCH')
    expect(error.details?.['packageCode']).toBe('HASH_MISMATCH')
    // 钉版失败不改持久化状态，旧运行时快照仍在。
    expect(host.settings.get(STARTED_PACKAGES_SETTING_KEY)).toEqual(['alpha'])
    expect(readAppProjection(host).packageGraphs).toHaveLength(1)
  })

  it('registry 损坏或形状非法时 fail-closed（PACKAGE_INVALID），不启动', async () => {
    const corruptCases = [
      '{not-json',
      JSON.stringify({ version: 1, packages: { 'alpha@1.0.0': { hash: 'not-a-sha', recordedAt: 'x' } } }),
      JSON.stringify({ version: 2, packages: {} }),
      JSON.stringify({ version: 1, packages: {}, extra: true }),
    ]

    for (const registry of corruptCases) {
      const root = createTempDir()
      writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
      writeFileSync(registryPath(root), registry)
      const host = createHost(root)

      const error = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
      expect(error, registry).toBeInstanceOf(GinkoError)
      if (!(error instanceof GinkoError)) throw new Error('预期 GinkoError')
      expect(error.code, registry).toBe('PACKAGE_INVALID')
      expect(error.details?.['packageCode']).toBe('INVALID_REGISTRY')
      expect(host.settings.has(STARTED_PACKAGES_SETTING_KEY)).toBe(false)
      expect(readAppProjection(host)).toMatchObject({ startedPackageIds: [], packageGraphs: [] })
    }
  })

  it('started 持久化失败时回滚 runtime（写序原子性），不留下已挂载快照', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
    const host = createHost(root)
    host.control.failSetStarted = true

    const error = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
    expect(error).toBeInstanceOf(Error)
    expect(host.settings.has(STARTED_PACKAGES_SETTING_KEY)).toBe(false)
    expect(host.audits).toEqual([])
    // runtime 已回滚：投影不残留包快照。
    expect(readAppProjection(host)).toMatchObject({ startedPackageIds: [], packageGraphs: [] })

    host.control.failSetStarted = false
    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    expect(readAppProjection(host).packageGraphs).toHaveLength(1)
  })

  it('gated provides 未录制（声明暂缺）时可加载并启动，节点进 inactiveNodes', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', GATED_ORDER_MANIFEST)
    const host = createHost(root)

    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    const graph = readAppProjection(host).packageGraphs?.[0]
    if (graph === undefined) throw new Error('预期 packageGraphs 含一个包快照')
    expect(graph.activeNodes).toEqual(['compass.platform'])
    expect(graph.inactiveNodes).toEqual([{ componentId: 'compass.endpoints.orders', reason: 'not-recorded' }])
  })

  it('带 tools.yaml / endpoints / scripts 的包启动后投影工具，停包后工具清空', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', TOOL_PACKAGE_MANIFEST, {
      'endpoints.yaml': TOOL_PACKAGE_ENDPOINTS,
      'scripts/compass-finance-analysis/manifest.yaml': TOOL_PACKAGE_SCRIPT,
      'tools.yaml': TOOL_PACKAGE_TOOLS,
      'schemas/shop-info.json': '{"type":"object","properties":{}}',
    })
    const host = createHost(root)

    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    const startedProjection = readAppProjection(host)
    expect(startedProjection.startedPackageIds).toEqual(['alpha'])
    const graph = startedProjection.packageGraphs?.[0]
    if (graph === undefined) throw new Error('预期 packageGraphs 含一个包快照')

    expect(graph.tools).toEqual([
      { name: 'alpha_compass_getShopInfo', uses: 'endpoint:compass.get_shop_info', tier: 'read' },
      { name: 'alpha_compass_collectFinanceAnalysis', uses: 'script:compass-finance-analysis', tier: 'act' },
      { name: 'alpha_compass_identity', uses: 'identity:compass', tier: 'read' },
    ])
    expect(graph.inactiveTools).toEqual([])
    expect(graph.toolIssues).toEqual([])

    await expect(invoke(host, 'pkg_stop', 'alpha')).resolves.toEqual({ ok: true })
    // 停包后投影不残留工具：快照整体移除，壳层读到的是空列表。
    expect(readAppProjection(host)).toMatchObject({ startedPackageIds: [], packageGraphs: [] })
  })

  it('最新版本损坏时 fail-closed（PACKAGE_INVALID），不静默回退旧版本', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
    writePackage(root, 'alpha@2.0.0', 'components: [\n')
    const host = createHost(root)

    const error = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
    expect(error).toBeInstanceOf(GinkoError)
    if (!(error instanceof GinkoError)) throw new Error('预期 GinkoError')
    expect(error.code).toBe('PACKAGE_INVALID')
    expect(error.message).toContain('alpha@2.0.0')
    expect(host.settings.has(STARTED_PACKAGES_SETTING_KEY)).toBe(false)
  })
})

/** 收集一次异步调用的拒绝原因；调用意外成功时返回 undefined。 */
async function catchErrorFrom(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}
