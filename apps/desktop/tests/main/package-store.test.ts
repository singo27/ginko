/**
 * 官方托管签名插件商店全链路与安全负例单测（`decisions/0064`、`docs/design/03-packages/packages.md`）。
 *
 * 覆盖：
 * - Ed25519 目录与发行元信息验签、ETag 304 复用、单调 `seq` 防回滚；
 * - `.gpkg` 确定性打包与安全解包（拒绝 `../` 穿越、symlink、双哈希篡改）；
 * - 安装（安装 ≠ 启动）、升级权限 Diff、运行中热切、失败自动复旧、离线一键回滚、保留 2 版剪枝、卸载；
 * - 底座 `minAppVersion` 兼容性拒绝与 `registry.json` v1 → v2 无损迁移。
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Context, type Plugin } from '../../src/main/bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type {
  InstalledPackageView,
  PackageInstallPreview,
  PackageStoreState,
  ShellSnapshot,
} from '@ginko/desktop-contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { packagesPlugin, type PackagesPluginConfig } from '../../src/main/plugins/packages'
import type { CompanionChildHandle } from '../../src/main/plugins/packages/companion-host'
import { readPackageRegistry } from '../../src/main/plugins/packages/registry'
import type { StoreFetchFn } from '../../src/main/plugins/packages/store'
import {
  canonicalReleaseMetaPayload,
  packDirectoryToGpkg,
  unpackGpkgSafely,
} from '../../src/main/plugins/packages/verify-archive'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function createTempDir(prefix = 'ginko-store-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeManifest(opts: {
  id: string
  version: string
  origins: string[]
  downloadHosts?: string[]
  minAppVersion?: string
  brokenExtensionEntry?: string
}): string {
  const originsYaml = opts.origins.map((o) => `  - ${o}`).join('\n')
  const dlYaml =
    opts.downloadHosts && opts.downloadHosts.length > 0
      ? `download:\n  allowedHosts:\n${opts.downloadHosts.map((h) => `    - ${h}`).join('\n')}\n`
      : ''
  const compatYaml = opts.minAppVersion ? `compatibility:\n  minAppVersion: "${opts.minAppVersion}"\n` : ''
  const extYaml = opts.brokenExtensionEntry
    ? `extendsPackage: missing-host\nextensionEntry: ${opts.brokenExtensionEntry}\n`
    : ''
  return `id: ${opts.id}
version: ${opts.version}
sdk: 1
kind: platform
${compatYaml}${extYaml}display:
  name: 示例甲
  shortBadge: 甲
  accent: slate
  description: 甲工作台后台入口
  category: ecommerce
  portals:
    - name: 甲工作台商家后台
      desc: 商品与订单
      url: ${opts.origins[0]}/shop
origins:
${originsYaml}
${dlYaml}`
}

type MockRegistryBuilder = {
  files: Map<string, Buffer>
  etag: string
  publicPem: string
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']
  keyId: string
  publish(opts: {
    seq: number
    versions: Array<{
      id: string
      version: string
      origins: string[]
      downloadHosts?: string[]
      minAppVersion?: string
      changelog?: string
      brokenExtensionEntry?: string
      companion?: { companionId: string; version: string }
    }>
  }): void
  fetchImpl: StoreFetchFn
}

function createMockRegistry(): MockRegistryBuilder {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const keyId = 'test-official-key'
  const files = new Map<string, Buffer>()
  const builder: MockRegistryBuilder = {
    files,
    etag: '"v1"',
    publicPem,
    privateKey,
    keyId,
    publish({ seq, versions }) {
      files.clear()
      const stageRoot = createTempDir('ginko-mock-reg-')
      const grouped = new Map<string, { display: Record<string, unknown>; versions: Record<string, unknown>[] }>()

      for (const item of versions) {
        const pkgKey = `${item.id}@${item.version}`
        const pkgDir = join(stageRoot, pkgKey)
        mkdirSync(pkgDir, { recursive: true })
        writeFileSync(join(pkgDir, 'package.yaml'), makeManifest(item))
        if (item.companion !== undefined) {
          const compDir = join(pkgDir, 'companion')
          mkdirSync(compDir, { recursive: true })
          writeFileSync(join(compDir, 'index.cjs'), `// companion ${item.companion.version}\n`)
          writeFileSync(
            join(compDir, 'companion.json'),
            JSON.stringify({
              companionId: item.companion.companionId,
              packageId: item.id,
              version: item.companion.version,
              entry: 'index.cjs',
            }),
          )
        }

        const { archive, archiveSha256, dirSha256 } = packDirectoryToGpkg(pkgDir)
        const artifactUrl = `packages/${item.id}/${pkgKey}.gpkg`
        const metaUrl = `packages/${item.id}/${pkgKey}.meta.json`
        files.set(artifactUrl, archive)

        const publishedAt = '2026-12-11T00:00:00.000Z'
        const metaBody = {
          schemaVersion: 1 as const,
          id: item.id,
          version: item.version,
          sdk: 1 as const,
          ...(item.minAppVersion ? { minAppVersion: item.minAppVersion } : {}),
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
            description: '甲工作台后台入口',
            category: 'ecommerce',
            portals: [{ name: '甲工作台商家后台', desc: '商品与订单', url: `${item.origins[0]}/shop` }],
          },
          versions: [],
        }
        entry.versions.push({
          version: item.version,
          sdk: 1,
          ...(item.minAppVersion ? { minAppVersion: item.minAppVersion } : {}),
          publishedAt,
          changelog: item.changelog ?? `发布 ${item.version}`,
          artifactUrl,
          metaUrl,
          sizeBytes: archive.length,
          archiveSha256,
          dirSha256,
          summary: {
            origins: item.origins,
            downloadHosts: item.downloadHosts ?? [],
            writeActions: [],
            hasCompanion: item.companion !== undefined,
            ...(item.brokenExtensionEntry ? { extendsPackage: 'missing-host' } : {}),
          },
        })
        grouped.set(item.id, entry)
      }

      const catalog = {
        schemaVersion: 1,
        seq,
        publishedAt: '2026-12-11T00:00:00.000Z',
        packages: [...grouped.entries()].map(([id, data]) => ({
          id,
          kind: 'platform',
          latest: (data.versions.at(-1) as { version: string }).version,
          display: data.display,
          versions: data.versions,
        })),
      }
      const catalogBytes = Buffer.from(JSON.stringify(catalog), 'utf8')
      const catalogSig = sign(null, catalogBytes, privateKey).toString('base64')
      files.set('catalog.json', catalogBytes)
      files.set(
        'catalog.json.sig',
        Buffer.from(JSON.stringify({ algorithm: 'ed25519', keyId, signature: catalogSig }), 'utf8'),
      )
      builder.etag = `"seq-${seq}"`
    },
    async fetchImpl(url, init) {
      const rel = url.replace(/^https:\/\/mock\.ginko\.test\/v1\//, '')
      if (rel === 'catalog.json' && init?.headers?.['If-None-Match'] === builder.etag) {
        return {
          ok: false,
          status: 304,
          headers: { get: () => builder.etag },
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
        headers: { get: (name) => (name.toLowerCase() === 'etag' ? builder.etag : null) },
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        text: async () => buf.toString('utf8'),
      }
    },
  }
  return builder
}

type FakeHost = {
  ctx: Context
  settings: Map<string, unknown>
  audits: unknown[]
  changedEvents: Array<readonly string[]>
  handlers: Map<string, (input: unknown, invocation: unknown) => Promise<unknown>>
  readProjection: () => Partial<ShellSnapshot['app']>
}

function createHost(
  root: string,
  registry: MockRegistryBuilder,
  appVersion = '0.5.0',
  extraConfig?: Partial<PackagesPluginConfig>,
): FakeHost {
  const settings = new Map<string, unknown>()
  const audits: unknown[] = []
  const changedEvents: Array<readonly string[]> = []
  const handlers = new Map<string, (input: unknown, invocation: unknown) => Promise<unknown>>()
  const projections: Array<() => Partial<ShellSnapshot['app']>> = []

  const core = {
    appVersion,
    store: {
      getSetting: (key: string) => settings.get(key),
      setSetting: (key: string, value: unknown) => {
        settings.set(key, value)
      },
    },
    clock: { now: () => 1_700_000_000_000 },
    onAudit: (entry: unknown) => audits.push(entry),
    onWarning: () => undefined,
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
  ctx.on('ginko:packages/changed', (ids) => {
    changedEvents.push([...ids])
  })
  const plugin = packagesPlugin as Plugin.Object<PackagesPluginConfig | undefined>
  plugin.apply(ctx, {
    store: {
      registryUrl: 'https://mock.ginko.test/v1',
      trustRoots: { [registry.keyId]: registry.publicPem },
      fetchImpl: registry.fetchImpl,
      autoCheck: false,
      ...extraConfig?.store,
    },
    ...(extraConfig?.companion === undefined ? {} : { companion: extraConfig.companion }),
  })

  return {
    ctx,
    settings,
    audits,
    changedEvents,
    handlers,
    readProjection: () => projections[0]!(),
  }
}

async function call<T>(host: FakeHost, cap: string, input: unknown): Promise<T> {
  const fn = host.handlers.get(cap)
  if (!fn) throw new Error(`未绑定能力：${cap}`)
  return (await fn(input, {})) as T
}

async function catchGinkoError(promise: Promise<unknown>): Promise<GinkoError> {
  try {
    await promise
    throw new Error('预期抛出 GinkoError 但未抛出')
  } catch (err) {
    expect(err).toBeInstanceOf(GinkoError)
    return err as GinkoError
  }
}

describe('官方托管签名插件商店（0064）', () => {
  it('全链路：拉取验签 → 预览 → 安装(≠启动) → 启动 → 权限扩张升级热切 → 离线回滚 → 卸载留数据', async () => {
    const root = createTempDir()
    const registry = createMockRegistry()
    registry.publish({
      seq: 1,
      versions: [{ id: 'alpha', version: '1.2.0', origins: ['https://fxg.portal-alpha.com'] }],
    })
    const host = createHost(root, registry)

    // 1. 拉取目录 + ETag 304 复用
    const refreshed = await call<{ store: PackageStoreState }>(host, 'pkg_store_refresh', {})
    expect(refreshed.store.status).toBe('ready')
    expect(refreshed.store.catalogSeq).toBe(1)
    expect(refreshed.store.catalog?.packages).toHaveLength(1)

    const notModified = await call<{ store: PackageStoreState }>(host, 'pkg_store_refresh', {})
    expect(notModified.store.status).toBe('ready')
    expect(notModified.store.catalogSeq).toBe(1)

    // 2. 预览与安装（安装后未启动）
    const preview1 = await call<{ preview: PackageInstallPreview }>(host, 'pkg_store_preview', {
      packageId: 'alpha',
      version: '1.2.0',
    })
    expect(preview1.preview.compatible).toBe(true)
    expect(preview1.preview.diff.isFirstInstall).toBe(true)
    expect(preview1.preview.diff.addedOrigins).toEqual(['https://fxg.portal-alpha.com'])

    const installed = await call<{ ok: true; installed: InstalledPackageView }>(host, 'pkg_install', {
      packageId: 'alpha',
      version: '1.2.0',
      expectedDirSha256: preview1.preview.dirSha256,
    })
    expect(installed.installed.activeVersion).toBe('1.2.0')
    expect(installed.installed.source).toBe('official-store')
    expect(host.readProjection().startedPackageIds).toEqual([])
    expect(host.readProjection().installedPackages?.map((p) => p.version)).toEqual(['alpha@1.2.0'])

    // 3. 显式启动
    await call(host, 'pkg_start', { packageId: 'alpha' })
    expect(host.readProjection().startedPackageIds).toEqual(['alpha'])

    // 4. 商店发布 1.3.0（新增 origin 与 downloadHosts），刷新检测到更新
    registry.publish({
      seq: 2,
      versions: [
        { id: 'alpha', version: '1.2.0', origins: ['https://fxg.portal-alpha.com'] },
        {
          id: 'alpha',
          version: '1.3.0',
          origins: ['https://fxg.portal-alpha.com', 'https://compass.portal-alpha.com'],
          downloadHosts: ['cdn.portal-alpha.com'],
          changelog: '新增甲看板站点与下载白名单域名',
        },
      ],
    })
    const refreshed2 = await call<{ store: PackageStoreState }>(host, 'pkg_store_refresh', {})
    expect(refreshed2.store.updateCount).toBe(1)
    expect(host.readProjection().installedPackages?.[0]?.hasUpdate).toBe(true)
    expect(host.readProjection().installedPackages?.[0]?.latestCompatibleVersion).toBe('1.3.0')

    // 5. 预览升级权限 Diff
    const preview2 = await call<{ preview: PackageInstallPreview }>(host, 'pkg_store_preview', {
      packageId: 'alpha',
      version: '1.3.0',
    })
    expect(preview2.preview.currentVersion).toBe('1.2.0')
    expect(preview2.preview.diff.isFirstInstall).toBe(false)
    expect(preview2.preview.diff.hasRiskExpansion).toBe(true)
    expect(preview2.preview.diff.addedOrigins).toEqual(['https://compass.portal-alpha.com'])
    expect(preview2.preview.diff.addedDownloadHosts).toEqual(['cdn.portal-alpha.com'])

    // 6. 升级运行中包（热切并保留 1.2.0）
    const upgraded = await call<{ ok: true; installed: InstalledPackageView; upgradedFrom?: string }>(
      host,
      'pkg_upgrade',
      { packageId: 'alpha', version: '1.3.0', expectedDirSha256: preview2.preview.dirSha256 },
    )
    expect(upgraded.upgradedFrom).toBe('1.2.0')
    expect(upgraded.installed.activeVersion).toBe('1.3.0')
    expect(upgraded.installed.availableLocalVersions).toEqual(['1.3.0', '1.2.0'])
    expect(host.readProjection().installedPackages?.[0]?.activeVersion).toBe('1.3.0')

    // 7. 离线一键回滚到 1.2.0
    const rolled = await call<{ ok: true; installed: InstalledPackageView; previousVersion?: string }>(
      host,
      'pkg_rollback',
      { packageId: 'alpha', targetVersion: '1.2.0' },
    )
    expect(rolled.previousVersion).toBe('1.3.0')
    expect(rolled.installed.activeVersion).toBe('1.2.0')
    expect(host.readProjection().installedPackages?.[0]?.activeVersion).toBe('1.2.0')

    // 8. 卸载清理包目录与启动状态，保留同 userData 下的其它数据文件
    const dataKernelFile = join(root, 'data-kernel', 'keep.txt')
    mkdirSync(dirname(dataKernelFile), { recursive: true })
    writeFileSync(dataKernelFile, 'precious-facts')

    await call(host, 'pkg_uninstall', { packageId: 'alpha' })
    expect(host.readProjection().installedPackages).toEqual([])
    expect(host.readProjection().startedPackageIds).toEqual([])
    expect(existsSync(join(root, 'packages', 'alpha@1.2.0'))).toBe(false)
    expect(existsSync(join(root, 'packages', 'alpha@1.3.0'))).toBe(false)
    expect(readFileSync(dataKernelFile, 'utf8')).toBe('precious-facts')
  })

  it('安全负例：篡改 catalog 签名、重放旧 seq、篡改 .gpkg、不兼容 minAppVersion 全部 fail-closed', async () => {
    const root = createTempDir()
    const registry = createMockRegistry()
    registry.publish({
      seq: 5,
      versions: [
        {
          id: 'alpha',
          version: '2.0.0',
          origins: ['https://fxg.portal-alpha.com'],
          minAppVersion: '9.9.9',
        },
      ],
    })
    const host = createHost(root, registry, '0.5.0')

    // 1. 篡改 catalog 字节 → Ed25519 验签失败
    const goodCatalog = registry.files.get('catalog.json')!
    registry.files.set('catalog.json', Buffer.from(goodCatalog.toString('utf8').replace('示例甲', '假示例甲'), 'utf8'))
    const sigErr = await catchGinkoError(call(host, 'pkg_store_refresh', {}))
    expect(sigErr.code).toBe('PACKAGE_INVALID')
    expect(sigErr.details?.['packageCode']).toBe('INVALID_SIGNATURE')

    // 恢复正确 catalog，成功推进 seq=5
    registry.files.set('catalog.json', goodCatalog)
    await call(host, 'pkg_store_refresh', { force: true })

    // 2. 重放旧 seq=3 → CATALOG_ROLLBACK 拒收
    registry.publish({
      seq: 3,
      versions: [{ id: 'alpha', version: '1.0.0', origins: ['https://fxg.portal-alpha.com'] }],
    })
    const rollbackErr = await catchGinkoError(call(host, 'pkg_store_refresh', { force: true }))
    expect(rollbackErr.code).toBe('PACKAGE_INVALID')
    expect(rollbackErr.details?.['packageCode']).toBe('CATALOG_ROLLBACK')

    // 3. minAppVersion=9.9.9 不兼容 → preview 标 false 且 install 拒装
    registry.publish({
      seq: 6,
      versions: [
        { id: 'alpha', version: '2.0.0', origins: ['https://fxg.portal-alpha.com'], minAppVersion: '9.9.9' },
        { id: 'alpha', version: '1.5.0', origins: ['https://fxg.portal-alpha.com'], minAppVersion: '0.1.0' },
      ],
    })
    await call(host, 'pkg_store_refresh', { force: true })
    const compatPreview = await call<{ preview: PackageInstallPreview }>(host, 'pkg_store_preview', {
      packageId: 'alpha',
      version: '2.0.0',
    })
    expect(compatPreview.preview.compatible).toBe(false)
    const compatErr = await catchGinkoError(call(host, 'pkg_install', { packageId: 'alpha', version: '2.0.0' }))
    expect(compatErr.details?.['packageCode']).toBe('APP_VERSION_INCOMPATIBLE')

    // 4. 篡改 .gpkg 字节 → ARCHIVE_HASH_MISMATCH 拒装
    registry.files.set('packages/alpha/alpha@1.5.0.gpkg', Buffer.from('corrupted-bytes'))
    const hashErr = await catchGinkoError(call(host, 'pkg_install', { packageId: 'alpha', version: '1.5.0' }))
    expect(hashErr.code).toBe('PACKAGE_HASH_MISMATCH')
    expect(hashErr.details?.['packageCode']).toBe('ARCHIVE_HASH_MISMATCH')
  })

  it('安全负例：安全解压器拒绝 ../ 路径穿越与 symlink 条目', async () => {
    const makeSingleEntryTar = (name: string, typeFlag: number): Buffer => {
      const header = Buffer.alloc(512)
      header.write(name, 0, 100, 'utf8')
      header.write('0000644\0', 100, 8, 'ascii')
      header.write('0000000\0', 108, 8, 'ascii')
      header.write('0000000\0', 116, 8, 'ascii')
      header.write('00000000000\0', 124, 12, 'ascii')
      header.write('00000000000\0', 136, 12, 'ascii')
      header.fill(0x20, 148, 156)
      header[156] = typeFlag
      header.write('ustar\0', 257, 6, 'ascii')
      header.write('00', 263, 2, 'ascii')
      let sum = 0
      for (const b of header) sum += b
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
      return gzipSync(Buffer.concat([header, Buffer.alloc(1024)]))
    }

    const traversalArchive = makeSingleEntryTar('../escape.txt', 48)
    const traversalSha = createHash('sha256').update(traversalArchive).digest('hex')
    await expect(
      unpackGpkgSafely(traversalArchive, createTempDir('ginko-unpack-'), {
        archiveSha256: traversalSha,
        dirSha256: '0'.repeat(64),
      }),
    ).rejects.toThrow(/禁止的路径段/)

    const symlinkArchive = makeSingleEntryTar('evil-link', 50) // '2' symlink
    const symlinkSha = createHash('sha256').update(symlinkArchive).digest('hex')
    await expect(
      unpackGpkgSafely(symlinkArchive, createTempDir('ginko-unpack-'), {
        archiveSha256: symlinkSha,
        dirSha256: '0'.repeat(64),
      }),
    ).rejects.toThrow(/禁止的条目类型/)
  })

  it('升级运行中包时若新版本加载校验失败：自动保留 activeVersion 且旧版继续运行', async () => {
    const root = createTempDir()
    const registry = createMockRegistry()
    registry.publish({
      seq: 1,
      versions: [
        { id: 'alpha', version: '1.0.0', origins: ['https://fxg.portal-alpha.com'] },
        {
          id: 'alpha',
          version: '1.1.0',
          origins: ['https://fxg.portal-alpha.com'],
          brokenExtensionEntry: 'extension/missing.cjs',
        },
      ],
    })
    const host = createHost(root, registry)
    await call(host, 'pkg_store_refresh', {})
    await call(host, 'pkg_install', { packageId: 'alpha', version: '1.0.0' })
    await call(host, 'pkg_start', { packageId: 'alpha' })

    const err = await catchGinkoError(call(host, 'pkg_upgrade', { packageId: 'alpha', version: '1.1.0' }))
    expect(err.code).toBe('PACKAGE_INVALID')

    // 旧版仍在运行，registry.activeVersions 仍为 1.0.0
    const reg = await readPackageRegistry(join(root, 'packages'))
    expect(reg.activeVersions['alpha']).toBe('1.0.0')
  })

  it('registry.json v1 文件无损兼容迁移为内存 v2', async () => {
    const root = createTempDir()
    const v1Hash = 'a'.repeat(64)
    writeFileSync(
      join(root, 'registry.json'),
      JSON.stringify({
        version: 1,
        packages: {
          'alpha@1.0.0': { hash: v1Hash, recordedAt: '2026-11-24T00:00:00Z' },
          'alpha@1.2.0': { hash: v1Hash, recordedAt: '2026-12-01T00:00:00Z' },
        },
      }),
    )
    const reg = await readPackageRegistry(root)
    expect(reg.version).toBe(2)
    expect(reg.lastCatalogSeq).toBe(0)
    expect(reg.activeVersions['alpha']).toBe('1.2.0')
    expect(reg.packages['alpha@1.2.0']?.hash).toBe(v1Hash)
  })

  it('卸载活跃采集任务拦截、空闲伴生优雅停机卸载，以及升级/回滚伴生热切', async () => {
    const root = createTempDir()
    const registry = createMockRegistry()
    registry.publish({
      seq: 1,
      versions: [
        { id: 'alpha', version: '1.3.0', origins: ['https://fxg.portal-alpha.com'] },
        {
          id: 'alpha',
          version: '1.4.0',
          origins: ['https://fxg.portal-alpha.com'],
          companion: { companionId: 'alpha-rpa', version: '1.4.0' },
        },
        {
          id: 'alpha',
          version: '1.5.0',
          origins: ['https://fxg.portal-alpha.com'],
          companion: { companionId: 'alpha-rpa', version: '1.5.0' },
        },
      ],
    })

    const spawned: Array<{
      entryPath: string
      child: CompanionChildHandle & { killed: boolean }
    }> = []
    const host = createHost(root, registry, '0.5.0', {
      companion: {
        spawnFn: (_cmd, args) => {
          const emitter = new EventEmitter()
          const child = {
            pid: 50000 + spawned.length,
            killed: false,
            kill(): boolean {
              child.killed = true
              emitter.emit('exit', 0, 'SIGTERM')
              return true
            },
            once(event: 'exit' | 'error', listener: (...cbArgs: unknown[]) => void) {
              emitter.once(event, listener)
              return child
            },
          } as unknown as CompanionChildHandle & { killed: boolean }
          spawned.push({ entryPath: args[0] ?? '', child })
          return child
        },
      },
    })

    await call(host, 'pkg_store_refresh', {})
    await call(host, 'pkg_install', { packageId: 'alpha', version: '1.4.0' })
    await call(host, 'pkg_start', { packageId: 'alpha' })
    // 等待异步 ginko:packages/changed 拉起 1.4.0 伴生
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.entryPath).toContain('alpha@1.4.0')

    // 1. 上报活跃 running 任务 → pkg_uninstall 与 pkg_upgrade 均拒止且不停止伴生/不删文件
    const reportHandler = host.handlers.get('rpa_companion_reportState')!
    await reportHandler(
      {
        companionId: 'alpha-rpa',
        packageId: 'alpha',
        version: '1.4.0',
        heartbeatAt: 1_700_000_000_000,
        plans: [
          {
            planId: 'plan_active_run',
            entityRef: 'workspace:alpha:shop_1',
            sessionId: 'ses_1',
            schedule: '0 8 * * *',
            status: 'running',
            pendingDays: ['2026-12-15'],
          },
        ],
      },
      { clientId: 'harness:comp-test' },
    )
    const busyErr = await catchGinkoError(call(host, 'pkg_uninstall', { packageId: 'alpha' }))
    expect(busyErr.code).toBe('CAPACITY')
    expect(busyErr.details?.['packageCode']).toBe('ACTIVE_TASK_RUNNING')
    const busyUpgradeErr = await catchGinkoError(call(host, 'pkg_upgrade', { packageId: 'alpha', version: '1.5.0' }))
    expect(busyUpgradeErr.code).toBe('CAPACITY')
    expect(busyUpgradeErr.details?.['packageCode']).toBe('ACTIVE_TASK_RUNNING')
    expect(spawned[0]!.child.killed).toBe(false)
    expect(existsSync(join(root, 'packages', 'alpha@1.4.0'))).toBe(true)

    // 计划转为非 running 后放行升级
    await reportHandler(
      {
        companionId: 'alpha-rpa',
        packageId: 'alpha',
        version: '1.4.0',
        heartbeatAt: 1_700_000_000_000,
        plans: [
          {
            planId: 'plan_active_run',
            entityRef: 'workspace:alpha:shop_1',
            sessionId: 'ses_1',
            schedule: '0 8 * * *',
            status: 'active',
            pendingDays: [],
          },
        ],
      },
      { clientId: 'harness:comp-test' },
    )

    // 2. 升级 1.4.0 → 1.5.0：优雅停旧伴生、重发现并拉起 1.5.0 伴生，发出 ginko:packages/changed
    const changedBeforeUpgrade = host.changedEvents.length
    await call(host, 'pkg_upgrade', { packageId: 'alpha', version: '1.5.0' })
    expect(spawned[0]!.child.killed).toBe(true)
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.entryPath).toContain('alpha@1.5.0')
    expect(host.readProjection().companionStates?.[0]).toMatchObject({
      companionId: 'alpha-rpa',
      version: '1.5.0',
      processState: 'running',
    })
    expect(host.changedEvents.length).toBeGreaterThan(changedBeforeUpgrade)

    // 3. 回滚 1.5.0 → 1.4.0：优雅停 1.5.0 伴生并热切回 1.4.0 伴生，发出 ginko:packages/changed
    const changedBeforeRollback = host.changedEvents.length
    await call(host, 'pkg_rollback', { packageId: 'alpha', targetVersion: '1.4.0' })
    expect(spawned[1]!.child.killed).toBe(true)
    expect(spawned).toHaveLength(3)
    expect(spawned[2]!.entryPath).toContain('alpha@1.4.0')
    expect(host.readProjection().companionStates?.[0]).toMatchObject({
      companionId: 'alpha-rpa',
      version: '1.4.0',
      processState: 'running',
    })
    expect(host.changedEvents.length).toBeGreaterThan(changedBeforeRollback)

    // 4. 伴生空闲在线（计划转为 active，无 running 任务）→ 卸载先优雅停伴生再删包并清理托管投影
    await reportHandler(
      {
        companionId: 'alpha-rpa',
        packageId: 'alpha',
        version: '1.4.0',
        heartbeatAt: 1_700_000_000_000,
        plans: [
          {
            planId: 'plan_active_run',
            entityRef: 'workspace:alpha:shop_1',
            sessionId: 'ses_1',
            schedule: '0 8 * * *',
            status: 'active',
            pendingDays: [],
          },
        ],
      },
      { clientId: 'harness:comp-test' },
    )
    await call(host, 'pkg_uninstall', { packageId: 'alpha' })
    expect(spawned[2]!.child.killed).toBe(true)
    expect(existsSync(join(root, 'packages', 'alpha@1.4.0'))).toBe(false)
    expect(existsSync(join(root, 'packages', 'alpha@1.5.0'))).toBe(false)
    expect(host.readProjection().companionStates).toEqual([])
    expect(host.readProjection().startedPackageIds).toEqual([])
  })
})
