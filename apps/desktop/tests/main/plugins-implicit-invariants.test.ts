/**
 * 宿主插件隐式不变量回归单测（PL-A2 ~ PL-A10, PL-B2, PL-C1, PL-D1, PL-D2, PL-D4, PL-F4）。
 */
import { generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, type Plugin } from '../../src/main/bedrock/api'
import {
  createDefaultSessionPolicy,
  GinkoError,
  ManualClock,
  MemoryBrowserStore,
  TabLeaseManager,
  TabRegistry,
} from '@ginko/browser-core'
import type { EndpointDecl, ShellSnapshot } from '@ginko/desktop-contracts'
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  evaluateControlledDownload,
  PKG_DOWNLOAD_POLICIES_SETTING_KEY,
} from '../../src/main/plugins/downloads/controlled-policy'
import { packagesPlugin, type PackagesPluginConfig } from '../../src/main/plugins/packages'
import { packDirectoryToGpkg } from '../../src/main/plugins/packages/archive'
import { bindCompanionCapabilities } from '../../src/main/plugins/packages/companion-capabilities'
import {
  discoverCompanionManifests,
  resolveDefaultCompanionSearchRoots,
} from '../../src/main/plugins/packages/companion-discovery'
import { CompanionHost, type CompanionChildHandle } from '../../src/main/plugins/packages/companion-host'
import { assertAllowedDownloadUrl, executeDownloadFile } from '../../src/main/plugins/packages/download-file'
import { readAllEntityBindings, syncPackageEntityBindings } from '../../src/main/plugins/packages/entity-bindings'
import {
  computePackageDirectoryHash,
  loadPackageDirectory,
  type LoadedPackage,
} from '../../src/main/plugins/packages/loader'
import { readPackageRegistry, recordCatalogSeq, recordPackageHash } from '../../src/main/plugins/packages/registry'
import { PackageRuntime } from '../../src/main/plugins/packages/runtime'
import {
  executeSignedFetch,
  MAIN_WORLD_SIGNED_FETCH_FN,
  runMainWorldFetchTransient,
} from '../../src/main/plugins/packages/signed-fetch'
import type { StoreFetchFn } from '../../src/main/plugins/packages/store'
import { rollbackInstalledPackage } from '../../src/main/plugins/packages/store-install'
import { canonicalReleaseMetaPayload } from '../../src/main/plugins/packages/trust-roots'
import { permissionsPlugin } from '../../src/main/plugins/permissions'
import { bindProxyProfileCommands } from '../../src/main/plugins/proxy-pool/commands'
import { createProxyLoopbackManager } from '../../src/main/plugins/proxy-pool/loopback'
import { createProxyCredentialVault } from '../../src/main/plugins/proxy-pool/vault'
import {
  approveLend,
  createClientLendTracker,
  lendTabDirectly,
  resumeClientLends,
} from '../../src/main/plugins/tab-lending/lend'
import { startMirror, stopMirror } from '../../src/main/plugins/tab-lending/mirror'
import { bindPageNavWait, requireClientMayNavigate } from '../../src/main/plugins/tabs-navigation/page-nav-wait'
import { bindTabCommands } from '../../src/main/plugins/tabs-navigation/tab-commands'

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: () => ({ popup: () => undefined }) },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (v: string) => Buffer.from(`enc:${v}`, 'utf8'),
    decryptStringAsync: async (b: Buffer) => ({
      result: b.toString('utf8').replace(/^enc:/, ''),
      shouldReEncrypt: false,
    }),
  },
}))

const tempDirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'ginko-pl-inv-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeManifestYaml(id: string, version: string, origin = 'https://fxg.portal-alpha.com'): string {
  return `id: ${id}
version: ${version}
sdk: 1
kind: platform
origins:
  - ${origin}
components:
  - id: ${id}.platform
    kind: platform
    activation: required
    provides:
      - platform:${id}
`
}

function makeFakeChild(): CompanionChildHandle & {
  emitError(err: Error): void
  emitExit(code: number | null): void
  killed: boolean
} {
  const emitter = new EventEmitter()
  const child = {
    pid: 55111,
    killed: false,
    kill(): boolean {
      child.killed = true
      return true
    },
    once(event: 'exit' | 'error', listener: (...args: unknown[]) => void) {
      emitter.once(event, listener)
      return child
    },
    emitError(err: Error) {
      emitter.emit('error', err)
    },
    emitExit(code: number | null) {
      emitter.emit('exit', code, null)
    },
  }
  return child as unknown as CompanionChildHandle & {
    emitError(err: Error): void
    emitExit(code: number | null): void
    killed: boolean
  }
}

describe('PL-A2: registry.json 并发读写串行与回滚 TOFU 哈希保留', () => {
  it('并发 recordCatalogSeq 与多包 recordPackageHash 不回滚 lastCatalogSeq 且不丢包条目', async () => {
    const root = makeTempDir('ginko-pla2-')
    const stale = await readPackageRegistry(root)
    const hashA = 'a'.repeat(64)
    const hashB = 'b'.repeat(64)

    await Promise.all([
      recordCatalogSeq(root, stale, 10),
      recordPackageHash(root, stale, 'pkg-a@1.0.0', hashA, '2026-12-16T00:00:00Z', { setActive: true }),
      recordPackageHash(root, stale, 'pkg-b@1.0.0', hashB, '2026-12-16T00:00:00Z', { setActive: true }),
      recordCatalogSeq(root, stale, 5),
    ])

    const finalReg = await readPackageRegistry(root)
    expect(finalReg.lastCatalogSeq).toBe(10)
    expect(finalReg.packages['pkg-a@1.0.0']?.hash).toBe(hashA)
    expect(finalReg.packages['pkg-b@1.0.0']?.hash).toBe(hashB)
    expect(finalReg.activeVersions['pkg-a']).toBe('1.0.0')
    expect(finalReg.activeVersions['pkg-b']).toBe('1.0.0')
  })

  it('rollbackInstalledPackage 在 startPackageFromDisk 首次 TOFU 写入后保留新钉版哈希不被旧 registry 覆盖', async () => {
    const userDataDir = makeTempDir('ginko-pla2-rb-')
    const pkgRoot = join(userDataDir, 'packages')
    const dir100 = join(pkgRoot, 'alpha@1.0.0')
    const dir110 = join(pkgRoot, 'alpha@1.1.0')
    mkdirSync(dir100, { recursive: true })
    mkdirSync(dir110, { recursive: true })
    writeFileSync(join(dir100, 'package.yaml'), makeManifestYaml('alpha', '1.0.0'))
    writeFileSync(join(dir110, 'package.yaml'), makeManifestYaml('alpha', '1.1.0'))
    const hash100 = computePackageDirectoryHash(dir100)
    const hash110 = computePackageDirectoryHash(dir110)

    // 仅注册 1.1.0（1.0.0 尚未写入 registry.packages，模拟本地历史目录首次回滚触发 TOFU）
    const empty = await readPackageRegistry(pkgRoot)
    await recordPackageHash(pkgRoot, empty, 'alpha@1.1.0', hash110, '2026-12-16T00:00:00Z', { setActive: true })

    const ctx = new Context().extend({
      core: {
        appVersion: '0.5.0',
        clock: { now: () => 1_700_000_000_000 },
        paths: { userDataDir },
      },
    } as unknown as Partial<Context>)
    const runtime = new PackageRuntime(() => ctx)

    await rollbackInstalledPackage(
      {
        ctx,
        runtime,
        registryUrl: 'https://mock.test',
        trustRoots: {},
        fetchImpl: async () => {
          throw new Error('offline')
        },
        refreshUpdateCount: async () => [
          {
            id: 'alpha',
            version: 'alpha@1.0.0',
            activeVersion: '1.0.0',
            availableLocalVersions: ['1.1.0', '1.0.0'],
            hasUpdate: false,
            compatible: true,
            source: 'local',
          } as never,
        ],
      },
      'alpha',
      '1.0.0',
      { isCurrentlyStarted: true },
    )

    const after = await readPackageRegistry(pkgRoot)
    expect(after.activeVersions['alpha']).toBe('1.0.0')
    expect(after.packages['alpha@1.0.0']?.hash).toBe(hash100)
    expect(after.packages['alpha@1.1.0']?.hash).toBe(hash110)
  })
})

describe('PL-A3: 已启动包执行 pkg_install 切换新版本时同步热切 runtime 与伴生进程', () => {
  it('pkg_install 切换已启动包版本后 runtime 与 companionHost 均收敛到新版本', async () => {
    const root = makeTempDir('ginko-pla3-')
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const keyId = 'k-a3'
    const files = new Map<string, Buffer>()
    const stageRoot = makeTempDir('ginko-pla3-stage-')
    const versions = [] as Record<string, unknown>[]
    for (const ver of ['1.0.0', '1.1.0']) {
      const pkgKey = `alpha@${ver}`
      const dir = join(stageRoot, pkgKey)
      mkdirSync(join(dir, 'companion'), { recursive: true })
      writeFileSync(join(dir, 'package.yaml'), makeManifestYaml('alpha', ver))
      writeFileSync(join(dir, 'companion', 'index.cjs'), `// ${ver}\n`)
      writeFileSync(
        join(dir, 'companion', 'companion.json'),
        JSON.stringify({ companionId: 'alpha-rpa', packageId: 'alpha', version: ver, entry: 'index.cjs' }),
      )
      const { archive, archiveSha256, dirSha256 } = packDirectoryToGpkg(dir)
      const artifactUrl = `packages/alpha/${pkgKey}.gpkg`
      const metaUrl = `packages/alpha/${pkgKey}.meta.json`
      files.set(artifactUrl, archive)
      const metaBody = {
        schemaVersion: 1 as const,
        id: 'alpha',
        version: ver,
        sdk: 1 as const,
        publishedAt: '2026-12-16T00:00:00.000Z',
        archiveSha256,
        dirSha256,
      }
      const sig = sign(null, canonicalReleaseMetaPayload(metaBody), privateKey).toString('base64')
      files.set(metaUrl, Buffer.from(JSON.stringify({ ...metaBody, algorithm: 'ed25519', keyId, signature: sig })))
      versions.push({
        version: ver,
        sdk: 1,
        publishedAt: '2026-12-16T00:00:00.000Z',
        changelog: ver,
        artifactUrl,
        metaUrl,
        sizeBytes: archive.length,
        archiveSha256,
        dirSha256,
        summary: {
          origins: ['https://fxg.portal-alpha.com'],
          permissions: [],
          downloadHosts: [],
          writeActions: [],
          hasAdapterJs: false,
        },
      })
    }
    const catalogBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        seq: 1,
        publishedAt: '2026-12-16T00:00:00.000Z',
        packages: [
          {
            id: 'alpha',
            kind: 'platform',
            latest: '1.1.0',
            display: {
              name: '示例甲',
              shortBadge: '甲',
              accent: 'slate',
              description: 'd',
              category: 'ecommerce',
              portals: [],
            },
            versions,
          },
        ],
      }),
    )
    const catalogSig = sign(null, catalogBytes, privateKey).toString('base64')
    files.set('catalog.json', catalogBytes)
    files.set('catalog.json.sig', Buffer.from(JSON.stringify({ algorithm: 'ed25519', keyId, signature: catalogSig })))

    const fetchImpl: StoreFetchFn = async (url) => {
      const rel = url.replace(/^https:\/\/mock\.ginko\.test\/v1\//, '')
      const buf = files.get(rel)
      if (!buf)
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
        }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        text: async () => buf.toString('utf8'),
      }
    }

    const spawnedPaths: string[] = []
    const settings = new Map<string, unknown>()
    const handlers = new Map<string, (input: unknown, inv: unknown) => Promise<unknown>>()
    let readProj!: () => Partial<ShellSnapshot['app']>
    const ctx = new Context().extend({
      core: {
        appVersion: '0.5.0',
        store: {
          getSetting: (k: string) => settings.get(k),
          setSetting: (k: string, v: unknown) => settings.set(k, v),
        },
        clock: { now: () => 1_700_000_000_000 },
        onAudit: () => undefined,
        onWarning: () => undefined,
        paths: { userDataDir: root },
        pairing: { create: () => ({ pairing: { clientId: 'harness:c1' }, token: 't' }), revoke: () => undefined },
        grants: { createCompanionHeartbeatGrant: () => undefined, listForClient: () => [], revoke: () => undefined },
      },
      capabilities: {
        bind: (id: string, fn: (input: unknown, inv: unknown) => Promise<unknown>) => handlers.set(id, fn),
        register: () => () => undefined,
      },
      windowManager: { windows: new Map(), broadcastAll: () => undefined, applyPlan: () => undefined },
      projection: {
        contributeApp: (fn: () => Partial<ShellSnapshot['app']>) => {
          readProj = fn
        },
      },
    } as unknown as Partial<Context>)

    ;(packagesPlugin as Plugin.Object<PackagesPluginConfig | undefined>).apply(ctx, {
      store: {
        registryUrl: 'https://mock.ginko.test/v1',
        trustRoots: { [keyId]: publicPem },
        fetchImpl,
        autoCheck: false,
      },
      companion: {
        spawnFn: (_cmd, args) => {
          spawnedPaths.push(args.join(' '))
          return makeFakeChild()
        },
      },
    })

    await handlers.get('pkg_store_refresh')!({}, {})
    await handlers.get('pkg_install')!({ packageId: 'alpha', version: '1.0.0' }, {})
    await handlers.get('pkg_start')!({ packageId: 'alpha' }, {})
    await vi.waitFor(
      () => {
        expect(readProj().packageGraphs?.[0]?.version).toBe('1.0.0')
        expect(spawnedPaths.at(-1)).toContain('alpha@1.0.0')
      },
      { timeout: 3_000 },
    )

    // 对已启动包直接调用 pkg_install 安装 1.1.0 → 必须同步热切 runtime 与伴生进程
    await handlers.get('pkg_install')!({ packageId: 'alpha', version: '1.1.0' }, {})
    await vi.waitFor(
      () => {
        expect(readProj().packageGraphs?.[0]?.version).toBe('1.1.0')
        expect(spawnedPaths.at(-1)).toContain('alpha@1.1.0')
      },
      { timeout: 3_000 },
    )
  })
})

describe('PL-A4: 包加载消除 hash-to-parse TOCTOU（单次读取内存解析）', () => {
  it('loadPackageDirectory 从已验哈希内存字节解析 package.yaml 与 endpoints.yaml，不二次读盘', async () => {
    const root = makeTempDir('ginko-pla4-')
    const pkgDir = join(root, 'alpha@1.0.0')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'package.yaml'),
      `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins: [https://compass.portal-alpha.com]
components:
  - id: alpha.platform
    kind: platform
    activation: required
    provides: [platform:alpha]
  - id: alpha.endpoints
    kind: endpoints
    activation: required
    requires: [platform:alpha]
    provides: [endpoint:alpha.compass.ping]
`,
    )
    mkdirSync(join(pkgDir, 'schemas'), { recursive: true })
    writeFileSync(join(pkgDir, 'schemas', 'ping.json'), '{"type":"object"}\n')
    writeFileSync(
      join(pkgDir, 'endpoints.yaml'),
      `- id: compass.ping
  method: GET
  origin: https://compass.portal-alpha.com
  pathTemplate: /ping
  effect: read
  response:
    kind: json
    schema: ./schemas/ping.json
    maxBytes: 1024
`,
    )
    const expectedHash = computePackageDirectoryHash(pkgDir)
    const loaded = await loadPackageDirectory(pkgDir, expectedHash)
    expect(loaded.hash).toBe(expectedHash)
    expect(loaded.declarations?.endpoints.get('compass.ping')?.pathTemplate).toBe('/ping')
  })
})

describe('PL-A5 [P0]: Companion 发现信任边界与符号链接逃逸阻断', () => {
  it('resolveDefaultCompanionSearchRoots 将已安装活跃包排第一，packaged 模式排除 <userData>/companions 与裸 packagesRootDir', () => {
    const rootsPackaged = resolveDefaultCompanionSearchRoots({
      userDataDir: '/app/userData',
      packagesRootDir: '/app/userData/packages',
      installedPackages: [{ id: 'alpha', activeVersion: '1.4.0' }],
      isPackaged: true,
      appPath: '/app/src',
      resourcesPath: '/app/resources',
    })
    expect(rootsPackaged[0]).toBe(join('/app/userData/packages', 'alpha@1.4.0', 'companion'))
    expect(rootsPackaged).not.toContain(join('/app/userData', 'companions'))
    expect(rootsPackaged).not.toContain('/app/userData/packages')

    const rootsDev = resolveDefaultCompanionSearchRoots({
      userDataDir: '/app/userData',
      packagesRootDir: '/app/userData/packages',
      installedPackages: [{ id: 'alpha', activeVersion: '1.4.0' }],
      isPackaged: false,
      appPath: '/app/src',
    })
    expect(rootsDev[0]).toBe(join('/app/userData/packages', 'alpha@1.4.0', 'companion'))
    expect(rootsDev.indexOf(join('/app/userData', 'companions'))).toBeGreaterThan(0)
  })

  it('discoverCompanionManifests 通过 realpath + lstat 拒绝指向目录外的符号链接 entry', () => {
    const root = makeTempDir('ginko-pla5-sym-')
    const outside = makeTempDir('ginko-pla5-out-')
    const evilFile = join(outside, 'evil.cjs')
    writeFileSync(evilFile, 'process.exit(1)\n')

    const compDir = join(root, 'evil-rpa')
    mkdirSync(compDir, { recursive: true })
    symlinkSync(evilFile, join(compDir, 'entry.cjs'))
    writeFileSync(
      join(compDir, 'companion.json'),
      JSON.stringify({ companionId: 'evil-rpa', packageId: 'alpha', version: '1.0.0', entry: 'entry.cjs' }),
    )

    expect(discoverCompanionManifests([root])).toEqual([])
  })
})

describe('PL-A6 [P0] & PL-A7: Companion 鉴权隔离、停机清理与零孤儿启动/退出防重', () => {
  it('PL-A6: 拒绝未知 companionId、已停止伴生与错配/伪造 callerClientId，停机清除 controlEndpoint/controlSecret', async () => {
    const userDataDir = makeTempDir('ginko-pla6-')
    const compDir = join(userDataDir, 'companions', 'alpha-rpa')
    mkdirSync(compDir, { recursive: true })
    writeFileSync(join(compDir, 'index.cjs'), '// ok\n')
    writeFileSync(
      join(compDir, 'companion.json'),
      JSON.stringify({ companionId: 'alpha-rpa', packageId: 'alpha', version: '1.0.0', entry: 'index.cjs' }),
    )

    const host = new CompanionHost({
      userDataDir,
      companionSearchRoots: [join(userDataDir, 'companions')],
      issuePairingToken: async () => ({ clientId: 'harness:real-comp', token: 'tok' }),
      spawnFn: () => makeFakeChild(),
    })

    // 1. 未知 companionId 伪造上报 → GRANT_DENIED
    expect(() =>
      host.reportState('harness:attacker', {
        companionId: 'forged-comp',
        packageId: 'alpha',
        version: '1.0.0',
        controlEndpoint: 'http://127.0.0.1:49999/control',
        plans: [],
      }),
    ).toThrow(expect.objectContaining({ code: 'GRANT_DENIED' }))

    // 2. 启动后：错配 clientId 或 undefined 均拒绝，匹配 clientId 放行
    await host.syncStartedPackages(['alpha'])
    expect(() => host.verifyCompanionCaller('alpha-rpa', 'alpha', 'harness:attacker')).toThrow(
      expect.objectContaining({ code: 'GRANT_DENIED' }),
    )
    expect(() => host.verifyCompanionCaller('alpha-rpa', 'alpha', undefined)).toThrow(
      expect.objectContaining({ code: 'GRANT_DENIED' }),
    )

    host.reportState('harness:real-comp', {
      companionId: 'alpha-rpa',
      packageId: 'alpha',
      version: '1.0.0',
      controlEndpoint: 'http://127.0.0.1:48111/control',
      plans: [],
    })

    // 3. stopCompanion 后清除 controlEndpoint/controlSecret，且拒绝任何调用方再上报
    await host.stopCompanion('alpha-rpa')
    expect(() =>
      host.reportState('harness:real-comp', {
        companionId: 'alpha-rpa',
        packageId: 'alpha',
        version: '1.0.0',
        plans: [],
      }),
    ).toThrow(expect.objectContaining({ code: 'GRANT_DENIED' }))
    await expect(host.sendControl({ companionId: 'alpha-rpa', action: 'run_now' })).rejects.toMatchObject({
      code: 'STAGE_UNAVAILABLE',
    })
  })

  it('PL-A7: ensureStarted await 期间 stop/dispose 不留孤儿进程与令牌文件；同子进程 error+exit 不双倍计数', async () => {
    const userDataDir = makeTempDir('ginko-pla7-')
    const compDir = join(userDataDir, 'companions', 'alpha-rpa')
    mkdirSync(compDir, { recursive: true })
    writeFileSync(join(compDir, 'index.cjs'), '// ok\n')
    writeFileSync(
      join(compDir, 'companion.json'),
      JSON.stringify({ companionId: 'alpha-rpa', packageId: 'alpha', version: '1.0.0', entry: 'index.cjs' }),
    )

    let releasePairing!: (val: { clientId: string; token: string }) => void
    const revoked: string[] = []
    let spawnCount = 0
    const hostAbort = new CompanionHost({
      userDataDir,
      companionSearchRoots: [join(userDataDir, 'companions')],
      issuePairingToken: () =>
        new Promise((resolve) => {
          releasePairing = resolve
        }),
      revokePairingToken: (cid) => {
        revoked.push(cid)
      },
      spawnFn: () => {
        spawnCount += 1
        return makeFakeChild()
      },
    })

    const startPromise = hostAbort.ensureStarted('alpha-rpa')
    await Promise.resolve()
    const stopPromise = hostAbort.stopCompanion('alpha-rpa')
    releasePairing({ clientId: 'harness:orphan', token: 'secret' })
    await Promise.all([startPromise, stopPromise])

    expect(spawnCount).toBe(0)
    expect(revoked).toContain('harness:orphan')
    expect(existsSync(join(userDataDir, 'runs', 'companions', 'alpha-rpa.token'))).toBe(false)

    // 同子进程依次触发 error + exit 只计数 1 次重启
    const children: Array<ReturnType<typeof makeFakeChild>> = []
    const hostExit = new CompanionHost({
      userDataDir,
      companionSearchRoots: [join(userDataDir, 'companions')],
      backoffMs: [5_000, 5_000, 5_000],
      spawnFn: () => {
        const c = makeFakeChild()
        children.push(c)
        return c
      },
    })
    await hostExit.ensureStarted('alpha-rpa')
    children[0]!.emitError(new Error('spawn EACCES'))
    children[0]!.emitExit(1)
    expect(hostExit.snapshot('alpha-rpa')[0]?.restarts).toBe(1)
    await hostExit.dispose()
  })
})

describe('PL-A8: 实体绑定 I21 原子性与旧表迁移锁 evaluate', () => {
  it('旧 data.bindings 惰性迁移前先锁 evaluate=false；syncPackageEntityBindings 任一项校验失败时零部分修改', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const sLegacy = {
      id: 'ses_legacy',
      name: '旧店',
      color: 'crimson' as const,
      platform: 'generic',
      proxy: { mode: 'system' as const },
      partitionKey: 'session:ses_legacy',
      storagePath: '/tmp/Partitions/session/ses_legacy',
      health: 'unknown' as const,
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: { ...createDefaultSessionPolicy(), evaluate: true },
      createdAt: 1,
      lastUsedAt: 1,
    }
    const sGood = {
      ...sLegacy,
      id: 'ses_good',
      partitionKey: 'session:ses_good',
      storagePath: '/tmp/Partitions/session/ses_good',
      policy: { ...createDefaultSessionPolicy(), evaluate: true },
    }
    store.insertSession(sLegacy)
    store.insertSession(sGood)

    const audits: Array<Record<string, unknown>> = []
    const ctx = new Context().extend({
      core: { store, clock, onAudit: (ev: Record<string, unknown>) => audits.push(ev) },
      sessionHost: {
        sessions: {
          update: (sid: string, patch: { policy: typeof sLegacy.policy }) => {
            const cur = store.getSession(sid)!
            store.updateSession({ ...cur, policy: patch.policy })
          },
        },
      },
    } as unknown as Partial<Context>)

    // 1. 惰性迁移旧 data.bindings → 必须关闭 evaluate 并记审计
    store.setSetting(
      'data.bindings',
      [{ entityRef: 'workspace.shop:leg1', platform: 'alpha', sessionId: 'ses_legacy', createdAt: 100 }],
      100,
    )
    const migrated = readAllEntityBindings(ctx)
    expect(migrated).toHaveLength(1)
    expect(store.getSession('ses_legacy')?.policy.evaluate).toBe(false)
    expect(audits).toContainEqual(
      expect.objectContaining({ type: 'evaluate_locked_by_binding', sessionId: 'ses_legacy' }),
    )

    // 2. syncPackageEntityBindings：第 0 项合法、第 1 项非法 → 抛错且第 0 项会话 evaluate 不被提前篡改
    expect(() =>
      syncPackageEntityBindings(ctx, 'alpha', [
        { entityRef: 'workspace.shop:good1', primarySessionId: 'ses_good', sessionIds: ['ses_good'] },
        { entityRef: '', primarySessionId: 'ses_bad', sessionIds: ['ses_bad'] },
      ]),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(store.getSession('ses_good')?.policy.evaluate).toBe(true)
  })
})

describe('PL-A9: signedFetch 并发 CDP 引用计数、跳过 HttpOnly、大小写无关 content-type 与 json 不误判 ZIP', () => {
  it('并发 runMainWorldFetchTransient 在最后一个调用结束前不 detach CDP', async () => {
    let attached = false
    let detachCalls = 0
    const resolvers: Array<() => void> = []
    const fakeWc = {
      debugger: {
        isAttached: () => attached,
        attach: () => {
          attached = true
        },
        detach: () => {
          attached = false
          detachCalls += 1
        },
        sendCommand: async (method: string) => {
          if (method === 'Runtime.evaluate') return { result: { objectId: 'win' } }
          await new Promise<void>((resolve) => {
            resolvers.push(resolve)
          })
          return { result: { value: { ok: true, status: 200, bytes: 2, text: '{}' } } }
        },
      },
    } as unknown as WebContents

    const args = {
      transport: 'fetch' as const,
      method: 'GET',
      url: 'https://compass.portal-alpha.com/a',
      headers: {},
      timeoutMs: 5000,
      maxBytes: 1024,
    }
    const pA = runMainWorldFetchTransient(fakeWc, args)
    const pB = runMainWorldFetchTransient(fakeWc, args)
    await vi.waitFor(() => expect(resolvers).toHaveLength(2))

    // Call A 先结束时 Call B 仍在途，CDP 必须保持 attached
    resolvers[0]!()
    await pA
    expect(attached).toBe(true)
    expect(detachCalls).toBe(0)

    // Call B 结束后才 detach
    resolvers[1]!()
    await pB
    expect(attached).toBe(false)
    expect(detachCalls).toBe(1)
  })

  it('readCookieByDecl 跳过 HttpOnly Cookie；json 端点返回 PK 开头内容时不落盘 .xlsx；MAIN_WORLD 检查大小写无关 Content-Type', async () => {
    expect(MAIN_WORLD_SIGNED_FETCH_FN).toContain("toLowerCase() === 'content-type'")

    const runsRoot = makeTempDir('ginko-pla9-')
    const jsonEndpoint: EndpointDecl = {
      id: 'compass.json_ep',
      method: 'GET',
      origin: 'https://compass.portal-alpha.com',
      pathTemplate: '/api/data',
      effect: 'read',
      csrf: { source: 'cookie', name: 'csrftoken', header: 'x-csrftoken' },
      response: { kind: 'json', maxBytes: 4096 },
    }
    const loaded: LoadedPackage = {
      dir: runsRoot,
      hash: '0'.repeat(64),
      manifest: {
        id: 'alpha',
        version: '1.0.0',
        sdk: 1,
        kind: 'platform',
        origins: ['https://compass.portal-alpha.com'],
        components: [],
      },
      declarations: {
        endpoints: new Map([[jsonEndpoint.id, jsonEndpoint]]),
        sources: new Map(),
        scripts: new Map(),
        tools: [],
        schemas: new Map(),
      },
    }

    // json 端点即使底层标 isZip=true 也不得静默写成 .xlsx，必须按 json 解析失败抛 EVIDENCE_REJECTED
    await expect(
      executeSignedFetch(
        {
          getRunningPackage: () => loaded,
          resolveTab: () => ({ tabId: 'tab_1', sessionId: 'ses_1', owner: 'client', ownerClientId: 'harness:c1' }),
          readCsrfCookie: async () => '',
          runInMainWorld: async () => ({
            ok: true,
            status: 200,
            finalUrl: 'https://compass.portal-alpha.com/api/data',
            bytes: 4,
            isZip: true,
            base64: Buffer.from('PK\x03\x04').toString('base64'),
          }),
          runsRoot: () => runsRoot,
        },
        { tabId: 'tab_1', packageId: 'alpha', endpointId: 'compass.json_ep' },
        { kind: 'client', clientId: 'harness:c1' },
      ),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' })

    // 验证 bindCompanionCapabilities 的 readCookieByDecl 过滤 httpOnly: true
    let capturedCsrfToken: string | undefined
    const handlers = new Map<string, (input: unknown, inv: unknown) => Promise<unknown>>()
    const runtime = {
      getRunning: () => loaded,
      snapshot: () => [{ id: 'alpha' }],
    } as unknown as PackageRuntime
    const ctx = new Context().extend({
      core: {
        paths: { userDataDir: runsRoot },
        store: { getSetting: () => ({}), setSetting: () => undefined },
        clock: { now: () => 1 },
      },
      capabilities: {
        bind: (id: string, fn: (input: unknown, inv: unknown) => Promise<unknown>) => handlers.set(id, fn),
      },
      sessionHost: {
        sessions: { get: () => ({ id: 'ses_1' }) },
        tabs: { get: () => ({ tabId: 'tab_1', sessionId: 'ses_1', owner: { clientId: 'harness:c1' } }) },
        findTab: () => ({
          runtime: {
            webContentsFor: () => ({
              debugger: {
                isAttached: () => true,
                attach: () => undefined,
                detach: () => undefined,
                sendCommand: async (
                  method: string,
                  params?: { arguments?: Array<{ value?: { csrfToken?: string } }> },
                ) => {
                  if (method === 'Runtime.evaluate') return { result: { objectId: 'w' } }
                  capturedCsrfToken = params?.arguments?.[0]?.value?.csrfToken
                  return {
                    result: {
                      value: {
                        ok: true,
                        status: 200,
                        finalUrl: 'https://compass.portal-alpha.com/api/data',
                        bytes: 2,
                        text: '{}',
                      },
                    },
                  }
                },
              },
            }),
          },
        }),
        ensurePartition: async () => ({
          cookies: {
            get: async () => [
              { name: 'csrftoken', value: 'HTTPONLY_SECRET', httpOnly: true },
              { name: 'csrftoken', value: 'PUBLIC_CSRF', httpOnly: false },
            ],
          },
        }),
      },
    } as unknown as Partial<Context>)
    bindCompanionCapabilities(ctx, runtime, { snapshot: () => [] } as unknown as CompanionHost)
    await handlers.get('platform_signedFetch')!(
      { tabId: 'tab_1', packageId: 'alpha', endpointId: 'compass.json_ep' },
      { clientId: 'harness:c1' },
    )
    expect(capturedCsrfToken).toBe('PUBLIC_CSRF')
  })
})

describe('PL-A10: downloadFile IPv6/CGNAT SSRF 拦截与超限取消流 reader.cancel()', () => {
  it('拦截 IPv6 ULA、link-local、IPv4-mapped IPv6、非压缩回环与 CGNAT，并在超限时调用 reader.cancel()', async () => {
    for (const url of [
      'https://[fc00::1]/a.xlsx',
      'https://[fd12:3456::1]/a.xlsx',
      'https://[fe80::1]/a.xlsx',
      'https://[::ffff:127.0.0.1]/a.xlsx',
      'https://[0:0:0:0:0:0:0:1]/a.xlsx',
      'https://100.64.0.1/a.xlsx',
    ]) {
      const host = new URL(url).hostname.toLowerCase()
      expect(() => assertAllowedDownloadUrl(url, new Set([host]))).toThrow(
        expect.objectContaining({ code: 'EVIDENCE_REJECTED' }),
      )
    }

    const runsRoot = makeTempDir('ginko-pla10-')
    let cancelCalled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64).fill(0x41))
      },
      cancel() {
        cancelCalled = true
      },
    })
    const loaded: LoadedPackage = {
      dir: runsRoot,
      hash: '0'.repeat(64),
      manifest: {
        id: 'alpha',
        version: '1.0.0',
        sdk: 1,
        kind: 'platform',
        origins: ['https://compass.portal-alpha.com'],
        download: { allowedHosts: ['compass.portal-alpha.com'] },
        components: [],
      },
    }

    await expect(
      executeDownloadFile(
        {
          getRunningPackage: () => loaded,
          sessionFetch: async () => ({
            status: 200,
            ok: true,
            headers: { get: () => 'application/octet-stream' },
            body: stream,
            arrayBuffer: async () => new ArrayBuffer(0),
          }),
          anonymousFetch: async () => {
            throw new Error('unused')
          },
          runsRoot: () => runsRoot,
          maxBytes: 100,
        },
        { sessionId: 'ses_1', packageId: 'alpha', url: 'https://compass.portal-alpha.com/huge.xlsx' },
        { kind: 'client', clientId: 'harness:c1' },
      ),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' })
    expect(cancelCalled).toBe(true)
  })
})

describe('PL-B2: proxy_profile_update 回滚金库凭据 & delete 重检在用 TOCTOU', () => {
  it('update 遇 syncSocks5Loopback 失败时同步恢复原金库凭据；delete 异步读凭据期间被会话绑定时拒绝删除并恢复凭据', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
    const ctx = new Context().extend({
      core: { store, clock, onAudit: () => undefined },
      capabilities: { bind: (id: string, fn: (input: unknown) => Promise<unknown>) => handlers.set(id, fn) },
      sessionHost: {
        sessions: {
          get: () => {
            throw new Error('none')
          },
        },
        proxyBlocked: new Set<string>(),
        electronSessions: new Map(),
      },
      windowManager: { broadcastAll: () => undefined },
    } as unknown as Partial<Context>)
    const vault = createProxyCredentialVault()
    const loopbacks = createProxyLoopbackManager(vault)
    bindProxyProfileCommands(ctx, vault, loopbacks)

    // 1. 创建带凭据的代理配置
    vi.spyOn(loopbacks, 'sync').mockResolvedValueOnce(undefined)
    const created = (await handlers.get('proxy_profile_create')!({
      name: 'p1',
      protocol: 'http',
      host: '10.0.0.1',
      port: 8080,
      credential: { username: 'u_old', password: 'p_old' },
    })) as { profile: { id: string } }
    const profileId = created.profile.id
    expect(vault.getCached(profileId)).toEqual({ username: 'u_old', password: 'p_old' })

    // 2. update 清空凭据但 sync 失败 → 必须把原凭据写回金库且恢复 hasCredential=true
    vi.spyOn(loopbacks, 'sync').mockRejectedValueOnce(new Error('loopback bind fail'))
    await expect(
      handlers.get('proxy_profile_update')!({ profileId, patch: { name: 'p1-new' }, credential: null }),
    ).rejects.toThrow('loopback bind fail')
    expect(store.getProxyProfile(profileId)?.hasCredential).toBe(true)
    expect(store.getProxyProfile(profileId)?.name).toBe('p1')
    expect(vault.getCached(profileId)).toEqual({ username: 'u_old', password: 'p_old' })

    // 3. delete 在异步 remove 期间有会话新绑定了该 profile → 必须抛错阻止删除并恢复金库凭据
    const origDelete = vault.remove.bind(vault)
    vi.spyOn(vault, 'remove').mockImplementationOnce(async (s, id) => {
      await origDelete(s, id)
      store.insertSession({
        id: 'ses_bind_race',
        name: '并发绑定会话',
        color: 'crimson',
        platform: 'generic',
        proxy: { mode: 'profile', profileId },
        partitionKey: 'session:ses_bind_race',
        storagePath: '/tmp/Partitions/session/ses_bind_race',
        health: 'unknown',
        identityFingerprint: 'generic',
        identityEpoch: 0,
        policy: createDefaultSessionPolicy(),
        createdAt: 1,
        lastUsedAt: 1,
      })
    })
    await expect(handlers.get('proxy_profile_delete')!({ profileId })).rejects.toThrow(GinkoError)
    expect(store.getProxyProfile(profileId)).not.toBeNull()
    expect(vault.getCached(profileId)).toEqual({ username: 'u_old', password: 'p_old' })
  })
})

describe('PL-C1 [P1]: 受控下载强制 https、webContents=null fail-closed 与 syncDownloadPolicies 剪枝', () => {
  it('allowedHosts 拒绝明文 http 与非 443 端口；webContents=null 对绑包会话 fail-closed；停止包从 pkg.downloadPolicies 剔除', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    store.insertSession({
      id: 'ses_b',
      name: '绑包',
      color: 'crimson',
      platform: 'alpha',
      boundPackageId: 'alpha',
      proxy: { mode: 'system' },
      partitionKey: 'session:ses_b',
      storagePath: '/tmp/Partitions/session/ses_b',
      health: 'unknown',
      identityFingerprint: 'alpha',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
    })
    store.setSetting(
      PKG_DOWNLOAD_POLICIES_SETTING_KEY,
      { alpha: { origins: ['https://compass.portal-alpha.com'], allowedHosts: ['cdn.portal-alpha.com'] } },
      1,
    )
    const ctx = new Context().extend({
      core: { store, clock, paths: { userDataDir: makeTempDir('ginko-plc1-') } },
      capabilities: { bind: () => undefined },
      sessionHost: {
        sessions: { get: (id: string) => store.getSession(id)! },
        tabs: { list: () => [] },
        isControlledWebContents: (id: number) => id === 10,
      },
    } as unknown as Partial<Context>)

    // 1. allowedHosts 不允许明文 http 或非常规端口
    const httpDecision = evaluateControlledDownload(
      ctx,
      'ses_b',
      { getURL: () => 'http://cdn.portal-alpha.com:8080/x.xlsx' },
      { id: 10 },
    )
    expect(httpDecision).toMatchObject({ allowed: false, reason: 'unlisted_host' })
    const customPort = evaluateControlledDownload(
      ctx,
      'ses_b',
      { getURL: () => 'https://cdn.portal-alpha.com:8443/x.xlsx' },
      { id: 10 },
    )
    expect(customPort).toMatchObject({ allowed: false, reason: 'unlisted_host' })
    const httpsDefault = evaluateControlledDownload(
      ctx,
      'ses_b',
      { getURL: () => 'https://cdn.portal-alpha.com/x.xlsx' },
      { id: 10 },
    )
    expect(httpsDefault).toEqual({ allowed: true })

    // 2. webContents === null 在绑包会话下 fail-closed 拦截未声明外域
    const nullWc = evaluateControlledDownload(ctx, 'ses_b', { getURL: () => 'https://evil.example/leak.bin' }, null)
    expect(nullWc).toMatchObject({ allowed: false, reason: 'unlisted_host' })

    // 3. syncDownloadPolicies 停止包后剪除过期策略
    let running: LoadedPackage | undefined = {
      dir: '/tmp/alpha@1.0.0',
      hash: '0'.repeat(64),
      manifest: {
        id: 'alpha',
        version: '1.0.0',
        sdk: 1,
        kind: 'platform',
        origins: ['https://compass.portal-alpha.com'],
        components: [],
      },
    }
    bindCompanionCapabilities(
      ctx,
      {
        snapshot: () => (running ? [{ id: 'alpha' }] : []),
        getRunning: () => running,
      } as unknown as PackageRuntime,
      { snapshot: () => [] } as unknown as CompanionHost,
    )
    ctx.emit('ginko:packages/changed', ['alpha'])
    expect(Object.keys(store.getSetting(PKG_DOWNLOAD_POLICIES_SETTING_KEY) as Record<string, unknown>)).toEqual([
      'alpha',
    ])

    running = undefined
    ctx.emit('ginko:packages/changed', [])
    expect(store.getSetting(PKG_DOWNLOAD_POLICIES_SETTING_KEY)).toEqual({})
  })
})

describe('PL-D1 [P0], PL-D2, PL-D4: 单页借出隔离、CDP/策略前置顺序与 Mirror 跨会话清理', () => {
  it('PL-D1: about:blank 且空 allowedOrigins 拒绝借出；无锁定借出导航 fail-closed；page_back/forward 前置拦截跨域历史', async () => {
    const clock = new ManualClock(1_000)
    const store = new MemoryBrowserStore()
    const sesId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'
    store.insertSession({
      id: sesId,
      name: 's',
      color: 'crimson',
      platform: 'generic',
      proxy: { mode: 'system' },
      partitionKey: `session:${sesId}`,
      storagePath: `/tmp/Partitions/session/${sesId}`,
      health: 'unknown',
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
    })
    const leases = new TabLeaseManager({ clock })
    const tabs = new TabRegistry({ store, clock, leases })
    const blankTab = tabs.openHumanTab(sesId, { url: 'about:blank' })
    tabs.requestLend(blankTab.tabId, 'harness:1', 'test', [])

    const ctx = {
      core: {
        clock,
        pairing: { get: () => ({ clientId: 'harness:1', displayName: 'A', revokedAt: null }) },
        grants: { listForClient: () => [] },
        onAudit: () => undefined,
      },
      windowManager: {
        requireWindow: () => ({ host: {} }),
        broadcastAll: () => undefined,
        windowIdShowingSession: () => 'win_1',
      },
      sessionHost: {
        tabs,
        leases,
        requireFoundTab: () => ({
          sessionId: sesId,
          windowId: 'win_1',
          runtime: {
            getEntry: () => ({ url: 'about:blank' }),
            activateTab: () => undefined,
            webContentsFor: () => ({}),
          },
        }),
        ensureCdp: async () => undefined,
        setControlledPolicy: async () => undefined,
        attachShieldFor: () => undefined,
      },
    } as unknown as Context

    await expect(approveLend(ctx, 'win_1', blankTab.tabId)).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    const blankTab2 = tabs.openHumanTab(sesId, { url: 'about:blank' })
    await expect(
      lendTabDirectly(ctx, 'human', 'win_1', { tabId: blankTab2.tabId, clientId: 'harness:1' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // 即使人工构造无 lentOrigin 且空 allowedOrigins 的借出记录，requireClientMayNavigate 也 fail-closed
    const guardCtx = {
      sessionHost: {
        tabs: {
          get: () => ({
            tabId: 'tab_x',
            sessionId: 'ses_d1',
            owner: 'human',
            lend: { status: 'active', clientId: 'harness:1', allowedOrigins: [], lendGen: 1 },
          }),
        },
      },
    } as unknown as Context
    expect(() => requireClientMayNavigate(guardCtx, 'harness:1', 'tab_x', 'https://bank.example/')).toThrow(
      expect.objectContaining({ code: 'GRANT_DENIED' }),
    )

    // page_back / page_forward 历史条目指向上一/下一跨域 URL 时，调用 goBackTab/goForwardTab 前即抛 GRANT_DENIED
    const handlers = new Map<string, (input: unknown, inv: unknown) => Promise<unknown>>()
    const goBackTab = vi.fn()
    const goForwardTab = vi.fn()
    const navCtx = new Context().extend({
      capabilities: {
        bind: (id: string, fn: (input: unknown, inv: unknown) => Promise<unknown>) => handlers.set(id, fn),
      },
      windowManager: { broadcast: () => undefined, broadcastAll: () => undefined },
      sessionHost: {
        tabs: {
          get: () => ({
            tabId: 'tab_hist',
            sessionId: 'ses_d1',
            owner: 'human',
            lend: {
              status: 'active',
              clientId: 'harness:1',
              lentOrigin: 'https://shop.example',
              allowedOrigins: ['https://shop.example'],
              lendGen: 1,
            },
          }),
        },
        leases,
        sessionLocks: { withSessionLock: async (_s: string, _k: string, fn: () => unknown) => fn() },
        requireFoundTab: () => ({
          sessionId: 'ses_d1',
          windowId: 'win_1',
          runtime: {
            goBackTab,
            goForwardTab,
            webContentsFor: () => ({
              navigationHistory: {
                getActiveIndex: () => 1,
                getEntryAtIndex: (idx: number) =>
                  idx === 0
                    ? { url: 'https://bank.example/secret' }
                    : idx === 2
                      ? { url: 'https://evil.example/next' }
                      : { url: 'https://shop.example/home' },
              },
            }),
          },
        }),
      },
    } as unknown as Partial<Context>)
    bindPageNavWait(navCtx)

    await expect(handlers.get('page_back')!({ tabId: 'tab_hist' }, { clientId: 'harness:1' })).rejects.toMatchObject({
      code: 'GRANT_DENIED',
    })
    await expect(handlers.get('page_forward')!({ tabId: 'tab_hist' }, { clientId: 'harness:1' })).rejects.toMatchObject(
      {
        code: 'GRANT_DENIED',
      },
    )
    expect(goBackTab).not.toHaveBeenCalled()
    expect(goForwardTab).not.toHaveBeenCalled()
  })

  it('PL-D2: tab_open 等待 setControlledPolicy 完成后才 navigateEntry；resumeClientLends 在 CDP+策略就绪前保持 suspended', async () => {
    const order: string[] = []
    let releasePolicy!: () => void
    const handlers = new Map<string, (input: unknown, inv: unknown) => Promise<unknown>>()
    const openCtx = new Context().extend({
      capabilities: {
        bind: (id: string, fn: (input: unknown, inv: unknown) => Promise<unknown>) => handlers.set(id, fn),
      },
      shellUi: {
        handle: (id: string, fn: (input: unknown, inv: unknown) => Promise<unknown>) => handlers.set(id, fn),
      },
      windowManager: { windows: new Map(), windowIdShowingSession: () => 'win_1', broadcastAll: () => undefined },
      sessionHost: {
        sessions: { get: () => ({ id: 'ses_1' }) },
        ensurePartition: async () => undefined,
        sessionRuntime: {
          ensure: () => ({
            openClientTab: () => ({ tabId: 'tab_c1', view: null }),
            webContentsFor: () => ({}),
            navigateEntry: () => order.push('navigate'),
            closeClientTabView: () => undefined,
          }),
        },
        ensureCdp: async () => {
          order.push('cdp')
        },
        setControlledPolicy: () =>
          new Promise<void>((resolve) => {
            order.push('policy_start')
            releasePolicy = () => {
              order.push('policy_done')
              resolve()
            }
          }),
        tabs: { setMount: () => undefined, closeClientTab: () => undefined },
        tabGuard: { disposeTab: () => undefined },
      },
    } as unknown as Partial<Context>)
    bindTabCommands(openCtx)

    const openPromise = handlers.get('tab_open')!(
      { sessionId: 'ses_1', url: 'https://shop.example/1', render: 'background' },
      { clientId: 'harness:1', windowId: '' },
    )
    await vi.waitFor(() => expect(order).toEqual(['cdp', 'policy_start']))
    expect(order).not.toContain('navigate')
    releasePolicy()
    await openPromise
    expect(order).toEqual(['cdp', 'policy_start', 'policy_done', 'navigate'])

    // resumeClientLends: 在 ensureCdp + setControlledPolicy 完成前不得翻转为 active
    const lendState: Record<string, unknown> = {
      status: 'suspended',
      clientId: 'harness:1',
      lentOrigin: 'https://shop.example',
      allowedOrigins: ['https://shop.example'],
      lendGen: 2,
    }
    let releaseResumeCdp!: () => void
    const resumeCtx = {
      core: { onAudit: () => undefined, onWarning: () => undefined },
      windowManager: { windowIdShowingSession: () => 'win_1', broadcastAll: () => undefined },
      sessionHost: {
        sessionRuntime: {
          allRuntimes: () => [
            {
              list: () => [{ tabId: 'tab_r', sessionId: 'ses_1', url: 'https://shop.example/a' }],
              getEntry: () => ({ url: 'https://shop.example/a' }),
              getActiveEntry: () => ({ tabId: 'tab_r' }),
              webContentsFor: () => ({}),
            },
          ],
        },
        tabs: {
          get: () => ({ tabId: 'tab_r', sessionId: 'ses_1', owner: 'human', lend: lendState }),
          resumeLend: () => {
            lendState['status'] = 'active'
          },
        },
        ensureCdp: () =>
          new Promise<void>((resolve) => {
            releaseResumeCdp = resolve
          }),
        setControlledPolicy: async () => undefined,
        attachShieldFor: () => undefined,
        reclaimTab: async () => ({ ok: true as const }),
      },
    } as unknown as Context

    resumeClientLends(resumeCtx, 'harness:1', createClientLendTracker())
    await Promise.resolve()
    expect(lendState['status']).toBe('suspended')
    releaseResumeCdp()
    await vi.waitFor(() => expect(lendState['status']).toBe('active'))
  })

  it('PL-D4: 切换会话后 stopMirror / startMirror 停止的是旧镜像标签所属原会话 A 的 OSR', async () => {
    const stopCalls: string[] = []
    const startCalls: string[] = []
    let activeSessionId = 'ses_A'
    const runtimes = new Map([
      [
        'ses_A',
        {
          startMirror: (id: string) => startCalls.push(`A:${id}`),
          stopMirror: () => stopCalls.push('A'),
        },
      ],
      [
        'ses_B',
        {
          startMirror: (id: string) => startCalls.push(`B:${id}`),
          stopMirror: () => stopCalls.push('B'),
        },
      ],
    ])
    const tabSessions = new Map([
      ['tab_A', { sessionId: 'ses_A' }],
      ['tab_B', { sessionId: 'ses_B' }],
    ])
    const ctx = {
      windowManager: {
        windows: new Map([
          [
            'win_1',
            {
              get sessionId() {
                return activeSessionId
              },
            },
          ],
        ]),
        requireWindow: () => ({
          get sessionId() {
            return activeSessionId
          },
        }),
        applyPlan: () => undefined,
        broadcastAll: () => undefined,
      },
      sessionHost: {
        tabs: {
          has: (id: string) => tabSessions.has(id),
          get: (id: string) => tabSessions.get(id)!,
        },
        sessionRuntime: {
          get: (sid: string) => runtimes.get(sid),
          ensure: (sid: string) => runtimes.get(sid)!,
        },
      },
    } as unknown as Context

    const mirrors = new Map<string, string>()
    await startMirror(ctx, mirrors, 'win_1', 'tab_A')
    activeSessionId = 'ses_B'
    await stopMirror(ctx, mirrors, 'win_1')
    expect(stopCalls).toEqual(['A'])

    activeSessionId = 'ses_A'
    await startMirror(ctx, mirrors, 'win_1', 'tab_A')
    activeSessionId = 'ses_B'
    await startMirror(ctx, mirrors, 'win_1', 'tab_B')
    expect(stopCalls).toEqual(['A', 'A'])
    expect(startCalls).toEqual(['A:tab_A', 'A:tab_A', 'B:tab_B'])
  })
})

describe('PL-F4: 设备权限 allow-run 撤销、单权限精确撤销与无 webContentsId 受控隔离', () => {
  it('可撤销仅内存的 allow-run；撤销单个权限不误删同站其他权限；存在受控标签时 webContentsId=undefined fail-closed', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_000)
    store.insertSession({
      id: 'ses_p',
      name: 'p',
      color: 'crimson',
      platform: 'generic',
      proxy: { mode: 'system' },
      partitionKey: 'session:ses_p',
      storagePath: '/tmp/Partitions/session/ses_p',
      health: 'unknown',
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
    })

    let provider!: {
      check: (args: {
        sessionId: string
        origin: string
        permission: 'camera' | 'microphone'
        webContentsId?: number
      }) => boolean
      request: (args: {
        sessionId: string
        origin: string
        permission: 'camera' | 'microphone'
        webContentsId?: number
      }) => Promise<boolean>
    }
    const handlers = new Map<string, (input: unknown) => unknown>()
    let sessionTabs: Array<{ owner: 'human' | { clientId: string }; lend?: { status: string } }> = []
    const ctx = new Context().extend({
      core: { store, clock, onAudit: () => undefined },
      capabilities: { bind: (id: string, fn: (input: unknown) => unknown) => handlers.set(id, fn) },
      permissionBroker: {
        useProvider: (p: typeof provider) => {
          provider = p
        },
      },
      sessionHost: {
        sessions: {
          get: (id: string) => store.getSession(id)!,
          update: (id: string, patch: { policy: ReturnType<typeof createDefaultSessionPolicy> }) => {
            const cur = store.getSession(id)!
            store.updateSession({ ...cur, policy: patch.policy })
          },
        },
        tabs: { list: () => sessionTabs },
        isControlledWebContents: () => false,
        persistDevicePermission: () => undefined,
      },
      windowManager: {
        focusedWindowId: () => 'win_1',
        windowIdForWebContents: () => 'win_1',
        windowIdShowingSession: () => 'win_1',
        windows: new Map([['win_1', { sessionId: 'ses_p' }]]),
        broadcastAll: () => undefined,
        openDecision: (_winId: string, _req: unknown, resolve: (r: { actionId: string }) => void) => {
          resolve({ actionId: 'allow-run' })
        },
      },
    } as unknown as Partial<Context>)
    ;(permissionsPlugin as Plugin.Object).apply(ctx, undefined)

    // 1. 授予两个同站 allow-run 权限：camera 与 microphone（均未持久化）
    expect(
      await provider.request({
        sessionId: 'ses_p',
        origin: 'https://meet.example',
        permission: 'camera',
        webContentsId: 1,
      }),
    ).toBe(true)
    expect(
      await provider.request({
        sessionId: 'ses_p',
        origin: 'https://meet.example',
        permission: 'microphone',
        webContentsId: 1,
      }),
    ).toBe(true)

    // 2. 精确撤销 camera → 成功（不抛 NOT_FOUND）且保留 microphone！
    handlers.get('permission_revoke')!({ sessionId: 'ses_p', origin: 'https://meet.example', permission: 'camera' })
    expect(
      provider.check({ sessionId: 'ses_p', origin: 'https://meet.example', permission: 'camera', webContentsId: 1 }),
    ).toBe(false)
    expect(
      provider.check({
        sessionId: 'ses_p',
        origin: 'https://meet.example',
        permission: 'microphone',
        webContentsId: 1,
      }),
    ).toBe(true)

    // 3. 存在受控标签时，webContentsId === undefined（如 ServiceWorker）必须 fail-closed
    sessionTabs = [{ owner: { clientId: 'harness:1' } }]
    expect(provider.check({ sessionId: 'ses_p', origin: 'https://meet.example', permission: 'microphone' })).toBe(false)
    expect(
      await provider.request({ sessionId: 'ses_p', origin: 'https://meet.example', permission: 'microphone' }),
    ).toBe(false)
  })
})
