/**
 * 示例插件 `examples/hello-plugin/hello@1.0.0` 与 `scripts/pkg-tool.mjs` 离线 Ed25519 签名打包验签测试。
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ALL_CAPABILITY_SCHEMAS, validateAgainstJsonSchema } from '@ginko/control-plane'
import { Context } from '../../src/main/bedrock/api'
import { diffPackageManifests } from '@ginko/desktop-contracts'
import { afterEach, describe, expect, it } from 'vitest'

import { resolvePluginUiRoot } from '../../src/adapters/electron/plugin-protocol'
import { discoverCompanionManifests } from '../../src/main/plugins/packages/companion-host'
import { buildDeclaredEndpointUrl } from '../../src/main/plugins/packages/primitives'
import { PackageRuntime } from '../../src/main/plugins/packages/registry'
import { loadPackageDirectory, unpackGpkgSafely } from '../../src/main/plugins/packages/verify-archive'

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
  it('加载、交叉校验与轻量运行时激活全闭合：自包含伴生清单与 hasCompanion 探测', async () => {
    const loaded = await loadPackageDirectory(HELLO_100_DIR)
    expect(loaded.manifest.id).toBe('hello')
    expect(loaded.manifest.version).toBe('1.0.0')
    expect(loaded.manifest.origins).toEqual(['https://example.com', 'https://example.org'])
    expect(loaded.hasCompanion).toBe(true)

    const ctx = new Context()
    const runtime = new PackageRuntime(ctx)
    const started = await runtime.start(loaded)
    expect(started.ok).toBe(true)
    if (started.ok) {
      expect(started.summary).toMatchObject({ id: 'hello', version: '1.0.0', status: 'active' })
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

  it('hello@1.0.0 伴生真实运行契约：reportState 通过 Schema 校验、不自调 human-only syncBindings、UI 传 sessionId', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'ginko-hello-live-'))
    tempDirs.push(workDir)
    const tokenFile = join(workDir, 'token.txt')
    writeFileSync(tokenFile, 'ginko_pat_hello_test_token', { mode: 0o600 })
    const controlSecret = 'hello-control-secret-test'

    const calledTools: Array<{ name: string; args: unknown }> = []
    let reportStateArgs: Record<string, unknown> | null = null
    let resolveReport!: () => void
    const reportedPromise = new Promise<void>((resolveFn) => {
      resolveReport = resolveFn
    })

    const mcpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          id?: number
          method?: string
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        if (body.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'ses-mcp-1' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }))
          return
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202)
          res.end()
          return
        }
        if (body.method === 'tools/call') {
          const toolName = String(body.params?.name ?? '')
          const toolArgs = body.params?.arguments ?? {}
          calledTools.push({ name: toolName, args: toolArgs })
          if (toolName === 'rpa_companion_reportState') {
            // P0-05 关键校验：reportState 入参必须严格满足宿主最新 Schema（绝不含已删除的 entityBindings）
            validateAgainstJsonSchema(ALL_CAPABILITY_SCHEMAS.rpa_companion_reportState!, toolArgs)
            reportStateArgs = toolArgs
            resolveReport()
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '{}' }] } }))
          return
        }
        res.writeHead(404)
        res.end()
      })
    })

    await new Promise<void>((resolveFn) => mcpServer.listen(0, '127.0.0.1', () => resolveFn()))
    const addr = mcpServer.address()
    const mcpPort = typeof addr === 'object' && addr ? addr.port : 0
    const child = spawn(process.execPath, [join(HELLO_100_DIR, 'companion/index.cjs')], {
      env: {
        ...process.env,
        GINKO_MCP_URL: `http://127.0.0.1:${mcpPort}/mcp`,
        GINKO_COMPANION_TOKEN_FILE: tokenFile,
        GINKO_COMPANION_CONTROL_SECRET: controlSecret,
        GINKO_COMPANION_ID: 'hello-companion',
        GINKO_PACKAGE_ID: 'hello',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })

    try {
      await Promise.race([
        reportedPromise,
        new Promise<never>((_r, reject) =>
          setTimeout(() => reject(new Error('hello companion reportState 超时')), 5000),
        ),
      ])
      expect(reportStateArgs).not.toBeNull()
      expect('entityBindings' in reportStateArgs!).toBe(false)
      const controlEndpoint = String(reportStateArgs!['controlEndpoint'])
      expect(controlEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/control$/)

      const pingResp = await fetch(controlEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ginko-control-secret': controlSecret },
        body: JSON.stringify({ kind: 'tool_invoke', toolId: 'hello_ping', input: { message: 'hi' } }),
      })
      expect(await pingResp.json()).toMatchObject({ ok: true, data: { pong: true, echo: 'hi', packageId: 'hello' } })

      const bindResp = await fetch(controlEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ginko-control-secret': controlSecret },
        body: JSON.stringify({
          kind: 'tool_invoke',
          toolId: 'hello_bindEntity',
          input: { sessionId: 'ses_demo', bindingKey: 'hello.workspace:demo_1' },
        }),
      })
      expect(await bindResp.json()).toMatchObject({
        ok: true,
        data: {
          entityRef: 'hello.workspace:demo_1',
          sessionId: 'ses_demo',
          bindingSyncPending: true,
        },
      })
      // 严禁伴生进程自调 human-only rpa_companion_syncBindings
      expect(calledTools.some((c) => c.name === 'rpa_companion_syncBindings')).toBe(false)
    } finally {
      child.kill('SIGTERM')
      await new Promise<void>((resolveFn) => {
        child.once('exit', () => resolveFn())
        setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {}
          resolveFn()
        }, 1000)
      })
      await new Promise<void>((resolveFn) => mcpServer.close(() => resolveFn()))
    }

    // 校验示例 UI 传入 sessionId 且标签使用 hello_ping
    const uiApp = readFileSync(join(HELLO_100_DIR, 'ui/app.js'), 'utf8')
    const uiHtml = readFileSync(join(HELLO_100_DIR, 'ui/index.html'), 'utf8')
    expect(uiApp).toContain('sessionId')
    expect(uiHtml).toContain('hello_ping')
    expect(uiHtml).not.toContain('hello.ping')
  })

  it('scripts/check-packages.mjs 接受合法 nativeRuntimes.manifestPath，拒绝已退役 runtimeId 与 .node 扩展', async () => {
    const checkScript = join(REPO_ROOT, 'scripts/check-packages.mjs')
    const workDir = await mkdtemp(join(tmpdir(), 'ginko-check-pkgs-'))
    tempDirs.push(workDir)

    const goodSrc = join(workDir, 'good')
    mkdirSync(join(goodSrc, 'hub@1.0.0'), { recursive: true })
    writeFileSync(
      join(goodSrc, 'hub@1.0.0/package.yaml'),
      'id: hub\nversion: 1.0.0\nsdk: 1\nkind: platform\ndisplay:\n  name: Hub\n  shortBadge: H\n  accent: indigo\n  description: desc\n  portals: []\norigins: []\nnativeRuntimes:\n  - manifestPath: companion/native-runtime.json\n',
    )
    mkdirSync(join(goodSrc, 'ext@1.0.0'), { recursive: true })
    writeFileSync(
      join(goodSrc, 'ext@1.0.0/package.yaml'),
      'id: ext\nversion: 1.0.0\nsdk: 1\nkind: extension\nextendsPackage: hub\nextensionEntry: extension/index.cjs\ndisplay:\n  name: Ext\n  shortBadge: E\n  accent: slate\n  description: desc\n  portals: []\norigins:\n  - https://ext.example.com\n',
    )
    const okRes = await execFileAsync(process.execPath, [checkScript, '--src', goodSrc])
    expect(okRes.stdout).toContain('check-packages: ok')

    const badNodeSrc = join(workDir, 'bad-node')
    mkdirSync(join(badNodeSrc, 'ext@1.0.0'), { recursive: true })
    writeFileSync(
      join(badNodeSrc, 'ext@1.0.0/package.yaml'),
      'id: ext\nversion: 1.0.0\nsdk: 1\nkind: extension\nextendsPackage: hub\nextensionEntry: extension/addon.node\ndisplay:\n  name: Ext\n  shortBadge: E\n  accent: slate\n  description: desc\n  portals: []\norigins:\n  - https://ext.example.com\n',
    )
    await expect(execFileAsync(process.execPath, [checkScript, '--src', badNodeSrc])).rejects.toThrow()

    const badRtSrc = join(workDir, 'bad-rt')
    mkdirSync(join(badRtSrc, 'hub@1.0.0'), { recursive: true })
    writeFileSync(
      join(badRtSrc, 'hub@1.0.0/package.yaml'),
      'id: hub\nversion: 1.0.0\nsdk: 1\nkind: platform\ndisplay:\n  name: Hub\n  shortBadge: H\n  accent: indigo\n  description: desc\n  portals: []\norigins: []\nnativeRuntimes:\n  - runtimeId: legacy\n    version: 1.0.0\n',
    )
    await expect(execFileAsync(process.execPath, [checkScript, '--src', badRtSrc])).rejects.toThrow()
  })
})
