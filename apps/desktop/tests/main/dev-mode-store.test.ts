/**
 * 开发态隔离、本地签名插件商店与 `!app.isPackaged` 信任根门控单测（`decisions/0064`、`docs/design/03-packages/packages.md`、`security.md` S8）。
 */
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Context } from '../../src/main/bedrock/api'
import { afterEach, describe, expect, it } from 'vitest'
import { startE2eHumanBridge } from '../../src/adapters/electron/e2e-human-bridge'
import {
  canonicalizeReleaseAssets,
  canonicalReleaseUpdatePayload,
  checkHostAppUpdate,
  DEFAULT_OFFICIAL_RELEASE_KEY_ID,
  DEV_RELEASE_TRUST_ROOTS_FILE_ENV,
  OFFICIAL_RELEASE_KEY_IDS,
  OFFICIAL_RELEASE_TRUST_ROOTS,
  resolveReleaseTrustRoots,
} from '../../src/main/plugins/diagnostics/update-check'
import { PackageRuntime, readPackageRegistry } from '../../src/main/plugins/packages/registry'
import { PackageStoreService } from '../../src/main/plugins/packages/store'
import {
  DEFAULT_OFFICIAL_STORE_KEY_ID,
  DEV_TRUST_ROOTS_FILE_ENV,
  OFFICIAL_PACKAGE_TRUST_ROOTS,
  OFFICIAL_STORE_KEY_IDS,
  OFFICIAL_STORE_TRUST_ROOTS,
  PackageArchiveError,
  PackageSignatureError,
  resolvePackageTrustRoots,
  unpackTarGzSafely,
} from '../../src/main/plugins/packages/verify-archive'
// @ts-expect-error .mjs 脚本模块无独立 .d.mts 声明
import { isSafeDevResetDir, resolveDevCacheDir, resolveDevUserDataDir } from '../../scripts/dev-paths.mjs'
// @ts-expect-error .mjs 脚本模块无独立 .d.mts 声明
import { classifyChangedBuildJobs } from '../../scripts/dev-rebuild.mjs'
// @ts-expect-error .mjs 脚本模块无独立 .d.mts 声明
import { computeNextDevSeq, DEV_STORE_KEY_ID, startDevStoreServer } from '../../scripts/dev-store.mjs'
// @ts-expect-error .mjs 脚本模块无独立 .d.mts 声明
import { assertStrippedPackagedMainBundle } from '../../scripts/package-staging.mjs'

const tempDirs: string[] = []
const monorepoRoot = resolve(import.meta.dirname, '..', '..', '..', '..')

afterEach(() => {
  delete process.env[DEV_TRUST_ROOTS_FILE_ENV]
  delete process.env[DEV_RELEASE_TRUST_ROOTS_FILE_ENV]
  delete process.env['GINKO_UPDATE_CHECK_URL']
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
  it('商店与发版密钥角色规划严格分离，默认激活 keyId 必存在于内置信任根，resolveReleaseTrustRoots 在打包态 fail-closed', () => {
    expect(OFFICIAL_STORE_TRUST_ROOTS).toBe(OFFICIAL_PACKAGE_TRUST_ROOTS)
    expect(OFFICIAL_STORE_KEY_IDS.primary).not.toBe(OFFICIAL_RELEASE_KEY_IDS.primary)
    expect(OFFICIAL_STORE_KEY_IDS.standby).not.toBe(OFFICIAL_RELEASE_KEY_IDS.standby)
    expect(Object.hasOwn(OFFICIAL_STORE_TRUST_ROOTS, DEFAULT_OFFICIAL_STORE_KEY_ID)).toBe(true)
    expect(Object.hasOwn(OFFICIAL_RELEASE_TRUST_ROOTS, DEFAULT_OFFICIAL_RELEASE_KEY_ID)).toBe(true)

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

  it('pkg-tool 默认商店/发版 keyId 严格命中客户端内置信任根，并拒绝非法 assets URL 与无效字段', () => {
    const dir = makeTempDir('ginko-pkg-tool-defaults-')
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const pubFile = join(dir, 'pub.pem')
    writeFileSync(pubFile, pubPem, 'utf8')

    const pkgTool = join(monorepoRoot, 'scripts', 'pkg-tool.mjs')
    const outLatest = join(dir, 'latest.json')
    execFileSync(
      process.execPath,
      [
        pkgTool,
        'sign-release',
        '--version',
        '0.6.0',
        '--release-url',
        'https://ginko.tapi.fun/#downloads',
        '--out',
        outLatest,
      ],
      { env: { ...process.env, GINKO_RELEASE_SIGNING_KEY: privPem }, stdio: 'pipe' },
    )
    const latestDoc = JSON.parse(readFileSync(outLatest, 'utf8')) as { signature: { keyId: string } }
    expect(Object.hasOwn(OFFICIAL_RELEASE_TRUST_ROOTS, latestDoc.signature.keyId)).toBe(true)

    const srcDir = join(dir, 'src')
    mkdirSync(join(srcDir, 'demo@1.0.0-rc.2'), { recursive: true })
    mkdirSync(join(srcDir, 'demo@1.0.0-rc.10'), { recursive: true })
    for (const ver of ['1.0.0-rc.2', '1.0.0-rc.10']) {
      writeFileSync(
        join(srcDir, `demo@${ver}`, 'package.yaml'),
        `id: demo
version: ${ver}
sdk: 1
kind: platform
display:
  name: 示例
  shortBadge: 示
  accent: slate
  description: 语义版本测试包
  portals:
    - name: 首页
      desc: 入口
      url: https://demo.example.com/
origins:
  - https://demo.example.com
`,
        'utf8',
      )
    }
    const outReg = join(dir, 'reg')
    execFileSync(
      process.execPath,
      [pkgTool, 'build-registry', '--src', srcDir, '--out', outReg, '--no-plugin-assets', '--seq', '1'],
      { env: { ...process.env, GINKO_STORE_SIGNING_KEY: privPem }, stdio: 'pipe' },
    )
    const catalogSig = JSON.parse(readFileSync(join(outReg, 'catalog.json.sig'), 'utf8')) as { keyId: string }
    const catalogDoc = JSON.parse(readFileSync(join(outReg, 'catalog.json'), 'utf8')) as {
      packages: Array<{ id: string; latest: string }>
    }
    expect(Object.hasOwn(OFFICIAL_STORE_TRUST_ROOTS, catalogSig.keyId)).toBe(true)
    // SemVer 2.0.0：数字预发布标识 rc.10 > rc.2（防字典序回退）
    expect(catalogDoc.packages[0]?.latest).toBe('1.0.0-rc.10')

    // 拒绝非 https 或含 userinfo 的 assets[].url
    const badAssetsPath = join(dir, 'bad-assets.json')
    writeFileSync(
      badAssetsPath,
      JSON.stringify([{ file: 'Ginko.AppImage', url: 'https://user:pass@ginko.tapi.fun/Ginko.AppImage' }]),
      'utf8',
    )
    expect(() =>
      execFileSync(
        process.execPath,
        [
          pkgTool,
          'sign-release',
          '--version',
          '0.6.0',
          '--release-url',
          'https://ginko.tapi.fun/#downloads',
          '--assets-json',
          badAssetsPath,
          '--out',
          join(dir, 'bad-latest.json'),
        ],
        { env: { ...process.env, GINKO_RELEASE_SIGNING_KEY: privPem }, stdio: 'pipe' },
      ),
    ).toThrow()
  })

  it('update-check 在打包态硬忽略 GINKO_UPDATE_CHECK_URL，且 canonicalizeReleaseAssets 对非法字段 fail-closed', async () => {
    process.env['GINKO_UPDATE_CHECK_URL'] = 'https://attacker.example.com/latest.json'
    const requestedUrls: string[] = []
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const payload = {
      latestVersion: '0.6.1',
      releaseUrl: 'https://ginko.tapi.fun/#downloads',
    }
    const validSig = sign(null, canonicalReleaseUpdatePayload(payload), privateKey).toString('base64')

    await checkHostAppUpdate(
      '0.6.0',
      {},
      {
        isPackaged: true,
        trustRoots: { [DEFAULT_OFFICIAL_RELEASE_KEY_ID]: pubPem },
        fetchImpl: async (url) => {
          requestedUrls.push(url)
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ...payload,
              signature: { algorithm: 'ed25519', keyId: DEFAULT_OFFICIAL_RELEASE_KEY_ID, signature: validSig },
            }),
          }
        },
      },
    )
    expect(requestedUrls).toEqual(['https://ginko.tapi.fun/releases/latest.json'])

    // 非打包开发态允许 GINKO_UPDATE_CHECK_URL 覆盖
    requestedUrls.length = 0
    await checkHostAppUpdate(
      '0.6.0',
      {},
      {
        isPackaged: false,
        fetchImpl: async (url) => {
          requestedUrls.push(url)
          return {
            ok: true,
            status: 200,
            json: async () => ({ latestVersion: '0.6.1', releaseUrl: 'https://attacker.example.com/r' }),
          }
        },
      },
    )
    expect(requestedUrls).toEqual(['https://attacker.example.com/latest.json'])

    expect(() =>
      canonicalizeReleaseAssets([{ file: 'a.dmg', url: 'https://ginko.tapi.fun/a.dmg', sha256: 'not-hex' }]),
    ).toThrow(/sha256/)
    expect(() => canonicalizeReleaseAssets([{ file: 'a.dmg', url: 'https://ginko.tapi.fun/a.dmg', size: -1 }])).toThrow(
      /size/,
    )
    expect(() =>
      canonicalizeReleaseAssets([{ file: 'a.dmg', url: 'https://ginko.tapi.fun/a.dmg', platform: 123 }]),
    ).toThrow(/platform/)
    expect(() =>
      canonicalizeReleaseAssets([{ file: 'a.dmg', url: 'https://ginko.tapi.fun/a.dmg', extra: true }]),
    ).toThrow(/未知字段/)
  })

  it('unpackTarGzSafely 对仅大小写不同的归档路径 fail-closed 拒绝（防 Windows/macOS 覆盖绕过）', async () => {
    const buildTarEntry = (relPath: string, body: string): Buffer => {
      const content = Buffer.from(body, 'utf8')
      const header = Buffer.alloc(512)
      header.write(relPath, 0, 100, 'utf8')
      header.write('0000644\0', 100, 8, 'ascii')
      header.write('0000000\0', 108, 8, 'ascii')
      header.write('0000000\0', 116, 8, 'ascii')
      header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
      header.write('00000000000\0', 136, 12, 'ascii')
      header.fill(0x20, 148, 156)
      header[156] = 48
      header.write('ustar\0', 257, 6, 'ascii')
      header.write('00', 263, 2, 'ascii')
      let sum = 0
      for (const b of header) sum += b
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
      const rem = content.length % 512
      const pad = rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem)
      return Buffer.concat([header, content, pad])
    }

    const archive = gzipSync(
      Buffer.concat([
        buildTarEntry('package.yaml', 'id: a'),
        buildTarEntry('Package.yaml', 'id: b'),
        Buffer.alloc(1024),
      ]),
    )
    const dest = makeTempDir('ginko-case-collide-')
    await expect(
      unpackTarGzSafely(archive, dest, { maxArchiveBytes: 1024 * 1024, maxUnpackedBytes: 1024 * 1024, maxFiles: 10 }),
    ).rejects.toThrow(PackageArchiveError)
  })

  it('assertStrippedPackagedMainBundle 拦截残留自测/E2E 桥接标识并放行纯净生产产物', () => {
    expect(() => assertStrippedPackagedMainBundle('const x = "clean production bundle";')).not.toThrow()
    expect(() => assertStrippedPackagedMainBundle('process.env.GINKO_E2E_HUMAN_BRIDGE_FILE')).toThrow(
      /GINKO_E2E_HUMAN_BRIDGE_FILE/,
    )
    expect(() => assertStrippedPackagedMainBundle('function startE2eHumanBridge() {}')).toThrow(/startE2eHumanBridge/)
    expect(() => assertStrippedPackagedMainBundle('const e = SELF_TEST_PLUGIN_ENTRY')).toThrow(/SELF_TEST_PLUGIN_ENTRY/)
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

  it('build.mjs AST require 扫描忽略字符串/模板字面量/注释/正则，同时严格阻断真实外部 require，且 THIRD_PARTY_NOTICES 覆盖新内联依赖', async () => {
    const buildMod = (await import('../../scripts/build.mjs')) as {
      extractRequireSpecifiers: (fileName: string, source: string) => string[]
      assertSelfContainedBundleSource: (
        entryLabel: string,
        source: string,
        allowedSpecifiers: ReadonlySet<string>,
        hint: string,
      ) => void
    }
    const stagingMod = (await import('../../scripts/package-staging.mjs')) as {
      THIRD_PARTY_NOTICES: string
    }

    const fakeBundle = [
      'const electron = require("electron");',
      "const fs = require('node:fs');",
      'const path = require(`node:path`);',
      '// require("comment-single")',
      '/* require("comment-block") */',
      `const ajvStr = 'require("ajv/dist/runtime/uri").default';`,
      'const ajvTpl = tag`require("ajv/dist/runtime/validation_error").default`;',
      'const re = /require\\("regex-literal"\\)/;',
      'const member = loader.require("member-call");',
    ].join('\n')

    expect(buildMod.extractRequireSpecifiers('main.cjs', fakeBundle)).toEqual(['electron', 'node:fs', 'node:path'])
    expect(() =>
      buildMod.assertSelfContainedBundleSource(
        'main.cjs',
        fakeBundle,
        new Set(['electron', 'node:fs', 'node:path']),
        '不允许',
      ),
    ).not.toThrow()

    const badBundle = `${fakeBundle}\nconst leaked = \`\${require("left-pad")}\`;\n`
    expect(() =>
      buildMod.assertSelfContainedBundleSource(
        'main.cjs',
        badBundle,
        new Set(['electron', 'node:fs', 'node:path']),
        '不允许',
      ),
    ).toThrow(/left-pad/)

    expect(stagingMod.THIRD_PARTY_NOTICES).toContain('Ajv')
    expect(stagingMod.THIRD_PARTY_NOTICES).toContain('tldts')
    expect(stagingMod.THIRD_PARTY_NOTICES).toContain('jpeg-js')
    expect(stagingMod.THIRD_PARTY_NOTICES).toContain('BSD-3-Clause')
  })
})
