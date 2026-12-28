/**
 * M3 开源底座扩展与安全闸门综合单测：
 * 1) 商店签名紧急吊销列表（CRL `revoked`）+ `pkg-tool.mjs --revoked` + 伴生进程 V8 堆内存护栏；
 * 2) 按需零遥测客户端版本更新检查（`app_checkUpdate`：GitHub Releases 与 Ed25519 签名清单）；
 * 3) M3 本地插件草稿与只读试跑（`pkg_draft` + `pkg_trial` + `0032` P2 `skills/<slug>.md` 模板，守 `I24`）；
 * 4) `S12` 观看态写闸门（`requiresWatch` / `WATCH_REQUIRED`）与会话/业务实体互斥在途写锁（`WRITE_LOCK_HELD`）。
 */
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context, type Plugin } from '../../src/main/bedrock/api'
import { GinkoError, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import {
  AuditLog,
  CapabilityRegistry,
  ConfirmationService,
  ControlGate,
  EntityWriteLockRegistry,
  GrantService,
  WATCH_REQUIRED_REASON,
  WRITE_LOCK_HELD_REASON,
} from '@ginko/control-plane'
import type {
  AppUpdateCheckOutput,
  InstalledPackageView,
  PackageDraftOutput,
  PackageStoreState,
  PackageTrialOutput,
  ShellSnapshot,
  StoreRevokedEntry,
} from '@ginko/desktop-contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { approveConfirmation } from '../../src/main/plugins/control-mcp/confirmations'
import { diagnosticsPlugin, type DiagnosticsUpdateConfig } from '../../src/main/plugins/diagnostics'
import { canonicalReleaseUpdatePayload } from '../../src/main/plugins/diagnostics/update-check'
import { packagesPlugin, type PackagesPluginConfig } from '../../src/main/plugins/packages'
import { packDirectoryToGpkg } from '../../src/main/plugins/packages/archive'
import {
  CompanionHost,
  injectCompanionV8Args,
  type CompanionChildHandle,
  type CompanionSpawnOptions,
} from '../../src/main/plugins/packages/companion-host'
import type { StoreFetchFn } from '../../src/main/plugins/packages/store'
import { canonicalReleaseMetaPayload } from '../../src/main/plugins/packages/trust-roots'
import { createWriteGateController, type GatePending } from '../../src/main/plugins/write-gate/resolver'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => '0.3.0', setName: () => {} },
  dialog: { showSaveDialog: async () => ({ canceled: true }) },
}))

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function createTempDir(prefix = 'ginko-m3-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeManifestYaml(opts: { id: string; version: string; origins: string[]; permissions?: string[] }): string {
  const originsYaml = opts.origins.map((o) => `  - ${o}`).join('\n')
  const permsYaml =
    opts.permissions && opts.permissions.length > 0
      ? `permissions:\n${opts.permissions.map((p) => `  - ${p}`).join('\n')}\n`
      : ''
  return `id: ${opts.id}
version: ${opts.version}
sdk: 1
kind: platform
display:
  name: 示例甲
  shortBadge: 甲
  accent: slate
  description: 示例甲门户插件
  category: tools
  portals:
    - name: 示例甲工作台
      desc: 默认入口
      url: ${opts.origins[0]}/console
origins:
${originsYaml}
${permsYaml}components:
  - id: ${opts.id}.platform
    kind: platform
    activation: required
    provides:
      - platform:${opts.id}
`
}

function createSignedStoreFixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const keyId = 'test-crl-key'
  const files = new Map<string, Buffer>()
  let etag = '"seq-0"'

  const publish = (opts: {
    seq: number
    versions: Array<{ id: string; version: string; origins: string[]; permissions?: string[] }>
    revoked?: StoreRevokedEntry[]
  }) => {
    files.clear()
    const stageRoot = createTempDir('ginko-crl-stage-')
    const grouped = new Map<string, { display: Record<string, unknown>; versions: Record<string, unknown>[] }>()

    for (const item of opts.versions) {
      const pkgKey = `${item.id}@${item.version}`
      const pkgDir = join(stageRoot, pkgKey)
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.yaml'), makeManifestYaml(item))
      const { archive, archiveSha256, dirSha256 } = packDirectoryToGpkg(pkgDir)
      const artifactUrl = `packages/${item.id}/${pkgKey}.gpkg`
      const metaUrl = `packages/${item.id}/${pkgKey}.meta.json`
      files.set(artifactUrl, archive)

      const publishedAt = '2026-12-22T00:00:00.000Z'
      const metaBody = {
        schemaVersion: 1 as const,
        id: item.id,
        version: item.version,
        sdk: 1 as const,
        publishedAt,
        archiveSha256,
        dirSha256,
      }
      const metaSig = sign(null, canonicalReleaseMetaPayload(metaBody), privateKey).toString('base64')
      files.set(
        metaUrl,
        Buffer.from(JSON.stringify({ ...metaBody, algorithm: 'ed25519', keyId, signature: metaSig }), 'utf8'),
      )

      const entry = grouped.get(item.id) ?? {
        display: {
          name: '示例甲',
          shortBadge: '甲',
          accent: 'slate',
          description: '示例甲门户插件',
          category: 'tools',
          portals: [{ name: '示例甲工作台', desc: '默认入口', url: `${item.origins[0]}/console` }],
        },
        versions: [],
      }
      entry.versions.push({
        version: item.version,
        sdk: 1,
        publishedAt,
        changelog: `发布 ${item.version}`,
        artifactUrl,
        metaUrl,
        sizeBytes: archive.length,
        archiveSha256,
        dirSha256,
        summary: {
          origins: item.origins,
          permissions: item.permissions ?? [],
          downloadHosts: [],
          writeActions: [],
          hasAdapterJs: false,
        },
      })
      grouped.set(item.id, entry)
    }

    const catalog = {
      schemaVersion: 1,
      seq: opts.seq,
      publishedAt: '2026-12-22T00:00:00.000Z',
      packages: [...grouped.entries()].map(([id, data]) => ({
        id,
        kind: 'platform',
        latest: (data.versions.at(-1) as { version: string }).version,
        display: data.display,
        versions: data.versions,
      })),
      ...(opts.revoked !== undefined ? { revoked: opts.revoked } : {}),
    }
    const catalogBytes = Buffer.from(JSON.stringify(catalog), 'utf8')
    const catalogSig = sign(null, catalogBytes, privateKey).toString('base64')
    files.set('catalog.json', catalogBytes)
    files.set(
      'catalog.json.sig',
      Buffer.from(JSON.stringify({ algorithm: 'ed25519', keyId, signature: catalogSig }), 'utf8'),
    )
    etag = `"seq-${opts.seq}"`
  }

  const fetchImpl: StoreFetchFn = async (url, init) => {
    const rel = url.replace(/^https:\/\/mock\.ginko\.test\/v1\//, '')
    if (rel === 'catalog.json' && init?.headers?.['If-None-Match'] === etag) {
      return {
        ok: false,
        status: 304,
        headers: { get: () => etag },
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => '',
      }
    }
    const buf = files.get(rel)
    if (buf === undefined) {
      return {
        ok: false,
        status: 404,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => 'Not Found',
      }
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === 'etag' ? etag : null) },
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      text: async () => buf.toString('utf8'),
    }
  }

  return { publicPem, privateKey, keyId, publish, fetchImpl }
}

function createPackagesTestHost(
  root: string,
  storeFixture: ReturnType<typeof createSignedStoreFixture>,
  extraConfig?: Partial<PackagesPluginConfig>,
) {
  const settings = new Map<string, unknown>()
  const audits: Array<Record<string, unknown>> = []
  const warnings: Array<{ message: string; details?: Record<string, unknown> }> = []
  const handlers = new Map<string, (input: unknown, invocation: unknown) => Promise<unknown>>()
  const projections: Array<() => Partial<ShellSnapshot['app']>> = []

  const core = {
    appVersion: '0.3.0',
    store: {
      getSetting: (key: string) => settings.get(key),
      setSetting: (key: string, value: unknown) => {
        settings.set(key, value)
      },
    },
    clock: { now: () => 1_700_000_000_000 },
    onAudit: (entry: Record<string, unknown>) => audits.push(entry),
    onWarning: (message: string, details?: Record<string, unknown>) =>
      warnings.push({ message, ...(details ? { details } : {}) }),
    paths: { userDataDir: root },
    pairing: {
      create: () => ({ pairing: { clientId: 'harness:comp-test' }, token: 'ginko_pat_test' }),
      revoke: () => undefined,
    },
    grants: {
      createCompanionHeartbeatGrant: () => undefined,
      listForClient: () => [],
      revoke: () => undefined,
    },
  }
  const capabilities = {
    bind: (id: string, fn: (input: unknown, invocation: unknown) => Promise<unknown>) => handlers.set(id, fn),
    register: () => () => undefined,
  }
  const windowManager = {
    windows: new Map<string, unknown>(),
    broadcastAll: () => undefined,
    applyPlan: () => undefined,
  }
  const projection = {
    contributeApp: (fn: () => Partial<ShellSnapshot['app']>) => projections.push(fn),
  }

  const ctx = new Context().extend({ core, capabilities, windowManager, projection } as unknown as Partial<Context>)
  const plugin = packagesPlugin as Plugin.Object<PackagesPluginConfig | undefined>
  plugin.apply(ctx, {
    store: {
      registryUrl: 'https://mock.ginko.test/v1',
      trustRoots: { [storeFixture.keyId]: storeFixture.publicPem },
      fetchImpl: storeFixture.fetchImpl,
      autoCheck: false,
      ...extraConfig?.store,
    },
    ...(extraConfig?.companion === undefined ? {} : { companion: extraConfig.companion }),
  })

  return {
    ctx,
    audits,
    warnings,
    handlers,
    call: async <T>(name: string, input: Record<string, unknown> = {}): Promise<T> => {
      const fn = handlers.get(name)
      if (!fn) throw new Error(`missing bound handler: ${name}`)
      return (await fn(input, { clientId: 'human', windowId: 'win_1' })) as T
    },
    readProjection: () => Object.assign({}, ...projections.map((fn) => fn())) as Partial<ShellSnapshot['app']>,
  }
}

describe('1. 签名商店 CRL 紧急吊销列表与伴生进程 V8 堆内存护栏', () => {
  it('阻断已吊销 id / id@version 的预览、安装、升级与启动，并在 pkg_store_refresh 时自动停止运行中吊销包', async () => {
    const root = createTempDir('ginko-crl-host-')
    const store = createSignedStoreFixture()
    store.publish({
      seq: 1,
      versions: [
        { id: 'alpha', version: '1.0.0', origins: ['https://alpha.example.com'] },
        { id: 'alpha', version: '1.1.0', origins: ['https://alpha.example.com'] },
        { id: 'gamma', version: '1.0.0', origins: ['https://gamma.example.com'] },
      ],
      revoked: [
        { id: 'gamma', reason: '恶意重定向风险', revokedAt: '2026-12-22T01:00:00.000Z' },
        { id: 'alpha', version: '1.0.0', reason: '旧版接口越权漏洞', revokedAt: '2026-12-22T01:30:00.000Z' },
      ],
    })

    const host = createPackagesTestHost(root, store)
    const refreshed1 = await host.call<{ store: PackageStoreState }>('pkg_store_refresh', {})
    expect(refreshed1.store.catalog?.revoked).toHaveLength(2)

    // 整包吊销 gamma：预览与安装均被 PACKAGE_INVALID(PACKAGE_REVOKED) 阻断
    await expect(host.call('pkg_store_preview', { packageId: 'gamma' })).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'PACKAGE_REVOKED', packageId: 'gamma' },
    })
    await expect(host.call('pkg_install', { packageId: 'gamma' })).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'PACKAGE_REVOKED', packageId: 'gamma' },
    })

    // 特定版本吊销 alpha@1.0.0 被阻断，但未吊销的新版本 alpha@1.1.0 允许正常安装并启动
    await expect(host.call('pkg_install', { packageId: 'alpha', version: '1.0.0' })).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'PACKAGE_REVOKED', packageId: 'alpha', version: '1.0.0' },
    })
    const installedAlpha = await host.call<{ ok: true; installed: InstalledPackageView }>('pkg_install', {
      packageId: 'alpha',
      version: '1.1.0',
    })
    expect(installedAlpha.installed.activeVersion).toBe('1.1.0')
    await host.call('pkg_start', { packageId: 'alpha' })
    expect(host.readProjection().startedPackageIds).toEqual(['alpha'])

    // 远程发布 seq=2：紧急吊销正在运行的 alpha@1.1.0，同时发布 alpha@1.2.0（也被整包或特定版本吊销测试）
    store.publish({
      seq: 2,
      versions: [
        { id: 'alpha', version: '1.0.0', origins: ['https://alpha.example.com'] },
        { id: 'alpha', version: '1.1.0', origins: ['https://alpha.example.com'] },
        { id: 'alpha', version: '1.2.0', origins: ['https://alpha.example.com'] },
      ],
      revoked: [
        { id: 'alpha', version: '1.1.0', reason: '发现运行时解析缺陷', revokedAt: '2026-12-22T02:00:00.000Z' },
        { id: 'alpha', version: '1.2.0', reason: '撤回候选版本', revokedAt: '2026-12-22T02:05:00.000Z' },
      ],
    })

    await host.call<{ store: PackageStoreState }>('pkg_store_refresh', {})

    // 运行中的 alpha@1.1.0 已被自动停止并从 startedPackageIds 移除，产生告警与审计
    expect(host.readProjection().startedPackageIds).toEqual([])
    expect(
      host.warnings.some((w) => w.message.includes('alpha@1.1.0') && w.details?.['reason'] === '发现运行时解析缺陷'),
    ).toBe(true)
    expect(host.audits.some((a) => a['type'] === 'package_revoked_stopped' && a['packageId'] === 'alpha')).toBe(true)

    // 吊销期间再次启动 alpha@1.1.0 或升级到被吊销的 alpha@1.2.0 均 fail-closed 拒绝
    await expect(host.call('pkg_start', { packageId: 'alpha' })).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'PACKAGE_REVOKED', packageId: 'alpha', version: '1.1.0' },
    })
    await expect(host.call('pkg_upgrade', { packageId: 'alpha', version: '1.2.0' })).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'PACKAGE_REVOKED', packageId: 'alpha', version: '1.2.0' },
    })
  })

  it('pkg-tool.mjs build-registry --revoked 与 verify-registry 支持签名吊销清单往返验签', () => {
    const workDir = createTempDir('ginko-pkg-tool-crl-')
    const srcRoot = join(workDir, 'src-pkgs')
    const pkgDir = join(srcRoot, 'beta@0.2.0')
    const outDir = join(workDir, 'registry-out')
    const keyFile = join(workDir, 'signing-private.pem')
    const pubFile = join(workDir, 'signing-public.pem')
    const revokedFile = join(workDir, 'revoked.json')

    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'package.yaml'),
      makeManifestYaml({ id: 'beta', version: '0.2.0', origins: ['https://beta.example.com'] }),
    )

    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
    writeFileSync(pubFile, publicKey.export({ type: 'spki', format: 'pem' }).toString())
    writeFileSync(
      revokedFile,
      JSON.stringify([
        { id: 'legacy-pkg', version: '0.1.0', reason: '紧急下架', revokedAt: '2026-12-22T03:00:00.000Z' },
      ]),
    )

    const scriptPath = resolve(__dirname, '../../../../scripts/pkg-tool.mjs')
    execFileSync(
      process.execPath,
      [
        scriptPath,
        'build-registry',
        '--src',
        srcRoot,
        '--out',
        outDir,
        '--key',
        keyFile,
        '--key-id',
        'ci-key',
        '--seq',
        '7',
        '--no-plugin-assets',
        'true',
        '--revoked',
        revokedFile,
      ],
      { stdio: 'pipe' },
    )

    const builtCatalog = JSON.parse(readFileSync(join(outDir, 'catalog.json'), 'utf8')) as {
      seq: number
      revoked: StoreRevokedEntry[]
    }
    expect(builtCatalog.seq).toBe(7)
    expect(builtCatalog.revoked).toEqual([
      { id: 'legacy-pkg', version: '0.1.0', reason: '紧急下架', revokedAt: '2026-12-22T03:00:00.000Z' },
    ])

    const verifyOut = execFileSync(
      process.execPath,
      [scriptPath, 'verify-registry', '--dir', outDir, '--pub', pubFile],
      { encoding: 'utf8' },
    )
    expect(verifyOut).toContain('revoked=1')
  })

  it('伴生子进程默认注入 --max-old-space-size=1024，支持清单配置并夹取至 [256, 4096] 且剥离宿主 NODE_OPTIONS', async () => {
    const root = createTempDir('ginko-comp-v8-')
    const searchRoot = join(root, 'companions')
    const makeCompanionPkg = (id: string, maxOldSpaceSizeMb?: number) => {
      const compDir = join(searchRoot, id, 'companion')
      mkdirSync(compDir, { recursive: true })
      writeFileSync(join(compDir, 'index.cjs'), '// stub\n')
      writeFileSync(
        join(compDir, 'companion.json'),
        JSON.stringify({
          companionId: `${id}-comp`,
          packageId: id,
          version: '1.0.0',
          entry: 'index.cjs',
          ...(maxOldSpaceSizeMb !== undefined ? { maxOldSpaceSizeMb } : {}),
        }),
      )
    }

    makeCompanionPkg('alpha')
    makeCompanionPkg('beta', 2048)
    makeCompanionPkg('tiny', 64)
    makeCompanionPkg('huge', 32768)

    const spawnedEnvs = new Map<string, CompanionSpawnOptions['env']>()
    const prevNodeOptions = process.env['NODE_OPTIONS']
    process.env['NODE_OPTIONS'] = '--inspect=0.0.0.0:9229'
    try {
      const host = new CompanionHost({
        userDataDir: root,
        companionSearchRoots: [searchRoot],
        spawnFn: (_cmd, args, opts) => {
          const matchedId = ['alpha', 'beta', 'tiny', 'huge'].find((id) => args[0]?.includes(`/${id}/`)) ?? 'unknown'
          spawnedEnvs.set(matchedId, opts.env)
          const fake = Object.assign(new EventEmitter(), {
            pid: 4242,
            kill: () => true,
          }) as unknown as CompanionChildHandle
          return fake
        },
      })

      await host.syncStartedPackages(['alpha', 'beta', 'tiny', 'huge'])

      expect(spawnedEnvs.get('alpha')?.['NODE_OPTIONS']).toBe('--max-old-space-size=1024')
      expect(spawnedEnvs.get('alpha')?.['NODE_OPTIONS']).not.toContain('--inspect')
      expect(spawnedEnvs.get('beta')?.['NODE_OPTIONS']).toBe('--max-old-space-size=2048')
      expect(spawnedEnvs.get('tiny')?.['NODE_OPTIONS']).toBe('--max-old-space-size=256')
      expect(spawnedEnvs.get('huge')?.['NODE_OPTIONS']).toBe('--max-old-space-size=4096')

      // CLI 参数注入（应对打包态 EnableNodeOptionsEnvironmentVariable=0 Fuse）
      expect(injectCompanionV8Args(['/path/to/index.cjs'], spawnedEnvs.get('beta'))).toEqual([
        '--max-old-space-size=2048',
        '/path/to/index.cjs',
      ])
      expect(injectCompanionV8Args(['--max-old-space-size=1024', '/path/to/index.cjs'], 2048)).toEqual([
        '--max-old-space-size=1024',
        '/path/to/index.cjs',
      ])

      await host.dispose()
    } finally {
      if (prevNodeOptions === undefined) delete process.env['NODE_OPTIONS']
      else process.env['NODE_OPTIONS'] = prevNodeOptions
    }
  })
})

describe('2. 按需零遥测宿主版本更新检查（app_checkUpdate）', () => {
  function mountDiagnostics(appVersion: string, config?: DiagnosticsUpdateConfig) {
    const handlers = new Map<string, (input: unknown, inv: unknown) => Promise<unknown>>()
    const ctx = new Context().extend({
      core: { appVersion, paths: { userDataDir: '/tmp' } },
      capabilities: {
        bind: (id: string, fn: (input: unknown, inv: unknown) => Promise<unknown>) => handlers.set(id, fn),
      },
      windowManager: {},
    } as unknown as Partial<Context>)
    const plugin = diagnosticsPlugin as Plugin.Object<DiagnosticsUpdateConfig | undefined>
    plugin.apply(ctx, config)
    return {
      checkUpdate: async (input: Record<string, unknown> = {}) =>
        (await handlers.get('app_checkUpdate')!(input, {
          clientId: 'human',
          windowId: 'win_1',
        })) as AppUpdateCheckOutput,
    }
  }

  it('挂载阶段零网络请求；显式调用时支持 GitHub Releases JSON 比较与非法协议拦截', async () => {
    let fetchCalls = 0
    const { checkUpdate } = mountDiagnostics('0.3.0', {
      updateEndpointUrl: 'https://updates.example.com/releases/latest',
      fetchImpl: async () => {
        fetchCalls += 1
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: 'v0.4.0',
            html_url: 'https://github.com/ginko-browser/ginko/releases/tag/v0.4.0',
            body: '新增签名 CRL 与 M3 本地草稿试跑',
          }),
        }
      },
    })

    // 零后台遥测：未显式调用前绝不联网
    expect(fetchCalls).toBe(0)

    const update = await checkUpdate()
    expect(fetchCalls).toBe(1)
    expect(update).toEqual({
      currentVersion: '0.3.0',
      latestVersion: '0.4.0',
      updateAvailable: true,
      releaseUrl: 'https://github.com/ginko-browser/ginko/releases/tag/v0.4.0',
      notes: '新增签名 CRL 与 M3 本地草稿试跑',
    })

    // 当前版本已不低于远程版本时 updateAvailable = false（显式自定义 GitHub Releases 端点）
    const upToDate = mountDiagnostics('0.4.0', {
      updateEndpointUrl: 'https://updates.example.com/releases/latest',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v0.4.0',
          html_url: 'https://github.com/ginko-browser/ginko/releases/tag/v0.4.0',
        }),
      }),
    })
    expect((await upToDate.checkUpdate()).updateAvailable).toBe(false)

    // 官方默认源 ginko.tapi.fun 强制 fail-closed 验签：无签名清单必须拒绝
    const officialUnsigned = mountDiagnostics('0.4.0', {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          latestVersion: '0.5.0',
          releaseUrl: 'https://ginko.tapi.fun/releases/v0.5.0',
        }),
      }),
    })
    await expect(officialUnsigned.checkUpdate()).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { reason: 'update_signature_invalid' },
    })

    // 非 https 非回环地址拒绝访问
    await expect(checkUpdate({ endpointUrl: 'http://insecure.example.com/latest.json' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })

  it('支持 Ed25519 签名发行清单验签，篡改版本号或签名缺失时 fail-closed 拒绝', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const payload = {
      latestVersion: '0.3.2',
      releaseUrl: 'https://releases.ginko.app/v0.3.2',
      publishedAt: '2026-12-22T00:00:00.000Z',
      notes: '安全加固版本',
    }
    const validSig = sign(null, canonicalReleaseUpdatePayload(payload), privateKey).toString('base64')

    let remoteBody: Record<string, unknown> = {
      ...payload,
      signature: { algorithm: 'ed25519', keyId: 'rel-2026', signature: validSig },
    }
    const { checkUpdate } = mountDiagnostics('0.3.0', {
      updateEndpointUrl: 'https://releases.ginko.app/manifest.json',
      trustRoots: { 'rel-2026': publicPem },
      requireSignature: true,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => remoteBody }),
    })

    const verified = await checkUpdate()
    expect(verified.updateAvailable).toBe(true)
    expect(verified.latestVersion).toBe('0.3.2')

    // 篡改版本号但复用旧签名 → 验签失败
    remoteBody = {
      ...payload,
      latestVersion: '9.9.9',
      signature: { algorithm: 'ed25519', keyId: 'rel-2026', signature: validSig },
    }
    await expect(checkUpdate()).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { reason: 'update_signature_invalid' },
    })
  })
})

describe('3. M3 本地插件草稿与只读试跑（pkg_draft + pkg_trial + 0032 P2 技能模板，守 I24）', () => {
  it('pkg_draft 生成合规 0032 P2 草稿树并拒绝坏声明；pkg_trial 产出只读试跑与权限 Diff 且不污染生产 packages 目录', async () => {
    const root = createTempDir('ginko-m3-draft-')
    const store = createSignedStoreFixture()
    store.publish({
      seq: 1,
      versions: [{ id: 'sample-portal', version: '1.0.0', origins: ['https://portal.example.com'] }],
    })
    const host = createPackagesTestHost(root, store)

    // 坏端点声明 fail-closed 拦截且不落盘半成品草稿目录
    await expect(
      host.call('pkg_draft', {
        packageId: 'broken-draft',
        endpoints: [
          {
            id: 'broken.ep',
            method: 'GET',
            origin: 'http://not-https.example.com',
            pathTemplate: '/x',
            effect: 'read',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'PACKAGE_INVALID' })
    expect(existsSync(join(root, 'drafts', 'broken-draft'))).toBe(false)

    // 正常生成本地草稿 sample-portal
    const drafted = await host.call<PackageDraftOutput>('pkg_draft', {
      packageId: 'sample-portal',
      version: '1.1.0',
      name: '示例门户',
      origins: ['https://portal.example.com', 'https://api.portal.example.com'],
      permissions: ['nav', 'dom'],
      schemas: {
        'status.json': {
          type: 'object',
          properties: { healthy: { type: 'boolean' }, accountName: { type: 'string' } },
          required: ['healthy'],
          additionalProperties: false,
        },
      },
      skill: {
        slug: 'ops-playbook',
        name: '示例门户巡检剧本',
        whenToUse: '当用户需要读取示例门户健康度与待办时使用',
      },
    })

    expect(drafted.ok).toBe(true)
    expect(drafted.skillId).toBe('sample-portal/ops-playbook')
    expect(drafted.files).toEqual(['endpoints.yaml', 'package.yaml', 'schemas/status.json', 'skills/ops-playbook.md'])
    // I24 红线：未签名草稿绝不进入生产 <userData>/packages/
    expect(existsSync(join(root, 'packages'))).toBe(false)

    // overwrite=false 时拒绝覆盖已有草稿
    await expect(host.call('pkg_draft', { packageId: 'sample-portal', overwrite: false })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })

    // 只读试跑：合法样本通过 Schema 校验，首次安装 Diff 标记 isFirstInstall=true
    const trialOk = await host.call<PackageTrialOutput>('pkg_trial', {
      packageId: 'sample-portal',
      dryRunSamples: {
        'sample_portal.status': { healthy: true, accountName: 'demo' },
      },
    })
    expect(trialOk.valid).toBe(true)
    expect(trialOk.installedToProduction).toBe(false)
    expect(trialOk.issues).toEqual([])
    expect(trialOk.skills.map((s) => s.id)).toEqual(['sample-portal/ops-playbook'])
    expect(trialOk.dryRunResults).toEqual([
      { endpointId: 'sample_portal.status', schemaPath: './schemas/status.json', ok: true },
    ])
    expect(trialOk.diff?.isFirstInstall).toBe(true)
    expect(existsSync(join(root, 'packages'))).toBe(false)

    // 畸形样本触发 dry-run Schema 错误报告（valid: false）
    const trialBadSample = await host.call<PackageTrialOutput>('pkg_trial', {
      packageId: 'sample-portal',
      dryRunSamples: {
        'sample_portal.status': { healthy: 'not-a-boolean' },
      },
    })
    expect(trialBadSample.valid).toBe(false)
    expect(trialBadSample.dryRunResults[0]?.ok).toBe(false)
    expect(trialBadSample.issues.some((i) => i.stage === 'dry-run')).toBe(true)

    // 在生产目录安装官方签名 1.0.0 后，再对草稿 1.1.0 运行 pkg_trial：应精确算出相对已安装版的增量权限扩张
    await host.call('pkg_store_refresh', {})
    await host.call('pkg_install', { packageId: 'sample-portal', version: '1.0.0' })
    const trialUpgradeDiff = await host.call<PackageTrialOutput>('pkg_trial', { packageId: 'sample-portal' })
    expect(trialUpgradeDiff.valid).toBe(true)
    expect(trialUpgradeDiff.diff?.isFirstInstall).toBe(false)
    expect(trialUpgradeDiff.diff?.addedOrigins).toEqual(['https://api.portal.example.com'])
    expect(trialUpgradeDiff.diff?.addedPermissions).toEqual(['nav', 'dom'])
    expect(trialUpgradeDiff.diff?.hasRiskExpansion).toBe(true)
  })
})

describe('4. S12 观看态写闸门（WATCH_REQUIRED）与会话/业务实体互斥在途写锁（WRITE_LOCK_HELD）', () => {
  it('ControlGate 对 requiresWatch 平台写能力披露 WATCH_REQUIRED、未观看消费不烧毁一次性确认卡，并跨关联会话互斥锁写', async () => {
    const dir = createTempDir('ginko-s12-gate-')
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
    const audit = new AuditLog({ dir: join(dir, 'audit'), clock })
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock, grants })
    const registry = new CapabilityRegistry()

    let watched = false
    let releaseFirstWrite: (() => void) | undefined
    const firstWriteEntered = new Promise<void>((resolveEntered) => {
      registry.register({
        id: 'alpha_submit_campaign',
        tier: 'platform.write',
        requiresWatch: true,
        targetKind: 'entity',
        auditFields: ['entityRef', 'budget'],
        description: '向门户提交预算写入',
        inputSchema: {
          type: 'object',
          properties: {
            entityRef: { type: 'string' },
            budget: { type: 'number' },
          },
          required: ['entityRef', 'budget'],
          additionalProperties: false,
        },
        handler: async (args) => {
          if (args['budget'] === 100 && releaseFirstWrite === undefined) {
            await new Promise<void>((r) => {
              releaseFirstWrite = r
              resolveEntered()
            })
          }
          return { applied: true, budget: args['budget'] }
        },
      })
    })

    const gate = new ControlGate({
      registry,
      grants,
      confirmations,
      audit,
      clock,
      lookups: {
        resolveWindowActiveTarget: () => ({ sessionId: 'ses_primary' }),
        lookupTab: () => null,
        lookupBookmark: () => null,
        lookupDownload: () => null,
        lookupSession: (id) => id === 'ses_primary' || id === 'ses_sub',
        lookupEntity: (entityRef) =>
          entityRef === 'shop:alpha-1'
            ? {
                sessionId: 'ses_primary',
                sessionIds: ['ses_primary', 'ses_sub'],
                packageId: 'alpha',
              }
            : undefined,
        windowIdForSession: () => 'win_1',
        lookupConfirmationTraceId: (id) => confirmations.traceIdOf(id) ?? null,
        lookupBoundEntitiesForSession: (sid) => (sid === 'ses_primary' || sid === 'ses_sub' ? ['shop:alpha-1'] : []),
        isTargetWatched: () => watched,
      },
    })

    const caller = { kind: 'client' as const, clientId: 'harness:s12', displayName: 'S12Harness' }

    // 1) 首次无 Grant 调用且未观看：出确认卡并附带 reason='WATCH_REQUIRED' 与六要素披露
    const step1 = await gate.execute({
      caller,
      capabilityId: 'alpha_submit_campaign',
      rawInput: { entityRef: 'shop:alpha-1', budget: 200 },
    })
    expect(step1.ok).toBe(false)
    if (step1.ok) throw new Error('expected confirmation required')
    expect(step1.error.code).toBe('CONFIRMATION_REQUIRED')
    expect(step1.error.details?.['reason']).toBe(WATCH_REQUIRED_REASON)
    const confirmationId = step1.error.details?.['confirmationId'] as string
    const card = confirmations.get(confirmationId)!
    expect(confirmations.toSummary(card, 'S12Harness').sixElements.tierAndSideEffect).toContain(WATCH_REQUIRED_REASON)

    // 2) 用户点「仅这次」批准后，但目标标签仍未处于观看态：消费重调返回 PRESENCE_REQUIRED 且卡保持 approved_once 未被烧毁
    confirmations.approve(confirmationId, 'once')
    const unwatchedConsume = await gate.execute({
      caller,
      capabilityId: 'alpha_submit_campaign',
      rawInput: { entityRef: 'shop:alpha-1', budget: 200, confirmationId },
    })
    expect(unwatchedConsume.ok).toBe(false)
    if (!unwatchedConsume.ok) {
      expect(unwatchedConsume.error.code).toBe('PRESENCE_REQUIRED')
      expect(unwatchedConsume.error.details?.['reason']).toBe(WATCH_REQUIRED_REASON)
    }
    expect(confirmations.get(confirmationId)?.status).toBe('approved_once')

    // 3) 用户切回观看目标标签后，同一 confirmationId 重试成功消费
    watched = true
    const watchedConsume = await gate.execute({
      caller,
      capabilityId: 'alpha_submit_campaign',
      rawInput: { entityRef: 'shop:alpha-1', budget: 200, confirmationId },
    })
    expect(watchedConsume).toEqual({ ok: true, data: { applied: true, budget: 200 } })

    // 4) 验证同一绑定实体并发写入互斥锁（WRITE_LOCK_HELD）：platform.write 仅走「仅这次」批准或人工执行，锁冲突亦不烧毁第二张已批准卡
    const prepA = await gate.execute({
      caller,
      capabilityId: 'alpha_submit_campaign',
      rawInput: { entityRef: 'shop:alpha-1', budget: 100 },
    })
    const prepB = await gate.execute({
      caller,
      capabilityId: 'alpha_submit_campaign',
      rawInput: { entityRef: 'shop:alpha-1', budget: 300 },
    })
    if (prepA.ok || prepB.ok) throw new Error('expected confirmation cards for platform.write')
    const confA = prepA.error.details?.['confirmationId'] as string
    const confB = prepB.error.details?.['confirmationId'] as string
    confirmations.approve(confA, 'once')
    confirmations.approve(confB, 'once')

    const inflightPromise = gate.execute({
      caller,
      capabilityId: 'alpha_submit_campaign',
      rawInput: { entityRef: 'shop:alpha-1', budget: 100, confirmationId: confA },
    })
    await firstWriteEntered

    // 同一绑定实体（或关联的 ses_sub）发起第二个并发写立即返回 SESSION_BUSY(WRITE_LOCK_HELD)，且 confB 仍保持 approved_once
    const concurrent = await gate.execute({
      caller,
      capabilityId: 'alpha_submit_campaign',
      rawInput: { entityRef: 'shop:alpha-1', budget: 300, confirmationId: confB },
    })
    expect(concurrent.ok).toBe(false)
    if (!concurrent.ok) {
      expect(concurrent.error.code).toBe('SESSION_BUSY')
      expect(concurrent.error.details?.['reason']).toBe(WRITE_LOCK_HELD_REASON)
    }
    expect(confirmations.get(confB)?.status).toBe('approved_once')
    expect(() =>
      gate.writeLocks.acquireOrThrow({ sessionId: 'ses_sub' }, { capability: 'write_gate_probe', now: clock.now() }),
    ).toThrow(GinkoError)

    releaseFirstWrite!()
    const firstDone = await inflightPromise
    expect(firstDone).toEqual({ ok: true, data: { applied: true, budget: 100 } })

    // 锁释放后用同一张 confB 重试正常消费通过
    const sequential = await gate.execute({
      caller,
      capabilityId: 'alpha_submit_campaign',
      rawInput: { entityRef: 'shop:alpha-1', budget: 300, confirmationId: confB },
    })
    expect(sequential).toEqual({ ok: true, data: { applied: true, budget: 300 } })
  })

  it('CDP write-gate resolver 与 approveConfirmation 强制跨关联会话互斥锁及观看态放行', async () => {
    const dir = createTempDir('ginko-s12-cdp-')
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
    store.setSetting(
      'pkg.entityBindings',
      [
        {
          packageId: 'alpha',
          entityRef: 'shop:alpha-1',
          primarySessionId: 'ses_primary',
          sessionIds: ['ses_primary', 'ses_sub'],
        },
      ],
      clock.now(),
    )
    const auditLog = new AuditLog({ dir: join(dir, 'audit'), clock })
    const grants = new GrantService({ store, clock })
    const confirmations = new ConfirmationService({ store, clock, grants })
    const sharedLocks = new EntityWriteLockRegistry()
    const audits: Array<Record<string, unknown>> = []
    const failedRequests: string[] = []
    const continuedRequests: string[] = []
    let mirroredTab: string | null = null

    const rules = [
      {
        capability: 'endpoint:alpha.update_price',
        endpointId: 'alpha.update_price',
        methods: ['POST'],
        originPatterns: ['https://portal.example.com'],
        requiresWatch: true,
      },
    ]

    const pending: GatePending = new Map()
    const ctx = {
      core: {
        clock,
        store,
        auditLog,
        grants,
        confirmations,
        controlGate: { writeLocks: sharedLocks },
        pairing: { get: () => ({ displayName: 'S12Client' }) },
        onAudit: (e: Record<string, unknown>) => audits.push(e),
      },
      writeGateSource: {
        getRules: () => rules,
        hasPendingCard: (id: string) => resolver.hasPending(id),
        approveCard: (id: string) => resolver.approve(id),
        denyCard: (id: string) => resolver.deny(id),
        sweepCards: () => resolver.sweep(),
      },
      sessionHost: {
        tabs: {
          tryGet: (tabId: string) =>
            tabId === 'tab_primary'
              ? { id: 'tab_primary', sessionId: 'ses_primary', owner: { kind: 'client', clientId: 'harness:s12' } }
              : tabId === 'tab_sub'
                ? { id: 'tab_sub', sessionId: 'ses_sub', owner: { kind: 'client', clientId: 'harness:s12' } }
                : undefined,
          get: (tabId: string) =>
            tabId === 'tab_primary'
              ? { id: 'tab_primary', sessionId: 'ses_primary', owner: { kind: 'client', clientId: 'harness:s12' } }
              : { id: 'tab_sub', sessionId: 'ses_sub', owner: { kind: 'client', clientId: 'harness:s12' } },
        },
        sessions: {
          get: (sid: string) => ({ id: sid, label: sid }),
        },
        tabGuard: {
          cdp: () => ({
            failPausedRequest: async (reqId: string) => {
              failedRequests.push(reqId)
            },
            continuePausedRequest: async (reqId: string) => {
              continuedRequests.push(reqId)
            },
          }),
        },
      },
      windowManager: {
        windows: new Map([
          [
            'win_1',
            {
              host: { windowId: 'win_1' },
              hiddenByClose: false,
              viewMode: { kind: 'home' },
              sessionId: 'ses_primary',
            },
          ],
        ]),
        mirroringTabId: () => mirroredTab,
        windowActiveTarget: () => null,
        broadcastAll: () => undefined,
      },
    } as unknown as Context

    const controller = createWriteGateController(ctx, pending)
    const resolver = controller.resolver

    // 1) tab_primary 命中需观看写端点 → 快速取消并生成确认卡、记录 write_gate_watch_required（等待人审批期间不占实体写锁）
    const disp1 = await resolver.handleGatedRequest('tab_primary', {
      requestId: 'wr_101',
      method: 'POST',
      url: 'https://portal.example.com/api/price',
      resourceType: 'fetch',
      postData: '{"price":99}',
    })
    expect(disp1).toBe('hold')
    expect(audits.some((a) => a['type'] === 'write_gate_watch_required' && a['reason'] === WATCH_REQUIRED_REASON)).toBe(
      true,
    )
    const [confirmationId] = [...pending.keys()]
    expect(confirmationId).toBeDefined()
    expect(sharedLocks.isLocked({ entityRef: 'shop:alpha-1' }, clock.now())).toBe(false)

    // 2) 窗口尚未观看/镜像 tab_primary 时点「仅这次」批准：抛 PRESENCE_REQUIRED 且确认卡回滚保持 pending
    await expect(approveConfirmation(ctx, confirmationId!, 'once')).rejects.toMatchObject({
      code: 'PRESENCE_REQUIRED',
      details: { reason: WATCH_REQUIRED_REASON },
    })
    expect(confirmations.get(confirmationId!)?.status).toBe('pending')

    // 3) 开启后台实时镜像观看 tab_primary 后再次批准：发放一次性 pass，重试放行并在真实请求在途期持有实体写锁
    mirroredTab = 'tab_primary'
    await expect(approveConfirmation(ctx, confirmationId!, 'once')).resolves.toEqual({ ok: true })
    const dispRetry = await resolver.handleGatedRequest('tab_primary', {
      requestId: 'wr_102',
      method: 'POST',
      url: 'https://portal.example.com/api/price',
      resourceType: 'fetch',
      postData: '{"price":99}',
    })
    expect(dispRetry).toBe('continue')
    expect(sharedLocks.isLocked({ entityRef: 'shop:alpha-1' }, clock.now())).toBe(true)

    // 4) 请求在途期间，关联同一 shop:alpha-1 的 tab_sub 并发写请求立即被互斥写锁拒绝（write_gate_busy_rejected）
    const disp2 = await resolver.handleGatedRequest('tab_sub', {
      requestId: 'wr_103',
      method: 'POST',
      url: 'https://portal.example.com/api/price',
      resourceType: 'fetch',
      postData: '{"price":88}',
    })
    expect(disp2).toBe('hold')
    expect(audits.some((a) => a['type'] === 'write_gate_busy_rejected' && a['reason'] === WRITE_LOCK_HELD_REASON)).toBe(
      true,
    )

    // 5) onCompleted / onErrorOccurred 结算后立即释放实体写锁
    controller.handleRequestSettled({ id: 102 })
    expect(sharedLocks.isLocked({ entityRef: 'shop:alpha-1' }, clock.now())).toBe(false)
  })
})
