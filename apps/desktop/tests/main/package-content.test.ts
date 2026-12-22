/**
 * 平台包内容加载与交叉校验（M2 D1 / P1）。
 *
 * 覆盖：`endpoints.yaml` / `sources/*.yaml` / `scripts/<id>/manifest.yaml` / `tools.yaml` /
 * `schemas/*.json` 的解析与单条校验、`LoadedPackage.declarations` 形状、清单
 * `components[].provides` 与声明文件的双向闭合、gated 节点「未录制先挂图」放行、origin /
 * `gate.capability` / 工具 `uses` 交叉校验，以及 `scanPackageRoot` 的坏包隔离。
 *
 * 纯 Node：临时目录 + js-yaml，不启动 Electron / Cordis。
 * 权威出处：`docs/design/03-packages/packages.md` §7 / §8 / §10、`docs/decisions/0048`。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computePackageDirectoryHash,
  loadPackageDirectory,
  PackageLoadError,
  scanPackageRoot,
} from '../../src/main/plugins/packages/loader'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-package-content-'))
  tempDirs.push(dir)
  return dir
}

function writeFile(root: string, relativePath: string, content: string): void {
  const filePath = join(root, relativePath)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

type PackageContent = {
  manifest?: string
  endpoints?: string
  sources?: Readonly<Record<string, string>>
  scripts?: Readonly<Record<string, string>>
  tools?: string
  schemas?: Readonly<Record<string, string>>
}

const SCHEMA_JSON = '{"type":"object","properties":{},"required":[],"additionalProperties":false}\n'

/** 把一套包文件写进指定 `<id>@<version>` 目录；缺省 manifest 是最小平台包。 */
function writePackage(dir: string, content: PackageContent = {}): void {
  writeFile(dir, 'package.yaml', content.manifest ?? MINIMAL_MANIFEST)
  if (content.endpoints !== undefined) writeFile(dir, 'endpoints.yaml', content.endpoints)
  for (const [name, yaml] of Object.entries(content.sources ?? {})) writeFile(dir, `sources/${name}`, yaml)
  for (const [name, yaml] of Object.entries(content.scripts ?? {})) {
    writeFile(dir, `scripts/${name}/manifest.yaml`, yaml)
  }
  if (content.tools !== undefined) writeFile(dir, 'tools.yaml', content.tools)
  // 默认给带端点声明的包配一个合法 schema；显式传 `schemas: {}` 可测引用不闭合。
  const schemas = content.schemas ?? (content.endpoints === undefined ? {} : { 'shop-info.json': SCHEMA_JSON })
  for (const [name, json] of Object.entries(schemas)) writeFile(dir, `schemas/${name}`, json)
}

/** 建临时根 + `alpha@1.0.0` 包目录并写入内容。 */
function createPackage(content: PackageContent = {}): string {
  const root = createTempDir()
  const dir = join(root, 'alpha@1.0.0')
  mkdirSync(dir, { recursive: true })
  writePackage(dir, content)
  return dir
}

function indentYaml(yaml: string, spaces = 2): string {
  const prefix = ' '.repeat(spaces)
  return yaml
    .split('\n')
    .map((line) => (line.length === 0 ? line : `${prefix}${line}`))
    .join('\n')
}

async function expectContentFailure(dir: string, ...fragments: string[]): Promise<void> {
  let error: unknown
  try {
    await loadPackageDirectory(dir)
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(PackageLoadError)
  if (!(error instanceof PackageLoadError)) throw new Error('预期 PackageLoadError')
  expect(error.code).toBe('INVALID_CONTENT')
  for (const fragment of fragments) expect(error.message).toContain(fragment)
}

const MINIMAL_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins:
  - https://fxg.portal-alpha.com
  - https://compass.portal-alpha.com
components:
  - id: compass.platform
    kind: platform
    activation: required
    provides: [platform:compass]
`

const ENDPOINT_ONLY_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins:
  - https://fxg.portal-alpha.com
  - https://compass.portal-alpha.com
components:
  - id: compass.platform
    kind: platform
    activation: required
    provides: [platform:compass]
  - id: compass.endpoints
    kind: endpoints
    activation: required
    requires: [platform:compass]
    provides: [endpoint:alpha.compass.get_shop_info]
`

const SCRIPT_ONLY_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins:
  - https://fxg.portal-alpha.com
components:
  - id: compass.platform
    kind: platform
    activation: required
    provides: [platform:compass]
  - id: compass.scripts.finance
    kind: script
    activation: optional
    requires: [platform:compass]
    provides: [script:compass-finance-analysis]
`

const SOURCE_ONLY_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins:
  - https://fxg.portal-alpha.com
components:
  - id: compass.platform
    kind: platform
    activation: required
    provides: [platform:compass]
  - id: compass.sources.finance
    kind: source
    activation: optional
    requires: [platform:compass]
    provides: [source:alpha-compass-finance-analysis]
`

/** gated 节点：订单端点 / 脚本未录制（声明暂缺）但先挂图（`packages.md` §10.3 形态）。 */
const GATED_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins:
  - https://fxg.portal-alpha.com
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
  - id: compass.scripts.orders
    kind: script
    activation: gated
    gate: { reason: not-recorded }
    requires: [platform:compass, endpoint:alpha.compass.order_export]
    provides: [script:compass-orders]
`

const ENDPOINT_WITH_PARAMS = `- id: compass.goods_traffic_download
  method: POST
  origin: https://fxg.portal-alpha.com
  pathTemplate: /compass_api/goods/traffic/download
  effect: read
  params:
    type: object
    properties:
      shop_id: { type: string }
      page: { type: integer, minimum: 1 }
    required: [shop_id]
    additionalProperties: false
  body: { encoding: form }
  match:
    query: { required: [shop_id], allowExtra: true }
    contentTypes: [application/x-www-form-urlencoded]
  idempotency: { header: x-idempotency-key }
  response:
    kind: json
    schema: ./schemas/goods-traffic.json
    maxBytes: 5242880
  gate:
    capability: endpoint:alpha.compass.goods_traffic_download
`

const FULL_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins:
  - https://fxg.portal-alpha.com
  - https://compass.portal-alpha.com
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
  - id: compass.endpoints
    kind: endpoints
    activation: required
    requires: [platform:compass, service:signedFetch]
    provides: [endpoint:alpha.compass.get_shop_info]
  - id: compass.scripts.finance
    kind: script
    activation: optional
    requires: [identity:compass, endpoint:alpha.compass.get_shop_info, service:scriptRuns]
    provides: [script:compass-finance-analysis]
  - id: compass.sources.finance
    kind: source
    activation: optional
    requires: [script:compass-finance-analysis, domain:commerce@^1]
    provides: [source:alpha-compass-finance-analysis]
  - id: compass.sources.delivery
    kind: source
    activation: optional
    requires: [script:compass-finance-analysis, domain:commerce@^1]
    provides: [source:alpha-compass-delivery-analysis]
  - id: compass.actions.budget
    kind: action
    activation: gated
    gate: { reason: not-recorded }
    requires: [platform:compass, service:writeGate]
    provides: [action:adcenter.setBudget]
`

const ENDPOINT_ENTRY = `- id: compass.get_shop_info
  method: GET
  origin: https://fxg.portal-alpha.com
  pathTemplate: /api/shop/common/get_shop_info
  effect: read
  response:
    kind: json
    schema: ./schemas/shop-info.json
    maxBytes: 1048576
  gate:
    capability: endpoint:alpha.compass.get_shop_info
    redact: [cookie, authorization]
`

const VALID_ENDPOINTS = ENDPOINT_ENTRY
const WRAPPED_ENDPOINTS = `endpoints:\n${indentYaml(ENDPOINT_ENTRY)}`
const WRAPPED_ENDPOINT_ONLY_MANIFEST = ENDPOINT_ONLY_MANIFEST
const TOP_LEVEL_TOOLS = `- name: alpha_compass_getShopInfo
  uses: endpoint:compass.get_shop_info
  label: 店铺信息
`

const SOURCE_FINANCE = `id: alpha-compass-finance-analysis
artifact: { kind: xlsx }
detect:
  requiredColumns: [日期, 金额]
  fingerprints: ["sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"]
into:
  entity: workspace.income_expense
  grain: day
  keys: { date: 日期 }
nullPolicy: nullable
fields:
  workspace.income_expense.amount: { column: 金额, unit: yuan }
`

const SOURCE_DELIVERY = `sources:
  - id: alpha-compass-delivery-analysis
    artifact: { kind: xlsx }
    into:
      entity: workspace.delivery
      grain: day
      keys: { date: 日期 }
    nullPolicy: nullable
`

const SCRIPT_FINANCE = `id: compass-finance-analysis
label: 收支分析
entry: ./main.js
session: { platform: compass, requireHealth: valid }
permissions: [nav, platform, download, output, session]
outputs:
  - { kind: file, name: finance, source: alpha-compass-finance-analysis }
limits:
  step_timeout_ms: 30000
  total_timeout_ms: 900000
  max_steps: 500
  max_poll_attempts: 120
  max_artifact_bytes: 10485760
`

const FULL_TOOLS = `tools:
  - name: alpha_compass_getShopInfo
    uses: endpoint:compass.get_shop_info
  - name: alpha_compass_collectFinanceAnalysis
    uses: script:compass-finance-analysis
  - name: alpha_compass_identity
    uses: identity:compass
  - name: alpha.adcenter.setBudget
    uses: action:adcenter.setBudget
`

describe('package content loading', () => {
  it('只有 package.yaml / platform 的最小包仍加载成功，declarations 是空集合', async () => {
    const dir = createPackage()
    const loaded = await loadPackageDirectory(dir)

    expect(loaded.manifest.id).toBe('alpha')
    expect(loaded.declarations).toBeDefined()
    expect(loaded.declarations?.endpoints.size).toBe(0)
    expect(loaded.declarations?.sources.size).toBe(0)
    expect(loaded.declarations?.scripts.size).toBe(0)
    expect(loaded.declarations?.tools).toEqual([])
    expect(loaded.declarations?.schemas.size).toBe(0)
    expect(loaded.hash).toBe(computePackageDirectoryHash(dir))
  })

  it('合法完整包解析 endpoints / sources / scripts / tools / schemas，declarations 正确', async () => {
    const dir = createPackage({
      manifest: FULL_MANIFEST,
      endpoints: VALID_ENDPOINTS,
      sources: { 'finance.yaml': SOURCE_FINANCE, 'delivery.yaml': SOURCE_DELIVERY },
      scripts: { 'compass-finance-analysis': SCRIPT_FINANCE },
      tools: FULL_TOOLS,
    })
    const loaded = await loadPackageDirectory(dir)
    const declarations = loaded.declarations
    expect(declarations).toBeDefined()
    if (declarations === undefined) throw new Error('预期 declarations')

    expect([...declarations.endpoints.keys()]).toEqual(['compass.get_shop_info'])
    expect(declarations.endpoints.get('compass.get_shop_info')).toMatchObject({
      id: 'compass.get_shop_info',
      method: 'GET',
      origin: 'https://fxg.portal-alpha.com',
      effect: 'read',
      gate: { capability: 'endpoint:alpha.compass.get_shop_info' },
      response: { kind: 'json', schema: './schemas/shop-info.json' },
    })

    expect([...declarations.sources.keys()].sort()).toEqual([
      'alpha-compass-delivery-analysis',
      'alpha-compass-finance-analysis',
    ])
    expect(declarations.sources.get('alpha-compass-finance-analysis')).toMatchObject({
      id: 'alpha-compass-finance-analysis',
      entity: 'workspace.income_expense',
      grain: 'day',
      nullPolicy: 'nullable',
      detect: {
        requiredColumns: ['日期', '金额'],
        fingerprints: ['sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'],
      },
    })

    expect([...declarations.scripts.keys()]).toEqual(['compass-finance-analysis'])
    expect(declarations.scripts.get('compass-finance-analysis')).toMatchObject({
      id: 'compass-finance-analysis',
      label: '收支分析',
      session: { platform: 'compass', requireHealth: 'valid' },
    })

    expect(declarations.tools.map((tool) => tool.uses)).toEqual([
      'endpoint:compass.get_shop_info',
      'script:compass-finance-analysis',
      'identity:compass',
      'action:adcenter.setBudget',
    ])
    expect(declarations.schemas.has('./schemas/shop-info.json')).toBe(true)
    expect(loaded.hash).toBe(computePackageDirectoryHash(dir))
  })

  it('endpoints 接受包裹对象、tools 接受顶层数组（两种合法形态都通过）', async () => {
    const dir = createPackage({
      manifest: WRAPPED_ENDPOINT_ONLY_MANIFEST,
      endpoints: WRAPPED_ENDPOINTS,
      tools: TOP_LEVEL_TOOLS,
    })
    const loaded = await loadPackageDirectory(dir)
    const declarations = loaded.declarations
    expect(declarations).toBeDefined()
    if (declarations === undefined) throw new Error('预期 declarations')

    expect([...declarations.endpoints.keys()]).toEqual(['compass.get_shop_info'])
    expect(declarations.tools).toEqual([
      { name: 'alpha_compass_getShopInfo', uses: 'endpoint:compass.get_shop_info', label: '店铺信息' },
    ])
  })

  it('gated 节点的 provides 允许声明暂缺（未录制先挂图）', async () => {
    const dir = createPackage({ manifest: GATED_MANIFEST })
    const loaded = await loadPackageDirectory(dir)
    expect(loaded.declarations?.endpoints.size).toBe(0)
    expect(loaded.declarations?.scripts.size).toBe(0)
  })

  it('endpoint 的 params / body / match / idempotency 经 loader 原样保留（任务 B 契约）', async () => {
    const manifest = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins:
  - https://fxg.portal-alpha.com
components:
  - id: compass.platform
    kind: platform
    activation: required
    provides: [platform:compass]
  - id: compass.endpoints.traffic
    kind: endpoints
    activation: required
    requires: [platform:compass]
    provides: [endpoint:alpha.compass.goods_traffic_download]
`
    const dir = createPackage({
      manifest,
      endpoints: ENDPOINT_WITH_PARAMS,
      tools: `tools:
  - name: alpha.compass.downloadTraffic
    uses: endpoint:compass.goods_traffic_download
`,
      schemas: { 'goods-traffic.json': SCHEMA_JSON },
    })
    const loaded = await loadPackageDirectory(dir)
    const endpoint = loaded.declarations?.endpoints.get('compass.goods_traffic_download')
    expect(endpoint).toMatchObject({
      method: 'POST',
      body: { encoding: 'form' },
      idempotency: { header: 'x-idempotency-key' },
    })
    expect(endpoint?.params).toMatchObject({ type: 'object', required: ['shop_id'], additionalProperties: false })
    expect(endpoint?.match).toEqual({
      query: { required: ['shop_id'], allowExtra: true },
      contentTypes: ['application/x-www-form-urlencoded'],
    })
  })

  it('gated 节点的端点 / 脚本声明暂缺时，引用它们的工具也可加载（未录制不注册）', async () => {
    const dir = createPackage({
      manifest: GATED_MANIFEST,
      tools: `tools:
  - name: alpha_compass_collectOrders
    uses: endpoint:compass.order_export
`,
    })
    const loaded = await loadPackageDirectory(dir)
    expect(loaded.declarations?.tools).toEqual([
      { name: 'alpha_compass_collectOrders', uses: 'endpoint:compass.order_export' },
    ])
  })

  it('必须声明的 schema 缺失 / JSON 非法时拒绝（引用闭合）', async () => {
    const missing = createPackage({ manifest: ENDPOINT_ONLY_MANIFEST, endpoints: VALID_ENDPOINTS, schemas: {} })
    await expectContentFailure(missing, 'compass.get_shop_info', './schemas/shop-info.json', 'schemas')

    const invalidJson = createPackage({
      manifest: ENDPOINT_ONLY_MANIFEST,
      endpoints: VALID_ENDPOINTS,
      schemas: { 'shop-info.json': '{not-json' },
    })
    await expectContentFailure(invalidJson, 'shop-info.json', '不是合法 JSON')

    const notSchemas = createPackage({
      manifest: ENDPOINT_ONLY_MANIFEST,
      endpoints: VALID_ENDPOINTS,
      schemas: { 'shop-info.json': SCHEMA_JSON },
    })
    // 把 schema 引用指到 `./schemas/other.json`：文件不存在 → 引用不闭合。
    writeFile(notSchemas, 'endpoints.yaml', VALID_ENDPOINTS.replace('./schemas/shop-info.json', './schemas/other.json'))
    await expectContentFailure(notSchemas, './schemas/other.json', 'schemas')
  })

  it('endpoint origin 不在 manifest.origins 时拒绝', async () => {
    const dir = createPackage({
      manifest: ENDPOINT_ONLY_MANIFEST,
      endpoints: VALID_ENDPOINTS.replace(
        'origin: https://fxg.portal-alpha.com',
        'origin: https://adcenter.portal-alpha.com',
      ),
    })
    await expectContentFailure(dir, 'compass.get_shop_info', 'origin', 'https://adcenter.portal-alpha.com')
  })

  it('endpoint gate.capability 不等于 endpoint:<pkg>.<id> 时拒绝', async () => {
    const dir = createPackage({
      manifest: ENDPOINT_ONLY_MANIFEST,
      endpoints: VALID_ENDPOINTS.replace(
        'capability: endpoint:alpha.compass.get_shop_info',
        'capability: endpoint:alpha.compass.other',
      ),
    })
    await expectContentFailure(dir, 'compass.get_shop_info', 'gate.capability', 'endpoint:alpha.compass.get_shop_info')
  })

  it('脚本目录名不等于 manifest.id 时拒绝', async () => {
    const dir = createPackage({
      manifest: SCRIPT_ONLY_MANIFEST,
      scripts: {
        'compass-finance-analysis': SCRIPT_FINANCE.replace('id: compass-finance-analysis', 'id: compass-orders'),
      },
    })
    await expectContentFailure(dir, 'compass-finance-analysis', 'compass-orders', 'manifest.id')
  })

  it('source id 跨文件重复时拒绝', async () => {
    const dir = createPackage({
      manifest: SOURCE_ONLY_MANIFEST,
      sources: { 'a.yaml': SOURCE_FINANCE, 'b.yaml': SOURCE_FINANCE },
    })
    await expectContentFailure(dir, 'source id', 'alpha-compass-finance-analysis', 'b.yaml')
  })

  it('endpoint id 重复时拒绝', async () => {
    const dir = createPackage({
      manifest: ENDPOINT_ONLY_MANIFEST,
      endpoints: `${ENDPOINT_ENTRY}${ENDPOINT_ENTRY}`,
    })
    await expectContentFailure(dir, 'endpoint', 'id 重复', 'compass.get_shop_info')
  })

  it('tool uses 指向未声明的脚本时拒绝', async () => {
    const dir = createPackage({
      manifest: ENDPOINT_ONLY_MANIFEST,
      endpoints: VALID_ENDPOINTS,
      tools: `tools:
  - name: alpha_compass_collectMissing
    uses: script:missing-script
`,
    })
    await expectContentFailure(dir, 'alpha_compass_collectMissing', 'script:missing-script', '未声明的脚本')
  })

  it('tool uses 显式包前缀写法不再兼容（与 derivation 同口径）', async () => {
    const dir = createPackage({
      manifest: ENDPOINT_ONLY_MANIFEST,
      endpoints: VALID_ENDPOINTS,
      tools: `tools:
  - name: alpha_compass_prefixed
    uses: endpoint:alpha.compass.get_shop_info
`,
    })
    await expectContentFailure(dir, 'alpha_compass_prefixed', '未声明的端点')
  })

  it('component provides 指向未声明的端点时拒绝（required 节点严格）', async () => {
    const dir = createPackage({
      manifest: ENDPOINT_ONLY_MANIFEST.replace('compass.get_shop_info', 'compass.missing_shop'),
      endpoints: VALID_ENDPOINTS,
    })
    await expectContentFailure(dir, 'compass.missing_shop', 'endpoints.yaml')
  })

  it('optional 节点 provides 缺声明时仍拒绝', async () => {
    const dir = createPackage({ manifest: SCRIPT_ONLY_MANIFEST })
    await expectContentFailure(dir, 'script:compass-finance-analysis', 'scripts/compass-finance-analysis/manifest.yaml')
  })

  it('声明存在但未被任何组件 provides 覆盖时拒绝', async () => {
    const dir = createPackage({ manifest: MINIMAL_MANIFEST, endpoints: VALID_ENDPOINTS })
    await expectContentFailure(dir, 'endpoints.yaml', 'compass.get_shop_info', '未被任何组件覆盖')
  })

  it('内容 YAML 非法时抛 INVALID_CONTENT 而不是静默跳过', async () => {
    const dir = createPackage({ manifest: ENDPOINT_ONLY_MANIFEST, endpoints: 'endpoints: [\n' })
    await expectContentFailure(dir, 'endpoints.yaml', '不是合法 YAML')
  })

  it('scan 隔离内容坏包：好包照常加载，坏包只进 failed', async () => {
    const root = createTempDir()
    const good = join(root, 'alpha@1.0.0')
    mkdirSync(good, { recursive: true })
    writePackage(good, {
      manifest: FULL_MANIFEST,
      endpoints: VALID_ENDPOINTS,
      sources: { 'finance.yaml': SOURCE_FINANCE, 'delivery.yaml': SOURCE_DELIVERY },
      scripts: { 'compass-finance-analysis': SCRIPT_FINANCE },
      tools: FULL_TOOLS,
    })

    const broken = join(root, 'broken@1.0.0')
    mkdirSync(broken, { recursive: true })
    writePackage(broken, {
      manifest: ENDPOINT_ONLY_MANIFEST,
      endpoints: VALID_ENDPOINTS.replace(
        'origin: https://fxg.portal-alpha.com',
        'origin: https://adcenter.portal-alpha.com',
      ),
    })

    const scan = await scanPackageRoot(root)
    expect(scan.loaded.map((loaded) => loaded.manifest.id)).toEqual(['alpha'])
    expect(scan.loaded[0]?.declarations?.tools).toHaveLength(4)
    expect(scan.failed).toHaveLength(1)
    expect(scan.failed[0]).toMatchObject({ dir: broken, code: 'INVALID_CONTENT' })
  })
})
