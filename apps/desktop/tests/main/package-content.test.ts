/**
 * 平台包内容加载与交叉校验（精简版 v0.6.0）：
 * 覆盖 `package.yaml` / `endpoints.yaml` / `schemas/*.json` 编译预检、origin 闭合、
 * `gate.capability` 校验、`extensionEntry` 存在性校验、`hasCompanion` 探测以及 `scanPackageRoot` 坏包隔离。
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
} from '../../src/main/plugins/packages/verify-archive'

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
  schemas?: Readonly<Record<string, string>>
  extraFiles?: Readonly<Record<string, string>>
}

const SCHEMA_JSON =
  '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"],"additionalProperties":false}\n'

function writePackage(dir: string, content: PackageContent = {}): void {
  writeFile(dir, 'package.yaml', content.manifest ?? MINIMAL_MANIFEST)
  if (content.endpoints !== undefined) writeFile(dir, 'endpoints.yaml', content.endpoints)
  const schemas = content.schemas ?? (content.endpoints === undefined ? {} : { 'shop-info.json': SCHEMA_JSON })
  for (const [name, json] of Object.entries(schemas)) writeFile(dir, `schemas/${name}`, json)
  for (const [rel, body] of Object.entries(content.extraFiles ?? {})) writeFile(dir, rel, body)
}

function createPackage(content: PackageContent = {}): string {
  const root = createTempDir()
  const dir = join(root, 'alpha@1.0.0')
  mkdirSync(dir, { recursive: true })
  writePackage(dir, content)
  return dir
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

describe('package content loading (v0.6.0)', () => {
  it('只有 package.yaml 的最小包加载成功，declarations 为空集合且 hasCompanion 为 false', async () => {
    const dir = createPackage()
    const loaded = await loadPackageDirectory(dir)

    expect(loaded.manifest.id).toBe('alpha')
    expect(loaded.hasCompanion).toBe(false)
    expect(loaded.declarations?.endpoints.size).toBe(0)
    expect(loaded.declarations?.schemas.size).toBe(0)
    expect(loaded.hash).toBe(computePackageDirectoryHash(dir))
  })

  it('合法包解析 endpoints 与 schemas（含包裹对象形态与 params/body/match/idempotency）并探测 companion', async () => {
    const dir = createPackage({
      endpoints: `endpoints:\n  ${ENDPOINT_ENTRY.split('\n').join('\n  ')}\n  ${ENDPOINT_WITH_PARAMS.split('\n').join('\n  ')}`,
      schemas: {
        'shop-info.json': SCHEMA_JSON,
        'goods-traffic.json': SCHEMA_JSON,
      },
      extraFiles: {
        'companion/companion.json': JSON.stringify({
          companionId: 'alpha-comp',
          packageId: 'alpha',
          version: '1.0.0',
          entry: 'index.cjs',
        }),
        'companion/index.cjs': '// companion stub\n',
      },
    })
    const loaded = await loadPackageDirectory(dir)
    expect(loaded.hasCompanion).toBe(true)
    expect([...(loaded.declarations?.endpoints.keys() ?? [])]).toEqual([
      'compass.get_shop_info',
      'compass.goods_traffic_download',
    ])
    expect(loaded.declarations?.endpoints.get('compass.goods_traffic_download')).toMatchObject({
      method: 'POST',
      body: { encoding: 'form' },
      idempotency: { header: 'x-idempotency-key' },
    })
    expect(loaded.declarations?.schemas.has('./schemas/shop-info.json')).toBe(true)
    expect(loaded.declarations?.schemas.has('./schemas/goods-traffic.json')).toBe(true)
  })

  it('schema 缺失 / JSON 非法 / 含不支持的 JSON Schema 关键字时加载期 fail-closed 拒绝', async () => {
    const missing = createPackage({ endpoints: ENDPOINT_ENTRY, schemas: {} })
    await expectContentFailure(missing, 'compass.get_shop_info', './schemas/shop-info.json', 'schemas')

    const invalidJson = createPackage({
      endpoints: ENDPOINT_ENTRY,
      schemas: { 'shop-info.json': '{not-json' },
    })
    await expectContentFailure(invalidJson, 'shop-info.json', '不是合法 JSON')

    const unsupportedSchema = createPackage({
      endpoints: ENDPOINT_ENTRY,
      schemas: { 'shop-info.json': '{"$ref":"#/defs/a"}' },
    })
    await expectContentFailure(unsupportedSchema, 'shop-info.json', 'JSON Schema')
  })

  it('endpoint origin 不在 manifest.origins 或 gate.capability 越界或 id 重复时拒绝', async () => {
    const badOrigin = createPackage({
      endpoints: ENDPOINT_ENTRY.replace(
        'origin: https://fxg.portal-alpha.com',
        'origin: https://adcenter.portal-alpha.com',
      ),
    })
    await expectContentFailure(badOrigin, 'compass.get_shop_info', 'origin', 'https://adcenter.portal-alpha.com')

    const badGate = createPackage({
      endpoints: ENDPOINT_ENTRY.replace(
        'capability: endpoint:alpha.compass.get_shop_info',
        'capability: endpoint:alpha.compass.other',
      ),
    })
    await expectContentFailure(
      badGate,
      'compass.get_shop_info',
      'gate.capability',
      'endpoint:alpha.compass.get_shop_info',
    )

    const dupId = createPackage({
      endpoints: `${ENDPOINT_ENTRY}${ENDPOINT_ENTRY}`,
    })
    await expectContentFailure(dupId, 'endpoint', 'id 重复', 'compass.get_shop_info')
  })

  it('extensionEntry 缺失时加载失败；存在时加载成功', async () => {
    const extManifest = `id: alpha
version: 1.0.0
sdk: 1
kind: extension
extendsPackage: host-pkg
extensionEntry: extension/index.cjs
origins:
  - https://fxg.portal-alpha.com
`
    const missingEntry = createPackage({ manifest: extManifest })
    await expectContentFailure(missingEntry, 'extensionEntry', 'extension/index.cjs')

    const validExt = createPackage({
      manifest: extManifest,
      extraFiles: { 'extension/index.cjs': 'module.exports = {}\n' },
    })
    const loaded = await loadPackageDirectory(validExt)
    expect(loaded.manifest.extendsPackage).toBe('host-pkg')
    expect(loaded.manifest.extensionEntry).toBe('extension/index.cjs')
  })

  it('scanPackageRoot 隔离内容坏包：好包照常加载，坏包进入 failed', async () => {
    const root = createTempDir()
    const good = join(root, 'alpha@1.0.0')
    mkdirSync(good, { recursive: true })
    writePackage(good, { endpoints: ENDPOINT_ENTRY })

    const broken = join(root, 'broken@1.0.0')
    mkdirSync(broken, { recursive: true })
    writePackage(broken, {
      manifest: MINIMAL_MANIFEST.replace('id: alpha', 'id: broken'),
      endpoints: ENDPOINT_ENTRY.replace('endpoint:alpha.', 'endpoint:broken.').replace(
        'origin: https://fxg.portal-alpha.com',
        'origin: https://adcenter.portal-alpha.com',
      ),
    })

    const scan = await scanPackageRoot(root)
    expect(scan.loaded.map((loaded) => loaded.manifest.id)).toEqual(['alpha'])
    expect(scan.failed).toHaveLength(1)
    expect(scan.failed[0]).toMatchObject({ dir: broken, code: 'INVALID_CONTENT' })
  })
})
