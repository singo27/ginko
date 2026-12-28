/**
 * 开发态隔离、本地签名插件商店与 `!app.isPackaged` 信任根门控单测（`decisions/0064`、`docs/design/03-packages/packages.md`、`security.md` S8）。
 */
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '../../src/main/bedrock/api'
import { afterEach, describe, expect, it } from 'vitest'
import { startE2eHumanBridge } from '../../src/adapters/electron/e2e-human-bridge'
import {
  DEV_RELEASE_TRUST_ROOTS_FILE_ENV,
  OFFICIAL_RELEASE_KEY_IDS,
  OFFICIAL_RELEASE_TRUST_ROOTS,
  resolveReleaseTrustRoots,
} from '../../src/main/plugins/diagnostics/update-check'
import { PackageRuntime, readPackageRegistry } from '../../src/main/plugins/packages/registry'
import { PackageStoreService } from '../../src/main/plugins/packages/store'
import {
  DEV_TRUST_ROOTS_FILE_ENV,
  OFFICIAL_PACKAGE_TRUST_ROOTS,
  OFFICIAL_STORE_KEY_IDS,
  OFFICIAL_STORE_TRUST_ROOTS,
  PackageSignatureError,
  resolvePackageTrustRoots,
} from '../../src/main/plugins/packages/verify-archive'
// @ts-expect-error .mjs 脚本模块无独立 .d.mts 声明
import { isSafeDevResetDir, resolveDevCacheDir, resolveDevUserDataDir } from '../../scripts/dev-paths.mjs'
// @ts-expect-error .mjs 脚本模块无独立 .d.mts 声明
import { classifyChangedBuildJobs } from '../../scripts/dev-rebuild.mjs'
// @ts-expect-error .mjs 脚本模块无独立 .d.mts 声明
import { computeNextDevSeq, DEV_STORE_KEY_ID, startDevStoreServer } from '../../scripts/dev-store.mjs'

const tempDirs: string[] = []
const monorepoRoot = resolve(import.meta.dirname, '..', '..', '..', '..')

afterEach(() => {
  delete process.env[DEV_TRUST_ROOTS_FILE_ENV]
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'ginko-dev-mode-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeContext(userDataDir: string): Context {
  const ctx = new Context()
  const now = 1_765_400_000_000
  ctx.provide('core', {
    paths: { userDataDir },
    appVersion: '0.1.0',
    clock: { now: () => now },
    onAudit: () => undefined,
    onWarning: () => undefined,
  } as never)
  return ctx
}

describe('开发态信任根门控（S8 fail-closed）', () => {
  it('打包态（isPackaged: true 或缺省）硬忽略 GINKO_DEV_TRUST_ROOTS_FILE，只认内置官方公钥', () => {
    const dir = makeTempDir()
    const { publicKey } = generateKeyPairSync('ed25519')
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const file = join(dir, 'trust-roots.json')
    writeFileSync(file, JSON.stringify({ 'ginko-dev-local': pem }), 'utf8')

    const packaged = resolvePackageTrustRoots({
      isPackaged: true,
      env: { [DEV_TRUST_ROOTS_FILE_ENV]: file },
    })
    expect(packaged).toBe(OFFICIAL_PACKAGE_TRUST_ROOTS)
    expect(Object.hasOwn(packaged, 'ginko-dev-local')).toBe(false)

    const defaulted = resolvePackageTrustRoots({
      env: { [DEV_TRUST_ROOTS_FILE_ENV]: file },
    })
    expect(defaulted).toBe(OFFICIAL_PACKAGE_TRUST_ROOTS)
  })

  it('非打包开发态（isPackaged: false）加载本地 Ed25519 公钥并拒绝覆写官方 keyId 或非法公钥', () => {
    const dir = makeTempDir()
    const { publicKey } = generateKeyPairSync('ed25519')
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const validFile = join(dir, 'valid.json')
    writeFileSync(validFile, JSON.stringify({ 'ginko-dev-local': pem }), 'utf8')
    const resolved = resolvePackageTrustRoots({
      isPackaged: false,
      env: { [DEV_TRUST_ROOTS_FILE_ENV]: validFile },
    })
    expect(resolved['ginko-dev-local']).toBe(pem)
    expect(resolved['ginko-official-2026']).toBe(OFFICIAL_PACKAGE_TRUST_ROOTS['ginko-official-2026'])

    const overrideFile = join(dir, 'override-official.json')
    writeFileSync(overrideFile, JSON.stringify({ 'ginko-official-2026': pem }), 'utf8')
    expect(() =>
      resolvePackageTrustRoots({ isPackaged: false, env: { [DEV_TRUST_ROOTS_FILE_ENV]: overrideFile } }),
    ).toThrow(PackageSignatureError)

    const invalidPemFile = join(dir, 'invalid-pem.json')
    writeFileSync(invalidPemFile, JSON.stringify({ 'ginko-dev-local': 'not-a-pem' }), 'utf8')
    expect(() =>
      resolvePackageTrustRoots({ isPackaged: false, env: { [DEV_TRUST_ROOTS_FILE_ENV]: invalidPemFile } }),
    ).toThrow(PackageSignatureError)
  })
})

describe('本地签名开发商店端到端闭环（dev-store.mjs ↔ PackageStoreService）', () => {
  it('非打包开发态可验签拉取并安装官方包，打包态即便注入开发公钥也必然拒签', async () => {
    const cacheDir = makeTempDir('ginko-dev-cache-')
    const userDataDir = makeTempDir('ginko-dev-userdata-')
    const packagesDir = makeTempDir('ginko-dev-packages-')

    mkdirSync(join(packagesDir, 'alpha@1.0.0'), { recursive: true })
    writeFileSync(
      join(packagesDir, 'alpha@1.0.0', 'package.yaml'),
      `id: alpha
version: 1.0.0
sdk: 1
kind: platform
display:
  name: 示例甲
  shortBadge: 甲
  accent: indigo
  description: 开发商店可安装包夹具
  category: tools
  portals:
    - name: 控制台
      desc: 示例入口
      url: https://portal-alpha.com/home
origins:
  - https://portal-alpha.com
`,
      'utf8',
    )
    mkdirSync(join(packagesDir, 'mentor@0.1.0'), { recursive: true })
    writeFileSync(
      join(packagesDir, 'mentor@0.1.0', 'package.yaml'),
      `id: mentor
version: 0.1.0
sdk: 1
kind: platform
display:
  name: 示例乙
  shortBadge: 乙
  accent: amber
  description: 即将推出包夹具
  category: tools
  comingSoon: true
  portals:
    - name: 控制台
      desc: 示例入口
      url: https://mentor.example.com/home
origins:
  - https://mentor.example.com
`,
      'utf8',
    )

    const devStore = await startDevStoreServer({
      monorepoRoot,
      officialPackagesDir: packagesDir,
      cacheDir,
      userDataDir,
      preferredPort: 0,
      watchSource: false,
    })

    try {
      // 1. 网页版商店静态页可访问；/v1/catalog.json 支持 ETag 304
      const webResp = await fetch(devStore.webStoreUrl)
      expect(webResp.ok).toBe(true)
      expect(await webResp.text()).toContain('Ginko')

      const cat1 = await fetch(`${devStore.registryUrl}/catalog.json`)
      expect(cat1.status).toBe(200)
      const etag = cat1.headers.get('etag')
      expect(etag).toBeTruthy()
      const cat2 = await fetch(`${devStore.registryUrl}/catalog.json`, {
        headers: { 'If-None-Match': etag ?? '' },
      })
      expect(cat2.status).toBe(304)

      // 2. 注入开发公钥环境变量：打包态必须拒签，非打包开发态通过验签并完成安装
      process.env[DEV_TRUST_ROOTS_FILE_ENV] = devStore.trustRootsFile

      const prodCtx = makeFakeContext(makeTempDir('ginko-prod-userdata-'))
      const prodStore = new PackageStoreService(prodCtx, new PackageRuntime(() => prodCtx), {
        registryUrl: devStore.registryUrl,
        webStoreUrl: devStore.webStoreUrl,
        isPackaged: true,
        autoCheck: false,
      })
      await expect(prodStore.refreshCatalog()).rejects.toMatchObject({
        code: 'PACKAGE_INVALID',
        details: { packageCode: 'UNKNOWN_KEY_ID' },
      })

      const devCtx = makeFakeContext(userDataDir)
      const devService = new PackageStoreService(devCtx, new PackageRuntime(() => devCtx), {
        registryUrl: devStore.registryUrl,
        webStoreUrl: devStore.webStoreUrl,
        isPackaged: false,
        autoCheck: false,
      })
      const state = await devService.refreshCatalog()
      expect(state.status).toBe('ready')
      expect(state.catalog?.packages.map((p) => p.id)).toEqual(['alpha', 'mentor'])
      expect(state.catalog?.packages.find((p) => p.id === 'mentor')?.display.comingSoon).toBe(true)
      await expect(devService.previewInstall('mentor')).rejects.toMatchObject({
        code: 'PACKAGE_INVALID',
        details: { packageCode: 'PACKAGE_COMING_SOON' },
      })
      await expect(
        devService.installOrUpgrade('mentor', undefined, { mode: 'install', isCurrentlyStarted: false }),
      ).rejects.toMatchObject({
        code: 'PACKAGE_INVALID',
        details: { packageCode: 'PACKAGE_COMING_SOON' },
      })

      const preview = await devService.previewInstall('alpha')
      expect(preview.compatible).toBe(true)
      const installed = await devService.installOrUpgrade('alpha', preview.targetVersion, {
        expectedDirSha256: preview.dirSha256,
        mode: 'install',
        isCurrentlyStarted: false,
      })
      expect(installed.installed.id).toBe('alpha')

      const registry = await readPackageRegistry(join(userDataDir, 'packages'))
      expect(registry.activeVersions['alpha']).toBe(preview.targetVersion)
      expect(registry.packages[`alpha@${preview.targetVersion}`]?.keyId).toBe(DEV_STORE_KEY_ID)

      // 3. 手动重签递增 seq，桌面端刷新不触发回滚错误
      const rebuilt = await devStore.rebuildNow()
      expect(rebuilt.seq).toBeGreaterThan(state.catalogSeq ?? 0)
      const refreshed = await devService.refreshCatalog({ force: true })
      expect(refreshed.catalogSeq).toBe(rebuilt.seq)
    } finally {
      await devStore.close()
    }
  })

  it('computeNextDevSeq 对齐已有 userData 的 lastCatalogSeq，防止缓存重建后触发回滚拒收', () => {
    const dir = makeTempDir()
    const userDataDir = join(dir, 'user-data')
    mkdirSync(join(userDataDir, 'packages'), { recursive: true })
    writeFileSync(
      join(userDataDir, 'packages', 'registry.json'),
      JSON.stringify({ version: 2, lastCatalogSeq: 9, activeVersions: {}, packages: {} }),
      'utf8',
    )
    const seqFile = join(dir, 'seq.json')
    expect(computeNextDevSeq({ seqFile, userDataDir, bump: false })).toBe(9)
    expect(computeNextDevSeq({ seqFile, userDataDir, bump: true })).toBe(10)
  })
})

describe('开发态路径隔离与非壳层增量重编规划器', () => {
  it('resolveDevUserDataDir / resolveDevCacheDir 固定指向 Ginko-Dev，--fresh 保护生产 Ginko 目录', () => {
    expect(resolveDevUserDataDir({ platform: 'darwin', home: '/Users/dev', env: {} })).toBe(
      '/Users/dev/Library/Application Support/Ginko-Dev',
    )
    expect(resolveDevUserDataDir({ platform: 'linux', home: '/home/dev', env: {} })).toBe('/home/dev/.config/Ginko-Dev')
    expect(resolveDevCacheDir({ platform: 'darwin', home: '/Users/dev', env: {} })).toBe(
      '/Users/dev/Library/Caches/Ginko-Dev',
    )

    expect(
      isSafeDevResetDir('/Users/dev/Library/Application Support/Ginko', {
        platform: 'darwin',
        home: '/Users/dev',
        env: {},
      }),
    ).toBe(false)
    expect(isSafeDevResetDir('/Users/dev', { platform: 'darwin', home: '/Users/dev', env: {} })).toBe(false)
    expect(
      isSafeDevResetDir('/Users/dev/Library/Application Support/Ginko-Dev', {
        platform: 'darwin',
        home: '/Users/dev',
        env: {},
      }),
    ).toBe(true)
  })

  it('classifyChangedBuildJobs 忽略壳层/测试/文档，精确映射非壳层增量入口', () => {
    expect(classifyChangedBuildJobs('apps/desktop/src/shell/App.vue')).toEqual([])
    expect(classifyChangedBuildJobs('apps/desktop/tests/main/foo.test.ts')).toEqual([])
    expect(classifyChangedBuildJobs('docs/specs/README.md')).toEqual([])
    expect(classifyChangedBuildJobs('apps/desktop/src/main/index.ts')).toEqual(['main'])
    expect(classifyChangedBuildJobs('apps/desktop/src/preload/shell.ts')).toEqual(['preload'])
    expect(classifyChangedBuildJobs('apps/desktop/src/preload/shield.ts')).toEqual(['shield'])
    expect(classifyChangedBuildJobs('apps/desktop/src/preload/plugin.ts')).toEqual(['plugin-preload'])
    expect(classifyChangedBuildJobs('apps/desktop/src/probe/probe-engine.ts')).toEqual(['probe'])
    expect(classifyChangedBuildJobs('apps/desktop/src/pages/start/main.ts')).toEqual(['pages'])
    expect(classifyChangedBuildJobs('apps/desktop/src/mcp/ginko-cli.ts')).toEqual(['mcp', 'cli', 'main'])
    expect(classifyChangedBuildJobs('packages/desktop-contracts/src/packages.ts')).toEqual([
      'main',
      'preload',
      'shield',
      'plugin-preload',
      'probe',
      'mcp',
      'cli',
    ])
    expect(classifyChangedBuildJobs('packages/browser-core/src/index.ts')).toEqual(['main'])
  })
})

describe('商店与发版密钥分离、备用轮换环与非打包 E2E 人机能力桥（Stage L7）', () => {
  it('商店与发版密钥角色规划严格分离，resolveReleaseTrustRoots 在打包态 fail-closed', () => {
    expect(OFFICIAL_STORE_TRUST_ROOTS).toBe(OFFICIAL_PACKAGE_TRUST_ROOTS)
    expect(OFFICIAL_STORE_KEY_IDS.primary).not.toBe(OFFICIAL_RELEASE_KEY_IDS.primary)
    expect(OFFICIAL_STORE_KEY_IDS.standby).not.toBe(OFFICIAL_RELEASE_KEY_IDS.standby)

    const dir = makeTempDir('ginko-release-ring-')
    const { publicKey } = generateKeyPairSync('ed25519')
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const ringFile = join(dir, 'release-ring.json')
    writeFileSync(ringFile, JSON.stringify({ [OFFICIAL_RELEASE_KEY_IDS.standby]: pem }), 'utf8')

    expect(resolveReleaseTrustRoots({ isPackaged: true, env: { [DEV_RELEASE_TRUST_ROOTS_FILE_ENV]: ringFile } })).toBe(
      OFFICIAL_RELEASE_TRUST_ROOTS,
    )
    const devRing = resolveReleaseTrustRoots({
      isPackaged: false,
      env: { [DEV_RELEASE_TRUST_ROOTS_FILE_ENV]: ringFile },
    })
    expect(devRing[OFFICIAL_RELEASE_KEY_IDS.standby]).toBe(pem)
    expect(devRing['ginko-official-2026']).toBe(OFFICIAL_RELEASE_TRUST_ROOTS['ginko-official-2026'])
  })

  it('pkg-tool sign-release 支持 --from-dir 自动汇总安装包并经 --pub-ring 校验备用轮换 keyId', () => {
    const dir = makeTempDir('ginko-pkg-tool-release-')
    const artifactsDir = join(dir, 'artifacts')
    mkdirSync(artifactsDir, { recursive: true })
    writeFileSync(join(artifactsDir, 'Ginko-0.6.0-x86_64.AppImage'), Buffer.from('fake-appimage'))
    writeFileSync(join(artifactsDir, 'Ginko-0.6.0-arm64.dmg'), Buffer.from('fake-dmg-arm64'))
    writeFileSync(join(artifactsDir, 'Ginko-0.6.0-setup.exe'), Buffer.from('fake-exe'))

    const primary = generateKeyPairSync('ed25519')
    const standby = generateKeyPairSync('ed25519')
    const ringPath = join(dir, 'release-ring.json')
    writeFileSync(
      ringPath,
      JSON.stringify({
        [OFFICIAL_RELEASE_KEY_IDS.primary]: primary.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        [OFFICIAL_RELEASE_KEY_IDS.standby]: standby.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      }),
      'utf8',
    )

    const outFile = join(dir, 'latest.json')
    const pkgTool = join(monorepoRoot, 'scripts', 'pkg-tool.mjs')
    execFileSync(
      process.execPath,
      [
        pkgTool,
        'sign-release',
        '--version',
        '0.6.0',
        '--release-url',
        'https://github.com/example/ginko/releases/tag/v0.6.0',
        '--from-dir',
        artifactsDir,
        '--base-url',
        'https://github.com/example/ginko/releases/download/v0.6.0',
        '--key-id',
        OFFICIAL_RELEASE_KEY_IDS.standby,
        '--out',
        outFile,
      ],
      {
        env: {
          ...process.env,
          GINKO_RELEASE_SIGNING_KEY: standby.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        },
        stdio: 'pipe',
      },
    )

    execFileSync(process.execPath, [pkgTool, 'verify-release', '--file', outFile, '--pub-ring', ringPath], {
      stdio: 'pipe',
    })

    const signed = JSON.parse(readFileSync(outFile, 'utf8')) as {
      latestVersion: string
      signature: { keyId: string }
      assets: Array<{ file: string; platform?: string; arch?: string; sha256?: string; size?: number }>
    }
    expect(signed.latestVersion).toBe('0.6.0')
    expect(signed.signature.keyId).toBe(OFFICIAL_RELEASE_KEY_IDS.standby)
    expect(signed.assets).toHaveLength(3)
    expect(signed.assets.map((a) => `${a.platform}:${a.arch}`).sort()).toEqual([
      'darwin:arm64',
      'linux:x64',
      'win32:x64',
    ])
  })

  it('startE2eHumanBridge 严守 secret 与 Origin 门禁并正确转发 /invoke 与 /snapshot', async () => {
    const dir = makeTempDir('ginko-e2e-bridge-')
    const descPath = join(dir, 'bridge.json')
    const invoked: Array<{ capabilityId: string; payload: unknown }> = []
    const bridge = await startE2eHumanBridge({
      descriptorFilePath: descPath,
      invokeHuman: async (capabilityId, payload) => {
        invoked.push({ capabilityId, payload })
        return { ok: true, data: { echoed: capabilityId } }
      },
      getSnapshot: () => ({ app: { version: '0.6.0' } }),
      getMcpHttpUrl: () => 'http://127.0.0.1:47821/mcp',
    })
    try {
      expect(existsSync(descPath)).toBe(true)
      const desc = JSON.parse(readFileSync(descPath, 'utf8')) as { url: string; secret: string; mcpHttpUrl: string }
      expect(desc.mcpHttpUrl).toBe('http://127.0.0.1:47821/mcp')

      const unauth = await fetch(`${desc.url}/snapshot`)
      expect(unauth.status).toBe(401)

      const withOrigin = await fetch(`${desc.url}/snapshot`, {
        headers: { 'x-ginko-e2e-secret': desc.secret, origin: 'https://evil.example' },
      })
      expect(withOrigin.status).toBe(403)

      const snapResp = await fetch(`${desc.url}/snapshot`, {
        headers: { 'x-ginko-e2e-secret': desc.secret },
      })
      expect(snapResp.status).toBe(200)
      const snapBody = (await snapResp.json()) as { ok: boolean; snapshot: { app: { version: string } } }
      expect(snapBody.ok).toBe(true)
      expect(snapBody.snapshot.app.version).toBe('0.6.0')

      const invokeResp = await fetch(`${desc.url}/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ginko-e2e-secret': desc.secret },
        body: JSON.stringify({ capabilityId: 'pkg_store_refresh', payload: { force: true } }),
      })
      expect(invokeResp.status).toBe(200)
      expect(await invokeResp.json()).toEqual({ ok: true, data: { echoed: 'pkg_store_refresh' } })
      expect(invoked).toEqual([{ capabilityId: 'pkg_store_refresh', payload: { force: true } }])
    } finally {
      await bridge.close()
    }
    expect(existsSync(descPath)).toBe(false)
  })
})
