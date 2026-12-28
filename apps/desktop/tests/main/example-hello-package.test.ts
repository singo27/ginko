/**
 * 示例插件 `examples/hello-plugin/hello@1.0.0` 与 `scripts/pkg-tool.mjs` 离线 Ed25519 签名打包验签测试。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '../../src/main/bedrock/api'
import { diffPackageManifests } from '@ginko/desktop-contracts'
import { afterEach, describe, expect, it } from 'vitest'

import { resolvePluginUiRoot } from '../../src/adapters/electron/plugin-protocol'
import { unpackGpkgSafely } from '../../src/main/plugins/packages/archive'
import { discoverCompanionManifests } from '../../src/main/plugins/packages/companion-discovery'
import { loadPackageDirectory } from '../../src/main/plugins/packages/loader'
import { PackageRuntime } from '../../src/main/plugins/packages/runtime'
import { buildDeclaredEndpointUrl } from '../../src/main/plugins/packages/signed-fetch'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(__dirname, '../../../..')
const EXAMPLES_ROOT = join(REPO_ROOT, 'examples/hello-plugin')
const HELLO_100_DIR = join(EXAMPLES_ROOT, 'hello@1.0.0')
const PKG_TOOL_PATH = join(REPO_ROOT, 'scripts/pkg-tool.mjs')

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('examples/hello-plugin/hello@1.0.0 与 pkg-tool 打包验签', () => {
  it('加载、交叉校验与组件图激活全闭合：platform + ui 节点 + 自包含伴生清单', async () => {
    const loaded = await loadPackageDirectory(HELLO_100_DIR)
    expect(loaded.manifest.id).toBe('hello')
    expect(loaded.manifest.version).toBe('1.0.0')
    expect(loaded.manifest.origins).toEqual(['https://example.com', 'https://example.org'])

    const ctx = new Context()
    const runtime = new PackageRuntime(ctx)
    const started = await runtime.start(loaded)
    expect(started.ok).toBe(true)
    if (started.ok) {
      expect(started.snapshot.activeNodes).toEqual(['hello.platform', 'hello.ui'])
      expect(started.snapshot.inactiveNodes).toEqual([])
    }
    await runtime.stop('hello')

    const discovered = discoverCompanionManifests([join(HELLO_100_DIR, 'companion')])
    expect(discovered).toHaveLength(1)
    expect(discovered[0]?.manifest).toMatchObject({
      companionId: 'hello-companion',
      packageId: 'hello',
      version: '1.0.0',
    })
  })

  it('声明式端点 params 默认值、枚举白名单与 diffPackageManifests 权限扩张检测闭合', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'ginko-decl-diff-'))
    tempDirs.push(workDir)
    const pkg100 = join(workDir, 'acme@1.0.0')
    const pkg110 = join(workDir, 'acme@1.1.0')
    mkdirSync(join(pkg100, 'schemas'), { recursive: true })
    mkdirSync(pkg110, { recursive: true })

    writeFileSync(
      join(pkg100, 'schemas/account.schema.json'),
      JSON.stringify({ type: 'object', properties: { id: { type: 'string' } } }),
    )
    writeFileSync(
      join(pkg100, 'endpoints.yaml'),
      `endpoints:
  - id: console.account_info
    method: GET
    origin: https://console.example.com
    pathTemplate: /api/v1/account
    effect: read
    params:
      type: object
      required: []
      additionalProperties: false
      properties:
        source:
          type: string
          default: console
          enum: [console]
        scene:
          type: string
          enum: [overview, export]
    response:
      kind: json
      schema: ./schemas/account.schema.json
      maxBytes: 65536
`,
    )
    const baseManifest = `id: acme
version: 1.0.0
sdk: 1
kind: platform
origins:
  - https://console.example.com
components:
  - id: acme.platform
    kind: platform
    activation: required
    provides: [platform:acme]
  - id: acme.endpoints
    kind: endpoints
    activation: required
    requires: [platform:acme]
    provides: [endpoint:acme.console.account_info]
`
    writeFileSync(join(pkg100, 'package.yaml'), baseManifest)
    writeFileSync(
      join(pkg110, 'package.yaml'),
      `id: acme
version: 1.1.0
sdk: 1
kind: platform
origins:
  - https://console.example.com
  - https://reports.example.com
download:
  allowedHosts:
    - cdn.example.com
components:
  - id: acme.platform
    kind: platform
    activation: required
    provides: [platform:acme]
`,
    )

    const prev = await loadPackageDirectory(pkg100)
    const next = await loadPackageDirectory(pkg110)
    const ep = prev.declarations!.endpoints.get('console.account_info')!
    const url = buildDeclaredEndpointUrl(ep, { scene: 'overview' })
    expect(url.toString()).toBe('https://console.example.com/api/v1/account?scene=overview&source=console')
    expect(() => buildDeclaredEndpointUrl(ep, { source: 'invalid' })).toThrow()
    expect(() => buildDeclaredEndpointUrl(ep, { extra: '1' })).toThrow()

    const diff = diffPackageManifests(prev.manifest, next.manifest)
    expect(diff.isFirstInstall).toBe(false)
    expect(diff.addedOrigins).toEqual(['https://reports.example.com'])
    expect(diff.addedDownloadHosts).toEqual(['cdn.example.com'])
    expect(diff.hasRiskExpansion).toBe(true)
  })

  it('scripts/pkg-tool.mjs 打包 Ed25519 签名并验签 examples/hello-plugin', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'ginko-pkg-tool-hello-'))
    tempDirs.push(workDir)
    const keyDir = join(workDir, 'keys')
    const outDir = join(workDir, 'registry')

    await execFileAsync(process.execPath, [PKG_TOOL_PATH, 'keygen', '--out', keyDir])
    await execFileAsync(process.execPath, [
      PKG_TOOL_PATH,
      'build-registry',
      '--src',
      EXAMPLES_ROOT,
      '--out',
      outDir,
      '--key',
      join(keyDir, 'private.pem'),
      '--seq',
      '2',
    ])
    const verifyRes = await execFileAsync(process.execPath, [
      PKG_TOOL_PATH,
      'verify-registry',
      '--dir',
      outDir,
      '--pub',
      join(keyDir, 'public.pem'),
    ])
    expect(verifyRes.stdout).toContain('verify-registry: ok')

    const catalog = JSON.parse(readFileSync(join(outDir, 'catalog.json'), 'utf8')) as {
      packages: Array<{
        id: string
        latest: string
        versions: Array<{
          version: string
          artifactUrl: string
          archiveSha256: string
          dirSha256: string
        }>
      }>
    }
    const hello = catalog.packages.find((pkg) => pkg.id === 'hello')
    expect(hello?.latest).toBe('1.0.0')

    const v100 = hello!.versions[0]!
    const fakeUserData = join(workDir, 'user-data')
    const unpacked = join(fakeUserData, 'packages', 'hello@1.0.0')
    const res = await unpackGpkgSafely(readFileSync(join(outDir, v100.artifactUrl)), unpacked, {
      archiveSha256: v100.archiveSha256,
      dirSha256: v100.dirSha256,
    })
    expect(res.dirSha256).toBe(v100.dirSha256)
    await expect(loadPackageDirectory(unpacked, v100.dirSha256)).resolves.toMatchObject({ hash: v100.dirSha256 })
    expect(existsSync(join(unpacked, 'ui/index.html'))).toBe(true)
    expect(existsSync(join(unpacked, 'companion/companion.json'))).toBe(true)
  })

  it('pkg-tool.mjs 确定性合并外部 plugins/<id>/dist 构建产物（排除 .map）并通过安全解压与发现', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'ginko-pkg-tool-assets-'))
    tempDirs.push(workDir)
    const srcRoot = join(workDir, 'packages-src')
    const pluginsRoot = join(workDir, 'plugins')
    const keyDir = join(workDir, 'keys')
    const outDir = join(workDir, 'registry')

    const pkg140 = join(srcRoot, 'acme@1.4.0')
    mkdirSync(pkg140, { recursive: true })
    writeFileSync(
      join(pkg140, 'package.yaml'),
      `id: acme
version: 1.4.0
sdk: 1
kind: platform
display:
  name: 示例站点
  shortBadge: 示例
  accent: slate
  description: 测试外部产物合并
  category: tools
  portals:
    - name: 控制台
      desc: 后台
      url: https://console.example.com/home
origins:
  - https://console.example.com
components:
  - id: acme.platform
    kind: platform
    activation: required
    provides: [platform:acme]
  - id: acme.ui
    kind: ui
    activation: optional
    requires: [platform:acme]
    provides: [ui:acme.workbench]
`,
    )

    const pluginDir = join(pluginsRoot, 'acme')
    mkdirSync(join(pluginDir, 'dist/ui/assets'), { recursive: true })
    mkdirSync(join(pluginDir, 'dist/companion'), { recursive: true })
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: '@ginko/plugin-acme', version: '1.4.0' }))
    writeFileSync(join(pluginDir, 'dist/ui/index.html'), '<!doctype html><html><body>acme-ui</body></html>')
    writeFileSync(join(pluginDir, 'dist/ui/assets/app.js'), 'console.log("ui")\n')
    writeFileSync(join(pluginDir, 'dist/ui/assets/app.js.map'), '{"version":3}')
    writeFileSync(join(pluginDir, 'dist/companion/index.cjs'), 'module.exports = {}\n')
    writeFileSync(join(pluginDir, 'dist/companion/index.cjs.map'), '{"version":3}')
    writeFileSync(
      join(pluginDir, 'dist/companion/companion.json'),
      JSON.stringify({ companionId: 'acme-companion', packageId: 'acme', version: '1.4.0', entry: 'index.cjs' }),
    )

    await execFileAsync(process.execPath, [PKG_TOOL_PATH, 'keygen', '--out', keyDir])
    await execFileAsync(process.execPath, [
      PKG_TOOL_PATH,
      'build-registry',
      '--src',
      srcRoot,
      '--plugins-dir',
      pluginsRoot,
      '--out',
      outDir,
      '--key',
      join(keyDir, 'private.pem'),
      '--seq',
      '1',
    ])

    const catalog = JSON.parse(readFileSync(join(outDir, 'catalog.json'), 'utf8')) as {
      packages: Array<{
        id: string
        versions: Array<{ version: string; artifactUrl: string; archiveSha256: string; dirSha256: string }>
      }>
    }
    const ver = catalog.packages[0]!.versions[0]!
    const fakeUserData = join(workDir, 'userdata')
    const dest = join(fakeUserData, 'packages', 'acme@1.4.0')
    await unpackGpkgSafely(readFileSync(join(outDir, ver.artifactUrl)), dest, {
      archiveSha256: ver.archiveSha256,
      dirSha256: ver.dirSha256,
    })

    expect(existsSync(join(dest, 'ui/index.html'))).toBe(true)
    expect(existsSync(join(dest, 'ui/assets/app.js'))).toBe(true)
    expect(existsSync(join(dest, 'ui/assets/app.js.map'))).toBe(false)
    expect(existsSync(join(dest, 'companion/companion.json'))).toBe(true)
    expect(existsSync(join(dest, 'companion/index.cjs'))).toBe(true)
    expect(existsSync(join(dest, 'companion/index.cjs.map'))).toBe(false)
    expect(resolvePluginUiRoot('acme', { userDataDir: fakeUserData, activeVersion: '1.4.0', appPath: '' })).toBe(
      join(dest, 'ui'),
    )
    const discovered = discoverCompanionManifests([join(dest, 'companion')])
    expect(discovered).toHaveLength(1)
    expect(discovered[0]?.entryPath).toBe(join(dest, 'companion/index.cjs'))
  })
})
